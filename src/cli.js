#!/usr/bin/env node
/**
 * Maintenance commands, used by the update helper and by hand:
 *   node src/cli.js backup [kind]     make a database snapshot (kind: manual, pre-update)
 *   node src/cli.js list              list snapshots
 *   node src/cli.js restore <name>    put a snapshot back (stop Better-YT first)
 *   node src/cli.js version           print the version
 */
const fs = require("node:fs");
const crypto = require("node:crypto");
const { DatabaseSync } = require("node:sqlite");
const path = require("node:path");
const { load } = require("./config");
const db = require("./db");
const { createSnapshots } = require("./backup");

const config = load(process.env);
const [cmd, arg] = process.argv.slice(2);
const say = (text) => process.stdout.write(`${text}\n`);

function snapshots() {
  const database = db.open(config.dbFile);
  return { s: createSnapshots({ db: database, config, log: say, auto: false }), close: () => database.close() };
}

function validateBackup(file) {
  let check;
  try {
    check = new DatabaseSync(file, { readOnly: true });
    const result = check.prepare("PRAGMA integrity_check").all();
    if (result.length !== 1 || Object.values(result[0])[0] !== "ok") throw new Error("the file is damaged");
    const tables = new Set(check.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name));
    for (const t of ["migrations", "accounts", "settings"]) {
      if (!tables.has(t)) throw new Error("it isn't a Better-YT database");
    }
    const known = new Set(db.MIGRATIONS.map((m) => m.id));
    for (const m of check.prepare("SELECT id FROM migrations").all()) {
      if (!known.has(m.id)) throw new Error("it was made by a newer version of Better-YT");
    }
    if (check.prepare("PRAGMA foreign_key_check").all().length) throw new Error("it contains broken references");
  } catch (err) {
    throw new Error(`Can't restore this backup: ${err.message}. The current database hasn't been changed.`);
  } finally {
    check?.close();
  }
}

function restore(dir, src) {
  const target = config.dbFile;
  const tmp = path.join(path.dirname(target), `.better-yt-restore-${crypto.randomUUID()}.db`);
  try {
    // Prepare and check a complete copy before touching the current database.
    db.createPrivate(tmp);
    fs.copyFileSync(src, tmp);
    // A backup copied from a running database could have a WAL beside it.
    if (fs.existsSync(src + "-wal")) {
      db.createPrivate(tmp + "-wal");
      fs.copyFileSync(src + "-wal", tmp + "-wal");
      const copy = new DatabaseSync(tmp);
      try { copy.exec("PRAGMA journal_mode = DELETE;"); } finally { copy.close(); }
    }
    validateBackup(tmp);
    const fd = fs.openSync(tmp, "r+");
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }

    // Keep what's there now, just in case.
    if (fs.existsSync(target)) {
      const stamp = new Date().toISOString().replace(/[:.]/g, "-").replace(/-\d{3}Z$/, "Z");
      let keep = path.join(dir, `better-yt-pre-restore-${stamp}.db`);
      if (fs.existsSync(keep)) keep = path.join(dir, `better-yt-pre-restore-${stamp}-${crypto.randomBytes(3).toString("hex")}.db`);
      let current;
      let saved = false;
      try {
        // Open without migrating: the saved copy should be the database as it is.
        current = new DatabaseSync(target);
        current.exec("PRAGMA busy_timeout = 5000;");
        db.snapshotTo(current, keep);
        saved = true;
        const checkpoint = current.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get();
        if (checkpoint && checkpoint.busy) throw new Error("The database is in use. Stop Better-YT before restoring.");
        const mode = current.prepare("PRAGMA journal_mode = DELETE").get();
        if (mode && String(Object.values(mode)[0]).toLowerCase() === "wal") throw new Error("The database is in use. Stop Better-YT before restoring.");
      } catch (err) {
        if (saved || !/not a database|malformed|corrupt|SQLITE_CORRUPT|SQLITE_NOTADB/i.test(`${err.message} ${err.code || ""}`)) throw err;
        // The current database is damaged: keep its raw files so the backup can still be restored.
        try { current?.close(); } catch { /* already closed */ }
        current = null;
        db.createPrivate(keep);
        fs.copyFileSync(target, keep);
        for (const ext of ["-wal", "-journal"]) {
          if (fs.existsSync(target + ext)) {
            db.createPrivate(keep + ext);
            fs.copyFileSync(target + ext, keep + ext);
          }
        }
      } finally {
        current?.close();
      }
      say(`Saved the current database as ${path.basename(keep)}`);
    }

    // Old journal files must not be applied to the restored database.
    for (const ext of ["-wal", "-shm", "-journal"]) fs.rmSync(target + ext, { force: true });
    fs.renameSync(tmp, target);
    try {
      const d = fs.openSync(path.dirname(target), "r");
      try { fs.fsyncSync(d); } finally { fs.closeSync(d); }
    } catch { /* the restore itself is done */ }
  } finally {
    for (const ext of ["", "-wal", "-shm", "-journal"]) fs.rmSync(tmp + ext, { force: true });
  }
}

try {
  if (cmd === "version") say(config.version);
  else if (cmd === "backup") {
    const { s, close } = snapshots();
    const kind = arg === "pre-update" ? "pre-update" : "manual";
    say(s.make(kind).name);
    close();
  } else if (cmd === "list") {
    const { s, close } = snapshots();
    for (const b of s.list()) say(`${b.name}\t${(b.bytes / 1e6).toFixed(1)} MB`);
    close();
  } else if (cmd === "restore") {
    const dir = path.join(config.dataDir, "backups");
    const src = path.join(dir, path.basename(String(arg || "")));
    if (!arg || !fs.existsSync(src)) throw new Error(`No such backup: ${arg || "(none given)"}. Run "list" to see them.`);
    restore(dir, src);
    say(`Restored ${path.basename(src)}. Start Better-YT again.`);
  } else {
    say("Usage: node src/cli.js backup|list|restore <name>|version");
    process.exitCode = cmd ? 1 : 0;
  }
} catch (err) {
  process.stderr.write(`${err.message}\n`);
  process.exitCode = 1;
}
