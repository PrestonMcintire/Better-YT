/**
 * Personal things (preferences, your own account, the bell) and the admin's
 * things (server settings and other people's accounts).
 */
const fs = require("node:fs");
const crypto = require("node:crypto");
const H = require("./http");
const passwords = require("./lib/passwords");
const ytdlp = require("./ytdlp");
const { ROLES } = require("./accounts");

const SB_CATEGORIES = ["sponsor", "selfpromo", "interaction", "intro", "outro", "preview", "music_offtopic", "filler", "poi_highlight"];
const SB_MODES = ["skip", "ask", "show", "off"];

/** Every preference, its default, and what counts as a valid value. */
const REC_SOURCES = ["subscribed", "watched", "topics", "server"];

const PREFS = {
  showComments: { default: true, valid: (v) => typeof v === "boolean" },
  autoplay: { default: true, valid: (v) => typeof v === "boolean" },
  /** Dislike estimates from Return YouTube Dislike. Off unless someone turns it on: it tells that service which videos are opened. */
  dislikes: { default: false, valid: (v) => typeof v === "boolean" },
  /** Recommended videos on Home, worked out on this server. */
  recommendations: { default: true, valid: (v) => typeof v === "boolean" },
  /** How many recommendations are mixed into Home's "All". */
  recsInAll: { default: "some", valid: (v) => ["none", "few", "some", "many"].includes(v) },
  /** Where suggestions may come from. */
  recsSources: {
    default: { subscribed: true, watched: true, topics: true, server: true },
    valid: (v) => v && typeof v === "object" && !Array.isArray(v) && Object.entries(v).every(([k, on]) => REC_SOURCES.includes(k) && typeof on === "boolean"),
  },
  sponsorblock: {
    default: { sponsor: "skip", selfpromo: "skip", interaction: "skip", intro: "ask", outro: "ask", preview: "show", music_offtopic: "off", filler: "off", poi_highlight: "show" },
    valid: (v) => v && typeof v === "object" && Object.entries(v).every(([k, m]) => SB_CATEGORIES.includes(k) && SB_MODES.includes(m)),
  },
  sidebarOrder: { default: [], valid: (v) => Array.isArray(v) && v.length <= 500 && v.every((x) => typeof x === "string" && x.length <= 64) },
  bellSeenAt: { default: 0, valid: (v) => Number.isFinite(v) && v >= 0 },
};

const QUALITY = ["1080p", "720p", "Best available"];
const PROXY = /^(socks5h?|socks4|https?):\/\/[^\s/]+(:\d{1,5})?\/?$/i;

function createPreferences(db) {
  const all = db.prepare("SELECT key, value FROM preferences WHERE account_id = ?");
  const put = db.prepare("INSERT INTO preferences (account_id, key, value) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET value = excluded.value");
  return {
    get(accountId) {
      const out = {};
      for (const [k, p] of Object.entries(PREFS)) out[k] = structuredClone(p.default);
      for (const r of all.all(accountId)) {
        if (!Object.hasOwn(PREFS, r.key)) continue;
        const v = JSON.parse(r.value);
        out[r.key] = r.key === "sponsorblock" || r.key === "recsSources" ? { ...out[r.key], ...v } : v;
      }
      return out;
    },
    /** Saves the known, valid keys; returns an error message for the first bad one. */
    set(accountId, changes) {
      for (const [k, v] of Object.entries(changes || {})) {
        if (!Object.hasOwn(PREFS, k)) return `Unknown preference “${k}”.`;
        if (!PREFS[k].valid(v)) return `That value for “${k}” isn’t allowed.`;
      }
      for (const [k, v] of Object.entries(changes || {})) put.run(accountId, k, JSON.stringify(v));
      return null;
    },
  };
}

function registerPeople({ router, db, config, settings, accounts, library, downloads, signedIn, admin }) {
  const prefs = createPreferences(db);
  const q = {
    account: db.prepare("SELECT * FROM accounts WHERE id = ?"),
    rename: db.prepare("UPDATE accounts SET name = ? WHERE id = ?"),
    setHash: db.prepare("UPDATE accounts SET password_hash = ? WHERE id = ?"),
    endSessions: db.prepare("DELETE FROM sessions WHERE account_id = ?"),
    endOtherSessions: db.prepare("DELETE FROM sessions WHERE account_id = ? AND token_hash != ?"),
    users: db.prepare("SELECT id, name, email, role, status, created_at, last_login_at, sso_subject, password_hash IS NOT NULL AS password_hash FROM accounts ORDER BY created_at"),
    admins: db.prepare("SELECT COUNT(*) AS n FROM accounts WHERE role = 'admin' AND status = 'active'"),
    setRole: db.prepare("UPDATE accounts SET role = ? WHERE id = ?"),
    setStatus: db.prepare("UPDATE accounts SET status = ? WHERE id = ?"),
    removeAccount: db.prepare("DELETE FROM accounts WHERE id = ?"),
    bell: db.prepare(`SELECT cv.video_id, cv.title, cv.duration, cv.first_seen, c.id AS channel_id, c.name AS channel
      FROM channel_videos cv JOIN subscriptions s ON s.channel_id = cv.channel_id AND s.account_id = ? AND s.notify = 1
      JOIN channels c ON c.id = cv.channel_id
      WHERE cv.is_new = 1 AND cv.first_seen > s.created_at ORDER BY cv.first_seen DESC LIMIT 40`),
    notify: db.prepare("UPDATE subscriptions SET notify = ? WHERE account_id = ? AND channel_id = ?"),
    files: db.prepare("SELECT file FROM videos"),
    counts: db.prepare("SELECT COUNT(*) AS videos, COALESCE(SUM(size_bytes), 0) AS bytes, COUNT(DISTINCT channel_id) AS channels FROM videos"),
  };

  // ---- you ----

  router.get("/api/preferences", (req) => ({ preferences: prefs.get(signedIn(req).id) }));
  router.put("/api/preferences", async (req) => {
    const a = signedIn(req);
    const error = prefs.set(a.id, await H.readJson(req));
    if (error) throw new H.HttpError(400, error);
    return { preferences: prefs.get(a.id) };
  });

  router.put("/api/me", async (req) => {
    const a = signedIn(req);
    const name = String((await H.readJson(req)).name || "").trim();
    if (!name || name.length > 80) throw new H.HttpError(400, "Enter a name of up to 80 characters.");
    q.rename.run(name, a.id);
    return { account: { ...a, name } };
  });

  router.post("/api/me/password", async (req) => {
    const a = signedIn(req);
    const { current, next } = await H.readJson(req);
    const row = q.account.get(a.id);
    if (!row.password_hash || !(await passwords.verify(current, row.password_hash))) throw new H.HttpError(400, "Your current password isn’t right.");
    const weak = passwords.problem(next);
    if (weak) throw new H.HttpError(400, weak);
    q.setHash.run(await passwords.hash(next), a.id);
    q.endOtherSessions.run(a.id, crypto.createHash("sha256").update(String(req.sessionToken || "")).digest("hex"));
    return { ok: true };
  });

  // ---- the bell: new uploads from channels you follow ----

  router.get("/api/bell", (req) => {
    const a = signedIn(req);
    const seen = prefs.get(a.id).bellSeenAt;
    const items = q.bell.all(a.id).map((r) => ({
      id: r.video_id, title: r.title, duration: r.duration, channel: r.channel, channelId: r.channel_id, at: r.first_seen,
      unread: r.first_seen > seen, inLibrary: library.has(r.video_id),
      thumb: library.has(r.video_id) ? `/media/thumb/${r.video_id}` : `/media/yt-thumb/${r.video_id}`,
    }));
    return { items, unread: items.filter((i) => i.unread).length };
  });
  router.post("/api/bell/seen", (req) => {
    const a = signedIn(req);
    prefs.set(a.id, { bellSeenAt: Date.now() });
    return { ok: true };
  });
  router.put("/api/subscriptions/:id/notify", async (req) => {
    const a = signedIn(req);
    const { notify } = await H.readJson(req);
    if (typeof notify !== "boolean") throw new H.HttpError(400, "Say on or off.");
    return { ok: q.notify.run(notify ? 1 : 0, a.id, req.params.id).changes > 0 };
  });

  // ---- server settings (admins) ----

  let ytdlpVersion = null;
  function serverSettings() {
    const c = q.counts.get();
    let free = null;
    try {
      const s = fs.statfsSync(config.mediaDir);
      free = s.bavail * s.bsize;
    } catch { /* unknown */ }
    return {
      quality: settings.get("quality", "1080p"),
      downloadComments: settings.get("downloadComments", true),
      cacheLimitGb: settings.get("cacheLimitGb", 50),
      proxy: settings.get("proxy", ""),
      recsEnabled: settings.get("recsEnabled", true),
      recsTopics: settings.get("recsTopics", true),
      queue: { delaySeconds: downloads.state().delaySeconds, jitterSeconds: downloads.state().jitterSeconds },
      system: { version: config.version, ytdlp: ytdlpVersion, mediaDir: config.mediaDir, dataDir: config.dataDir, freeBytes: free, videos: c.videos, channels: c.channels, libraryBytes: c.bytes, commentFiles: commentFiles().length },
    };
  }

  function commentFiles() {
    const out = [];
    for (const { file } of q.files.all()) {
      const f = library.abs(file).replace(/\.[a-z0-9]{2,5}$/i, ".comments.json");
      if (fs.existsSync(f)) out.push(f);
    }
    return out;
  }

  router.get("/api/settings", async (req) => {
    admin(req);
    // Asked once in the background, so the page doesn't wait for it.
    if (ytdlpVersion === null) {
      ytdlpVersion = "checking…";
      ytdlp.run(config, ["--version"], { timeoutMs: 30000 }).then((v) => { ytdlpVersion = v.trim(); }, () => { ytdlpVersion = "not found"; });
    }
    return { settings: serverSettings() };
  });

  router.put("/api/settings", async (req) => {
    admin(req);
    const b = await H.readJson(req);
    const changes = {};
    if (b.quality !== undefined) {
      if (!QUALITY.includes(b.quality)) throw new H.HttpError(400, "Unknown quality.");
      changes.quality = b.quality;
    }
    if (b.downloadComments !== undefined) changes.downloadComments = b.downloadComments === true;
    if (b.recsEnabled !== undefined) changes.recsEnabled = b.recsEnabled === true;
    if (b.recsTopics !== undefined) changes.recsTopics = b.recsTopics === true;
    if (b.cacheLimitGb !== undefined) {
      if (b.cacheLimitGb !== null && !(Number.isInteger(b.cacheLimitGb) && b.cacheLimitGb >= 1 && b.cacheLimitGb <= 100000)) throw new H.HttpError(400, "Enter a size in GB, or no limit.");
      changes.cacheLimitGb = b.cacheLimitGb;
    }
    if (b.proxy !== undefined) {
      const p = String(b.proxy || "").trim();
      if (p && !PROXY.test(p)) throw new H.HttpError(400, "Enter a proxy like socks5://gluetun:1080 or http://gluetun:8888.");
      changes.proxy = p;
    }
    for (const [k, v] of Object.entries(changes)) settings.set(k, v);
    if (changes.proxy !== undefined) ytdlp.setProxy(changes.proxy);
    if (b.queue) downloads.setTiming(b.queue);
    return { settings: serverSettings() };
  });

  router.post("/api/settings/delete-comments", (req) => {
    admin(req);
    let removed = 0;
    for (const f of commentFiles()) {
      try { fs.unlinkSync(f); removed++; } catch { /* already gone */ }
    }
    return { removed };
  });

  // ---- accounts (admins) ----

  const publicUser = (r) => ({ id: r.id, name: r.name, email: r.email, role: r.role, status: r.status, createdAt: r.created_at, lastLoginAt: r.last_login_at, sso: Boolean(r.sso_subject), hasPassword: Boolean(r.password_hash) });
  function target(req) {
    const row = q.account.get(Number(req.params.id));
    if (!row) throw new H.HttpError(404, "That account doesn’t exist.");
    return row;
  }
  function keepsAnAdmin(row, change) {
    const losing = row.role === "admin" && row.status === "active" && (change.role && change.role !== "admin" || change.status && change.status !== "active" || change.remove);
    if (losing && q.admins.get().n <= 1) throw new H.HttpError(400, "There must always be at least one admin.");
  }

  router.get("/api/users", (req) => (admin(req), { users: q.users.all().map(publicUser) }));

  router.post("/api/users", async (req) => {
    admin(req);
    const b = await H.readJson(req);
    const prepared = await accounts.prepare({ name: b.name, email: b.email, password: b.password, role: b.role || "member" });
    if (prepared.error) throw new H.HttpError(400, prepared.error);
    return { user: accounts.insert(prepared) };
  });

  router.put("/api/users/:id", async (req) => {
    const me = admin(req);
    const row = target(req);
    const b = await H.readJson(req);
    if (b.role !== undefined && !ROLES.includes(b.role)) throw new H.HttpError(400, "Unknown role.");
    if (b.status !== undefined && !["active", "disabled"].includes(b.status)) throw new H.HttpError(400, "Unknown status.");
    keepsAnAdmin(row, b);
    if (b.role) q.setRole.run(b.role, row.id);
    if (b.status) {
      q.setStatus.run(b.status, row.id);
      if (b.status === "disabled") q.endSessions.run(row.id);
    }
    if (b.password !== undefined) {
      const weak = passwords.problem(b.password);
      if (weak) throw new H.HttpError(400, weak);
      q.setHash.run(await passwords.hash(b.password), row.id);
      q.endSessions.run(row.id);
    }
    return { user: publicUser(q.account.get(row.id)) };
  });

  router.delete("/api/users/:id", (req) => {
    const me = admin(req);
    const row = target(req);
    if (row.id === me.id) throw new H.HttpError(400, "You can’t delete your own account here.");
    keepsAnAdmin(row, { remove: true });
    q.removeAccount.run(row.id);
    return { ok: true };
  });

  return { prefs };
}

module.exports = { registerPeople, createPreferences, PREFS, SB_CATEGORIES, REC_SOURCES };
