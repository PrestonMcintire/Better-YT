/**
 * Keeping Better-YT's own data safe. Video files are the library's master
 * copy and aren't included; this is everything else.
 *
 * - Snapshots: a copy of the database, made daily and before updates.
 *   Restoring one needs the server stopped (see src/cli.js).
 * - Export files: chosen parts as JSON, restored while running by merging
 *   or replacing. Passwords and secrets are only included when locked with
 *   a passphrase.
 */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const { CHANNEL_ID } = require("./lib/links");
const H = require("./http");
const L = require("./lib/layout");
const { transaction, snapshotTo } = require("./db");
const { KEEP_RULES } = require("./cleanup");

const DAY_MS = 24 * 60 * 60 * 1000;
const KEEP_AUTO = 7;
const NAME = /^better-yt-(auto|manual|pre-update|pre-restore)-[0-9TZ-]+(-[0-9A-Za-z.]+)?\.db$/;
const PARTS = ["settings", "accounts", "lists", "progress", "subscriptions", "preferences"];
const SECRET_SETTINGS = ["proxy"];
const INTERNAL_SETTINGS = ["setupCompletedAt", "oldLibraryPath", "ssoAdminSignedIn", "mediaStorageId", "pendingPinnedVideos"];
const FORMAT = "better-yt-export";

const stamp = () => new Date().toISOString().replace(/[:.]/g, "-").replace(/-\d{3}Z$/, "Z");

// ---------------- snapshots ----------------

function createSnapshots({ db, config, log, auto = true }) {
  const dir = path.join(config.dataDir, "backups");

  function make(kind = "manual", label = "") {
    fs.mkdirSync(dir, { recursive: true });
    const base = `better-yt-${kind}-${stamp()}${label ? `-${String(label).replace(/[^0-9A-Za-z.]/g, "")}` : ""}`;
    // Two in the same second get -2, -3… rather than failing.
    let name = `${base}.db`;
    for (let i = 2; fs.existsSync(path.join(dir, name)); i++) name = `${base}-${i}.db`;
    snapshotTo(db, path.join(dir, name));
    if (kind === "auto") prune();
    return describe(name);
  }

  function describe(name) {
    const st = fs.statSync(path.join(dir, name));
    return { name, kind: NAME.exec(name)[1], bytes: st.size, at: st.mtimeMs };
  }

  function list() {
    let names = [];
    try { names = fs.readdirSync(dir).filter((n) => NAME.test(n)); } catch { /* none yet */ }
    return names.map(describe).sort((a, b) => b.at - a.at);
  }

  function prune() {
    for (const b of list().filter((x) => x.kind === "auto").slice(KEEP_AUTO)) fs.rmSync(path.join(dir, b.name), { force: true });
  }

  const file = (name) => (NAME.test(name) && fs.existsSync(path.join(dir, name)) ? path.join(dir, name) : null);

  let timer = null;
  if (auto) {
    const run = () => {
      try {
        const last = list().find((b) => b.kind === "auto");
        if (!last || Date.now() - last.at > DAY_MS - 60000) make("auto");
      } catch (err) {
        log(`[backup] snapshot failed: ${err.message}`);
      }
    };
    timer = setTimeout(function loop() { run(); timer = setTimeout(loop, 60 * 60 * 1000); timer.unref(); }, 30000);
    timer.unref();
  }

  return { dir, make, list, file, remove: (name) => { const f = file(name); if (f) fs.rmSync(f); return Boolean(f); }, close: () => clearTimeout(timer) };
}

// ---------------- export files ----------------

function lock(secrets, passphrase) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.scryptSync(String(passphrase), salt, 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const c = crypto.createCipheriv("aes-256-gcm", key, iv);
  const data = Buffer.concat([c.update(JSON.stringify(secrets)), c.final()]);
  return { salt: salt.toString("base64"), iv: iv.toString("base64"), tag: c.getAuthTag().toString("base64"), data: data.toString("base64") };
}

function unlock(box, passphrase) {
  try {
    const key = crypto.scryptSync(String(passphrase), Buffer.from(box.salt, "base64"), 32, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
    const d = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(box.iv, "base64"));
    d.setAuthTag(Buffer.from(box.tag, "base64"));
    return JSON.parse(Buffer.concat([d.update(Buffer.from(box.data, "base64")), d.final()]).toString("utf8"));
  } catch {
    throw new H.HttpError(400, "That passphrase doesn’t unlock this file.");
  }
}

function createExporter({ db, config, settings }) {
  const q = {
    settings: db.prepare("SELECT key, value FROM settings"),
    accounts: db.prepare("SELECT * FROM accounts ORDER BY id"),
    account: db.prepare("SELECT * FROM accounts WHERE id = ?"),
    byEmail: db.prepare("SELECT * FROM accounts WHERE email = ?"),
    lists: db.prepare("SELECT * FROM lists WHERE account_id = ? ORDER BY id"),
    items: db.prepare("SELECT video_id, title, channel, channel_id, duration, position, added_at FROM list_items WHERE list_id = ? ORDER BY position"),
    progress: db.prepare("SELECT video_id, position, duration, completed, updated_at FROM watch_progress WHERE account_id = ?"),
    subs: db.prepare("SELECT s.mode, s.notify, s.created_at, c.id, c.name, c.url, c.handle FROM subscriptions s JOIN channels c ON c.id = s.channel_id WHERE s.account_id = ?"),
    prefs: db.prepare("SELECT key, value FROM preferences WHERE account_id = ?"),
  };

  /** Builds an export of `parts` for `accountIds` (all accounts when null). */
  function build({ parts, accountIds = null, passphrase = "" }) {
    const want = new Set(parts.filter((p) => PARTS.includes(p)));
    const people = (accountIds ? accountIds.map((id) => q.account.get(id)) : q.accounts.all()).filter(Boolean);
    const out = { format: FORMAT, version: 1, app: config.version, createdAt: new Date().toISOString(), parts: [...want], accounts: [] };
    const secrets = { passwords: {}, recovery: {}, settings: {} };

    // Who each per-person row belongs to: always included so rows can be matched by email.
    for (const a of people) {
      out.accounts.push({ ref: a.id, name: a.name, email: a.email, role: a.role, status: a.status, ssoIssuer: a.sso_issuer, ssoSubject: a.sso_subject, createdAt: a.created_at });
      if (a.password_hash) secrets.passwords[a.id] = a.password_hash;
      if (a.recovery_key_hash) secrets.recovery[a.id] = a.recovery_key_hash;
    }
    if (want.has("settings")) {
      out.settings = {};
      for (const r of q.settings.all()) {
        if (INTERNAL_SETTINGS.includes(r.key)) continue;
        let v = JSON.parse(r.value);
        if (SECRET_SETTINGS.includes(r.key)) { secrets.settings[r.key] = v; continue; }
        if (r.key === "sso" && v && v.clientSecret) { secrets.settings.ssoClientSecret = v.clientSecret; v = { ...v, clientSecret: "" }; }
        out.settings[r.key] = v;
      }
    }
    if (want.has("lists")) out.lists = people.flatMap((a) => q.lists.all(a.id).map((l) => ({ account: a.id, kind: l.kind, name: l.name, sourceId: l.source_id, items: q.items.all(l.id) })));
    if (want.has("progress")) out.progress = people.flatMap((a) => q.progress.all(a.id).map((p) => ({ account: a.id, ...p })));
    if (want.has("subscriptions")) out.subscriptions = people.flatMap((a) => q.subs.all(a.id).map((s) => ({ account: a.id, channel: { id: s.id, name: s.name, url: s.url, handle: s.handle }, mode: s.mode, notify: s.notify, createdAt: s.created_at })));
    if (want.has("preferences")) {
      out.preferences = people.flatMap((a) => q.prefs.all(a.id).map((p) => ({ account: a.id, key: p.key, value: JSON.parse(p.value) })));
      out.topics = people.flatMap((a) => db.prepare("SELECT name, kind, origin, state, created_at FROM topics WHERE account_id = ?").all(a.id)
        .map((t) => ({ account: a.id, name: t.name, kind: t.kind, origin: t.origin, state: t.state, createdAt: t.created_at })));
      out.blockedChannels = people.flatMap((a) => db.prepare("SELECT channel_id, name, created_at FROM rec_blocked WHERE account_id = ?").all(a.id)
        .map((c) => ({ account: a.id, channelId: c.channel_id, name: c.name, createdAt: c.created_at })));
    }
    if (want.has("settings")) {
      out.channelRules = db.prepare("SELECT id, name, url, handle, keep_rule FROM channels WHERE keep_rule IS NOT NULL").all()
        .map((c) => ({ channel: { id: c.id, name: c.name, url: c.url, handle: c.handle }, rule: c.keep_rule }));
      const pinned = db.prepare("SELECT id FROM videos WHERE pinned = 1").all().map((v) => v.id);
      out.pinnedVideos = [...new Set([...pinned, ...settings.get("pendingPinnedVideos", [])])];
    }
    if (passphrase) out.secrets = lock(secrets, passphrase);
    return out;
  }

  /**
   * Restores `parts` from an export. merge: adds what's missing (and newer
   * progress); replace: clears those parts first. Accounts are only ever
   * added, never removed or changed. `onlyFor` maps every row to one account
   * (a person restoring their own data).
   */
  function restore(file, { parts, mode = "merge", passphrase = "", onlyFor = null }) {
    if (!file || file.format !== FORMAT || file.version !== 1) throw new H.HttpError(400, "That isn’t a Better-YT export file.");
    const want = new Set(parts.filter((p) => PARTS.includes(p) && (file.parts || []).includes(p)));
    if (onlyFor) for (const p of ["settings", "accounts"]) want.delete(p);
    const secrets = file.secrets && passphrase ? unlock(file.secrets, passphrase) : null;
    if (file.secrets && !passphrase && (want.has("accounts") || want.has("settings"))) throw new H.HttpError(400, "This file has locked passwords and secrets. Enter its passphrase.");
    const now = Date.now();
    const counts = {};
    const bump = (k, n = 1) => { counts[k] = (counts[k] || 0) + n; };

    transaction(db, () => {
      // ---- who's who ----
      const ids = new Map();
      for (const a of file.accounts || []) {
        if (onlyFor) { ids.set(a.ref, onlyFor); continue; }
        let row = q.byEmail.get(String(a.email || ""));
        if (!row && want.has("accounts")) {
          const role = ["admin", "member", "guest"].includes(a.role) ? a.role : "member";
          const hash = secrets?.passwords?.[a.ref] || null;
          const info = db.prepare("INSERT INTO accounts (name, email, password_hash, role, status, created_at, recovery_key_hash) VALUES (?, ?, ?, ?, ?, ?, ?)")
            .run(String(a.name || a.email).slice(0, 80), String(a.email).slice(0, 254), hash, role, ["active", "pending", "disabled"].includes(a.status) ? a.status : "active", Number(a.createdAt) || now, secrets?.recovery?.[a.ref] || null);
          row = q.account.get(Number(info.lastInsertRowid));
          bump("accounts");
        }
        if (row && want.has("accounts") && a.ssoIssuer && a.ssoSubject && !row.sso_subject
          && !db.prepare("SELECT 1 FROM accounts WHERE sso_issuer = ? AND sso_subject = ?").get(a.ssoIssuer, a.ssoSubject)) {
          db.prepare("UPDATE accounts SET sso_issuer = ?, sso_subject = ? WHERE id = ?").run(a.ssoIssuer, a.ssoSubject, row.id);
        }
        if (row) ids.set(a.ref, row.id);
      }
      const owner = (ref) => ids.get(ref);
      const scope = onlyFor ? "WHERE account_id = ?" : "";
      const clear = (table) => db.prepare(`DELETE FROM ${table} ${scope}`).run(...(onlyFor ? [onlyFor] : []));

      // ---- settings ----
      if (want.has("settings") && file.settings) {
        if (mode === "replace") db.prepare(`DELETE FROM settings WHERE key NOT IN (${INTERNAL_SETTINGS.map(() => "?").join(",")})`).run(...INTERNAL_SETTINGS);
        for (const [k, v] of Object.entries(file.settings)) {
          if (INTERNAL_SETTINGS.includes(k)) continue;
          const value = k === "sso" && v ? { ...v, clientSecret: secrets?.settings?.ssoClientSecret || settings.get("sso", {})?.clientSecret || "" } : v;
          settings.set(k, value);
          bump("settings");
        }
        for (const k of SECRET_SETTINGS) if (secrets?.settings?.[k] !== undefined) settings.set(k, secrets.settings[k]);
      }

      // ---- lists ----
      if (want.has("lists") && Array.isArray(file.lists)) {
        if (mode === "replace") clear("lists");
        for (const l of file.lists) {
          const acc = owner(l.account);
          if (!acc || !["later", "liked", "saved", "playlist"].includes(l.kind)) continue;
          let row = l.kind === "playlist"
            ? db.prepare("SELECT * FROM lists WHERE account_id = ? AND kind = 'playlist' AND (name = ? OR (source_id IS NOT NULL AND source_id = ?))").get(acc, l.name, l.sourceId || null)
            : db.prepare("SELECT * FROM lists WHERE account_id = ? AND kind = ?").get(acc, l.kind);
          if (!row) {
            const id = Number(db.prepare("INSERT INTO lists (account_id, kind, name, source_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(acc, l.kind, String(l.name || "Playlist").slice(0, 120), l.sourceId || null, now, now).lastInsertRowid);
            row = { id };
            bump("lists");
          }
          const start = db.prepare("SELECT COALESCE(MAX(position), 0) AS n FROM list_items WHERE list_id = ?").get(row.id).n;
          let pos = start;
          for (const it of Array.isArray(l.items) ? l.items : []) {
            if (!L.VIDEO_ID.test(it.video_id || "")) continue;
            const r = db.prepare(`INSERT INTO list_items (list_id, video_id, title, channel, channel_id, duration, position, added_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING`)
              .run(row.id, it.video_id, it.title || null, it.channel || null, it.channel_id || null, Number.isFinite(it.duration) ? it.duration : null, ++pos, Number(it.added_at) || now);
            bump("listItems", Number(r.changes));
          }
        }
      }

      // ---- progress ----
      if (want.has("progress") && Array.isArray(file.progress)) {
        if (mode === "replace") clear("watch_progress");
        const put = db.prepare(`INSERT INTO watch_progress (account_id, video_id, position, duration, completed, updated_at) VALUES (?, ?, ?, ?, ?, ?)
          ON CONFLICT DO UPDATE SET position = excluded.position, duration = excluded.duration, completed = excluded.completed, updated_at = excluded.updated_at
          WHERE excluded.updated_at > watch_progress.updated_at`);
        for (const p of file.progress) {
          const acc = owner(p.account);
          if (!acc || !L.VIDEO_ID.test(p.video_id || "") || !Number.isFinite(p.position)) continue;
          bump("progress", Number(put.run(acc, p.video_id, p.position, Number.isFinite(p.duration) ? p.duration : null, p.completed ? 1 : 0, Number(p.updated_at) || now).changes));
        }
      }

      // ---- subscriptions ----
      if (want.has("subscriptions") && Array.isArray(file.subscriptions)) {
        if (mode === "replace") clear("subscriptions");
        for (const s of file.subscriptions) {
          const acc = owner(s.account);
          const c = s.channel || {};
          if (!acc || !CHANNEL_ID.test(c.id || "")) continue;
          if (!db.prepare("SELECT 1 FROM channels WHERE id = ?").get(c.id)) {
            let dir = L.channelPaths({ channelName: c.name || c.id, channelId: c.id }).dir;
            if (db.prepare("SELECT 1 FROM channels WHERE folder = ?").get(dir)) dir = L.channelPaths({ channelName: c.id, channelId: c.id }).dir;
            db.prepare("INSERT INTO channels (id, name, url, handle, description, folder, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, ?, ?, ?)")
              .run(c.id, String(c.name || c.id).slice(0, 200), c.url || null, c.handle || null, dir, now, now);
          }
          const r = db.prepare("INSERT INTO subscriptions (account_id, channel_id, mode, notify, created_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING")
            .run(acc, c.id, ["new", "all", "none"].includes(s.mode) ? s.mode : "new", s.notify === 0 ? 0 : 1, Number(s.createdAt) || now);
          bump("subscriptions", Number(r.changes));
        }
      }

      // ---- preferences ----
      if (want.has("preferences") && Array.isArray(file.preferences)) {
        if (mode === "replace") clear("preferences");
        const put = db.prepare(`INSERT INTO preferences (account_id, key, value) VALUES (?, ?, ?) ON CONFLICT DO ${mode === "replace" ? "UPDATE SET value = excluded.value" : "NOTHING"}`);
        for (const p of file.preferences) {
          const acc = owner(p.account);
          if (!acc || typeof p.key !== "string" || p.key.length > 64) continue;
          bump("preferences", Number(put.run(acc, p.key, JSON.stringify(p.value)).changes));
        }
      }

      // ---- topics and channels kept out of suggestions (part of preferences) ----
      if (want.has("preferences")) {
        if (Array.isArray(file.topics)) {
          if (mode === "replace") clear("topics");
          const add = db.prepare("INSERT INTO topics (account_id, name, kind, origin, state, created_at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING");
          for (const t of file.topics) {
            if (!t || typeof t !== "object") continue;
            const acc = owner(t.account);
            const name = typeof t.name === "string" ? t.name.trim() : "";
            if (!acc || name.length < 2 || name.length > 60) continue;
            if (!["tab", "general"].includes(t.kind) || !["manual", "auto"].includes(t.origin) || !["on", "off", "removed"].includes(t.state)) continue;
            bump("topics", Number(add.run(acc, name, t.kind, t.origin, t.state, Number(t.createdAt) || now).changes));
          }
        }
        if (Array.isArray(file.blockedChannels)) {
          if (mode === "replace") clear("rec_blocked");
          const add = db.prepare("INSERT INTO rec_blocked (account_id, channel_id, name, created_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING");
          for (const c of file.blockedChannels) {
            if (!c || typeof c !== "object") continue;
            const acc = owner(c.account);
            if (!acc || typeof c.channelId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(c.channelId)) continue;
            bump("blockedChannels", Number(add.run(acc, c.channelId, typeof c.name === "string" ? c.name.slice(0, 120) : null, Number(c.createdAt) || now).changes));
          }
        }
      }

      // ---- channel retention and videos an admin kept (part of server settings) ----
      if (want.has("settings") && !onlyFor) {
        if (Array.isArray(file.channelRules)) {
          if (mode === "replace") db.prepare("UPDATE channels SET keep_rule = NULL").run();
          for (const r of file.channelRules) {
            const c = r && r.channel;
            if (!c || typeof c.id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(c.id) || !KEEP_RULES.includes(r.rule)) continue;
            if (!db.prepare("SELECT 1 FROM channels WHERE id = ?").get(c.id)) {
              let dir = L.channelPaths({ channelName: c.name || c.id, channelId: c.id }).dir;
              if (db.prepare("SELECT 1 FROM channels WHERE folder = ?").get(dir)) dir = L.channelPaths({ channelName: c.id, channelId: c.id }).dir;
              db.prepare("INSERT INTO channels (id, name, url, handle, description, folder, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, ?, ?, ?)")
                .run(c.id, String(c.name || c.id).slice(0, 200), typeof c.url === "string" ? c.url : null, typeof c.handle === "string" ? c.handle : null, dir, now, now);
            }
            const sql = mode === "replace"
              ? "UPDATE channels SET keep_rule = ? WHERE id = ?"
              : "UPDATE channels SET keep_rule = ? WHERE id = ? AND keep_rule IS NULL";
            bump("channelRules", Number(db.prepare(sql).run(r.rule, c.id).changes));
          }
        }
        if (Array.isArray(file.pinnedVideos)) {
          if (mode === "replace") db.prepare("UPDATE videos SET pinned = 0").run();
          const pending = new Set(mode === "replace" ? [] : settings.get("pendingPinnedVideos", []));
          const pin = db.prepare("UPDATE videos SET storage = 'keep', pinned = 1, pending_delete_at = NULL, pending_reason = NULL WHERE id = ? AND pinned = 0");
          for (const id of new Set(file.pinnedVideos)) {
            if (typeof id !== "string" || !L.VIDEO_ID.test(id)) continue;
            if (db.prepare("SELECT 1 FROM videos WHERE id = ?").get(id)) {
              bump("pinnedVideos", Number(pin.run(id).changes));
            } else if (!pending.has(id)) {
              pending.add(id);
              bump("pinnedVideos", 1);
            }
          }
          if (pending.size) settings.set("pendingPinnedVideos", [...pending]);
          else settings.remove("pendingPinnedVideos");
        }
      }
    });
    return counts;
  }

  return { build, restore };
}

function registerBackup({ router, db, config, settings, snapshots, exporter, signedIn, admin }) {
  const MAX_IMPORT = 100 * 1024 * 1024;

  router.get("/api/backups", (req) => (admin(req), { backups: snapshots.list(), dir: snapshots.dir }));
  router.post("/api/backups", (req) => (admin(req), { backup: snapshots.make("manual") }));
  router.delete("/api/backups/:name", (req) => (admin(req), { ok: snapshots.remove(req.params.name) }));
  router.get("/api/backups/:name", (req, res) => {
    admin(req);
    const file = snapshots.file(req.params.name);
    if (!file) throw new H.HttpError(404, "That backup doesn’t exist.");
    res.writeHead(200, { "Content-Type": "application/vnd.sqlite3", "Content-Disposition": `attachment; filename="${req.params.name}"`, "Content-Length": fs.statSync(file).size });
    H.sendFile(file, res);
  });

  const parts = (list) => (Array.isArray(list) ? list.filter((p) => PARTS.includes(p)) : []);

  router.post("/api/export", async (req) => {
    admin(req);
    const b = await H.readJson(req);
    if (b.passphrase && String(b.passphrase).length < 8) throw new H.HttpError(400, "Use a passphrase of at least 8 characters.");
    return exporter.build({ parts: parts(b.parts), passphrase: b.passphrase || "" });
  });

  router.post("/api/export/restore", async (req) => {
    admin(req);
    const b = await H.readJson(req, { maxBytes: MAX_IMPORT });
    const mode = b.mode === "replace" ? "replace" : "merge";
    let before = null;
    if (mode === "replace") before = snapshots.make("pre-restore").name;
    return { restored: exporter.restore(b.file, { parts: parts(b.parts), mode, passphrase: b.passphrase || "" }), backup: before };
  });

  // ---- your own data ----
  const MINE = ["lists", "progress", "subscriptions", "preferences"];
  router.get("/api/me/export", (req) => exporter.build({ parts: MINE, accountIds: [signedIn(req).id] }));
  router.post("/api/me/import", async (req) => {
    const a = signedIn(req);
    const b = await H.readJson(req, { maxBytes: MAX_IMPORT });
    if ((b.file?.accounts || []).length > 1) throw new H.HttpError(400, "This file has more than one person’s data. An admin can restore it in Server settings.");
    return { restored: exporter.restore(b.file, { parts: MINE, mode: "merge", onlyFor: a.id }) };
  });
}

module.exports = { createSnapshots, createExporter, registerBackup, PARTS };
