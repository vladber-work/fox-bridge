// Fox Bridge background script.
// Keeps a WebSocket connection to the local Fox Bridge server
// and runs the commands it sends (open tabs, read pages, click, type).

const DEFAULT_PORT = 17320;
const RETRY_MS = 3000;
const LOAD_TIMEOUT_MS = 20000;

let ws = null;
let state = "off"; // off | no-key | connecting | connected | bad-key
let retryTimer = null;
let serverHasChat = false; // an older server cannot answer the side panel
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

const getStatus = () => ({ state, chat: serverHasChat });

function setState(next) {
  state = next;
  const badge = { connected: "ON", "bad-key": "KEY", "no-key": "KEY" }[next] || "";
  browser.browserAction.setBadgeText({ text: badge });
  browser.browserAction.setBadgeBackgroundColor({ color: next === "connected" ? "#2e7d32" : "#c62828" });
  browser.runtime.sendMessage({ type: "status", ...getStatus() }).catch(() => {}); // popup and panel may be closed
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

async function connect() {
  disconnect();
  const { enabled, token, port, blockedSites: sites } = await getSettings();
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
      socket.send(JSON.stringify({ type: "proof", proof: await makeProof(token, "client", nonce, msg.nonce) }));
      return;
    }
    if (msg.type === "welcome") {
      serverHasChat = Boolean(msg.chat);
      return setState("connected");
    }
    if (msg.type === "chatEvent") {
      questions.get(msg.id)?.port.postMessage(msg);
      if (["done", "stopped", "error"].includes(msg.event)) forgetQuestion(msg.id);
      return;
    }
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

// The side panel keeps its chats in the same storage. They must not restart the connection.
browser.storage.onChanged.addListener((changes) => {
  if (["enabled", "token", "port", "blockedSites"].some((name) => name in changes)) connect();
});

browser.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === "getStatus") return getManaged().then((m) => ({ ...getStatus(), managed: Boolean(m.token) }));
  if (msg && msg.type === "reconnect") { connect(); return Promise.resolve({ ok: true }); }
});

// ---------- Side panel ----------

const questions = new Map(); // question id -> the panel that waits for the answer

const permissions = new Map(); // permission id -> { questionId, site, resolve }

function forgetQuestion(id) {
  questions.delete(id);
  for (const [permissionId, { questionId, resolve }] of permissions) {
    if (questionId !== id) continue;
    permissions.delete(permissionId);
    resolve(false);
  }
}

// Shows the buttons in the panel and waits for the click, unless the user has
// already allowed everything on this site.
async function askPermission({ questionId, tool, input, tabId }) {
  const text = await describeAction(tool, input, tabId);
  const site = await siteOfAction(tool, input, tabId);
  const panel = questions.get(questionId);
  if (!panel) throw new Error("The side panel is closed, so the user cannot allow this.");
  if (site && panel.sites.has(site)) {
    panel.port.postMessage({ id: questionId, event: "step", text: `Allowed on this site: ${text}` });
    return true;
  }
  const permissionId = crypto.randomUUID();
  return new Promise((resolve) => {
    permissions.set(permissionId, { questionId, site, resolve });
    panel.port.postMessage({ id: questionId, event: "permission", permissionId, text, site: site && new URL(site).host });
  });
}

// The site that the user can allow as a whole, or null if this action always needs a question:
// the tab list, closing and switching tabs, and "back", which can lead to any site.
async function siteOfAction(tool, { action, url, tabId }, panelTab) {
  let address;
  if (tool === "navigate" || (tool === "tabs" && action === "new")) {
    if (!url || url === "back" || url === "forward") return null;
    address = normalizeUrl(url);
  } else if (tool === "tabs") {
    return null;
  } else {
    address = (await resolveTab(tabId ?? panelTab)).url;
  }
  const { protocol, origin } = new URL(address);
  return protocol === "https:" || protocol === "http:" ? origin : null;
}

// Tells the user what will happen. Names and addresses come from Firefox and
// the page, never from Claude: a page could have tricked Claude.
async function describeAction(tool, input, panelTab) {
  const { action, url } = input;
  if (tool === "tabs" && action === "list") return "See the titles and addresses of your open tabs";
  if (tool === "tabs" && action === "new") return url ? `Open ${normalizeUrl(url)} in a new tab` : "Open a new tab";

  const tab = await resolveTab(input.tabId ?? panelTab);
  const named = `the tab "${tab.title}" (${tab.url})`;
  const where = tab.id === panelTab ? "" : ` in ${named}`;
  if (tool === "tabs" && action === "close") return `Close ${named}`;
  if (tool === "tabs" && action === "activate") return `Switch to ${named}`;
  if (tool === "read" || tool === "screenshot") return `Read ${named}`;
  if (tool === "navigate") {
    if (url === "back" || url === "forward") return `Go ${url}${where}`;
    return `Open ${normalizeUrl(url)}${where || " in this tab"}`;
  }
  if (tool === "act") {
    if (action === "scroll") return `Scroll${where}`;
    const target = `${await inPage(tab.id, "describe_target", input)} on ${new URL(tab.url).host}${where}`;
    if (action === "click") return `Click ${target}`;
    if (action === "key") return `Press ${input.key} in ${target}`;
    if (action === "type") return `${input.clear ? "Replace the text with" : "Type"} "${input.text}" in ${target}`;
  }
  throw new Error(`Unknown action: ${tool} ${action || ""}`);
}

// Every window has its own panel. A panel keeps a port open while it is visible.
browser.runtime.onConnect.addListener((port) => {
  const panel = { port, sessionId: null, sites: new Set() }; // sites: allowed until another chat starts
  const send = (msg) => { if (state === "connected") ws.send(JSON.stringify(msg)); };
  port.onMessage.addListener((msg) => {
    if (msg.type === "permissionAnswer") {
      const permission = permissions.get(msg.permissionId);
      if (msg.wholeSite && permission?.site) panel.sites.add(permission.site);
      permission?.resolve(msg.allow === true);
      permissions.delete(msg.permissionId);
      return;
    }
    if (msg.type === "chat") {
      if (msg.sessionId !== panel.sessionId) panel.sites.clear();
      panel.sessionId = msg.sessionId;
      questions.set(msg.id, panel);
    }
    send(msg); // chat or chatStop
  });
  // The user closed the panel, so nobody needs the answer.
  port.onDisconnect.addListener(() => {
    for (const [id, owner] of questions) {
      if (owner !== panel) continue;
      forgetQuestion(id);
      send({ type: "chatStop", id });
    }
  });
});

connect();

// ---------- Blocked sites ----------

// A blocked site covers its subdomains: "bank.com" also blocks "my.bank.com".
function isBlocked(url) {
  let host;
  try { host = new URL(url).hostname.replace(/\.$/, ""); } catch { return false; } // "bank.com." is the same site
  return blockedSites.some((site) => host === site || host.endsWith("." + site));
}

function checkAllowed(url) {
  if (isBlocked(url)) throw new Error("The user blocked this site in Fox Bridge. Do not try to open or read it in another way. Use a new tab for other sites.");
}

// ---------- Commands ----------

// Every command on a tab gets it from here, so blocked sites are checked in one place.
async function resolveTab(tabId) {
  const [tab] = tabId !== undefined
    ? [await browser.tabs.get(tabId)]
    : await browser.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) throw new Error("No active tab");
  checkAllowed(tab.url);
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
      resolve();
    };
    const listener = (id, info) => {
      if (id !== tabId) return;
      if (info.status === "loading") sawLoading = true;
      else if (sawLoading && info.status === "complete") done();
    };
    const timer = setTimeout(done, LOAD_TIMEOUT_MS);
    browser.tabs.onUpdated.addListener(listener);
  });
}

function normalizeUrl(url) {
  // Local development servers rarely have https.
  if (/^(localhost|127\.0\.0\.1)([:/]|$)/i.test(url)) return "http://" + url;
  if (/^[a-z][a-z0-9+.-]*:/i.test(url)) return url;
  return "https://" + url;
}

// Titles and addresses can be private too ("Inbox (3)"), so hide them for blocked sites.
function tabInfo(t) {
  const blocked = isBlocked(t.url);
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
    await browser.tabs.executeScript(tab.id, { file: "content.js" });
  } catch (err) {
    throw new Error(`Firefox does not allow extensions on this page (${tab.url}). ${err.message}`);
  }
  const send = async () => {
    const reply = await browser.tabs.sendMessage(tab.id, { foxBridge: true, method, params, host: new URL(tab.url).host });
    if (reply && reply.error) throw new Error(reply.error);
    return reply && reply.result;
  };
  return ACTIONS.has(method) ? withOutcome(tab, send) : send();
}

// Commands that may change the page. After them, give the page a moment
// and wait for a new page to load if the action started one.
const ACTIONS = new Set(["click", "type", "press_key"]);
const SETTLE_MS = 400;
const FIND_AGAIN_MS = 250;

async function settle(tabId) {
  await new Promise((r) => setTimeout(r, SETTLE_MS));
  const tab = await browser.tabs.get(tabId).catch(() => null); // the action may have closed the tab
  if (tab && tab.status === "loading") await waitForLoad(tabId);
}

// Does an action and adds to its answer where it led, so Claude does not have to look:
// another address, a new tab, or a closed tab.
async function withOutcome(before, action) {
  const opened = [];
  const onCreated = (tab) => { if (tab.openerTabId === before.id) opened.push(tab.id); };
  // Firefox shows the new tab. If Claude works in the background, go back to the user's tab.
  const onActivated = ({ tabId, previousTabId }) => {
    if (!opened.includes(tabId) || !previousTabId || previousTabId === before.id) return;
    browser.tabs.update(previousTabId, { active: true }).catch(() => {}); // the user may have closed it
  };
  browser.tabs.onCreated.addListener(onCreated);
  browser.tabs.onActivated.addListener(onActivated);
  let answer;
  try {
    answer = await action();
    await settle(before.id);
  } finally {
    browser.tabs.onCreated.removeListener(onCreated);
    browser.tabs.onActivated.removeListener(onActivated);
  }
  const lines = [answer];
  const place = (tab) => { const { title, url } = tabInfo(tab); return `${title} | ${url}`; };
  const after = await browser.tabs.get(before.id).catch(() => null);
  if (!after) lines.push("The tab is closed.");
  else if (after.url !== before.url) lines.push(`The tab is now at: ${place(after)}`);
  for (const id of opened) {
    let tab = await browser.tabs.get(id).catch(() => null);
    if (tab?.status === "loading") {
      await waitForLoad(id);
      tab = await browser.tabs.get(id).catch(() => null);
    }
    if (tab) lines.push(`Opened a new tab: ${id} | ${place(tab)}`);
  }
  return lines.join("\n");
}

// Looks for elements, if asked again and again until something appears.
// The search runs from here because the page may change to another one meanwhile.
async function find({ tabId, query, wait = 0 }) {
  const { id } = await resolveTab(tabId); // the user may switch tabs while we wait
  const deadline = Date.now() + wait * 1000;
  while (true) {
    let answer, problem;
    try { answer = await inPage(id, "find", { query, wait }); } catch (err) { problem = err; }
    if (answer?.found) return answer.text;
    if (Date.now() >= deadline) {
      if (problem) throw problem;
      return answer.text;
    }
    await new Promise((r) => setTimeout(r, FIND_AGAIN_MS));
    await resolveTab(id); // stop at once if the tab is closed or shows a blocked site
  }
}

async function runCommand(method, p) {
  switch (method) {
    case "tabs_list": {
      let tabs = (await browser.tabs.query(p.current_window ? { lastFocusedWindow: true } : {})).map(tabInfo);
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
    case "scroll":
      return inPage(p.tabId, method, p);
    case "find":
      return find(p);
    case "ask_permission":
      return askPermission(p);
    default:
      throw new Error(`Unknown command: ${method}`);
  }
}
