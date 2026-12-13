/**
 * Looking things up on YouTube for videos that aren't on the server: details
 * (title, description, views, likes), comments, and, for people who turn it
 * on, dislike estimates from Return YouTube Dislike.
 *
 * Nothing here is kept for long. Lookups live in the cache table under
 * "look:" keys and are deleted after 24 hours; details and comments go as
 * soon as the video is downloaded, because the download saves its own.
 */
const fs = require("node:fs");
const ytdlp = require("./ytdlp");

const KEEP_MS = 24 * 60 * 60 * 1000;
const COMMENTS_LIMIT = "max_comments=150,100,50,5";

const text = (v, max) => String(v ?? "").replace(/[\u0000-\u0008\u000b-\u001f]/g, " ").trim().slice(0, max);
const count = (v) => (Number.isFinite(v) && v >= 0 ? Math.round(v) : null);

/** The parts of yt-dlp's info the pages use. */
function details(id, d) {
  const date = /^\d{8}$/.test(d.upload_date || "") ? `${d.upload_date.slice(0, 4)}-${d.upload_date.slice(4, 6)}-${d.upload_date.slice(6)}` : null;
  return {
    id,
    title: text(d.title, 300) || "YouTube video",
    channel: text(d.channel || d.uploader, 120) || null,
    channelId: /^UC[A-Za-z0-9_-]{22}$/.test(d.channel_id || "") ? d.channel_id : null,
    duration: count(d.duration),
    uploadDate: date,
    views: count(d.view_count),
    likes: count(d.like_count),
    commentCount: count(d.comment_count),
    description: text(d.description, 5000) || null,
  };
}

function createLookup({ db, config, cache, library, log }) {
  const q = {
    expired: db.prepare("DELETE FROM cache WHERE (key GLOB 'look:*' OR key GLOB 'preview:*') AND fetched_at < ?"),
    // Details and comments of videos that have since been downloaded.
    downloaded: db.prepare("DELETE FROM cache WHERE (key GLOB 'look:info:*' OR key GLOB 'look:comments:*') AND substr(key, -11) IN (SELECT id FROM videos)"),
  };
  const busy = new Map();
  const once = (key, fn) => {
    if (!busy.has(key)) busy.set(key, fn().finally(() => busy.delete(key)));
    return busy.get(key);
  };
  const rydBase = (config.rydUrl || "https://returnyoutubedislikeapi.com").replace(/\/+$/, "");
  const rydLocal = /^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(rydBase);

  /** Title, description, views, likes and so on: from the cache, or asked of YouTube. */
  function info(id) {
    const cached = cache.get(`look:info:${id}`, KEEP_MS);
    if (cached) return Promise.resolve(cached);
    return once(`info:${id}`, async () => {
      const v = details(id, await ytdlp.videoInfo(config, id));
      cache.set(`look:info:${id}`, v);
      return v;
    });
  }

  const cachedInfo = (id) => cache.get(`look:info:${id}`, KEEP_MS);
  const cachedComments = (id) => cache.get(`look:comments:${id}`, KEEP_MS);

  /** Fetches the top comments (yt-dlp's comment format), and fresh details with them. */
  function comments(id) {
    const cached = cachedComments(id);
    if (cached) return Promise.resolve(cached);
    return once(`comments:${id}`, async () => {
      const out = await ytdlp.run(config, [...ytdlp.commonArgs(config), "--skip-download", "--dump-json", "--no-playlist", "--write-comments",
        "--extractor-args", `youtube:${COMMENTS_LIMIT}`, "--", `https://www.youtube.com/watch?v=${id}`], { timeoutMs: 5 * 60 * 1000 });
      const d = JSON.parse(out);
      const list = (Array.isArray(d.comments) ? d.comments : []).slice(0, 2000);
      cache.set(`look:info:${id}`, details(id, d));
      cache.set(`look:comments:${id}`, list);
      return list;
    });
  }

  /** Likes and views from a downloaded video's info.json. */
  function savedCounts(id) {
    const file = library.filePath(id, "video");
    if (!file) return null;
    try {
      const d = JSON.parse(fs.readFileSync(file.replace(/\.[a-z0-9]{2,5}$/i, ".info.json"), "utf8"));
      return { views: count(d.view_count), likes: count(d.like_count), uploadDate: /^\d{8}$/.test(d.upload_date || "") ? `${d.upload_date.slice(0, 4)}-${d.upload_date.slice(4, 6)}-${d.upload_date.slice(6)}` : null };
    } catch {
      return null;
    }
  }

  /** Return YouTube Dislike's numbers: an estimate, since YouTube hides dislikes. */
  function dislikes(id) {
    const key = `look:ryd:${id}`;
    const cached = cache.get(key, KEEP_MS);
    if (cached) return Promise.resolve(cached);
    if (config.offline && !rydLocal) return Promise.resolve(null);
    return once(`ryd:${id}`, async () => {
      const res = await fetch(`${rydBase}/votes?videoId=${id}`, { signal: AbortSignal.timeout(8000), redirect: "error", headers: { accept: "application/json" } });
      if (res.status === 404 || res.status === 400) return null;
      if (!res.ok) throw new Error(`Return YouTube Dislike answered ${res.status}`);
      const d = await res.json();
      const v = { likes: count(d.likes), dislikes: count(d.dislikes) };
      if (v.dislikes === null) return null;
      cache.set(key, v);
      return v;
    });
  }

  /** Deletes lookups older than a day, and details of videos now downloaded. */
  function purge(now = Date.now()) {
    const n = Number(q.expired.run(now - KEEP_MS).changes) + Number(q.downloaded.run().changes);
    if (n) log(`[lookup] removed ${n} looked-up item${n === 1 ? "" : "s"}`);
    return n;
  }

  return { info, cachedInfo, comments, cachedComments, savedCounts, dislikes, purge, KEEP_MS };
}

module.exports = { createLookup, details, KEEP_MS };
