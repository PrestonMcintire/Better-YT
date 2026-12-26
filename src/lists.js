/**
 * Each person's lists: Watch later, Liked, Saved, and their own playlists (some
 * saved from YouTube). Items may be videos that aren't downloaded yet, so a
 * little about each is kept with the item.
 */
const H = require("./http");
const ytdlp = require("./ytdlp");
const { transaction } = require("./db");
const { parseLink, VIDEO_ID, CHANNEL_ID } = require("./lib/links");

const SPECIAL = { later: "Watch later", liked: "Liked", saved: "Saved" };
// Lists whose videos are downloaded (if they aren't yet) and kept.
const KEEPS = new Set(["later", "saved"]);
const MAX_ITEMS = 5000;

function registerLists({ router, db, config, library, downloads, signedIn, canDownload, onSaved = () => {} }) {
  const q = {
    special: db.prepare("SELECT * FROM lists WHERE account_id = ? AND kind = ?"),
    addList: db.prepare("INSERT INTO lists (account_id, kind, name, source_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)"),
    list: db.prepare("SELECT * FROM lists WHERE id = ? AND account_id = ?"),
    bySource: db.prepare("SELECT * FROM lists WHERE account_id = ? AND source_id = ?"),
    mine: db.prepare(`SELECT l.*, COUNT(i.video_id) AS count,
        (SELECT video_id FROM list_items WHERE list_id = l.id ORDER BY position LIMIT 1) AS first
      FROM lists l LEFT JOIN list_items i ON i.list_id = l.id WHERE l.account_id = ? AND l.kind = 'playlist'
      GROUP BY l.id ORDER BY l.updated_at DESC`),
    rename: db.prepare("UPDATE lists SET name = ?, updated_at = ? WHERE id = ?"),
    touch: db.prepare("UPDATE lists SET updated_at = ? WHERE id = ?"),
    remove: db.prepare("DELETE FROM lists WHERE id = ?"),
    items: db.prepare(`SELECT i.*, p.position AS p_pos, p.duration AS p_dur, p.completed, p.updated_at AS watched_at
      FROM list_items i LEFT JOIN watch_progress p ON p.video_id = i.video_id AND p.account_id = ?
      WHERE i.list_id = ? ORDER BY i.position`),
    last: db.prepare("SELECT MAX(position) AS n FROM list_items WHERE list_id = ?"),
    first: db.prepare("SELECT MIN(position) AS n FROM list_items WHERE list_id = ?"),
    has: db.prepare("SELECT 1 FROM list_items WHERE list_id = ? AND video_id = ?"),
    addItem: db.prepare(`INSERT INTO list_items (list_id, video_id, title, channel, channel_id, duration, position, added_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT DO NOTHING`),
    removeItem: db.prepare("DELETE FROM list_items WHERE list_id = ? AND video_id = ?"),
    clearItems: db.prepare("DELETE FROM list_items WHERE list_id = ?"),
    order: db.prepare("UPDATE list_items SET position = ? WHERE list_id = ? AND video_id = ?"),
    containing: db.prepare("SELECT l.id, l.kind FROM list_items i JOIN lists l ON l.id = i.list_id WHERE l.account_id = ? AND i.video_id = ?"),
    listed: db.prepare("SELECT cv.title, cv.duration, c.id AS channel_id, c.name AS channel FROM channel_videos cv JOIN channels c ON c.id = cv.channel_id WHERE cv.video_id = ? LIMIT 1"),
    cached: db.prepare("SELECT value FROM cache WHERE key = ?"),
  };

  function special(accountId, kind) {
    let l = q.special.get(accountId, kind);
    if (!l) {
      const now = Date.now();
      q.addList.run(accountId, kind, SPECIAL[kind], null, now, now);
      l = q.special.get(accountId, kind);
    }
    return l;
  }

  /** "later", "liked", "saved" or a playlist number that belongs to this person. */
  function listOf(accountId, key) {
    if (Object.hasOwn(SPECIAL, key)) return special(accountId, key);
    const l = /^\d{1,12}$/.test(key) ? q.list.get(Number(key), accountId) : null;
    if (!l) throw new H.HttpError(404, "That list doesn’t exist.");
    return l;
  }

  const text = (v, max) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);

  /** What is known about a video, best source first. */
  function describe(id, given = {}) {
    const saved = library.get(id);
    if (saved) return { title: saved.title, channel: saved.channel, channelId: saved.channelId, duration: saved.duration };
    const listed = q.listed.get(id);
    if (listed) return { title: listed.title, channel: listed.channel, channelId: listed.channel_id, duration: listed.duration };
    const c = q.cached.get(`video:${id}`);
    const cached = c ? JSON.parse(c.value) : {};
    return {
      title: text(cached.title, 300) || text(given.title, 300) || "YouTube video",
      channel: text(cached.channel, 200) || text(given.channel, 200),
      channelId: CHANNEL_ID.test(cached.channelId || given.channelId || "") ? cached.channelId || given.channelId : null,
      duration: Number.isFinite(cached.duration) ? cached.duration : Number.isFinite(given.duration) ? Math.round(given.duration) : null,
    };
  }

  function addItems(list, items, { front = false } = {}) {
    let pos = front ? (q.first.get(list.id).n ?? 1) - 1 : (q.last.get(list.id).n ?? 0) + 1;
    let added = 0;
    const now = Date.now();
    for (const it of items) {
      const d = describe(it.id, it);
      added += Number(q.addItem.run(list.id, it.id, d.title, d.channel, d.channelId, d.duration, pos, now).changes);
      onSaved(it.id);
      pos += front ? -1 : 1;
    }
    q.touch.run(now, list.id);
    return added;
  }

  function card(r) {
    const inLibrary = library.has(r.video_id);
    return {
      id: r.video_id, title: r.title, channel: r.channel, channelId: r.channel_id, duration: r.duration, inLibrary,
      thumb: inLibrary ? `/media/thumb/${r.video_id}` : `/media/yt-thumb/${r.video_id}`,
      queue: inLibrary ? null : downloads.statusOf(r.video_id),
      progress: r.p_pos != null ? { position: r.p_pos, duration: r.p_dur, completed: Boolean(r.completed), at: r.watched_at } : null,
    };
  }

  const summary = (l) => ({ id: l.kind === "playlist" ? l.id : l.kind, kind: l.kind, name: l.name, sourceId: l.source_id, count: l.count, thumb: l.first ? (library.has(l.first) ? `/media/thumb/${l.first}` : `/media/yt-thumb/${l.first}`) : null });

  function itemsFrom(body) {
    return (Array.isArray(body.items) ? body.items : body.id ? [body] : []).slice(0, MAX_ITEMS).filter((it) => it && VIDEO_ID.test(it.id));
  }

  /** Watch later and Saved keep videos: one that isn't downloaded yet is queued. */
  function keepForLater(account, items) {
    if (account.role === "guest") return 0;
    const missing = items.filter((it) => !library.has(it.id)).map((it) => ({ id: it.id, title: describe(it.id, it).title }));
    return missing.length ? downloads.add(missing, { storage: "keep", addedBy: account.id }).added : 0;
  }

  // ---- routes ----

  router.get("/api/lists", (req) => {
    const a = signedIn(req);
    return { lists: q.mine.all(a.id).map(summary) };
  });

  router.post("/api/lists", async (req) => {
    const a = signedIn(req);
    const body = await H.readJson(req);
    const name = text(body.name, 120);
    if (!name) throw new H.HttpError(400, "Give the playlist a name.");
    const now = Date.now();
    const id = Number(q.addList.run(a.id, "playlist", name, null, now, now).lastInsertRowid);
    const list = q.list.get(id, a.id);
    const items = itemsFrom(body);
    if (items.length) transaction(db, () => addItems(list, items));
    return { list: summary({ ...list, count: items.length }) };
  });

  router.get("/api/lists/:id", (req) => {
    const a = signedIn(req);
    const l = listOf(a.id, req.params.id);
    const items = q.items.all(a.id, l.id).map(card);
    return { list: summary({ ...l, count: items.length, first: items[0]?.id }), items };
  });

  router.put("/api/lists/:id", async (req) => {
    const a = signedIn(req);
    const l = listOf(a.id, req.params.id);
    if (l.kind !== "playlist") throw new H.HttpError(400, "This list can’t be renamed.");
    const name = text((await H.readJson(req)).name, 120);
    if (!name) throw new H.HttpError(400, "Give the playlist a name.");
    q.rename.run(name, Date.now(), l.id);
    return { ok: true };
  });

  router.delete("/api/lists/:id", (req) => {
    const a = signedIn(req);
    const l = listOf(a.id, req.params.id);
    if (l.kind !== "playlist") throw new H.HttpError(400, "This list can’t be deleted.");
    q.remove.run(l.id);
    return { ok: true };
  });

  router.post("/api/lists/:id/items", async (req) => {
    const a = signedIn(req);
    const l = listOf(a.id, req.params.id);
    const body = await H.readJson(req);
    const items = itemsFrom(body);
    if (!items.length) throw new H.HttpError(400, "Nothing to add.");
    const added = transaction(db, () => addItems(l, items, { front: l.kind !== "playlist" }));
    const queued = KEEPS.has(l.kind) ? keepForLater(a, items) : 0;
    return { added, queued };
  });

  router.delete("/api/lists/:id/items/:video", (req) => {
    const a = signedIn(req);
    const l = listOf(a.id, req.params.id);
    return { ok: q.removeItem.run(l.id, req.params.video).changes > 0 };
  });

  router.post("/api/lists/:id/order", async (req) => {
    const a = signedIn(req);
    const l = listOf(a.id, req.params.id);
    const { ids } = await H.readJson(req);
    if (!Array.isArray(ids)) throw new H.HttpError(400, "Send the new order.");
    transaction(db, () => ids.slice(0, MAX_ITEMS).forEach((id, i) => q.order.run(i + 1, l.id, String(id))));
    q.touch.run(Date.now(), l.id);
    return { ok: true };
  });

  /** Where a video is saved, for the Save menu and the Like button. */
  router.get("/api/videos/:id/saved", (req) => {
    const a = signedIn(req);
    if (!VIDEO_ID.test(req.params.id)) throw new H.HttpError(404, "Not found.");
    return savedState(a.id, req.params.id);
  });

  function savedState(accountId, videoId) {
    const rows = q.containing.all(accountId, videoId);
    return {
      later: rows.some((r) => r.kind === "later"),
      liked: rows.some((r) => r.kind === "liked"),
      saved: rows.some((r) => r.kind === "saved"),
      playlists: rows.filter((r) => r.kind === "playlist").map((r) => r.id),
    };
  }

  /** Saves a YouTube playlist as a list of your own, and can download it too. */
  router.post("/api/lists/import", async (req) => {
    const a = signedIn(req);
    const body = await H.readJson(req);
    const link = parseLink(body.link);
    if (!link || link.kind !== "playlist") throw new H.HttpError(400, "That isn’t a YouTube playlist link.");
    if (body.download && a.role === "guest") throw new H.HttpError(403, "Guests can’t download videos.");
    let found;
    try {
      found = await ytdlp.listEntries(config, link.url);
    } catch (err) {
      throw new H.HttpError(502, err.message);
    }
    const entries = found.entries.slice(0, MAX_ITEMS).map((e) => ({ id: e.id, title: e.title, channel: e.channel, channelId: e.channelId, duration: e.duration }));
    const now = Date.now();
    const list = transaction(db, () => {
      let l = q.bySource.get(a.id, link.id);
      if (l) q.clearItems.run(l.id);
      else {
        const id = Number(q.addList.run(a.id, "playlist", text(found.title, 120) || "YouTube playlist", link.id, now, now).lastInsertRowid);
        l = q.list.get(id, a.id);
      }
      addItems(l, entries);
      return l;
    });
    const queued = body.download ? downloads.add(entries.map((e) => ({ id: e.id, title: e.title })), { storage: "keep", addedBy: a.id }).added : 0;
    return { list: summary({ ...list, count: entries.length, first: entries[0]?.id }), queued };
  });

  /** A person's playlist with this name, made if needed (used by imports). */
  function playlistNamed(accountId, name) {
    const found = db.prepare("SELECT * FROM lists WHERE account_id = ? AND kind = 'playlist' AND name = ? ORDER BY id LIMIT 1").get(accountId, name);
    if (found) return found;
    const now = Date.now();
    const id = Number(q.addList.run(accountId, "playlist", name, null, now, now).lastInsertRowid);
    return q.list.get(id, accountId);
  }
  const addTo = (list, id, info = {}) => addItems(list, [{ id, title: info.title, channel: info.channel, channelId: info.channel_id || info.channelId, duration: info.duration }]);

  return { savedState, special, playlistNamed, addTo };
}

module.exports = { registerLists };
