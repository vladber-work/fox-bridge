// Tests without Firefox: start two copies of the server (like two Claude chats)
// and fake the extension. They use a temporary folder and a free port,
// so your real key and Firefox settings are not touched.
// Run: cd server && npm test
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import WebSocket, { WebSocketServer } from "ws";
import fs from "node:fs";
import http from "node:http";
import { spawn } from "node:child_process";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { callText, callTool, closeChats, freePort, makeProof, newNonce, serverFile, sleep, startChat, waitForStatus, writeFakeClaude } from "./test-helpers.mjs";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "fox-bridge-test-"));
let port, token, chatA, chatB;

// Connects and goes through the handshake. Returns the outcome and the open socket.
// "answer" can replace the normal proof, to act like an attacker.
function connect(origin, key, answer, nonce = newNonce()) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, origin ? { origin } : {});
    ws.on("open", () => ws.send(JSON.stringify({ type: "hello", nonce })));
    const onMessage = (raw) => {
      const msg = JSON.parse(raw);
      if (msg.type === "challenge") {
        const proof = answer ? answer(msg) : makeProof(key, "client", nonce, msg.nonce);
        return ws.send(JSON.stringify({ type: "proof", proof }));
      }
      ws.off("message", onMessage);
      resolve({ outcome: msg.type, ws });
    };
    ws.on("message", onMessage);
    ws.on("close", (code) => resolve({ outcome: code }));
    ws.on("error", (err) => resolve({ outcome: err.message }));
  });
}

// A fake extension: answers every command with what it received.
async function connectExtension() {
  const { outcome, ws } = await connect("moz-extension://test", token);
  assert.equal(outcome, "welcome");
  ws.on("message", (raw) => {
    const { id, method, params } = JSON.parse(raw);
    const tab = { id: 7, title: "Fake tab", url: "https://example.com/", active: true };
    const result = method === "tabs_list" ? [tab] : JSON.stringify({ method, params });
    ws.send(JSON.stringify({ id, result }));
  });
  return ws;
}

before(async () => {
  port = await freePort();
  const env = {
    FOX_BRIDGE_PORT: port,
    FOX_BRIDGE_HOME: path.join(tempDir, "home"),
    FOX_BRIDGE_CLAUDE: writeFakeClaude(path.join(tempDir, "claude.cjs")),
    CLAUDE_TEST: "1", // must not reach the claude that answers the side panel
  };
  chatA = await startChat(env);
  await waitForStatus(chatA, /^Waiting/);
  chatB = await startChat(env);
  await waitForStatus(chatB, /^Waiting/);
  token = fs.readFileSync(path.join(env.FOX_BRIDGE_HOME, "token"), "utf8").trim();
});

after(async () => {
  await closeChats();
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test("the key is long, random and readable only by its owner", () => {
  assert.match(token, /^[0-9a-f]{48}$/);
  if (process.platform !== "win32") {
    const mode = fs.statSync(path.join(tempDir, "home", "token")).mode & 0o777;
    assert.equal(mode, 0o600);
  }
});

test("offers six tools and reports the package version", async () => {
  const { tools } = await chatA.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ["act", "navigate", "read", "screenshot", "status", "tabs"]);
  // Only tools that never change anything may say so.
  const readOnly = tools.filter((t) => t.annotations?.readOnlyHint).map((t) => t.name);
  assert.deepEqual(readOnly.sort(), ["read", "screenshot", "status"]);
  const pkg = JSON.parse(fs.readFileSync(new URL("./package.json", import.meta.url), "utf8"));
  assert.equal(chatA.getServerVersion().version, pkg.version);
});

test("returns a clear error when Firefox is not connected", async () => {
  const result = await callTool(chatA, "tabs", { action: "list" });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /Firefox is not connected/);
});

test("rejects web pages even with the right key", async () => {
  assert.match((await connect("https://evil.example", token)).outcome, /401/);
});

test("rejects a wrong key", async () => {
  assert.equal((await connect("moz-extension://test", "wrong")).outcome, 4003);
  assert.equal((await connect(undefined, "wrong")).outcome, 4003);
});

test("both chats reach Firefox, and the second takes over when the first closes", async () => {
  await connectExtension();
  for (const chat of [chatA, chatB]) {
    assert.equal(await callText(chat, "status"), "Connected.");
    assert.equal(await callText(chat, "tabs", { action: "list" }), "7 * | Fake tab | https://example.com/");
  }
  const sent = JSON.parse(await callText(chatB, "act", { action: "key", key: "Enter" }));
  assert.deepEqual(sent, { method: "press_key", params: { key: "Enter" } });

  await chatA.close();
  await waitForStatus(chatB, /^Waiting/);
  const extension = await connectExtension();
  assert.equal(await callText(chatB, "status"), "Connected.");
  extension.close();
});

test("gives Firefox the key and a custom port (macOS)", { skip: process.platform !== "darwin" }, async () => {
  const home = path.join(tempDir, "mac-user");
  const customPort = await freePort();
  await startChat({ HOME: home, FOX_BRIDGE_PORT: customPort, FOX_BRIDGE_HOME: "" });
  const file = path.join(home, "Library/Application Support/Mozilla/ManagedStorage/fox-bridge@vladber.json");
  const { data } = JSON.parse(fs.readFileSync(file, "utf8"));
  const key = fs.readFileSync(path.join(home, ".fox-bridge", "token"), "utf8").trim();
  assert.deepEqual(data, { token: key, port: Number(customPort) });
});

test("refuses to start with an empty or damaged key file", async () => {
  for (const content of ["", "\n", "too-short"]) {
    const home = fs.mkdtempSync(path.join(tempDir, "bad-key-"));
    const keyFile = path.join(home, "token");
    fs.writeFileSync(keyFile, content);
    const server = spawn(process.execPath, [serverFile], {
      env: { ...process.env, FOX_BRIDGE_HOME: home, FOX_BRIDGE_PORT: await freePort() },
      timeout: 5000, // a server that wrongly starts is stopped here
    });
    let stderr = "";
    server.stderr.on("data", (chunk) => { stderr += chunk; });
    const code = await new Promise((resolve) => server.on("close", resolve));
    assert.equal(code, 1);
    assert.match(stderr, /key file is empty or damaged/);
    assert.equal(fs.readFileSync(keyFile, "utf8"), content); // left as it was
  }
});

test("copies that start together on first run share one key", async () => {
  // A race shows up only sometimes, so try several pairs. Run them one by one:
  // on a busy machine the two copies rarely start at the same moment.
  for (let round = 1; round <= 5; round++) {
    const home = path.join(tempDir, `first-run-${round}`);
    const env = { FOX_BRIDGE_HOME: home, FOX_BRIDGE_PORT: await freePort() };
    const pair = await Promise.all([startChat(env), startChat(env)]);
    for (const chat of pair) await waitForStatus(chat, /^Waiting/);
    assert.deepEqual(fs.readdirSync(home), ["token"]); // no temporary files left
  }
});

test("exits when Claude closes the connection", async () => {
  const server = spawn(process.execPath, [serverFile], {
    env: { ...process.env, FOX_BRIDGE_HOME: path.join(tempDir, "exit"), FOX_BRIDGE_PORT: await freePort() },
    timeout: 5000, // a server that keeps running is stopped here and reports no exit code
  });
  server.stderr.once("data", () => server.stdin.end()); // the first log means it is running
  const code = await new Promise((resolve) => server.on("close", resolve));
  assert.equal(code, 0);
});

test("explains that another program uses the port", async () => {
  const strangers = [
    http.createServer((req, res) => res.end("hello")), // answers, but is not a WebSocket server
    net.createServer(() => {}), // accepts connections and never answers
  ];
  for (const stranger of strangers) {
    await new Promise((resolve) => stranger.listen(0, "127.0.0.1", resolve));
    stranger.unref(); // a failed test must not keep the process running
    const busyPort = String(stranger.address().port);
    const chat = await startChat({ FOX_BRIDGE_HOME: path.join(tempDir, "busy"), FOX_BRIDGE_PORT: busyPort });
    await waitForStatus(chat, new RegExp(`Port ${busyPort} is used by another program`));
    // When the other program stops, the server takes the port without a restart.
    stranger.close();
    stranger.closeAllConnections?.();
    await waitForStatus(chat, /^Waiting/);
  }
});

test("explains that the other copy uses a different key", async () => {
  const chat = await startChat({ FOX_BRIDGE_HOME: path.join(tempDir, "other-key"), FOX_BRIDGE_PORT: port });
  await waitForStatus(chat, /uses a different key/);
});

test("the server proves that it knows the key", async () => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  const nonce = newNonce();
  ws.on("open", () => ws.send(JSON.stringify({ type: "hello", nonce })));
  const challenge = await new Promise((resolve) => ws.once("message", (raw) => resolve(JSON.parse(raw))));
  assert.equal(challenge.proof, makeProof(token, "server", nonce, challenge.nonce));
  ws.close();
});

test("rejects a proof that was copied from another message", async () => {
  // Sent back: the server's own proof, returned to the server.
  assert.equal((await connect("moz-extension://test", token, (msg) => msg.proof)).outcome, 4003);
  // Replayed: a proof that was accepted before, sent again with the same nonce.
  const nonce = newNonce();
  let oldProof;
  const first = await connect(undefined, token, (msg) => (oldProof = makeProof(token, "client", nonce, msg.nonce)), nonce);
  assert.equal(first.outcome, "welcome");
  first.ws.close();
  assert.equal((await connect(undefined, token, () => oldProof, nonce)).outcome, 4003);
});

test("rejects commands sent before the handshake", async () => {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`);
  ws.on("open", () => ws.send(JSON.stringify({ id: 1, method: "__status" })));
  assert.equal(await new Promise((resolve) => ws.on("close", resolve)), 4003);
});

test("does not give the key or commands to a stranger on the port", async (t) => {
  // Each stranger greets in its own way, but none of them knows the key.
  const greetings = [{ type: "welcome" }, { type: "challenge", nonce: newNonce(), proof: "0".repeat(64) }];
  for (const [i, greeting] of greetings.entries()) {
    const stranger = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    t.after(() => {
      for (const ws of stranger.clients) ws.terminate();
      stranger.close();
    });
    await new Promise((resolve) => stranger.on("listening", resolve));
    const received = [];
    stranger.on("connection", (ws) => ws.on("message", (raw) => {
      received.push(String(raw));
      ws.send(JSON.stringify(greeting));
    }));
    const home = path.join(tempDir, `stranger-${i}`);
    const chat = await startChat({ FOX_BRIDGE_HOME: home, FOX_BRIDGE_PORT: String(stranger.address().port) });
    await waitForStatus(chat, /another program|different key/);
    const key = fs.readFileSync(path.join(home, "token"), "utf8").trim();
    for (const raw of received) {
      assert.ok(!raw.includes(key), "the key was sent");
      assert.deepEqual(Object.keys(JSON.parse(raw)), ["type", "nonce"]);
    }
    await chat.close();
  }
});

test("tells that an old extension must be updated", async () => {
  // Extensions before 0.3.0 sent the key itself.
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { origin: "moz-extension://test" });
  ws.on("open", () => ws.send(JSON.stringify({ type: "hello", token })));
  assert.equal(await new Promise((resolve) => ws.on("close", resolve)), 4003);
  assert.match(await callText(chatB, "status"), /extension is too old/);
});

// Asks like the side panel does. Returns a function that waits for the last event.
const SESSION = "11111111-2222-4333-8444-555555555555";
function askFromPanel(ws, id, text, more = {}) {
  const events = [];
  const finished = new Promise((resolve) => ws.on("message", (raw) => {
    const msg = JSON.parse(raw);
    if (msg.type !== "chatEvent" || msg.id !== id) return;
    events.push(msg);
    if (["done", "stopped", "error"].includes(msg.event)) resolve(events);
  }));
  ws.send(JSON.stringify({ type: "chat", id, text, sessionId: SESSION, resume: false, tabId: 5, model: "sonnet", ...more }));
  return { events, finished };
}
const textOf = (events) => events.filter((e) => e.event === "text").map((e) => e.text).join("");

test("answers the side panel in pieces and allows no tool in advance", { timeout: 15000 }, async () => {
  const { ws } = await connect("moz-extension://test", token);
  const question = "--help is a question, not an option";
  const events = await askFromPanel(ws, "a", question).finished;
  assert.deepEqual(events.map((e) => e.event), ["started", "text", "step", "text", "text", "done"]);
  assert.equal(events[2].text, "Reading the page");
  const seen = JSON.parse(textOf(events).replace("Let me look.", ""));
  assert.equal(seen.question, question);
  assert.equal(seen.tab, "5");
  assert.deepEqual(seen.leaked, []);
  const option = (name) => seen.args[seen.args.indexOf(name) + 1];
  assert.equal(option("--session-id"), SESSION);
  assert.equal(option("--tools"), "");
  assert.equal(option("--setting-sources"), "");
  assert.equal(option("--permission-mode"), "default");
  assert.ok(seen.args.includes("--strict-mcp-config"));
  assert.ok(!seen.args.some((arg) => /allowed-?tools|dangerously/i.test(arg)));
  assert.equal(option("--permission-prompt-tool"), "mcp__fox-bridge__approve");
  assert.equal(JSON.parse(option("--mcp-config")).mcpServers["fox-bridge"].env.FOX_BRIDGE_PORT, port);

  const [crashed] = await askFromPanel(ws, "b", "crash").finished;
  assert.match(crashed.text, /without an answer \(code 3\)/);
  const [forgotten] = (await askFromPanel(ws, "c", "forgotten").finished).slice(-1);
  assert.match(forgotten.text, /no longer has this conversation/);
  for (const wrong of [{ sessionId: "--dangerously-skip-permissions" }, { model: "--dangerously-skip-permissions" }, { tabId: "5" }]) {
    const [refused] = await askFromPanel(ws, "d", "hi", wrong).finished;
    assert.match(refused.text, /Wrong question format/);
  }
  ws.close();
  await waitForStatus(chatB, /^Waiting/);
});

test("stops an answer when the user or Firefox leaves", { timeout: 15000 }, async () => {
  const { ws } = await connect("moz-extension://test", token);
  const first = askFromPanel(ws, "a", "hang");
  while (!textOf(first.events)) await sleep(20);
  const [refused] = await askFromPanel(ws, "b", "too early").finished;
  assert.match(refused.text, /still answering/);
  ws.send(JSON.stringify({ type: "chatStop", id: "b" })); // another question: must change nothing
  await sleep(200);
  assert.equal(first.events.at(-1).event, "text");
  ws.send(JSON.stringify({ type: "chatStop", id: "a" }));
  assert.equal((await first.finished).at(-1).event, "stopped");

  const second = askFromPanel(ws, "c", "hang");
  while (!textOf(second.events)) await sleep(20);
  ws.close();
  await waitForStatus(chatB, /^Waiting/);
  await sleep(300);
  const next = await connect("moz-extension://test", token);
  assert.equal((await askFromPanel(next.ws, "d", "again", { resume: true }).finished).at(-1).event, "done");
  next.ws.close();
  await waitForStatus(chatB, /^Waiting/);
});

test("uses the tab of the panel when Claude names no tab", async () => {
  const ws = await connectExtension();
  const chat = await startChat({ FOX_BRIDGE_PORT: port, FOX_BRIDGE_HOME: path.join(tempDir, "home"), FOX_BRIDGE_TAB: "5" });
  await waitForStatus(chat, /^Connected/);
  const sentTab = async (args) => JSON.parse(await callText(chat, "read", { mode: "find", query: "x", ...args })).params.tabId;
  assert.equal(await sentTab({}), 5);
  assert.equal(await sentTab({ tabId: 8 }), 8);
  await chat.close();
  ws.close();
});

test("asks the user before everything except looking at its own tabs", async () => {
  const { ws } = await connect("moz-extension://test", token);
  const asked = [];
  let userSays = false;
  ws.on("message", (raw) => {
    const { id, method, params } = JSON.parse(raw);
    if (method === "ask_permission") asked.push(params);
    if (userSays === "error") return ws.send(JSON.stringify({ id, error: "blocked site" }));
    ws.send(JSON.stringify({ id, result: method === "tab_new" ? { id: 9, title: "", url: "" } : userSays }));
  });
  const env = { FOX_BRIDGE_PORT: port, FOX_BRIDGE_HOME: path.join(tempDir, "home"), FOX_BRIDGE_TAB: "5", FOX_BRIDGE_QUESTION: "q1" };
  const chat = await startChat(env);
  await waitForStatus(chat, /^Connected/);
  const approve = async (tool, input = {}) =>
    JSON.parse(await callText(chat, "approve", { tool_name: `mcp__fox-bridge__${tool}`, input }));

  const harmless = [["status"], ["read", { mode: "text" }], ["read", { mode: "text", tabId: 5 }], ["screenshot"], ["act", { action: "scroll" }]];
  for (const [tool, input] of harmless) assert.equal((await approve(tool, input)).behavior, "allow", tool);
  assert.equal(asked.length, 0);

  const risky = [
    ["read", { mode: "text", tabId: 8 }], ["screenshot", { tabId: 8 }], ["navigate", { url: "example.com" }],
    ["tabs", { action: "list" }], ["tabs", { action: "new" }], ["tabs", { action: "close", tabId: 5 }],
    ["act", { action: "click", ref: "ref_1" }], ["act", { action: "type", text: "x" }], ["act", { action: "key", key: "Enter" }],
    ["approve", {}], ["something_new", {}],
  ];
  for (const [tool, input] of risky) assert.equal((await approve(tool, input)).behavior, "deny", tool);
  assert.deepEqual(asked.map(({ tool, input }) => [tool, input]), risky);
  assert.ok(asked.every(({ questionId, tabId }) => questionId === "q1" && tabId === 5));

  // Only a real "true" counts as Allow.
  userSays = "yes";
  assert.equal((await approve("navigate", { url: "example.com" })).behavior, "deny");
  userSays = true;
  assert.deepEqual(await approve("navigate", { url: "example.com" }), { behavior: "allow", updatedInput: { url: "example.com" } });
  userSays = "error";
  assert.deepEqual(await approve("navigate", { url: "bank.com" }), { behavior: "deny", message: "blocked site" });

  // A tab that Claude opened itself can be read without a question.
  userSays = true;
  await callTool(chat, "tabs", { action: "new" });
  asked.length = 0;
  assert.equal((await approve("read", { mode: "text", tabId: 9 })).behavior, "allow");
  assert.equal(asked.length, 0);
  await chat.close();
  ws.close();
});

test("normal chats have no approve tool", async () => {
  assert.match(await callText(chatB, "approve", { tool_name: "x", input: {} }), /approve not found/);
});
