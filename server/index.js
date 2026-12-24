#!/usr/bin/env node
// Fox Bridge server.
// Claude Code starts this program and talks to it over stdin/stdout (MCP).
// Every Claude chat starts its own copy. The first copy becomes the "hub":
// it owns the port and the connection to the Firefox extension.
// Other copies become "relays": they send their commands through the hub.
// If the hub goes away, a relay takes its place.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import WebSocket, { WebSocketServer } from "ws";
import { z } from "zod";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { askClaude, stopClaude } from "./panel.js";

const PORT = Number(process.env.FOX_BRIDGE_PORT || 17320);
const CONFIG_DIR = process.env.FOX_BRIDGE_HOME || path.join(os.homedir(), ".fox-bridge");
const TOKEN_FILE = path.join(CONFIG_DIR, "token");
const EXTENSION_ID = "fox-bridge@vladber";
// Firefox reads extension settings from this file ("managed storage").
// This is how the extension gets the key without pasting it by hand.
const MANAGED_FILE = path.join(
  os.homedir(), "Library", "Application Support", "Mozilla", "ManagedStorage", `${EXTENSION_ID}.json`
);
// Set when Claude answers the side panel: the tab from which the user asked.
const DEFAULT_TAB = process.env.FOX_BRIDGE_TAB ? Number(process.env.FOX_BRIDGE_TAB) : undefined;
const QUESTION_ID = process.env.FOX_BRIDGE_QUESTION; // the question that Claude is answering there
const COMMAND_TIMEOUT_MS = 30000;
const PERMISSION_TIMEOUT_MS = 15 * 60 * 1000; // the user needs time to read and decide
const HUB_TIMEOUT_MS = 3000; // how long a relay waits for the hub to accept it

// stdout belongs to MCP, so all logs go to stderr.
const log = (...args) => console.error("[fox-bridge]", ...args);

// The secret key. Created once, then reused. Only the owner can read the file.
function loadToken() {
  if (!fs.existsSync(TOKEN_FILE)) createTokenFile();
  const token = fs.readFileSync(TOKEN_FILE, "utf8").trim();
  // An empty key would let anyone in, so stop instead of running without protection.
  if (!/^[0-9a-f]{48}$/.test(token)) {
    log(`key file is empty or damaged: ${TOKEN_FILE}. Delete it and start again to get a new key.`);
    process.exit(1);
  }
  return token;
}

// Several copies may start at the same moment. Each writes its key to its own
// temporary file, then links it to the real name. Linking fails if the name is
// taken, so exactly one key wins and nobody can read a half-written file.
function createTokenFile() {
  fs.mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  const tempFile = `${TOKEN_FILE}.${process.pid}`;
  fs.writeFileSync(tempFile, crypto.randomBytes(24).toString("hex") + "\n", { mode: 0o600 });
  try {
    fs.linkSync(tempFile, TOKEN_FILE);
  } catch (err) {
    if (err.code !== "EEXIST") throw err; // EEXIST: another copy was first, use its key
  } finally {
    fs.unlinkSync(tempFile);
  }
}
const TOKEN = loadToken();

// Writes the key and port where Firefox can hand them to the extension.
function writeManagedStorage() {
  // A custom FOX_BRIDGE_HOME has its own key (tests use this), so leave Firefox's settings alone.
  if (process.platform !== "darwin" || process.env.FOX_BRIDGE_HOME) return;
  const content = JSON.stringify({
    name: EXTENSION_ID,
    description: "Fox Bridge settings, written by the Fox Bridge server",
    type: "storage",
    data: { token: TOKEN, port: PORT },
  }, null, 2) + "\n";
  try {
    if (fs.existsSync(MANAGED_FILE) && fs.readFileSync(MANAGED_FILE, "utf8") === content) return;
    fs.mkdirSync(path.dirname(MANAGED_FILE), { recursive: true });
    fs.writeFileSync(MANAGED_FILE, content, { mode: 0o600 });
    log("key written for Firefox:", MANAGED_FILE);
  } catch (err) {
    log("could not write", MANAGED_FILE, err.message);
  }
}
writeManagedStorage();

function safeEqual(a, b) {
  const ab = Buffer.from(a), bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

// ---------- Handshake ----------
// Both sides prove that they know the key, and the key itself is never sent:
//   client -> hub: hello, random nonce A
//   hub -> client: challenge, random nonce B, HMAC(key, "server:A:B")
//   client -> hub: proof, HMAC(key, "client:A:B")
//   hub -> client: welcome
// New nonces make every proof useless for another connection. The words
// "server" and "client" stop anyone from sending a proof back to its author.

const newNonce = () => crypto.randomBytes(16).toString("hex");
const isNonce = (value) => typeof value === "string" && /^[0-9a-f]{32}$/.test(value);
const makeProof = (side, clientNonce, serverNonce) =>
  crypto.createHmac("sha256", TOKEN).update(`${side}:${clientNonce}:${serverNonce}`).digest("hex");
const isProof = (value, ...args) => safeEqual(String(value || ""), makeProof(...args));

// ---------- Waiting for answers ----------

let nextId = 1;
const pending = new Map(); // id -> { resolve, reject, timer }

function waitFor(id, label) {
  const timeout = label === "ask_permission" ? PERMISSION_TIMEOUT_MS : COMMAND_TIMEOUT_MS;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Firefox did not answer "${label}" in ${timeout / 1000} s`));
    }, timeout);
    pending.set(id, { resolve, reject, timer });
  });
}

function settle(msg) {
  const waiter = pending.get(msg.id);
  if (!waiter) return;
  pending.delete(msg.id);
  clearTimeout(waiter.timer);
  if (msg.error) waiter.reject(new Error(msg.error));
  else waiter.resolve(msg.result);
}

function rejectAll(reason) {
  for (const [id, waiter] of pending) {
    clearTimeout(waiter.timer);
    waiter.reject(new Error(reason));
    pending.delete(id);
  }
}

// ---------- Hub or relay ----------

let role = "starting"; // starting | hub | relay
let extension = null; // hub only: the authorized extension socket
let oldExtension = false; // hub only: an extension without the handshake tried to connect
let hubSocket = null; // relay only: the socket to the hub
let problem = null; // why this copy cannot connect, or null

// Tools show the problem to the user. Retries repeat, so log it only when it changes.
function setProblem(next) {
  if (next && next !== problem) log(next);
  problem = next;
}

const NOT_CONNECTED =
  "Firefox is not connected. Open Firefox, click the Fox Bridge icon and check that it says Connected.";

const OLD_EXTENSION =
  "The Fox Bridge extension is too old for this server. Install version 0.3.0 or newer in Firefox.";

function start() {
  const wss = new WebSocketServer({
    host: "127.0.0.1", // only this computer can connect
    port: PORT,
    // Browsers always send an Origin header, so web pages can't pretend to be us.
    // The extension sends moz-extension://..., other Fox Bridge copies send none.
    verifyClient: ({ origin }) => origin === undefined || origin.startsWith("moz-extension://"),
  });
  wss.on("listening", () => {
    role = "hub";
    setProblem(null);
    log(`hub: listening on ws://127.0.0.1:${PORT}`);
  });
  wss.on("error", (err) => {
    if (err.code === "EADDRINUSE") becomeRelay();
    else setProblem(`Cannot open port ${PORT}: ${err.message}`);
  });
  wss.on("connection", onHubConnection);
}

// The hub accepts the extension and relays, after checking the key.
function onHubConnection(ws, req) {
  const fromExtension = req.headers.origin !== undefined;
  let authorized = false;
  let clientNonce = null;
  let serverNonce = null;
  const authTimer = setTimeout(() => ws.close(4001, "no handshake"), 5000);

  ws.on("message", async (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }

    if (!authorized) {
      if (msg.type === "hello" && !clientNonce && isNonce(msg.nonce)) {
        clientNonce = msg.nonce;
        serverNonce = newNonce();
        const proof = makeProof("server", clientNonce, serverNonce);
        ws.send(JSON.stringify({ type: "challenge", nonce: serverNonce, proof }));
        return;
      }
      if (msg.type !== "proof" || !clientNonce || !isProof(msg.proof, "client", clientNonce, serverNonce)) {
        if (fromExtension && msg.type === "hello" && msg.token) oldExtension = true;
        ws.close(4003, "bad handshake");
        return;
      }
      clearTimeout(authTimer);
      authorized = true;
      if (fromExtension) {
        oldExtension = false;
        if (extension) extension.close(4000, "replaced by a new connection");
        extension = ws;
        log("extension connected");
      }
      ws.send(JSON.stringify({ type: "welcome", chat: true })); // chat: this server can answer the side panel
      return;
    }

    if (fromExtension && msg.type === "chat") {
      return askClaude(msg, (event) => ws.send(JSON.stringify({ type: "chatEvent", id: msg.id, ...event })));
    }
    if (fromExtension && msg.type === "chatStop") return stopClaude(msg.id);
    if (fromExtension) return settle(msg);

    // A relay asks the hub to run a command.
    try {
      const result = await hubCall(msg.method, msg.params);
      ws.send(JSON.stringify({ id: msg.id, result }));
    } catch (err) {
      ws.send(JSON.stringify({ id: msg.id, error: err.message }));
    }
  });

  ws.on("close", () => {
    clearTimeout(authTimer);
    if (extension === ws) {
      extension = null;
      stopClaude();
      rejectAll("Firefox disconnected");
      log("extension disconnected");
    }
  });
}

function hubCall(method, params = {}) {
  if (!extension && oldExtension) return Promise.reject(new Error(OLD_EXTENSION));
  if (method === "__status") return Promise.resolve(Boolean(extension));
  if (!extension) return Promise.reject(new Error(NOT_CONNECTED));
  const id = nextId++;
  const answer = waitFor(id, method);
  extension.send(JSON.stringify({ id, method, params }));
  return answer;
}

// Another copy owns the port: connect to it and send commands through it.
function becomeRelay() {
  role = "relay";
  const ws = new WebSocket(`ws://127.0.0.1:${PORT}`);
  const nonce = newNonce();
  let trusted = false; // becomes true when the other side proves that it knows the key
  let wrongProof = false;
  let hubIsGone = false;
  // Another program may accept the connection and never answer.
  const welcomeTimer = setTimeout(() => ws.terminate(), HUB_TIMEOUT_MS);
  ws.on("open", () => ws.send(JSON.stringify({ type: "hello", nonce })));
  ws.on("message", (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (!trusted) {
      if (msg.type !== "challenge") return;
      if (!isNonce(msg.nonce) || !isProof(msg.proof, "server", nonce, msg.nonce)) {
        wrongProof = true;
        ws.close();
        return;
      }
      trusted = true;
      ws.send(JSON.stringify({ type: "proof", proof: makeProof("client", nonce, msg.nonce) }));
      return;
    }
    if (msg.type === "welcome") {
      clearTimeout(welcomeTimer);
      hubSocket = ws;
      setProblem(null);
      log("relay: connected to the hub");
      return;
    }
    settle(msg);
  });
  ws.on("close", (code) => {
    clearTimeout(welcomeTimer);
    if (hubSocket === ws) hubSocket = null;
    else if (wrongProof || code === 4003) setProblem(`The Fox Bridge copy on port ${PORT} uses a different key or an older version. Restart all Claude apps and use the same FOX_BRIDGE_HOME everywhere.`);
    else if (!hubIsGone) setProblem(`Port ${PORT} is used by another program. Close it, or set another port in FOX_BRIDGE_PORT.`);
    rejectAll("Lost connection to the Fox Bridge hub, retrying");
    // Try to become the hub. A small random delay keeps copies from colliding.
    role = "starting";
    setTimeout(start, 500 + Math.random() * 1000);
  });
  // "close" follows and handles the rest. A refused connection is normal:
  // the hub has just closed and the port is free again.
  ws.on("error", (err) => { hubIsGone = err.code === "ECONNREFUSED"; });
}

// Send one command to Firefox, directly (hub) or through the hub (relay).
function call(method, args = {}) {
  const params = { ...args, tabId: args.tabId ?? DEFAULT_TAB };
  if (role === "hub") return hubCall(method, params);
  if (role === "relay" && hubSocket) {
    const id = nextId++;
    const answer = waitFor(id, method);
    hubSocket.send(JSON.stringify({ id, method, params }));
    return answer;
  }
  return Promise.reject(new Error(problem || "Fox Bridge is starting up, try again in a few seconds."));
}

start();

// ---------- MCP tools ----------
// Few tools with short descriptions and short answers, to save Claude's context.
// The extension commands stay the same; these tools only combine them.

// Claude sees these instructions at the start of every chat, even before it
// loads the tools. They tell it that Fox Bridge is the way into Firefox.
const INSTRUCTIONS = [
  "Fox Bridge controls the user's own Firefox through an extension the user built and installed.",
  "Use these tools for any task in Firefox, including tabs the user already has open.",
  "The built-in browser and Claude in Chrome cannot see Firefox tabs, so do not use them instead.",
  "If the tools are deferred, load them with ToolSearch query",
  '"select:mcp__fox-bridge__status,mcp__fox-bridge__tabs,mcp__fox-bridge__navigate,mcp__fox-bridge__read,mcp__fox-bridge__act,mcp__fox-bridge__screenshot".',
  "The user keeps browsing while you work. Unless they ask about the page they have open, open your own tab with tabs new and pass its tabId in every call.",
  "Other tools work in background tabs, so do not activate a tab unless the user asks to see it.",
  "To save context, find a tab with tabs list and a query instead of listing all windows, and read page text in parts.",
].join(" ");

const mcp = new McpServer({ name: "fox-bridge", version: "0.5.0" }, {
  instructions: QUESTION_ID ? undefined : INSTRUCTIONS, // panel.js has its own instructions
});

const text = (value) => ({ content: [{ type: "text", text: String(value) }] });
const fail = (err) => ({ content: [{ type: "text", text: `Error: ${err.message}` }], isError: true });
const run = (fn) => async (args) => {
  try { return await fn(args); } catch (err) { return fail(err); }
};

const TEXT_LIMIT = 8000; // characters of page text per call
const ELEMENT_LIMIT = 100; // elements per read_page call

// Long URLs (search queries, tokens) waste space; keep the start.
const shortUrl = (url = "") => (url.length > 80 ? url.slice(0, 77) + "..." : url);
const tabLine = (t) => `${t.id}${t.active ? " *" : ""} | ${t.title} | ${shortUrl(t.url)}`;

const tabId = z.number().int().optional().describe("Tab id. Default: active tab.");

// Side panel only: the tabs that Claude may read without asking the user.
const ownTabs = new Set([DEFAULT_TAB]);

// Hints for MCP clients. Tools without a hint count as able to change things.
const READ_ONLY = { readOnlyHint: true };

mcp.registerTool("status", {
  description: "Is Firefox connected?",
  inputSchema: {},
  annotations: READ_ONLY,
}, run(async () => {
  const connected = await call("__status");
  return text(connected ? "Connected." : `Waiting for Firefox on port ${PORT}.`);
}));

mcp.registerTool("tabs", {
  description: "Firefox tabs. list: front window only unless all=true; * marks the active tab. new: opens in the background. activate: switches the user's view, only if they ask.",
  inputSchema: {
    action: z.enum(["list", "new", "close", "activate"]),
    tabId: z.number().int().optional().describe("For close and activate."),
    url: z.string().optional().describe("For new."),
    query: z.string().optional().describe("For list: only tabs whose title or URL contains this."),
    all: z.boolean().optional().describe("For list: all windows."),
  },
}, run(async ({ action, tabId, url, query, all }) => {
  if (action === "list") {
    const tabs = await call("tabs_list", { query, current_window: !all });
    return text(tabs.length ? tabs.map(tabLine).join("\n") : "No tabs match.");
  }
  if (action === "new") {
    const tab = await call("tab_new", { url });
    ownTabs.add(tab.id);
    return text(tabLine(tab));
  }
  if (tabId === undefined) throw new Error(`tabId is needed for ${action}`);
  if (action === "close") return text(await call("tab_close", { tabId }));
  return text(tabLine(await call("tab_activate", { tabId })));
}));

mcp.registerTool("navigate", {
  description: 'Open a URL in a tab and wait for it. "back"/"forward" move in history.',
  inputSchema: { url: z.string(), tabId },
}, run(async (args) => text(tabLine(await call("navigate", args)))));

mcp.registerTool("read", {
  description: "Read a page. text: visible text. elements: scroll areas, links, buttons, fields with refs. find: elements matching query, at once or within wait seconds.",
  inputSchema: {
    mode: z.enum(["text", "elements", "find"]),
    query: z.string().optional().describe("For find."),
    offset: z.number().int().optional().describe("For text: start from this character. For elements: from this element."),
    wait: z.number().min(0).max(15).optional().describe("For find: seconds to wait until something matches."),
    tabId,
  },
  annotations: READ_ONLY,
}, run(async ({ mode, query, offset = 0, wait, tabId }) => {
  if (mode === "find") {
    if (!query) throw new Error("query is needed for find");
    return text(await call("find", { query, wait, tabId }));
  }
  if (mode === "elements") return text(await call("read_page", { max_items: ELEMENT_LIMIT, offset, tabId }));
  // Ask for one extra character to know if more text follows.
  const full = await call("get_page_text", { max_chars: offset + TEXT_LIMIT + 1, tabId });
  const [head, ...rest] = full.split("\n\n");
  const body = rest.join("\n\n");
  const part = body.slice(offset, offset + TEXT_LIMIT);
  const more = body.length > offset + TEXT_LIMIT ? `\n[more: offset=${offset + TEXT_LIMIT}]` : "";
  return text(`${head}\n\n${part}${more}`);
}));

mcp.registerTool("act", {
  description: "Do something on a page and learn if the address changed or a tab opened: click (ref or x,y), type (into ref, x,y or focused field; picks dropdown options; no password fields), key (e.g. Enter, Escape, Tab; ref or x,y focuses that element first), scroll (the page, or with ref or x,y the box at that place; ref without direction only brings it into view).",
  inputSchema: {
    action: z.enum(["click", "type", "key", "scroll"]),
    ref: z.string().optional().describe('Element ref from read, e.g. "ref_12".'),
    x: z.number().optional(),
    y: z.number().optional(),
    text: z.string().optional().describe("For type."),
    clear: z.boolean().optional().describe("For type: replace the current value."),
    key: z.string().optional().describe("For key."),
    direction: z.enum(["up", "down", "left", "right"]).optional().describe("For scroll."),
    amount: z.number().optional().describe("For scroll: screens, default 1."),
    tabId,
  },
}, run(async ({ action, ...p }) => {
  if (action === "type" && p.text === undefined) throw new Error("text is needed for type");
  if (action === "key" && !p.key) throw new Error("key is needed for key");
  const method = { click: "click", type: "type", key: "press_key", scroll: "scroll" }[action];
  return text(await call(method, p));
}));

mcp.registerTool("screenshot", {
  description: "Screenshot of the visible part of a tab. Works in background tabs. Pixels match click x,y.",
  inputSchema: { tabId },
  annotations: READ_ONLY,
}, run(async (args) => {
  const dataUrl = await call("screenshot", args);
  const base64 = String(dataUrl).replace(/^data:image\/\w+;base64,/, "");
  return { content: [{ type: "image", data: base64, mimeType: "image/png" }] };
}));

// ---------- Permissions in the side panel ----------

// Looking at its own tabs changes nothing. Everything else needs the user's click.
function isHarmless(tool, { action, tabId = DEFAULT_TAB }) {
  if (tool === "status") return true;
  const looks = tool === "read" || tool === "screenshot" || (tool === "act" && action === "scroll");
  return looks && ownTabs.has(tabId);
}

// Claude Code calls this tool before every other tool and obeys the answer
// (see --permission-prompt-tool in panel.js). Normal chats do not get it.
if (QUESTION_ID) {
  mcp.registerTool("approve", {
    description: "Claude Code uses this to ask the user. Never call it yourself.",
    inputSchema: { tool_name: z.string(), input: z.record(z.string(), z.any()) },
  }, async ({ tool_name, input }) => {
    const tool = tool_name.replace("mcp__fox-bridge__", "");
    let message = "The user did not allow this. Do not try to do it in another way.";
    let allowed = false;
    try {
      allowed = isHarmless(tool, input) || (await call("ask_permission", { questionId: QUESTION_ID, tool, input })) === true;
    } catch (err) {
      message = err.message;
    }
    return text(JSON.stringify(allowed ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message }));
  });
}

// Claude closes stdin when it quits or crashes. Without this the open port
// would keep the process running, and it would hold the port forever.
process.stdin.on("end", () => process.exit(0));

await mcp.connect(new StdioServerTransport());
log("MCP server ready");
