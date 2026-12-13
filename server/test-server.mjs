// Tests without Firefox: start two copies of the server (like two Claude chats)
// and fake the extension. They use a temporary folder and a free port,
// so your real key and Firefox settings are not touched.
// Run: cd server && npm test
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import WebSocket from "ws";
import fs from "node:fs";
import http from "node:http";
import { spawn } from "node:child_process";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const serverFile = fileURLToPath(new URL("./index.js", import.meta.url));
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "fox-bridge-test-"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const chats = [];
let port, token, chatA, chatB;

function freePort() {
  return new Promise((resolve) => {
    const probe = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(String(port)));
    });
  });
}

async function startChat(env) {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [serverFile], env: { ...process.env, ...env }, stderr: "ignore",
  }));
  chats.push(client);
  return client;
}

const callTool = (client, name, args = {}) => client.callTool({ name, arguments: args });
const callText = async (...args) => (await callTool(...args)).content[0].text;

// Repeats a status check until it matches, instead of guessing how long to sleep.
async function waitForStatus(client, pattern) {
  let status;
  for (let i = 0; i < 50; i++) {
    status = await callText(client, "status");
    if (pattern.test(status)) return;
    await sleep(100);
  }
  assert.match(status, pattern);
}

// Connects and says hello. Returns the outcome and the open socket.
function connect(origin, key) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, origin ? { origin } : {});
    ws.on("open", () => ws.send(JSON.stringify({ type: "hello", token: key })));
    ws.once("message", (raw) => resolve({ outcome: JSON.parse(raw).type, ws }));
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
  const env = { FOX_BRIDGE_PORT: port, FOX_BRIDGE_HOME: path.join(tempDir, "home") };
  chatA = await startChat(env);
  await waitForStatus(chatA, /^Waiting/);
  chatB = await startChat(env);
  await waitForStatus(chatB, /^Waiting/);
  token = fs.readFileSync(path.join(env.FOX_BRIDGE_HOME, "token"), "utf8").trim();
});

after(async () => {
  await Promise.all(chats.map((chat) => chat.close()));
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
