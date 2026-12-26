/**
 * The download queue: one video at a time, with a pause between downloads
 * so the pattern doesn't look automated. State lives in the database, so the
 * queue survives restarts; a download cut off by a restart goes back to the
 * front of the line.
 */
const fs = require("node:fs");
const path = require("node:path");
const ytdlp = require("./ytdlp");
const { settings: createSettings, transaction } = require("./db");

const HISTORY_LIMIT = 200;
const RETRY_DELAYS = [30 * 1000, 2 * 60 * 1000, 10 * 60 * 1000];
const TRANSIENT = new Set(["network", "timeout", "rate-limit", "proxy", "vpn", "ffmpeg-socks-merge"]);
const CHECK_EVERY_MS = 15 * 1000;

function createDownloads({ db, config, library, log = console.log, sleep, onFiled = () => {} }) {
  const settings = createSettings(db);
  const wait = sleep || ((ms, signal) => new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
  }));
  const incoming = path.join(config.mediaDir, ".incoming");
  const q = {
    get: db.prepare("SELECT * FROM downloads WHERE id = ?"),
    next: db.prepare("SELECT * FROM downloads WHERE status = 'waiting' AND (retry_at IS NULL OR retry_at <= ?) ORDER BY position LIMIT 1"),
    nextRetry: db.prepare("SELECT MIN(retry_at) AS at FROM downloads WHERE status = 'waiting' AND retry_at IS NOT NULL"),
    scheduleRetry: db.prepare("UPDATE downloads SET status = 'waiting', progress = NULL, error = ?, finished_at = NULL, retry_count = ?, retry_at = ? WHERE id = ?"),
    resetRetry: db.prepare("UPDATE downloads SET retry_count = 0, retry_at = NULL WHERE id = ?"),
    keepQueued: db.prepare("UPDATE downloads SET storage = 'keep' WHERE video_id = ? AND status IN ('waiting', 'downloading')"),
    keepVideo: db.prepare(`UPDATE videos SET storage = 'keep',
      pending_delete_at = CASE WHEN pending_reason = 'channel' THEN pending_delete_at ELSE NULL END,
      pending_reason = CASE WHEN pending_reason = 'channel' THEN pending_reason ELSE NULL END
      WHERE id = ? AND storage = 'cache'`),
    waiting: db.prepare("SELECT * FROM downloads WHERE status = 'waiting' ORDER BY position"),
    current: db.prepare("SELECT * FROM downloads WHERE status = 'downloading' LIMIT 1"),
    history: db.prepare(`SELECT * FROM downloads WHERE status IN ('done', 'failed') ORDER BY finished_at DESC LIMIT ${HISTORY_LIMIT}`),
    queued: db.prepare("SELECT 1 FROM downloads WHERE video_id = ? AND status IN ('waiting', 'downloading')"),
    maxPos: db.prepare("SELECT COALESCE(MAX(position), 0) AS p FROM downloads"),
    minPos: db.prepare("SELECT COALESCE(MIN(position), 0) AS p FROM downloads WHERE status = 'waiting'"),
    queuedFor: db.prepare("SELECT status FROM downloads WHERE video_id = ? ORDER BY id DESC LIMIT 1"),
    insert: db.prepare("INSERT INTO downloads (url, video_id, title, storage, status, position, added_by, added_at) VALUES (?, ?, ?, ?, 'waiting', ?, ?, ?)"),
    start: db.prepare("UPDATE downloads SET status = 'downloading', progress = 0, error = NULL, retry_at = NULL WHERE id = ?"),
    progress: db.prepare("UPDATE downloads SET progress = ? WHERE id = ?"),
    finish: db.prepare("UPDATE downloads SET status = ?, error = ?, progress = ?, title = COALESCE(?, title), finished_at = ? WHERE id = ?"),
    requeue: db.prepare("UPDATE downloads SET status = 'waiting', progress = NULL, error = NULL, finished_at = NULL, position = ? WHERE id = ?"),
    setPos: db.prepare("UPDATE downloads SET position = ? WHERE id = ? AND status = 'waiting'"),
    remove: db.prepare("DELETE FROM downloads WHERE id = ? AND status IN ('waiting', 'done', 'failed')"),
    clearWaiting: db.prepare("DELETE FROM downloads WHERE status = 'waiting'"),
    clearHistory: db.prepare("DELETE FROM downloads WHERE status IN ('done', 'failed')"),
    failed: db.prepare("SELECT id FROM downloads WHERE status = 'failed' ORDER BY finished_at"),
    recover: db.prepare("UPDATE downloads SET status = 'waiting', progress = NULL, position = -1 WHERE status = 'downloading'"),
    counts: db.prepare("SELECT SUM(status = 'waiting') AS waiting, SUM(status = 'failed') AS failed, SUM(status = 'downloading') AS active FROM downloads"),
  };

  let active = null; // { id, controller }
  let wake = null;
  let stopped = false;
  let lastBlocked = null;
  let diskFullUntil = 0;
  const minFree = config.minFreeBytes ?? 1000 * 1e6;
  const next = () => q.next.get(Date.now());

  /** Why downloads can't run now, or null. */
  function blocked() {
    const storage = library.storageProblem();
    if (storage) return { kind: "storage", message: storage };
    try {
      fs.accessSync(config.mediaDir, fs.constants.W_OK);
      const s = fs.statfsSync(config.mediaDir);
      const free = Number(s.bavail) * Number(s.bsize);
      if (minFree > 0 && free < minFree) {
        return { kind: "disk", message: `Downloads are paused: the media drive has less than ${Math.round(minFree / 1e6)} MB free. Free up space and downloads will resume.` };
      }
      if (Date.now() < diskFullUntil) {
        return { kind: "disk", message: "Downloads are paused because the media drive ran out of space. Free up space; downloads will try again shortly." };
      }
    } catch {
      return { kind: "storage", message: "The media folder can’t be written to. Downloads will resume when it’s available again." };
    }
    return null;
  }

  const timing = () => ({
    running: settings.get("queueRunning", true),
    delaySeconds: settings.get("queueDelaySeconds", 30),
    jitterSeconds: settings.get("queueJitterSeconds", 10),
  });

  function publicItem(r) {
    return { id: r.id, videoId: r.video_id, title: r.title || r.video_id || r.url, status: r.status, progress: r.progress, error: r.error, addedAt: r.added_at, finishedAt: r.finished_at };
  }

  /** Adds videos (by YouTube ID) to the end of the queue. Skips duplicates. */
  function add(items, { storage = "keep", addedBy = null, front = false } = {}) {
    const added = [];
    const skipped = [];
    transaction(db, () => {
      let pos = front ? q.minPos.get().p - items.length - 1 : q.maxPos.get().p;
      for (const it of items) {
        if (library.has(it.id) || q.queued.get(it.id)) {
          // Asking to keep a video upgrades a temporary download; never the other way round.
          if (storage !== "cache") {
            q.keepQueued.run(it.id);
            q.keepVideo.run(it.id);
          }
          skipped.push(it.id);
          continue;
        }
        pos += 1;
        const info = q.insert.run(`https://www.youtube.com/watch?v=${it.id}`, it.id, it.title || null, storage === "cache" ? "cache" : "keep", pos, addedBy, Date.now());
        added.push(Number(info.lastInsertRowid));
      }
    });
    poke();
    return { added: added.length, skipped: skipped.length };
  }

  /**
   * Puts a failed download back in the queue, unless the video is already
   * waiting or downloading, or is on the server by now: then the failed entry
   * is just cleared. Returns 1 if it was queued.
   */
  function requeueFailed(r, position) {
    if (r.video_id && (q.queued.get(r.video_id) || library.has(r.video_id))) {
      q.remove.run(r.id);
      return 0;
    }
    q.resetRetry.run(r.id);
    q.requeue.run(position, r.id);
    return 1;
  }

  const isDiskFull = (err) => err && (err.code === "ENOSPC" || err.code === "EDQUOT" || err.category === "disk-full");

  async function runOne(item) {
    const dir = path.join(incoming, String(item.id));
    library.assertStorage();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const controller = new AbortController();
    const job = { id: item.id, controller, requeue: false, blocked: null, cancelled: false };
    active = job;
    let monitor = null;
    let lastSaved = 0;
    let lastCheck = Date.now();
    const checkStorage = () => {
      if (job.blocked || job.cancelled || stopped) return;
      try {
        const problem = blocked();
        if (problem) {
          job.blocked = problem;
          controller.abort();
        }
      } catch (err) {
        log(`[download] couldn't check storage: ${err.message}`);
      }
    };
    try {
      q.start.run(item.id);
      monitor = setInterval(checkStorage, 5000);
      monitor.unref();
      const attempt = (fallback) => ytdlp.run(config, ytdlp.downloadArgs(config, {
        url: item.url, dir, fallback,
        quality: settings.get("quality", "1080p"),
        comments: settings.get("downloadComments", true),
      }), {
        signal: controller.signal,
        onLine(line) {
          const p = ytdlp.progressOf(line);
          if (p !== null && Date.now() - lastSaved > 750) {
            lastSaved = Date.now();
            q.progress.run(p, item.id);
          }
          if (Date.now() - lastCheck > 1000) {
            lastCheck = Date.now();
            checkStorage();
          }
        },
      });
      try {
        await attempt(false);
      } catch (err) {
        if (err.cancelled || job.blocked || !ytdlp.NEEDS_FALLBACK.test(err.raw || "")) throw err;
        log(`[download] ${item.video_id}: retrying with another player client`);
        library.assertStorage();
        for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f), { recursive: true, force: true });
        await attempt(true);
      }
      clearInterval(monitor);
      if (job.blocked) throw Object.assign(new Error(job.blocked.message), { cancelled: true });
      library.assertStorage();
      // Read it again: someone may have asked to keep it while it was downloading.
      const storage = q.get.get(item.id).storage;
      const { video, existed } = library.addDownloaded({ dir, storage, addedBy: item.added_by });
      if (existed && storage === "keep") q.keepVideo.run(video.id);
      q.finish.run("done", existed ? "Already in your library." : null, 1, video.title, Date.now(), item.id);
      q.resetRetry.run(item.id);
      try { onFiled(video); } catch (err) { log(`[download] after filing: ${err.message}`); }
      log(`[download] ${existed ? "skipped (already in library)" : "saved"} ${video.id} ${video.title}`);
    } catch (err) {
      const storageProblem = library.storageProblem();
      if (job.cancelled) {
        q.finish.run("failed", "Cancelled.", null, null, Date.now(), item.id);
      } else if (err.cancelled && (stopped || job.requeue)) {
        q.requeue.run(-1, item.id);
      } else if (job.blocked || storageProblem || isDiskFull(err)) {
        if (isDiskFull(err) && !storageProblem) diskFullUntil = Date.now() + 60 * 1000;
        const message = storageProblem || job.blocked?.message || "The drive is full — downloads will resume when there is space.";
        q.requeue.run(-1, item.id);
        db.prepare("UPDATE downloads SET error = ? WHERE id = ?").run(message, item.id);
        log(`[download] paused ${item.video_id}: ${message}`);
      } else {
        const count = q.get.get(item.id)?.retry_count || 0;
        if (!err.cancelled && err.retryable && TRANSIENT.has(err.category) && count < RETRY_DELAYS.length) {
          const delay = RETRY_DELAYS[count] * (err.category === "rate-limit" ? 2 : 1);
          const waitText = delay < 60000 ? `${Math.round(delay / 1000)} seconds` : `${Math.round(delay / 60000)} minutes`;
          q.scheduleRetry.run(`${err.message} Retry ${count + 1} of ${RETRY_DELAYS.length} in ${waitText}.`, count + 1, Date.now() + delay, item.id);
          log(`[download] ${item.video_id}: ${err.raw || err.message}; retrying in ${waitText}`);
        } else {
          q.finish.run("failed", err.cancelled ? "Cancelled." : err.message, null, null, Date.now(), item.id);
          log(`[download] failed ${item.video_id}: ${err.raw || err.message}`);
        }
      }
    } finally {
      clearInterval(monitor);
      active = null;
      // Never touch the underlying folder while the media drive is away.
      if (!library.storageProblem()) fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  /** Waits until poked or until the given time. */
  async function idle(ms = null) {
    let timer = null;
    await new Promise((resolve) => {
      wake = resolve;
      if (ms !== null) {
        timer = setTimeout(resolve, Math.max(1, Math.min(ms, 2147483647)));
        timer.unref();
      }
    });
    clearTimeout(timer);
    wake = null;
  }

  async function loop() {
    for (;;) {
      if (stopped) return;
      const t = timing();
      let item = t.running ? next() : null;
      const problem = item ? blocked() : null;
      if (problem) {
        if (lastBlocked !== problem.message) log(`[download] ${problem.message}`);
        lastBlocked = problem.message;
        item = null;
      } else if (item && lastBlocked) {
        log("[download] storage is available again; resuming downloads");
        lastBlocked = null;
      }
      if (!item) {
        let ms = problem ? CHECK_EVERY_MS : null;
        if (t.running && !problem) {
          const at = q.nextRetry.get().at;
          if (at != null) ms = at - Date.now();
        }
        await idle(ms);
        continue;
      }
      try {
        await runOne(item);
      } catch (err) {
        // Something outside the download itself (such as a full disk).
        log(`[download] couldn't run ${item.video_id}: ${err.message}`);
        try {
          if (isDiskFull(err)) diskFullUntil = Date.now() + 60 * 1000;
          if (library.storageProblem() || isDiskFull(err)) q.requeue.run(-1, item.id);
          else q.finish.run("failed", err.message, null, null, Date.now(), item.id);
        } catch { /* database trouble too */ }
        await wait(5000);
      }
      if (stopped) return;
      if (next()) {
        const pause = Math.max(0, t.delaySeconds + (Math.random() * 2 - 1) * t.jitterSeconds) * 1000;
        const ctl = new AbortController();
        wake = () => ctl.abort();
        await wait(pause, ctl.signal);
        wake = null;
      }
    }
  }

  function poke() {
    if (wake) wake();
  }

  q.recover.run();
  const finished = loop();

  return {
    add,
    /** Latest queue status for a video: waiting, downloading, done, failed or null. */
    statusOf: (videoId) => q.queuedFor.get(videoId)?.status || null,
    poke,
    state() {
      const current = q.current.get();
      const waiting = q.waiting.all();
      return {
        ...timing(),
        pausedReason: current || waiting.length ? blocked()?.message || null : null,
        current: current ? publicItem(current) : null,
        waiting: waiting.map(publicItem),
        history: q.history.all().map(publicItem),
      };
    },
    summary() {
      const c = q.counts.get();
      return { active: Boolean(c.active), waiting: c.waiting || 0, failed: c.failed || 0 };
    },
    setRunning(on) {
      settings.set("queueRunning", Boolean(on));
      if (!on && active) { active.requeue = true; active.controller.abort(); }
      poke();
    },
    setTiming({ delaySeconds, jitterSeconds }) {
      const clamp = (n, max) => Math.max(0, Math.min(max, Math.round(Number(n) || 0)));
      if (delaySeconds !== undefined) settings.set("queueDelaySeconds", clamp(delaySeconds, 86400));
      if (jitterSeconds !== undefined) settings.set("queueJitterSeconds", clamp(jitterSeconds, 3600));
    },
    /** Stops the current download (it's marked failed: "Cancelled"). */
    cancel(id) {
      if (active && active.id === Number(id)) {
        active.cancelled = true;
        active.controller.abort();
      }
    },
    remove: (id) => q.remove.run(Number(id)).changes > 0,
    retry(id) {
      const r = q.get.get(Number(id));
      if (!r || r.status !== "failed") return false;
      transaction(db, () => requeueFailed(r, q.maxPos.get().p + 1));
      poke();
      return true;
    },
    retryFailed() {
      const rows = q.failed.all().map((r) => q.get.get(r.id));
      let n = 0;
      transaction(db, () => { let p = q.maxPos.get().p; for (const r of rows) n += requeueFailed(r, ++p); });
      poke();
      return n;
    },
    /** New order for waiting items, as a list of IDs. */
    reorder(ids) {
      transaction(db, () => ids.forEach((id, i) => q.setPos.run(i + 1, Number(id))));
    },
    clear(what) {
      return (what === "waiting" ? q.clearWaiting : q.clearHistory).run().changes;
    },
    async close() {
      stopped = true;
      if (active) { active.requeue = true; active.controller.abort(); }
      poke();
      await finished;
    },
  };
}

module.exports = { createDownloads };
