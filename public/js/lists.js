/* Saved, Watch later, Liked, Playlists and a single playlist. */
import { h, icon, api, app, emptyState, toast, dialog, duration, sortable } from "./ui.js";
import { videoMenu } from "./cards.js";
import { playQueue } from "./playqueue.js";

const EMPTY = {
  later: ["Nothing saved for later", "Use Watch later on a video. Videos here are kept: cleanup never deletes them, and ones that aren’t downloaded yet are downloaded for you."],
  liked: ["No liked videos yet", "Press Like under a video and it appears here."],
  saved: ["Nothing saved yet", "Press Save under a video, or Save in its ⋯ menu. Saved videos are kept: cleanup never deletes them, and ones that aren’t downloaded yet are downloaded for you."],
  playlist: ["This playlist is empty", "Use Save on a video, or “Save to playlist…” in a video’s ⋯ menu."],
};

export const laterView = () => listView("later");
export const likedView = () => listView("liked");
export const savedView = () => listView("saved");
export const playlistView = (id) => listView(id);

async function listView(key) {
  const { list, items } = await api("GET", `/api/lists/${key}`);
  const editable = list.kind === "playlist";
  if (editable) document.title = `${list.name} · Better-YT`;

  const play = (shuffle) => {
    const first = playQueue.start(items, { name: list.name, listId: list.id, shuffle });
    if (first) app.go(`/watch/${first.id}`);
  };
  const total = items.reduce((n, v) => n + (v.duration || 0), 0);
  const removeFrom = (v) => async () => {
    await api("DELETE", `/api/lists/${list.id}/items/${v.id}`);
    app.go(location.pathname, { replace: true });
    toast(`Removed from ${list.name}`, { label: "Undo", run: () => api("POST", `/api/lists/${list.id}/items`, v).then(() => app.go(location.pathname, { replace: true })) });
  };

  const rows = h("ol", { class: "list-rows" }, items.map((v, i) => h("li", { class: "list-row", "data-key": v.id },
    h("span", { class: "grip", "aria-hidden": "true" }, icon("grip", 18)),
    h("span", { class: "mono num" }, String(i + 1)),
    h("a", { class: "list-link", href: `/watch/${v.id}`, onClick: (e) => {
      e.preventDefault();
      playQueue.start(items, { index: items.indexOf(v), name: list.name, listId: list.id });
      app.go(`/watch/${v.id}`);
    } },
      h("span", { class: "thumb" }, h("img", { src: v.thumb, alt: "", loading: "lazy" }), v.duration ? h("span", { class: "time" }, duration(v.duration)) : null),
      h("span", { class: "list-text" }, h("span", { class: "card-title" }, v.title),
        h("span", { class: "mono" }, [v.channel, v.inLibrary ? null : v.queue === "downloading" ? "Downloading" : v.queue === "waiting" ? "Queued" : "Not downloaded", v.progress?.completed ? "Watched" : null].filter(Boolean).join(" · ")))),
    videoMenu(v, (item) => item(`Remove from ${list.name}`, "close", removeFrom(v))))));
  sortable(rows, ".list-row", async (keys) => {
    const byId = new Map(items.map((v) => [v.id, v]));
    items.splice(0, items.length, ...keys.map((k) => byId.get(k)).filter(Boolean));
    try { await api("POST", `/api/lists/${list.id}/order`, { ids: keys }); } catch (err) { toast(err.message); }
    rows.querySelectorAll(".num").forEach((n, i) => { n.textContent = String(i + 1); });
  });

  const rename = editable ? h("button", { class: "btn", onClick: async () => {
    const input = h("input", { class: "input", value: list.name, "aria-label": "Playlist name", autofocus: true });
    if (!(await dialog("Rename playlist", h("label", { class: "field" }, "Name", input), [{ label: "Cancel", value: false }, { label: "Rename", value: true, primary: true }]))) return;
    try { await api("PUT", `/api/lists/${list.id}`, { name: input.value }); app.go(location.pathname, { replace: true }); app.refreshSidebar(); } catch (err) { toast(err.message); }
  } }, "Rename") : null;
  const remove = editable ? h("button", { class: "btn", onClick: async () => {
    if (!(await dialog(`Delete “${list.name}”?`, "The videos stay on the server; only the list is deleted.", [{ label: "Cancel", value: false }, { label: "Delete", value: true, primary: true, danger: true }]))) return;
    await api("DELETE", `/api/lists/${list.id}`);
    app.go("/playlists");
  } }, "Delete") : null;

  const head = h("div", { class: "list-head" },
    items[0] ? h("img", { class: "list-cover", src: items[0].thumb, alt: "" }) : null,
    h("div", { class: "list-info" },
      editable ? h("h1", null, list.name) : null,
      h("span", { class: "mono" }, `${items.length} video${items.length === 1 ? "" : "s"}${total ? ` · ${duration(total)}` : ""}${list.sourceId ? " · saved from YouTube" : ""}`),
      h("div", { class: "toolbar" },
        items.length ? h("button", { class: "btn primary", onClick: () => play(false) }, icon("play", 18), "Play all") : null,
        items.length > 1 ? h("button", { class: "btn", onClick: () => play(true) }, icon("shuffle", 18), "Shuffle") : null,
        rename, remove)));
  if (!items.length) return h("div", null, editable ? head : null, emptyState(...EMPTY[list.kind]));
  return h("div", { class: "list-page" }, head, h("p", { class: "mono hint" }, "Drag the dots to reorder."), rows);
}

export async function playlistsView() {
  const { lists } = await api("GET", "/api/lists");
  const create = h("button", { class: "btn primary", onClick: async () => {
    const input = h("input", { class: "input", placeholder: "Playlist name", "aria-label": "Playlist name", autofocus: true });
    if (!(await dialog("New playlist", h("label", { class: "field" }, "Name", input), [{ label: "Cancel", value: false }, { label: "Create", value: true, primary: true }]))) return;
    try {
      const r = await api("POST", "/api/lists", { name: input.value });
      app.go(`/playlist/${r.list.id}`);
    } catch (err) { toast(err.message); }
  } }, icon("plus", 18), "New playlist");
  const hint = h("p", { class: "muted" }, "To save a playlist from YouTube, paste its link into the search box.");
  if (!lists.length) return h("div", null, h("div", { class: "toolbar" }, create), emptyState("No playlists yet", "Make one here, or save videos to one from their ⋯ menu."), hint);
  return h("div", { class: "home" }, h("div", { class: "toolbar" }, create), hint,
    h("div", { class: "grid" }, lists.map((l) => h("a", { class: "card-link playlist-card", href: `/playlist/${l.id}` },
      h("span", { class: "thumb" }, l.thumb ? h("img", { src: l.thumb, alt: "", loading: "lazy" }) : null, h("span", { class: "time" }, `${l.count} video${l.count === 1 ? "" : "s"}`)),
      h("span", { class: "card-title" }, l.name),
      h("span", { class: "mono" }, l.sourceId ? "Saved from YouTube" : "Playlist")))));
}
