/* The play queue: what plays next, like YouTube's. Kept for this browser tab. */
import { h, icon, api, app, toast, duration, dialog, sortable } from "./ui.js";

const KEY = "byt.playqueue";
const slim = (v) => ({ id: v.id, title: v.title, channel: v.channel || null, duration: v.duration || null, thumb: v.thumb || null });

function load() {
  try { return JSON.parse(sessionStorage.getItem(KEY)) || null; } catch { return null; }
}
let q = load();
const save = () => (q && q.items.length ? sessionStorage.setItem(KEY, JSON.stringify(q)) : (sessionStorage.removeItem(KEY), (q = null)));

export const playQueue = {
  get: () => q,
  /** Starts a new queue from a list, at `index`. */
  start(items, { index = 0, name = "Queue", listId = null, shuffle = false } = {}) {
    let list = items.map(slim);
    if (shuffle) list = shuffled(list);
    q = { items: list, index: shuffle ? 0 : index, name, listId, loop: false };
    save();
    return q.items[q.index];
  },
  add(v) {
    if (!q) q = { items: [], index: -1, name: "Queue", listId: null, loop: false };
    if (q.items.some((x) => x.id === v.id)) return toast("Already in the queue");
    q.items.push(slim(v));
    save();
    toast(`Added to queue · ${q.items.length} video${q.items.length > 1 ? "s" : ""}`);
  },
  playNext(v) {
    if (!q) q = { items: [], index: -1, name: "Queue", listId: null, loop: false };
    q.items = q.items.filter((x) => x.id !== v.id);
    q.items.splice(q.index + 1, 0, slim(v));
    save();
    toast("Plays next");
  },
  /** Marks `id` as playing if it's in the queue; returns whether it is. */
  at(id) {
    if (!q) return false;
    const i = q.items.findIndex((x) => x.id === id);
    if (i < 0) return false;
    q.index = i;
    save();
    return true;
  },
  next() {
    if (!q) return null;
    if (q.index + 1 < q.items.length) return q.items[q.index + 1];
    return q.loop && q.items.length ? q.items[0] : null;
  },
  prev: () => (q && q.index > 0 ? q.items[q.index - 1] : null),
  clear() { q = null; save(); },
};

function shuffled(list) {
  const a = [...list];
  for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; }
  return a;
}

/** The panel beside the player. `onChange` redraws it. */
export function queuePanel(currentId, onChange) {
  if (!q) return null;
  const inQueue = q.items.some((x) => x.id === currentId);
  const list = h("ol", { class: "pq-list" }, q.items.map((v, i) =>
    h("li", { class: `pq-item${v.id === currentId ? " current" : ""}`, "data-key": v.id },
      h("span", { class: "pq-num mono" }, v.id === currentId ? "▶" : String(i + 1)),
      h("a", { class: "pq-link", href: `/watch/${v.id}` },
        h("span", { class: "pq-thumb" }, v.thumb ? h("img", { src: v.thumb, alt: "", loading: "lazy" }) : null, v.duration ? h("span", { class: "time" }, duration(v.duration)) : null),
        h("span", { class: "pq-text" }, h("span", { class: "pq-title" }, v.title), h("span", { class: "mono" }, v.channel || ""))),
      h("button", { class: "icon-btn small", "aria-label": `Remove ${v.title} from the queue`, onClick: () => {
        q.items.splice(i, 1);
        if (i < q.index) q.index--;
        save();
        onChange();
      } }, icon("close", 16)))));
  sortable(list, ".pq-item", (keys) => {
    const byId = new Map(q.items.map((v) => [v.id, v]));
    const cur = q.items[q.index]?.id;
    q.items = keys.map((k) => byId.get(k)).filter(Boolean);
    q.index = Math.max(0, q.items.findIndex((v) => v.id === cur));
    save();
    onChange();
  });
  const pos = inQueue ? `${q.index + 1} / ${q.items.length}` : `${q.items.length} videos`;
  const loop = h("button", { class: `icon-btn small${q.loop ? " on" : ""}`, "aria-pressed": String(q.loop), "aria-label": "Loop the queue", title: "Loop", onClick: () => { q.loop = !q.loop; save(); onChange(); } }, icon("loop", 18));
  const shuffle = h("button", { class: "icon-btn small", "aria-label": "Shuffle the rest", title: "Shuffle", onClick: () => {
    const head = q.items.slice(0, q.index + 1);
    q.items = [...head, ...shuffled(q.items.slice(q.index + 1))];
    save();
    onChange();
  } }, icon("shuffle", 18));
  const saveBtn = h("button", { class: "icon-btn small", "aria-label": "Save the queue as a playlist", title: "Save as playlist", onClick: async () => {
    const input = h("input", { class: "input", value: q.name === "Queue" ? "" : q.name, placeholder: "Playlist name", "aria-label": "Playlist name", autofocus: true });
    const ok = await dialog("Save as playlist", h("label", { class: "field" }, "Name", input), [{ label: "Cancel", value: false }, { label: "Save", value: true, primary: true }]);
    if (!ok) return;
    try {
      const r = await api("POST", "/api/lists", { name: input.value || "My queue", items: q.items });
      toast(`Saved “${r.list.name}”`, { label: "Open", run: () => app.go(`/playlist/${r.list.id}`) });
    } catch (err) { toast(err.message); }
  } }, icon("save", 18));
  const close = h("button", { class: "icon-btn small", "aria-label": "Clear the queue", title: "Clear", onClick: () => { playQueue.clear(); onChange(); } }, icon("close", 18));
  return h("section", { class: "pq", "aria-label": "Play queue" },
    h("div", { class: "pq-head" }, h("div", null, h("strong", null, q.name), h("div", { class: "mono" }, pos)), h("span", { class: "spacer" }), loop, shuffle, saveBtn, close),
    list);
}
