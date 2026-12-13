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

function createDownloads({ db, config, library, log = console.log, sleep, onFiled = () => {} }) {
  const settings = createSettings(db);
  const wait = sleep || ((ms, signal) => new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(t), resolve()), { once: true });
  }));
  const incoming = path.join(config.mediaDir, ".incoming");
  const q = {
    get: db.prepare("SELECT * FROM downloads WHERE id = ?"),
    next: db.prepare("SELECT * FROM downloads WHERE status = 'waiting' ORDER BY position LIMIT 1"),
    waiting: db.prepare("SELECT * FROM downloads WHERE status = 'waiting' ORDER BY position"),
    current: db.prepare("SELECT * FROM downloads WHERE status = 'downloading' LIMIT 1"),
    history: db.prepare(`SELECT * FROM downloads WHERE status IN ('done', 'failed') ORDER BY finished_at DESC LIMIT ${HISTORY_LIMIT}`),
    queued: db.prepare("SELECT 1 FROM downloads WHERE video_id = ? AND status IN ('waiting', 'downloading')"),
    maxPos: db.prepare("SELECT COALESCE(MAX(position), 0) AS p FROM downloads"),
    minPos: db.prepare("SELECT COALESCE(MIN(position), 0) AS p FROM downloads WHERE status = 'waiting'"),
    queuedFor: db.prepare("SELECT status FROM downloads WHERE video_id = ? ORDER BY id DESC LIMIT 1"),
    insert: db.prepare("INSERT INTO downloads (url, video_id, title, storage, status, position, added_by, added_at) VALUES (?, ?, ?, ?, 'waiting', ?, ?, ?)"),
    start: db.prepare("UPDATE downloads SET status = 'downloading', progress = 0, error = NULL WHERE id = ?"),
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
        if (library.has(it.id) || q.queued.get(it.id)) { skipped.push(it.id); continue; }
        pos += 1;
        const info = q.insert.run(`https://www.youtube.com/watch?v=${it.id}`, it.id, it.title || null, storage === "cache" ? "cache" : "keep", pos, addedBy, Date.now());
        added.push(Number(info.lastInsertRowid));
      }
    });
    poke();
    return { added: added.length, skipped: skipped.length };
  }

  async function runOne(item) {
    const dir = path.join(incoming, String(item.id));
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    const controller = new AbortController();
    const job = { id: item.id, controller, requeue: false };
    active = job;
    q.start.run(item.id);
    let lastSaved = 0;
    try {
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
        },
      });
      try {
        await attempt(false);
      } catch (err) {
        if (err.cancelled || !ytdlp.NEEDS_FALLBACK.test(err.raw || "")) throw err;
        log(`[download] ${item.video_id}: retrying with another player client`);
        for (const f of fs.readdirSync(dir)) fs.rmSync(path.join(dir, f), { recursive: true, force: true });
        await attempt(true);
      }
      const { video, existed } = library.addDownloaded({ dir, storage: item.storage, addedBy: item.added_by });
      q.finish.run("done", existed ? "Already in your library." : null, 1, video.title, Date.now(), item.id);
      try { onFiled(video); } catch (err) { log(`[download] after filing: ${err.message}`); }
      log(`[download] ${existed ? "skipped (already in library)" : "saved"} ${video.id} ${video.title}`);
    } catch (err) {
      if (err.cancelled && (stopped || job.requeue)) {
        q.requeue.run(-1, item.id);
      } else {
        q.finish.run("failed", err.cancelled ? "Cancelled." : err.message, null, null, Date.now(), item.id);
        log(`[download] failed ${item.video_id}: ${err.raw || err.message}`);
      }
    } finally {
      active = null;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }

  async function loop() {
    for (;;) {
      if (stopped) return;
      const t = timing();
      const item = t.running ? q.next.get() : null;
      if (!item) {
        await new Promise((resolve) => (wake = resolve));
        wake = null;
        continue;
      }
      try {
        await runOne(item);
      } catch (err) {
        // Something outside the download itself (such as a full disk): fail this one, keep the queue going.
        log(`[download] couldn't run ${item.video_id}: ${err.message}`);
        try { q.finish.run("failed", err.message, null, null, Date.now(), item.id); } catch { /* database trouble too */ }
        await wait(5000);
      }
      if (stopped) return;
      if (q.next.get()) {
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
      return {
        ...timing(),
        current: current ? publicItem(current) : null,
        waiting: q.waiting.all().map(publicItem),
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
      if (active && active.id === Number(id)) active.controller.abort();
    },
    remove: (id) => q.remove.run(Number(id)).changes > 0,
    retry(id) {
      const r = q.get.get(Number(id));
      if (!r || r.status !== "failed") return false;
      q.requeue.run(q.maxPos.get().p + 1, r.id);
      poke();
      return true;
    },
    retryFailed() {
      const ids = q.failed.all().map((r) => r.id);
      transaction(db, () => { let p = q.maxPos.get().p; for (const id of ids) q.requeue.run(++p, id); });
      poke();
      return ids.length;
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
