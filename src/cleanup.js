/**
 * Deletes videos to save space, in two ways:
 *
 * - The cache limit: only videos stored as "cache" (from "Download and play"
 *   or "Can be cleaned up") count. When they're over the limit, the least
 *   recently used go first.
 * - Channel keep rules, set by an admin per channel: keep only the newest N
 *   videos, or only ones downloaded in the last N days. These apply to every
 *   video of that channel, kept or not.
 *
 * Never deleted: anything someone has in Watch later, Liked, Saved or a playlist,
 * anything watched in the last hour, anything an admin chose to keep (pinned),
 * and clips (their own files). A video with a clip waiting or being made is
 * kept until that clip is finished. Nothing disappears without warning: a video is
 * marked "Pending deletion" and deleted 24 hours later unless someone keeps
 * or watches it.
 */
const fs = require("node:fs");
const path = require("node:path");
const H = require("./http");

const GRACE_MS = 24 * 60 * 60 * 1000;
const RECENT_MS = 60 * 60 * 1000;
const LOW_WATER = 0.9;
const RUN_EVERY_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const KEEP_RULES = ["newest:1", "newest:3", "newest:5", "newest:10", "newest:20", "newest:50", "newest:100", "days:7", "days:30", "days:90", "days:365"];
const USED = "MAX(v.added_at, COALESCE((SELECT MAX(updated_at) FROM watch_progress p WHERE p.video_id = v.id), 0))";
const CLIPPING = "EXISTS (SELECT 1 FROM clips k WHERE k.video_id = v.id AND k.status IN ('waiting', 'making'))";
const SAVED = `(EXISTS (SELECT 1 FROM list_items i WHERE i.video_id = v.id) OR ${CLIPPING})`;

function createCleanup({ db, library, settings, log, auto = true, onRun = () => {} }) {
  const q = {
    cacheBytes: db.prepare("SELECT COALESCE(SUM(size_bytes), 0) AS n, COUNT(*) AS c FROM videos WHERE storage = 'cache'"),
    keptBytes: db.prepare("SELECT COALESCE(SUM(size_bytes), 0) AS n FROM videos WHERE storage != 'cache'"),
    // Least recently used first: the later of when it arrived and when anyone last watched it.
    candidates: db.prepare(`SELECT v.id, v.size_bytes, v.pending_delete_at, ${USED} AS used
      FROM videos v
      WHERE v.storage = 'cache' AND v.pinned = 0 AND NOT ${SAVED}
      ORDER BY used ASC`),
    savedIn: db.prepare("SELECT DISTINCT l.kind FROM list_items i JOIN lists l ON l.id = i.list_id WHERE i.video_id = ?"),
    rules: db.prepare("SELECT id, keep_rule FROM channels WHERE keep_rule IS NOT NULL"),
    // A channel's videos, newest upload first.
    channelVideos: db.prepare(`SELECT v.id, v.added_at, v.pending_delete_at, v.pinned, ${USED} AS used, ${SAVED} AS saved
      FROM videos v WHERE v.channel_id = ? ORDER BY COALESCE(v.upload_date, '') DESC, v.added_at DESC, v.episode DESC`),
    setRule: db.prepare("UPDATE channels SET keep_rule = ? WHERE id = ?"),
    channelPending: db.prepare("SELECT COUNT(*) AS n FROM videos WHERE channel_id = ? AND pending_delete_at IS NOT NULL"),
    mark: db.prepare("UPDATE videos SET pending_delete_at = ?, pending_reason = ? WHERE id = ? AND pending_delete_at IS NULL"),
    reason: db.prepare("UPDATE videos SET pending_reason = ? WHERE id = ?"),
    unmark: db.prepare("UPDATE videos SET pending_delete_at = NULL, pending_reason = NULL WHERE id = ?"),
    marked: db.prepare("SELECT id FROM videos WHERE pending_delete_at IS NOT NULL"),
    due: db.prepare("SELECT id FROM videos WHERE pending_delete_at IS NOT NULL AND pending_delete_at <= ?"),
    pending: db.prepare(`SELECT v.id, v.title, v.size_bytes, v.pending_delete_at, v.pending_reason, c.name AS channel, c.keep_rule FROM videos v JOIN channels c ON c.id = v.channel_id
      WHERE v.pending_delete_at IS NOT NULL ORDER BY v.pending_delete_at`),
    keep: db.prepare("UPDATE videos SET storage = 'keep', pinned = 1, pending_delete_at = NULL, pending_reason = NULL WHERE id = ?"),
  };
  let lastRun = null;
  let lastProblem = null;

  const limitBytes = () => {
    const gb = settings.get("cacheLimitGb", 50);
    return gb === null || gb === undefined ? null : gb * 1e9;
  };

  /** Videos a channel's keep rule says should go. */
  function overRule(channelId, rule, now) {
    const [kind, n] = String(rule).split(":");
    const count = Number(n);
    const out = [];
    q.channelVideos.all(channelId).forEach((v, i) => {
      const over = kind === "newest" ? i >= count : kind === "days" ? now - v.added_at > count * DAY_MS : false;
      if (!over || v.saved || v.pinned) return;
      if (!v.pending_delete_at && now - v.used < RECENT_MS) return;
      out.push(v.id);
    });
    return out;
  }

  /** Marks what must go (channel rules, then the cache limit), and deletes what's due. */
  function run(now = Date.now()) {
    const problem = library.storageProblem();
    if (problem) {
      if (lastProblem !== problem) log(`[cleanup] ${problem}`);
      lastProblem = problem;
      try { onRun(now); } catch (err) { log(`[cleanup] ${err.message}`); }
      lastRun = { at: now, marked: 0, deleted: 0, paused: problem };
      return lastRun;
    }
    lastProblem = null;
    const wanted = new Map(); // id → why
    for (const r of q.rules.all()) {
      if (!KEEP_RULES.includes(r.keep_rule)) continue;
      for (const id of overRule(r.id, r.keep_rule, now)) wanted.set(id, "channel");
    }
    const limit = limitBytes();
    const total = q.cacheBytes.get().n;
    if (limit !== null && total > limit) {
      let freed = 0;
      const need = total - limit * LOW_WATER;
      for (const c of q.candidates.all()) {
        if (freed >= need) break;
        if (!c.pending_delete_at && now - c.used < RECENT_MS) continue;
        if (!wanted.has(c.id)) wanted.set(c.id, "cache");
        freed += c.size_bytes || 0;
      }
    }
    // Anything no longer needed (limit raised, rule changed, saved to a list, kept) comes off the list.
    for (const { id } of q.marked.all()) if (!wanted.has(id)) q.unmark.run(id);
    let marked = 0;
    for (const [id, why] of wanted) {
      const n = Number(q.mark.run(now + GRACE_MS, why, id).changes);
      if (!n) q.reason.run(why, id);
      marked += n;
    }
    let deleted = 0;
    for (const { id } of q.due.all(now)) {
      if (!wanted.has(id)) continue;
      try {
        if (library.storageProblem()) break;
        if (library.remove(id)) deleted++;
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
      paused: library.storageProblem(),
      limitBytes: limitBytes(), cacheBytes: c.n, cacheVideos: c.c, keptBytes: q.keptBytes.get().n, lastRun,
      pending: q.pending.all().map((r) => ({
        id: r.id, title: r.title, channel: r.channel, bytes: r.size_bytes, deleteAt: r.pending_delete_at, thumb: `/media/thumb/${r.id}`,
        reason: r.pending_reason === "channel" ? "channel" : "cache", rule: r.pending_reason === "channel" ? r.keep_rule : null,
      })),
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
    /** Sets (or clears, with null) a channel's keep rule and applies it. Returns how many of its videos are now pending deletion. */
    setChannelRule(channelId, rule, now = Date.now()) {
      if (rule !== null && !KEEP_RULES.includes(rule)) throw new H.HttpError(400, "Unknown keep choice.");
      if (!q.setRule.run(rule, channelId).changes) throw new H.HttpError(404, "Not found.");
      run(now);
      return q.channelPending.get(channelId).n;
    },
    /** Which kinds of list hold the video ("liked", "later", "saved", "playlist"), for anyone. */
    savedIn: (id) => q.savedIn.all(id).map((r) => r.kind),
    deleteNow(id) {
      if (!db.prepare("SELECT 1 FROM videos WHERE id = ? AND pending_delete_at IS NOT NULL").get(id)) return false;
      // Saved since it was marked: never delete it, take it off the list instead.
      if (q.savedIn.all(id).length) { q.unmark.run(id); return false; }
      if (db.prepare("SELECT 1 FROM clips WHERE video_id = ? AND status IN ('waiting', 'making') LIMIT 1").get(id)) {
        q.unmark.run(id);
        throw new H.HttpError(409, "A clip is waiting or being made from this video. Delete the video after the clip is finished.");
      }
      library.remove(id);
      return true;
    },
    close: () => clearTimeout(timer),
  };
}

function registerCleanup({ router, cleanup, library, admin }) {
  router.get("/api/cleanup", (req) => (admin(req), cleanup.state()));
  router.post("/api/cleanup/run", (req) => (admin(req), cleanup.run(), cleanup.state()));
  router.post("/api/cleanup/:id/keep", (req) => (admin(req), { ok: cleanup.keep(req.params.id) }));
  router.post("/api/cleanup/:id/delete", (req) => {
    admin(req);
    if (!cleanup.deleteNow(req.params.id)) throw new H.HttpError(404, "That video isn’t waiting to be deleted. If someone saved it, it’s kept.");
    return { ok: true };
  });
  /** Admins: keep only the newest N videos of a channel, or ones downloaded in the last N days (null keeps everything). */
  router.put("/api/channels/:id/keep", async (req) => {
    admin(req);
    const rule = (await H.readJson(req)).rule ?? null;
    return { rule, pending: cleanup.setChannelRule(req.params.id, rule) };
  });
  /** Admins: delete a video and its files from the server now. */
  // A video someone liked or saved is only deleted when the admin confirms it (?saved=delete).
  router.delete("/api/videos/:id", (req) => {
    admin(req);
    const saved = cleanup.savedIn(req.params.id);
    if (saved.length && new URL(req.url, "http://local").searchParams.get("saved") !== "delete") {
      throw new H.HttpError(409, `Someone has this video in ${saved.map((k) => ({ liked: "Liked", later: "Watch later", saved: "Saved", playlist: "a playlist" })[k]).join(", ")}.`);
    }
    if (!library.remove(req.params.id)) throw new H.HttpError(404, "That video isn’t on the server.");
    return { ok: true };
  });
}

module.exports = { createCleanup, registerCleanup, GRACE_MS, KEEP_RULES };
