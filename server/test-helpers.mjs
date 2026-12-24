// Shared by test-server.mjs and test-firefox.mjs.
import assert from "node:assert/strict";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import crypto from "node:crypto";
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
