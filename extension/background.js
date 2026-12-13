// Fox Bridge background script.
// Keeps a WebSocket connection to the local Fox Bridge server
// and runs the commands it sends (open tabs, read pages, click, type).

const DEFAULT_PORT = 17320;
const RETRY_MS = 3000;
const LOAD_TIMEOUT_MS = 20000;

let ws = null;
let state = "off"; // off | no-key | connecting | connected | bad-key
let retryTimer = null;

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
  const s = await browser.storage.local.get({ enabled: true, token: "", port: DEFAULT_PORT });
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

async function connect() {
  disconnect();
  const { enabled, token, port } = await getSettings();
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

browser.storage.onChanged.addListener(() => connect());

browser.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === "getStatus") return getManaged().then((m) => ({ state, managed: Boolean(m.token) }));
  if (msg && msg.type === "reconnect") { connect(); return Promise.resolve({ ok: true }); }
});

connect();

// ---------- Commands ----------

async function resolveTab(tabId) {
  if (tabId !== undefined) return browser.tabs.get(tabId);
  const [tab] = await browser.tabs.query({ active: true, lastFocusedWindow: true });
  if (!tab) throw new Error("No active tab");
  return tab;
}

// Resolves when the tab finishes loading (or after a timeout, without failing).
function waitForLoad(tabId) {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      browser.tabs.onUpdated.removeListener(listener);
      resolve();
    };
    const listener = (id, info) => { if (id === tabId && info.status === "complete") done(); };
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

const tabInfo = (t) => ({ id: t.id, title: t.title, url: t.url, active: t.active, windowId: t.windowId });

// Runs a command inside the page through content.js.
async function inPage(tabId, method, params) {
  const tab = await resolveTab(tabId);
  try {
    await browser.tabs.executeScript(tab.id, { file: "content.js" });
  } catch (err) {
    throw new Error(`Firefox does not allow extensions on this page (${tab.url}). ${err.message}`);
  }
  const reply = await browser.tabs.sendMessage(tab.id, { foxBridge: true, method, params });
  if (reply && reply.error) throw new Error(reply.error);
  if (ACTIONS.has(method)) await settle(tab.id);
  return reply && reply.result;
}

// Commands that may change the page. After them, give the page a moment
// and wait for a new page to load if the action started one.
const ACTIONS = new Set(["click", "type", "press_key"]);
const SETTLE_MS = 400;

async function settle(tabId) {
  await new Promise((r) => setTimeout(r, SETTLE_MS));
  const tab = await browser.tabs.get(tabId).catch(() => null); // the action may have closed the tab
  if (tab && tab.status === "loading") await waitForLoad(tabId);
}

async function runCommand(method, p) {
  switch (method) {
    case "tabs_list": {
      let tabs = await browser.tabs.query(p.current_window ? { lastFocusedWindow: true } : {});
      if (p.query) {
        const q = p.query.toLowerCase();
        tabs = tabs.filter((t) => `${t.title} ${t.url}`.toLowerCase().includes(q));
      }
      return tabs.map(tabInfo);
    }
    case "tab_new": {
      const tab = await browser.tabs.create({ url: p.url ? normalizeUrl(p.url) : undefined, active: !!p.active });
      if (p.url) await waitForLoad(tab.id);
      return tabInfo(await browser.tabs.get(tab.id));
    }
    case "tab_close":
      await browser.tabs.remove(p.tabId);
      return "closed";
    case "tab_activate": {
      const tab = await browser.tabs.update(p.tabId, { active: true });
      await browser.windows.update(tab.windowId, { focused: true });
      return tabInfo(tab);
    }
    case "navigate": {
      const tab = await resolveTab(p.tabId);
      const loaded = waitForLoad(tab.id);
      if (p.url === "back") await browser.tabs.goBack(tab.id);
      else if (p.url === "forward") await browser.tabs.goForward(tab.id);
      else await browser.tabs.update(tab.id, { url: normalizeUrl(p.url) });
      await loaded;
      return tabInfo(await browser.tabs.get(tab.id));
    }
    case "screenshot": {
      const tab = await resolveTab(p.tabId);
      if (!tab.active) {
        await browser.tabs.update(tab.id, { active: true });
        await new Promise((r) => setTimeout(r, 300)); // let the tab paint
      }
      // scale 1 = one image pixel per CSS pixel, so x/y from the image work in click.
      return browser.tabs.captureVisibleTab(tab.windowId, { format: "png", scale: 1 });
    }
    case "get_page_text":
    case "read_page":
    case "find":
    case "click":
    case "type":
    case "press_key":
    case "scroll":
      return inPage(p.tabId, method, p);
    default:
      throw new Error(`Unknown command: ${method}`);
  }
}
