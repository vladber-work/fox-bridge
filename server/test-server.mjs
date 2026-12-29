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
import { callText, callTool, closeChats, freePort, makeProof, newNonce, serverFile, startChat, waitForStatus } from "./test-helpers.mjs";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "fox-bridge-test-"));
const uploads = path.join(tempDir, "uploads");
let port, token, chatA, chatB;

// Connects and goes through the handshake. Returns the outcome and the open socket.
// "answer" can replace the normal proof, to act like an attacker.
function connect(origin, key, answer, nonce = newNonce(), version = "0.5.3") {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}`, origin ? { origin } : {});
    ws.on("open", () => ws.send(JSON.stringify({ type: "hello", nonce })));
    const onMessage = (raw) => {
      const msg = JSON.parse(raw);
      if (msg.type === "challenge") {
        const proof = answer ? answer(msg) : makeProof(key, "client", nonce, msg.nonce);
        return ws.send(JSON.stringify({ type: "proof", proof, version }));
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
  const env = { FOX_BRIDGE_PORT: port, FOX_BRIDGE_HOME: path.join(tempDir, "home"), FOX_BRIDGE_UPLOADS: uploads };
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

test("offers seven tools and reports the package version", async () => {
  const { tools } = await chatA.listTools();
  assert.deepEqual(tools.map((t) => t.name).sort(), ["act", "navigate", "read", "screenshot", "status", "tabs", "upload"]);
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

  // Extensions before 0.5.3 connect, but ignore some options, like the ref of a key.
  const old = await connect("moz-extension://test", token, undefined, newNonce(), null);
  assert.equal(old.outcome, "welcome");
  assert.match(await callText(chatB, "act", { action: "key", key: "Enter", ref: "ref_1" }), /extension is too old/);
  await connectExtension();
  assert.match(await callText(chatB, "status"), /^Connected/);
});

test("rejects half of a place and a negative offset", async () => {
  await connectExtension();
  for (const args of [{ action: "type", text: "9", x: 250 }, { action: "key", key: "Enter", y: 5 }]) {
    assert.match(await callText(chatB, "act", args), /Give both x and y/);
  }
  assert.match(await callText(chatB, "read", { mode: "elements", offset: -5 }), /offset/);
});

const upload = (file, chat = chatB) => callTool(chat, "upload", { file, site: "example.com", ref: "ref_1", tabId: 7 });

test("uploads a file from the folder of the user", async () => {
  await connectExtension();
  // The first call makes the folder, and only its owner can open it.
  assert.match((await upload("resume.pdf")).content[0].text, /^Error: No file "resume.pdf" in .*The folder is empty/);
  if (process.platform !== "win32") assert.equal(fs.statSync(uploads).mode & 0o777, 0o700);

  const bytes = Buffer.from([0, 255, 13, 10, 128]);
  fs.writeFileSync(path.join(uploads, "resume.pdf"), bytes);
  const { method, params } = JSON.parse((await upload("resume.pdf")).content[0].text);
  assert.equal(method, "upload");
  assert.deepEqual(params, { site: "example.com", ref: "ref_1", tabId: 7, name: "resume.pdf", type: "application/pdf", base64: bytes.toString("base64") });

  // The name on the disk has e and an accent as two characters, Claude writes them as one.
  fs.writeFileSync(path.join(uploads, "re\u0301sume\u0301.HEIC"), "photo");
  const other = JSON.parse((await upload("r\u00e9sum\u00e9.HEIC")).content[0].text).params;
  assert.deepEqual([other.name, other.type], ["r\u00e9sum\u00e9.HEIC", "image/heic"]);
});

test("a program must ask the user about every upload, and Claude must name the tab", async () => {
  const tool = (await chatB.listTools()).tools.find((t) => t.name === "upload");
  assert.equal(tool._meta["anthropic/requiresUserInteraction"], true);
  assert.equal(tool.annotations.destructiveHint, true);
  const args = { file: "resume.pdf", site: "example.com", ref: "ref_1", tabId: 7 };
  for (const name of Object.keys(args)) {
    const result = await callTool(chatB, "upload", { ...args, [name]: undefined });
    assert.ok(result.isError);
    assert.match(result.content[0].text, new RegExp(name));
  }
});

test("a relay uploads a file of the biggest size", async () => {
  const { ws } = await connect("moz-extension://test", token);
  ws.on("message", (raw) => {
    const { id, params } = JSON.parse(raw);
    ws.send(JSON.stringify({ id, result: `Got ${Buffer.from(params.base64, "base64").length} bytes` }));
  });
  const relay = await startChat({ FOX_BRIDGE_PORT: port, FOX_BRIDGE_HOME: path.join(tempDir, "home"), FOX_BRIDGE_UPLOADS: uploads });
  await waitForStatus(relay, /^Connected/);
  fs.mkdirSync(uploads, { recursive: true });
  fs.writeFileSync(path.join(uploads, "20.zip"), Buffer.alloc(20 * 1024 * 1024, 7));
  assert.equal((await upload("20.zip", relay)).content[0].text, `Got ${20 * 1024 * 1024} bytes`);
  await relay.close();
});

test("does not upload anything from outside of the folder", async () => {
  await connectExtension();
  const secret = path.join(tempDir, "secret.txt");
  fs.writeFileSync(secret, "secret");
  fs.mkdirSync(path.join(uploads, "folder"), { recursive: true });
  fs.writeFileSync(path.join(uploads, "folder", "inside.txt"), "x");
  fs.writeFileSync(path.join(uploads, ".hidden"), "x");
  fs.symlinkSync(secret, path.join(uploads, "link.txt"));
  fs.symlinkSync(tempDir, path.join(uploads, "linked"));
  fs.writeFileSync(path.join(uploads, "big.zip"), "");
  fs.truncateSync(path.join(uploads, "big.zip"), 20 * 1024 * 1024 + 1);
  const names = ["../secret.txt", secret, "link.txt", "linked/secret.txt", "folder", "folder/inside.txt", "folder/../../secret.txt",
    ".hidden", "..", ".", "", "big.zip/", "BIG.ZIP/../../secret.txt"];
  for (const name of names) {
    const { isError, content } = await upload(name);
    assert.ok(isError, name);
    assert.match(content[0].text, /^Error: No file /, name);
    // The answer lists only files that may be uploaded.
    assert.doesNotMatch(content[0].text.split("Files there:")[1], /hidden|link|folder/);
  }
  assert.match((await upload("big.zip")).content[0].text, /^Error: "big.zip" is bigger than 20 MB/);

  // The first bytes of an alias from Finder.
  fs.writeFileSync(path.join(uploads, "alias.pdf"), "book\0\0\0\0mark\0\0\0\0and the way to the file");
  assert.match((await upload("alias.pdf")).content[0].text, /^Error: "alias.pdf" is an alias/);

  for (let i = 0; i < 40; i++) fs.writeFileSync(path.join(uploads, `many-${i}.txt`), "x");
  assert.match((await upload("none")).content[0].text, / and \d+ more\. Ask the user/);
});

test("the folder for uploads can start with ~ but not with a name", async () => {
  const home = path.join(tempDir, "user");
  fs.mkdirSync(home);
  const env = { HOME: home, USERPROFILE: home, FOX_BRIDGE_HOME: path.join(home, "key"), FOX_BRIDGE_PORT: await freePort() };
  const chat = await startChat({ ...env, FOX_BRIDGE_UPLOADS: "~/Files" });
  assert.match((await upload("x", chat)).content[0].text, /The folder is empty/);
  assert.ok(fs.existsSync(path.join(home, "Files")));
  const other = await startChat({ ...env, FOX_BRIDGE_UPLOADS: "Files" });
  assert.match((await upload("x", other)).content[0].text, /^Error: FOX_BRIDGE_UPLOADS must be a full path/);
  assert.ok(!fs.existsSync("Files"));
});

test("says that a file may have been sent when the answer is lost", async () => {
  const { ws } = await connect("moz-extension://test", token);
  ws.on("message", () => ws.close());
  fs.mkdirSync(uploads, { recursive: true });
  fs.writeFileSync(path.join(uploads, "note.txt"), "x");
  assert.match((await upload("note.txt")).content[0].text, /^Error: Firefox disconnected\. The site may already have the file/);
});

test("tells that an extension without uploads must be updated", async () => {
  const { ws } = await connect("moz-extension://test", token);
  ws.on("message", (raw) => ws.send(JSON.stringify({ id: JSON.parse(raw).id, error: "Unknown command: upload" })));
  fs.mkdirSync(uploads, { recursive: true });
  fs.writeFileSync(path.join(uploads, "note.txt"), "x");
  assert.match((await upload("note.txt")).content[0].text, /^Error: .*too old to upload files. Install version 0.6.0/);
});
