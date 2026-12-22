// Fox Bridge side panel: a chat with Claude about the page in this window.
// background.js passes the messages to the server and back.

const $ = (id) => document.getElementById(id);
const port = browser.runtime.connect(); // closes together with the panel

let connected = false;
let chat = newChat();
let waiting = null; // { id, note } while Claude is answering
let answer = null; // the piece of the answer that is growing now

function newChat() {
  return { sessionId: crypto.randomUUID(), resume: false };
}

// ---------- Messages on the screen ----------

function addMessage(text, cls) {
  const list = $("messages");
  // Follow the answer, unless the user scrolled up to read something.
  const atEnd = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
  const element = document.createElement("div");
  element.className = `message ${cls}`;
  element.textContent = text; // never innerHTML: the answer may contain text from any page
  list.append(element);
  if (waiting?.note) list.append(waiting.note); // "Working..." stays the last line
  if (atEnd || cls === "user") list.scrollTop = list.scrollHeight;
  return element;
}

function addText(text) {
  const list = $("messages");
  const atEnd = list.scrollHeight - list.scrollTop - list.clientHeight < 40;
  answer ??= addMessage("", "claude");
  answer.append(text);
  if (atEnd) list.scrollTop = list.scrollHeight;
}

// Shows what Claude wants to do and the buttons to decide. No button gets the focus,
// so an Enter that was meant for the text field cannot allow anything.
function addPermission({ permissionId, text, site }) {
  const card = addMessage(`Claude wants to:\n${text}`, "permission");
  card.dataset.action = text;
  const buttons = document.createElement("div");
  const addButton = (label, cls, answer) => {
    const button = document.createElement("button");
    button.textContent = label;
    button.className = cls;
    button.addEventListener("click", () => {
      port.postMessage({ type: "permissionAnswer", permissionId, ...answer });
      closePermission(card, answer.allow ? "Allowed" : "Denied");
    });
    buttons.append(button);
    return button;
  };
  addButton("Allow", "allow", { allow: true });
  addButton("Deny", "deny", { allow: false });
  if (site) {
    addButton(`Allow on ${site}`, "site", { allow: true, wholeSite: true }).title =
      "Claude can click, type and send on this site without asking, until you start another chat or close the panel";
  }
  card.append(buttons);
  card.scrollIntoView({ block: "nearest" });
}

function closePermission(card, result) {
  card.textContent = `${result}: ${card.dataset.action}`; // also removes the buttons
  card.className = "message step";
}

function finish(text, cls) {
  for (const card of document.querySelectorAll(".permission")) closePermission(card, "Not answered");
  waiting.note.remove();
  waiting = null;
  answer = null;
  if (text) addMessage(text, cls);
  updateButtons();
  saveChat();
}

function updateButtons() {
  $("send").textContent = waiting ? "Stop" : "Send";
  $("send").disabled = !connected;
  $("new").disabled = $("toggle").disabled = Boolean(waiting);
}

function showStatus({ state, chat: serverHasChat }) {
  connected = state === "connected" && serverHasChat;
  if (connected) $("status").textContent = "";
  else if (state === "connected") $("status").textContent = "The Fox Bridge program is too old for the panel. Update it and restart Claude.";
  else $("status").textContent = "Not connected. Start Claude on this computer and check the Fox Bridge icon.";
  if (!connected && waiting) finish("The connection was lost before Claude answered.", "error");
  updateButtons();
}

// ---------- History ----------

// Firefox keeps the text of the last chats, one storage entry per chat, so panels
// in two windows do not overwrite each other. Claude keeps its own copy, which it
// needs to continue the conversation.
const CHAT_PREFIX = "chat:";
const MAX_CHATS = 20;

async function savedChats() {
  const all = await browser.storage.local.get(null);
  const chats = Object.keys(all).filter((key) => key.startsWith(CHAT_PREFIX)).map((key) => all[key]);
  return chats.sort((a, b) => b.time - a.time);
}

async function saveChat() {
  if (browser.extension.inIncognitoContext) return; // private windows leave no traces
  const messages = [...document.querySelectorAll(".message:not(.note, .permission)")]
    .map((element) => ({ text: element.textContent, cls: element.className.replace("message ", "") }));
  if (!messages.length) return;
  await browser.storage.local.set({ [CHAT_PREFIX + chat.sessionId]: { ...chat, time: Date.now(), messages } });
  const old = (await savedChats()).slice(MAX_CHATS);
  await browser.storage.local.remove(old.map(({ sessionId }) => CHAT_PREFIX + sessionId));
}

function openChat({ sessionId, resume, messages }) {
  chat = { sessionId, resume };
  $("messages").textContent = "";
  showHistory(false);
  for (const { text, cls } of messages) addMessage(text, cls);
  $("question").focus();
}

function showHistory(visible) {
  $("history").hidden = !visible;
  $("messages").hidden = $("form").hidden = visible;
  $("toggle").textContent = visible ? "Back" : "History";
}

function addHistoryButton(label, onClick) {
  const button = document.createElement("button");
  button.textContent = label;
  button.addEventListener("click", onClick);
  $("history").append(button);
  return button;
}

async function listHistory() {
  const chats = await savedChats();
  $("history").textContent = chats.length ? "" : "No chats yet.";
  for (const saved of chats) {
    const date = document.createElement("small");
    date.textContent = new Date(saved.time).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
    addHistoryButton(saved.messages[0].text, () => openChat(saved)).append(date);
  }
  if (!chats.length) return;
  addHistoryButton("Delete all chats from Firefox", async () => {
    await browser.storage.local.remove(chats.map(({ sessionId }) => CHAT_PREFIX + sessionId));
    openChat({ ...newChat(), messages: [] });
  }).id = "delete";
}

$("toggle").addEventListener("click", async () => {
  if ($("history").hidden) await listHistory();
  showHistory($("history").hidden);
});

// ---------- Questions and answers ----------

async function ask() {
  const text = $("question").value.trim();
  if (!text || !connected || waiting) return;
  $("question").value = "";
  addMessage(text, "user");
  const id = crypto.randomUUID();
  waiting = { id, note: null };
  waiting.note = addMessage("Working...", "note");
  updateButtons();
  // Remember the tab now: the user may switch to another one while Claude works.
  const [tab] = await browser.tabs.query({ active: true, currentWindow: true });
  port.postMessage({ type: "chat", id, text, tabId: tab.id, model: $("model").value, ...chat });
  saveChat();
}

port.onMessage.addListener((msg) => {
  if (msg.id !== waiting?.id) return;
  if (msg.event === "started") {
    chat.resume = true;
    saveChat(); // the user may close the panel before the answer ends
  }
  if (msg.event === "text") addText(msg.text);
  if (msg.event === "step") {
    answer = null; // the text after this step is a new piece
    addMessage(msg.text, "step");
  }
  if (msg.event === "permission") {
    answer = null;
    addPermission(msg);
  }
  if (msg.event === "done") finish();
  if (msg.event === "stopped") finish("Stopped.", "note");
  if (msg.event === "error") finish(msg.text, "error");
});

$("form").addEventListener("submit", (event) => {
  event.preventDefault();
  ask();
});

$("send").addEventListener("click", (event) => {
  if (!waiting) return; // the form sends the question
  event.preventDefault();
  port.postMessage({ type: "chatStop", id: waiting.id });
});

$("new").addEventListener("click", () => {
  openChat({ ...newChat(), messages: [] });
});

$("model").addEventListener("change", () => browser.storage.local.set({ model: $("model").value }));
browser.storage.local.get({ model: "sonnet" }).then(({ model }) => { $("model").value = model; });

$("question").addEventListener("keydown", (event) => {
  // isComposing: Enter that only confirms a word in Chinese or Japanese input.
  if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
  event.preventDefault();
  ask();
});

browser.runtime.onMessage.addListener((msg) => {
  if (msg.type === "status") showStatus(msg);
});

browser.runtime.sendMessage({ type: "getStatus" }).then(showStatus);
