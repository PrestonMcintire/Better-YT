/**
 * Clips: short pieces cut from videos on the server. Each clip is its own
 * file, filed under the channel as a Season 00 special so Jellyfin and Plex
 * show it too:
 *
 *   channels/<Channel> [<id>]/Season 00/<Channel> - S00E0001 - <Title> [clip-xxxxxxxx].mp4
 *
 * with an .nfo, an .info.json (source video, start, end, who made it) and a
 * -thumb.jpg. Clips are re-encoded (H.264/AAC) so the cuts are exact, one at
 * a time in the background. They're never deleted automatically.
 */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const H = require("./http");
const L = require("./lib/layout");
const { episodeNfo } = require("./lib/nfo");
const { VIDEO_ID } = require("./lib/links");

const CLIP_ID = /^clip-[a-f0-9]{8}$/;
const DEFAULT_MAX = 90;
const MAX_CHOICES = [30, 60, 90, 120, 180, 300, 600];
const MIN_SECONDS = 1;

/** "83.4" → "1:23" */
const stamp = (s) => {
  const t = Math.floor(s);
  const h = Math.floor(t / 3600);
  const m = Math.floor((t % 3600) / 60);
  const sec = String(t % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
};

function runFfmpeg(config, args, { signal, timeoutMs = 60 * 60 * 1000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(config.ffmpegPath, ["-hide_banner", "-nostdin", "-loglevel", "error", "-y", ...args], { stdio: ["ignore", "ignore", "pipe"], signal });
    let err = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
    child.stderr.on("data", (c) => { err = (err + c.toString()).slice(-4000); });
    child.on("error", (e) => {
      clearTimeout(timer);
      if (e.name === "AbortError") return reject(Object.assign(new Error("Cancelled."), { cancelled: true }));
      reject(e.code === "ENOENT" ? new Error("The video converter (ffmpeg) isn't installed.") : e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) return resolve();
      if (signal?.aborted) return reject(Object.assign(new Error("Cancelled."), { cancelled: true }));
      const last = err.trim().split("\n").pop() || `exited with code ${code}`;
      reject(new Error(`The video converter failed: ${last.slice(0, 300)}`));
    });
  });
}

function createClips({ db, config, library, settings, log }) {
  const media = config.mediaDir;
  const abs = (rel) => {
    const full = path.resolve(media, rel);
    if (!full.startsWith(media + path.sep)) throw new Error("Path outside the media folder.");
    return full;
  };
  const q = {
    add: db.prepare(`INSERT INTO clips (id, video_id, channel_id, title, source_title, start_s, end_s, status, created_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'waiting', ?, ?)`),
    get: db.prepare(`SELECT k.*, c.name AS channel, c.folder, a.name AS creator FROM clips k JOIN channels c ON c.id = k.channel_id
      LEFT JOIN accounts a ON a.id = k.created_by WHERE k.id = ?`),
    all: db.prepare(`SELECT k.*, c.name AS channel, a.name AS creator FROM clips k JOIN channels c ON c.id = k.channel_id
      LEFT JOIN accounts a ON a.id = k.created_by ORDER BY k.created_at DESC LIMIT 1000`),
    ofChannel: db.prepare(`SELECT k.*, c.name AS channel, a.name AS creator FROM clips k JOIN channels c ON c.id = k.channel_id
      LEFT JOIN accounts a ON a.id = k.created_by WHERE k.channel_id = ? AND k.status = 'done' ORDER BY k.created_at DESC`),
    ofVideo: db.prepare(`SELECT k.*, c.name AS channel, a.name AS creator FROM clips k JOIN channels c ON c.id = k.channel_id
      LEFT JOIN accounts a ON a.id = k.created_by WHERE k.video_id = ? ORDER BY k.start_s`),
    next: db.prepare("SELECT id FROM clips WHERE status = 'waiting' ORDER BY created_at LIMIT 1"),
    making: db.prepare("UPDATE clips SET status = 'making', error = NULL WHERE id = ?"),
    failed: db.prepare("UPDATE clips SET status = 'failed', error = ? WHERE id = ?"),
    retry: db.prepare("UPDATE clips SET status = 'waiting', error = NULL WHERE id = ? AND status = 'failed'"),
    done: db.prepare("UPDATE clips SET status = 'done', episode = ?, file = ?, thumb = ?, size_bytes = ?, done_at = ? WHERE id = ?"),
    used: db.prepare("SELECT episode FROM clips WHERE channel_id = ? AND episode IS NOT NULL"),
    remove: db.prepare("DELETE FROM clips WHERE id = ?"),
    // A clip interrupted by a restart starts over.
    reset: db.prepare("UPDATE clips SET status = 'waiting' WHERE status = 'making'"),
  };
  q.reset.run();

  const maxSeconds = () => {
    const v = settings.get("clipMaxSeconds", DEFAULT_MAX);
    return MAX_CHOICES.includes(v) ? v : DEFAULT_MAX;
  };

  function shape(r, account) {
    if (!r) return null;
    return {
      id: r.id, videoId: r.video_id, title: r.title, sourceTitle: r.source_title,
      start: r.start_s, end: r.end_s, duration: Math.round((r.end_s - r.start_s) * 10) / 10,
      status: r.status, error: r.error, channel: r.channel, channelId: r.channel_id,
      creator: r.creator || null, createdAt: r.created_at, sizeBytes: r.size_bytes,
      mine: Boolean(account && r.created_by === account.id), sourceInLibrary: library.has(r.video_id),
      thumb: r.status === "done" && r.thumb ? `/media/clip/thumb/${r.id}` : library.has(r.video_id) ? `/media/thumb/${r.video_id}` : null,
      src: r.status === "done" ? `/media/clip/video/${r.id}` : null,
    };
  }

  /** Checks a request and queues the clip. */
  function create({ videoId, start, end, title }, account) {
    if (!VIDEO_ID.test(videoId || "")) throw new H.HttpError(400, "Choose a video to clip.");
    const video = library.get(videoId);
    if (!video) throw new H.HttpError(400, "Only videos on your server can be clipped. Download it first.");
    const s = Math.round(Number(start) * 10) / 10;
    const e = Math.round(Number(end) * 10) / 10;
    if (!Number.isFinite(s) || !Number.isFinite(e) || s < 0) throw new H.HttpError(400, "Choose where the clip starts and ends.");
    if (e - s < MIN_SECONDS) throw new H.HttpError(400, "A clip needs to be at least a second long.");
    if (e - s > maxSeconds() + 0.05) throw new H.HttpError(400, `Clips can be at most ${stamp(maxSeconds())} long.`);
    if (video.duration && e > video.duration + 1) throw new H.HttpError(400, "The clip ends after the video does.");
    const name = String(title ?? "").replace(/[\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120) || `${video.title} (${stamp(s)})`.slice(0, 120);
    const id = `clip-${crypto.randomBytes(4).toString("hex")}`;
    q.add.run(id, video.id, video.channelId, name, video.title, s, e, account.id, Date.now());
    db.prepare("UPDATE videos SET pending_delete_at = NULL, pending_reason = NULL WHERE id = ?").run(video.id);
    kick();
    return shape(q.get.get(id), account);
  }

  /**
   * Queues a clip brought over from Better-YT 1.x: same checks, but no length
   * limit (it was allowed there). Returns false for a clip that's already here.
   */
  function importClip({ videoId, start, end, title }, accountId) {
    const video = library.get(videoId);
    const s = Math.round(Number(start) * 10) / 10;
    const e = Math.round(Number(end) * 10) / 10;
    if (!video || !Number.isFinite(s) || !Number.isFinite(e) || s < 0 || e - s < MIN_SECONDS) return false;
    if (video.duration && e > video.duration + 1) return false;
    const name = String(title ?? "").replace(/[\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim().slice(0, 120) || `${video.title} (${stamp(s)})`.slice(0, 120);
    if (db.prepare("SELECT 1 FROM clips WHERE video_id = ? AND start_s = ? AND end_s = ? AND title = ?").get(video.id, s, e, name)) return false;
    q.add.run(`clip-${crypto.randomBytes(4).toString("hex")}`, video.id, video.channelId, name, video.title, s, e, accountId, Date.now());
    kick();
    return true;
  }

  // ---- the background job ----

  let running = false;
  let closed = false;
  const life = new AbortController();
  const workRoot = path.join(config.dataDir, "tmp", "clips");

  function kick() {
    if (running || closed) return;
    running = true;
    setImmediate(async () => {
      try {
        for (let row = q.next.get(); row && !closed; row = q.next.get()) await make(row.id);
      } finally {
        running = false;
      }
    });
  }

  async function make(id) {
    q.making.run(id);
    const r = q.get.get(id);
    const work = path.join(workRoot, id);
    try {
      const source = library.filePath(r.video_id, "video");
      if (!source || !fs.existsSync(source)) throw new Error("The video it comes from is no longer on the server.");
      fs.rmSync(work, { recursive: true, force: true });
      fs.mkdirSync(work, { recursive: true });
      const out = path.join(work, "clip.mp4");
      const thumb = path.join(work, "thumb.jpg");
      const length = Math.round((r.end_s - r.start_s) * 1000) / 1000;
      // Seeking before the input is fast and, because it's re-encoded, frame exact.
      await runFfmpeg(config, ["-ss", String(r.start_s), "-i", source, "-t", String(length),
        "-map", "0:v:0", "-map", "0:a:0?", "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p",
        "-c:a", "aac", "-b:a", "160k", "-movflags", "+faststart", out], { signal: life.signal });
      await runFfmpeg(config, ["-ss", String(Math.min(1, length / 2)), "-i", out, "-frames:v", "1", "-q:v", "3", thumb], { signal: life.signal })
        .catch((err) => log(`[clips] ${id}: no thumbnail: ${err.message}`));
      if (!fs.existsSync(out) || !fs.statSync(out).size) throw new Error("The video converter produced no file.");
      fileClip(r, out, fs.existsSync(thumb) ? thumb : null);
      log(`[clips] made ${id} from ${r.video_id} (${stamp(r.start_s)}–${stamp(r.end_s)})`);
    } catch (err) {
      if (err.cancelled) return;
      log(`[clips] ${id}: ${err.message}`);
      q.failed.run(err.message.slice(0, 500), id);
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
    }
  }

  function fileClip(r, out, thumb) {
    library.assertStorage();
    const episode = L.nextSpecial(q.used.all(r.channel_id).map((x) => x.episode));
    const p = L.episodePaths({ channelName: r.channel, channelId: r.channel_id, season: L.SPECIALS_SEASON, episode, title: r.title, id: r.id });
    const folder = path.posix.join(r.folder, L.seasonFolder(L.SPECIALS_SEASON));
    const at = (file) => path.posix.join(folder, path.posix.basename(file));
    fs.mkdirSync(abs(folder), { recursive: true });
    const written = [];
    const put = (rel, data) => { fs.writeFileSync(abs(rel), data, { flag: "wx" }); written.push(abs(rel)); };
    try {
      fs.copyFileSync(out, abs(at(p.video)), fs.constants.COPYFILE_EXCL);
      written.push(abs(at(p.video)));
      if (thumb) { fs.copyFileSync(thumb, abs(at(p.thumb)), fs.constants.COPYFILE_EXCL); written.push(abs(at(p.thumb))); }
      const today = new Date().toISOString().slice(0, 10).replace(/-/g, "");
      const url = `https://www.youtube.com/watch?v=${r.video_id}&t=${Math.floor(r.start_s)}s`;
      put(at(p.info), JSON.stringify({
        type: "clip", id: r.id, title: r.title, source: { id: r.video_id, title: r.source_title, url },
        start: r.start_s, end: r.end_s, createdBy: r.creator || null, createdAt: new Date(r.created_at).toISOString(),
      }, null, 2));
      put(at(p.nfo), episodeNfo({
        title: r.title, showTitle: r.channel, season: L.SPECIALS_SEASON, episode, uploadDate: today,
        plot: `Clip from “${r.source_title || r.video_id}”, ${stamp(r.start_s)}–${stamp(r.end_s)}.`,
        durationSeconds: r.end_s - r.start_s, url,
      }));
      q.done.run(episode, at(p.video), thumb ? at(p.thumb) : null, fs.statSync(abs(at(p.video))).size, Date.now(), r.id);
    } catch (err) {
      for (const f of written) fs.rmSync(f, { force: true });
      throw err;
    }
  }

  function remove(id) {
    const r = q.get.get(id);
    if (!r) return false;
    if (r.file) library.assertStorage();
    if (r.file) {
      const file = abs(r.file);
      const stem = file.replace(/\.[a-z0-9]{2,5}$/i, "");
      for (const f of [file, `${stem}.nfo`, `${stem}.info.json`, `${stem}-thumb.jpg`]) fs.rmSync(f, { force: true });
      try { if (!fs.readdirSync(path.dirname(file)).length) fs.rmdirSync(path.dirname(file)); } catch { /* not empty */ }
    }
    q.remove.run(id);
    return true;
  }

  const filePath = (id, kind) => {
    const r = q.get.get(id);
    const rel = r && r.status === "done" && (kind === "thumb" ? r.thumb : r.file);
    return rel ? abs(rel) : null;
  };

  kick();
  return {
    create, remove, filePath, maxSeconds, kick, shape,
    get: (id, account) => shape(q.get.get(id), account),
    row: (id) => q.get.get(id),
    all: (account) => q.all.all().map((r) => shape(r, account)),
    ofChannel: (channelId, account) => q.ofChannel.all(channelId).map((r) => shape(r, account)),
    ofVideo: (videoId, account) => q.ofVideo.all(videoId).map((r) => shape(r, account)),
    importClip,
    retry: (id) => {
      const ok = q.retry.run(id).changes > 0;
      if (ok) db.prepare("UPDATE videos SET pending_delete_at = NULL, pending_reason = NULL WHERE id = (SELECT video_id FROM clips WHERE id = ?)").run(id);
      kick();
      return ok;
    },
    /** Waits for nothing: stops the current cut, which starts over next time. */
    close: () => { closed = true; life.abort(); },
  };
}

function registerClips({ router, clips, settings, signedIn, canDownload }) {
  const idParam = (req) => {
    if (!CLIP_ID.test(req.params.id)) throw new H.HttpError(404, "That clip doesn’t exist.");
    return req.params.id;
  };
  const ownOrAdmin = (req) => {
    const a = canDownload(req);
    const r = clips.row(idParam(req));
    if (!r) throw new H.HttpError(404, "That clip doesn’t exist.");
    if (a.role !== "admin" && r.created_by !== a.id) throw new H.HttpError(403, "Only admins can change other people’s clips.");
    return r;
  };

  router.get("/api/clips", (req) => {
    const a = signedIn(req);
    const url = new URL(req.url, "http://local");
    const video = url.searchParams.get("video");
    const channel = url.searchParams.get("channel");
    const list = video && VIDEO_ID.test(video) ? clips.ofVideo(video, a)
      : channel && /^[A-Za-z0-9_-]{1,64}$/.test(channel) ? clips.ofChannel(channel, a) : clips.all(a);
    return { clips: list, maxSeconds: clips.maxSeconds() };
  });
  router.get("/api/clips/limits", (req) => (signedIn(req), { maxSeconds: clips.maxSeconds() }));
  router.post("/api/clips", async (req) => {
    const a = canDownload(req);
    return { clip: clips.create(await H.readJson(req), a) };
  });
  router.get("/api/clips/:id", (req) => {
    const a = signedIn(req);
    const clip = clips.get(idParam(req), a);
    if (!clip) throw new H.HttpError(404, "That clip doesn’t exist.");
    return { clip };
  });
  router.delete("/api/clips/:id", (req) => (ownOrAdmin(req), { ok: clips.remove(req.params.id) }));
  router.post("/api/clips/:id/retry", (req) => (ownOrAdmin(req), { ok: clips.retry(req.params.id) }));
  router.put("/api/clips/settings", async (req) => {
    const a = signedIn(req);
    if (a.role !== "admin") throw new H.HttpError(403, "Only admins can change this.");
    const { maxSeconds } = await H.readJson(req);
    if (!MAX_CHOICES.includes(maxSeconds)) throw new H.HttpError(400, "Choose one of the listed lengths.");
    settings.set("clipMaxSeconds", maxSeconds);
    return { maxSeconds };
  });
}

module.exports = { createClips, registerClips, CLIP_ID, MAX_CHOICES };
