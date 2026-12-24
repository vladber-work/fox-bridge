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
    "[contenteditable=''], [contenteditable=true]", "[onclick]", "[tabindex]:not([tabindex='-1'])",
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
    if (el.tagName === "A") parts.push(`href=${clean(el.href, 100)}`);
    if (el.disabled) parts.push("disabled");
    const r = el.getBoundingClientRect();
    if (r.bottom < 0 || r.top > innerHeight) parts.push("(offscreen)");
    return parts.join(" ");
  }

  // The element that Claude means: by ref, by coordinates, or the focused one.
  function targetOf({ ref, x, y }) {
    if (ref) return byRef(ref);
    if (x === undefined || y === undefined) return document.activeElement;
    const el = document.elementFromPoint(x, y);
    if (!el) throw new Error(`Nothing at (${x}, ${y})`);
    return el;
  }

  // An icon inside a button counts as the button.
  const controlOf = (el) => el?.closest(INTERACTIVE) || el;

  // For the permission question.
  function describeTarget(params) {
    const el = controlOf(targetOf(params));
    if (!el || el === document.body) return "the page";
    const link = el.tagName === "A" ? ` (${clean(el.href, 200)})` : "";
    return `${roleOf(el)} ${JSON.stringify(nameOf(el))}${link}`;
  }

  function header() {
    return `Page: ${document.title}\nURL: ${location.href}\n`;
  }

  function readPage({ max_items = 300, offset = 0 }) {
    const els = [...document.querySelectorAll(INTERACTIVE + ",h1,h2,h3")].filter(isVisible);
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
    let found = [...document.querySelectorAll(INTERACTIVE)].filter((el) => isVisible(el) && matches(el));
    if (found.length === 0) {
      // Fall back to any small element with matching text.
      found = [...document.body.querySelectorAll("*")].filter(
        (el) => el.children.length === 0 && isVisible(el) && clean(el.innerText, 500).toLowerCase().includes(q)
      );
    }
    const text = found.slice(0, 20).map(describe).join("\n") || `Nothing matches "${query}"${wait ? ` after ${wait} s` : ""}.`;
    return { found: found.length > 0, text: header() + text };
  }

  function getPageText({ max_chars = 50000 }) {
    // A page with one article is a post. A page with many is a feed, so read them all.
    const articles = document.querySelectorAll("article:not(article article)");
    const root = document.querySelector("main, [role=main]") || (articles.length === 1 ? articles[0] : document.body);
    const body = (root.innerText || "").replace(/\n{3,}/g, "\n\n").trim();
    return header() + "\n" + body.slice(0, max_chars);
  }

  function mouse(el, type, x, y) {
    const Ctor = type.startsWith("pointer") ? PointerEvent : MouseEvent;
    el.dispatchEvent(new Ctor(type, { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y, button: 0 }));
  }

  // Finds where a user could click the element. A link on two lines has two boxes.
  // Fails if something else, like a cookie banner, covers all of them.
  function clickPoint(el) {
    let cover = null;
    for (const r of el.getClientRects()) {
      if (r.width <= 1 || r.height <= 1) continue; // hidden on purpose, for example under a styled checkbox
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      const top = document.elementFromPoint(x, y);
      // A click on the label of a checkbox also reaches the checkbox.
      if (!top || el.contains(top) || top.contains(el) || top.closest("label")?.control === el) return { x, y };
      cover ??= top;
    }
    if (cover) throw new Error(`Not clicked: ${describe(el)} is covered by ${describe(controlOf(cover))}. Close or move that first.`);
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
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
    if (el.click) el.click();
    else mouse(el, "click", x, y); // SVG elements have no click()
    return "Clicked " + describe(el);
  }

  function type({ text, ref, x, y, clear }) {
    const target = targetOf({ ref, x, y });
    const el = ref ? target : controlOf(target);
    if (!el || el === document.body) throw new Error("No field is focused. Give a ref.");
    if (el.type === "password") throw new Error("Fox Bridge does not type into password fields.");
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
      const wanted = controlOf(targetOf({ ref, x, y }));
      wanted.focus();
      // Without this check the key would go to another element, maybe in another form.
      if (!wanted.contains(document.activeElement)) throw new Error(`Not pressed: ${describe(wanted)} cannot take keys.`);
    }
    const el = document.activeElement || document.body;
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
      const submit = el.form.querySelector("button:not([type]), button[type=submit], input[type=submit]");
      if (submit) submit.click();
      else el.form.requestSubmit();
      action = " (form submitted)";
    } else if (key === "Enter" && (el.tagName === "A" || el.tagName === "BUTTON")) {
      el.click();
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
      if (box.tagName === "IFRAME") throw new Error("This part is a separate page in a frame. Fox Bridge cannot scroll inside it.");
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
    describe_target: describeTarget,
  };

  browser.runtime.onMessage.addListener((msg) => {
    if (!msg || !msg.foxBridge) return;
    try {
      // The background script checked this host. The page may have changed since then.
      if (msg.host !== location.host) throw new Error("The page has changed. Try again.");
      return Promise.resolve({ result: handlers[msg.method](msg.params || {}) });
    } catch (err) {
      return Promise.resolve({ error: String(err.message || err) });
    }
  });
}
