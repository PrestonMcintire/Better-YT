/**
 * The library: files a finished download into the fixed layout and records
 * it in the database. Files and rows are kept in step: if anything fails
 * part-way, the moved files go back and the row is not written.
 */
const fs = require("node:fs");
const path = require("node:path");
const L = require("./lib/layout");
const { tvshowNfo, episodeNfo } = require("./lib/nfo");
const { transaction } = require("./db");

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

function move(from, to) {
  if (fs.existsSync(to)) throw new Error(`Refusing to overwrite ${to}`);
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
    if (q.has.get(info.id)) return { video: q.get.get(info.id), existed: true };

    const videoFile = fs.readdirSync(dir).find((f) => /^video\.(mp4|mkv|webm|m4v|mov)$/.test(f));
    if (!videoFile) throw new Error("The downloader didn't produce a video file.");
    const ext = path.extname(videoFile).slice(1);
    const thumbSrc = path.join(dir, "thumb.jpg");
    const uploadDate = /^\d{8}$/.test(info.upload_date || "") ? info.upload_date : new Date().toISOString().slice(0, 10).replace(/-/g, "");
    const now = Date.now();
    const moved = [];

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

        move(path.join(dir, videoFile), abs(at(p.video)));
        moved.push([abs(at(p.video)), path.join(dir, videoFile)]);
        let thumb = null;
        if (fs.existsSync(thumbSrc)) {
          move(thumbSrc, abs(at(p.thumb)));
          moved.push([abs(at(p.thumb)), thumbSrc]);
          thumb = at(p.thumb);
        }
        const kept = pick(info);
        fs.writeFileSync(abs(at(p.info)), JSON.stringify(kept, null, 2));
        if (Array.isArray(info.comments) && info.comments.length) {
          fs.writeFileSync(abs(at(p.comments)), JSON.stringify(info.comments));
        }
        fs.writeFileSync(abs(at(p.nfo)), episodeNfo({
          title: info.title, showTitle: channel.name, plot: info.description, season, episode,
          uploadDate, durationSeconds: info.duration, id: info.id, url: info.webpage_url,
        }));

        const size = fs.statSync(abs(at(p.video))).size;
        q.addVideo.run(info.id, channel.id, String(info.title || info.id), info.description || null, uploadDate,
          Number.isFinite(info.duration) ? Math.round(info.duration) : null, season, episode, at(p.video), thumb, size,
          info.width || null, info.height || null, storage, addedBy || null, now);
        return { video: q.get.get(info.id), existed: false };
      });
    } catch (err) {
      for (const [to, from] of moved.reverse()) {
        try { fs.renameSync(to, from); } catch { /* leave it; logged below */ }
      }
      throw err;
    }
  }

  function publicVideo(r) {
    return {
      id: r.id, title: r.title, channel: r.channel, channelId: r.channel_id, duration: r.duration,
      uploadDate: r.upload_date, addedAt: r.added_at,
      thumb: r.has_thumb || r.thumb ? `/media/thumb/${r.id}` : null,
    };
  }

  return {
    abs,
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
  };
}

module.exports = { createLibrary, pick, KEEP_FIELDS };
