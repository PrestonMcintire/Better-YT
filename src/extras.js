/**
 * What the player shows beside the video: SponsorBlock segments (fetched by
 * the server, so the browser never contacts anyone else) and saved comments.
 */
const fs = require("node:fs");
const crypto = require("node:crypto");
const H = require("./http");
const { VIDEO_ID } = require("./lib/links");
const { SB_CATEGORIES, createPreferences } = require("./people");

const SEGMENTS_CACHE_MS = 7 * 24 * 60 * 60 * 1000;
const THREADS_PER_PAGE = 20;

/** Only the fields the page needs, from yt-dlp's comment format. */
function slimComment(c) {
  return {
    id: String(c.id || ""),
    author: String(c.author || "Unknown").slice(0, 100),
    text: String(c.text || "").slice(0, 10000),
    likes: Number.isFinite(c.like_count) ? c.like_count : 0,
    time: Number.isFinite(c.timestamp) ? c.timestamp * 1000 : null,
    pinned: Boolean(c.is_pinned),
    byUploader: Boolean(c.author_is_uploader),
    hearted: Boolean(c.is_favorited),
  };
}

/** Groups yt-dlp's flat comment list into threads, pinned first. */
function threads(list, sort) {
  const top = [];
  const replies = new Map();
  for (const c of list) {
    if (!c || typeof c !== "object") continue;
    const parent = c.parent && c.parent !== "root" ? String(c.parent) : null;
    if (parent) {
      if (!replies.has(parent)) replies.set(parent, []);
      replies.get(parent).push(slimComment(c));
    } else top.push(slimComment(c));
  }
  const by = sort === "new" ? (a, b) => (b.time || 0) - (a.time || 0) : (a, b) => b.likes - a.likes;
  top.sort((a, b) => Number(b.pinned) - Number(a.pinned) || by(a, b));
  for (const t of top) t.replies = (replies.get(t.id) || []).sort((a, b) => (a.time || 0) - (b.time || 0));
  return top;
}

function registerExtras({ router, db, config, library, lookup, signedIn, cache, log }) {
  const prefs = createPreferences(db);
  const base = (config.sponsorblockUrl || "https://sponsor.ajay.app").replace(/\/+$/, "");
  const local = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(base);

  async function fetchSegments(id) {
    // Asks for a hash prefix, so SponsorBlock never learns which video is being watched.
    const prefix = crypto.createHash("sha256").update(id).digest("hex").slice(0, 4);
    const url = `${base}/api/skipSegments/${prefix}?categories=${encodeURIComponent(JSON.stringify(SB_CATEGORIES))}&actionTypes=${encodeURIComponent(JSON.stringify(["skip", "poi", "mute"]))}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(8000), redirect: "error" });
    if (res.status === 404) return [];
    if (!res.ok) throw new Error(`SponsorBlock answered ${res.status}`);
    const all = await res.json();
    const match = Array.isArray(all) ? all.find((v) => v && v.videoID === id) : null;
    return (match?.segments || [])
      .filter((s) => SB_CATEGORIES.includes(s.category) && Array.isArray(s.segment))
      .map((s) => ({ category: s.category, action: s.actionType, start: Number(s.segment[0]), end: Number(s.segment[1]) }))
      .filter((s) => Number.isFinite(s.start) && Number.isFinite(s.end) && s.end >= s.start)
      .sort((a, b) => a.start - b.start);
  }

  router.get("/api/videos/:id/segments", async (req) => {
    signedIn(req);
    const id = req.params.id;
    if (!VIDEO_ID.test(id)) throw new H.HttpError(404, "Not found.");
    const key = `sb:${id}`;
    const cached = cache.get(key, SEGMENTS_CACHE_MS);
    if (cached) return { segments: cached };
    if (config.offline && !local) return { segments: [] };
    try {
      const segments = await fetchSegments(id);
      cache.set(key, segments);
      return { segments };
    } catch (err) {
      log(`[sponsorblock] ${id}: ${err.message}`);
      return { segments: [], unavailable: true };
    }
  });

  const commentsCache = new Map();
  function readComments(id) {
    const file = library.filePath(id, "video");
    if (!file) return null;
    const f = file.replace(/\.[a-z0-9]{2,5}$/i, ".comments.json");
    let stat;
    try { stat = fs.statSync(f); } catch { return null; }
    const hit = commentsCache.get(f);
    if (hit && hit.mtime === stat.mtimeMs) return hit.list;
    const raw = JSON.parse(fs.readFileSync(f, "utf8"));
    const list = Array.isArray(raw) ? raw : [];
    commentsCache.set(f, { mtime: stat.mtimeMs, list });
    if (commentsCache.size > 20) commentsCache.delete(commentsCache.keys().next().value);
    return list;
  }

  router.get("/api/videos/:id/comments", (req) => {
    signedIn(req);
    if (!VIDEO_ID.test(req.params.id)) throw new H.HttpError(404, "Not found.");
    const url = new URL(req.url, "http://local");
    let list;
    try {
      list = readComments(req.params.id);
    } catch (err) {
      log(`[comments] ${req.params.id}: ${err.message}`);
      list = null;
    }
    let fetched = false;
    if (!list) {
      list = lookup.cachedComments(req.params.id);
      fetched = Boolean(list);
    }
    if (!list) return { total: 0, threads: [], more: false, saved: false, fetched: false };
    const sort = url.searchParams.get("sort") === "new" ? "new" : "top";
    const offset = Math.max(0, Number(url.searchParams.get("offset")) || 0);
    const all = threads(list, sort);
    return { total: list.length, threads: all.slice(offset, offset + THREADS_PER_PAGE), more: offset + THREADS_PER_PAGE < all.length, saved: !fetched, fetched };
  });

  /** Gets the top comments of a video that isn't saved; they're deleted after a day. */
  router.post("/api/videos/:id/comments/fetch", async (req) => {
    signedIn(req);
    const id = req.params.id;
    if (!VIDEO_ID.test(id)) throw new H.HttpError(404, "Not found.");
    if (library.has(id)) return { ok: true };
    try {
      await lookup.comments(id);
      return { ok: true };
    } catch (err) {
      log(`[comments] ${id}: ${err.message}`);
      throw new H.HttpError(502, /unavailable|private|removed/i.test(err.message) ? "YouTube says this video isn’t available." : "Couldn’t get the comments from YouTube.");
    }
  });

  /** Views and likes (saved, or looked up), and dislikes for people who turned them on. */
  router.get("/api/videos/:id/votes", async (req) => {
    const account = signedIn(req);
    const id = req.params.id;
    if (!VIDEO_ID.test(id)) throw new H.HttpError(404, "Not found.");
    const known = library.has(id) ? lookup.savedCounts(id) : lookup.cachedInfo(id);
    const out = { views: known?.views ?? null, likes: known?.likes ?? null, dislikes: null };
    if (!prefs.get(account.id).dislikes) return out;
    try {
      const ryd = await lookup.dislikes(id);
      if (ryd) {
        out.dislikes = ryd.dislikes;
        if (out.likes === null) out.likes = ryd.likes;
        out.estimated = true;
      }
    } catch (err) {
      log(`[ryd] ${id}: ${err.message}`);
      out.dislikesUnavailable = true;
    }
    return out;
  });
}

module.exports = { registerExtras, threads };
