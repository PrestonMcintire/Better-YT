/**
 * The one SQLite database: accounts, sessions, settings, and later every
 * per-account list. Media files stay the master copy of the library itself.
 *
 * Migrations run in order, once each, inside a transaction. Never edit a
 * shipped migration; add a new one.
 */
const fs = require("node:fs");
const path = require("node:path");
const { DatabaseSync } = require("node:sqlite");

/** Makes a database file readable and writable only by its owner. */
function privateFile(file) {
  if (process.platform === "win32") return;
  try {
    const st = fs.statSync(file);
    if ((st.mode & 0o777) !== 0o600) fs.chmodSync(file, 0o600);
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
}

/** Creates an empty private file before SQLite writes to it. */
function createPrivate(file) {
  fs.closeSync(fs.openSync(file, "wx", 0o600));
}

/** Writes a consistent, private copy of a database. */
function snapshotTo(db, file) {
  createPrivate(file);
  try {
    db.prepare("VACUUM INTO ?").run(file);
    privateFile(file);
  } catch (err) {
    fs.rmSync(file, { force: true });
    throw err;
  }
}

const MIGRATIONS = [
  {
    id: 1,
    name: "accounts, sessions and settings",
    sql: `
      CREATE TABLE accounts (
        id            INTEGER PRIMARY KEY,
        name          TEXT NOT NULL,
        email         TEXT NOT NULL UNIQUE COLLATE NOCASE,
        password_hash TEXT,
        role          TEXT NOT NULL CHECK (role IN ('admin', 'member', 'guest')),
        status        TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'pending', 'disabled')),
        sso_issuer    TEXT,
        sso_subject   TEXT,
        created_at    INTEGER NOT NULL,
        last_login_at INTEGER,
        UNIQUE (sso_issuer, sso_subject)
      );
      CREATE TABLE sessions (
        token_hash  TEXT PRIMARY KEY,
        account_id  INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        created_at  INTEGER NOT NULL,
        expires_at  INTEGER NOT NULL
      );
      CREATE INDEX sessions_account ON sessions(account_id);
      CREATE TABLE settings (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE preferences (
        account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        key        TEXT NOT NULL,
        value      TEXT NOT NULL,
        PRIMARY KEY (account_id, key)
      );
    `,
  },
  {
    id: 2,
    name: "library and download queue",
    sql: `
      CREATE TABLE channels (
        id          TEXT PRIMARY KEY,
        name        TEXT NOT NULL,
        url         TEXT,
        description TEXT,
        folder      TEXT NOT NULL UNIQUE,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL
      );
      CREATE TABLE videos (
        id          TEXT PRIMARY KEY,
        channel_id  TEXT NOT NULL REFERENCES channels(id),
        title       TEXT NOT NULL,
        description TEXT,
        upload_date TEXT,
        duration    INTEGER,
        season      INTEGER NOT NULL,
        episode     INTEGER NOT NULL,
        file        TEXT NOT NULL UNIQUE,
        thumb       TEXT,
        size_bytes  INTEGER,
        width       INTEGER,
        height      INTEGER,
        storage     TEXT NOT NULL CHECK (storage IN ('keep', 'cache')),
        added_by    INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
        added_at    INTEGER NOT NULL,
        UNIQUE (channel_id, season, episode)
      );
      CREATE INDEX videos_added ON videos(added_at);
      CREATE TABLE downloads (
        id          INTEGER PRIMARY KEY,
        url         TEXT NOT NULL,
        video_id    TEXT,
        title       TEXT,
        storage     TEXT NOT NULL CHECK (storage IN ('keep', 'cache')),
        status      TEXT NOT NULL CHECK (status IN ('waiting', 'downloading', 'done', 'failed')),
        position    REAL NOT NULL,
        progress    REAL,
        error       TEXT,
        added_by    INTEGER REFERENCES accounts(id) ON DELETE SET NULL,
        added_at    INTEGER NOT NULL,
        finished_at INTEGER
      );
      CREATE INDEX downloads_status ON downloads(status, position);
    `,
  },
  {
    id: 3,
    name: "watch progress, subscriptions and channel listings",
    sql: `
      CREATE TABLE watch_progress (
        account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        video_id   TEXT NOT NULL,
        position   REAL NOT NULL,
        duration   REAL,
        completed  INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (account_id, video_id)
      );
      CREATE INDEX watch_progress_recent ON watch_progress(account_id, updated_at);
      CREATE TABLE subscriptions (
        account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        channel_id TEXT NOT NULL REFERENCES channels(id),
        mode       TEXT NOT NULL CHECK (mode IN ('new', 'all', 'none')),
        created_at INTEGER NOT NULL,
        PRIMARY KEY (account_id, channel_id)
      );
      CREATE TABLE channel_videos (
        channel_id TEXT NOT NULL REFERENCES channels(id),
        video_id   TEXT NOT NULL,
        title      TEXT NOT NULL,
        duration   INTEGER,
        list_order INTEGER NOT NULL,
        first_seen INTEGER NOT NULL,
        PRIMARY KEY (channel_id, video_id)
      );
      CREATE TABLE cache (
        key        TEXT PRIMARY KEY,
        value      TEXT NOT NULL,
        fetched_at INTEGER NOT NULL
      );
      ALTER TABLE channels ADD COLUMN handle TEXT;
      ALTER TABLE channels ADD COLUMN avatar TEXT;
      ALTER TABLE channels ADD COLUMN banner TEXT;
      ALTER TABLE channels ADD COLUMN listed_at INTEGER;
    `,
  },
  {
    id: 4,
    name: "lists, notifications",
    sql: `
      CREATE TABLE lists (
        id         INTEGER PRIMARY KEY,
        account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        kind       TEXT NOT NULL CHECK (kind IN ('later', 'liked', 'playlist')),
        name       TEXT NOT NULL,
        source_id  TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX lists_special ON lists(account_id, kind) WHERE kind != 'playlist';
      CREATE TABLE list_items (
        list_id    INTEGER NOT NULL REFERENCES lists(id) ON DELETE CASCADE,
        video_id   TEXT NOT NULL,
        title      TEXT,
        channel    TEXT,
        channel_id TEXT,
        duration   INTEGER,
        position   REAL NOT NULL,
        added_at   INTEGER NOT NULL,
        PRIMARY KEY (list_id, video_id)
      );
      CREATE INDEX list_items_video ON list_items(video_id);
      ALTER TABLE subscriptions ADD COLUMN notify INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE channel_videos ADD COLUMN is_new INTEGER NOT NULL DEFAULT 0;
    `,
  },
  {
    id: 5,
    name: "imports",
    sql: `
      CREATE TABLE imports (
        id         INTEGER PRIMARY KEY,
        source     TEXT NOT NULL CHECK (source IN ('folder', 'old')),
        path       TEXT NOT NULL UNIQUE,
        thumb      TEXT,
        info_path  TEXT,
        sidecars   TEXT,
        video_id   TEXT,
        old_id     TEXT,
        playlist   TEXT,
        info       TEXT NOT NULL DEFAULT '{}',
        extra      TEXT NOT NULL DEFAULT '{}',
        status     TEXT NOT NULL CHECK (status IN ('needs-id', 'lookup', 'ready', 'failed', 'done', 'skipped')),
        error      TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX imports_status ON imports(status);
    `,
  },
  {
    id: 6,
    name: "recovery keys",
    sql: `
      ALTER TABLE accounts ADD COLUMN recovery_key_hash TEXT;
    `,
  },
  {
    id: 7,
    name: "pending deletion",
    sql: `
      ALTER TABLE videos ADD COLUMN pending_delete_at INTEGER;
    `,
  },
  {
    id: 8,
    name: "clips",
    sql: `
      CREATE TABLE clips (
        id          TEXT PRIMARY KEY,
        video_id    TEXT NOT NULL,
        channel_id  TEXT NOT NULL,
        title       TEXT NOT NULL,
        source_title TEXT,
        start_s     REAL NOT NULL,
        end_s       REAL NOT NULL,
        status      TEXT NOT NULL DEFAULT 'waiting',
        error       TEXT,
        episode     INTEGER,
        file        TEXT,
        thumb       TEXT,
        size_bytes  INTEGER,
        created_by  INTEGER,
        created_at  INTEGER NOT NULL,
        done_at     INTEGER
      );
      CREATE INDEX clips_channel ON clips (channel_id);
      CREATE INDEX clips_status ON clips (status);
    `,
  },
  {
    id: 9,
    name: "recommendation feedback",
    sql: `
      CREATE TABLE rec_seen (
        account_id  INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        video_id    TEXT NOT NULL,
        channel_id  TEXT,
        shown       INTEGER NOT NULL DEFAULT 0,
        last_shown  INTEGER,
        opened      INTEGER NOT NULL DEFAULT 0,
        hidden      INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (account_id, video_id)
      );
    `,
  },
  {
    id: 10,
    name: "topics",
    sql: `
      CREATE TABLE topics (
        id         INTEGER PRIMARY KEY,
        account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        name       TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX topics_name ON topics(account_id, name COLLATE NOCASE);
    `,
  },
  {
    id: 11,
    name: "topic kinds",
    sql: `
      ALTER TABLE topics ADD COLUMN kind TEXT NOT NULL DEFAULT 'tab';
      ALTER TABLE topics ADD COLUMN origin TEXT NOT NULL DEFAULT 'manual';
      ALTER TABLE topics ADD COLUMN state TEXT NOT NULL DEFAULT 'on';
      DROP INDEX topics_name;
      CREATE UNIQUE INDEX topics_name ON topics(account_id, kind, name COLLATE NOCASE);
    `,
  },
  {
    id: 12,
    name: "channels kept out of suggestions",
    sql: `
      CREATE TABLE rec_blocked (
        account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        channel_id TEXT NOT NULL,
        name       TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (account_id, channel_id)
      );
    `,
  },
  {
    id: 13,
    name: "whole-channel index",
    sql: `
      ALTER TABLE channels ADD COLUMN indexed_at INTEGER;
      CREATE INDEX channel_videos_order ON channel_videos (channel_id, first_seen DESC, list_order);
    `,
  },
  {
    id: 14,
    name: "per-channel keep rules and pinned videos",
    sql: `
      ALTER TABLE channels ADD COLUMN keep_rule TEXT;
      ALTER TABLE videos ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE videos ADD COLUMN pending_reason TEXT;
    `,
  },
  {
    id: 15,
    name: "a Saved list for everyone",
    // SQLite can't change a CHECK, so the table is rebuilt. Foreign keys are off
    // meanwhile, or dropping the old table would empty every list.
    foreignKeysOff: true,
    sql: `
      CREATE TABLE lists_new (
        id         INTEGER PRIMARY KEY,
        account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
        kind       TEXT NOT NULL CHECK (kind IN ('later', 'liked', 'saved', 'playlist')),
        name       TEXT NOT NULL,
        source_id  TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO lists_new (id, account_id, kind, name, source_id, created_at, updated_at)
        SELECT id, account_id, kind, name, source_id, created_at, updated_at FROM lists;
      DROP TABLE lists;
      ALTER TABLE lists_new RENAME TO lists;
      CREATE UNIQUE INDEX lists_special ON lists(account_id, kind) WHERE kind != 'playlist';
    `,
  },
  {
    id: 16,
    name: "automatic download retries",
    sql: `
      ALTER TABLE downloads ADD COLUMN retry_count INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE downloads ADD COLUMN retry_at INTEGER;
      CREATE INDEX clips_video ON clips (video_id);
    `,
  },
  {
    id: 17,
    name: "watch history by video",
    // Cleanup and suggestions ask when anyone last watched each video.
    sql: `
      CREATE INDEX watch_progress_video ON watch_progress (video_id, updated_at);
    `,
  },
];

function open(file) {
  if (file !== ":memory:") {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    if (!fs.existsSync(file)) createPrivate(file);
    for (const ext of ["", "-wal", "-shm", "-journal"]) privateFile(file + ext);
  }
  const db = new DatabaseSync(file);
  try {
    db.exec("PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
    if (file !== ":memory:") {
      db.exec("PRAGMA journal_mode = WAL;");
      for (const ext of ["-wal", "-shm"]) privateFile(file + ext);
      // Existing backups contain the same private data.
      const backups = path.join(path.dirname(file), "backups");
      let names = [];
      try { names = fs.readdirSync(backups); } catch (err) { if (err.code !== "ENOENT") throw err; }
      for (const name of names) {
        if (/^better-yt-(auto|manual|pre-update|pre-restore)-.*\.db$/.test(name)) {
          const backup = path.join(backups, name);
          if (fs.lstatSync(backup).isFile()) privateFile(backup);
        }
      }
    }
    migrate(db);
    return db;
  } catch (err) {
    db.close();
    throw err;
  }
}

function migrate(db) {
  db.exec("CREATE TABLE IF NOT EXISTS migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)");
  const done = new Set(db.prepare("SELECT id FROM migrations").all().map((r) => r.id));
  for (const m of MIGRATIONS) {
    if (done.has(m.id)) continue;
    if (m.foreignKeysOff) db.exec("PRAGMA foreign_keys = OFF");
    try {
      transaction(db, () => {
        db.exec(m.sql);
        if (m.foreignKeysOff && db.prepare("PRAGMA foreign_key_check").all().length) throw new Error(`Migration ${m.id} broke a reference.`);
        db.prepare("INSERT INTO migrations (id, name, applied_at) VALUES (?, ?, ?)").run(m.id, m.name, Date.now());
      });
    } finally {
      if (m.foreignKeysOff) db.exec("PRAGMA foreign_keys = ON");
    }
  }
}

function transaction(db, fn) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    db.exec("ROLLBACK");
    throw err;
  }
}

/** Server-wide settings, stored as JSON per key. */
function settings(db) {
  const get = db.prepare("SELECT value FROM settings WHERE key = ?");
  const put = db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
  const del = db.prepare("DELETE FROM settings WHERE key = ?");
  return {
    get(key, fallback = null) {
      const row = get.get(key);
      return row ? JSON.parse(row.value) : fallback;
    },
    set(key, value) {
      put.run(key, JSON.stringify(value));
    },
    remove(key) {
      del.run(key);
    },
  };
}

module.exports = { open, transaction, settings, MIGRATIONS, privateFile, createPrivate, snapshotTo };
