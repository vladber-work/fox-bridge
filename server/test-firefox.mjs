// Tests with a real Firefox: the server, the extension and a web page together.
// Firefox runs without a window, with a new empty profile.
// The extension is a temporary copy with its own id, key and port,
// so it cannot connect to your real server or read your real key.
// Run: cd server && npm run test:firefox
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import WebSocket, { WebSocketServer } from "ws";
import { callText, callTool, closeChats, freePort, newNonce, sleep, startChat, waitForStatus } from "./test-helpers.mjs";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "fox-bridge-firefox-"));
let chat, firefox, site, host, token, port;

// ---------- Test pages ----------

const PAGES = {
  "/": "<title>Start</title><h1>Start page</h1><a href='/second'>Go to second</a>",
  "/second": "<title>Second</title><h1>Second page</h1>",
  "/long": `<title>Long</title><p>${"a".repeat(8000)}</p><p>the end</p>`,
  "/form": `<title>Form</title>
    <form action="/sent">
      <input name="city" placeholder="City">
      <select name="size"><option>Small</option><option>Large</option></select>
      <button>Send</button>
    </form>
    <input type="password" aria-label="Secret" value="hunter2">
    <div contenteditable="true" aria-label="Editor"></div>`,
  "/sent": "<title>Sent</title><h1>Form sent</h1>",
  "/keys": `<title>Keys</title><button autofocus>Dialog</button><script>
    addEventListener("keydown", (e) => { document.title = e.key + " " + e.keyCode; });</script>`,
  "/svg": `<title>Svg</title><style>body { margin: 0 }</style>
    <svg width="100" height="100"><rect width="100" height="100"/></svg>
    <script>document.querySelector("svg").addEventListener("click", () => { document.title = "svg clicked"; });</script>`,
  "/svg-link": `<title>Svg link</title><style>body { margin: 0 }</style>
    <a href="/second"><svg width="100" height="100"><rect width="100" height="100"/></svg></a>`,
  "/closes": "<title>Closes</title><button onclick='window.close()'>Close me</button>",
};

function startSite() {
  site = http.createServer((req, res) => {
    const page = PAGES[req.url.split("?")[0]];
    res.writeHead(page ? 200 : 404, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html>${page || "not found"}`);
  });
  return new Promise((resolve) => site.listen(0, "127.0.0.1", () => resolve(`localhost:${site.address().port}`)));
}

// ---------- Firefox ----------

function copyExtension(token, port) {
  const dir = path.join(tempDir, "extension");
  fs.cpSync(fileURLToPath(new URL("../extension", import.meta.url)), dir, { recursive: true });
  const manifestFile = path.join(dir, "manifest.json");
  const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
  manifest.browser_specific_settings.gecko.id = "fox-bridge-test@example.com";
  manifest.background.scripts.push("test-settings.js");
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  // Does what a user does in the popup: saves the key and the port.
  fs.writeFileSync(path.join(dir, "test-settings.js"), `browser.storage.local.set(${JSON.stringify({ token, port })});`);
  return dir;
}

// Starts Firefox and installs the extension through WebDriver BiDi,
// the remote control protocol that is built into Firefox.
async function startFirefox(extensionDir) {
  const profile = path.join(tempDir, "profile");
  fs.mkdirSync(profile);
  // Lets the test page close its own tab.
  fs.writeFileSync(path.join(profile, "user.js"), 'user_pref("dom.allow_scripts_to_close_windows", true);\n');
  const macPath = "/Applications/Firefox.app/Contents/MacOS/firefox";
  const binary = process.env.FIREFOX || (process.platform === "darwin" ? macPath : "firefox");
  firefox = spawn(binary, ["--headless", "--no-remote", "--profile", profile, "--remote-debugging-port", "0"]);

  const address = await new Promise((resolve, reject) => {
    let output = "";
    firefox.stderr.on("data", (chunk) => {
      output += chunk;
      const match = output.match(/WebDriver BiDi listening on (ws:\S+)/);
      if (match) resolve(match[1]);
    });
    firefox.on("error", reject);
    firefox.on("close", () => reject(new Error(`Firefox stopped:\n${output}`)));
  });

  const bidi = new WebSocket(`${address}/session`);
  await new Promise((resolve, reject) => bidi.on("open", resolve).on("error", reject));
  const send = (id, method, params) => new Promise((resolve, reject) => {
    bidi.on("message", (raw) => {
      const reply = JSON.parse(raw);
      if (reply.id !== id) return;
      if (reply.type === "success") resolve(reply.result);
      else reject(new Error(`${method}: ${reply.message}`));
    });
    bidi.send(JSON.stringify({ id, method, params }));
  });
  await send(1, "session.new", { capabilities: {} });
  await send(2, "webExtension.install", { extensionData: { type: "path", path: extensionDir } });
}

before(async () => {
  host = await startSite();
  port = await freePort();
  const env = { FOX_BRIDGE_HOME: path.join(tempDir, "home"), FOX_BRIDGE_PORT: port };
  chat = await startChat(env);
  await waitForStatus(chat, /^Waiting/);
  token = fs.readFileSync(path.join(env.FOX_BRIDGE_HOME, "token"), "utf8").trim();
  await startFirefox(copyExtension(token, Number(port)));
  await waitForStatus(chat, /^Connected/, 100);
});

after(async () => {
  if (firefox?.exitCode === null) {
    const closed = new Promise((resolve) => firefox.on("close", resolve));
    firefox.kill();
    await closed;
  }
  await closeChats();
  site.close();
  site.closeAllConnections();
  fs.rmSync(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

// ---------- Helpers ----------

// Calls a tool and fails the test if the tool reports an error.
async function use(name, args) {
  const result = await callTool(chat, name, args);
  assert.ok(!result.isError, result.content[0].text);
  return result.content[0].text;
}

const open = (page) => use("navigate", { url: `http://${host}${page}` });

async function refOf(query) {
  const found = await use("read", { mode: "find", query });
  const ref = found.match(/ref_\d+/)?.[0];
  assert.ok(ref, found);
  return ref;
}

const title = async () => (await use("read", { mode: "text" })).match(/^Page: (.*)/)[1];

// ---------- Tests ----------

test("opens a page, reads it and waits for the next page after a click", async () => {
  assert.match(await open("/"), /Start/);
  assert.match(await use("read", { mode: "text" }), /Start page/);
  await use("act", { action: "click", ref: await refOf("Go to second") });
  assert.match(await use("read", { mode: "text" }), /Second page/);
  assert.match(await use("navigate", { url: "back" }), /Start/);
});

test("reads long text in parts", async () => {
  await open("/long");
  const first = await use("read", { mode: "text" });
  assert.match(first, /\[more: offset=8000\]$/);
  assert.doesNotMatch(first, /the end/);
  assert.match(await use("read", { mode: "text", offset: 8000 }), /the end$/);
});

test("fills in a form and sends it with Enter", async () => {
  await open("/form");
  const select = (await use("read", { mode: "elements" })).match(/(ref_\d+) combobox/)[1];
  assert.match(await use("act", { action: "type", ref: select, text: "Large" }), /value="Large"/);
  assert.match(await use("act", { action: "type", ref: await refOf("Editor"), text: "hello" }), /text="hello"/);
  await use("act", { action: "type", ref: await refOf("City"), text: "New York" });
  await use("act", { action: "key", key: "Enter" });
  assert.match(await use("read", { mode: "text" }), /sent\?city=New\+York&size=Large/);
});

test("does not type into password fields or show their value", async () => {
  await open("/form");
  const ref = await refOf("Secret");
  assert.match(await callText(chat, "act", { action: "type", ref, text: "x" }), /does not type into password fields/);
  assert.doesNotMatch(await use("read", { mode: "elements" }), /hunter2/);
});

test("sends keys with the old keyCode", async () => {
  await open("/keys");
  await use("act", { action: "key", key: "Escape" });
  assert.equal(await title(), "Escape 27");
});

test("takes a PNG screenshot", async () => {
  const { content } = await callTool(chat, "screenshot");
  assert.equal(content[0].mimeType, "image/png");
  assert.equal(Buffer.from(content[0].data, "base64").subarray(1, 4).toString(), "PNG");
});

test("opens, finds, activates and closes tabs", async () => {
  const id = Number.parseInt(await use("tabs", { action: "new", url: `http://${host}/second` }));
  assert.match(await use("tabs", { action: "list", query: "second" }), new RegExp(`^${id} \\| Second`));
  assert.match(await use("tabs", { action: "activate", tabId: id }), /\*/);
  await use("tabs", { action: "close", tabId: id });
  assert.equal(await use("tabs", { action: "list", query: "second" }), "No tabs match.");
});

test("opens local addresses without http://", async () => {
  const port = host.split(":")[1];
  for (const name of ["localhost", "127.0.0.1"]) {
    await open("/");
    assert.match(await use("navigate", { url: `${name}:${port}/second` }), /Second/);
  }
});

test("clicks an SVG image by coordinates", async () => {
  await open("/svg");
  await use("act", { action: "click", x: 50, y: 50 });
  assert.equal(await title(), "svg clicked");
  await open("/svg-link");
  await use("act", { action: "click", x: 50, y: 50 });
  assert.equal(await title(), "Second");
});

test("a click that closes its own tab is not an error", async () => {
  const tabId = Number.parseInt(await use("tabs", { action: "new", url: `http://${host}/closes` }));
  const found = await use("read", { mode: "find", query: "Close me", tabId });
  await use("act", { action: "click", ref: found.match(/ref_\d+/)[0], tabId });
  assert.equal(await use("tabs", { action: "list", query: "Closes" }), "No tabs match.");
});

test("does not wait for pages that load at once", async () => {
  await open("/");
  const started = Date.now();
  for (let i = 0; i < 5; i++) {
    const tab = await use("tabs", { action: "new", url: `http://${host}/second` });
    await use("tabs", { action: "close", tabId: Number.parseInt(tab) });
  }
  await use("navigate", { url: `http://${host}/#part` }); // same page, nothing to load
  assert.ok(Date.now() - started < 10000, `took ${Date.now() - started} ms`);
});

// Keep this test last: it stops the server.
test("the extension does not obey or trust a stranger on the port", { timeout: 15000 }, async (t) => {
  await chat.close();
  const stranger = new WebSocketServer({ host: "127.0.0.1", port: Number(port) });
  t.after(() => {
    for (const ws of stranger.clients) ws.terminate();
    stranger.close();
  });
  const received = [];
  const ws = await new Promise((resolve) => stranger.on("connection", resolve)); // the extension reconnects
  ws.on("message", (raw) => received.push(String(raw)));
  const closed = new Promise((resolve) => ws.on("close", resolve));

  ws.send(JSON.stringify({ type: "welcome" }));
  ws.send(JSON.stringify({ id: 1, method: "tabs_list", params: {} }));
  await sleep(1000);
  assert.equal(received.length, 1, `the extension answered: ${received[1]}`);
  assert.ok(!received[0].includes(token), "the key was sent");

  ws.send(JSON.stringify({ type: "challenge", nonce: newNonce(), proof: "0".repeat(64) }));
  await closed; // a wrong proof ends the connection
  assert.equal(received.length, 1);
});
