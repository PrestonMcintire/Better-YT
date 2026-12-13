/* Clips: the editor under the player, clip cards, the Clips page and a clip's own page. */
import { h, icon, api, app, busy, every, duration, emptyState, chips, toast, dialog, timeAgo, typing, page, onPageEnd } from "./ui.js";
import { createPlayer } from "./player.js";
import { channelChip } from "./cards.js";

/** 83.42 → "1:23.4" */
const exact = (t) => {
  const tenths = Math.round(t * 10);
  const s = Math.floor(tenths / 10);
  return `${duration(s)}.${tenths % 10}`;
};

const canClip = () => app.account && app.account.role !== "guest";

/**
 * The clip editor for a video on the server: pick a start and end (I / O
 * keys, dragging the handles, or ±1 s), preview it on a loop, name it, save.
 */
export function clipEditor(player, v, onClose) {
  const video = player.video;
  let max = 90;
  let start = 0;
  let end = 0;
  let previewing = false;
  let win = [0, 1];
  const total = () => (Number.isFinite(video.duration) && video.duration > 0 ? video.duration : v.duration || 0);

  const range = h("span", { class: "clip-range" });
  const head = h("span", { class: "clip-head" });
  const startHandle = h("span", { class: "clip-handle", role: "slider", tabindex: 0, "aria-label": "Clip start" });
  const endHandle = h("span", { class: "clip-handle", role: "slider", tabindex: 0, "aria-label": "Clip end" });
  const track = h("div", { class: "clip-track" }, range, head, startHandle, endHandle);
  const winFrom = h("span", { class: "mono" });
  const winTo = h("span", { class: "mono" });
  const startLabel = h("span", { class: "clip-time mono" });
  const endLabel = h("span", { class: "clip-time mono" });
  const length = h("span", { class: "mono" });
  const title = h("input", { class: "input", type: "text", maxlength: 120, placeholder: `${v.title}`.slice(0, 120), "aria-label": "Clip title" });
  const previewBtn = h("button", { class: "btn", type: "button" }, icon("loop", 18), "Preview");
  const saveBtn = h("button", { class: "btn primary", type: "button" }, "Save clip");
  const error = h("p", { class: "error", role: "alert" });
  const status = h("div", { class: "clip-status" });
  const closeBtn = h("button", { class: "icon-btn", type: "button", "aria-label": "Close the clip editor", title: "Close" }, icon("close", 18));

  const nudge = (which, by) => h("button", { class: "btn slim", type: "button", "aria-label": `${which === "start" ? "Start" : "End"} ${by > 0 ? "one second later" : "one second earlier"}`, onClick: () => set(which, (which === "start" ? start : end) + by) }, by > 0 ? "+1s" : "−1s");
  const now = (which, key) => h("button", { class: "btn slim", type: "button", title: `Shortcut: ${key}`, onClick: () => set(which, video.currentTime, true) }, `Set to now (${key})`);

  const el = h("section", { class: "clip-editor", "aria-label": "Make a clip" },
    h("div", { class: "clip-top" }, h("h2", null, icon("clips", 18), "Make a clip"), h("span", { class: "spacer" }), length, closeBtn),
    track,
    h("div", { class: "clip-scale" }, winFrom, h("span", { class: "muted" }, "Drag the handles, or use the buttons while the video plays"), winTo),
    h("div", { class: "clip-ends" },
      h("div", { class: "clip-end" }, h("span", { class: "muted" }, "Start"), nudge("start", -1), startLabel, nudge("start", 1), now("start", "I")),
      h("div", { class: "clip-end" }, h("span", { class: "muted" }, "End"), nudge("end", -1), endLabel, nudge("end", 1), now("end", "O"))),
    h("div", { class: "clip-save" }, title, previewBtn, saveBtn),
    error, status);

  // The track shows a window around the clip, so a few seconds are easy to grab in a long video.
  function frame() {
    const d = total();
    const width = Math.min(d, Math.max(max * 3, 60, (end - start) * 2));
    let from = Math.max(0, (start + end) / 2 - width / 2);
    from = Math.min(from, Math.max(0, d - width));
    win = [from, from + width];
  }
  const pct = (t) => `${Math.max(0, Math.min(100, ((t - win[0]) / (win[1] - win[0] || 1)) * 100))}%`;

  function draw() {
    range.style.left = pct(start);
    range.style.width = `calc(${pct(end)} - ${pct(start)})`;
    startHandle.style.left = pct(start);
    endHandle.style.left = pct(end);
    head.style.left = pct(video.currentTime || 0);
    head.hidden = video.currentTime < win[0] || video.currentTime > win[1];
    startHandle.setAttribute("aria-valuetext", exact(start));
    endHandle.setAttribute("aria-valuetext", exact(end));
    winFrom.textContent = duration(win[0]);
    winTo.textContent = duration(win[1]);
    startLabel.textContent = exact(start);
    endLabel.textContent = exact(end);
    const len = end - start;
    length.textContent = `${exact(len)} of at most ${duration(max)}`;
    length.classList.toggle("error", len > max + 0.05 || len < 1);
  }

  /** Moves one end; the other follows if the clip would be too long or too short. */
  function set(which, t, reframe = false) {
    const d = total();
    t = Math.round(Math.max(0, Math.min(d, t)) * 10) / 10;
    if (which === "start") {
      start = t;
      if (end - start < 1) end = Math.min(d, start + Math.min(10, max));
      if (end - start > max) end = start + max;
    } else {
      end = t;
      if (end - start < 1) start = Math.max(0, end - Math.min(10, max));
      if (end - start > max) start = end - max;
    }
    start = Math.round(start * 10) / 10;
    end = Math.round(end * 10) / 10;
    if (reframe || start < win[0] || end > win[1]) frame();
    draw();
  }

  // ---- dragging ----
  const timeAt = (e) => {
    const r = track.getBoundingClientRect();
    return win[0] + Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * (win[1] - win[0]);
  };
  for (const [handle, which] of [[startHandle, "start"], [endHandle, "end"]]) {
    handle.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      e.stopPropagation();
      handle.setPointerCapture(e.pointerId);
      const move = (ev) => { set(which, timeAt(ev)); video.currentTime = which === "start" ? start : end; };
      handle.addEventListener("pointermove", move);
      handle.addEventListener("pointerup", () => handle.removeEventListener("pointermove", move), { once: true });
    });
    handle.addEventListener("keydown", (e) => {
      const by = e.key === "ArrowLeft" ? -(e.shiftKey ? 1 : 0.1) : e.key === "ArrowRight" ? (e.shiftKey ? 1 : 0.1) : 0;
      if (!by) return;
      e.preventDefault();
      e.stopPropagation();
      set(which, (which === "start" ? start : end) + by);
    });
  }
  // Clicking the track moves the playhead there.
  track.addEventListener("pointerdown", (e) => { video.currentTime = timeAt(e); draw(); });

  // ---- preview on a loop ----
  let raf = 0;
  function loop() {
    if (!previewing) return;
    if (video.currentTime >= end || video.currentTime < start - 0.5) video.currentTime = start;
    raf = requestAnimationFrame(loop);
  }
  function setPreview(on) {
    previewing = on;
    previewBtn.classList.toggle("on", on);
    previewBtn.setAttribute("aria-pressed", String(on));
    cancelAnimationFrame(raf);
    if (on) { video.currentTime = start; video.play().catch(() => {}); loop(); }
  }
  previewBtn.addEventListener("click", () => setPreview(!previewing));
  video.addEventListener("timeupdate", draw, { signal: page.life.signal });

  // ---- saving ----
  saveBtn.addEventListener("click", () => busy(saveBtn, error, async () => {
    const { clip } = await api("POST", "/api/clips", { videoId: v.id, start, end, title: title.value });
    setPreview(false);
    title.value = "";
    follow(clip);
  }));
  function follow(clip) {
    const line = h("p", { class: "muted" }, `Making “${clip.title}”…`);
    status.prepend(line);
    const t = setInterval(async () => {
      const c = await api("GET", `/api/clips/${clip.id}`).then((r) => r.clip, () => null);
      if (!c || c.status === "waiting" || c.status === "making") return;
      clearInterval(t);
      line.replaceChildren(...(c.status === "done"
        ? [icon("check", 16), `“${c.title}” is ready. `, h("a", { href: `/clip/${c.id}` }, "Watch it")]
        : [h("span", { class: "error" }, `“${c.title}” didn’t work: ${c.error}`)]));
    }, 1500);
    onPageEnd(() => clearInterval(t));
  }

  // ---- keys and closing ----
  document.addEventListener("keydown", (e) => {
    if (!el.isConnected || typing(e) || e.metaKey || e.ctrlKey || e.altKey || document.querySelector("dialog[open]")) return;
    const k = e.key.toLowerCase();
    if (k === "i") { set("start", video.currentTime, true); e.preventDefault(); }
    if (k === "o") { set("end", video.currentTime, true); e.preventDefault(); }
  }, { signal: page.life.signal });
  closeBtn.addEventListener("click", () => { setPreview(false); el.remove(); onClose?.(); });
  onPageEnd(() => cancelAnimationFrame(raf));

  // Start at the playhead, as long as the limit allows (up to 30 seconds).
  api("GET", "/api/clips/limits").then((r) => { max = r.maxSeconds; set("start", video.currentTime || 0, true); }, () => {});
  start = Math.round((video.currentTime || 0) * 10) / 10;
  end = Math.min(total(), start + 30);
  frame();
  draw();
  requestAnimationFrame(() => title.focus({ preventScroll: true }));
  return el;
}

export function clipCard(c) {
  const busyNow = c.status === "waiting" || c.status === "making";
  const thumb = h("span", { class: "thumb" }, c.thumb ? h("img", { src: c.thumb, alt: "", loading: "lazy" }) : null,
    h("span", { class: "time" }, duration(Math.round(c.duration))),
    h("span", { class: "clip-badge" }, icon("clips", 14), busyNow ? "Making…" : c.status === "failed" ? "Failed" : "Clip"));
  const meta = [c.channel, c.creator ? `by ${c.creator}` : null].filter(Boolean).join(" · ");
  return h("div", { class: `card-v${c.status === "failed" ? " failed" : ""}` },
    h("a", { class: "card-link", href: `/clip/${c.id}` }, thumb, h("span", { class: "card-title" }, c.title), h("span", { class: "mono" }, meta)));
}

export async function clipsView() {
  let tab = "All";
  const grid = h("div", { class: "grid" });
  const tabsWrap = h("div");
  let clips = [];
  async function load() {
    clips = (await api("GET", "/api/clips")).clips;
    draw();
  }
  function draw() {
    tabsWrap.replaceChildren(chips(["All", "Mine"], tab, (t) => { tab = t; draw(); }, "Which clips"));
    const shown = tab === "Mine" ? clips.filter((c) => c.mine) : clips;
    grid.replaceChildren(...(shown.length ? shown.map(clipCard) : [h("p", { class: "muted" }, "You haven’t made any clips yet.")]));
  }
  await load();
  if (!clips.length) return emptyState("No clips yet", "Open a video on your server and press Clip under it. Clips are saved as their own files and are never cleaned up.");
  every(3000, () => { if (clips.some((c) => c.status === "waiting" || c.status === "making")) load().catch(() => {}); });
  return h("div", null, h("div", { class: "toolbar" }, tabsWrap), grid);
}

export async function clipView(id) {
  const { clip: c } = await api("GET", `/api/clips/${encodeURIComponent(id)}`);
  document.title = `${c.title} · Better-YT`;
  let stage;
  if (c.status === "done") {
    stage = createPlayer({ src: c.src, poster: c.thumb, startAt: 0, segments: [], sbModes: app.prefs.sponsorblock, hasPrev: false, hasNext: false }).el;
  } else {
    const note = c.status === "failed" ? h("span", { class: "error" }, c.error || "Making this clip failed.") : h("span", { class: "muted" }, c.status === "making" ? "Making the clip…" : "Waiting to be made…");
    const retry = c.status === "failed" && (c.mine || app.account.role === "admin") ? h("button", { class: "btn primary" }, "Try again") : null;
    const err = h("p", { class: "error", role: "alert" });
    retry?.addEventListener("click", () => busy(retry, err, async () => { await api("POST", `/api/clips/${c.id}/retry`, {}); app.go(location.pathname, { replace: true }); }));
    stage = h("div", { class: "player not-saved" }, c.thumb ? h("img", { src: c.thumb, alt: "" }) : null,
      h("div", { class: "not-saved-body" }, h("strong", null, "This clip isn’t ready"), note, retry, err));
    if (c.status !== "failed") every(2000, async () => { const r = await api("GET", `/api/clips/${c.id}`).catch(() => null); if (r && r.clip.status !== c.status) app.go(location.pathname, { replace: true }); });
  }

  const from = Math.floor(c.start);
  const full = c.sourceInLibrary ? h("a", { class: "btn pill", href: `/watch/${c.videoId}?t=${from}` }, icon("play", 18), `Full video from ${duration(from)}`) : null;
  const download = c.status === "done" ? h("a", { class: "btn pill", href: `${c.src}?download=1`, download: "" }, icon("download", 18), "Download file") : null;
  const del = c.mine || app.account.role === "admin" ? h("button", { class: "btn pill" }, icon("close", 18), "Delete") : null;
  del?.addEventListener("click", async () => {
    if (!(await dialog("Delete this clip?", "Its file is deleted from your server. The video it came from stays.", [{ label: "Cancel", value: false }, { label: "Delete", value: true, danger: true }]))) return;
    try {
      await api("DELETE", `/api/clips/${c.id}`);
      toast("Clip deleted");
      app.go("/clips");
    } catch (err) { toast(err.message); }
  });
  const source = c.sourceInLibrary ? h("a", { href: `/watch/${c.videoId}?t=${from}` }, c.sourceTitle || "the video") : h("span", null, c.sourceTitle || "a video");
  return h("div", { class: "watch-layout single" },
    h("div", { class: "watch" }, stage,
      h("h1", { class: "watch-title" }, c.title),
      h("p", { class: "watch-stats" }, h("span", null, "Clip from ", source, ` · ${exact(c.start)}–${exact(c.end)}`, c.creator ? ` · by ${c.creator}` : "", ` · ${timeAgo(c.createdAt)}`)),
      h("div", { class: "toolbar watch-actions" }, channelChip({ id: c.channelId, name: c.channel, avatar: c.channelAvatar }), h("span", { class: "spacer" }), full, download, del)));
}
