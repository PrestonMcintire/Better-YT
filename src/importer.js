/**
 * Bringing videos in from outside: the `import` folder in the media folder,
 * and a whole Better-YT 1.x library (videos, progress, likes, playlists,
 * subscriptions, accounts, clips, pinned videos and interests). Both go through one review list:
 * each video needs a YouTube ID; missing details are looked up on YouTube or
 * typed in; then everything is filed into the normal layout.
 */
const fs = require("node:fs");
const path = require("node:path");
const { CHANNEL_ID } = require("./lib/links");
const H = require("./http");
const ytdlp = require("./ytdlp");
const L = require("./lib/layout");
const { transaction } = require("./db");

const VIDEO_EXT = /\.(mp4|mkv|webm|m4v|mov)$/i;
const THUMB_EXT = [".jpg", ".jpeg", ".png", ".webp"];
const MAX_FILES = 20000;

/** A YouTube ID in a file name: "[id]" anywhere, or a trailing " - id" that looks random. */
function idFromName(stem) {
  const bracket = /\[([A-Za-z0-9_-]{11})\]/.exec(stem);
  if (bracket) return bracket[1];
  const tail = /(?:^|[\s_.-])([A-Za-z0-9_-]{11})$/.exec(stem);
  if (!tail) return null;
  const t = tail[1];
  const random = /\d|[_-]/.test(t) || (t.match(/[A-Z]/g) || []).length >= 2;
  return random ? t : null;
}

const channelIdFromUrl = (url) => (/\/channel\/(UC[A-Za-z0-9_-]{22})/.exec(String(url || "")) || [])[1] || null;

/** Turns Better-YT 1.x's info.json into yt-dlp's field names. */
function fromOldInfo(o) {
  const id = L.VIDEO_ID.test(o.youtubeId || "") ? o.youtubeId : null;
  const channelId = CHANNEL_ID.test(o.channelId || "") ? o.channelId : channelIdFromUrl(o.channelUrl);
  return clean({
    id, title: o.title, description: o.description, channel: o.uploader, channel_id: channelId,
    channel_url: o.channelUrl, upload_date: /^\d{8}$/.test(o.uploadDate || "") ? o.uploadDate : null,
    duration: Number.isFinite(o.duration) ? o.duration : null, view_count: o.viewCount, like_count: o.ytLikeCount,
    webpage_url: id ? `https://www.youtube.com/watch?v=${id}` : null,
  });
}

/** Better-YT 1.x comments in yt-dlp's shape, as saved beside downloads. */
function fromOldComments(list) {
  if (!Array.isArray(list)) return null;
  return list.filter((c) => c && c.text).map((c) => clean({
    id: String(c.id || ""), parent: c.parent ? String(c.parent) : "root", text: String(c.text), author: c.author,
    like_count: Number.isFinite(c.likeCount) ? c.likeCount : 0,
    timestamp: Number.isFinite(c.created) ? Math.round(c.created / 1000) : null,
    is_pinned: Boolean(c.isPinned), author_is_uploader: Boolean(c.isUploader),
  }));
}

function clean(o) {
  const out = {};
  for (const [k, v] of Object.entries(o)) if (v !== null && v !== undefined && v !== "") out[k] = v;
  return out;
}

const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };
const isOldInfo = (o) => o && (o.youtubeId !== undefined || o.mediaPath !== undefined || o.channelSlug !== undefined);

/** Walks a folder without following links, up to a depth and file count. */
function walk(dir, { depth = 6, max = MAX_FILES } = {}) {
  const out = [];
  const visit = (d, level) => {
    if (level > depth || out.length >= max) return;
    let entries;
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith(".")) continue;
      const full = path.join(d, e.name);
      if (e.isDirectory()) visit(full, level + 1);
      else if (e.isFile()) out.push(full);
      if (out.length >= max) return;
    }
  };
  visit(dir, 0);
  return out;
}

function createImporter({ db, config, library, settings, accounts, log, clips = null, recommender = null, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const folder = path.join(config.mediaDir, "import");
  try { fs.mkdirSync(folder, { recursive: true }); } catch { /* checked when scanning */ }

  const q = {
    byPath: db.prepare("SELECT * FROM imports WHERE path = ?"),
    get: db.prepare("SELECT * FROM imports WHERE id = ?"),
    add: db.prepare(`INSERT INTO imports (source, path, thumb, info_path, sidecars, video_id, old_id, playlist, info, extra, status, error, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`),
    refresh: db.prepare(`UPDATE imports SET thumb = ?, info_path = ?, sidecars = ?, video_id = ?, old_id = ?, playlist = ?, info = ?, extra = ?, status = ?, error = NULL, updated_at = ?
      WHERE id = ? AND status NOT IN ('done', 'skipped')`),
    all: db.prepare("SELECT * FROM imports ORDER BY status, path LIMIT 20000"),
    status: db.prepare("UPDATE imports SET status = ?, error = ?, updated_at = ? WHERE id = ?"),
    setInfo: db.prepare("UPDATE imports SET video_id = ?, info = ?, status = ?, error = NULL, updated_at = ? WHERE id = ?"),
    next: db.prepare("SELECT * FROM imports WHERE status = 'lookup' ORDER BY id LIMIT 1"),
    ready: db.prepare("SELECT * FROM imports WHERE status = 'ready' ORDER BY source, playlist, path"),
    gone: db.prepare("DELETE FROM imports WHERE status NOT IN ('done') AND source = ? AND path = ?"),
    pending: db.prepare("SELECT id, path FROM imports WHERE source = ? AND status NOT IN ('done', 'skipped')"),
    channel: db.prepare("SELECT * FROM channels WHERE id = ?"),
    channels: db.prepare("SELECT id, name FROM channels ORDER BY name COLLATE NOCASE"),
    addChannel: db.prepare("INSERT OR IGNORE INTO channels (id, name, url, description, folder, created_at, updated_at) VALUES (?, ?, ?, NULL, ?, ?, ?)"),
    doneOld: db.prepare("SELECT old_id, video_id, extra FROM imports WHERE source = 'old' AND status = 'done' AND old_id IS NOT NULL"),
    folderUsed: db.prepare("SELECT 1 FROM channels WHERE folder = ?"),
  };

  const job = { running: false, total: 0, done: 0, failed: 0, current: null, finishedAt: null, note: null };
  let looking = false;

  /** What's still missing before a video can be filed. */
  function statusFor(info) {
    if (!L.VIDEO_ID.test(info.id || "")) return "needs-id";
    if (!info.title || !/^[A-Za-z0-9_-]{1,64}$/.test(info.channel_id || "")) return "lookup";
    return "ready";
  }

  function upsert(source, file, data) {
    const now = Date.now();
    const status = statusFor(data.info);
    const row = q.byPath.get(file);
    const values = [data.thumb || null, data.infoPath || null, JSON.stringify(data.sidecars || []), data.info.id || null, data.oldId || null,
      data.playlist || null, JSON.stringify(data.info), JSON.stringify(data.extra || {}), status];
    if (!row) q.add.run(source, file, ...values, now, now);
    else if (row.status !== "done" && row.status !== "skipped" && row.status !== "failed") q.refresh.run(...values, now, row.id);
    return status;
  }

  // ---- the import folder ----

  function scanFolder() {
    if (!fs.existsSync(folder)) throw new Error(`The import folder doesn't exist: ${folder}`);
    const files = walk(folder);
    const set = new Set(files);
    let found = 0;
    transaction(db, () => {
      for (const file of files) {
        if (!VIDEO_EXT.test(file)) continue;
        found++;
        const dir = path.dirname(file);
        const stem = path.basename(file).replace(VIDEO_EXT, "");
        const rel = path.relative(folder, file).split(path.sep);
        const playlist = rel.length > 1 ? rel[0].slice(0, 120) : null;
        const sidecars = [];
        const near = (name) => { const f = path.join(dir, name); return set.has(f) ? f : null; };

        let info = {};
        let infoPath = near(`${stem}.info.json`) || (files.filter((f) => path.dirname(f) === dir && VIDEO_EXT.test(f)).length === 1 ? near("info.json") : null);
        const raw = infoPath ? readJson(infoPath) : null;
        if (raw) {
          info = isOldInfo(raw) ? fromOldInfo(raw) : clean({ ...raw, comments: undefined, formats: undefined, requested_formats: undefined, thumbnails: undefined });
          sidecars.push(infoPath);
        } else infoPath = null;
        if (!info.id) info.id = idFromName(stem) || undefined;
        if (!info.title && !raw) info.title = stem.replace(/\s*\[[A-Za-z0-9_-]{11}\]\s*/, " ").trim() || undefined;
        const thumb = THUMB_EXT.map((e) => near(`${stem}${e}`) || near(`${stem}-thumb${e}`)).find(Boolean) || near("thumb.jpg");
        if (thumb) sidecars.push(thumb);
        const comments = near(`${stem}.comments.json`);
        if (comments) sidecars.push(comments);
        upsert("folder", file, { info: clean(info), thumb, infoPath, sidecars, playlist });
      }
      // Files that were taken out of the folder before importing.
      for (const r of q.pending.all("folder")) if (!set.has(r.path)) q.gone.run("folder", r.path);
    });
    lookupSoon();
    return { found };
  }

  // ---- a Better-YT 1.x library ----

  function oldRoots(root) {
    const abs = path.resolve(String(root || ""));
    const ok = fs.existsSync(path.join(abs, "meta")) && fs.existsSync(path.join(abs, "media"));
    if (!ok) throw new Error("That folder doesn’t look like a Better-YT 1.x data folder. Choose the one that contains “media”, “meta” and “system”.");
    return { root: abs, meta: path.join(abs, "meta"), media: path.join(abs, "media"), system: path.join(abs, "system") };
  }

  function scanOld(root) {
    const r = oldRoots(root);
    const progress = readJson(path.join(r.system, "progress.json")) || {};
    const history = readJson(path.join(r.system, "watch-history.json"));
    const watched = new Map();
    for (const e of history?.entries || []) if (e && e.videoId) watched.set(e.videoId, e.completedAt || Date.now());
    const oldSettings = readJson(path.join(r.system, "settings.json")) || {};
    const likedIds = new Set((oldSettings.playlists || []).find((p) => p && p.id === "liked")?.videoIds || []);
    let missing = 0;
    // 1.x could hold the same YouTube video more than once (each with its own ID).
    // They become one video here, keeping the likes, progress and lists of all of them.
    const byVideo = new Map();
    for (const file of walk(r.meta)) {
      if (path.basename(file) !== "info.json") continue;
      const o = readJson(file);
      if (!isOldInfo(o) || !o.mediaPath) continue;
      const media = path.resolve(r.media, o.mediaPath);
      if (!media.startsWith(r.media + path.sep) || !fs.existsSync(media)) { missing++; continue; }
      const thumb = o.thumbPath ? path.resolve(r.media, o.thumbPath) : null;
      const p = progress[o.id];
      const done = p?.completed ? Number(p.updated) || Date.now() : null;
      const one = {
        info: fromOldInfo(o), media, infoPath: file, oldIds: [o.id],
        thumb: thumb && thumb.startsWith(r.media + path.sep) && fs.existsSync(thumb) ? thumb : null,
        liked: o.reaction === "like" || likedIds.has(o.id),
        progress: p && !p.completed && Number.isFinite(Number(p.position)) ? { position: Number(p.position), duration: Number(p.duration) || null, at: Number(p.updated) || 0 } : null,
        watchedAt: watched.get(o.id) || done || null,
      };
      const key = one.info.id || `file:${media}`;
      const had = byVideo.get(key);
      if (!had) { byVideo.set(key, one); continue; }
      had.oldIds.push(o.id);
      had.liked ||= one.liked;
      had.thumb ||= one.thumb;
      if (one.progress && (!had.progress || one.progress.at > had.progress.at)) had.progress = one.progress;
      had.watchedAt = Math.max(had.watchedAt || 0, one.watchedAt || 0) || null;
    }
    transaction(db, () => {
      for (const v of byVideo.values()) {
        upsert("old", v.media, {
          info: v.info, thumb: v.thumb, infoPath: v.infoPath, oldId: v.oldIds[0],
          extra: clean({
            liked: v.liked || undefined,
            progress: v.progress ? { position: v.progress.position, duration: v.progress.duration } : undefined,
            watchedAt: v.watchedAt || undefined,
            oldIds: v.oldIds.length > 1 ? v.oldIds : undefined,
          }),
        });
      }
    });
    const found = byVideo.size;
    settings.set("oldLibraryPath", r.root);
    lookupSoon();
    return {
      found, missing, playlists: (oldSettings.playlists || []).filter((p) => p && p.id !== "liked" && p.videoIds?.length).length,
      subscriptions: (oldSettings.channelSubscriptions || []).length, accounts: (readJson(path.join(r.system, "accounts.json"))?.users || []).length,
      clips: Object.keys(readJson(path.join(r.system, "clips.json"))?.clips || {}).length,
    };
  }

  // ---- looking up missing details on YouTube ----

  function lookupSoon() {
    if (looking) return;
    looking = true;
    (async () => {
      try {
        for (let row = q.next.get(); row; row = q.next.get()) {
          const known = JSON.parse(row.info);
          try {
            const found = await ytdlp.videoInfo(config, row.video_id);
            const merged = clean({
              ...known, id: found.id, title: found.title, description: found.description, channel: found.channel || found.uploader,
              channel_id: found.channel_id, channel_url: found.channel_url, upload_date: found.upload_date, duration: found.duration,
              view_count: found.view_count, like_count: found.like_count, width: known.width, height: known.height, webpage_url: found.webpage_url,
            });
            q.setInfo.run(merged.id, JSON.stringify(merged), statusFor(merged) === "ready" ? "ready" : "failed", Date.now(), row.id);
          } catch (err) {
            q.status.run("failed", err.message, Date.now(), row.id);
          }
          await sleep(1500);
        }
      } finally {
        looking = false;
      }
    })();
  }

  // ---- filing ----

  async function fetchThumb(id) {
    if (config.offline) return null;
    const dir = path.join(config.dataDir, "cache", "import");
    fs.mkdirSync(dir, { recursive: true });
    for (const name of ["maxresdefault", "hqdefault"]) {
      try {
        const res = await fetch(`https://i.ytimg.com/vi/${id}/${name}.jpg`, { signal: AbortSignal.timeout(10000) });
        if (!res.ok || !(res.headers.get("content-type") || "").startsWith("image/")) continue;
        const file = path.join(dir, `${id}.jpg`);
        fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
        return file;
      } catch { /* try the next size */ }
    }
    return null;
  }

  function commentsFor(row) {
    const companion = JSON.parse(row.sidecars || "[]").find((f) => f.endsWith(".comments.json"));
    if (companion) { const c = readJson(companion); if (Array.isArray(c)) return c; }
    const raw = row.info_path ? readJson(row.info_path) : null;
    if (!raw) return null;
    if (isOldInfo(raw)) return fromOldComments(raw.comments);
    return Array.isArray(raw.comments) ? raw.comments : null;
  }

  async function fileOne(row, { copy, addedBy, lists }) {
    const info = JSON.parse(row.info);
    if (!fs.existsSync(row.path)) throw new Error("The file is no longer there.");
    let thumb = row.thumb && fs.existsSync(row.thumb) ? row.thumb : null;
    let fetched = null;
    if (!thumb) thumb = fetched = await fetchThumb(info.id);
    const result = library.addFiles({ info, video: row.path, thumb, comments: commentsFor(row), storage: "keep", addedBy, copy });
    if (fetched && fs.existsSync(fetched)) fs.rmSync(fetched, { force: true });
    if (result.existed) throw new Error("This video is already in the library.");
    // The folder is a drop zone: what came with the video goes too.
    if (row.source === "folder") {
      for (const f of JSON.parse(row.sidecars || "[]")) { try { if (f !== row.thumb) fs.unlinkSync(f); } catch { /* already gone */ } }
      removeEmptyFolders(path.dirname(row.path), folder);
    }
    const extra = JSON.parse(row.extra || "{}");
    if (row.playlist) lists.addTo(lists.playlistNamed(addedBy, row.playlist), info.id, info);
    if (extra.liked) lists.addTo(lists.special(addedBy, "liked"), info.id, info);
    if (extra.progress || extra.watchedAt) {
      const dur = extra.progress?.duration || info.duration || null;
      const done = Boolean(extra.watchedAt) && !(extra.progress && extra.progress.position > 0);
      db.prepare(`INSERT INTO watch_progress (account_id, video_id, position, duration, completed, updated_at) VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT DO NOTHING`).run(addedBy, info.id, done ? dur || 0 : extra.progress.position, dur, done ? 1 : 0, extra.watchedAt || Date.now());
    }
  }

  function removeEmptyFolders(dir, stopAt) {
    while (dir.startsWith(stopAt + path.sep)) {
      try {
        if (fs.readdirSync(dir).filter((f) => f !== ".DS_Store").length) return;
        fs.rmSync(dir, { recursive: true });
      } catch { return; }
      dir = path.dirname(dir);
    }
  }

  /** Account-level things from a 1.x library: playlists, subscriptions, accounts. */
  function finishOld(addedBy, lists) {
    const root = settings.get("oldLibraryPath");
    if (!root) return null;
    let r;
    try { r = oldRoots(root); } catch { return null; }
    const oldSettings = readJson(path.join(r.system, "settings.json")) || {};
    const ids = new Map();
    for (const x of q.doneOld.all()) {
      ids.set(x.old_id, x.video_id);
      for (const other of JSON.parse(x.extra || "{}").oldIds || []) ids.set(other, x.video_id);
    }
    const out = { playlists: 0, subscriptions: 0, accounts: 0, clips: 0, pinned: 0, topics: 0 };

    for (const p of oldSettings.playlists || []) {
      if (!p || p.id === "liked" || !Array.isArray(p.videoIds)) continue;
      const items = [...new Set(p.videoIds.map((id) => ids.get(id)).filter(Boolean))];
      if (!items.length) continue;
      const list = lists.playlistNamed(addedBy, String(p.name || "Playlist").slice(0, 120));
      for (const id of items) lists.addTo(list, id, library.get(id) || {});
      out.playlists++;
    }

    const now = Date.now();
    const mode = oldSettings.channelAutoDownload?.enabled === false ? "none" : "new";
    for (const s of oldSettings.channelSubscriptions || []) {
      const id = typeof s === "object" && s ? (CHANNEL_ID.test(s.channelId || "") ? s.channelId : channelIdFromUrl(s.channelUrl)) : null;
      if (!id) continue;
      if (!q.channel.get(id)) {
        let dir = L.channelPaths({ channelName: s.name || id, channelId: id }).dir;
        if (q.folderUsed.get(dir)) dir = L.channelPaths({ channelName: id, channelId: id }).dir;
        q.addChannel.run(id, String(s.name || id).slice(0, 200), s.channelUrl || null, dir, now, now);
      }
      out.subscriptions += Number(db.prepare("INSERT OR IGNORE INTO subscriptions (account_id, channel_id, mode, created_at) VALUES (?, ?, ?, ?)").run(addedBy, id, mode, now).changes);
    }

    // Pinned videos are kept for good.
    for (const old of oldSettings.pinnedVideoIds || []) {
      const id = ids.get(old);
      if (id) out.pinned += Number(db.prepare("UPDATE videos SET pinned = 1, storage = 'keep', pending_delete_at = NULL, pending_reason = NULL WHERE id = ? AND pinned = 0").run(id).changes);
    }

    // Clips were start and end times on a video; here they're cut into their own files.
    if (clips) {
      for (const c of Object.values(readJson(path.join(r.system, "clips.json"))?.clips || {})) {
        const id = c && ids.get(c.videoId);
        if (id && clips.importClip({ videoId: id, start: c.start, end: c.end, title: c.title }, addedBy)) out.clips++;
      }
    }

    // Interests someone added by hand become topics for suggestions; automatic ones are worked out again here.
    if (recommender) {
      for (const t of readJson(path.join(r.system, "interests.json"))?.topics || []) {
        if (!t || t.source !== "user" || (t.state && t.state !== "active") || typeof t.label !== "string") continue;
        try { recommender.addTopic(addedBy, t.label, "general"); out.topics++; } catch { /* too long, too many, or topics are off */ }
      }
    }

    // Passwords use the same format, so moved accounts sign in as before.
    const people = readJson(path.join(r.system, "accounts.json"))?.users || [];
    for (const u of people) {
      if (!u || !u.email || db.prepare("SELECT 1 FROM accounts WHERE email = ?").get(String(u.email))) continue;
      const hash = /^scrypt\$\d+\$\d+\$\d+\$[^$]+\$[^$]+$/.test(u.passwordHash || "") ? u.passwordHash : null;
      const role = ["admin", "member", "guest"].includes(u.role) ? u.role : "member";
      const name = String(u.displayName || u.email.split("@")[0]).slice(0, 80);
      db.prepare("INSERT INTO accounts (name, email, password_hash, role, status, created_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(name, String(u.email).slice(0, 254), hash, role, u.status === "disabled" ? "disabled" : "active", Number(u.createdAt) || now);
      out.accounts++;
    }
    return out;
  }

  function run({ mode, addedBy, lists }) {
    if (job.running) throw new Error("An import is already running.");
    const rows = q.ready.all();
    if (!rows.length) throw new Error("Nothing is ready to import.");
    Object.assign(job, { running: true, total: rows.length, done: 0, failed: 0, current: null, finishedAt: null, note: null });
    (async () => {
      for (const row of rows) {
        job.current = JSON.parse(row.info).title || path.basename(row.path);
        try {
          await fileOne(row, { copy: row.source === "old" && mode !== "move", addedBy, lists });
          q.status.run("done", null, Date.now(), row.id);
          job.done++;
        } catch (err) {
          q.status.run("failed", err.message, Date.now(), row.id);
          job.failed++;
          log(`[import] ${row.path}: ${err.message}`);
        }
      }
      try {
        if (rows.some((r) => r.source === "old")) {
          const f = finishOld(addedBy, lists);
          if (f) {
            const n = (count, one) => `${count} ${one}${count === 1 ? "" : "s"}`;
            const parts = [n(f.playlists, "playlist"), n(f.subscriptions, "subscription"), n(f.accounts, "account"),
              f.clips ? `${n(f.clips, "clip")} (being cut now)` : null, f.pinned ? n(f.pinned, "kept video") : null, f.topics ? n(f.topics, "topic") : null].filter(Boolean);
            job.note = `Also brought over ${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}.`;
          }
        }
      } catch (err) {
        log(`[import] finishing the old library: ${err.message}`);
        job.note = `Videos are in, but playlists and accounts couldn’t be brought over: ${err.message}`;
      }
      Object.assign(job, { running: false, current: null, finishedAt: Date.now() });
    })();
    return job;
  }

  /** A person's edit to one row: a YouTube ID (looked up) or details by hand. */
  function edit(id, body) {
    const row = q.get.get(id);
    if (!row || row.status === "done") throw new H.HttpError(404, "That import doesn’t exist.");
    const info = JSON.parse(row.info);
    const text = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : undefined);
    let lookup = false;
    if (body.videoId !== undefined) {
      const fromLink = /(?:v=|youtu\.be\/|shorts\/|^)([A-Za-z0-9_-]{11})(?:[?&#]|$)/.exec(String(body.videoId).trim());
      if (!fromLink) throw new H.HttpError(400, "Enter a YouTube video ID or link.");
      if (fromLink[1] !== info.id) { info.id = fromLink[1]; lookup = !body.title; }
    }
    if (body.title !== undefined) info.title = text(body.title, 300) || info.title;
    if (body.channelId !== undefined) {
      if (!CHANNEL_ID.test(body.channelId)) throw new H.HttpError(400, "A channel ID starts with UC and is 24 characters long.");
      info.channel_id = body.channelId;
      info.channel = text(body.channel, 200) || q.channel.get(body.channelId)?.name || info.channel || body.channelId;
    }
    if (body.uploadDate !== undefined) {
      const d = String(body.uploadDate).replace(/-/g, "");
      if (d && !/^\d{8}$/.test(d)) throw new H.HttpError(400, "Enter the upload date as YYYY-MM-DD.");
      if (d) info.upload_date = d;
    }
    if (body.description !== undefined) info.description = text(body.description, 20000);
    const status = lookup ? (statusFor(info) === "needs-id" ? "needs-id" : "lookup") : statusFor(info) === "lookup" ? "failed" : statusFor(info);
    q.setInfo.run(info.id || null, JSON.stringify(clean(info)), status, Date.now(), row.id);
    if (status === "failed") q.status.run("failed", "Add the title and channel, or check the YouTube ID.", Date.now(), row.id);
    if (status === "lookup") lookupSoon();
  }

  function state() {
    const rows = q.all.all().map((r) => {
      const info = JSON.parse(r.info);
      return {
        id: r.id, source: r.source, file: r.source === "folder" ? path.relative(folder, r.path) : path.basename(path.dirname(r.path)) + path.sep + path.basename(r.path),
        status: r.status, error: r.error, videoId: info.id || null, title: info.title || null, channel: info.channel || null, channelId: info.channel_id || null,
        uploadDate: info.upload_date || null, playlist: r.playlist, hasThumb: Boolean(r.thumb),
      };
    });
    const counts = {};
    for (const r of rows) counts[r.status] = (counts[r.status] || 0) + 1;
    return { folder, oldPath: settings.get("oldLibraryPath", null), rows, counts, job: { ...job }, looking, channels: q.channels.all() };
  }

  return {
    folder, state, scanFolder, scanOld, edit, run,
    skip: (id) => q.status.run("skipped", null, Date.now(), Number(id)).changes > 0,
    unskip: (id) => { const r = q.get.get(Number(id)); if (r && r.status === "skipped") q.status.run(statusFor(JSON.parse(r.info)) === "lookup" ? "failed" : statusFor(JSON.parse(r.info)), null, Date.now(), r.id); },
    retryLookups() { db.prepare("UPDATE imports SET status = 'lookup', error = NULL WHERE status = 'failed' AND video_id IS NOT NULL").run(); lookupSoon(); },
    clearDone: () => db.prepare("DELETE FROM imports WHERE status = 'done'").run().changes,
  };
}

function registerImport({ router, db, importer, lists, admin }) {
  router.get("/api/import", (req) => (admin(req), importer.state()));
  router.post("/api/import/scan", async (req) => {
    admin(req);
    const body = await H.readJson(req);
    // One field for both: the import folder (or nothing) scans that; any other folder must be a Better-YT 1.x data folder.
    const wanted = String(body.path ?? "").trim();
    const isFolder = body.source === "folder" || (body.source !== "old" && (!wanted || path.resolve(wanted) === path.resolve(importer.state().folder)));
    try {
      return isFolder ? { kind: "folder", ...importer.scanFolder() } : { kind: "old", ...importer.scanOld(wanted) };
    } catch (err) {
      if (!isFolder && body.source !== "old" && /doesn’t look like/.test(err.message)) {
        throw new H.HttpError(400, `That isn’t the import folder (${importer.state().folder}) or a Better-YT 1.x data folder.`);
      }
      throw new H.HttpError(400, err.message);
    }
  });
  router.put("/api/import/:id", async (req) => {
    admin(req);
    importer.edit(Number(req.params.id), await H.readJson(req));
    return { ok: true };
  });
  router.post("/api/import/:id/skip", (req) => (admin(req), { ok: importer.skip(req.params.id) }));
  router.post("/api/import/:id/unskip", (req) => (admin(req), importer.unskip(req.params.id), { ok: true }));
  router.post("/api/import/retry", (req) => (admin(req), importer.retryLookups(), { ok: true }));
  router.post("/api/import/clear", (req) => (admin(req), { removed: importer.clearDone() }));
  router.post("/api/import/run", async (req) => {
    const a = admin(req);
    const { mode } = await H.readJson(req);
    try {
      return { job: importer.run({ mode: mode === "move" ? "move" : "copy", addedBy: a.id, lists }) };
    } catch (err) {
      throw new H.HttpError(409, err.message);
    }
  });
}

module.exports = { createImporter, registerImport, idFromName, fromOldInfo, fromOldComments };
