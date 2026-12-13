/**
 * Keeps cleanable videos under the cache limit. Only videos stored as
 * "cache" can go (from "Download and play" or "Can be cleaned up"), and
 * never one that someone has in Watch later, Liked or a playlist, or has
 * watched in the last hour. The least recently used go first.
 *
 * Nothing disappears without warning: a video is marked "Pending deletion"
 * and deleted 24 hours later unless someone keeps or watches it.
 */
const fs = require("node:fs");
const path = require("node:path");
const H = require("./http");

const GRACE_MS = 24 * 60 * 60 * 1000;
const RECENT_MS = 60 * 60 * 1000;
const LOW_WATER = 0.9;
const RUN_EVERY_MS = 60 * 60 * 1000;

function createCleanup({ db, library, settings, log, auto = true, onRun = () => {} }) {
  const q = {
    cacheBytes: db.prepare("SELECT COALESCE(SUM(size_bytes), 0) AS n, COUNT(*) AS c FROM videos WHERE storage = 'cache'"),
    keptBytes: db.prepare("SELECT COALESCE(SUM(size_bytes), 0) AS n FROM videos WHERE storage != 'cache'"),
    // Least recently used first: the later of when it arrived and when anyone last watched it.
    candidates: db.prepare(`SELECT v.id, v.size_bytes, v.pending_delete_at,
        MAX(v.added_at, COALESCE((SELECT MAX(updated_at) FROM watch_progress p WHERE p.video_id = v.id), 0)) AS used
      FROM videos v
      WHERE v.storage = 'cache' AND NOT EXISTS (SELECT 1 FROM list_items i WHERE i.video_id = v.id)
      ORDER BY used ASC`),
    mark: db.prepare("UPDATE videos SET pending_delete_at = ? WHERE id = ? AND pending_delete_at IS NULL"),
    unmark: db.prepare("UPDATE videos SET pending_delete_at = NULL WHERE id = ?"),
    marked: db.prepare("SELECT id FROM videos WHERE pending_delete_at IS NOT NULL"),
    due: db.prepare("SELECT id FROM videos WHERE pending_delete_at IS NOT NULL AND pending_delete_at <= ?"),
    pending: db.prepare(`SELECT v.id, v.title, v.size_bytes, v.pending_delete_at, c.name AS channel FROM videos v JOIN channels c ON c.id = v.channel_id
      WHERE v.pending_delete_at IS NOT NULL ORDER BY v.pending_delete_at`),
    keep: db.prepare("UPDATE videos SET storage = 'keep', pending_delete_at = NULL WHERE id = ?"),
  };
  let lastRun = null;

  const limitBytes = () => {
    const gb = settings.get("cacheLimitGb", 50);
    return gb === null || gb === undefined ? null : gb * 1e9;
  };

  /** Marks what must go to get back under the limit, and deletes what's due. */
  function run(now = Date.now()) {
    const limit = limitBytes();
    const total = q.cacheBytes.get().n;
    const wanted = new Set();
    if (limit !== null && total > limit) {
      let freed = 0;
      const need = total - limit * LOW_WATER;
      for (const c of q.candidates.all()) {
        if (freed >= need) break;
        if (!c.pending_delete_at && now - c.used < RECENT_MS) continue;
        wanted.add(c.id);
        freed += c.size_bytes || 0;
      }
    }
    // Anything no longer needed (limit raised, saved to a list, kept) comes off the list.
    for (const { id } of q.marked.all()) if (!wanted.has(id)) q.unmark.run(id);
    let marked = 0;
    for (const id of wanted) marked += Number(q.mark.run(now + GRACE_MS, id).changes);
    let deleted = 0;
    for (const { id } of q.due.all(now)) {
      if (!wanted.has(id)) continue;
      try {
        library.remove(id);
        deleted++;
      } catch (err) {
        log(`[cleanup] couldn't delete ${id}: ${err.message}`);
      }
    }
    try { onRun(now); } catch (err) { log(`[cleanup] ${err.message}`); }
    if (marked || deleted) log(`[cleanup] ${marked} marked for deletion, ${deleted} deleted`);
    lastRun = { at: now, marked, deleted };
    return lastRun;
  }

  const state = () => {
    const c = q.cacheBytes.get();
    return {
      limitBytes: limitBytes(), cacheBytes: c.n, cacheVideos: c.c, keptBytes: q.keptBytes.get().n, lastRun,
      pending: q.pending.all().map((r) => ({ id: r.id, title: r.title, channel: r.channel, bytes: r.size_bytes, deleteAt: r.pending_delete_at, thumb: `/media/thumb/${r.id}` })),
    };
  };

  let timer = null;
  if (auto) {
    timer = setTimeout(function loop() { try { run(); } catch (err) { log(`[cleanup] ${err.message}`); } timer = setTimeout(loop, RUN_EVERY_MS); timer.unref(); }, 60 * 1000);
    timer.unref();
  }

  return {
    run, state,
    /** Someone is using it: it isn't deleted now (and becomes "recently used"). */
    touched: (id) => q.unmark.run(id),
    keep: (id) => q.keep.run(id).changes > 0,
    deleteNow(id) {
      if (!db.prepare("SELECT 1 FROM videos WHERE id = ? AND pending_delete_at IS NOT NULL").get(id)) return false;
      library.remove(id);
      return true;
    },
    close: () => clearTimeout(timer),
  };
}

function registerCleanup({ router, cleanup, admin }) {
  router.get("/api/cleanup", (req) => (admin(req), cleanup.state()));
  router.post("/api/cleanup/run", (req) => (admin(req), cleanup.run(), cleanup.state()));
  router.post("/api/cleanup/:id/keep", (req) => (admin(req), { ok: cleanup.keep(req.params.id) }));
  router.post("/api/cleanup/:id/delete", (req) => {
    admin(req);
    if (!cleanup.deleteNow(req.params.id)) throw new H.HttpError(404, "That video isn’t waiting to be deleted.");
    return { ok: true };
  });
}

module.exports = { createCleanup, registerCleanup, GRACE_MS };
