// Shared by test-server.mjs and test-firefox.mjs.
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import { fileURLToPath } from "node:url";

export const serverFile = fileURLToPath(new URL("./index.js", import.meta.url));
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function freePort() {
  return new Promise((resolve) => {
    const probe = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(String(port)));
    });
  });
}

const chats = [];

// Starts a copy of the server, like a Claude chat does.
export async function startChat(env) {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [serverFile], env: { ...process.env, ...env }, stderr: "ignore",
  }));
  chats.push(client);
  return client;
}

export const closeChats = () => Promise.all(chats.map((chat) => chat.close()));

// Stands in for the real claude program, so the tests cost nothing and need no login.
// Answers in pieces with what it received. "crash" and "hang" make it fail in these ways.
export function writeFakeClaude(file) {
  fs.writeFileSync(file, `#!/usr/bin/env node
    const question = require("node:fs").readFileSync(0, "utf8");
    const args = process.argv.slice(2);
    const print = (msg) => console.log(JSON.stringify(msg));
    const say = (text) => print({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
    if (question === "crash") process.exit(3);
    print({ type: "system", subtype: "init" });
    if (question === "hang") {
      say("Half an ans");
      setInterval(() => {}, 1000);
    } else {
      say("Let me look.");
      print({ type: "assistant", message: { content: [{ type: "tool_use", name: "mcp__fox-bridge__read", input: { mode: "text" } }] } });
      const leaked = Object.keys(process.env).filter((name) => /^(CLAUDE|ANTHROPIC)/.test(name));
      const { env } = JSON.parse(args[args.indexOf("--mcp-config") + 1]).mcpServers["fox-bridge"];
      const seen = JSON.stringify({ question, resumed: args.includes("--resume"), tab: env.FOX_BRIDGE_TAB, args, leaked });
      say(seen.slice(0, 20));
      say(seen.slice(20));
      print({ type: "result", subtype: "success", is_error: false, result: seen });
    }`, { mode: 0o755 });
  return file;
}

// The handshake is written here again on purpose, so a mistake in the server is noticed.
export const newNonce = () => crypto.randomBytes(16).toString("hex");
export const makeProof = (key, side, clientNonce, serverNonce) =>
  crypto.createHmac("sha256", key).update(`${side}:${clientNonce}:${serverNonce}`).digest("hex");

export const callTool = (client, name, args = {}) => client.callTool({ name, arguments: args });
export const callText = async (...args) => (await callTool(...args)).content[0].text;

// Repeats a status check until it matches, instead of guessing how long to sleep.
export async function waitForStatus(client, pattern, tries = 50) {
  let status;
  for (let i = 0; i < tries; i++) {
    status = await callText(client, "status");
    if (pattern.test(status)) return;
    await sleep(100);
  }
  assert.match(status, pattern);
}
