/* Shared pieces for every page. Elements are made with h(); text is always
 * set as text, never as HTML. */

export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === null || v === undefined || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === "class") el.className = v;
    else if (v === true) el.setAttribute(k, "");
    else el.setAttribute(k, v);
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

const PATHS = {
  menu: "M4 6h16M4 12h16M4 18h16",
  home: "M3 11l9-8 9 8v10h-6v-6H9v6H3z",
  subs: "M4 9h16v11H4zM7 5h10M10 13l5 2.5-5 2.5z",
  later: "M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18zM12 7v5l3 2",
  liked: "M7 11v9H4v-9zM7 11l4-8c2 0 3 1 2.5 4L13 9h6c1.5 0 2 1 1.7 2l-2 8c-.3.7-1 1-1.7 1H7",
  playlists: "M4 6h12M4 12h12M4 18h7M16 15l5 3-5 3z",
  clips: "M6 3a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM6 15a3 3 0 1 0 0 6 3 3 0 0 0 0-6zM8 8l12 10M8 16L20 6",
  bell: "M6 9a6 6 0 0 1 12 0c0 7 3 7 3 9H3c0-2 3-2 3-9M10 21h4",
  queue: "M12 4v11M7 11l5 5 5-5M5 20h14",
  // A gear (outline from Lucide, ISC licence).
  cog: "M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2zM12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z",
  play: "M7 4l13 8-13 8z",
  pause: "M7 4h3v16H7zM14 4h3v16h-3z",
  prev: "M6 5v14M19 5L9 12l10 7z",
  next: "M18 5v14M5 5l10 7-10 7z",
  volume: "M4 9h4l5-4v14l-5-4H4zM16 9a4 4 0 0 1 0 6M18.5 6.5a8 8 0 0 1 0 11",
  mute: "M4 9h4l5-4v14l-5-4H4zM16 9l5 6M21 9l-5 6",
  full: "M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5",
  unfull: "M9 4v5H4M20 9h-5V4M15 20v-5h5M4 15h5v5",
  more: "M12 5h.01M12 12h.01M12 19h.01",
  plus: "M12 5v14M5 12h14",
  check: "M5 12l5 5 9-10",
  close: "M6 6l12 12M18 6L6 18",
  trash: "M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3",
  shuffle: "M4 7h3c5 0 5 10 10 10h3M17 14l3 3-3 3M4 17h3c2 0 3-1.5 4-3M14 7h6M17 4l3 3-3 3",
  loop: "M4 11V9a3 3 0 0 1 3-3h12M16 3l3 3-3 3M20 13v2a3 3 0 0 1-3 3H5M8 21l-3-3 3-3",
  download: "M12 4v11M7 11l5 5 5-5M5 20h14",
  grip: "M9 6h.01M15 6h.01M9 12h.01M15 12h.01M9 18h.01M15 18h.01",
  save: "M5 4h14v17l-7-4-7 4z",
  undo: "M9 14L4 9l5-5M4 9h11a5 5 0 0 1 0 10h-3",
  star: "M12 3l2.7 5.6 6.1.9-4.4 4.3 1 6.1L12 17l-5.4 2.9 1-6.1-4.4-4.3 6.1-.9z",
};

export function icon(name, size = 20) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  for (const [k, v] of Object.entries({ width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": 2, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" })) svg.setAttribute(k, v);
  const p = document.createElementNS(ns, "path");
  p.setAttribute("d", PATHS[name]);
  svg.append(p);
  return svg;
}

function logoMark(size = 28) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("width", size); svg.setAttribute("height", size); svg.setAttribute("viewBox", "0 0 32 32"); svg.setAttribute("aria-hidden", "true");
  const r = document.createElementNS(ns, "rect"); r.setAttribute("width", 32); r.setAttribute("height", 32); r.setAttribute("rx", 9); r.setAttribute("fill", "#d97a4e");
  const p = document.createElementNS(ns, "path"); p.setAttribute("d", "M12 9.5l11 6.5-11 6.5z"); p.setAttribute("fill", "#16130e");
  svg.append(r, p);
  return svg;
}
export const logo = (props = {}) => h(props.href ? "a" : "div", { class: "logo", ...props }, logoMark(), h("span", null, "Better", h("b", null, "YT")));

export async function api(method, url, body) {
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: body ? { "content-type": "application/json" } : {},
      body: body ? JSON.stringify(body) : undefined,
      credentials: "same-origin",
    });
  } catch {
    throw Object.assign(new Error("Can’t reach your Better-YT server. Check the connection and try again."), { status: 0 });
  }
  let data = {};
  try { data = await res.json(); } catch { /* empty */ }
  if (!res.ok) throw Object.assign(new Error(data.error || "Something went wrong."), { status: res.status });
  return data;
}

/** What every page shares: who is signed in, their preferences, and how to move between pages. */
export const app = { status: null, account: null, prefs: null, go: () => {}, refreshSidebar: () => {} };

const root = document.getElementById("app");
export function render(view) {
  root.replaceChildren(view);
  root.querySelector("[autofocus]")?.focus();
}

/** Each page render gets a lifetime; listeners and timers end with it. */
export const page = { life: new AbortController() };
export function every(ms, fn) {
  const t = setInterval(fn, ms);
  page.life.signal.addEventListener("abort", () => clearInterval(t), { once: true });
}
export const onPageEnd = (fn) => page.life.signal.addEventListener("abort", fn, { once: true });
/** For work that finishes later: true while the page that started it is still showing. */
export function pageAlive() {
  const { signal } = page.life;
  return () => !signal.aborted;
}

/** Disables a button while a request runs and shows any error. */
export async function busy(button, errorEl, fn) {
  errorEl.textContent = "";
  button.disabled = true;
  try { await fn(); } catch (err) { errorEl.textContent = err.message; }
  finally { button.disabled = false; }
}

export const emptyState = (title, text, ...extra) => h("div", { class: "empty" }, h("h2", null, title), h("p", { class: "muted" }, text), extra);

export function duration(sec) {
  if (!Number.isFinite(sec)) return "";
  const hh = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
  return (hh ? `${hh}:${String(m).padStart(2, "0")}` : `${m}`) + `:${String(s).padStart(2, "0")}`;
}

export function timeAgo(ms) {
  const s = Math.max(1, Math.round((Date.now() - ms) / 1000));
  const units = [["year", 31536000], ["month", 2592000], ["week", 604800], ["day", 86400], ["hour", 3600], ["minute", 60]];
  for (const [name, n] of units) if (s >= n) { const v = Math.floor(s / n); return `${v} ${name}${v > 1 ? "s" : ""} ago`; }
  return "just now";
}

export const chips = (options, value, onPick, label = "Filter") => h("div", { class: "chips", role: "group", "aria-label": label },
  options.map((o) => h("button", { class: `chip${o === value ? " on" : ""}`, "aria-pressed": String(o === value), onClick: () => onPick(o) }, o)));

export function toggleButton(on, label, onChange) {
  const btn = h("button", { class: "switch", role: "switch", "aria-checked": String(on), "aria-label": label });
  btn.addEventListener("click", async () => {
    const next = btn.getAttribute("aria-checked") !== "true";
    btn.setAttribute("aria-checked", String(next));
    try { await onChange(next); } catch (err) { btn.setAttribute("aria-checked", String(!next)); toast(err.message); }
  });
  return btn;
}

/** A small message at the bottom of the screen. */
let toastBox = null;
export function toast(text, action) {
  if (!toastBox) { toastBox = h("div", { class: "toasts", role: "status", "aria-live": "polite" }); document.body.append(toastBox); }
  const t = h("div", { class: "toast" }, h("span", null, text), action ? h("button", { class: "link-btn", onClick: () => { action.run(); t.remove(); } }, action.label) : null);
  toastBox.append(t);
  setTimeout(() => t.remove(), action ? 6000 : 3500);
}

/** A modal dialog; resolves with the chosen button's value, or null. */
export function dialog(title, body, buttons = [{ label: "OK", value: true, primary: true }]) {
  return new Promise((resolve) => {
    const d = h("dialog", { class: "dialog" },
      h("form", { method: "dialog" },
        h("h2", null, title),
        typeof body === "string" ? h("p", { class: "muted" }, body) : body,
        h("div", { class: "toolbar end" }, buttons.map((b) => h("button", { class: `btn${b.primary ? " primary" : ""}${b.danger ? " danger" : ""}`, value: String(b.value) }, b.label)))));
    // Enter in a text field means the main button, not the first one (often Cancel).
    d.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || e.defaultPrevented || !(e.target instanceof HTMLInputElement) || e.target.type === "checkbox") return;
      const main = d.querySelector(".btn.primary");
      if (main) { e.preventDefault(); main.click(); }
    });
    d.addEventListener("close", () => {
      const pick = buttons.find((b) => String(b.value) === d.returnValue);
      d.remove();
      resolve(pick ? pick.value : null);
    });
    document.body.append(d);
    d.showModal();
  });
}

export function menuButton(button, buildMenu) {
  const wrap = h("div", { class: "menu-wrap" }, button);
  let menu = null;
  const opts = { signal: page.life.signal };
  const close = () => { if (menu) { menu.remove(); menu = null; button.setAttribute("aria-expanded", "false"); } };
  button.setAttribute("aria-expanded", "false");
  button.addEventListener("click", (e) => {
    e.stopPropagation();
    e.preventDefault();
    if (menu) return close();
    document.dispatchEvent(new Event("byt:close-menus"));
    menu = buildMenu(close);
    wrap.append(menu);
    button.setAttribute("aria-expanded", "true");
    const r = menu.getBoundingClientRect();
    if (r.right > innerWidth - 8) menu.classList.add("left");
    if (r.bottom > innerHeight - 8 && r.height < r.top) menu.classList.add("up");
  });
  document.addEventListener("byt:close-menus", close, opts);
  document.addEventListener("click", (e) => { if (menu && !e.composedPath().includes(wrap)) close(); }, opts);
  document.addEventListener("keydown", (e) => { if (e.key === "Escape") close(); }, opts);
  return wrap;
}

/**
 * Lets the children of `list` matching `selector` be dragged into a new
 * order. Mouse: drag after a small move. Touch: hold, then drag.
 * Children without `data-key` stay put. Calls onDrop(keys) when done.
 */
export function sortable(list, selector, onDrop) {
  let drag = null;
  let droppedAt = 0;
  // The click that ends a drag isn't a click.
  list.addEventListener("click", (e) => { if (Date.now() - droppedAt < 300) { e.preventDefault(); e.stopPropagation(); } }, { capture: true });
  list.addEventListener("pointerdown", (e) => {
    const item = e.target.closest(selector);
    if (!item || !list.contains(item) || !item.dataset.key || e.button !== 0) return;
    const fromHandle = Boolean(e.target.closest(".grip"));
    drag = { item, x: e.clientX, y: e.clientY, id: e.pointerId, active: false, touch: e.pointerType !== "mouse" };
    if (drag.touch && !fromHandle) drag.timer = setTimeout(() => begin(), 400);
    else if (fromHandle) begin();
  });
  function begin() {
    if (!drag) return;
    drag.active = true;
    drag.item.classList.add("dragging");
    list.classList.add("sorting");
    try { list.setPointerCapture(drag.id); } catch { /* fine */ }
    navigator.vibrate?.(10);
  }
  list.addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    if (!drag.active) {
      const moved = Math.hypot(e.clientX - drag.x, e.clientY - drag.y);
      if (drag.touch) { if (moved > 8) { clearTimeout(drag.timer); drag = null; } return; }
      if (moved < 6) return;
      begin();
    }
    e.preventDefault();
    const siblings = [...list.querySelectorAll(selector)].filter((el) => el !== drag.item && el.dataset.key && el.parentElement === drag.item.parentElement);
    const after = siblings.find((el) => { const r = el.getBoundingClientRect(); return e.clientY < r.top + r.height / 2; });
    if (after) after.before(drag.item);
    else if (siblings.length) siblings.at(-1).after(drag.item);
  });
  const end = (e) => {
    if (!drag || (e && e.pointerId !== drag.id)) return;
    clearTimeout(drag.timer);
    const was = drag;
    drag = null;
    if (!was.active) return;
    was.item.classList.remove("dragging");
    list.classList.remove("sorting");
    droppedAt = Date.now();
    onDrop([...was.item.parentElement.querySelectorAll(selector)].map((el) => el.dataset.key).filter(Boolean));
  };
  list.addEventListener("pointerup", end);
  list.addEventListener("pointercancel", end);
  list.addEventListener("dragstart", (e) => e.preventDefault());
  list.addEventListener("contextmenu", (e) => { if (drag?.active) e.preventDefault(); });
}

/** Typing into a field shouldn't trigger page shortcuts. */
export const typing = (e) => e.target instanceof Element && e.target.closest("input, textarea, select, [contenteditable]") !== null;
