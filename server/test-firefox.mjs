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
import { callText, callTool, closeChats, freePort, newNonce, sleep, startChat, waitForStatus, writeFakeClaude } from "./test-helpers.mjs";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "fox-bridge-firefox-"));
// Firefox gives every extension a random address. A fixed one lets the tests open the popup.
const TEST_ID = "fox-bridge-test@example.com";
const TEST_UUID = "11111111-2222-4333-8444-555555555555";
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
  "/sleeps": "<title>Sleeps</title><h1>Awake again</h1>",
  "/closes": "<title>Closes</title><button onclick='window.close()'>Close me</button>",
  // A long page with a box that scrolls on its own.
  "/box": `<title>Box</title><style>body { margin: 0; height: 5000px; scroll-behavior: smooth }</style>
    <div id="box" aria-label="Terms" style="height: 200px; overflow: auto; scroll-behavior: smooth">
      <p style="height: 900px">Rules</p><button>Accept</button></div>
    <script>setInterval(() => { document.title = "page " + Math.round(scrollY) + " box " + Math.round(box.scrollTop); }, 20);</script>`,
  // Like many web apps and open dialogs: the page itself does not scroll.
  "/app": `<title>App</title><style>body { margin: 0; height: 3000px; overflow: hidden }</style>
    <div style="height: 50px; overflow: auto"><p style="height: 400px">Small</p></div>
    <div id="box" style="height: 300px; overflow: auto"><p style="height: 900px">Messages</p></div>
    <script>setInterval(() => { document.title = "page " + Math.round(scrollY) + " box " + Math.round(box.scrollTop); }, 20);</script>`,
  "/frame": `<title>Frame</title><style>body { margin: 0 }</style><iframe src="/long" width="300" height="200"></iframe>`,
  "/two-forms": `<title>Two forms</title><style>body { margin: 0 }</style>
    <form action="/sent"><input name="search" aria-label="Search" style="display: block; width: 200px; height: 40px; box-sizing: border-box"></form>
    <form action="/paid"><input name="card" aria-label="Card" autofocus></form><h2>Plain</h2>`,
  "/paid": "<title>Paid</title><h1>Paid</h1>",
  "/covered": `<title>Covered</title><style>body { margin: 0 }</style>
    <button onclick="document.title = 'bought'">Buy</button>
    <div id="cookies" style="position: fixed; inset: 0; background: white">
      <button style="margin-top: 100px" onclick="cookies.remove()">Accept cookies</button></div>`,
  "/clickable": `<title>Clickable</title><button disabled onclick="document.title = 'sent'">Send order</button>
    <label style="position: relative; display: block"><input type="checkbox" onchange="document.title = 'agreed'">
      <span style="position: absolute; inset: 0; background: white">I agree</span></label>
    <p style="width: 260px; font: 16px monospace">Some words here <a href="#wrapped">a wrapped link</a> <a href="#other">and other words</a></p>`,
  "/links": `<title>Links</title><a href="/second">Same tab</a> <a href="/second" target="_blank">Other tab</a>
    <button onclick="history.pushState(null, '', '/step-two'); document.title = 'Step two'">Next step</button><button>Nothing</button>
    <button onclick="window.close()">Close this tab</button>`,
  // The answer of the site comes late: on the same page, or on the next one.
  "/slow": `<title>Slow</title><h1>Loading</h1><script>
    setTimeout(() => document.body.insertAdjacentHTML("beforeend", "<p>Order sent</p><button>Track order</button>"), 1500);</script>`,
  "/slow-next": `<title>Slow next</title><h1>Paying</h1><script>setTimeout(() => { location.href = "/paid"; }, 1200);</script>`,
  "/many": `<title>Many</title>${Array.from({ length: 230 }, (_, i) => `<button>Item ${i + 1}</button> `).join("")}`,
  "/feed": "<title>Feed</title><nav>Menu</nav><article>First post<article>A comment</article></article><article>Second post</article>",
  "/post": "<title>Post</title><nav>Menu</nav><article>Only post<article>A comment</article></article>",
};

function startSite() {
  site = http.createServer((req, res) => {
    const [name, query] = req.url.split("?");
    if (name === "/redirect") return res.writeHead(302, { location: decodeURIComponent(query) }).end();
    const page = name === "/leads-to" ? `<title>Leads to</title><button onclick="location.href = decodeURIComponent(location.search.slice(1))">Go</button>` : PAGES[name];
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
  manifest.browser_specific_settings.gecko.id = TEST_ID;
  manifest.background.scripts.push("test-settings.js");
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  // Does what a user does in the popup: saves the key and the port.
  fs.writeFileSync(path.join(dir, "test-settings.js"), `browser.storage.local.set(${JSON.stringify({ token, port })});
    // Unloads /sleeps pages once per URL, like Firefox does with old tabs after a restart.
    const slept = new Set();
    browser.tabs.onUpdated.addListener((id, info, tab) => {
      if (info.status !== "complete" || !tab.url.includes("/sleeps") || slept.has(tab.url)) return;
      slept.add(tab.url);
      setTimeout(() => browser.tabs.discard(id), 300);
    });`);
  // Acts like a user in the real popup: types the text after # into the list and clicks Save.
  fs.appendFileSync(path.join(dir, "popup.html"), '<script src="test-popup.js"></script>');
  fs.writeFileSync(path.join(dir, "test-popup.js"), `setTimeout(() => {
    $("blocked").value = decodeURIComponent(location.hash.slice(1));
    $("save").click();
    setTimeout(() => { document.title = "Popup: " + $("status").textContent + " / " + $("blocked").value; }, 300);
  }, 300);`); // the popup needs a moment to load its settings
  // Acts like a user in the side panel. After # comes a list of steps: a question to send,
  // or STOP, NEW, ALLOW, DENY, SITE (allow the whole site), HISTORY (stays there), OPEN (the newest chat), DELETE (all chats), OPUS. The tab title then shows all messages, and [ready] when Claude is not working.
  fs.appendFileSync(path.join(dir, "panel.html"), '<script src="test-panel.js"></script>');
  fs.writeFileSync(path.join(dir, "test-panel.js"), `(async () => {
    const until = async (check) => { while (!check()) await new Promise((r) => setTimeout(r, 50)); };
    setInterval(() => {
      const messages = [...document.querySelectorAll(".message")].map((m) => m.className.slice(8) + ": " + m.textContent);
      if (!$("history").hidden) messages.unshift("HISTORY " + $("history").innerText);
      document.title = "Panel " + (finished && !waiting ? "[ready] " : "") + messages.join(" | ");
    }, 50);
    let finished = false;
    await until(() => connected);
    for (const step of JSON.parse(decodeURIComponent(location.hash.slice(1)))) {
      if (step === "STOP") {
        await until(() => document.querySelector(".claude"));
        $("send").click();
      } else if (["ALLOW", "DENY", "SITE"].includes(step)) {
        await until(() => document.querySelector(".permission"));
        document.querySelector("." + step.toLowerCase()).click();
      } else if (["HISTORY", "OPEN", "DELETE"].includes(step)) {
        await until(() => !waiting);
        await new Promise((r) => setTimeout(r, 200)); // the chat is being saved
        $("toggle").click();
        await until(() => !$("history").hidden);
        if (step === "OPEN") document.querySelector("#history button").click();
        if (step === "DELETE") $("delete").click();
        if (step !== "HISTORY") await until(() => $("history").hidden); // a user cannot type before that
      } else if (step === "OPUS") {
        $("model").value = "opus";
        $("model").dispatchEvent(new Event("change"));
      } else if (step === "NEW") {
        await until(() => !waiting);
        $("new").click();
      } else {
        await until(() => !waiting);
        $("question").value = step;
        $("send").click();
      }
    }
    finished = true;
  })();`);
  return dir;
}

// Starts Firefox and installs the extension through WebDriver BiDi,
// the remote control protocol that is built into Firefox.
async function startFirefox(extensionDir) {
  const profile = path.join(tempDir, "profile");
  fs.mkdirSync(profile);
  const prefs = {
    "dom.allow_scripts_to_close_windows": true, // for the page that closes its own tab
    "extensions.webextensions.uuids": JSON.stringify({ [TEST_ID]: TEST_UUID }),
  };
  const lines = Object.entries(prefs).map(([name, value]) => `user_pref("${name}", ${JSON.stringify(value)});\n`);
  fs.writeFileSync(path.join(profile, "user.js"), lines.join(""));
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

  const socket = new WebSocket(`${address}/session`);
  await new Promise((resolve, reject) => socket.on("open", resolve).on("error", reject));
  let nextId = 1;
  const bidi = (method, params) => new Promise((resolve, reject) => {
    const id = nextId++;
    const onMessage = (raw) => {
      const reply = JSON.parse(raw);
      if (reply.id !== id) return;
      socket.off("message", onMessage);
      if (reply.type === "success") resolve(reply.result);
      else reject(new Error(`${method}: ${reply.message}`));
    };
    socket.on("message", onMessage);
    socket.send(JSON.stringify({ id, method, params }));
  });
  await bidi("session.new", { capabilities: {} });
  await bidi("webExtension.install", { extensionData: { type: "path", path: extensionDir } });
}

before(async () => {
  host = await startSite();
  port = await freePort();
  const env = {
    FOX_BRIDGE_HOME: path.join(tempDir, "home"),
    FOX_BRIDGE_PORT: port,
    FOX_BRIDGE_CLAUDE: writeFakeClaude(path.join(tempDir, "claude.cjs")),
  };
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

test("works in a background tab without switching to it", async () => {
  await open("/");
  const front = (await callTool(chat, "screenshot")).content[0].data;
  const tabId = Number.parseInt(await use("tabs", { action: "new", url: `http://${host}/form` }));
  const { content } = await callTool(chat, "screenshot", { tabId });
  assert.equal(content[0].type, "image", content[0].text);
  assert.notEqual(content[0].data, front); // the picture shows the other tab

  const found = await use("read", { mode: "find", query: "City", tabId });
  await use("act", { action: "type", ref: found.match(/ref_\d+/)[0], text: "Oslo", tabId });
  await use("act", { action: "key", key: "Enter", tabId });
  assert.match(await use("read", { mode: "text", tabId }), /sent\?city=Oslo/);

  assert.match(await use("tabs", { action: "list", query: "Start" }), /\*/); // still the active tab
  await use("tabs", { action: "close", tabId });
});

test("wakes up a tab that Firefox has unloaded", { timeout: 20000 }, async () => {
  await open("/");
  const tabId = Number.parseInt(await use("tabs", { action: "new", url: `http://${host}/sleeps` }));
  await sleep(1000); // the tab is unloaded now
  assert.match(await use("read", { mode: "text", tabId }), /Awake again/);
  assert.match(await use("tabs", { action: "list", query: "Start" }), /\*/);
  await use("tabs", { action: "close", tabId });

  const navTab = Number.parseInt(await use("tabs", { action: "new", url: `http://${host}/sleeps?nav` }));
  await sleep(1000); // the tab is unloaded now
  assert.match(await use("navigate", { url: `http://${host}/second`, tabId: navTab }), /\| Second \|/);
  await use("tabs", { action: "close", tabId: navTab });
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

// The scroll pages show their real positions in the title a moment later.
async function scrollState() {
  await sleep(100);
  return title();
}

test("scrolls a box inside the page", async () => {
  await open("/box");
  const terms = (await use("read", { mode: "elements" })).match(/(ref_\d+) scroll area "Terms"/)[1];

  // By coordinates, like a mouse wheel over the box.
  assert.match(await use("act", { action: "scroll", direction: "down", x: 50, y: 50 }), /y=160 of \d+/);
  assert.equal(await scrollState(), "page 0 box 160");
  // By the ref of the box itself, or of something inside it.
  await use("act", { action: "scroll", direction: "up", ref: terms });
  assert.equal(await scrollState(), "page 0 box 0");
  assert.match(await use("act", { action: "scroll", direction: "down", amount: 50, ref: await refOf("Accept") }), /the end/);
  assert.match(await use("act", { action: "scroll", direction: "down", x: 50, y: 50 }), /Cannot scroll down/);
  assert.match(await scrollState(), /^page 0 box [1-9]/);

  // Without a place the page moves, and the answer already has the new position.
  const answer = await use("act", { action: "scroll", direction: "down" });
  const y = answer.match(/y=(\d+)/)[1];
  assert.notEqual(y, "0");
  assert.match(await scrollState(), new RegExp(`^page ${y} box`));
});

test("a ref without a direction is only brought into view", async () => {
  await open("/box");
  assert.match(await use("act", { action: "scroll", ref: await refOf("Accept") }), /Scrolled to ref_/);
  assert.match(await scrollState(), /box [1-9]/);
});

test("scrolls the biggest box when the page itself does not scroll", async () => {
  await open("/app");
  await use("act", { action: "scroll", direction: "down" });
  assert.equal(await scrollState(), "page 0 box 240");
});

test("says that it cannot scroll inside a frame", async () => {
  await open("/frame");
  assert.match(await callText(chat, "act", { action: "scroll", direction: "down", x: 50, y: 50 }), /frame/);
});

test("sends keys and text to the chosen element, not to the focused one", async () => {
  await open("/two-forms");
  await use("act", { action: "key", key: "Enter", ref: await refOf("Search") });
  assert.equal(await title(), "Sent");

  await open("/two-forms");
  await use("act", { action: "type", text: "fox", x: 20, y: 20 });
  await use("act", { action: "key", key: "Enter", x: 20, y: 20 });
  assert.match(await use("read", { mode: "text" }), /sent\?search=fox/);

  // Not a field: no key goes anywhere.
  await open("/two-forms");
  const heading = (await use("read", { mode: "elements" })).match(/(ref_\d+) heading/)[1];
  assert.match(await callText(chat, "act", { action: "key", key: "Enter", ref: heading }), /cannot take keys/);
  assert.equal(await title(), "Two forms");
});

test("does not click through something that covers the element", async () => {
  await open("/covered");
  const buy = await refOf("Buy");
  const answer = await callText(chat, "act", { action: "click", ref: buy });
  assert.match(answer, /covered by/);
  assert.equal(await title(), "Covered");
  await use("act", { action: "click", ref: await refOf("Accept cookies") });
  await use("act", { action: "click", ref: buy });
  assert.equal(await title(), "bought");
});

test("reports a disabled button and still clicks labels and wrapped links", async () => {
  await open("/clickable");
  assert.match(await callText(chat, "act", { action: "click", ref: await refOf("Send order") }), /is disabled/);
  assert.equal(await title(), "Clickable");
  await use("act", { action: "click", ref: (await use("read", { mode: "elements" })).match(/(ref_\d+) checkbox/)[1] });
  assert.equal(await title(), "agreed");
  await use("act", { action: "click", ref: await refOf("a wrapped link") });
  assert.match(await use("read", { mode: "text" }), /#wrapped/);
});

test("reads all articles of a feed, but only the article of a post", async () => {
  await open("/feed");
  assert.match(await use("read", { mode: "text" }), /First post[^]*Second post/);
  await open("/post");
  assert.doesNotMatch(await use("read", { mode: "text" }), /Menu/);
});

test("says where an action led", async () => {
  const click = async (name) => use("act", { action: "click", ref: await refOf(name) });
  await open("/links");
  assert.match(await click("Same tab"), /The tab is now at: Second \| http:\S+\/second$/);
  await open("/links");
  assert.match(await click("Next step"), /The tab is now at: Step two \| http:\S+\/step-two$/);
  await open("/links");
  assert.doesNotMatch(await click("Nothing"), /now at|new tab/);

  const answer = await click("Other tab");
  const id = Number(answer.match(/Opened a new tab: (\d+) \| Second \| http:\S+\/second$/)?.[1]);
  assert.ok(id, answer);
  await use("tabs", { action: "close", tabId: id });

  await open("/two-forms");
  assert.match(await use("act", { action: "key", key: "Enter", ref: await refOf("Search") }), /now at: Sent \|/);

  const tabId = Number.parseInt(await use("tabs", { action: "new", url: `http://${host}/links` }));
  const found = await use("read", { mode: "find", query: "Close this", tabId });
  assert.match(await use("act", { action: "click", ref: found.match(/ref_\d+/)[0], tabId }), /The tab is closed/);
});

test("a new tab that Claude opens with a click does not take the user away", async () => {
  await open("/");
  const tabId = Number.parseInt(await use("tabs", { action: "new", url: `http://${host}/links` }));
  const found = await use("read", { mode: "find", query: "Other tab", tabId });
  const answer = await use("act", { action: "click", ref: found.match(/ref_\d+/)[0], tabId });
  const newTab = Number(answer.match(/Opened a new tab: (\d+)/)[1]);
  assert.match(await use("tabs", { action: "list", query: "Start" }), /\*/); // still the active tab
  await use("tabs", { action: "close", tabId: newTab });
  await use("tabs", { action: "close", tabId });
});

test("waits until something appears, also on the next page", async () => {
  await open("/slow");
  assert.match(await use("read", { mode: "find", query: "Track order" }), /Nothing matches/);
  assert.match(await use("read", { mode: "find", query: "Track order", wait: 10 }), /ref_\d+ button "Track order"/);
  await open("/slow-next");
  assert.match(await use("read", { mode: "find", query: "Paid", wait: 10 }), /URL: \S+\/paid\n/);

  const started = Date.now();
  assert.match(await use("read", { mode: "find", query: "Never here", wait: 1 }), /Nothing matches "Never here" after 1 s/);
  assert.ok(Date.now() - started < 3000);
});

test("reads a long list of elements in parts", async () => {
  await open("/many");
  const first = await use("read", { mode: "elements" });
  assert.match(first, /"Item 100"\n\[more: offset=100 of 230\]$/);
  assert.doesNotMatch(first, /"Item 101"/);
  assert.match(await use("read", { mode: "elements", offset: 200 }), /\nref_\d+ button "Item 201"[^]*"Item 230"$/);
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

// Saves the list of blocked sites in the popup and returns what the popup shows.
async function saveBlockedSites(lines) {
  const url = `moz-extension://${TEST_UUID}/popup.html#${encodeURIComponent(lines)}`;
  const tabId = Number.parseInt(await use("tabs", { action: "new", url }));
  let shown = "";
  // Saving reconnects the extension, so some of these calls may fail.
  for (let i = 0; i < 50 && !shown.includes("Popup:"); i++) {
    await sleep(100);
    shown = await callText(chat, "tabs", { action: "list", query: "Popup:" });
  }
  await use("tabs", { action: "close", tabId });
  return shown;
}

test("blocks the sites from the popup, with their subdomains", async () => {
  const sitePort = host.split(":")[1];
  const secret = (name) => `http://${name}:${sitePort}/second`;
  // The user already has a private page open.
  const privateTab = Number.parseInt(await use("tabs", { action: "new", url: secret("my.private.localhost") }));
  await open("/");
  assert.match(await saveBlockedSites("https://www.Private.localhost/login\n\n"), / \/ private\.localhost \|/);

  // The list of tabs shows that the tab exists, but not what is in it.
  const list = await use("tabs", { action: "list" });
  assert.match(list, new RegExp(`^${privateTab} \\| \\(blocked site\\) \\| $`, "m"));
  assert.equal(await use("tabs", { action: "list", query: "Second" }), "No tabs match.");

  const attempts = [
    ["read", { mode: "text", tabId: privateTab }],
    ["read", { mode: "elements", tabId: privateTab }],
    ["act", { action: "click", x: 5, y: 5, tabId: privateTab }],
    ["screenshot", { tabId: privateTab }],
    ["navigate", { url: "back", tabId: privateTab }],
    ["tabs", { action: "activate", tabId: privateTab }],
    ["tabs", { action: "close", tabId: privateTab }],
    ["navigate", { url: secret("private.localhost") }],
    ["navigate", { url: secret("PRIVATE.localhost.") }],
    ["tabs", { action: "new", url: secret("a.b.private.localhost") }],
  ];
  for (const [name, args] of attempts) {
    const result = await callTool(chat, name, args);
    assert.match(String(result.content[0].text), /user blocked this site/, `${name} ${JSON.stringify(args)}`);
  }

  // A page on another site that leads to the blocked site.
  await open(`/redirect?${encodeURIComponent(secret("private.localhost"))}`);
  assert.match(await callText(chat, "read", { mode: "text" }), /user blocked this site/);

  // A click may lead there too. The answer must not show the title or the address.
  const leads = `http://${host}/leads-to?${encodeURIComponent(secret("private.localhost"))}`;
  const tabId = Number.parseInt(await use("tabs", { action: "new", url: leads }));
  const answer = await use("act", { action: "click", x: 20, y: 20, tabId });
  assert.match(answer, /The tab is now at: \(blocked site\) \| $/);

  // Other sites still work, also if the name only looks similar.
  await use("tabs", { action: "new", url: secret("notprivate.localhost") });
  assert.match(await use("tabs", { action: "list", query: "notprivate" }), /Second/);
});

test("the popup explains a wrong line and does not save it", async () => {
  assert.match(await saveBlockedSites("not a site"), /Popup: Not saved\. This is not a site: not a site/);
});

test("Claude cannot change the settings through the popup page", async () => {
  const tabId = Number.parseInt(await use("tabs", { action: "new", url: `moz-extension://${TEST_UUID}/popup.html` }));
  for (const [name, args] of [["read", { mode: "elements" }], ["act", { action: "click", x: 5, y: 5 }]]) {
    assert.match(await callText(chat, name, { ...args, tabId }), /does not allow extensions on this page/);
  }
});

// The panel is opened in a tab here, because Firefox opens a sidebar only after a real click.
async function usePanel(steps, pattern = /\[ready\]/, tries = 100) {
  const url = `moz-extension://${TEST_UUID}/panel.html#${encodeURIComponent(JSON.stringify(steps))}`;
  const tabId = Number.parseInt(await use("tabs", { action: "new", url }));
  let line;
  for (let i = 0; i < tries && !pattern.test(line); i++) {
    await sleep(100);
    line = (await use("tabs", { action: "list" })).split("\n").find((l) => l.startsWith(`${tabId} `));
  }
  assert.match(line, pattern);
  return { line, close: () => use("tabs", { action: "close", tabId }) };
}

test("the side panel shows steps and the answer, and continues the chat", { timeout: 30000 }, async () => {
  const userTab = Number.parseInt((await use("tabs", { action: "list" })).split("\n").find((l) => /^\d+ \*/.test(l)));
  const { line, close } = await usePanel(["<b>One</b>", "Two"]);
  const [first, second] = line.split("| user: Two |");
  assert.match(first, /user: <b>One<\/b> \| claude: Let me look\. \| step: Reading the page \| claude: \{"question":"<b>One<\/b>","resumed":false/);
  assert.ok(first.includes(`"tab":"${userTab}"`), first);
  assert.match(second, /"question":"Two","resumed":true/);
  const session = (text) => text.match(/"(?:--session-id|--resume)","([0-9a-f-]{36})"/)[1];
  assert.equal(session(first), session(second));
  await close();
});

test("New chat clears the panel and forgets the conversation", { timeout: 30000 }, async () => {
  const { line, close } = await usePanel(["One", "NEW", "Two"]);
  assert.doesNotMatch(line, /user: One/);
  assert.match(line, /"question":"Two","resumed":false/);
  await close();
});

test("chats stay in the history until the user deletes them", { timeout: 30000 }, async () => {
  const first = await usePanel(["DELETE", "OPUS", "Old chat"]);
  await first.close();

  // A new panel continues the old chat, with the model that was chosen last.
  const second = await usePanel(["OPEN", "Next question"]);
  assert.match(second.line, /user: Old chat \| claude: Let me look\. \| step: Reading the page \| claude: .*\| user: Next question/);
  const session = (line, option) => line.match(new RegExp(`"${option}","([0-9a-f-]{36})"`))[1];
  assert.equal(session(second.line, "--resume"), session(first.line, "--session-id"));
  assert.match(second.line.split("user: Next question")[1], /"--model","opus"/);
  await second.close();

  // Closing the panel in the middle of the first answer keeps the chat too.
  const third = await usePanel(["hang"], /Half an ans/);
  await third.close();
  const list = await usePanel(["HISTORY"]);
  assert.match(list.line, /HISTORY hang.*Old chat.*Delete all chats/s);
  await list.close();

  const empty = await usePanel(["DELETE", "HISTORY"]);
  assert.match(empty.line, /HISTORY No chats yet/);
  await empty.close();
});

test("the panel shows errors, and Stop or closing it stops Claude", { timeout: 30000 }, async () => {
  const { line, close } = await usePanel(["crash", "hang", "STOP"]);
  assert.match(line, /user: crash \| error: Claude stopped without an answer .*\| user: hang \| claude: Half an ans \| note: Stopped\./);
  await close();

  const closed = await usePanel(["hang"], /Half an ans/);
  await closed.close();
  await sleep(500);
  const next = await usePanel(["again"]);
  assert.match(next.line, /"question":"again"/);
  await next.close();
});

test("the panel asks before Claude acts, and obeys the answer", { timeout: 30000 }, async () => {
  const activeTab = async () => (await use("tabs", { action: "list" })).split("\n").find((l) => /^\d+ \*/.test(l));
  const ask = (tool, args) => "use " + JSON.stringify({ tool, args });
  await open("/form");
  const field = await refOf("City");
  const send = await refOf("Send");

  const denied = await usePanel([ask("act", { action: "click", ref: send }), "DENY"]);
  assert.match(denied.line, /step: Denied: Click button "Send" on localhost:\d+ \| claude: The user did not allow this/);
  assert.match(await activeTab(), /\| Form \|/);
  await denied.close();

  // The user closes the panel instead of answering.
  const left = await usePanel([ask("act", { action: "click", ref: send })], /permission: Claude wants to:/);
  await left.close();
  await sleep(500);
  assert.match(await activeTab(), /\| Form \|/);

  const allowed = await usePanel([
    ask("act", { action: "type", ref: field, text: "Kyiv" }), "ALLOW",
    ask("act", { action: "click", ref: send }), "ALLOW",
  ]);
  assert.match(allowed.line, /Allowed: Type "Kyiv" in textbox "City" on localhost/);
  assert.match(await activeTab(), /\| Sent \| .*city=Kyiv/);
  await allowed.close();
});

test("the user can allow one whole site until another chat starts", { timeout: 30000 }, async () => {
  const ask = (tool, args) => "use " + JSON.stringify({ tool, args });
  const otherSite = `http://${host.replace("localhost", "127.0.0.1")}/second`;
  await open("/form");
  const type = ask("act", { action: "type", ref: await refOf("City"), text: "Kyiv" });
  const click = ask("act", { action: "click", ref: await refOf("Send") });
  const { line, close } = await usePanel([
    type, "SITE", click, ask("navigate", { url: `http://${host}/form` }),
    ask("navigate", { url: otherSite }), "DENY", ask("navigate", { url: "back" }), "DENY",
  ]);
  assert.match(line, /Allowed: Type "Kyiv".*Allowed on this site: Click button "Send".*Allowed on this site: Open http/);
  assert.ok(line.includes(`Denied: Open ${otherSite} in this tab`), line);
  assert.match(line, /Denied: Go back/);
  await close();

  const key = ask("act", { action: "key", key: "Tab" });
  const next = await usePanel([key, "SITE", "NEW", key, "DENY"]);
  assert.match(next.line, /Denied: Press Tab/);
  await next.close();

  // Closing a tab cannot be allowed for a whole site.
  const tabId = Number.parseInt((await use("tabs", { action: "list" })).split("\n").find((l) => /^\d+ \*/.test(l)));
  const closing = await usePanel([ask("tabs", { action: "close", tabId })], /AllowDeny(?!Allow)/);
  await closing.close();
});

test("the permission question names the real page and tab", { timeout: 30000 }, async () => {
  await open("/");
  const link = await refOf("Go to second");
  const other = Number.parseInt(await use("tabs", { action: "new", url: `http://${host}/second` }));
  const actions = [
    [{ tool: "act", args: { action: "click", ref: link } }, `Click link "Go to second" (http://${host}/second) on ${host}`],
    [{ tool: "read", args: { mode: "text", tabId: other } }, `Read the tab "Second" (http://${host}/second)`],
    [{ tool: "navigate", args: { url: "example.com" } }, "Open https://example.com in this tab"],
    [{ tool: "tabs", args: { action: "close", tabId: other } }, `Close the tab "Second" (http://${host}/second)`],
  ];
  const { line, close } = await usePanel(actions.flatMap(([use]) => ["use " + JSON.stringify(use), "DENY"]));
  for (const [, text] of actions) assert.ok(line.includes(`Denied: ${text} |`), `${text}\n${line}`);
  await close();
  await use("tabs", { action: "close", tabId: other });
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
