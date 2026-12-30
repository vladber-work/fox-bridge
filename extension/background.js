// Fox Bridge background script.
// Keeps a WebSocket connection to the local Fox Bridge server
// and runs the commands it sends (open tabs, read pages, click, type).

const DEFAULT_PORT = 17320;
const RETRY_MS = 3000;
const LOAD_TIMEOUT_MS = 20000;

let ws = null;
let state = "off"; // off | no-key | connecting | connected | bad-key
let retryTimer = null;
let blockedSites = []; // loaded in connect(), so always before the first command

// ---------- Settings and connection ----------

// The Fox Bridge server writes the key into Firefox "managed storage".
// If it is there, it wins over a key pasted by hand.
async function getManaged() {
  try {
    return await browser.storage.managed.get(["token", "port"]);
  } catch {
    return {}; // no managed settings file
  }
}

async function getSettings() {
  const s = await browser.storage.local.get({ enabled: true, token: "", port: DEFAULT_PORT, blockedSites: [] });
  const managed = await getManaged();
  if (managed.token) {
    s.token = managed.token;
    s.port = managed.port || s.port;
    s.managed = true;
  }
  return s;
}

function setState(next) {
  state = next;
  const badge = { connected: "ON", "bad-key": "KEY", "no-key": "KEY" }[next] || "";
  browser.browserAction.setBadgeText({ text: badge });
  browser.browserAction.setBadgeBackgroundColor({ color: next === "connected" ? "#2e7d32" : "#c62828" });
  browser.runtime.sendMessage({ type: "status", state }).catch(() => {}); // popup may be closed
}

function disconnect() {
  clearTimeout(retryTimer);
  retryTimer = null;
  if (ws) {
    ws.onclose = null;
    ws.close();
    ws = null;
  }
}

// The server and the extension prove to each other that they know the key.
// The key itself is never sent. The steps are described in server/index.js.
const toHex = (bytes) => [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");

async function makeProof(key, side, clientNonce, serverNonce) {
  const encode = (s) => new TextEncoder().encode(s);
  const hmacKey = await crypto.subtle.importKey("raw", encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = await crypto.subtle.sign("HMAC", hmacKey, encode(`${side}:${clientNonce}:${serverNonce}`));
  return toHex(new Uint8Array(signature));
}

let connectRun = 0;

async function connect() {
  const run = ++connectRun;
  disconnect();
  const { enabled, token, port, blockedSites: sites } = await getSettings();
  if (run !== connectRun) return; // the settings changed again, and a newer call uses them
  blockedSites = sites;
  if (!enabled) return setState("off");
  if (!token) return setState("no-key");

  setState("connecting");
  const socket = new WebSocket(`ws://127.0.0.1:${port}`);
  ws = socket;

  const nonce = toHex(crypto.getRandomValues(new Uint8Array(16)));
  let trusted = false; // becomes true when the server proves that it knows the key

  socket.onopen = () => socket.send(JSON.stringify({ type: "hello", nonce }));

  socket.onmessage = async (event) => {
    let msg;
    try { msg = JSON.parse(event.data); } catch { return; }
    if (!trusted) {
      // Ignore everything else: a stranger on the port must not run commands.
      if (msg.type !== "challenge") return;
      if (msg.proof !== await makeProof(token, "server", nonce, msg.nonce)) {
        socket.close(4003, "wrong proof");
        return;
      }
      trusted = true;
      socket.send(JSON.stringify({
        type: "proof",
        proof: await makeProof(token, "client", nonce, msg.nonce),
        version: browser.runtime.getManifest().version,
      }));
      return;
    }
    if (msg.type === "welcome") return setState("connected");
    if (msg.id === undefined) return;
    try {
      const result = await runCommand(msg.method, msg.params || {});
      socket.send(JSON.stringify({ id: msg.id, result }));
    } catch (err) {
      socket.send(JSON.stringify({ id: msg.id, error: String(err.message || err) }));
    }
  };

  socket.onclose = (event) => {
    if (ws !== socket) return;
    ws = null;
    // 4003 = one side has another key. The key may be rewritten, or another
    // program may leave the port, so check again later.
    if (event.code === 4003) {
      setState("bad-key");
      retryTimer = setTimeout(connect, RETRY_MS * 10);
      return;
    }
    setState("connecting");
    retryTimer = setTimeout(connect, RETRY_MS);
  };
}

// Only the settings: deleting old chats (below) must not restart the connection.
browser.storage.onChanged.addListener((changes) => {
  if (["enabled", "token", "port", "blockedSites"].some((name) => name in changes)) connect();
});

// Extension 0.4.0 had a side panel. Delete the chats that it saved.
async function deletePanelChats() {
  const names = Object.keys(await browser.storage.local.get(null));
  const old = names.filter((name) => name.startsWith("chat:") || name === "model");
  if (old.length) await browser.storage.local.remove(old);
}
deletePanelChats();

browser.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === "getStatus") return getManaged().then((m) => ({ state, managed: Boolean(m.token) }));
  if (msg && msg.type === "reconnect") { connect(); return Promise.resolve({ ok: true }); }
});

connect();

// ---------- Blocked sites ----------

const BLOCKED_SITE = "The user blocked this site in Fox Bridge. Do not try to open or read it in another way. Use a new tab for other sites.";

function checkAllowed(url) {
  if (isBlocked(url, blockedSites)) throw new Error(BLOCKED_SITE);
}

// The address of a tab does not always tell whose page it is. A site can open an empty window and fill it
// itself, for example to print. Then the address is "about:blank", but the page has the origin of the site.
// A new tab that waits for a site is "about:blank" too, and Firefox shows the real address as its title.
async function isTabBlocked(tab) {
  if (isBlocked(tab.url, blockedSites)) return true;
  if (!blockedSites.length || !/^about:blank\b/i.test(tab.url)) return false;
  if (tab.status === "loading" && [tab.title, `https://${tab.title}`].some((address) => isBlocked(address, blockedSites))) return true;
  try {
    // Firefox answers at once, or only after the site has sent something.
    const [origin] = await orTimeout(browser.tabs.executeScript(tab.id, { code: "self.origin", matchAboutBlank: true, runAt: "document_start" }), 1000);
    return isBlocked(origin, blockedSites);
  } catch { return false; } // an empty tab of Firefox itself, or still nothing in it
}

// ---------- Commands ----------

// Every command on a tab gets it from here, so blocked sites are checked in one place.
async function resolveTab(tabId) {
  const [tab] = tabId !== undefined
    ? [await browser.tabs.get(tabId)]
    : await browser.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) throw new Error("No active tab");
  if (await isTabBlocked(tab)) throw new Error(BLOCKED_SITE);
  return tab;
}

// Like resolveTab, but also loads the page if Firefox unloaded it to save memory
// (after a restart most tabs are like this).
async function resolveLoadedTab(tabId) {
  const tab = await resolveTab(tabId);
  if (!tab.discarded) return tab;
  const loaded = waitForLoad(tab.id, true);
  await browser.tabs.reload(tab.id);
  await loaded;
  return resolveTab(tab.id); // the address may have changed
}

// Resolves when the tab finishes loading (or after a timeout, without failing).
// For an unloaded tab, Firefox first reports "complete" for the restored empty tab
// and only then starts loading, so afterLoading waits for "loading" first.
function waitForLoad(tabId, afterLoading = false) {
  return new Promise((resolve) => {
    let sawLoading = !afterLoading;
    const done = () => {
      clearTimeout(timer);
      browser.tabs.onUpdated.removeListener(listener);
      browser.tabs.onRemoved.removeListener(onRemoved);
      resolve();
    };
    const onRemoved = (id) => { if (id === tabId) done(); };
    const listener = (id, info) => {
      if (id !== tabId) return;
      if (info.status === "loading") sawLoading = true;
      else if (sawLoading && info.status === "complete") done();
    };
    const timer = setTimeout(done, LOAD_TIMEOUT_MS);
    browser.tabs.onUpdated.addListener(listener);
    browser.tabs.onRemoved.addListener(onRemoved);
  });
}

function normalizeUrl(url) {
  // Local development servers rarely have https.
  if (/^(localhost|127\.0\.0\.1)([:/]|$)/i.test(url)) return "http://" + url;
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return url;
  return "https://" + url;
}

// Titles and addresses can be private too ("Inbox (3)"), so hide them for blocked sites.
async function tabInfo(t) {
  const blocked = await isTabBlocked(t);
  return {
    id: t.id,
    title: blocked ? "(blocked site)" : t.title,
    url: blocked ? "" : t.url,
    active: t.active,
    windowId: t.windowId,
  };
}

// Runs a command inside the page through content.js.
async function inPage(tabId, method, params) {
  const tab = await resolveLoadedTab(tabId);
  try {
    await browser.tabs.executeScript(tab.id, { file: "blocked.js" });
    await browser.tabs.executeScript(tab.id, { file: "content.js" });
  } catch (err) {
    throw new Error(`Firefox does not allow extensions on this page (${tab.url}). ${err.message}`);
  }
  const send = async (method, params) => {
    const reply = await browser.tabs.sendMessage(tab.id, { foxBridge: true, method, params, host: new URL(tab.url).host, blockedSites });
    if (reply && reply.error) throw new Error(reply.error);
    return reply || {}; // no reply: the page is gone
  };
  if (!ACTIONS.has(method)) return (await send(method, params)).result;
  const outcome = await withOutcome(tab, () => send(method, params));
  if (method !== "click" || outcome.includes("\n")) return outcome; // the click led somewhere
  const { result } = await send("click_changed_nothing").catch(() => ({})); // the page may be another one now
  return result ? `${outcome}\n${NOTHING_CHANGED}` : outcome;
}

// Commands that may change the page. After them, give the page a moment
// and wait for a new page to load if the action started one.
const ACTIONS = new Set(["click", "type", "press_key", "upload"]);
const SETTLE_MS = 400;
const NOTHING_CHANGED = "Nothing changed on the page. The tab is in the background, and a list may appear only in an open tab. "
  + "If you expected a list, activate the tab, but ask the user first.";
const FIND_AGAIN_MS = 250;

async function finishLoading(tabId) {
  const tab = await browser.tabs.get(tabId).catch(() => null); // the action may have closed the tab
  if (tab && tab.status === "loading") await waitForLoad(tabId);
}

// Does an action and adds to its answer where it led, so Claude does not have to look:
// another address, a new tab, or a closed tab.
async function withOutcome(before, action) {
  const tabIds = new Set([before.id]); // and the tabs that it opens
  const onCreated = (tab) => { if (tab.openerTabId === before.id) tabIds.add(tab.id); };
  // Firefox shows the new tab. If Claude works in the background, go back to the user's tab.
  // Only once: after that it is the user who opens the new tab.
  const seen = new Set([before.id]);
  let userTab = null;
  const onActivated = ({ tabId, previousTabId }) => {
    if (!tabIds.has(tabId) || seen.has(tabId)) return;
    seen.add(tabId);
    if (!tabIds.has(previousTabId)) userTab = previousTabId; // else two new tabs opened at once
    if (userTab) browser.tabs.update(userTab, { active: true }).catch(() => {}); // the user may have closed it
  };
  browser.tabs.onCreated.addListener(onCreated);
  browser.tabs.onActivated.addListener(onActivated);
  const lines = [];
  try {
    const { result, newTab } = await action();
    lines.push(result);
    await new Promise((r) => setTimeout(r, SETTLE_MS));
    // All tabs load at the same time. One after another could take longer than the server waits.
    const loads = [...tabIds].map(finishLoading);
    // A link to a new tab that Firefox did not open (see clickNow in content.js).
    const missing = newTab && tabIds.size === 1;
    if (missing && isBlocked(newTab, blockedSites)) {
      lines.push("The link was not opened: the user blocked this site in Fox Bridge.");
    } else if (missing) {
      // With an opener the new tab stays in the same container, so the user is signed in there too.
      const opener = await browser.tabs.get(before.id).catch(() => null); // the click may have closed it
      const tab = await browser.tabs.create({ url: newTab, active: false, windowId: before.windowId, openerTabId: opener?.id });
      tabIds.add(tab.id);
      seen.add(tab.id); // it opened in the background, so only the user can switch to it
      loads.push(waitForLoad(tab.id));
    }
    await Promise.all(loads);
  } finally {
    browser.tabs.onCreated.removeListener(onCreated);
    browser.tabs.onActivated.removeListener(onActivated);
  }
  const place = async (tab) => {
    const { title, url } = await tabInfo(tab);
    return `${title} | ${url.length > 80 ? url.slice(0, 77) + "..." : url}`; // long addresses waste space
  };
  const after = await browser.tabs.get(before.id).catch(() => null);
  if (!after) lines.push("The tab is closed.");
  else if (after.url !== before.url) lines.push(`The tab is now at: ${await place(after)}`);
  for (const id of [...tabIds].slice(1)) {
    const tab = await browser.tabs.get(id).catch(() => null);
    if (tab) lines.push(`Opened a new tab: ${id} | ${await place(tab)}`);
  }
  return lines.join("\n");
}

function orTimeout(promise, ms) {
  const timeout = new Promise((_, reject) => {
    setTimeout(() => reject(new Error("The page is still loading. Try again later, or take a screenshot.")), ms);
  });
  return Promise.race([promise, timeout]);
}

// Looks for elements, if asked again and again until something appears.
// The search runs from here because the page may change to another one meanwhile.
async function find({ tabId, query, wait = 0 }) {
  const { id } = await resolveTab(tabId); // the user may switch tabs while we wait
  const deadline = Date.now() + wait * 1000;
  while (true) {
    let answer, problem;
    try {
      const search = inPage(id, "find", { query, wait });
      // Firefox runs scripts in a page only after its text has arrived, which may take forever.
      answer = await (wait ? orTimeout(search, Math.max(deadline - Date.now(), 1000)) : search);
    } catch (err) { problem = err; }
    if (answer?.found) return answer.text;
    if (Date.now() >= deadline) {
      if (answer) return answer.text;
      throw problem || new Error("The page has changed. Try again.");
    }
    await new Promise((r) => setTimeout(r, FIND_AGAIN_MS));
    await resolveTab(id); // stop at once if the tab is closed or shows a blocked site
  }
}

async function runCommand(method, p) {
  switch (method) {
    case "tabs_list": {
      let tabs = await Promise.all((await browser.tabs.query(p.current_window ? { lastFocusedWindow: true } : {})).map(tabInfo));
      if (p.query) {
        const q = p.query.toLowerCase();
        tabs = tabs.filter((t) => `${t.title} ${t.url}`.toLowerCase().includes(q));
      }
      return tabs;
    }
    case "tab_new": {
      const url = p.url ? normalizeUrl(p.url) : undefined;
      if (url) checkAllowed(url);
      const tab = await browser.tabs.create({ url, active: !!p.active });
      if (p.url) await waitForLoad(tab.id);
      return tabInfo(await browser.tabs.get(tab.id));
    }
    case "tab_close":
      await browser.tabs.remove((await resolveTab(p.tabId)).id);
      return "closed";
    case "tab_activate": {
      const tab = await browser.tabs.update((await resolveTab(p.tabId)).id, { active: true });
      await browser.windows.update(tab.windowId, { focused: true });
      return tabInfo(tab);
    }
    case "navigate": {
      const tab = await resolveTab(p.tabId);
      checkAllowed(normalizeUrl(p.url));
      const loaded = waitForLoad(tab.id, tab.discarded);
      if (p.url === "back") await browser.tabs.goBack(tab.id);
      else if (p.url === "forward") await browser.tabs.goForward(tab.id);
      else await browser.tabs.update(tab.id, { url: normalizeUrl(p.url) });
      await loaded;
      return tabInfo(await browser.tabs.get(tab.id));
    }
    case "screenshot": {
      const tab = await resolveLoadedTab(p.tabId);
      // captureTab also works for background tabs, so the user stays on their tab.
      // scale 1 = one image pixel per CSS pixel, so x/y from the image work in click.
      const image = await browser.tabs.captureTab(tab.id, { format: "png", scale: 1 });
      await resolveTab(tab.id); // drop the image if the tab moved to a blocked site meanwhile
      return image;
    }
    case "get_page_text":
    case "read_page":
    case "click":
    case "type":
    case "press_key":
    case "upload":
    case "scroll":
      return inPage(p.tabId, method, p);
    case "find":
      return find(p);
    default:
      throw new Error(`Unknown command: ${method}`);
  }
}
