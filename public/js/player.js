/* The video player: the browser's own <video> with Better-YT's controls.
 * The seek bar shows SponsorBlock segments; skipping follows Preferences. */
import { h, icon, duration, toast, typing, page } from "./ui.js";

export const SB = {
  sponsor: { name: "Sponsor", color: "#00d400" },
  selfpromo: { name: "Self-promotion", color: "#ffff00" },
  interaction: { name: "Interaction reminder", color: "#cc00ff" },
  intro: { name: "Intro", color: "#00ffff" },
  outro: { name: "Outro", color: "#0202ed" },
  preview: { name: "Preview or recap", color: "#008fd6" },
  music_offtopic: { name: "Non-music part", color: "#ff9900" },
  filler: { name: "Filler", color: "#7300ff" },
  poi_highlight: { name: "Highlight", color: "#ff1684" },
};
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];

/**
 * Builds the player. Options: src, poster, startAt, segments, sbModes,
 * hasPrev/hasNext with onPrev/onNext, onEnded, onProgress(position, duration).
 */
export function createPlayer(o) {
  const video = h("video", { class: "pl-video", src: o.src, poster: o.poster, preload: "metadata", playsinline: true, autoplay: true });
  video.volume = Number(localStorage.getItem("byt.volume") ?? 1);
  video.muted = localStorage.getItem("byt.muted") === "1";
  video.playbackRate = Number(sessionStorage.getItem("byt.speed") || 1);

  const segments = (o.segments || []).filter((s) => (o.sbModes[s.category] || "off") !== "off").map((s, i) => ({ ...s, key: i }));
  const highlight = segments.find((s) => s.category === "poi_highlight");

  // ---- controls ----
  const btn = (label, ic, onClick, extra = {}) => h("button", { class: "pl-btn", "aria-label": label, title: label, onClick, ...extra }, icon(ic, 22));
  const playBtn = btn("Play (k)", "play", () => toggle());
  const prevBtn = o.hasPrev ? btn("Previous", "prev", () => o.onPrev()) : null;
  const nextBtn = o.hasNext ? btn("Next (Shift+N)", "next", () => o.onNext()) : null;
  const muteBtn = btn("Mute (m)", "volume", () => { video.muted = !video.muted; });
  const vol = h("input", { class: "pl-volume", type: "range", min: 0, max: 1, step: 0.05, "aria-label": "Volume" });
  vol.addEventListener("input", () => { video.volume = Number(vol.value); video.muted = video.volume === 0; });
  const time = h("span", { class: "pl-time mono" }, "0:00 / 0:00");
  const speedBtn = h("button", { class: "pl-btn pl-speed mono", "aria-label": "Playback speed", title: "Playback speed" }, "1×");
  speedBtn.addEventListener("click", () => {
    video.playbackRate = SPEEDS[(SPEEDS.indexOf(video.playbackRate) + 1) % SPEEDS.length] || 1;
    sessionStorage.setItem("byt.speed", String(video.playbackRate));
  });
  const fullBtn = btn("Full screen (f)", "full", () => fullscreen());

  // Seek bar: buffered, played, segments and a hover time.
  const played = h("span", { class: "pl-played" });
  const buffered = h("span", { class: "pl-buffered" });
  const knob = h("span", { class: "pl-knob" });
  const hoverTime = h("span", { class: "pl-hover mono" });
  const segLayer = h("span", { class: "pl-segs" });
  const seek = h("div", { class: "pl-seek", role: "slider", tabindex: 0, "aria-label": "Seek", "aria-valuemin": 0, "aria-valuenow": 0 },
    h("span", { class: "pl-track" }, buffered, played, segLayer), knob, hoverTime);

  function drawSegments() {
    if (!video.duration) return;
    segLayer.replaceChildren(...segments.map((s) => {
      const el = h("span", { class: `pl-seg${s.category === "poi_highlight" ? " poi" : ""}`, title: SB[s.category]?.name || s.category });
      el.style.left = `${(s.start / video.duration) * 100}%`;
      el.style.width = s.category === "poi_highlight" ? "" : `${Math.max(0.3, ((s.end - s.start) / video.duration) * 100)}%`;
      el.style.background = SB[s.category]?.color || "#888";
      return el;
    }));
  }

  const skipBtn = h("button", { class: "pl-skip", hidden: true });
  const center = h("div", { class: "pl-center", "aria-hidden": "true" });
  const bar = h("div", { class: "pl-bar" },
    seek,
    h("div", { class: "pl-row" }, prevBtn, playBtn, nextBtn, h("div", { class: "pl-vol-wrap" }, muteBtn, vol), time, h("span", { class: "spacer" }), speedBtn, fullBtn));
  const wrap = h("div", { class: "player pl", tabindex: -1 }, video, center, skipBtn, bar);

  // ---- state shown in the controls ----
  const sync = () => {
    playBtn.replaceChildren(icon(video.paused ? "play" : "pause", 22));
    playBtn.setAttribute("aria-label", video.paused ? "Play (k)" : "Pause (k)");
    muteBtn.replaceChildren(icon(video.muted || video.volume === 0 ? "mute" : "volume", 22));
    vol.value = video.muted ? 0 : video.volume;
    speedBtn.textContent = `${video.playbackRate}×`;
    wrap.classList.toggle("paused", video.paused);
  };
  const tick = () => {
    const d = video.duration || 0;
    const t = video.currentTime;
    played.style.width = d ? `${(t / d) * 100}%` : "0";
    knob.style.left = d ? `${(t / d) * 100}%` : "0";
    time.textContent = `${duration(t)} / ${duration(d)}`;
    seek.setAttribute("aria-valuemax", Math.round(d));
    seek.setAttribute("aria-valuenow", Math.round(t));
    seek.setAttribute("aria-valuetext", duration(t));
    if (video.buffered.length) buffered.style.width = d ? `${(video.buffered.end(video.buffered.length - 1) / d) * 100}%` : "0";
  };
  for (const ev of ["play", "pause", "volumechange", "ratechange"]) video.addEventListener(ev, sync);
  video.addEventListener("volumechange", () => {
    localStorage.setItem("byt.volume", String(video.volume));
    localStorage.setItem("byt.muted", video.muted ? "1" : "0");
  });
  video.addEventListener("timeupdate", tick);
  video.addEventListener("progress", tick);
  video.addEventListener("loadedmetadata", () => {
    if (o.startAt && o.startAt < video.duration - 5) video.currentTime = o.startAt;
    drawSegments();
    tick();
  });
  video.addEventListener("ended", () => o.onEnded?.());
  video.addEventListener("click", () => toggle());
  video.addEventListener("dblclick", () => fullscreen());
  sync();

  function toggle() {
    if (video.paused) video.play().catch(() => {});
    else video.pause();
    flash(video.paused ? "pause" : "play");
  }
  function flash(name) {
    center.replaceChildren(icon(name, 34));
    center.classList.remove("show");
    void center.offsetWidth;
    center.classList.add("show");
  }
  function fullscreen() {
    if (document.fullscreenElement) document.exitFullscreen();
    else (wrap.requestFullscreen ? wrap.requestFullscreen() : video.webkitEnterFullscreen?.());
  }
  document.addEventListener("fullscreenchange", () => fullBtn.replaceChildren(icon(document.fullscreenElement ? "unfull" : "full", 22)), { signal: page.life.signal });
  const seekTo = (t) => { video.currentTime = Math.max(0, Math.min(video.duration || 0, t)); tick(); };

  // ---- seeking with the pointer ----
  const at = (e) => { const r = seek.getBoundingClientRect(); return Math.max(0, Math.min(1, (e.clientX - r.left) / r.width)) * (video.duration || 0); };
  let scrubbing = false;
  seek.addEventListener("pointerdown", (e) => { scrubbing = true; seek.setPointerCapture(e.pointerId); seekTo(at(e)); });
  seek.addEventListener("pointermove", (e) => {
    const t = at(e);
    hoverTime.textContent = duration(t);
    const seg = segments.find((s) => s.category !== "poi_highlight" && t >= s.start && t < s.end);
    if (seg) hoverTime.textContent += ` · ${SB[seg.category]?.name}`;
    hoverTime.style.left = `${(t / (video.duration || 1)) * 100}%`;
    if (scrubbing) seekTo(t);
  });
  seek.addEventListener("pointerup", () => { scrubbing = false; });
  seek.addEventListener("keydown", (e) => {
    if (e.key === "ArrowLeft") { seekTo(video.currentTime - 5); e.preventDefault(); e.stopPropagation(); }
    if (e.key === "ArrowRight") { seekTo(video.currentTime + 5); e.preventDefault(); e.stopPropagation(); }
  });

  // ---- hide controls while playing and still ----
  let idle = null;
  const wake = () => {
    wrap.classList.add("awake");
    clearTimeout(idle);
    idle = setTimeout(() => { if (!video.paused && !bar.contains(document.activeElement)) wrap.classList.remove("awake"); }, 2500);
  };
  wrap.addEventListener("pointermove", wake);
  wrap.addEventListener("pointerdown", wake);
  wrap.addEventListener("pointerleave", () => { if (!video.paused) wrap.classList.remove("awake"); });
  wake();

  // ---- SponsorBlock ----
  const skipped = new Set();
  let lastSkip = null;
  let asking = null;
  let mutedBySegment = false;
  function check() {
    const t = video.currentTime;
    let ask = null;
    let inMute = false;
    for (const s of segments) {
      if (s.category === "poi_highlight") continue;
      const inside = t >= s.start && t < s.end - 0.25;
      if (!inside) { if (t < s.start) skipped.delete(s.key); continue; }
      const mode = o.sbModes[s.category];
      if (s.action === "mute") { if (mode === "skip") inMute = true; continue; }
      if (mode === "skip" && !skipped.has(s.key)) {
        skipped.add(s.key);
        lastSkip = { from: t, seg: s };
        seekTo(s.end);
        toast(`Skipped ${SB[s.category]?.name.toLowerCase() || "segment"} · Backspace to undo`);
        return;
      }
      if (mode === "ask" && !skipped.has(s.key)) ask = s;
    }
    if (inMute !== mutedBySegment) { mutedBySegment = inMute; video.muted = inMute; }
    if (ask !== asking) {
      asking = ask;
      skipBtn.hidden = !ask;
      if (ask) skipBtn.replaceChildren(`Skip ${SB[ask.category]?.name.toLowerCase()}`, h("kbd", null, "Enter"));
    }
  }
  function skipAsked() {
    if (!asking) return false;
    skipped.add(asking.key);
    lastSkip = { from: video.currentTime, seg: asking };
    seekTo(asking.end);
    asking = null;
    skipBtn.hidden = true;
    return true;
  }
  skipBtn.addEventListener("click", skipAsked);
  if (segments.length) {
    const timer = setInterval(() => { if (!video.paused) check(); }, 150);
    page.life.signal.addEventListener("abort", () => clearInterval(timer), { once: true });
    video.addEventListener("seeked", check);
  }

  // ---- keyboard ----
  document.addEventListener("keydown", (e) => {
    if (typing(e) || e.metaKey || e.ctrlKey || e.altKey || document.querySelector("dialog[open]")) return;
    const k = e.key.toLowerCase();
    const handled = () => { e.preventDefault(); wake(); };
    const onControl = e.target instanceof Element && e.target.closest("button, a, input") !== null;
    if (k === " " && onControl) return;
    if (k === " " || k === "k") { toggle(); return handled(); }
    if (k === "j") { seekTo(video.currentTime - 10); return handled(); }
    if (k === "l") { seekTo(video.currentTime + 10); return handled(); }
    if (k === "arrowleft") { seekTo(video.currentTime - 5); return handled(); }
    if (k === "arrowright") { seekTo(video.currentTime + 5); return handled(); }
    if (k === "arrowup" && wrap.contains(document.activeElement)) { video.volume = Math.min(1, video.volume + 0.05); video.muted = false; return handled(); }
    if (k === "arrowdown" && wrap.contains(document.activeElement)) { video.volume = Math.max(0, video.volume - 0.05); return handled(); }
    if (k === "m") { video.muted = !video.muted; return handled(); }
    if (k === "f") { fullscreen(); return handled(); }
    if (k === "n" && e.shiftKey && o.hasNext) { o.onNext(); return handled(); }
    if (k === "p" && e.shiftKey && o.hasPrev) { o.onPrev(); return handled(); }
    if (/^[0-9]$/.test(k) && video.duration) { seekTo((video.duration * Number(k)) / 10); return handled(); }
    if (k === "enter" && !onControl && skipAsked()) return handled();
    if (k === "backspace" && lastSkip) {
      seekTo(lastSkip.from);
      skipped.add(lastSkip.seg.key);
      lastSkip = null;
      toast("Skip undone");
      return handled();
    }
    if (k === "h" && highlight) { seekTo(highlight.start); toast("Jumped to the highlight"); return handled(); }
  }, { signal: page.life.signal });

  // ---- progress ----
  let lastSaved = 0;
  const report = (force) => {
    if (!video.duration || (!force && Math.abs(video.currentTime - lastSaved) < 10)) return;
    lastSaved = video.currentTime;
    o.onProgress?.(video.currentTime, video.duration);
  };
  video.addEventListener("timeupdate", () => report(false));
  video.addEventListener("pause", () => report(true));
  video.addEventListener("ended", () => report(true));
  page.life.signal.addEventListener("abort", () => { report(true); video.pause(); video.removeAttribute("src"); video.load(); }, { once: true });

  return { el: wrap, video, highlight };
}
