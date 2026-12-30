// Fox Bridge page script.
// Injected into a tab on demand. Finds elements, clicks, types and scrolls.
// It can be injected many times; the guard below keeps only one copy.

if (!window.__foxBridge) {
  window.__foxBridge = true;

  // Stable refs: the same element keeps the same "ref_N" while the page lives.
  const refToEl = new Map();
  const elToRef = new WeakMap();
  let nextRef = 1;

  // Every page starts to count from 1, so ref_3 exists on many pages. A file field gets a random number.
  // Otherwise an old ref could put a file into a field of another page.
  function refFor(el) {
    let ref = elToRef.get(el);
    if (!ref) {
      ref = "ref_" + (isFileField(el) ? crypto.getRandomValues(new Uint32Array(1))[0] : nextRef++);
      elToRef.set(el, ref);
      refToEl.set(ref, el);
    }
    return ref;
  }

  function byRef(ref) {
    const el = refToEl.get(ref);
    if (!el || !el.isConnected) {
      throw new Error(`Element ${ref} is gone. Call read_page or find again.`);
    }
    return el;
  }

  const INTERACTIVE = [
    "a[href]", "button", "input:not([type=hidden])", "select", "textarea", "summary",
    "[role=button]", "[role=link]", "[role=checkbox]", "[role=radio]", "[role=tab]",
    "[role=menuitem]", "[role=option]", "[role=switch]", "[role=textbox]", "[role=combobox]",
    "[contenteditable=''], [contenteditable=true], [contenteditable=plaintext-only]", "[onclick]", "[tabindex]:not([tabindex='-1'])",
  ].join(",");

  function isVisible(el) {
    const rect = el.getBoundingClientRect();
    if (rect.width === 0 && rect.height === 0) return false;
    const style = getComputedStyle(el);
    return style.visibility !== "hidden" && style.display !== "none" && style.opacity !== "0";
  }

  // Pages usually hide the real file field and show their own button, so look for hidden ones too.
  const isFileField = (el) => el.tagName === "INPUT" && el.type === "file";

  function roleOf(el) {
    if (isFileField(el)) return "file";
    const explicit = el.getAttribute("role");
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    if (tag === "a") return "link";
    if (tag === "button" || tag === "summary") return "button";
    if (tag === "select") return "combobox";
    if (tag === "textarea") return "textbox";
    if (tag === "input") {
      const type = (el.type || "text").toLowerCase();
      if (["button", "submit", "reset", "image"].includes(type)) return "button";
      if (type === "checkbox" || type === "radio") return type;
      return "textbox";
    }
    if (el.isContentEditable) return "textbox";
    if (/^h[1-6]$/.test(tag)) return "heading";
    return tag;
  }

  // Addresses can be private, so hide them for blocked sites, like in the list of tabs.
  let blockedSites = []; // comes with every command
  const BLOCKED = "(blocked site)";
  const addressOf = (url) => (isBlocked(url, blockedSites) ? BLOCKED : url);

  const clean = (s, max = 80) => (s || "").replace(/\s+/g, " ").trim().slice(0, max);

  function nameOf(el) {
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const t = labelledBy.split(/\s+/).map((id) => document.getElementById(id)?.innerText || "").join(" ");
      if (clean(t)) return clean(t);
    }
    const direct = el.getAttribute("aria-label") || el.getAttribute("alt") || el.getAttribute("title");
    if (clean(direct)) return clean(direct);
    if (clean(el.labels?.[0]?.innerText)) return clean(el.labels[0].innerText);
    if (el.tagName === "INPUT" && ["button", "submit", "reset"].includes(el.type)) return clean(el.value);
    if (clean(el.innerText)) return clean(el.innerText);
    return clean(el.getAttribute("placeholder") || (isFileField(el) ? "" : el.getAttribute("name")));
  }

  const allFileFields = () => [...document.querySelectorAll("input[type=file]")];

  // The text around a file field, like "Resume. Drop your file here", except its own label. Takes the biggest
  // block, because the heading is often far from the field. But a long text, or one around several file fields,
  // does not tell what this field is for.
  function textAround(field) {
    let best = "";
    for (let part = field.parentElement; part && part !== document.body; part = part.parentElement) {
      if (part.querySelectorAll("input[type=file]").length > 1) break;
      const around = clean(part.innerText, 300);
      if (around.length >= 300) break;
      if (around && clean(around) !== nameOf(field)) best = clean(around);
    }
    return best;
  }

  // Two fields can both be called "Attach". Then the text around, the name and the id, like "cover_letter", tell more.
  function fileClues(el) {
    const label = nameOf(el);
    const needsMore = !label || allFileFields().some((other) => other !== el && nameOf(other) === label);
    return Object.entries({ near: needsMore ? textAround(el) : "", name: clean(el.name, 60), id: clean(el.id, 60) }).filter(([, value]) => value);
  }

  // Is there another file field that Claude cannot tell from this one? Then it must not guess.
  // Libraries make ids like ":r1:" or "html5_1kb1og". So words with digits in a name or an id do not count.
  const meaning = (id) => id.split(/[^\p{L}\d]+/u).filter((word) => word && !/\d/.test(word)).join(" ");
  function isUnclear(field) {
    const others = allFileFields().filter((other) => other !== field);
    const words = (el) => {
      const { near = "", name = "", id = "" } = Object.fromEntries(fileClues(el));
      return [nameOf(el), near, meaning(name), meaning(id)].join("\n").trim();
    };
    return others.some((other) => words(other) === words(field)) || (others.length > 0 && !words(field));
  }

  function fileDetails(el) {
    const details = fileClues(el).map(([clue, value]) => `${clue}=${JSON.stringify(value)}`);
    if (!nameOf(el)) details.unshift("(no label)");
    if (el.accept) details.push(`accept=${JSON.stringify(clean(el.accept))}`);
    if (el.files.length) details.push(`chosen=${JSON.stringify([...el.files].map((f) => clean(f.name)))}`);
    return details;
  }

  // Only a list gives the ref of a file field (see listItem), so without a list there is none here.
  function describe(el, ref = isFileField(el) ? null : refFor(el)) {
    const parts = [roleOf(el), JSON.stringify(nameOf(el))];
    if (ref) parts.unshift(ref);
    if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
      const toggle = el.type === "checkbox" || el.type === "radio";
      if (el.type === "password") parts.push("[password]");
      else if (isFileField(el)) parts.push(...fileDetails(el));
      else if (el.value && !toggle) parts.push(`value=${JSON.stringify(clean(el.value, 60))}`);
      if (el.placeholder) parts.push(`placeholder=${JSON.stringify(clean(el.placeholder, 40))}`);
      if (toggle) parts.push(el.checked ? "checked" : "unchecked");
    }
    if (el.tagName === "SELECT") {
      parts.push(`value=${JSON.stringify(clean(el.selectedOptions[0]?.text, 40))}`);
      parts.push(`options=${JSON.stringify([...el.options].slice(0, 15).map((o) => clean(o.text, 30)))}`);
    }
    if (el.isContentEditable && clean(el.innerText)) parts.push(`text=${JSON.stringify(clean(el.innerText, 60))}`);
    if (el.tagName === "A") parts.push(`href=${clean(addressOf(el.href), 100)}`);
    if (el.tagName === "IFRAME" && frameAddress(el)) parts.push(`src=${shortAddress(el)}`);
    if (el.disabled) parts.push("disabled");
    const r = el.getBoundingClientRect();
    if (r.bottom < 0 || r.top > innerHeight) parts.push("(offscreen)");
    return parts.join(" ");
  }

  // Claude may upload only with a ref from a list that it got at the present address of the page,
  // and only while the field looks the same as in that list. Otherwise the file field gets a new ref
  // in the next list. So the old one does not work, even if another Claude chat has read the page again.
  const listed = new Map(); // ref -> address of the page and what was in the list
  const lookOf = (el) => JSON.stringify([location.href, isFileField(el) && [nameOf(el), fileClues(el)]]);
  function listItem(el) {
    if (isFileField(el) && listed.get(elToRef.get(el)) !== lookOf(el)) elToRef.delete(el);
    const ref = refFor(el);
    listed.set(ref, lookOf(el));
    return describe(el, ref);
  }

  // ---------- Frames ----------
  // A frame shows another page, and this script does not see inside it.
  // But Claude can open the address of the frame in a tab of its own.

  // With an empty src, frame.src is the address of this page. With srcdoc, Firefox ignores src.
  function frameAddress(frame) {
    if (frame.hasAttribute("srcdoc") || !frame.getAttribute("src")?.trim()) return "";
    return /^https?:/.test(frame.src) ? addressOf(frame.src) : "";
  }

  // Addresses of ads can have thousands of characters. A cut one does not work, so say how to get it.
  function shortAddress(frame) {
    const address = frameAddress(frame);
    return address.length > 300 ? `${address.slice(0, 80)}... (cut, click the frame by its ref to get all of it)` : address;
  }

  // Without tiny ones, which pages use to count visitors.
  function isBigFrame(frame) {
    const r = frame.getBoundingClientRect();
    return r.width >= 100 && r.height >= 50 && isVisible(frame);
  }

  const isListed = (el) => (el.tagName === "IFRAME" ? isBigFrame(el) : isFileField(el) || isVisible(el));

  function framesNote() {
    const frames = [...document.querySelectorAll("iframe")].filter((el) => isBigFrame(el) && frameAddress(el)).slice(0, 5);
    if (!frames.length) return "";
    const lines = frames.map((frame) => `${refFor(frame)} ${JSON.stringify(nameOf(frame))} ${shortAddress(frame)}`);
    return ["Frames, not included here. To use one, open its address in a new tab:", ...lines].join("\n") + "\n";
  }

  // The element that Claude means: by ref, by coordinates, or the focused one.
  function targetOf({ ref, x, y }) {
    const byPoint = x !== undefined && y !== undefined;
    const el = ref ? byRef(ref) : byPoint ? document.elementFromPoint(x, y) : document.activeElement || document.body;
    if (!el) throw new Error(`Nothing at (${x}, ${y})`);
    if (el.tagName === "IFRAME") {
      const address = frameAddress(el);
      const hint = address === BLOCKED ? " The user blocked its site in Fox Bridge."
        : address && ` Open its address in a new tab instead: ${address}`;
      throw new Error("This part is a separate page in a frame. Fox Bridge cannot act inside it." + hint);
    }
    return el;
  }

  // An icon inside a button counts as the button.
  const controlOf = (el) => el.closest(INTERACTIVE) || el;

  // The text field at this element, or null. A link inside an editor belongs to the editor.
  function fieldOf(el) {
    if (!el.isContentEditable) return el.closest("input, textarea, select");
    while (el.parentElement?.isContentEditable) el = el.parentElement;
    return el;
  }

  function header() {
    return `Page: ${document.title}\nURL: ${location.href}\n`;
  }

  function readPage({ max_items = 300, offset = 0 }) {
    const els = [...document.querySelectorAll(INTERACTIVE + ",h1,h2,h3,iframe")].filter(isListed);
    const lines = [
      ...(offset ? [] : scrollAreas()).map((el) => `${refFor(el)} scroll area ${JSON.stringify(nameOf(el))}`),
      ...els.slice(offset, offset + max_items).map(listItem),
    ];
    const next = offset + max_items;
    const more = els.length > next ? `\n[more: offset=${next} of ${els.length}]` : "";
    return header() + lines.join("\n") + more;
  }

  function find({ query, wait }) {
    const q = query.toLowerCase();
    const matches = (el) => `${roleOf(el)} ${nameOf(el)} ${el.getAttribute("placeholder") || ""} ${isFileField(el) ? fileClues(el).map(([, value]) => value).join(" ") : ""}`.toLowerCase().includes(q);
    let found = [...document.querySelectorAll(INTERACTIVE + ",iframe")].filter((el) => isListed(el) && matches(el));
    if (found.length === 0) {
      // Fall back to any small element with matching text.
      found = [...document.body.querySelectorAll("*")].filter(
        (el) => el.children.length === 0 && isVisible(el) && clean(el.innerText, 500).toLowerCase().includes(q)
      );
    }
    const text = found.slice(0, 20).map(listItem).join("\n") || `Nothing matches "${query}"${wait ? ` after ${wait} s` : ""}.`;
    return { found: found.length > 0, text: header() + (found.length ? "" : framesNote()) + text };
  }

  function getPageText({ max_chars = 50000 }) {
    // One article with most of the text is a post, maybe with short links to others.
    // Many articles are a feed, so read the whole page.
    const articles = [...document.querySelectorAll("article:not(article article)")];
    const sizes = articles.map((el) => el.innerText.length);
    const post = articles.find((el, i) => sizes[i] > 0 && sizes[i] >= 0.8 * sizes.reduce((sum, size) => sum + size));
    const root = document.querySelector("main, [role=main]") || post || document.body;
    const body = (root.innerText || "").replace(/\n{3,}/g, "\n\n").trim();
    return header() + framesNote() + "\n" + body.slice(0, max_chars);
  }

  // Sends the event that a real mouse makes in Firefox. Many menus check more than its type.
  // Returns false if the page has cancelled it.
  // Some libraries, like Base UI, open a list for a mouse only in the next frame, and a background tab gets
  // almost no frames. For a press without a size, like the one of a screen reader, they open it at once.
  function mouse(el, type, x, y, relatedTarget = null) {
    const pointer = type.startsWith("pointer");
    const down = type.endsWith("down");
    const press = down || type.endsWith("up") || type === "click";
    const bubbles = !/(enter|leave)$/.test(type);
    const size = down && document.hidden ? 0 : 1;
    const Ctor = pointer || type === "click" ? PointerEvent : MouseEvent;
    return el.dispatchEvent(new Ctor(type, {
      bubbles, cancelable: bubbles, composed: bubbles, view: window, clientX: x, clientY: y, relatedTarget,
      button: pointer && !press ? -1 : 0, buttons: down ? 1 : 0, detail: press && !pointer ? 1 : 0,
      pointerType: "mouse", isPrimary: true, pressure: pointer && down ? 0.5 : 0, width: size, height: size,
    }));
  }

  // The element and everything around it, from the inside out.
  function pathOf(el) {
    const path = [];
    for (let part = el; part; part = part.parentElement) path.push(part);
    return path;
  }

  // Moves the mouse to an element, or away from the page (null). Some menus open when the mouse comes
  // and close when it leaves. The enter and leave events do not bubble, so every element gets its own.
  let mouseOver = null;
  function moveMouse(el, x, y) {
    const from = mouseOver?.isConnected ? mouseOver : null;
    mouseOver = el;
    for (const kind of ["pointer", "mouse"]) {
      if (from && from !== el) {
        mouse(from, kind + "out", x, y, el);
        for (const part of pathOf(from)) if (!part.contains(el)) mouse(part, kind + "leave", x, y, el);
      }
      if (el && from !== el) {
        mouse(el, kind + "over", x, y, from);
        for (const part of pathOf(el).reverse()) if (!part.contains(from)) mouse(part, kind + "enter", x, y, from);
      }
      if (el) mouse(el, kind + "move", x, y);
    }
  }

  // A person needs time to move, press and release the mouse, and the page reacts meanwhile, for example draws a menu.
  // Not setTimeout, because in a background tab it takes a second.
  const letPageReact = () => new Promise((resolve) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => { port1.close(); resolve(); };
    port2.postMessage(null);
  });

  // A click on a label also reaches its checkbox, and the checkbox may lie over the label.
  const reaches = (top, el) => el.contains(top) || top.contains(el)
    || top.closest("label")?.control === el || el.closest("label")?.control === top;

  // Is this a banner or a dialog over the element? Cards on many sites consist of layers,
  // for example a link over the whole card. Such a layer is a part of the page and may be there.
  // The dark layer around an open dialog often contains the dialog.
  const DIALOG = "dialog, [role=dialog], [role=alertdialog], [aria-modal=true]";
  function isOverlay(top, el) {
    for (let part = top; part && !part.contains(el); part = part.parentElement) {
      if (/fixed|sticky/.test(getComputedStyle(part).position)) return true;
      if (part.matches(DIALOG) || [...part.querySelectorAll(DIALOG)].some(isVisible)) return true;
    }
    return false;
  }

  // Finds where a user could click the element: in the middle, or closer to a corner
  // if there is an icon in the middle. A link on two lines has two boxes.
  // Fails if a user could not click it, for example under a cookie banner or in a closed menu.
  const PLACES = [[0.5, 0.5], [0.2, 0.2], [0.8, 0.2], [0.2, 0.8], [0.8, 0.8]];
  function clickPoint(el) {
    const all = [...el.getClientRects()];
    const { visibility, pointerEvents } = getComputedStyle(el);
    const label = el.labels?.[0];
    // Some closed menus stay in their place, but are transparent and let clicks through.
    const closed = pointerEvents === "none" && !el.checkVisibility({ opacityProperty: true });
    if (!all.length || visibility !== "visible" || (closed && !label)) {
      throw new Error(`Not clicked: ${describe(el)} is hidden now. Read the page again.`);
    }
    const boxes = closed ? [] : all.filter((r) => r.width > 1 && r.height > 1);
    // A tiny element right in <body> has nothing around it to check, so check its own place.
    const inBody = !boxes.length && !label && el.parentElement === document.body;
    let cover = null;
    for (const r of inBody ? all : boxes) {
      for (const [across, down] of PLACES) {
        const x = r.left + r.width * across, y = r.top + r.height * down;
        const top = document.elementFromPoint(x, y);
        if (top && (reaches(top, el) || !isOverlay(top, el))) return { x, y, top };
        cover ??= top;
      }
    }
    // Pages hide a real checkbox or make it tiny, and the user clicks its label or what is around it.
    const shown = label || (boxes.length ? null : el.parentElement);
    if (shown && shown !== document.body) clickPoint(shown);
    else if (cover) throw new Error(`Not clicked: ${describe(el)} is covered by ${describe(controlOf(cover))}. Close or move that first.`);
    else if (boxes.length) throw new Error(`Not clicked: ${describe(el)} is outside of the window. Open the menu or panel that contains it first.`);
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }

  // Firefox takes a click from an extension for a popup attempt and does not open a new tab.
  // So remember the address of such a link, and background.js opens it.
  let newTab = null;

  function clickNow(el, x, y) {
    newTab = null; // another chat may have clicked in this tab meanwhile
    let event = null;
    const remember = (e) => { event = e; };
    window.addEventListener("click", remember, { capture: true, once: true });
    if (x === undefined) el.click(); // with the keyboard
    else mouse(el, "click", x, y);
    window.removeEventListener("click", remember, true);
    if (!event || event.defaultPrevented) return; // the page did something else
    const link = el.closest("a[href], area[href]");
    if (!link || link.download || !/^https?:/.test(link.href)) return;
    const target = link.target || document.querySelector("base[target]")?.target || "_self";
    const known = /^_(self|parent|top)$/i.test(target) || document.querySelector(`iframe[name="${CSS.escape(target)}"]`);
    if (!known) newTab = link.href;
  }

  // Would a user see this element, maybe after scrolling? Libraries keep a list that is not ready yet
  // transparent or beyond the edge of the page, in empty boxes that cover everything.
  const SHOWS = "img, svg, canvas, video, iframe, input, textarea, select, [aria-checked], [aria-pressed], [aria-selected]";
  const hasText = (el) => [...el.childNodes].some((node) => node.nodeType === Node.TEXT_NODE && node.data.trim());
  function isSeen(el) {
    if (!el.matches(SHOWS) && !hasText(el)) return false;
    if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.right + scrollX > 0 && r.bottom + scrollY > 0;
  }

  // What the page shows. If a list may open, only a new or a gone text counts: the arrow of the list changes
  // even if the list does not show up, and prices and clocks change all the time.
  const OPENS_LIST = "[role=combobox], [aria-haspopup], [aria-expanded]";
  function look(el) {
    const seen = [...document.querySelectorAll("body *")].filter(isSeen);
    if (el.closest(OPENS_LIST)) return seen.filter(hasText);
    const details = ({ value, checked, ariaChecked, ariaPressed, ariaSelected, childNodes }) =>
      [value, checked, ariaChecked, ariaPressed, ariaSelected, ...[...childNodes].map((node) => node.data)].join("\n");
    return [...seen, scrollY, fieldOf(document.activeElement || document.body), ...seen.map(details)];
  }

  // In a background tab some lists do not show up, so background.js asks if the last click has changed anything.
  let lastClick = null;
  function clickChangedNothing() {
    if (!lastClick) return false;
    const { el, before } = lastClick, now = look(el);
    lastClick = null;
    return now.length === before.length && now.every((part, i) => part === before[i]);
  }

  // A menu that opened under the mouse may cover the element. It closes when the mouse leaves.
  async function clickPointWithoutMenu(el) {
    try {
      return clickPoint(el);
    } catch (err) {
      if (!mouseOver) throw err;
      moveMouse(null, 0, 0);
      await new Promise((resolve) => setTimeout(resolve, 500)); // menus often wait a little before they close
      return clickPoint(el);
    }
  }

  async function click({ ref, x, y }) {
    if (!ref && (x === undefined || y === undefined)) throw new Error("Give ref or x and y");
    const el = targetOf({ ref, x, y });
    if (el.closest("button, input, select, textarea")?.matches(":disabled")) {
      throw new Error(`Not clicked: ${describe(controlOf(el))} is disabled.`);
    }
    if (isFileField(el)) throw new Error(`Not clicked: ${describe(el)} is a file field. Use upload.`);
    let target = el;
    if (ref) {
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      let top;
      ({ x, y, top } = await clickPointWithoutMenu(el));
      // A real mouse hits the innermost element, like the text of a button. But not another button inside it.
      if (el.contains(top) && controlOf(top) === controlOf(el)) target = top;
    }
    // The page may replace an element while it reacts. Then the event goes to what was around it.
    const path = pathOf(target);
    const present = () => path.find((part) => part.isConnected) || document.documentElement;
    const send = async (type) => {
      const goesOn = mouse(present(), type, x, y);
      await null; // the promises of the page run after every event
      return goesOn;
    };
    lastClick = document.hidden ? { el, before: look(el) } : null;
    moveMouse(target, x, y);
    await letPageReact();
    await send("pointerdown");
    // The focus goes to the closest element that takes it, unless the page wants to keep it where it is.
    // No pause before this: the page may open a list and move the focus there, and it closes without the focus.
    if (await send("mousedown")) path.find((part) => { part.focus?.({ preventScroll: true }); return part === document.activeElement; });
    await letPageReact();
    await send("pointerup");
    await send("mouseup");
    clickNow(present(), x, y);
    return "Clicked " + describe(el);
  }

  // Inputs that are not fields: text would change their name or do nothing.
  const NOT_FIELDS = /^(button|submit|reset|image|checkbox|radio|file)$/;

  function type({ text, ref, x, y, clear }) {
    const target = targetOf({ ref, x, y });
    const el = x !== undefined && !ref ? fieldOf(target) || target : target;
    if (el === document.body) throw new Error("No field is focused. Give a ref.");
    if (el.type === "password") throw new Error("Fox Bridge does not type into password fields.");
    if (el.matches(":disabled") || el.readOnly) throw new Error(`Not typed: ${describe(el)} cannot be changed by a user.`);
    if (NOT_FIELDS.test(el.type)) throw new Error("This element is not a text field: " + describe(el));
    el.focus();
    if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
      // Use the native setter so frameworks like React notice the change.
      const proto = el.tagName === "INPUT" ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, "value").set;
      setter.call(el, clear ? text : el.value + text);
      el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
    } else if (el.tagName === "SELECT") {
      // For a dropdown, "typing" picks the option with this text or value.
      const want = text.trim().toLowerCase();
      const option = [...el.options].find((o) => o.text.trim().toLowerCase() === want || o.value.toLowerCase() === want)
        || [...el.options].find((o) => o.text.toLowerCase().includes(want));
      if (!option) throw new Error(`No option "${text}" in ` + describe(el));
      el.value = option.value;
      el.dispatchEvent(new Event("input", { bubbles: true }));
      el.dispatchEvent(new Event("change", { bubbles: true }));
      return "Selected in " + describe(el);
    } else if (el.isContentEditable) {
      // Put the caret inside the editor (at the end, or select all to replace).
      const range = document.createRange();
      range.selectNodeContents(el);
      if (!clear) range.collapse(false);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      if (!document.execCommand("insertText", false, text)) {
        if (clear) el.textContent = "";
        el.append(text);
        el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
      }
    } else {
      throw new Error("This element is not a text field: " + describe(el));
    }
    return "Typed into " + describe(el);
  }

  // The server has checked that the user allows this file. Here it goes into the field,
  // as if the user chose it in the file window.
  function upload({ ref, site, name, type, base64 }) {
    // The user may have allowed the upload because of this name, so it must be true.
    if (site.toLowerCase() !== location.host) throw new Error(`Not uploaded: the tab is at ${location.host}, not at ${site}.`);
    const el = byRef(ref);
    // In a chat, the same field may now belong to a talk with another person.
    if (listed.get(ref) !== lookOf(el)) throw new Error(`Not uploaded: the page may have changed since you read it. Now it is ${JSON.stringify(clean(document.title))}. Read it again.`);
    if (!isFileField(el)) {
      const fields = allFileFields().slice(0, 10).map(listItem);
      throw new Error(`Not uploaded: ${describe(el)} is not a file field. ` + (fields.length
        ? `File fields of this page:\n${header()}${fields.join("\n")}`
        : "Fox Bridge sees no file field on this page. Ask the user to attach the file."));
    }
    if (el.matches(":disabled")) throw new Error(`Not uploaded: ${describe(el, ref)} is disabled.`);
    if (isUnclear(el)) {
      throw new Error("Not uploaded: the page has several file fields, and nothing tells which one this is. Ask the user to attach the file.");
    }
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    const data = new DataTransfer();
    data.items.add(new File([bytes], name, { type }));
    el.files = data.files;
    // The page may change when it takes the file.
    const field = describe(el, ref), page = JSON.stringify(clean(document.title));
    el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    return `Put ${JSON.stringify(name)} (${Math.ceil(bytes.length / 1024)} KB) into ${field} on the page ${page}. Check on the page that the site accepted it.`;
  }

  function focusNext(from, backwards) {
    const all = [...document.querySelectorAll(INTERACTIVE)].filter((el) => isVisible(el) && !el.disabled);
    const i = all.indexOf(from);
    const next = all[(i + (backwards ? -1 : 1) + all.length) % all.length];
    if (next) next.focus();
    return next;
  }

  // Old numeric key codes. Many sites still check keyCode instead of key.
  const KEY_CODES = {
    Backspace: 8, Tab: 9, Enter: 13, Escape: 27, " ": 32, PageUp: 33, PageDown: 34, End: 35, Home: 36,
    ArrowLeft: 37, ArrowUp: 38, ArrowRight: 39, ArrowDown: 40, Delete: 46,
  };

  function pressKey({ key, ref, x, y }) {
    if (ref || (x !== undefined && y !== undefined)) {
      const target = targetOf({ ref, x, y });
      const wanted = fieldOf(target) || controlOf(target);
      const before = document.activeElement;
      wanted.focus();
      // The element must take the focus, or give it to a field inside it. Otherwise
      // the key would go to the field that had the focus before, maybe in another form.
      // Exception: Claude chose a control, like a combobox, whose field has the focus already.
      const now = document.activeElement;
      const alreadyInside = now === before && ref && wanted === target && wanted.matches(INTERACTIVE);
      if (now !== wanted && !(wanted.contains(now) && (now !== before || alreadyInside))) {
        throw new Error(`Not pressed: ${describe(wanted)} cannot take keys.`);
      }
    }
    const el = targetOf({}); // the focused element
    const base = key.replace(/^Shift\+/, "");
    const keyCode = KEY_CODES[base] || (base.length === 1 ? base.toUpperCase().charCodeAt(0) : 0);
    const opts = {
      key: base,
      code: base.length === 1 ? "Key" + base.toUpperCase() : base,
      keyCode,
      which: keyCode,
      shiftKey: key.startsWith("Shift+"),
      bubbles: true,
      cancelable: true,
    };
    const target = el === document.body ? "page" : describe(el);
    const notCancelled = el.dispatchEvent(new KeyboardEvent("keydown", opts));
    el.dispatchEvent(new KeyboardEvent("keypress", opts));
    el.dispatchEvent(new KeyboardEvent("keyup", opts));
    // Pages ignore fake key events for default actions, so do the common ones by hand.
    let action = "";
    if (!notCancelled) {
      action = " (the page handled it)";
    } else if (key === "Enter" && isFileField(el)) {
      action = " (this does nothing in a file field, use upload)";
    } else if (key === "Enter" && el.tagName === "INPUT" && el.form) {
      // Like a real Enter: click the form's submit button, or submit the form.
      let sent = false;
      const onSubmit = () => { sent = true; };
      window.addEventListener("submit", onSubmit, true);
      const submit = el.form.querySelector("button:not([type]), button[type=submit], input[type=submit]");
      if (submit) submit.click();
      else el.form.requestSubmit();
      window.removeEventListener("submit", onSubmit, true);
      action = sent ? " (form submitted)" : " (the form was not sent: its button is disabled, or a field is empty or wrong)";
    } else if (key === "Enter" && (el.tagName === "A" || el.tagName === "BUTTON")) {
      clickNow(el);
      action = " (clicked)";
    } else if (key === "Tab" || key === "Shift+Tab") {
      const next = focusNext(el, key === "Shift+Tab");
      action = next ? " (focus moved to " + describe(next) + ")" : "";
    }
    return `Pressed ${key} on ${target}${action}`;
  }

  // ---------- Scrolling ----------

  const PAGE = document.scrollingElement || document.documentElement;

  // The overflow of <html>, or of <body> if <html> has none, belongs to the whole page.
  function pageOverflow(axis) {
    const root = getComputedStyle(document.documentElement)["overflow" + axis];
    return root !== "visible" || !document.body ? root : getComputedStyle(document.body)["overflow" + axis];
  }

  // Is this a box with its own scrollbar? axis: "X" or "Y".
  function isScrollBox(el, axis) {
    const hidden = axis === "Y" ? el.scrollHeight - el.clientHeight : el.scrollWidth - el.clientWidth;
    if (hidden <= 1 || el === PAGE) return false;
    if (el === document.body && getComputedStyle(document.documentElement)["overflow" + axis] === "visible") return false;
    return /auto|scroll/.test(getComputedStyle(el)["overflow" + axis]);
  }

  const scrollBoxes = (axis) => [...document.querySelectorAll("body, body *")].filter((el) => isScrollBox(el, axis) && isVisible(el));

  // For the list of elements. Text fields are in that list anyway.
  const scrollAreas = () => scrollBoxes("Y").filter((el) => el.tagName !== "TEXTAREA").slice(0, 10);

  // Without a place: the page, or the biggest box if the page does not scroll,
  // as in many web apps and behind open dialogs.
  function mainScroller(axis) {
    const hidden = axis === "Y" ? PAGE.scrollHeight - PAGE.clientHeight : PAGE.scrollWidth - PAGE.clientWidth;
    if (hidden > 1 && !/hidden|clip/.test(pageOverflow(axis))) return PAGE;
    const area = (el) => el.clientWidth * el.clientHeight;
    return scrollBoxes(axis).sort((a, b) => area(b) - area(a))[0] || PAGE;
  }

  function scroll({ direction, amount = 1, ref, x, y }) {
    if (ref && !direction) {
      byRef(ref).scrollIntoView({ block: "center", behavior: "instant" });
      return "Scrolled to " + ref;
    }
    direction ??= "down";
    const axis = direction === "up" || direction === "down" ? "Y" : "X";
    let box;
    if (ref || (x !== undefined && y !== undefined)) {
      box = targetOf({ ref, x, y });
      while (box && !isScrollBox(box, axis)) box = box.parentElement;
      box ||= PAGE;
    } else {
      box = mainScroller(axis);
    }

    const [size, place, full] = axis === "Y" ? ["clientHeight", "scrollTop", "scrollHeight"] : ["clientWidth", "scrollLeft", "scrollWidth"];
    const before = box[place];
    const step = box[size] * 0.8 * amount * (direction === "up" || direction === "left" ? -1 : 1);
    // "instant": some pages scroll smoothly, and then the new position is not known yet.
    box.scrollBy({ [axis === "Y" ? "top" : "left"]: step, behavior: "instant" });
    const name = box === PAGE ? "the page" : `${refFor(box)} ${JSON.stringify(nameOf(box))}`;
    const position = `${axis.toLowerCase()}=${Math.round(box[place])} of ${box[full] - box[size]}`;
    if (box[place] === before) return `Cannot scroll ${direction} any further in ${name}. At ${position}`;
    const end = step > 0 && box[full] - box[size] - box[place] <= 1 ? " (the end)" : "";
    return `Scrolled ${direction} in ${name}. Now at ${position}${end}`;
  }

  const handlers = {
    get_page_text: getPageText, read_page: readPage, find, click, type, press_key: pressKey, scroll, upload,
    click_changed_nothing: clickChangedNothing,
  };

  async function answer(msg) {
    try {
      // The background script checked this host. The page may have changed since then.
      if (msg.host !== location.host) throw new Error("The page has changed. Try again.");
      newTab = null;
      blockedSites = msg.blockedSites;
      const result = await handlers[msg.method](msg.params || {});
      return { result, newTab };
    } catch (err) {
      return { error: String(err.message || err) };
    }
  }

  browser.runtime.onMessage.addListener((msg) => (msg?.foxBridge ? answer(msg) : undefined));
}
