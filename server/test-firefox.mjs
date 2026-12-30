// Tests with a real Firefox: the server, the extension and a web page together.
// Firefox runs without a window, with a new empty profile.
// The extension is a temporary copy with its own id, key and port,
// so it cannot connect to your real server or read your real key.
// Run: cd server && npm run test:firefox
import { after, before, test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import WebSocket, { WebSocketServer } from "ws";
import { callText, callTool, closeChats, freePort, newNonce, sleep, startChat, waitForStatus } from "./test-helpers.mjs";

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "fox-bridge-firefox-"));
// Firefox gives every extension a random address. A fixed one lets the tests open the popup.
const TEST_ID = "fox-bridge-test@example.com";
const TEST_UUID = "11111111-2222-4333-8444-555555555555";
const uploads = path.join(tempDir, "uploads");
const silent = [];
let chat, firefox, bidi, site, host, token, port;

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
  // Lists that open in different ways. The last ones check what only a real mouse used to send,
  // or need a moment between two events, like pages made with React.
  "/lists": `<title>Lists</title><style>div { width: 200px }</style><h1>Lists</h1><script>
    // React draws the page in a task like this, a moment after the event.
    function later(action) {
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = action;
      port2.postMessage(null);
    }
    const lists = {
      mouseenter: [["mouseenter"]], mouseover: [["mouseover"]], pointerenter: [["pointerenter"]], pointermove: [["pointermove"]],
      pointerdown: [["pointerdown", (e) => e.pointerType === "mouse" && e.isPrimary]], mousedown: [["mousedown", (e) => e.buttons === 1]],
      click: [["click", (e) => e.detail === 1 && document.elementFromPoint(e.clientX, e.clientY).closest("div") === e.currentTarget]],
      "hover, then press": [["mouseenter"], ["mousedown"]], "press, then click": [["mousedown"], ["click"]],
    };
    for (const [name, steps] of Object.entries(lists)) {
      const field = document.body.appendChild(document.createElement("div"));
      field.innerHTML = "<span>" + name + "</span>";
      field.setAttribute("role", "combobox");
      let done = 0;
      steps.forEach(([type, check = () => true], i) => field.addEventListener(type, (e) => {
        if (done !== i || !check(e)) return;
        later(() => { if (++done === steps.length) document.title = "Open: " + name; });
      }));
    }
    // Like Base UI: the mouse opens the list in the next frame, a screen reader opens it at once, and a click
    // after that does nothing. Firefox gives a background tab almost no frames. Here it gets none.
    const framed = document.body.appendChild(document.createElement("button"));
    framed.textContent = "in a frame";
    let atOnce;
    const show = () => { document.title = "Open: in a frame"; };
    framed.addEventListener("pointerdown", (e) => { atOnce = e.width === 0 && e.height === 0; });
    framed.addEventListener("mousedown", () => (atOnce ? show() : requestAnimationFrame(() => document.hidden || show())));
    // These lists take the focus when they open.
    for (const type of ["pointerdown", "mousedown"]) {
      const button = document.body.appendChild(document.createElement("button")), list = document.body.appendChild(document.createElement("p"));
      button.textContent = "focus after " + type;
      list.tabIndex = -1;
      button.addEventListener(type, () => later(() => list.focus()));
      button.addEventListener("click", () => { document.title = document.activeElement === list ? "Open: " + button.textContent : "Closed"; });
    }
    const inner = document.body.appendChild(document.createElement("div"));
    inner.innerHTML = "<p>inside</p>";
    inner.setAttribute("role", "combobox");
    inner.firstChild.addEventListener("mouseenter", () => { document.title = "Open: inside"; });</script>`,
  // Writes down the events of the mouse, except the ones on the way to the first button.
  // The first list is ready, but nobody sees it until the tab is open. The price changes all the time.
  "/unseen": `<title>Unseen</title><div role="combobox" aria-label="Coin" tabindex="0" onclick="coins.hidden = false; this.lastChild.replaceWith(new Image(9, 9))">Choose<img width="9" height="9"></div>
    <div id="coins" hidden style="position: fixed; inset: 0; pointer-events: none"><ul style="opacity: 0"><li>Bitcoin</li></ul>
      <ul style="position: absolute; left: -1000vw; top: -1000vh"><li>Ether</li></ul></div><p id="price"></p><script>setInterval(() => { price.textContent = Math.random(); }, 20);</script>
    <div role="combobox" aria-label="Account" onclick="accounts.hidden = false">Choose</div><ul id="accounts" hidden><li>Spot</li></ul>`,
  "/changes": `<title>Changes</title><button>Dead</button><button onclick="this.textContent = 'Sent'">Send</button><input aria-label="City">
    <label><input type="checkbox">Agree</label><button aria-pressed="false" onclick="this.ariaPressed = 'true'">Like</button>`,
  "/mouse": `<title>Mouse</title><style>body { margin: 0 } button { display: block; width: 100px; height: 50px }</style>
    <button id="one">One</button><p id="around" style="margin: 0"><button id="two"><b id="text">Two</b></button></p><script>
    const events = [], name = (el) => el && (el.id || el.nodeName);
    for (const kind of ["pointer", "mouse"]) for (const what of ["over", "enter", "move", "down", "up", "out", "leave"]) addEventListener(kind + what, note, true);
    addEventListener("click", note, true);
    function note(e) {
      const { type, bubbles, cancelable, composed, button, buttons, pointerType, isPrimary, pressure, width, height, clientX, clientY } = e;
      const detail = type === "mousemove" ? "" : e.detail; // Firefox counts old clicks here
      events.push([type, name(e.target), name(e.relatedTarget), bubbles, cancelable, composed, button, buttons, detail, pointerType, isPrimary, pressure, width, height, clientX, clientY].join(" "));
      if (type === "click" && e.target.id === "one") events.length = 0;
    }</script>`,
  // A menu over the page that is open only while the mouse is there.
  "/hover-menu": `<title>Hover menu</title><style>body { margin: 0 } #menu { position: fixed; inset: 40px 0 0; background: white }</style>
    <div id="nav" style="width: 200px"><button>Products</button><div id="menu" hidden><a href="#phones">Phones</a></div></div>
    <button style="margin-top: 100px" onclick="document.title = 'bought'">Buy</button><script>
    let timer;
    nav.onmouseenter = () => { clearTimeout(timer); menu.hidden = false; };
    nav.onmouseleave = () => { timer = setTimeout(() => { menu.hidden = true; }, 200); };</script>`,
  "/pressed": `<title>Pressed</title><input aria-label="Letter"><button onmousedown="event.preventDefault()" onclick="document.title = 'Focus: ' + document.activeElement.ariaLabel">Bold</button>
    <button onmousedown="this.innerHTML = '<i>Opened</i>'" onclick="document.title = 'Icon changed'"><i>Closed</i></button>
    <button onmousedown="location.href = '/second'">Leave</button>`,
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
  "/empty-place": `<title>Empty place</title><style>body { margin: 0 }</style>
    <form action="/paid" style="height: 300px"><input name="card" autofocus></form>`,
  "/frame-links": `<title>Frame links</title><style>body { margin: 0 }</style><iframe src="/links" width="300" height="200"></iframe>`,
  // The next page and the new tab never finish loading.
  "/slow-tabs": `<title>Slow tabs</title><a href="/hangs" target="_blank" onclick="location.href = '/hangs'">Both</a>
    <a href="/hangs?close" target="_blank">Closes itself</a>`,
  "/hangs-later": `<title>Hangs later</title><script>setTimeout(() => { location.href = "/hangs"; }, 300);</script>`,
  "/new-tabs": `<title>New tabs</title><a href="/second" target="_blank" onclick="event.stopPropagation()">Stopped</a>
    <a href="/second" target="_blank" onclick="event.preventDefault(); document.title = 'Own way'">Handled</a>
    <a href="/second?${"long".repeat(200)}" target="_blank">Long address</a>
    <button onclick="window.open('/second?1'); window.open('/second?2')">Two tabs</button>`,
  "/widgets": `<title>Widgets</title><style>body { margin: 0 } input { box-sizing: border-box }</style>
    <label style="position: relative; display: block; height: 40px"><span>I agree</span>
      <input type="checkbox" onchange="document.title = 'agreed'" style="position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0"></label>
    <div style="position: relative; height: 100px"><a href="#video" style="display: block; height: 100px">Video</a>
      <i style="position: absolute; left: 45%; top: 40px; width: 10%; height: 20px; background: red"></i></div>
    <div style="position: relative; height: 40px"><a href="#title" style="display: block; height: 40px">Card title</a>
      <a href="#card" aria-label="Whole card" style="position: absolute; inset: 0"></a></div>
    <div role="combobox" aria-label="Fruit" onclick="fruit.focus()"><input id="fruit" onkeydown="document.title = 'fruit ' + event.key"></div>
    <div onclick="note.focus()"><div id="note" aria-label="Note" contenteditable="plaintext-only"></div></div>`,
  "/editor": `<title>Editor</title><style>body { margin: 0 }</style>
    <div contenteditable="true" aria-label="Letter"><a href="/second" style="display: block; height: 50px">A link</a> old text</div>`,
  "/not-sent": `<title>Not sent</title><form action="/sent"><input aria-label="Street"><button disabled>Order</button></form>
    <form action="/sent"><input aria-label="Phone"><input required><button>Call</button></form>`,
  "/in-frame": `<title>In frame</title><iframe id="frame" src="/form"></iframe><script>addEventListener("load", () => frame.contentWindow.focus());</script>`,
  "/unreachable": `<title>Unreachable</title><style>body { margin: 0 } .tiny { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%) }</style>
    <button id="gone" onclick="document.title = 'clicked'">Goes away</button>
    <div style="position: fixed; left: -300px; top: 0; width: 200px"><button onclick="document.title = 'clicked'">In closed menu</button></div>
    <p>Settings <button class="tiny" onclick="document.title = 'tiny clicked'">Tiny</button></p>
    <p><input class="tiny" type="radio" id="card" aria-label="Pay by card" onchange="document.title = 'card'"><label for="card">Card</label></p>
    <button onclick="gone.style.display = 'none'">Hide it</button><button onclick="banner.hidden = false">Show banner</button>
    <div id="banner" hidden style="position: fixed; inset: 0; background: white">Cookies</div>`,
  "/locked": `<title>Locked</title><input aria-label="Amount" value="0" disabled><textarea aria-label="Contract" readonly>text</textarea>
    <iframe src="/links" tabindex="0" title="Payment"></iframe>`,
  "/embedded": `<title>Embedded</title><p>Fill in the form.</p>
    <iframe src="/form" title="Signup form" width="600" height="300"></iframe>
    <iframe src="/second?counter" width="1" height="1"></iframe>
    <iframe src="/second?${"ad".repeat(300)}" title="Ad" width="300" height="100"></iframe>
    <iframe title="No address" srcdoc="<p>Hello</p>" width="300" height="100"></iframe>
    <iframe title="Empty" src="" width="300" height="100"></iframe>
    <iframe title="Own text" src="/second" srcdoc="<p>Hello</p>" width="300" height="100"></iframe>`,
  // A frame and a link to the address after ?.
  "/shows": `<title>Shows</title><iframe title="Mail" width="300" height="100"></iframe><a>Open mail</a>
    <script>document.querySelector("iframe").src = document.querySelector("a").href = decodeURIComponent(location.search.slice(1));</script>`,
  // The page behind an open dialog, and a closed menu that is only transparent.
  "/layers": `<title>Layers</title><style>html, body { margin: 0; height: 100%; position: relative; overflow: hidden }</style>
    <button onclick="document.title = 'bought'">Buy now</button>
    <div style="opacity: 0; pointer-events: none"><button onclick="document.title = 'signed out'">Sign out</button>
      <label><input type="checkbox" aria-label="Delete all" onchange="document.title = 'deleted'">Delete all</label></div>
    <div id="dark" hidden style="position: absolute; inset: 0"><div role="dialog" style="margin: 100px">Sure?</div></div>
    <button onclick="dark.hidden = false">Show dialog</button>`,
  "/tiny": `<title>Tiny page</title><button onclick="document.title = 'skipped'" style="width: 1px; height: 1px; padding: 0; border: 0">Skip</button>
    <button onclick="banner.hidden = false">Show banner</button>
    <div id="banner" hidden style="position: fixed; inset: 0; background: white">Cookies</div>`,
  "/inputs": `<title>Inputs</title><input type="submit" value="Pay"><input type="checkbox" aria-label="Agree"><input type="file" aria-label="Upload">
    <input type="range" aria-label="Volume" max="10"><input type="date" aria-label="Day">`,
  // Like job sites: the real file fields are hidden, and the page has its own buttons.
  // The form shows what it got. The last field sends the file at once and becomes empty.
  "/files": `<title>Files</title><form action="/got-file" method="post" enctype="multipart/form-data">
      <div>Resume/CV <button type="button" onclick="resume.click()">Attach</button>
        <label style="position: absolute; width: 1px; height: 1px; overflow: hidden">Attach<input type="file" id="resume" name="resume" accept=".pdf,.txt"></label></div>
      <button>Send application</button></form>
    <div>Drop your photo here<div><input type="file" id="photo" style="display: none"></div></div>
    <input type="file" aria-label="Closed" disabled>
    <script>photo.onchange = async () => {
      const file = photo.files[0];
      photo.value = "";
      const bytes = new Uint8Array(await file.arrayBuffer());
      document.title = "Page got " + file.name + " " + file.type + " " + bytes.join();
    };</script>`,
  // The same field for two people, like in a web chat.
  "/chat": `<title>Anna</title><button onclick="history.pushState(null, '', '/chat?boris'); document.title = 'Boris'">Boris</button>
    <label>Photo<input type="file" hidden></label>`,
  // An ordinary site with a page for every person.
  "/person": `<title>Person</title><h1>Person</h1><label>Photo<input type="file"></label>
    <script>document.title = document.querySelector("h1").textContent = location.search.slice(1);</script>`,
  // After a reload there is one more field above the first one.
  "/grows": `<title>Grows</title><script>
    if (sessionStorage.seen) document.write('<label>Public photo<input type="file"></label>');
    sessionStorage.seen = "yes";</script><label>Resume<input type="file"></label>`,
  // The address stays the same, but the field gets another purpose or goes away.
  "/steps": `<title>Steps</title><div><h2>Resume</h2><input type="file"></div>
    <button onclick="document.querySelector('h2').textContent = 'Public photo'">Next</button>
    <button onclick="document.querySelector('div').remove()">Finish</button>`,
  "/hash": `<title>Hash</title><label>Photo<input type="file"></label><button onclick="location.hash = 'boris'">Boris</button>`,
  // Forms like the ones that popular libraries make. Something above the field tells what it is for.
  "/headings": `<title>Headings</title>
    ${["Resume", "Letter"].map((name) => `<div><h3>${name}</h3><div><input type="file" hidden><p>Drag a file here</p></div></div>`).join("")}
    ${["Diploma", "Passport"].map((name) => `<fieldset><legend>${name}</legend><label>Choose file<input type="file" hidden></label></fieldset>`).join("")}
    ${["Photo", "Contract"].map((name, i) => `<div><p>${name}</p><span><button>Upload</button><input type="file" id=":r${i}:" hidden></span><small>Up to 5 MB</small></div>`).join("")}`,
  // Here only the random ids are different.
  "/random-ids": `<title>Random ids</title><label>Attach<input type="file" id="html5_1kb1og"></label><label>Attach<input type="file" id="html5_1kb2xw"></label>`,
  // Opens an empty window and fills it, like many pages do for printing.
  "/prints": `<title>Prints</title><script>const w = open("about:blank"); w.document.title = "Printout"; w.document.body.textContent = "Money";</script>`,
  // Like fields of the Dropzone library: nothing tells what they are for. And two with the same name.
  "/same-files": `<title>Same files</title><div>Resume and photo <input type="file" style="visibility: hidden"><input type="file" style="visibility: hidden"></div>
    <form action="/sent"><input type="file" name="files[]" id="cv"><input type="file" name="files[]" id="letter"></form>`,
  // The first two differ only in the text around them. The next two do not differ, like a form that is on the page twice.
  // Nothing tells what the last one is for.
  "/twins": `<title>Twins</title><div>Passport <label>Attach<input type="file" name="doc"></label></div>
    <div>Diploma <label>Attach<input type="file" name="doc"></label></div>
    <div>Contract <label>Add<input type="file" name="doc" id="same"></label></div>
    <div>Contract <label>Add<input type="file" name="doc" id="same"></label></div>
    <label>Photo<input type="file"></label><input type="file">`,
  "/one-file": `<title>One file</title><main><p>${"Long text. ".repeat(50)}</p><input type="file"></main>`,
  // Shows a file that the site made itself.
  "/makes-file": `<title>Makes file</title><script>
    location.href = URL.createObjectURL(new Blob(["<title>Statement</title>Money"], { type: "text/html" }));</script>`,
  "/no-files": "<title>No files</title><div role='button'>Drop files here</div>",
  "/blog": `<title>Blog</title><nav>Menu</nav><article>${"Long post. ".repeat(100)}</article>
    <article>Related one</article><article>Related two</article>`,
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

// A PDF with two pages: the first is empty, the second is full of lines.
function makePdf() {
  const lines = Array.from({ length: 200 }, (_, i) => `${i * 3} 0 m ${600 - i * 2} 792 l S`).join("\n");
  const objects = ["<</Type/Catalog/Pages 2 0 R>>", "<</Type/Pages/Count 2/Kids[3 0 R 4 0 R]>>",
    "<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]>>", "<</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 5 0 R>>",
    `<</Length ${lines.length}>>stream\n${lines}\nendstream`];
  let pdf = "%PDF-1.4\n", table = "0000000000 65535 f \n";
  objects.forEach((object, i) => {
    table += `${String(pdf.length).padStart(10, "0")} 00000 n \n`;
    pdf += `${i + 1} 0 obj${object}endobj\n`;
  });
  return `${pdf}xref\n0 6\n${table}trailer<</Size 6/Root 1 0 R>>\nstartxref\n${pdf.length}\n%%EOF`;
}

// The bytes of the only file in a sent form: from the first empty line to the line that ends the part.
function fileOf(body) {
  const start = body.indexOf("\r\n\r\n") + 4;
  const line = body.subarray(0, body.indexOf("\r\n"));
  return body.subarray(start, body.indexOf(Buffer.concat([Buffer.from("\r\n"), line]), start));
}

function startSite() {
  site = http.createServer((req, res) => {
    const [name, query] = req.url.split("?");
    if (name === "/silent") return void silent.push(res); // no answer yet
    if (name === "/hangs") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      return res.write(`<!doctype html><title>Hangs</title>${query ? "<script>setTimeout(close, 1500)</script>" : ""}<p>Part`);
    }
    if (name === "/pdf") return res.writeHead(200, { "content-type": "application/pdf" }).end(makePdf());
    if (name === "/got-file") {
      const parts = [];
      return req.on("data", (part) => parts.push(part)).on("end", () => {
        const hash = crypto.createHash("sha256").update(fileOf(Buffer.concat(parts))).digest("hex");
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html><title>Got ${hash}</title>`);
      });
    }
    if (name === "/redirect") return res.writeHead(302, { location: decodeURIComponent(query) }).end();
    const page = name === "/leads-to" ? `<title>Leads to</title><button onclick="location.href = decodeURIComponent(location.search.slice(1))">Go</button>
      <a id="link" target="_blank">Tab</a><script>link.href = decodeURIComponent(location.search.slice(1))</script>` : PAGES[name];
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
  manifest.background.scripts.unshift("test-settings.js");
  fs.writeFileSync(manifestFile, JSON.stringify(manifest));
  // Does what a user does in the popup: saves the key and the port.
  // The rest is what extension 0.4.0 with its side panel left behind.
  const saved = { token, port, model: "opus", "chat:1": { messages: [] }, "chat:2": { messages: [] } };
  fs.writeFileSync(path.join(dir, "test-settings.js"), `browser.storage.local.set(${JSON.stringify(saved)});
    // Unloads /sleeps pages once per URL, like Firefox does with old tabs after a restart.
    const slept = new Set();
    browser.tabs.onUpdated.addListener((id, info, tab) => {
      if (info.status !== "complete" || !tab.url.includes("/sleeps") || slept.has(tab.url)) return;
      slept.add(tab.url);
      setTimeout(() => browser.tabs.discard(id), 300);
    });
    browser.tabs.onUpdated.addListener((id, info, tab) => {
      if (tab.isArticle && tab.url.endsWith("?reader")) browser.tabs.toggleReaderMode(id);
    });`);
  // Acts like a user in the real popup: types the text after # into the list and clicks Save.
  // Without # it does nothing: Save reconnects the extension and would disturb other tests.
  fs.appendFileSync(path.join(dir, "popup.html"), '<script src="test-popup.js"></script>');
  fs.writeFileSync(path.join(dir, "test-popup.js"), `if (location.href.includes("#")) setTimeout(() => {
    $("blocked").value = decodeURIComponent(location.hash.slice(1));
    $("save").click();
    setTimeout(async () => {
      const names = Object.keys(await browser.storage.local.get(null)).sort();
      document.title = "Popup: " + $("status").textContent + " (saved: " + names + ") / " + $("blocked").value;
    }, 300);
  }, 300);`); // the popup needs a moment to load its settings
  return dir;
}

// Starts Firefox and installs the extension through WebDriver BiDi,
// the remote control protocol that is built into Firefox.
async function startFirefox(extensionDir) {
  const profile = path.join(tempDir, "profile");
  fs.mkdirSync(profile);
  // On these sites the user has allowed popups.
  const permissions = path.join(tempDir, "permissions");
  const popups = ["popups", "prints.private"].map((name) => `origin\tpopup\t1\thttp://${name}.${host}\n`);
  fs.writeFileSync(permissions, popups.join(""));
  const prefs = {
    "dom.allow_scripts_to_close_windows": true, // for the page that closes its own tab
    "dom.disable_open_during_load": true, // block popups like everyday Firefox; remote control turns this off
    "permissions.manager.defaultsUrl": pathToFileURL(permissions).href,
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
  bidi = (method, params) => new Promise((resolve, reject) => {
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
  const env = { FOX_BRIDGE_HOME: path.join(tempDir, "home"), FOX_BRIDGE_PORT: port, FOX_BRIDGE_UPLOADS: uploads };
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

async function refOf(query, tabId) {
  const found = await use("read", { mode: "find", query, tabId });
  const ref = found.match(/ref_\d+/)?.[0];
  assert.ok(ref, found);
  return ref;
}

const activeTab = async () => Number((await use("tabs", { action: "list" })).match(/^(\d+) \*/m)[1]);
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

test("shows the page of a PDF that the address asks for", { timeout: 20000 }, async () => {
  const show = (page) => open(`/pdf#page=${page}&zoom=page-fit`);
  // The picture of a page full of lines is much bigger than the picture of an empty one.
  const size = async () => (await callTool(chat, "screenshot")).content[0].data.length;
  await show(1);
  await sleep(1500); // the PDF viewer needs a moment to start
  const empty = await size();
  await show(2);
  while (await size() < empty * 2) await sleep(100);
  await show(1);
  while (await size() > empty * 1.5) await sleep(100);
  assert.match(await callText(chat, "read", { mode: "text" }), /does not allow extensions on this page/);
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

const LISTS = ["mouseenter", "mouseover", "pointerenter", "pointermove", "pointerdown", "mousedown", "click", "hover, then press", "press, then click",
  "focus after pointerdown", "focus after mousedown", "in a frame", "inside"];

test("opens lists that react to different events of the mouse", async () => {
  for (const name of LISTS) {
    await open("/lists");
    await use("act", { action: "click", ref: await refOf(name) });
    assert.equal(await title(), `Open: ${name}`);
  }
});

test("opens the same lists in a background tab", async () => {
  const tabId = Number.parseInt(await use("tabs", { action: "new", url: `http://${host}/lists` }));
  for (const name of LISTS) {
    await use("navigate", { tabId, url: `http://${host}/lists?${encodeURIComponent(name)}` });
    await use("act", { action: "click", tabId, ref: await refOf(name, tabId) });
    assert.match(await use("read", { mode: "text", tabId }), new RegExp(`^Page: Open: ${name}\n`));
  }
  assert.notEqual(await activeTab(), tabId);
  await use("tabs", { action: "close", tabId });
});

test("says when a click in a background tab has changed nothing", async () => {
  const tabId = Number.parseInt(await use("tabs", { action: "new", url: `http://${host}/unseen` }));
  const click = async (name) => use("act", { action: "click", tabId, ref: await refOf(name, tabId) });
  assert.match(await click("Coin"), /\nNothing changed on the page\. The tab is in the background/);
  assert.doesNotMatch(await click("Account"), /Nothing changed/);
  await use("navigate", { tabId, url: `http://${host}/changes` });
  assert.match(await click("Dead"), /\nNothing changed/);
  for (const name of ["Send", "City", "Agree", "Like"]) assert.doesNotMatch(await click(name), /Nothing changed/, name);
  await use("tabs", { action: "close", tabId });
  await open("/changes");
  assert.doesNotMatch(await use("act", { action: "click", ref: await refOf("Dead") }), /Nothing changed/); // Claude sees an open tab as it is
});

test("a click sends the same events as a real mouse", async () => {
  await open("/mouse");
  const { contexts } = await bidi("browsingContext.getTree", {});
  const { context } = contexts.find(({ url }) => url.endsWith("/mouse"));
  const events = async () => {
    const { result } = await bidi("script.evaluate", { expression: "events.join('\\n')", target: { context }, awaitPromise: false });
    return result.value.split("\n");
  };
  const press = [{ type: "pointerDown", button: 0 }, { type: "pointerUp", button: 0 }];
  const actions = [{ type: "pointerMove", x: 50, y: 25 }, ...press, { type: "pointerMove", x: 50, y: 75 }, ...press];
  await bidi("input.performActions", { context, actions: [{ type: "pointer", id: "mouse", parameters: { pointerType: "mouse" }, actions }] });
  const real = await events();
  assert.ok(real.length > 10, real.join("\n"));
  await open("/mouse?again");
  await use("act", { action: "click", ref: await refOf("One") });
  await use("act", { action: "click", ref: await refOf("Two") });
  assert.deepEqual(await events(), real);
});

test("a menu that opened under the mouse closes before a click on what it covers", async () => {
  await open("/hover-menu");
  await use("act", { action: "click", ref: await refOf("Products") });
  await use("act", { action: "click", ref: await refOf("Phones") });
  await use("act", { action: "click", ref: await refOf("Buy") });
  assert.equal(await title(), "bought");
});

test("a page can keep the focus, change the button or leave when the mouse goes down", async () => {
  await open("/pressed");
  await use("act", { action: "click", ref: await refOf("Letter") });
  await use("act", { action: "click", ref: await refOf("Bold") });
  assert.equal(await title(), "Focus: Letter");
  await use("act", { action: "click", ref: await refOf("Closed") });
  assert.equal(await title(), "Icon changed");
  assert.match(await use("act", { action: "click", ref: await refOf("Leave") }), /^Clicked .*\nThe tab is now at: Second/);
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

test("a key at an empty place of a form does not send the form", async () => {
  await open("/empty-place");
  assert.match(await callText(chat, "act", { action: "key", key: "Enter", x: 200, y: 250 }), /cannot take keys/);
  assert.equal(await title(), "Empty place");
});

test("shows the address of a frame, and the address works in its own tab", async () => {
  await open("/embedded");
  const list = await use("read", { mode: "elements" });
  const [, frame, address] = list.match(/(ref_\d+) iframe "Signup form" src=(http:\S+\/form)$/m);
  assert.match(list, /iframe "No address"/);
  assert.doesNotMatch(list, /counter/);

  const text = await use("read", { mode: "text" });
  assert.ok(text.includes(`${frame} "Signup form" ${address}\n`), text);
  const adRef = text.match(/\n(ref_\d+) "Ad" \S{80}\.\.\. \(cut, .*\)\n\nFill in the form\.$/)?.[1];
  assert.equal(await refOf("Ad"), adRef);
  const ad = await callText(chat, "act", { action: "click", ref: adRef });
  assert.ok(ad.endsWith("ad".repeat(300)), ad);
  assert.doesNotMatch(text, /counter|No address|Empty|Own text/);
  assert.match(list, /iframe "Empty"\n\S+ iframe "Own text"$/); // no wrong addresses
  assert.ok((await use("read", { mode: "find", query: "City" })).includes(address));
  assert.ok((await callText(chat, "act", { action: "click", ref: frame })).endsWith(`in a new tab instead: ${address}`));

  const tabId = Number.parseInt(await use("tabs", { action: "new", url: address }));
  assert.match(await use("read", { mode: "find", query: "City", tabId }), /ref_\d+ textbox/);
  await use("tabs", { action: "close", tabId });

  await open("/form");
  assert.doesNotMatch(await use("read", { mode: "text" }), /Frames/);
});

test("does not say that it clicked inside a frame", async () => {
  await open("/frame-links");
  assert.match(await callText(chat, "act", { action: "click", x: 40, y: 20 }), /^Error: .*frame/);
});

test("answers in time when the next page and a new tab hang", { timeout: 45000 }, async () => {
  await open("/");
  const tabId = Number.parseInt(await use("tabs", { action: "new", url: `http://${host}/slow-tabs` }));
  const refIn = async (query) => (await use("read", { mode: "find", query, tabId })).match(/ref_\d+/)[0];

  const started = Date.now();
  await use("act", { action: "click", ref: await refIn("Closes itself"), tabId });
  assert.ok(Date.now() - started < 10000, "still waits for a closed tab");

  const click = use("act", { action: "click", ref: await refIn("Both"), tabId });
  await sleep(1500);
  // The user stays on their tab, but may look at the new one while it loads.
  const list = await use("tabs", { action: "list" });
  assert.match(list, /\* \| Start/);
  const newTab = Math.max(...list.split("\n").map((line) => Number.parseInt(line)));
  await use("tabs", { action: "activate", tabId: newTab });
  await sleep(500);
  assert.match(await use("tabs", { action: "list" }), new RegExp(`^${newTab} \\*`, "m"));
  assert.match(await click, new RegExp(`now at: Hangs[^]*Opened a new tab: ${newTab} `));
  await use("tabs", { action: "close", tabId: newTab });
  await use("tabs", { action: "close", tabId });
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
  await open("/blog"); // a long post and short links to others
  assert.doesNotMatch(await use("read", { mode: "text" }), /Menu|Related/);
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

test("opens links to a new tab although Firefox blocks popups", async () => {
  const click = async (name) => use("act", { action: "click", ref: await refOf(name) });
  await open("/new-tabs");
  const long = await click("Long address");
  assert.match(long, /Opened a new tab: \d+ \| Second \| http:/);
  assert.ok(long.split("\n").at(-1).length < 150, long);
  const stopped = await click("Stopped");
  assert.match(stopped, /Opened a new tab: \d+ \| Second/);
  assert.doesNotMatch(await click("Handled"), /new tab/);
  assert.equal(await title(), "Own way");
  await use("act", { action: "key", key: "Enter", ref: await refOf("Stopped") });
  const list = await use("tabs", { action: "list" });
  const tabs = list.split("\n").filter((line) => line.includes("| Second |"));
  assert.equal(tabs.length, 3, list);
  for (const line of tabs) await use("tabs", { action: "close", tabId: Number.parseInt(line) });
});

test("a link to a new tab stays in the container of its page", async () => {
  const { userContext } = await bidi("browser.createUserContext", {});
  const { context } = await bidi("browsingContext.create", { type: "tab", userContext, background: true });
  await bidi("browsingContext.navigate", { context, url: `http://${host}/links?container`, wait: "complete" });
  const tabId = Number.parseInt(await use("tabs", { action: "list", query: "?container" }));
  const found = await use("read", { mode: "find", query: "Other tab", tabId });
  const answer = await use("act", { action: "click", ref: found.match(/ref_\d+/)[0], tabId });
  const opened = [...answer.matchAll(/Opened a new tab: (\d+)/g)].map((match) => Number(match[1]));
  assert.equal(opened.length, 1, answer);
  const { contexts } = await bidi("browsingContext.getTree", {});
  assert.equal(contexts.find((c) => c.url.endsWith("/second"))?.userContext, userContext);
  for (const id of [...opened, tabId]) await use("tabs", { action: "close", tabId: id });
});

test("the user stays on their tab when a page may open popups", async () => {
  await open("/");
  const url = `http://${host.replace("localhost", "popups.localhost")}/new-tabs`;
  const tabId = Number.parseInt(await use("tabs", { action: "new", url }));
  const found = await use("read", { mode: "find", query: "Two tabs", tabId });
  const answer = await use("act", { action: "click", ref: found.match(/ref_\d+/)[0], tabId });
  const opened = [...answer.matchAll(/Opened a new tab: (\d+)/g)].map((match) => Number(match[1]));
  assert.equal(opened.length, 2, answer);
  assert.match(await use("tabs", { action: "list", query: "Start" }), /\*/);
  for (const id of [...opened, tabId]) await use("tabs", { action: "close", tabId: id });
});

test("find answers in time on a page that never finishes loading", async () => {
  const tabId = Number.parseInt(await use("tabs", { action: "new", url: `http://${host}/hangs-later` }));
  await sleep(1000);
  const started = Date.now();
  assert.match(await callText(chat, "read", { mode: "find", query: "Never", wait: 2, tabId }), /still loading/);
  assert.ok(Date.now() - started < 5000);
  await use("tabs", { action: "close", tabId });
});

test("clicks elements under a layer that belongs to them", async () => {
  await open("/widgets");
  await use("act", { action: "click", ref: await refOf("I agree") });
  assert.equal(await title(), "agreed");
  assert.match(await use("act", { action: "click", ref: await refOf("Video") }), /now at: .*#video/);
  // A card made of layers: another link lies over all of the title.
  assert.match(await use("act", { action: "click", ref: await refOf("Card title") }), /now at: .*#title/);
});

test("does not click what a user cannot reach", async () => {
  await open("/unreachable");
  const click = async (ref) => callText(chat, "act", { action: "click", ref });
  const [gone, menu, tiny, card] = [await refOf("Goes away"), await refOf("In closed menu"), await refOf("Tiny"), await refOf("Pay by card")];
  await click(await refOf("Hide it"));
  assert.match(await click(gone), /^Error: Not clicked: .* hidden/);
  assert.match(await click(menu), /^Error: Not clicked: .* outside/);
  assert.equal(await title(), "Unreachable");
  // Tiny elements are for screen readers or stand behind a label. They work until something covers the place.
  await click(tiny);
  assert.equal(await title(), "tiny clicked");
  await click(card);
  assert.equal(await title(), "card");
  await click(await refOf("Show banner"));
  assert.match(await click(tiny), /^Error: Not clicked: .* covered/);
  assert.match(await click(card), /^Error: Not clicked: .* covered/);
});

test("does not click behind a dialog, in a closed menu or under a banner", async () => {
  const click = async (ref) => callText(chat, "act", { action: "click", ref });
  await open("/layers");
  const [buy, signOut, deleteAll] = [await refOf("Buy now"), await refOf("Sign out"), await refOf("Delete all")];
  assert.match(await click(signOut), /^Error: Not clicked: .* hidden/);
  assert.match(await click(deleteAll), /^Error: Not clicked: .* hidden/);
  await click(await refOf("Show dialog"));
  assert.match(await click(buy), /^Error: Not clicked: .* covered/);
  assert.equal(await title(), "Layers");

  await open("/tiny");
  const skip = await refOf("Skip");
  await click(await refOf("Show banner"));
  assert.match(await click(skip), /^Error: Not clicked: .* covered/);
  assert.equal(await title(), "Tiny page");
  await open("/tiny");
  await click(await refOf("Skip"));
  assert.equal(await title(), "skipped");
});

test("types only into inputs that are fields", async () => {
  await open("/inputs");
  const typeInto = async (name, text) => callText(chat, "act", { action: "type", ref: await refOf(name), text, clear: true });
  for (const name of ["Pay", "Agree", "Upload"]) assert.match(await typeInto(name, "x"), /^Error: .* not a text field/);
  assert.match(await typeInto("Volume", "7"), /value="7"/);
  assert.match(await typeInto("Day", "2027-01-20"), /value="2027-01-20"/);
});

test("puts a file into a hidden file field, and the site gets the same bytes", async () => {
  fs.mkdirSync(uploads, { recursive: true });
  const resume = crypto.randomBytes(3_000_000);
  fs.writeFileSync(path.join(uploads, "Моё resume.pdf"), resume);
  fs.writeFileSync(path.join(uploads, "photo.png"), Buffer.from([1, 2, 255]));
  await open("/");
  const id = Number((await use("tabs", { action: "new", url: `http://${host}/files` })).match(/^\d+/)[0]);
  const upload = (file, ref) => use("upload", { file, site: host, ref, tabId: id });
  const list = await use("read", { mode: "elements", tabId: id });
  assert.match(list, /ref_\d+ file "Attach" name="resume" id="resume" accept=".pdf,.txt"/);
  assert.match(list, /ref_\d+ file "" \(no label\) near="Drop your photo here" id="photo"/);

  assert.match(await use("read", { mode: "find", query: "resume", tabId: id }), /file "Attach"/);
  const answer = await upload("Моё resume.pdf", list.match(/(ref_\d+) file "Attach"/)[1]);
  assert.match(answer, /^Put "Моё resume.pdf" \(2930 KB\) into ref_\d+ file "Attach" .*chosen=\["Моё resume.pdf"\] on the page "Files"\. Check/);
  // This page takes the file at once.
  await upload("photo.png", list.match(/(ref_\d+) file "" \(no label\) near="Drop/)[1]);
  assert.match(await use("read", { mode: "text", tabId: id }), /^Page: Page got photo.png image\/png 1,2,255\n/);

  await use("act", { action: "click", ref: list.match(/(ref_\d+) button "Send application"/)[1], tabId: id });
  const hash = crypto.createHash("sha256").update(resume).digest("hex");
  assert.match(await use("read", { mode: "text", tabId: id }), new RegExp(`^Page: Got ${hash}\n`));
  await use("tabs", { action: "close", tabId: id });
});

test("uploads only to the named site and into a file field", async () => {
  fs.mkdirSync(uploads, { recursive: true });
  fs.writeFileSync(path.join(uploads, "note.txt"), "x");
  await open("/files");
  const tabId = await activeTab();
  const upload = (ref, site = host) => callText(chat, "upload", { file: "note.txt", site, ref, tabId });
  const list = await use("read", { mode: "elements" });
  const [resume, button, closed] = ['file "Attach"', 'button "Attach"', 'file "Closed"'].map((name) => list.match(`(ref_\\d+) ${name}`)[1]);
  for (const site of ["jobs.example.com", `evil-${host}`, `www.${host}`, host.slice(1), host.slice(0, -1), ""]) {
    assert.equal(await upload(resume, site), `Error: Not uploaded: the tab is at ${host}, not at ${site}.`);
  }
  assert.match(await upload(button), /^Error: Not uploaded: .* is not a file field. File fields of this page:\nPage: Files\nURL: .*\nref_\d+ file "Attach"/);
  assert.match(await upload(closed), /^Error: Not uploaded: .* is disabled/);
  assert.match(await callText(chat, "act", { action: "click", ref: resume }), /^Error: Not clicked: .* is a file field. Use upload/);
  assert.doesNotMatch(await use("read", { mode: "elements" }), /chosen=/);

  await open("/no-files");
  assert.match(await upload(await refOf("Drop files")), /^Error: Not uploaded: .*no file field on this page. Ask the user/);

  // The tab moves to another person after Claude has read it.
  await open("/chat");
  const photo = await refOf("Photo"), boris = await refOf("Boris");
  await use("act", { action: "click", ref: boris });
  const changed = /^Error: Not uploaded: the page may have changed since you read it. Now it is "Boris"/;
  assert.match(await upload(photo), changed);
  // Answers and errors of act name the field too, but Claude still does not know about the change.
  for (const args of [{ action: "click" }, { action: "type", text: "x" }, { action: "key", key: "Enter" }, { action: "scroll" }]) {
    assert.match(await callText(chat, "act", { ...args, ref: photo }), /file|Scrolled/);
    assert.match(await upload(photo), changed, args.action);
  }
  // An old ref of another element does not give a new list of fields either.
  assert.match(await upload(boris), changed);
  assert.match(await upload(photo), changed);

  // A list counts: from upload itself, from find and from elements.
  const fields = await upload(await refOf("Boris"));
  assert.match(fields, /is not a file field\. File fields of this page:\nPage: Boris\nURL: .*\nref_\d+ file "Photo"/);
  assert.match(await upload(fields.match(/(ref_\d+) file "Photo"/)[1]), /^Put "note.txt" .* on the page "Boris"/);
  await open("/chat");
  assert.match(await upload(await refOf("Photo")), /^Put "note.txt" .* on the page "Anna"/);
  await open("/chat");
  assert.match(await upload((await use("read", { mode: "elements" })).match(/(ref_\d+) file/)[1]), /^Put "note.txt"/);
});

test("a chat does not upload to a page that only another chat has read", async () => {
  fs.mkdirSync(uploads, { recursive: true });
  fs.writeFileSync(path.join(uploads, "note.txt"), "x");
  const other = await startChat({ FOX_BRIDGE_HOME: path.join(tempDir, "home"), FOX_BRIDGE_PORT: port, FOX_BRIDGE_UPLOADS: uploads });
  await waitForStatus(other, /^Connected/);
  await open("/chat");
  const tabId = await activeTab();
  const upload = (who, ref) => callText(who, "upload", { file: "note.txt", site: host, ref, tabId });
  const photo = await refOf("Photo"), boris = await refOf("Boris");

  // The other chat goes to another person in the same tab and reads the page.
  await callText(other, "act", { action: "click", ref: boris, tabId });
  const list = await callText(other, "read", { mode: "elements", tabId });
  const changed = /^Error: Not uploaded: the page may have changed since you read it. Now it is "Boris"/;
  assert.match(await upload(chat, photo), changed);
  // Answers of act must not give away the new ref.
  for (const args of [{ action: "click" }, { action: "type", text: "x" }, { action: "key", key: "Enter" }]) {
    const answer = await callText(chat, "act", { ...args, ref: photo });
    assert.match(answer, /file "Photo"/);
    assert.doesNotMatch(answer, /ref_/);
  }
  assert.match(await callText(chat, "act", { action: "key", key: "Tab", ref: boris }), /focus moved to/);
  assert.match(await upload(chat, photo), changed);
  // Reading something else on the new page does not make the old ref work.
  await use("read", { mode: "find", query: "Boris" });
  assert.match(await upload(chat, photo), changed);

  assert.match(await upload(other, list.match(/(ref_\d+) file "Photo"/)[1]), /^Put "note.txt" .* on the page "Boris"/);
  await other.close(); // else it would take over the port when the last test stops the server
});

test("a ref of a file field does not work on another page", async () => {
  fs.mkdirSync(uploads, { recursive: true });
  fs.writeFileSync(path.join(uploads, "note.txt"), "x");
  const tabId = Number.parseInt(await use("tabs", { action: "new", url: `http://${host}/person?Anna` }));
  const fieldOf = async (name, tab = tabId) => (await use("read", { mode: "elements", tabId: tab })).match(new RegExp(`(ref_\\d+) file "${name}"`))[1];
  const upload = (ref, tab = tabId) => callText(chat, "upload", { file: "note.txt", site: host, ref, tabId: tab });
  const go = (page) => use("navigate", { url: `http://${host}${page}`, tabId });
  const gone = /^Error: Element ref_\d+ is gone/;

  // Another tab of the same site, and another page in the same tab. Both have been read, maybe by another chat.
  const anna = await fieldOf("Photo");
  const other = Number.parseInt(await use("tabs", { action: "new", url: `http://${host}/person?Boris` }));
  const boris = await fieldOf("Photo", other);
  assert.match(await upload(anna, other), gone);
  assert.match(await upload(boris, other), /^Put .* on the page "Boris"/);
  await use("tabs", { action: "close", tabId: other });
  await go("/person?Boris");
  await fieldOf("Photo");
  assert.match(await upload(anna), gone);

  // The same address after a reload.
  await go("/grows");
  const resume = await fieldOf("Resume");
  await go("/grows");
  await fieldOf("Public photo");
  assert.match(await upload(resume), gone);

  // Without a new page: only the part after #, another purpose of the field, and a removed field.
  const changed = /^Error: Not uploaded: the page may have changed/;
  await go("/hash");
  const photo = await fieldOf("Photo");
  await use("act", { action: "click", ref: await refOf("Boris", tabId), tabId });
  assert.match(await upload(photo), changed);
  await go("/steps");
  const first = await fieldOf("");
  await use("act", { action: "click", ref: await refOf("Next", tabId), tabId });
  assert.match(await upload(first), changed);
  const second = await fieldOf("");
  assert.match(await upload(first), changed);
  await use("act", { action: "click", ref: await refOf("Finish", tabId), tabId });
  assert.match(await upload(second), gone);
  await use("tabs", { action: "close", tabId });
});

test("a heading tells file fields apart, and a random id does not", async () => {
  fs.mkdirSync(uploads, { recursive: true });
  fs.writeFileSync(path.join(uploads, "note.txt"), "x");
  await open("/headings");
  const tabId = await activeTab();
  const upload = (ref) => callText(chat, "upload", { file: "note.txt", site: host, ref, tabId });
  const list = await use("read", { mode: "elements" });
  for (const name of ["Resume", "Letter", "Diploma", "Passport", "Photo", "Contract"]) {
    const ref = list.match(new RegExp(`(ref_\\d+) file .*near="${name} `))?.[1];
    assert.ok(ref, list);
    assert.match(await upload(ref), new RegExp(`^Put "note.txt" .* near="${name} `));
  }
  await open("/random-ids");
  for (const [ref] of (await use("read", { mode: "elements" })).matchAll(/ref_\d+(?= file)/g)) {
    assert.match(await upload(ref), /nothing tells which one this is/);
  }
});

test("does not choose between file fields that look the same", async () => {
  fs.mkdirSync(uploads, { recursive: true });
  fs.writeFileSync(path.join(uploads, "note.txt"), "x");
  await open("/twins");
  const list = await use("read", { mode: "elements" });
  const upload = async (ref) => callText(chat, "upload", { file: "note.txt", site: host, ref, tabId: await activeTab() });
  const [passport, diploma, contract, copy, photo, unknown] = list.match(/ref_\d+(?= file )/g);
  assert.match(list, /file "Attach" near="Passport Attach" name="doc"\n.* file "Attach" near="Diploma Attach" name="doc"/);
  for (const ref of [contract, copy, unknown]) assert.match(await upload(ref), /^Error: Not uploaded: .*nothing tells which one this is/);
  assert.doesNotMatch(await use("read", { mode: "elements" }), /chosen=/);
  for (const ref of [passport, diploma, photo]) assert.match(await upload(ref), new RegExp(`^Put "note.txt" .* into ${ref} file`));
});

test("tells similar file fields apart, or does not guess", async () => {
  fs.mkdirSync(uploads, { recursive: true });
  fs.writeFileSync(path.join(uploads, "note.txt"), "x");
  const tabId = Number.parseInt(await use("tabs", { action: "new", url: `http://${host}/same-files` }));
  const upload = (ref) => callText(chat, "upload", { file: "note.txt", site: host, ref, tabId });
  const list = await use("read", { mode: "elements", tabId });
  const [first, second, cv, letter] = list.match(/ref_\d+(?= file "" \(no label\))/g);
  assert.match(list, /name="files\[\]" id="cv"\n.* name="files\[\]" id="letter"/);
  for (const ref of [first, second]) assert.match(await upload(ref), /^Error: Not uploaded: .*nothing tells which one this is/);
  assert.match(await upload(letter), /^Put .* id="letter" chosen=\["note.txt"\]/);
  // Words that Fox Bridge adds itself are not a part of the page.
  assert.match(await use("read", { mode: "find", query: "near", tabId }), /Nothing matches/);
  // Enter in a file field does not send the form.
  assert.match(await use("act", { action: "key", key: "Enter", ref: cv, tabId }), /does nothing in a file field/);
  assert.match(await use("read", { mode: "text", tabId }), /^Page: Same files/);

  await use("navigate", { url: `http://${host}/one-file`, tabId });
  const only = (await use("read", { mode: "find", query: "file", tabId })).match(/(ref_\d+) file "" \(no label\)$/m)[1];
  assert.match(await upload(only), /^Put "note.txt"/);
  await use("tabs", { action: "close", tabId });
});

test("does not change locked fields or act on a frame by its ref", async () => {
  await open("/locked");
  for (const name of ["Amount", "Contract"]) {
    assert.match(await callText(chat, "act", { action: "type", ref: await refOf(name), text: "9" }), /^Error: Not typed/);
  }
  const frame = await refOf("Payment");
  for (const args of [{ action: "click" }, { action: "key", key: "Enter" }]) {
    assert.match(await callText(chat, "act", { ...args, ref: frame }), /^Error: .*frame/);
  }
});

test("finds the field that takes keys and text", async () => {
  await open("/widgets");
  const wrapper = (await use("read", { mode: "elements" })).match(/(ref_\d+) combobox/)[1];
  await use("act", { action: "click", ref: wrapper });
  await use("act", { action: "key", key: "ArrowDown", ref: wrapper });
  assert.equal(await title(), "fruit ArrowDown");

  // The focused editor is inside something else that can be clicked.
  await use("act", { action: "click", ref: (await use("read", { mode: "elements" })).match(/(ref_\d+) \S+ ""\n?$/)?.[1] ?? await refOf("Note") });
  assert.match(await use("act", { action: "type", text: "hello" }), /hello/);

  await open("/editor");
  await use("act", { action: "type", text: "new text", clear: true, x: 20, y: 20 });
  assert.match(await use("read", { mode: "text" }), /\n\nnew text$/);
});

test("says when Enter did not send the form", async () => {
  await open("/not-sent");
  for (const name of ["Street", "Phone"]) {
    const answer = await use("act", { action: "key", key: "Enter", ref: await refOf(name) });
    assert.match(answer, /form was not sent/);
  }
  assert.equal(await title(), "Not sent");
});

test("does not say that a key went into a frame", async () => {
  await open("/in-frame");
  await sleep(300);
  assert.match(await callText(chat, "act", { action: "key", key: "Enter" }), /^Error: .*frame/);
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

async function waitForTab(pattern) {
  let list;
  for (let i = 0; i < 50; i++) {
    list = await use("tabs", { action: "list" });
    if (pattern.test(list)) return;
    await sleep(100);
  }
  assert.match(list, pattern);
}

test("blocks the sites from the popup, with their subdomains", async () => {
  const sitePort = host.split(":")[1];
  const secret = (name) => `http://${name}:${sitePort}/second`;
  // The user already has a private page open.
  const privateTab = Number.parseInt(await use("tabs", { action: "new", url: secret("my.private.localhost") }));
  const fileField = await use("tabs", { action: "new", url: secret("private.localhost").replace("/second", "/files") });
  const field = (await use("read", { mode: "elements", tabId: Number.parseInt(fileField) })).match(/(ref_\d+) file/)[1];
  // Other addresses of the same site: a file that it made, and a page in reader mode.
  const madeFile = Number.parseInt(await use("tabs", { action: "new", url: secret("private.localhost").replace("/second", "/makes-file") }));
  await waitForTab(/Statement \| blob:/);
  const reader = Number.parseInt(await use("tabs", { action: "new", url: secret("private.localhost").replace("/second", "/blog?reader") }));
  const source = Number.parseInt(await use("tabs", { action: "new", url: `view-source:${secret("private.localhost")}` }));
  const readerSource = `view-source:about:reader?url=${encodeURIComponent(secret("private.localhost"))}`;
  // An empty window that the site filled, and a tab that still waits for the site.
  const active = await activeTab();
  await use("tabs", { action: "new", url: secret("prints.private.localhost").replace("/second", "/prints") });
  await waitForTab(/Printout \| about:blank/);
  const printout = Number((await use("tabs", { action: "list" })).match(/^(\d+).* \| Printout/m)[1]);
  const waits = callText(chat, "tabs", { action: "new", url: secret("private.localhost").replace("/second", "/silent?token=1") });
  await waitForTab(/token=1 \| about:blank/);
  await use("tabs", { action: "activate", tabId: reader }); // Firefox looks for an article only in the active tab
  await waitForTab(/ \| about:reader/);
  await use("tabs", { action: "activate", tabId: active });
  await open("/");
  assert.match(await saveBlockedSites("https://www.Private.localhost/login\n\n"), / \/ private\.localhost \|/);

  // The list of tabs shows that the tab exists, but not what is in it.
  const list = await use("tabs", { action: "list" });
  assert.match(list, new RegExp(`^${privateTab} \\| \\(blocked site\\) \\| $`, "m"));
  for (const query of ["Second", "Statement", "Blog", "private", "Printout", "token"]) {
    assert.equal(await use("tabs", { action: "list", query }), "No tabs match.");
  }
  fs.mkdirSync(uploads, { recursive: true });
  fs.writeFileSync(path.join(uploads, "note.txt"), "x");

  const attempts = [
    ["read", { mode: "text", tabId: privateTab }],
    ["read", { mode: "elements", tabId: privateTab }],
    ["act", { action: "click", x: 5, y: 5, tabId: privateTab }],
    ["screenshot", { tabId: privateTab }],
    ["screenshot", { tabId: madeFile }],
    ["screenshot", { tabId: reader }],
    ["screenshot", { tabId: source }],
    ["screenshot", { tabId: printout }],
    ["navigate", { url: readerSource }],
    ["navigate", { url: `view-source:blob:${secret("private.localhost")}` }],
    ["navigate", { url: `view-source:${secret("private.localhost")}` }],
    ["upload", { file: "note.txt", site: `private.localhost:${sitePort}`, ref: field, tabId: Number.parseInt(fileField) }],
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

  for (const res of silent) res.end();
  await waits;

  // A page on another site that leads to the blocked site.
  await open(`/redirect?${encodeURIComponent(secret("private.localhost"))}`);
  assert.match(await callText(chat, "read", { mode: "text" }), /user blocked this site/);

  // A click may lead there too. The answer must not show the title or the address.
  const leads = `http://${host}/leads-to?${encodeURIComponent(secret("private.localhost"))}`;
  const tabId = Number.parseInt(await use("tabs", { action: "new", url: leads }));
  const link = (await use("read", { mode: "find", query: "Tab", tabId })).match(/ref_\d+/)[0];
  assert.match(await use("act", { action: "click", ref: link, tabId }), /not opened: the user blocked this site/);
  const answer = await use("act", { action: "click", x: 20, y: 20, tabId });
  assert.match(answer, /The tab is now at: \(blocked site\) \| $/);

  // A page on another site that shows the blocked site in a frame or links to it.
  const shows = `http://${host}/shows?${encodeURIComponent(secret("private.localhost") + "?token=1")}`;
  const showsTab = Number.parseInt(await use("tabs", { action: "new", url: shows }));
  const seen = await use("read", { mode: "elements", tabId: showsTab });
  assert.match(seen, /iframe "Mail" src=\(blocked site\)\n\S+ link "Open mail" href=\(blocked site\)$/);
  assert.match(await use("read", { mode: "text", tabId: showsTab }), /"Mail" \(blocked site\)\n/);
  const frame = await callText(chat, "act", { action: "click", ref: seen.match(/(ref_\d+) iframe/)[1], tabId: showsTab });
  assert.match(frame, /blocked its site/);
  assert.doesNotMatch(frame, /token|new tab/);

  // Where popups are allowed, Firefox opens the link itself. Then the answer must not say that it did not.
  const popupsTab = Number.parseInt(await use("tabs", { action: "new", url: leads.replace("localhost", "popups.localhost") }));
  const popup = await use("read", { mode: "find", query: "Tab", tabId: popupsTab });
  const popupAnswer = await use("act", { action: "click", ref: popup.match(/ref_\d+/)[0], tabId: popupsTab });
  assert.match(popupAnswer, /\nOpened a new tab: \d+ \| \(blocked site\) \| $/);
  assert.doesNotMatch(popupAnswer, /not opened/);

  // Other sites still work, also if the name only looks similar.
  await use("tabs", { action: "new", url: secret("notprivate.localhost") });
  assert.match(await use("tabs", { action: "list", query: "notprivate" }), /Second/);
});

test("the popup explains a wrong line and does not save it", async () => {
  assert.match(await saveBlockedSites("not a site"), /Popup: Not saved\. This is not a site: not a site/);
});

test("deletes the chats of the old side panel and keeps the settings", async () => {
  assert.match(await saveBlockedSites(""), /\(saved: blockedSites,enabled,port,token\)/);
});

test("Claude cannot change the settings through the popup page", async () => {
  const tabId = Number.parseInt(await use("tabs", { action: "new", url: `moz-extension://${TEST_UUID}/popup.html` }));
  for (const [name, args] of [["read", { mode: "elements" }], ["act", { action: "click", x: 5, y: 5 }]]) {
    assert.match(await callText(chat, name, { ...args, tabId }), /does not allow extensions on this page/);
  }
  await use("tabs", { action: "close", tabId });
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
