/* Video cards, their ⋯ menu, and the Save dialog. */
import { h, icon, api, app, duration, menuButton, toast, dialog } from "./ui.js";
import { playQueue } from "./playqueue.js";

export function videoCard(v, { current = false, menu = true, extra = null, reason = false } = {}) {
  const p = v.progress && !v.progress.completed && v.progress.duration ? Math.min(100, (v.progress.position / v.progress.duration) * 100) : null;
  const fill = p != null ? h("span", { class: "watched" }) : null;
  if (fill) fill.style.width = `${p}%`;
  const thumb = h("span", { class: "thumb" }, v.thumb ? h("img", { src: v.thumb, alt: "", loading: "lazy" }) : null,
    v.duration ? h("span", { class: "time" }, duration(v.duration)) : null, fill);
  const status = v.recommended ? null : v.inLibrary === false ? (v.queue === "downloading" ? "Downloading" : v.queue === "waiting" ? "Queued" : "Not downloaded") : null;
  const meta = [v.channel, status, v.progress?.completed ? "Watched" : null].filter(Boolean).join(" · ");
  // Recommended videos that aren't on the server get a small grey tag; downloaded ones none.
  const tag = v.recommended && v.inLibrary === false ? h("span", { class: "rec-tag" }, "Recommended") : null;
  const link = h("a", { class: "card-link", href: `/watch/${v.id}`, "aria-current": current ? "true" : null, title: v.reason || null }, thumb,
    h("span", { class: "card-title" }, v.title), h("span", { class: "mono" }, meta, tag),
    reason && v.reason ? h("span", { class: "rec-reason" }, v.reason) : null);
  return h("div", { class: `card-v${current ? " current" : ""}` }, link, menu ? videoMenu(v, extra) : null);
}

/** The ⋯ menu on every video. `extra` adds items, such as Remove from this list. */
export function videoMenu(v, extra = null) {
  const btn = h("button", { class: "icon-btn small card-more", "aria-label": `More for ${v.title}` }, icon("more", 18));
  return menuButton(btn, (close) => {
    const item = (label, ic, run) => h("button", { role: "menuitem", onClick: async () => { close(); try { await run(); } catch (err) { toast(err.message); } } }, icon(ic, 18), label);
    return h("div", { class: "menu", role: "menu" },
      item("Add to queue", "queue", () => playQueue.add(v)),
      item("Play next", "next", () => playQueue.playNext(v)),
      item("Save to Watch later", "later", async () => {
        const r = await api("POST", "/api/lists/later/items", v);
        toast(r.queued ? "Saved to Watch later · downloading it" : "Saved to Watch later");
      }),
      item("Save", "save", async () => {
        const r = await api("POST", "/api/lists/saved/items", v);
        toast(r.queued ? "Saved · downloading it so it’s kept" : "Saved");
      }),
      item("Save to playlist…", "playlists", () => saveDialog(v)),
      v.inLibrary !== false ? h("a", { role: "menuitem", href: `/media/video/${v.id}?download=1`, download: "", onClick: close }, icon("download", 18), "Download file") : null,
      extra ? extra(item) : null,
      v.inLibrary !== false && app.account.role === "admin" ? item("Delete from server", "trash", () => deleteVideo(v)) : null);
  });
}

/** Admins: delete a video and its files from the server. */
async function deleteVideo(v) {
  if (!(await dialog("Delete from the server?", `“${v.title}” and its files are deleted for everyone. It stays in people’s lists and can be downloaded again.`,
    [{ label: "Cancel", value: false }, { label: "Delete", value: true, primary: true, danger: true }]))) return;
  try {
    await api("DELETE", `/api/videos/${v.id}`);
  } catch (err) {
    if (err.status !== 409) throw err;
    // Liked or saved by someone: say so, and only go on if the admin is sure.
    if (!(await dialog("This video is saved", `${err.message} Liked and saved videos are never deleted automatically. Delete it anyway?`,
      [{ label: "Keep it", value: false }, { label: "Delete anyway", value: true, primary: true, danger: true }]))) return;
    await api("DELETE", `/api/videos/${v.id}?saved=delete`);
  }
  toast("Deleted from the server");
  app.go(location.pathname === `/watch/${v.id}` ? "/" : location.pathname + location.search, { replace: true });
}

/** Choose which lists a video is in. */
export async function saveDialog(v) {
  const [{ lists }, saved] = await Promise.all([api("GET", "/api/lists"), api("GET", `/api/videos/${v.id}/saved`)]);
  const row = (id, name, on) => {
    const box = h("input", { type: "checkbox", checked: on });
    box.addEventListener("change", async () => {
      try {
        if (box.checked) await api("POST", `/api/lists/${id}/items`, v);
        else await api("DELETE", `/api/lists/${id}/items/${v.id}`);
      } catch (err) { box.checked = !box.checked; toast(err.message); }
    });
    return h("label", { class: "check-row" }, box, h("span", null, name));
  };
  const box = h("div", { class: "check-list" },
    row("saved", "Saved", saved.saved),
    row("later", "Watch later", saved.later),
    lists.map((l) => row(l.id, l.name, saved.playlists.includes(l.id))));
  const name = h("input", { class: "input", placeholder: "New playlist name", "aria-label": "New playlist name" });
  const create = h("button", { class: "btn", type: "button", onClick: async () => {
    if (!name.value.trim()) return name.focus();
    try {
      const r = await api("POST", "/api/lists", { name: name.value, items: [v] });
      box.append(row(r.list.id, r.list.name, true));
      name.value = "";
    } catch (err) { toast(err.message); }
  } }, icon("plus", 18), "Create");
  name.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); create.click(); } });
  await dialog("Save to…", h("div", { class: "save-dialog" }, box, h("div", { class: "toolbar" }, name, create)), [{ label: "Done", value: true, primary: true }]);
  app.refreshSidebar();
}

export function channelChip(ch) {
  const initial = h("span", { class: "avatar-sm" }, ch.avatar ? h("img", { src: ch.avatar, alt: "" }) : (ch.name || "?")[0].toUpperCase());
  return h("a", { class: "channel-chip", href: `/channel/${ch.id}` }, initial, h("span", null, ch.name));
}
