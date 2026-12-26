/**
 * The library: files a finished download into the fixed layout and records
 * it in the database. Files and rows are kept in step: if anything fails
 * part-way, the moved files go back and the row is not written.
 */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const L = require("./lib/layout");
const H = require("./http");
const { tvshowNfo, episodeNfo } = require("./lib/nfo");
const { transaction, settings: createSettings } = require("./db");

/** The fields of yt-dlp's info.json worth keeping beside the video. */
const KEEP_FIELDS = [
  "id", "title", "description", "channel", "channel_id", "channel_url", "uploader", "uploader_id",
  "upload_date", "timestamp", "duration", "view_count", "like_count", "comment_count", "tags", "categories",
  "chapters", "width", "height", "fps", "vcodec", "acodec", "webpage_url", "age_limit", "live_status", "availability",
];

function pick(info) {
  const out = {};
  for (const k of KEEP_FIELDS) if (info[k] !== undefined && info[k] !== null) out[k] = info[k];
  return out;
}

function move(from, to, copy = false) {
  if (fs.existsSync(to)) throw new Error(`Refusing to overwrite ${to}`);
  if (copy) return fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
  try {
    fs.renameSync(from, to);
  } catch (err) {
    if (err.code !== "EXDEV") throw err;
    fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL);
    fs.unlinkSync(from);
  }
}

function createLibrary({ db, config }) {
  const media = config.mediaDir;
  const abs = (rel) => {
    const full = path.resolve(media, rel);
    if (!full.startsWith(media + path.sep)) throw new Error("Path outside the media folder.");
    return full;
  };
  const q = {
    has: db.prepare("SELECT 1 FROM videos WHERE id = ?"),
    channel: db.prepare("SELECT * FROM channels WHERE id = ?"),
    addChannel: db.prepare("INSERT INTO channels (id, name, url, description, folder, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)"),
    used: db.prepare("SELECT episode FROM videos WHERE channel_id = ? AND season = ?"),
    addVideo: db.prepare(`INSERT INTO videos (id, channel_id, title, description, upload_date, duration, season, episode, file, thumb, size_bytes, width, height, storage, added_by, added_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    list: db.prepare(`SELECT v.id, v.title, v.duration, v.upload_date, v.added_at, v.thumb IS NOT NULL AS has_thumb, c.id AS channel_id, c.name AS channel
      FROM videos v JOIN channels c ON c.id = v.channel_id ORDER BY v.added_at DESC LIMIT ? OFFSET ?`),
    get: db.prepare(`SELECT v.*, c.name AS channel FROM videos v JOIN channels c ON c.id = v.channel_id WHERE v.id = ?`),
  };

  // A disconnected network share can leave an empty folder behind. The marker
  // tells the real media folder apart from that empty mount point.
  const settings = createSettings(db);
  const marker = path.join(media, ".better-yt-media");
  const UNAVAILABLE = "The media folder is unavailable. Check that its drive is connected; downloads and cleanup will resume when it’s back.";

  function storageProblem() {
    try {
      const expected = settings.get("mediaStorageId");
      let current = null;
      try { current = fs.readFileSync(marker, "utf8").trim(); } catch { /* no marker */ }
      if (expected && current === expected) return null;
      // No marker yet (first start, or a library moved without hidden files), or a
      // different one: accept the folder only if the library's own files are in it.
      const known = db.prepare("SELECT file FROM videos UNION ALL SELECT file FROM clips WHERE file IS NOT NULL");
      let any = false;
      let found = false;
      for (const r of known.iterate()) {
        any = true;
        if (fs.existsSync(abs(r.file))) { found = true; break; }
      }
      if (any && !found) {
        for (const c of db.prepare("SELECT folder FROM channels").iterate()) {
          if (fs.existsSync(abs(path.posix.join(c.folder, "tvshow.nfo")))) { found = true; break; }
        }
        if (!found) return UNAVAILABLE;
      }
      if (!any) fs.mkdirSync(media, { recursive: true });
      const id = expected || current || crypto.randomBytes(16).toString("hex");
      if (id !== current) {
        const tmp = `${marker}.${process.pid}.tmp`;
        try {
          fs.writeFileSync(tmp, `${id}\n`, { mode: 0o644 });
          fs.renameSync(tmp, marker);
        } finally {
          fs.rmSync(tmp, { force: true });
        }
      }
      settings.set("mediaStorageId", id);
      return null;
    } catch {
      return UNAVAILABLE;
    }
  }

  function assertStorage() {
    const problem = storageProblem();
    if (problem) throw new H.HttpError(503, problem);
  }

  function readInfo(dir) {
    const file = path.join(dir, "info.info.json");
    if (!fs.existsSync(file)) throw new Error("The downloader didn't produce video details.");
    const info = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!L.VIDEO_ID.test(info.id || "")) throw new Error("The downloaded video has an unexpected ID.");
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(info.channel_id || "")) throw new Error("The downloaded video has no channel.");
    return info;
  }

  /**
   * Files a finished download (video.*, thumb.jpg, info.info.json in `dir`).
   * Returns the new library entry, or the existing one if already present.
   */
  function addDownloaded({ dir, storage, addedBy }) {
    const info = readInfo(dir);
    const videoFile = fs.readdirSync(dir).find((f) => /^video\.(mp4|mkv|webm|m4v|mov)$/.test(f));
    if (!q.has.get(info.id) && !videoFile) throw new Error("The downloader didn't produce a video file.");
    const thumb = path.join(dir, "thumb.jpg");
    return addFiles({
      info, video: videoFile && path.join(dir, videoFile), thumb: fs.existsSync(thumb) ? thumb : null,
      comments: Array.isArray(info.comments) ? info.comments : null, storage, addedBy,
    });
  }

  /**
   * Files a video from anywhere: `info` uses yt-dlp's field names and needs at
   * least id, title and channel_id. Files are moved, or copied with `copy`.
   * If anything fails part-way, moved files go back and no row is written.
   */
  function addFiles({ info, video, thumb = null, comments = null, storage = "keep", addedBy = null, copy = false }) {
    if (!L.VIDEO_ID.test(info.id || "")) throw new Error("The video has no valid YouTube ID.");
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(info.channel_id || "")) throw new Error("The video has no channel.");
    if (q.has.get(info.id)) return { video: q.get.get(info.id), existed: true };
    const ext = path.extname(video).slice(1).toLowerCase();
    if (!/^(mp4|mkv|webm|m4v|mov)$/.test(ext)) throw new Error("That isn't a video file Better-YT can play.");
    assertStorage();
    const uploadDate = /^\d{8}$/.test(info.upload_date || "") ? info.upload_date : new Date().toISOString().slice(0, 10).replace(/-/g, "");
    const now = Date.now();
    const moved = [];
    const written = [];

    try {
      return transaction(db, () => {
        let channel = q.channel.get(info.channel_id);
        if (!channel) {
          const cp = L.channelPaths({ channelName: info.channel || info.uploader || info.channel_id, channelId: info.channel_id });
          q.addChannel.run(info.channel_id, info.channel || info.uploader || info.channel_id, info.channel_url || null, null, cp.dir, now, now);
          channel = q.channel.get(info.channel_id);
        }
        // A channel followed before anything was downloaded has no folder yet.
        fs.mkdirSync(abs(channel.folder), { recursive: true });
        const nfo = abs(path.posix.join(channel.folder, "tvshow.nfo"));
        if (!fs.existsSync(nfo)) fs.writeFileSync(nfo, tvshowNfo({ title: channel.name, plot: channel.description, channelId: channel.id, url: channel.url }));
        const season = L.parseUploadDate(uploadDate).year;
        const episode = L.nextEpisode(uploadDate, q.used.all(channel.id, season).map((r) => r.episode));
        // The channel keeps the folder name it was first filed under.
        const p = L.episodePaths({ channelName: channel.name, channelId: channel.id, season, episode, title: info.title, id: info.id, ext });
        const folder = path.posix.join(channel.folder, path.posix.basename(p.dir));
        const at = (file) => path.posix.join(folder, path.posix.basename(file));
        fs.mkdirSync(abs(folder), { recursive: true });
        const put = (rel, text) => { fs.writeFileSync(abs(rel), text, { flag: "wx" }); written.push(abs(rel)); };

        move(video, abs(at(p.video)), copy);
        (copy ? written : moved).push(copy ? abs(at(p.video)) : [abs(at(p.video)), video]);
        let thumbRel = null;
        if (thumb && fs.existsSync(thumb)) {
          move(thumb, abs(at(p.thumb)), copy);
          (copy ? written : moved).push(copy ? abs(at(p.thumb)) : [abs(at(p.thumb)), thumb]);
          thumbRel = at(p.thumb);
        }
        put(at(p.info), JSON.stringify(pick(info), null, 2));
        if (Array.isArray(comments) && comments.length) put(at(p.comments), JSON.stringify(comments));
        put(at(p.nfo), episodeNfo({
          title: info.title, showTitle: channel.name, plot: info.description, season, episode,
          uploadDate, durationSeconds: info.duration, id: info.id, url: info.webpage_url || `https://www.youtube.com/watch?v=${info.id}`,
        }));

        const size = fs.statSync(abs(at(p.video))).size;
        q.addVideo.run(info.id, channel.id, String(info.title || info.id), info.description || null, uploadDate,
          Number.isFinite(info.duration) ? Math.round(info.duration) : null, season, episode, at(p.video), thumbRel, size,
          info.width || null, info.height || null, storage, addedBy || null, now);
        const pendingPins = settings.get("pendingPinnedVideos", []);
        if (pendingPins.includes(info.id)) {
          db.prepare("UPDATE videos SET storage = 'keep', pinned = 1 WHERE id = ?").run(info.id);
          const rest = pendingPins.filter((id) => id !== info.id);
          if (rest.length) settings.set("pendingPinnedVideos", rest);
          else settings.remove("pendingPinnedVideos");
        }
        return { video: q.get.get(info.id), existed: false };
      });
    } catch (err) {
      for (const [to, from] of moved.reverse()) {
        try { fs.renameSync(to, from); } catch { /* leave it */ }
      }
      for (const f of written) {
        try { fs.unlinkSync(f); } catch { /* already gone */ }
      }
      throw err;
    }
  }

  /** Deletes a video's files (video, thumbnail, NFO, details, comments) and its row. */
  function remove(id) {
    const r = q.get.get(id);
    if (!r) return false;
    assertStorage();
    if (db.prepare("SELECT 1 FROM clips WHERE video_id = ? AND status IN ('waiting', 'making') LIMIT 1").get(id)) {
      throw new H.HttpError(409, "A clip is waiting or being made from this video. Delete the video after the clip is finished.");
    }
    const file = abs(r.file);
    const dir = path.dirname(file);
    const stem = path.basename(file).replace(/\.[a-z0-9]{2,5}$/i, "");
    let names = [];
    try { names = fs.readdirSync(dir); } catch (err) {
      if (err.code !== "ENOENT") throw err;
      assertStorage();
    }
    for (const n of names) {
      if (n === path.basename(file) || n.startsWith(`${stem}.`) || n === `${stem}-thumb.jpg`) fs.rmSync(path.join(dir, n), { force: true });
    }
    if (r.thumb) fs.rmSync(abs(r.thumb), { force: true });
    assertStorage();
    db.prepare("DELETE FROM videos WHERE id = ?").run(id);
    try { if (!fs.readdirSync(dir).length) fs.rmdirSync(dir); } catch { /* not empty */ }
    return true;
  }

  function publicVideo(r) {
    return {
      id: r.id, title: r.title, channel: r.channel, channelId: r.channel_id, duration: r.duration,
      uploadDate: r.upload_date, addedAt: r.added_at,
      thumb: r.has_thumb || r.thumb ? `/media/thumb/${r.id}` : null,
    };
  }

  // Remember the media folder now, before a drive can be disconnected.
  storageProblem();

  return {
    abs,
    storageProblem,
    assertStorage,
    has: (id) => Boolean(q.has.get(id)),
    list: ({ limit = 60, offset = 0 } = {}) => q.list.all(Math.min(limit, 200), Math.max(offset, 0)).map(publicVideo),
    get(id) {
      const r = q.get.get(id);
      return r ? { ...publicVideo(r), description: r.description, width: r.width, height: r.height, storage: r.storage } : null;
    },
    /** Absolute path of a video's file or thumbnail, or null. */
    filePath(id, kind) {
      const r = q.get.get(id);
      const rel = r && (kind === "thumb" ? r.thumb : r.file);
      return rel ? abs(rel) : null;
    },
    addDownloaded,
    addFiles,
    remove,
  };
}

module.exports = { createLibrary, pick, KEEP_FIELDS };
