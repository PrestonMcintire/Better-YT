/**
 * Routes for watching: the library with each person's progress, search,
 * the video page, YouTube thumbnails, channels and subscriptions.
 */
const fs = require("node:fs");
const path = require("node:path");
const H = require("./http");
const ytdlp = require("./ytdlp");
const { VIDEO_ID, CHANNEL_ID } = require("./lib/links");
const { isoDate } = require("./lib/nfo");

const COMPLETE_AT = 0.92;
const MIN_PROGRESS_SECONDS = 10;
const SEARCH_CACHE_MS = 24 * 60 * 60 * 1000;
const THUMB_CACHE_MS = 30 * 24 * 60 * 60 * 1000;

function createCache(db) {
  const get = db.prepare("SELECT value, fetched_at FROM cache WHERE key = ?");
  const put = db.prepare("INSERT INTO cache (key, value, fetched_at) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET value = excluded.value, fetched_at = excluded.fetched_at");
  return {
    get(key, maxAgeMs) {
      const r = get.get(key);
      return r && Date.now() - r.fetched_at < maxAgeMs ? JSON.parse(r.value) : null;
    },
    set: (key, value) => put.run(key, JSON.stringify(value), Date.now()),
  };
}

/**
 * Keeps caches from growing forever: answers from YouTube (searches, video
 * titles, SponsorBlock segments, recommendation searches) older than 30 days,
 * and downloaded YouTube thumbnails nobody has needed for 30 days. Anything
 * still wanted is fetched again on its next use.
 */
function pruneCaches({ db, config, log }, now = Date.now()) {
  const before = now - THUMB_CACHE_MS;
  const rows = Number(db.prepare("DELETE FROM cache WHERE fetched_at < ?").run(before).changes);
  let files = 0;
  const dir = path.join(config.dataDir, "cache", "thumbs");
  let names = [];
  try { names = fs.readdirSync(dir); } catch { /* nothing cached yet */ }
  for (const name of names) {
    const file = path.join(dir, name);
    try {
      if (fs.statSync(file).mtimeMs < before) { fs.rmSync(file, { force: true }); files++; }
    } catch { /* gone already */ }
  }
  if (rows || files) log(`[cache] removed ${rows} old answers and ${files} old thumbnails`);
  return { rows, files };
}

function registerViewing({ router, db, config, library, downloads, channels, lookup, signedIn, canDownload, log, onWatched = () => {}, onOpened = () => {} }) {
  const cache = createCache(db);
  const q = {
    list: db.prepare(`SELECT v.id, v.title, v.duration, v.upload_date, v.added_at, v.thumb IS NOT NULL AS has_thumb, c.id AS channel_id, c.name AS channel,
        p.position, p.duration AS p_duration, p.completed, p.updated_at AS watched_at
      FROM videos v JOIN channels c ON c.id = v.channel_id
      LEFT JOIN watch_progress p ON p.video_id = v.id AND p.account_id = ?
      ORDER BY v.added_at DESC LIMIT 100000`),
    search: db.prepare(`SELECT v.id, v.title, v.duration, v.thumb IS NOT NULL AS has_thumb, c.id AS channel_id, c.name AS channel
      FROM videos v JOIN channels c ON c.id = v.channel_id
      WHERE v.title LIKE ? ESCAPE '\\' OR c.name LIKE ? ESCAPE '\\' ORDER BY v.added_at DESC LIMIT 100`),
    progress: db.prepare("SELECT position, duration, completed FROM watch_progress WHERE account_id = ? AND video_id = ?"),
    saveProgress: db.prepare(`INSERT INTO watch_progress (account_id, video_id, position, duration, completed, updated_at) VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT DO UPDATE SET position = excluded.position, duration = excluded.duration, completed = excluded.completed, updated_at = excluded.updated_at`),
    clearProgress: db.prepare("DELETE FROM watch_progress WHERE account_id = ? AND video_id = ?"),
    listed: db.prepare(`SELECT cv.title, cv.duration, c.id AS channel_id, c.name AS channel FROM channel_videos cv JOIN channels c ON c.id = cv.channel_id WHERE cv.video_id = ? LIMIT 1`),
    upNext: db.prepare(`SELECT v.id, v.title, v.duration, v.thumb IS NOT NULL AS has_thumb, c.id AS channel_id, c.name AS channel
      FROM videos v JOIN channels c ON c.id = v.channel_id WHERE v.id != ?
      ORDER BY (v.channel_id = ?) DESC, v.added_at DESC LIMIT 12`),
  };

  const thumbOf = (id, inLibrary) => (inLibrary ? `/media/thumb/${id}` : `/media/yt-thumb/${id}`);
  const card = (r) => ({ id: r.id, title: r.title, duration: r.duration, channel: r.channel, channelId: r.channel_id, inLibrary: true, thumb: r.has_thumb ? `/media/thumb/${r.id}` : null });
  const idParam = (req) => {
    if (!VIDEO_ID.test(req.params.id)) throw new H.HttpError(404, "Not found.");
    return req.params.id;
  };

  // ---- library and progress ----

  router.get("/api/library", (req) => {
    const a = signedIn(req);
    return {
      videos: q.list.all(a.id).map((r) => ({
        ...card(r),
        addedAt: r.added_at,
        progress: r.position != null ? { position: r.position, duration: r.p_duration, completed: Boolean(r.completed), at: r.watched_at } : null,
      })),
    };
  });

  router.post("/api/videos/:id/progress", async (req) => {
    const a = signedIn(req);
    const id = idParam(req);
    const { position, duration, reset } = await H.readJson(req);
    if (reset) return { ok: q.clearProgress.run(a.id, id).changes > 0 };
    const pos = Number(position);
    const dur = Number(duration);
    if (!Number.isFinite(pos) || pos < 0) throw new H.HttpError(400, "Invalid position.");
    if (pos < MIN_PROGRESS_SECONDS && !(dur > 0 && pos / dur >= COMPLETE_AT)) return { ok: true, saved: false };
    const completed = dur > 0 && pos / dur >= COMPLETE_AT ? 1 : 0;
    q.saveProgress.run(a.id, id, pos, Number.isFinite(dur) ? dur : null, completed, Date.now());
    onWatched(id);
    return { ok: true, saved: true, completed: Boolean(completed) };
  });

  // ---- the video page ----

  router.get("/api/watch/:id", (req) => {
    const a = signedIn(req);
    const id = idParam(req);
    onOpened(a.id, id);
    const saved = library.get(id);
    const progress = q.progress.get(a.id, id) || null;
    if (saved) {
      return {
        video: { ...saved, inLibrary: true },
        progress,
        upNext: q.upNext.all(id, saved.channelId).map(card),
        channel: channels.summary(saved.channelId, a.id),
      };
    }
    const looked = lookup.cachedInfo(id);
    const known = q.listed.get(id) || looked || cache.get(`video:${id}`, Infinity) || {};
    return {
      video: {
        id, title: known.title || "YouTube video", channel: known.channel || null, channelId: known.channel_id || known.channelId || null, duration: known.duration || null,
        description: looked?.description ?? null, views: looked?.views ?? null, likes: looked?.likes ?? null, uploadDate: looked?.uploadDate ?? null, looked: Boolean(looked),
        inLibrary: false, thumb: thumbOf(id, false), queue: downloads.statusOf(id),
      },
      progress,
      upNext: q.upNext.all(id, known.channel_id || "").map(card),
      channel: (() => {
        const cid = known.channel_id || known.channelId;
        if (!cid) return null;
        return channels.summary(cid, a.id) || { id: cid, name: known.channel || "Channel", avatar: null, subscribed: false, mode: null };
      })(),
    };
  });

  /** Puts a video at the front of the queue so it can be watched soon. */
  router.post("/api/watch/:id/fetch", (req) => {
    const a = canDownload(req);
    const id = idParam(req);
    if (library.has(id)) return { status: "done" };
    if (downloads.statusOf(id) === "failed") db.prepare("DELETE FROM downloads WHERE video_id = ? AND status = 'failed'").run(id);
    const known = cache.get(`video:${id}`, Infinity) || q.listed.get(id) || {};
    downloads.add([{ id, title: known.title }], { storage: "cache", addedBy: a.id, front: true });
    return { status: downloads.statusOf(id) };
  });

  // ---- looking up a video before saving it ----

  /** Title, channel, description, views and likes for one YouTube video; deleted after a day. */
  router.get("/api/videos/:id/preview", async (req) => {
    signedIn(req);
    const id = idParam(req);
    // Already saved: everything is here, no need to ask YouTube.
    const saved = library.get(id);
    if (saved) {
      const counts = lookup.savedCounts(id) || {};
      return { video: {
        id, title: saved.title, channel: saved.channel, channelId: saved.channelId, duration: saved.duration,
        uploadDate: counts.uploadDate ?? isoDate(saved.uploadDate), views: counts.views ?? null, likes: counts.likes ?? null,
        description: saved.description || null, thumb: saved.thumb,
      } };
    }
    try {
      return { video: { ...(await lookup.info(id)), thumb: thumbOf(id, false) } };
    } catch (err) {
      log(`[preview] ${id}: ${err.message}`);
      throw new H.HttpError(502, /unavailable|private|removed/i.test(err.message) ? "YouTube says this video isn’t available." : "Couldn’t get the details from YouTube.");
    }
  });

  // ---- search ----

  router.get("/api/search", async (req) => {
    signedIn(req);
    const url = new URL(req.url, "http://local");
    const text = String(url.searchParams.get("q") || "").trim().slice(0, 200);
    if (!text) return { results: [] };
    if (url.searchParams.get("where") !== "youtube") {
      const like = `%${text.replace(/[\\%_]/g, (c) => "\\" + c)}%`;
      return { results: q.search.all(like, like).map(card) };
    }
    const key = `search:${text.toLowerCase()}`;
    let results = cache.get(key, SEARCH_CACHE_MS);
    if (!results) {
      try {
        results = await ytdlp.search(config, text);
      } catch (err) {
        throw new H.HttpError(502, err.message);
      }
      cache.set(key, results);
      for (const r of results) cache.set(`video:${r.id}`, r);
    }
    return { results: results.map((r) => ({ ...r, inLibrary: library.has(r.id), thumb: thumbOf(r.id, library.has(r.id)) })) };
  });

  // ---- channels and subscriptions ----

  router.get("/api/subscriptions", (req) => {
    const a = signedIn(req);
    return { channels: channels.mine(a.id), feed: channels.feed(a.id).map((v) => ({ ...v, thumb: thumbOf(v.id, v.inLibrary) })) };
  });

  router.post("/api/subscriptions", async (req) => {
    const a = canDownload(req);
    const { channel, mode } = await H.readJson(req);
    try {
      return await channels.subscribe(a.id, String(channel || ""), mode || "new");
    } catch (err) {
      throw new H.HttpError(400, err.message);
    }
  });

  router.put("/api/subscriptions/:id", async (req) => {
    const a = canDownload(req);
    const { mode } = await H.readJson(req);
    try {
      channels.setMode(a.id, req.params.id, mode);
    } catch (err) {
      throw new H.HttpError(400, err.message);
    }
    return { ok: true };
  });

  router.delete("/api/subscriptions/:id", (req) => ({ ok: channels.unsubscribe(signedIn(req).id, req.params.id) }));

  router.get("/api/channels/:id", async (req) => {
    const a = signedIn(req);
    if (!CHANNEL_ID.test(req.params.id)) throw new H.HttpError(404, "Not found.");
    let page;
    try {
      page = await channels.page(req.params.id, a.id);
    } catch (err) {
      throw new H.HttpError(404, err.message);
    }
    const saved = db.prepare(`SELECT v.id, v.title, v.duration, v.thumb IS NOT NULL AS has_thumb, c.id AS channel_id, c.name AS channel
      FROM videos v JOIN channels c ON c.id = v.channel_id WHERE v.channel_id = ? ORDER BY v.upload_date DESC, v.episode DESC`).all(req.params.id).map(card);
    const listed = page.listed.filter((v) => !v.inLibrary).map((v) => ({ ...v, channel: page.channel.name, channelId: page.channel.id, thumb: thumbOf(v.id, false) }));
    return { channel: page.channel, saved, listed, total: page.total, indexed: page.indexed, more: page.more };
  });

  const channelParam = (req) => {
    if (!CHANNEL_ID.test(req.params.id)) throw new H.HttpError(404, "Not found.");
    return req.params.id;
  };
  const onYouTube = (id, name) => (v) => ({ ...v, channel: name, channelId: id, thumb: thumbOf(v.id, v.inLibrary) });

  /** More of a channel's uploads; the first time past the recent ones, the whole channel is indexed. */
  router.get("/api/channels/:id/videos", async (req) => {
    const a = signedIn(req);
    const id = channelParam(req);
    const url = new URL(req.url, "http://local");
    const offset = Math.max(0, Number(url.searchParams.get("offset")) || 0);
    try {
      const r = await channels.videos(id, offset);
      const name = channels.summary(id, a.id)?.name || "";
      return { ...r, videos: r.videos.map(onYouTube(id, name)) };
    } catch (err) {
      throw new H.HttpError(502, `Couldn’t list this channel’s videos: ${err.message}`);
    }
  });

  /** Searches every upload of a channel (indexing it first if needed). */
  router.get("/api/channels/:id/search", async (req) => {
    const a = signedIn(req);
    const id = channelParam(req);
    const text = String(new URL(req.url, "http://local").searchParams.get("q") || "").trim();
    if (!text) return { videos: [], indexed: false, total: 0 };
    try {
      const r = await channels.search(id, text);
      const name = channels.summary(id, a.id)?.name || "";
      return { ...r, videos: r.videos.map(onYouTube(id, name)) };
    } catch (err) {
      throw new H.HttpError(502, `Couldn’t search this channel: ${err.message}`);
    }
  });

  router.post("/api/channels/:id/refresh", async (req) => {
    signedIn(req);
    if (!CHANNEL_ID.test(req.params.id)) throw new H.HttpError(404, "Not found.");
    try {
      const { fresh } = await channels.refresh({ url: `https://www.youtube.com/channel/${req.params.id}/videos` });
      return { fresh: fresh.length };
    } catch (err) {
      throw new H.HttpError(502, err.message);
    }
  });

  // ---- images that come from YouTube, fetched by the server so the browser never contacts Google ----

  const thumbDir = path.join(config.dataDir, "cache", "thumbs");
  async function youtubeThumb(id) {
    const file = path.join(thumbDir, `${id}.jpg`);
    try {
      if (Date.now() - fs.statSync(file).mtimeMs < THUMB_CACHE_MS) return file;
    } catch { /* not cached yet */ }
    const res = await fetch(`https://i.ytimg.com/vi/${id}/mqdefault.jpg`, { signal: AbortSignal.timeout(10000) });
    if (!res.ok || !(res.headers.get("content-type") || "").startsWith("image/")) return null;
    fs.mkdirSync(thumbDir, { recursive: true });
    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
    return file;
  }

  /** Handles /media/yt-thumb/<id> and /media/channel/<id>/<avatar|banner>; returns a file or null. */
  return async function mediaFile(pathname) {
    let m = /^\/media\/yt-thumb\/([A-Za-z0-9_-]{11})$/.exec(pathname);
    if (m) {
      if (library.has(m[1])) return library.filePath(m[1], "thumb");
      if (config.offline) return null;
      try {
        return await youtubeThumb(m[1]);
      } catch (err) {
        log(`[thumbs] ${m[1]}: ${err.message}`);
        return null;
      }
    }
    m = /^\/media\/channel\/(UC[A-Za-z0-9_-]{22})\/(avatar|banner)$/.exec(pathname);
    if (m) return channels.imagePath(m[1], m[2]);
    return undefined;
  };
}

module.exports = { registerViewing, createCache, pruneCaches, COMPLETE_AT };
