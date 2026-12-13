/**
 * Channels and subscriptions. A channel's recent uploads are listed from
 * YouTube (cached), so a channel can be followed before anything from it is
 * downloaded. A checker looks for new uploads every hour and queues them for
 * subscriptions set to download new uploads.
 */
const fs = require("node:fs");
const path = require("node:path");
const L = require("./lib/layout");
const { tvshowNfo } = require("./lib/nfo");
const { parseLink } = require("./lib/links");
const ytdlp = require("./ytdlp");
const { transaction } = require("./db");

const CHECK_EVERY_MS = 60 * 60 * 1000;
const LIST_FRESH_MS = 24 * 60 * 60 * 1000;
const RECENT = 30;
const IMAGE_HOSTS = /(^|\.)(ggpht\.com|googleusercontent\.com|ytimg\.com)$/i;
const MODES = ["new", "all", "none"];

function createChannels({ db, config, library, downloads, log = console.log, autoCheck = true, pauseMs = 3000 }) {
  const q = {
    get: db.prepare("SELECT * FROM channels WHERE id = ?"),
    insert: db.prepare("INSERT INTO channels (id, name, url, description, folder, handle, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"),
    update: db.prepare("UPDATE channels SET description = COALESCE(?, description), handle = COALESCE(?, handle), url = COALESCE(url, ?), updated_at = ? WHERE id = ?"),
    listed: db.prepare("UPDATE channels SET listed_at = ? WHERE id = ?"),
    images: db.prepare("UPDATE channels SET avatar = COALESCE(?, avatar), banner = COALESCE(?, banner) WHERE id = ?"),
    known: db.prepare("SELECT 1 FROM channel_videos WHERE channel_id = ? AND video_id = ?"),
    addEntry: db.prepare("INSERT INTO channel_videos (channel_id, video_id, title, duration, list_order, first_seen) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET title = excluded.title, duration = COALESCE(excluded.duration, duration), list_order = excluded.list_order"),
    markNew: db.prepare("UPDATE channel_videos SET is_new = 1 WHERE channel_id = ? AND video_id = ?"),
    entries: db.prepare("SELECT * FROM channel_videos WHERE channel_id = ? ORDER BY first_seen DESC, list_order ASC LIMIT ?"),
    sub: db.prepare("SELECT * FROM subscriptions WHERE account_id = ? AND channel_id = ?"),
    subscribe: db.prepare("INSERT INTO subscriptions (account_id, channel_id, mode, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET mode = excluded.mode"),
    unsubscribe: db.prepare("DELETE FROM subscriptions WHERE account_id = ? AND channel_id = ?"),
    mine: db.prepare(`SELECT c.id, c.name, c.avatar IS NOT NULL AS has_avatar, s.mode, s.notify FROM subscriptions s JOIN channels c ON c.id = s.channel_id WHERE s.account_id = ? ORDER BY s.created_at`),
    followed: db.prepare("SELECT DISTINCT channel_id FROM subscriptions"),
    wantsNew: db.prepare("SELECT 1 FROM subscriptions WHERE channel_id = ? AND mode IN ('new', 'all') LIMIT 1"),
    feed: db.prepare(`SELECT cv.video_id, cv.title, cv.duration, cv.first_seen, c.id AS channel_id, c.name AS channel
      FROM channel_videos cv JOIN subscriptions s ON s.channel_id = cv.channel_id AND s.account_id = ? JOIN channels c ON c.id = cv.channel_id
      ORDER BY cv.first_seen DESC, cv.list_order ASC LIMIT ?`),
  };

  const abs = (rel) => library.abs(rel);

  function ensureChannel(meta) {
    const now = Date.now();
    const existing = q.get.get(meta.id);
    if (existing) {
      q.update.run(meta.description || null, meta.handle || null, meta.url || null, now, meta.id);
      return q.get.get(meta.id);
    }
    const cp = L.channelPaths({ channelName: meta.name, channelId: meta.id });
    q.insert.run(meta.id, meta.name, meta.url || null, meta.description || null, cp.dir, meta.handle || null, now, now);
    return q.get.get(meta.id);
  }

  /** Saves the channel's picture and banner where Jellyfin and Plex look. */
  async function saveImages(channel, meta) {
    const want = [["avatar", meta.avatar, "poster.jpg"], ["banner", meta.banner, "banner.jpg"]].filter(([k, url]) => url && !channel[k]);
    const saved = {};
    for (const [kind, url, name] of want) {
      try {
        const u = new URL(url);
        if (u.protocol !== "https:" || !IMAGE_HOSTS.test(u.hostname)) continue;
        const res = await fetch(u, { signal: AbortSignal.timeout(15000), redirect: "error" });
        const type = res.headers.get("content-type") || "";
        if (!res.ok || !type.startsWith("image/")) continue;
        const buf = Buffer.from(await res.arrayBuffer());
        if (buf.length > 8 * 1024 * 1024) continue;
        const rel = path.posix.join(channel.folder, name);
        fs.mkdirSync(abs(channel.folder), { recursive: true });
        fs.writeFileSync(abs(rel), buf);
        saved[kind] = rel;
      } catch (err) {
        log(`[channels] couldn't save ${kind} for ${channel.id}: ${err.message}`);
      }
    }
    if (saved.avatar || saved.banner) q.images.run(saved.avatar || null, saved.banner || null, channel.id);
  }

  /**
   * Lists a channel's uploads from YouTube and stores them. Returns the IDs
   * that weren't known before (empty on the very first listing).
   */
  async function refresh(link, { limit = RECENT } = {}) {
    const list = await ytdlp.listEntries(config, link.url, { limit });
    if (!list.channel) throw new Error("Couldn’t find that channel on YouTube.");
    const channel = ensureChannel(list.channel);
    const firstTime = !channel.listed_at;
    const now = Date.now();
    const fresh = [];
    transaction(db, () => {
      list.entries.forEach((e, i) => {
        if (!q.known.get(channel.id, e.id)) fresh.push(e);
        // On the first listing every video counts as "already there", oldest last.
        q.addEntry.run(channel.id, e.id, e.title, e.duration, i, firstTime ? now - i : now);
      });
      if (!firstTime) for (const e of fresh) q.markNew.run(channel.id, e.id);
      q.listed.run(now, channel.id);
    });
    const nfo = abs(path.posix.join(channel.folder, "tvshow.nfo"));
    if (fs.existsSync(abs(channel.folder)) && !fs.existsSync(nfo)) {
      fs.writeFileSync(nfo, tvshowNfo({ title: channel.name, plot: channel.description, channelId: channel.id, url: channel.url }));
    }
    await saveImages(q.get.get(channel.id), list.channel);
    return { channel: q.get.get(channel.id), fresh: firstTime ? [] : fresh, entries: list.entries };
  }

  const linkFor = (id) => ({ url: `https://www.youtube.com/channel/${id}/videos` });

  /** Checks every followed channel once, queuing new uploads where wanted. */
  async function checkAll() {
    for (const { channel_id: id } of q.followed.all()) {
      try {
        const { fresh } = await refresh(linkFor(id));
        if (fresh.length && q.wantsNew.get(id)) {
          downloads.add(fresh, { storage: "keep" });
          log(`[channels] ${fresh.length} new from ${id}`);
        }
      } catch (err) {
        log(`[channels] check failed for ${id}: ${err.message}`);
      }
      if (pauseMs) await new Promise((r) => setTimeout(r, pauseMs));
    }
  }

  let timer = null;
  if (autoCheck) {
    const loop = () => checkAll().finally(() => { timer = setTimeout(loop, CHECK_EVERY_MS); timer.unref(); });
    timer = setTimeout(loop, 60 * 1000);
    timer.unref();
  }

  function publicChannel(c, accountId) {
    const sub = accountId ? q.sub.get(accountId, c.id) : null;
    return {
      id: c.id, name: c.name, handle: c.handle, description: c.description, url: c.url,
      avatar: c.avatar ? `/media/channel/${c.id}/avatar` : null,
      banner: c.banner ? `/media/channel/${c.id}/banner` : null,
      subscribed: Boolean(sub), mode: sub ? sub.mode : null,
    };
  }

  return {
    refresh,
    checkAll,
    close: () => clearTimeout(timer),

    /** Follows a channel by link, handle or known ID. */
    async subscribe(accountId, text, mode = "new") {
      if (!MODES.includes(mode)) throw new Error("Unknown download choice.");
      const isId = /^UC[A-Za-z0-9_-]{22}$/.test(text || "");
      const known = isId ? q.get.get(text) : null;
      const link = isId ? linkFor(text) : parseLink(text);
      if (!link || (link.kind && link.kind !== "channel")) throw new Error("That isn’t a YouTube channel link.");
      let channel = known;
      if (!known || !known.listed_at || Date.now() - known.listed_at > LIST_FRESH_MS) channel = (await refresh(link)).channel;
      q.subscribe.run(accountId, channel.id, mode, Date.now());
      let queued = 0;
      if (mode === "all") {
        const all = await ytdlp.listEntries(config, linkFor(channel.id).url, { limit: 5000 });
        queued = downloads.add(all.entries, { storage: "keep", addedBy: accountId }).added;
      }
      return { channel: publicChannel(q.get.get(channel.id), accountId), queued };
    },

    setMode(accountId, channelId, mode) {
      if (!MODES.includes(mode)) throw new Error("Unknown download choice.");
      if (!q.sub.get(accountId, channelId)) throw new Error("You’re not subscribed to that channel.");
      q.subscribe.run(accountId, channelId, mode, Date.now());
    },

    unsubscribe: (accountId, channelId) => q.unsubscribe.run(accountId, channelId).changes > 0,

    mine: (accountId) => q.mine.all(accountId).map((c) => ({ id: c.id, name: c.name, mode: c.mode, notify: Boolean(c.notify), avatar: c.has_avatar ? `/media/channel/${c.id}/avatar` : null })),

    feed: (accountId, limit = 60) => q.feed.all(accountId, limit).map((r) => ({
      id: r.video_id, title: r.title, duration: r.duration, channel: r.channel, channelId: r.channel_id,
      inLibrary: library.has(r.video_id), thumb: library.has(r.video_id) ? `/media/thumb/${r.video_id}` : null,
    })),

    /** A channel page: details, plus its uploads merged with what's saved. */
    async page(channelId, accountId) {
      let c = q.get.get(channelId);
      if (!c) {
        try { c = (await refresh(linkFor(channelId))).channel; } catch { throw new Error("Couldn’t find that channel on YouTube."); }
      } else if (!c.listed_at || Date.now() - c.listed_at > LIST_FRESH_MS) {
        try { c = (await refresh(linkFor(channelId))).channel; } catch (err) { log(`[channels] ${channelId}: ${err.message}`); }
      }
      const listed = q.entries.all(channelId, 500).map((r) => ({ id: r.video_id, title: r.title, duration: r.duration, inLibrary: library.has(r.video_id) }));
      return { channel: publicChannel(c, accountId), listed };
    },

    summary(channelId, accountId) {
      const c = q.get.get(channelId);
      return c ? publicChannel(c, accountId) : null;
    },

    imagePath(channelId, kind) {
      const c = q.get.get(channelId);
      const rel = c && (kind === "banner" ? c.banner : c.avatar);
      return rel ? abs(rel) : null;
    },
  };
}

module.exports = { createChannels, MODES };
