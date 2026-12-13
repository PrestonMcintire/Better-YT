#!/usr/bin/env node
/**
 * Maintenance commands, used by the update helper and by hand:
 *   node src/cli.js backup [kind]     make a database snapshot (kind: manual, pre-update)
 *   node src/cli.js list              list snapshots
 *   node src/cli.js restore <name>    put a snapshot back (stop Better-YT first)
 *   node src/cli.js version           print the version
 */
const fs = require("node:fs");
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
    // Keep what's there now, just in case.
    if (fs.existsSync(config.dbFile)) {
      const keep = path.join(dir, `better-yt-pre-restore-${new Date().toISOString().replace(/[:.]/g, "-").replace(/-\d{3}Z$/, "Z")}.db`);
      const current = db.open(config.dbFile);
      current.prepare("VACUUM INTO ?").run(keep);
      current.close();
      say(`Saved the current database as ${path.basename(keep)}`);
    }
    for (const ext of ["", "-wal", "-shm"]) fs.rmSync(config.dbFile + ext, { force: true });
    fs.copyFileSync(src, config.dbFile);
    say(`Restored ${path.basename(src)}. Start Better-YT again.`);
  } else {
    say("Usage: node src/cli.js backup|list|restore <name>|version");
    process.exitCode = cmd ? 1 : 0;
  }
} catch (err) {
  process.stderr.write(`${err.message}\n`);
  process.exitCode = 1;
}
