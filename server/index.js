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

const PORT = Number(process.env.FOX_BRIDGE_PORT || 17320);
const CONFIG_DIR = process.env.FOX_BRIDGE_HOME || path.join(os.homedir(), ".fox-bridge");
const TOKEN_FILE = path.join(CONFIG_DIR, "token");
const EXTENSION_ID = "fox-bridge@vladber";
// Firefox reads extension settings from this file ("managed storage").
// This is how the extension gets the key without pasting it by hand.
const MANAGED_FILE = path.join(
  os.homedir(), "Library", "Application Support", "Mozilla", "ManagedStorage", `${EXTENSION_ID}.json`
);
const COMMAND_TIMEOUT_MS = 30000;
// Only a shell understands "~". Without this the server would make a folder with the name "~".
const UPLOADS_DIR = (process.env.FOX_BRIDGE_UPLOADS || "~/Fox Bridge Uploads").replace(/^~(?=[/\\]|$)/, () => os.homedir());
const UPLOAD_LIMIT_MB = 20;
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
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Firefox did not answer "${label}" in ${COMMAND_TIMEOUT_MS / 1000} s`));
    }, COMMAND_TIMEOUT_MS);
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
let oldExtension = false; // hub only: the extension does not know the handshake or the newer commands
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
  "The Fox Bridge extension is too old for this server. Install version 0.5.3 or newer in Firefox.";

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
        if (fromExtension && !extension && msg.type === "hello" && msg.token) oldExtension = true;
        ws.close(4003, "bad handshake");
        return;
      }
      clearTimeout(authTimer);
      authorized = true;
      if (fromExtension) {
        oldExtension = !msg.version; // sent since 0.5.3. Older ones ignore, for example, the ref of a key.
        if (extension) extension.close(4000, "replaced by a new connection");
        extension = ws;
        log("extension connected");
      }
      ws.send(JSON.stringify({ type: "welcome" }));
      return;
    }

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
      rejectAll("Firefox disconnected");
      log("extension disconnected");
    }
  });
}

function hubCall(method, params = {}) {
  if (oldExtension) return Promise.reject(new Error(OLD_EXTENSION));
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
function call(method, params = {}) {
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

// ---------- Files to upload ----------
// A web page can contain orders for Claude. So this program, and not Claude, decides
// which files can go to a site: only those that the user has put into one folder.

// Pages often check the type. These are the types that Firefox itself gives to such files.
const FILE_TYPES = {
  pdf: "application/pdf", rtf: "text/rtf", txt: "text/plain", md: "text/markdown", csv: "text/csv", json: "application/json",
  xml: "text/xml", html: "text/html", ics: "text/calendar", epub: "application/epub+zip",
  doc: "application/msword", xls: "application/vnd.ms-excel", ppt: "application/vnd.ms-powerpoint",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text", ods: "application/vnd.oasis.opendocument.spreadsheet",
  odp: "application/vnd.oasis.opendocument.presentation",
  pages: "application/x-iwork-pages-sffpages", numbers: "application/x-iwork-numbers-sffnumbers", key: "application/x-iwork-keynote-sffkey",
  zip: "application/zip", gz: "application/x-gzip", "7z": "application/x-7z-compressed", rar: "application/x-rar",
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", heic: "image/heic", heif: "image/heif",
  avif: "image/avif", svg: "image/svg+xml", bmp: "image/bmp", tif: "image/tiff", tiff: "image/tiff",
  mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm", avi: "video/x-msvideo",
  mp3: "audio/mpeg", m4a: "audio/x-m4a", wav: "audio/x-wav", ogg: "application/ogg", flac: "audio/flac",
};

// The name is only compared with the names in the folder and never used as a path,
// so "../secret.txt" matches nothing. isFile() is false for folders and symbolic links.
function readUpload(name) {
  if (!path.isAbsolute(UPLOADS_DIR)) throw new Error(`FOX_BRIDGE_UPLOADS must be a full path, not "${UPLOADS_DIR}".`);
  fs.mkdirSync(UPLOADS_DIR, { recursive: true, mode: 0o700 });
  const names = fs.readdirSync(UPLOADS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isFile() && !entry.name.startsWith("."))
    .map((entry) => entry.name);
  // The same letter, like é, can be written in two ways. normalize() makes them equal.
  const found = names.find((n) => n.normalize() === name.normalize());
  if (!found) {
    const there = names.length ? `Files there: ${names.slice(0, 30).join(", ")}${names.length > 30 ? ` and ${names.length - 30} more` : ""}.` : "The folder is empty.";
    throw new Error(`No file "${name}" in ${UPLOADS_DIR}. ${there} Ask the user to put the file there. Do not copy it yourself.`);
  }
  const file = path.join(UPLOADS_DIR, found);
  if (fs.statSync(file).size > UPLOAD_LIMIT_MB * 1024 * 1024) throw new Error(`"${found}" is bigger than ${UPLOAD_LIMIT_MB} MB.`);
  const bytes = fs.readFileSync(file);
  // An alias from Finder is a small file that tells where the real one is.
  if (bytes.toString("latin1", 0, 12) === "book\0\0\0\0mark") {
    throw new Error(`"${found}" is an alias, not the file itself. Ask the user to put the file there.`);
  }
  return {
    name: found.normalize(),
    type: FILE_TYPES[path.extname(found).slice(1).toLowerCase()] || "",
    base64: bytes.toString("base64"),
  };
}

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
  '"select:mcp__fox-bridge__status,mcp__fox-bridge__tabs,mcp__fox-bridge__navigate,mcp__fox-bridge__read,mcp__fox-bridge__act,mcp__fox-bridge__upload,mcp__fox-bridge__screenshot".',
  "The user keeps browsing while you work. Unless they ask about the page they have open, open your own tab with tabs new and pass its tabId in every call.",
  "Other tools work in background tabs, so do not activate a tab unless the user asks to see it.",
  "To save context, find a tab with tabs list and a query instead of listing all windows, and read page text in parts.",
].join(" ");

const mcp = new McpServer({ name: "fox-bridge", version: "0.7.0" }, { instructions: INSTRUCTIONS });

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
  if (action === "new") return text(tabLine(await call("tab_new", { url })));
  if (tabId === undefined) throw new Error(`tabId is needed for ${action}`);
  if (action === "close") return text(await call("tab_close", { tabId }));
  return text(tabLine(await call("tab_activate", { tabId })));
}));

mcp.registerTool("navigate", {
  description: 'Open a URL in a tab and wait for it. "back"/"forward" move in history. read and act do not work in a PDF: open its address with #page=2&zoom=page-fit at the end and take a screenshot. If the page is blank, it is still loading: take another.',
  inputSchema: { url: z.string(), tabId },
}, run(async (args) => text(tabLine(await call("navigate", args)))));

mcp.registerTool("read", {
  description: "Read a page. text: visible text. elements: scroll areas, links, buttons, fields and frames with refs. find: elements matching query, at once or within wait seconds.",
  inputSchema: {
    mode: z.enum(["text", "elements", "find"]),
    query: z.string().optional().describe("For find."),
    offset: z.number().int().min(0).optional().describe("For text: start from this character. For elements: from this element."),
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
  if ((p.x === undefined) !== (p.y === undefined)) throw new Error("Give both x and y");
  const method = { click: "click", type: "type", key: "press_key", scroll: "scroll" }[action];
  return text(await call(method, p));
}));

mcp.registerTool("upload", {
  description: `Put a file into a file field of a page, without the system file window. Only files that the user has put into ${UPLOADS_DIR}. Many sites send the file at once, so ask the user first, unless they asked for this file on this site.`,
  inputSchema: {
    file: z.string().describe('Name in that folder, e.g. "resume.pdf".'),
    site: z.string().describe('Site of the tab, e.g. "jobs.lever.co". The user sees it when they allow the upload.'),
    ref: z.string().describe('Ref of the file field from read. Its role is "file". Hidden ones are listed too.'),
    // Not the active tab by default: the user may switch tabs before they allow the upload.
    tabId: z.number().int().describe("Tab id."),
  },
  // Claude Code asks the user about every call, even if it asks about nothing else.
  _meta: { "anthropic/requiresUserInteraction": true },
  // Other programs may look at this hint to decide if they must ask.
  annotations: { destructiveHint: true },
}, run(async ({ file, ...p }) => {
  try {
    return text(await call("upload", { ...p, ...readUpload(file) }));
  } catch (err) {
    // The command was sent, but the answer was lost, for example because the page shows a message window.
    if (/^(Firefox did not answer|Firefox disconnected|Lost connection)/.test(err.message)) {
      throw new Error(`${err.message}. The site may already have the file. Look at the page before you try again.`);
    }
    if (!err.message.startsWith("Unknown command")) throw err;
    throw new Error("The Fox Bridge extension is too old to upload files. Install version 0.6.0 or newer in Firefox.");
  }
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

// Claude closes stdin when it quits or crashes. Without this the open port
// would keep the process running, and it would hold the port forever.
process.stdin.on("end", () => process.exit(0));

await mcp.connect(new StdioServerTransport());
log("MCP server ready");
