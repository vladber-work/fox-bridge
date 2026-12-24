// Fox Bridge page script.
// Injected into a tab on demand. Finds elements, clicks, types and scrolls.
// It can be injected many times; the guard below keeps only one copy.

if (!window.__foxBridge) {
  window.__foxBridge = true;

  // Stable refs: the same element keeps the same "ref_N" while the page lives.
  const refToEl = new Map();
  const elToRef = new WeakMap();
  let nextRef = 1;

  function refFor(el) {
    let ref = elToRef.get(el);
    if (!ref) {
      ref = "ref_" + nextRef++;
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

  function roleOf(el) {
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
    if (el.labels && el.labels[0]) return clean(el.labels[0].innerText);
    if (el.tagName === "INPUT" && ["button", "submit", "reset"].includes(el.type)) return clean(el.value);
    if (clean(el.innerText)) return clean(el.innerText);
    return clean(el.getAttribute("placeholder") || el.getAttribute("name"));
  }

  function describe(el) {
    const parts = [refFor(el), roleOf(el), JSON.stringify(nameOf(el))];
    if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {
      const toggle = el.type === "checkbox" || el.type === "radio";
      if (el.type === "password") parts.push("[password]");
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

  const isListed = (el) => (el.tagName === "IFRAME" ? isBigFrame(el) : isVisible(el));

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
      ...els.slice(offset, offset + max_items).map(describe),
    ];
    const next = offset + max_items;
    const more = els.length > next ? `\n[more: offset=${next} of ${els.length}]` : "";
    return header() + lines.join("\n") + more;
  }

  function find({ query, wait }) {
    const q = query.toLowerCase();
    const matches = (el) => `${roleOf(el)} ${nameOf(el)} ${el.getAttribute("placeholder") || ""}`.toLowerCase().includes(q);
    let found = [...document.querySelectorAll(INTERACTIVE + ",iframe")].filter((el) => isListed(el) && matches(el));
    if (found.length === 0) {
      // Fall back to any small element with matching text.
      found = [...document.body.querySelectorAll("*")].filter(
        (el) => el.children.length === 0 && isVisible(el) && clean(el.innerText, 500).toLowerCase().includes(q)
      );
    }
    const text = found.slice(0, 20).map(describe).join("\n") || `Nothing matches "${query}"${wait ? ` after ${wait} s` : ""}.`;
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

  function mouse(el, type, x, y) {
    const Ctor = type.startsWith("pointer") ? PointerEvent : MouseEvent;
    el.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y, button: 0 }));
  }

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
        if (top && (reaches(top, el) || !isOverlay(top, el))) return { x, y };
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
    let event = null;
    const remember = (e) => { event = e; };
    window.addEventListener("click", remember, { capture: true, once: true });
    if (el.click) el.click();
    else mouse(el, "click", x, y); // SVG elements have no click()
    window.removeEventListener("click", remember, true);
    if (!event || event.defaultPrevented) return; // the page did something else
    const link = el.closest("a[href], area[href]");
    if (!link || link.download || !/^https?:/.test(link.href)) return;
    const target = link.target || document.querySelector("base[target]")?.target || "_self";
    const known = /^_(self|parent|top)$/i.test(target) || document.querySelector(`iframe[name="${CSS.escape(target)}"]`);
    if (!known) newTab = link.href;
  }

  function click({ ref, x, y }) {
    if (!ref && (x === undefined || y === undefined)) throw new Error("Give ref or x and y");
    const el = targetOf({ ref, x, y });
    if (el.closest("button, input, select, textarea")?.matches(":disabled")) {
      throw new Error(`Not clicked: ${describe(controlOf(el))} is disabled.`);
    }
    if (ref) {
      el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
      ({ x, y } = clickPoint(el));
    }
    mouse(el, "pointerdown", x, y);
    mouse(el, "mousedown", x, y);
    if (el.focus) el.focus();
    mouse(el, "pointerup", x, y);
    mouse(el, "mouseup", x, y);
    clickNow(el, x, y);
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
    get_page_text: getPageText, read_page: readPage, find, click, type, press_key: pressKey, scroll,
  };

  browser.runtime.onMessage.addListener((msg) => {
    if (!msg || !msg.foxBridge) return;
    try {
      // The background script checked this host. The page may have changed since then.
      if (msg.host !== location.host) throw new Error("The page has changed. Try again.");
      newTab = null;
      blockedSites = msg.blockedSites;
      const result = handlers[msg.method](msg.params || {});
      return Promise.resolve({ result, newTab });
    } catch (err) {
      return Promise.resolve({ error: String(err.message || err) });
    }
  });
}
