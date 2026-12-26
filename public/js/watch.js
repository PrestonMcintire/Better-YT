/* The video page: player, actions, description, comments, queue and Up next. */
import { h, icon, api, app, busy, every, duration, timeAgo, toast, chips, onPageEnd } from "./ui.js";

const compact = new Intl.NumberFormat(undefined, { notation: "compact", maximumFractionDigits: 1 });
const plural = (n, word) => `${compact.format(n)} ${word}${n === 1 ? "" : "s"}`;
import { videoCard, videoMenu, saveDialog, channelChip } from "./cards.js";
import { createPlayer } from "./player.js";
import { playQueue, queuePanel } from "./playqueue.js";
import { subscribeButton } from "./pages.js";
import { clipEditor } from "./clips.js";

export async function watchView(id) {
  const [data, saved] = await Promise.all([
    api("GET", `/api/watch/${encodeURIComponent(id)}`),
    api("GET", `/api/videos/${encodeURIComponent(id)}/saved`),
  ]);
  const v = data.video;
  document.title = `${v.title} · Better-YT`;
  const inQueue = playQueue.at(v.id);
  const prefs = app.prefs;
  // "?t=83" starts there (from a clip's "Full video" link).
  const t = Number(new URLSearchParams(location.search).get("t"));
  const askedAt = Number.isFinite(t) && t > 0 ? t : null;

  // ---- the stage: the player (downloaded, or streamed through Invidious), or a way to get the video ----
  const next = () => (inQueue ? playQueue.next() : null);
  const prev = () => (inQueue ? playQueue.prev() : null);
  async function makePlayer(src) {
    const { segments } = await api("GET", `/api/videos/${v.id}/segments`).catch(() => ({ segments: [] }));
    return createPlayer({
      src,
      poster: v.thumb,
      startAt: askedAt ?? (data.progress && !data.progress.completed ? data.progress.position : 0),
      segments,
      sbModes: prefs.sponsorblock,
      hasPrev: Boolean(prev()),
      hasNext: Boolean(next()) || data.upNext.length > 0,
      onPrev: () => app.go(`/watch/${prev().id}`),
      onNext: () => app.go(`/watch/${(next() || data.upNext[0]).id}`),
      onProgress: (position, dur) => api("POST", `/api/videos/${v.id}/progress`, { position, duration: dur }).catch(() => {}),
      onEnded: () => {
        const n = next();
        if (n && !clipSlot.firstChild) return app.go(`/watch/${n.id}`);
        // Not while making a clip: the video ending is part of choosing the end.
        if (prefs.autoplay && data.upNext[0] && !clipSlot.firstChild) countdown(data.upNext[0]);
      },
    });
  }
  let stage;
  let streamBar = null;
  const clipSlot = h("div");
  let libraryPlayer = null;
  if (v.inLibrary) {
    libraryPlayer = await makePlayer(`/media/video/${v.id}`);
    stage = libraryPlayer.el;
  } else {
    const live = v.queue === "waiting" || v.queue === "downloading" ? { available: false } : await api("GET", `/api/stream/${v.id}`).catch(() => ({ available: false }));
    if (live.available) {
      const f = live.formats[0];
      const player = await makePlayer(`/media/stream/${v.id}?itag=${encodeURIComponent(f.itag)}`);
      stage = player.el;
      // If Invidious can't deliver it after all, offer the download instead.
      player.video.addEventListener("error", () => {
        if (!stage.isConnected) return;
        const fallback = notSavedStage(v, "Streaming didn’t work for this video.");
        stage.replaceWith(fallback);
        stage = fallback;
        streamBar?.remove();
      }, { once: true });
      const keep = app.account.role === "guest" ? null : h("button", { class: "btn pill" }, icon("download", 18), "Download");
      keep?.addEventListener("click", async () => {
        try {
          const r = await api("POST", "/api/downloads", { items: [{ id: v.id, title: v.title }], storage: "keep" });
          keep.disabled = true;
          keep.replaceChildren(icon("check", 18), r.added ? "Downloading" : "Already queued");
        } catch (err) { toast(err.message); }
      });
      streamBar = h("div", { class: "stream-bar" }, h("span", { class: "mono" }, `Streaming through Invidious${f.label ? ` · ${f.label}` : ""}. Not saved on your server.`), h("span", { class: "spacer" }), keep);
    } else {
      stage = notSavedStage(v);
    }
  }

  // ---- autoplay countdown ----
  function countdown(nextVideo) {
    let left = 5;
    const label = h("span");
    const cancel = h("button", { class: "btn" }, "Cancel");
    const playNow = h("a", { class: "btn primary", href: `/watch/${nextVideo.id}` }, "Play now");
    const box = h("div", { class: "pl-up-next" }, h("span", { class: "mono" }, "Up next"), h("strong", null, nextVideo.title), label, h("div", { class: "toolbar" }, cancel, playNow));
    const draw = () => { label.textContent = `Playing in ${left}…`; };
    draw();
    const t = setInterval(() => { if (document.querySelector("dialog[open]")) return; left--; draw(); if (left <= 0) { clearInterval(t); app.go(`/watch/${nextVideo.id}`); } }, 1000);
    onPageEnd(() => clearInterval(t));
    cancel.addEventListener("click", () => { clearInterval(t); box.remove(); });
    stage.append(box);
  }

  // ---- actions under the video ----
  const like = h("button", { class: `btn pill${saved.liked ? " on" : ""}`, "aria-pressed": String(saved.liked) }, icon("liked", 18), saved.liked ? "Liked" : "Like");
  like.addEventListener("click", async () => {
    const on = like.getAttribute("aria-pressed") !== "true";
    try {
      if (on) await api("POST", "/api/lists/liked/items", v);
      else await api("DELETE", `/api/lists/liked/items/${v.id}`);
      like.setAttribute("aria-pressed", String(on));
      like.classList.toggle("on", on);
      like.replaceChildren(icon("liked", 18), on ? "Liked" : "Like");
    } catch (err) { toast(err.message); }
  });
  const later = h("button", { class: `btn pill${saved.later ? " on" : ""}`, "aria-pressed": String(saved.later) }, icon("later", 18), saved.later ? "In Watch later" : "Watch later");
  later.addEventListener("click", async () => {
    const on = later.getAttribute("aria-pressed") !== "true";
    try {
      if (on) {
        const r = await api("POST", "/api/lists/later/items", v);
        if (r.queued) toast("Saved · downloading it so it’s kept");
      } else await api("DELETE", `/api/lists/later/items/${v.id}`);
      later.setAttribute("aria-pressed", String(on));
      later.classList.toggle("on", on);
      later.replaceChildren(icon("later", 18), on ? "In Watch later" : "Watch later");
    } catch (err) { toast(err.message); }
  });
  // Save keeps the video in your Saved list (downloading it if needed); playlists are in the ⋯ menu.
  const save = h("button", { class: `btn pill${saved.saved ? " on" : ""}`, "aria-pressed": String(saved.saved) }, icon("save", 18), saved.saved ? "Saved" : "Save");
  save.addEventListener("click", async () => {
    const on = save.getAttribute("aria-pressed") !== "true";
    try {
      if (on) {
        const r = await api("POST", "/api/lists/saved/items", v);
        toast(r.queued ? "Saved · downloading it so it’s kept" : "Saved", { label: "Add to playlist", run: () => saveDialog(v) });
      } else await api("DELETE", `/api/lists/saved/items/${v.id}`);
      save.setAttribute("aria-pressed", String(on));
      save.classList.toggle("on", on);
      save.replaceChildren(icon("save", 18), on ? "Saved" : "Save");
    } catch (err) { toast(err.message); }
  });
  // Clips are cut from the file on the server, so only saved videos have the button.
  const clip = libraryPlayer && app.account.role !== "guest" ? h("button", { class: "btn pill", "aria-expanded": "false" }, icon("clips", 18), "Clip") : null;
  clip?.addEventListener("click", () => {
    if (clipSlot.firstChild) { clipSlot.firstChild.querySelector(".clip-top .icon-btn").click(); return; }
    clip.setAttribute("aria-expanded", "true");
    clip.classList.add("on");
    clipSlot.replaceChildren(clipEditor(libraryPlayer, v, () => { clip.setAttribute("aria-expanded", "false"); clip.classList.remove("on"); }));
  });

  const ch = data.channel;
  const descSlot = h("div", { class: "desc-slot" });
  const drawDesc = (text) => descSlot.replaceChildren(text ? h("details", { class: "desc" }, h("summary", null, text.split("\n")[0].slice(0, 140) || "Description"), h("p", null, text)) : "");
  drawDesc(v.description);
  const stats = statsRow(v);
  // A video that isn't saved: look up its details (kept on the server for a day).
  if (!v.inLibrary && !v.looked) {
    api("GET", `/api/videos/${v.id}/preview`).then(({ video: info }) => {
      if (!descSlot.isConnected) return;
      Object.assign(v, { description: info.description, views: info.views, likes: info.likes, uploadDate: info.uploadDate });
      drawDesc(info.description);
      stats.refresh();
    }, () => {});
  }
  const comments = prefs.showComments ? commentsSection(v.id, v.inLibrary) : null;

  // ---- the side: queue, then Up next ----
  const queueSlot = h("div");
  const drawQueue = () => queueSlot.replaceChildren(queuePanel(v.id, drawQueue) || "");
  drawQueue();

  return h("div", { class: "watch-layout" },
    h("div", { class: "watch" }, stage, streamBar, clipSlot,
      h("h1", { class: "watch-title" }, v.title), stats.el,
      h("div", { class: "toolbar watch-actions" },
        ch ? channelChip(ch) : v.channel ? h("span", null, v.channel) : null, ch ? subscribeButton(ch) : null,
        h("span", { class: "spacer" }), h("span", { class: "watch-buttons" }, like, later, save, clip, videoMenu(v))),
      descSlot, comments),
    h("aside", { class: "up-next" }, queueSlot,
      h("h2", null, "Up next"),
      data.upNext.length ? data.upNext.map((x) => videoCard(x)) : h("p", { class: "muted" }, "Download more videos to see them here.")));
}

function notSavedStage(v, why = "") {
  const note = h("p", { class: "muted" });
  const error = h("p", { class: "error", role: "alert" });
  const btn = h("button", { class: "btn primary" }, "Download and play");
  const poll = () => api("GET", `/api/watch/${v.id}`).then((d) => {
    if (d.video.inLibrary) return app.go(`/watch/${v.id}`, { replace: true });
    note.textContent = d.video.queue === "downloading" ? "Downloading… it will start playing here." : d.video.queue === "waiting" ? "Waiting in the queue…" : d.video.queue === "failed" ? "The download failed. See the queue for details." : "";
  }).catch(() => {});
  btn.addEventListener("click", () => busy(btn, error, async () => {
    await api("POST", `/api/watch/${v.id}/fetch`, {});
    btn.hidden = true;
    poll();
    every(2000, poll);
  }));
  if (app.account.role === "guest") { btn.hidden = true; note.textContent = "Ask someone who can download to add it."; }
  if (v.queue === "waiting" || v.queue === "downloading") { btn.hidden = true; poll(); every(2000, poll); }
  return h("div", { class: "player not-saved" }, v.thumb ? h("img", { src: v.thumb, alt: "" }) : null,
    h("div", { class: "not-saved-body" }, h("strong", null, "Not on your server yet"), why ? h("span", { class: "muted" }, why) : null, btn, note, error));
}

/** Views and upload date, then likes and (for people who turned them on) estimated dislikes. */
function statsRow(v) {
  const left = h("span", { class: "watch-stats-text" });
  const votes = h("span", { class: "votes" });
  const el = h("div", { class: "watch-stats" }, left, votes);
  let counts = { views: v.views ?? null, likes: v.likes ?? null, dislikes: null };
  const day = (d) => {
    const m = /^(\d{4})-?(\d{2})-?(\d{2})$/.exec(d || "");
    return m ? new Date(`${m[1]}-${m[2]}-${m[3]}T12:00:00`).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : null;
  };
  function draw() {
    left.textContent = [counts.views != null ? plural(counts.views, "view") : null, day(v.uploadDate)].filter(Boolean).join(" · ");
    const bits = [];
    if (counts.likes != null) bits.push(h("span", { class: "vote", title: `${counts.likes.toLocaleString()} likes on YouTube` }, icon("liked", 16), compact.format(counts.likes)));
    if (counts.dislikes != null) {
      bits.push(h("span", { class: "vote", title: `About ${counts.dislikes.toLocaleString()} dislikes, estimated by Return YouTube Dislike` }, h("span", { class: "flip" }, icon("liked", 16)), compact.format(counts.dislikes)));
      const total = (counts.likes || 0) + counts.dislikes;
      if (total > 0) {
        const fill = h("span");
        fill.style.width = `${((counts.likes || 0) / total) * 100}%`;
        bits.push(h("span", { class: "vote-bar", "aria-hidden": "true" }, fill));
      }
    }
    votes.replaceChildren(...bits);
    el.hidden = !left.textContent && !bits.length;
  }
  function refresh() {
    api("GET", `/api/videos/${v.id}/votes`).then((r) => {
      counts = { views: r.views ?? v.views ?? null, likes: r.likes ?? v.likes ?? null, dislikes: r.dislikes };
      draw();
    }, () => {});
  }
  draw();
  refresh();
  return { el, refresh };
}

function commentsSection(id, inLibrary) {
  let sort = "Top";
  let offset = 0;
  const list = h("div", { class: "comments-list" });
  const head = h("div", { class: "section-head" });
  const more = h("button", { class: "btn", hidden: true }, "Show more comments");
  const section = h("section", { class: "comments", "aria-label": "Comments" }, head, list, more);

  const comment = (c) => h("div", { class: `comment${c.pinned ? " pinned" : ""}` },
    h("div", { class: "comment-meta" },
      h("strong", { class: c.byUploader ? "by-uploader" : null }, c.author),
      c.time ? h("span", { class: "mono" }, timeAgo(c.time)) : null,
      c.pinned ? h("span", { class: "mono" }, "Pinned") : null),
    h("p", null, c.text),
    h("div", { class: "comment-meta mono" }, c.likes ? h("span", null, `${c.likes.toLocaleString()} like${c.likes === 1 ? "" : "s"}`) : null, c.hearted ? h("span", null, "♥ by the creator") : null));

  async function load(reset) {
    if (reset) { offset = 0; list.replaceChildren(); }
    const r = await api("GET", `/api/videos/${id}/comments?sort=${sort === "Newest" ? "new" : "top"}&offset=${offset}`);
    if (!r.saved && !r.fetched) {
      if (inLibrary) { section.hidden = true; return; }
      const get = h("button", { class: "btn" }, "Load comments from YouTube");
      const note = h("span", { class: "muted" });
      const error = h("p", { class: "error", role: "alert" });
      get.addEventListener("click", () => busy(get, error, async () => {
        note.textContent = "This can take a minute on popular videos…";
        try {
          await api("POST", `/api/videos/${id}/comments/fetch`, {});
        } finally { note.textContent = ""; }
        await load(true);
      }));
      head.replaceChildren(h("h2", null, "Comments"));
      list.replaceChildren(h("div", { class: "toolbar" }, get, note), error);
      return;
    }
    head.replaceChildren(...[h("h2", null, `Comments · ${r.total.toLocaleString()}`), chips(["Top", "Newest"], sort, (s) => { sort = s; load(true); }, "Sort comments"),
      r.fetched ? h("span", { class: "muted small-note" }, "Top comments from YouTube. Removed after a day unless the video is downloaded.") : null].filter(Boolean));
    if (!offset) list.replaceChildren();
    for (const t of r.threads) {
      const replies = t.replies.length ? h("details", { class: "replies" }, h("summary", null, `${t.replies.length} repl${t.replies.length > 1 ? "ies" : "y"}`), t.replies.map(comment)) : null;
      list.append(h("div", { class: "thread" }, comment(t), replies));
    }
    offset += r.threads.length;
    more.hidden = !r.more;
  }
  more.addEventListener("click", () => load(false));
  load(true).catch(() => { section.hidden = true; });
  return section;
}
