const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { DatabaseSync } = require("node:sqlite");
const { start } = require("./helpers");
const db = require("../src/db");
const { createLibrary } = require("../src/library");
const { GRACE_MS } = require("../src/cleanup");

const pause = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, ms = 5000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = await fn();
    if (value) return value;
    await pause(20);
  }
  throw new Error("timed out");
}
async function download(s, ids, storage = "keep") {
  await s.call("POST", "/api/downloads", { items: ids.map((id) => ({ id })), storage });
  await s.until(() => ids.every((id) => s.database.prepare("SELECT 1 FROM videos WHERE id = ?").get(id)));
  await s.until((x) => !x.current && !x.waiting.length);
}
const video = (s, id) => s.database.prepare("SELECT * FROM videos WHERE id = ?").get(id);

test("asking to keep a temporary download upgrades queued, active and existing videos", async (t) => {
  const s = await start();
  t.after(() => { delete process.env.FAKE_YTDLP_MODE; return s.stop(); });
  await s.call("PUT", "/api/downloads/settings", { running: false });
  await s.call("POST", "/api/downloads", { items: [{ id: "BenchLab001" }, { id: "BenchLab002" }], storage: "cache" });
  const r = await s.call("POST", "/api/downloads", { items: [{ id: "BenchLab001" }], storage: "keep" });
  assert.deepEqual(r.body, { added: 0, skipped: 1 });
  await s.call("POST", "/api/downloads", { items: [{ id: "BenchLab001" }], storage: "cache" });
  assert.equal(s.database.prepare("SELECT storage FROM downloads WHERE video_id = 'BenchLab001'").get().storage, "keep");

  process.env.FAKE_YTDLP_MODE = "slow";
  await s.call("PUT", "/api/downloads/settings", { running: true, delaySeconds: 0, jitterSeconds: 0 });
  await s.until((x) => x.current?.videoId === "BenchLab002", 8000);
  await s.call("POST", "/api/downloads", { items: [{ id: "BenchLab002" }], storage: "keep" });
  await s.until((x) => x.history.length === 2 && !x.current, 8000);
  assert.equal(video(s, "BenchLab001").storage, "keep");
  assert.equal(video(s, "BenchLab002").storage, "keep");

  s.database.prepare("UPDATE videos SET storage = 'cache', pending_delete_at = ?, pending_reason = 'cache' WHERE id = 'BenchLab001'").run(Date.now() + GRACE_MS);
  await s.call("POST", "/api/downloads", { items: [{ id: "BenchLab001" }], storage: "keep" });
  assert.equal(video(s, "BenchLab001").storage, "keep");
  assert.equal(video(s, "BenchLab001").pending_delete_at, null);
});

test("videos with waiting or active clips are protected from deletion", async (t) => {
  const s = await start();
  t.after(s.stop);
  await download(s, ["BenchLab001", "BenchLab002"], "cache");
  const d = s.database;
  const now = Date.now();
  d.prepare("UPDATE videos SET added_at = ?").run(now - 10 * 86400000);
  d.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('cacheLimitGb', '0.000000001')").run();
  s.app.cleanup.run(now);
  assert.equal(s.app.cleanup.state().pending.length, 2);

  const channel = video(s, "BenchLab001").channel_id;
  for (const [id, vid, status] of [["clip-00000001", "BenchLab001", "waiting"], ["clip-00000002", "BenchLab002", "making"]]) {
    d.prepare("INSERT INTO clips (id, video_id, channel_id, title, start_s, end_s, status, created_at) VALUES (?, ?, ?, 'Clip', 0, 5, ?, ?)").run(id, vid, channel, status, now);
  }
  assert.equal((await s.call("POST", "/api/cleanup/BenchLab001/delete", {})).status, 409);
  assert.equal((await s.call("DELETE", "/api/videos/BenchLab002")).status, 409);
  d.prepare("UPDATE channels SET keep_rule = 'days:7' WHERE id = ?").run(channel);
  assert.equal(s.app.cleanup.run(now + 2 * GRACE_MS).deleted, 0);
  assert.equal(s.app.cleanup.state().pending.length, 0);

  d.prepare("UPDATE clips SET status = 'failed'").run();
  s.app.cleanup.run(now + 3 * GRACE_MS);
  assert.equal(s.app.cleanup.state().pending.length, 2, "protection ends when clips no longer need the video");
});

test("an unavailable media folder pauses downloads and cleanup until it returns", async (t) => {
  const s = await start();
  t.after(s.stop);
  await download(s, ["BenchLab001"], "cache");
  const d = s.database;
  const now = Date.now();
  d.prepare("UPDATE videos SET added_at = ?").run(now - 3 * 86400000);
  d.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('cacheLimitGb', '0.000000001')").run();
  s.app.cleanup.run(now);

  const media = s.config.mediaDir;
  const away = `${media}-away`;
  fs.renameSync(media, away);
  fs.mkdirSync(media); // an empty mount point left behind
  t.after(() => {
    if (fs.existsSync(away)) {
      fs.rmSync(media, { recursive: true, force: true });
      fs.renameSync(away, media);
    }
  });

  assert.ok(s.app.cleanup.run(now + 2 * GRACE_MS).paused);
  assert.ok(video(s, "BenchLab001"), "the database keeps the video");
  assert.equal(s.app.cleanup.state().pending.length, 1);
  assert.equal((await s.call("DELETE", "/api/videos/BenchLab001")).status, 503);
  assert.equal((await s.call("POST", "/api/cleanup/BenchLab001/delete", {})).status, 503);

  await s.call("POST", "/api/downloads", { items: [{ id: "BenchLab002" }] });
  await pause(100);
  const state = (await s.call("GET", "/api/downloads")).body;
  assert.match(state.pausedReason, /media folder is unavailable/);
  assert.equal(state.waiting.length, 1);
  assert.deepEqual(fs.readdirSync(media), [], "nothing is written to the empty mount point");

  fs.rmSync(media, { recursive: true, force: true });
  fs.renameSync(away, media);
  s.app.downloads.poke();
  await s.until(() => video(s, "BenchLab002"));
  assert.equal(s.app.cleanup.run(now + 2 * GRACE_MS).deleted, 1);
});

test("upgrading an existing library doesn't mark a disconnected media folder", async (t) => {
  const s = await start();
  t.after(s.stop);
  await download(s, ["BenchLab001"]);
  const settings = db.settings(s.database);
  settings.remove("mediaStorageId");
  const marker = path.join(s.config.mediaDir, ".better-yt-media");
  fs.rmSync(marker);
  const channels = path.join(s.config.mediaDir, "channels");
  fs.renameSync(channels, `${channels}-away`);
  const lib = createLibrary({ db: s.database, config: s.config });
  assert.ok(lib.storageProblem());
  assert.equal(fs.existsSync(marker), false);
  fs.renameSync(`${channels}-away`, channels);
  assert.equal(lib.storageProblem(), null);
  assert.equal(fs.existsSync(marker), true);
});

test("a library moved without its hidden marker is accepted again once its videos are found", async (t) => {
  const s = await start();
  t.after(s.stop);
  await download(s, ["BenchLab001"]);
  const id = db.settings(s.database).get("mediaStorageId");
  assert.ok(id);
  const marker = path.join(s.config.mediaDir, ".better-yt-media");
  fs.rmSync(marker);
  const lib = createLibrary({ db: s.database, config: s.config });
  assert.equal(lib.storageProblem(), null, "the videos are there, so it's the library");
  assert.equal(fs.readFileSync(marker, "utf8").trim(), id, "the marker is written back with the same ID");
  // A different marker (another library's) with the videos present is also accepted.
  fs.writeFileSync(marker, "someone-else\n");
  assert.equal(lib.storageProblem(), null);
  assert.equal(fs.readFileSync(marker, "utf8").trim(), id);
});

test("downloads pause when disk space is low and resume when it returns", async (t) => {
  const s = await start();
  t.after(() => { delete process.env.FAKE_YTDLP_MODE; return s.stop(); });
  const original = fs.statfsSync;
  let low = true;
  t.mock.method(fs, "statfsSync", (p, ...args) => {
    if (path.resolve(String(p)) === s.config.mediaDir && low) return { bavail: 100, bsize: 1000 };
    return original(p, ...args);
  });
  await s.call("POST", "/api/downloads", { items: [{ id: "BenchLab001" }] });
  await pause(100);
  let state = (await s.call("GET", "/api/downloads")).body;
  assert.match(state.pausedReason, /less than 1000 MB free/);
  assert.equal(state.waiting.length, 1);
  assert.equal(state.history.length, 0);

  low = false;
  process.env.FAKE_YTDLP_MODE = "slow";
  s.app.downloads.poke();
  await s.until((x) => x.current);
  low = true;
  // Progress from the downloader checks the space again.
  await s.until((x) => !x.current && x.waiting.length === 1, 8000);
  state = (await s.call("GET", "/api/downloads")).body;
  assert.equal(state.history.length, 0);

  low = false;
  delete process.env.FAKE_YTDLP_MODE;
  s.app.downloads.poke();
  await s.until(() => video(s, "BenchLab001"), 8000);
});

test("temporary download errors are retried with a limit; permanent ones fail", async (t) => {
  const s = await start();
  const counter = path.join(s.config.dataDir, "counter");
  t.after(() => {
    delete process.env.FAKE_YTDLP_MODE;
    delete process.env.FAKE_YTDLP_COUNTER;
    return s.stop();
  });
  process.env.FAKE_YTDLP_COUNTER = counter;
  process.env.FAKE_YTDLP_MODE = "network-once";
  await s.call("PUT", "/api/downloads/settings", { delaySeconds: 0, jitterSeconds: 0 });
  await s.call("POST", "/api/downloads", { items: [{ id: "BenchLab001" }] });
  const row = (id) => s.database.prepare("SELECT * FROM downloads WHERE video_id = ? ORDER BY id DESC").get(id);
  await waitFor(() => row("BenchLab001")?.retry_at);
  assert.equal(row("BenchLab001").status, "waiting");
  assert.equal(row("BenchLab001").retry_count, 1);
  assert.match(row("BenchLab001").error, /Retry 1 of 3/);

  // Other downloads can run while this one waits.
  await s.call("POST", "/api/downloads", { items: [{ id: "BenchLab002" }] });
  await waitFor(() => video(s, "BenchLab002"));
  s.database.prepare("UPDATE downloads SET retry_at = ? WHERE video_id = 'BenchLab001'").run(Date.now() - 1);
  s.app.downloads.poke();
  await waitFor(() => video(s, "BenchLab001"));

  process.env.FAKE_YTDLP_MODE = "network";
  await s.call("POST", "/api/downloads", { items: [{ id: "BenchLab003" }] });
  for (let n = 1; n <= 3; n++) {
    await waitFor(() => row("BenchLab003")?.retry_count === n && row("BenchLab003").retry_at);
    s.database.prepare("UPDATE downloads SET retry_at = ? WHERE video_id = 'BenchLab003'").run(Date.now() - 1);
    s.app.downloads.poke();
  }
  await waitFor(() => row("BenchLab003").status === "failed");

  process.env.FAKE_YTDLP_MODE = "private";
  await s.call("POST", "/api/downloads", { items: [{ id: "BenchLab004" }] });
  await waitFor(() => row("BenchLab004")?.status === "failed");
  assert.equal(row("BenchLab004").retry_count, 0);
});

test("a file that can't be read ends only that response", async (t) => {
  const s = await start();
  t.after(s.stop);
  await download(s, ["BenchLab001"]);
  const backup = (await s.call("POST", "/api/backups", {})).body.backup;
  const original = fs.createReadStream;
  t.mock.method(fs, "createReadStream", (file, ...args) => original(`${file}.missing`, ...args));
  for (const url of ["/media/video/BenchLab001", `/api/backups/${backup.name}`, "/app.css"]) {
    await assert.rejects(s.call("GET", url));
  }
  await assert.rejects(s.call("GET", "/media/video/BenchLab001", null, { range: "bytes=0-3" }));
  t.mock.restoreAll();
  assert.equal((await s.call("GET", "/api/health")).status, 200);
  assert.equal((await s.call("GET", "/media/video/BenchLab001")).body, "fake video BenchLab001");
});

test("database files and backups are private, including existing ones", async (t) => {
  const s = await start();
  t.after(s.stop);
  const backup = (await s.call("POST", "/api/backups", {})).body.backup;
  const file = s.config.dbFile;
  const backupFile = path.join(s.config.dataDir, "backups", backup.name);
  const mode = (f) => fs.statSync(f).mode & 0o777;
  if (process.platform === "win32") return;
  for (const f of [file, `${file}-wal`, `${file}-shm`, backupFile]) assert.equal(mode(f), 0o600, f);

  for (const f of [file, `${file}-wal`, `${file}-shm`, backupFile]) fs.chmodSync(f, 0o644);
  const again = db.open(file);
  again.close();
  for (const f of [file, backupFile]) assert.equal(mode(f), 0o600, f);
});

test("restoring checks the backup first and replaces the database safely", async (t) => {
  const s = await start();
  const settings = db.settings(s.database);
  settings.set("restoreTest", "before");
  const backup = (await s.call("POST", "/api/backups", {})).body.backup;
  settings.set("restoreTest", "after");
  // Stop the app but keep its files for the offline restore.
  await s.app.close();
  s.server.closeAllConnections();
  await new Promise((r) => s.server.close(r));
  s.database.close();

  const cli = (...args) => spawnSync(process.execPath, [path.join(__dirname, "..", "src", "cli.js"), ...args], {
    env: { ...process.env, BETTER_YT_DATA_DIR: s.config.dataDir, BETTER_YT_MEDIA_DIR: s.config.mediaDir },
    encoding: "utf8",
  });
  const read = () => {
    const d = new DatabaseSync(s.config.dbFile, { readOnly: true });
    try { return JSON.parse(d.prepare("SELECT value FROM settings WHERE key = 'restoreTest'").get().value); }
    finally { d.close(); }
  };
  t.after(() => fs.rmSync(path.dirname(s.config.dataDir), { recursive: true, force: true }));

  const bad = "better-yt-manual-2000.db";
  fs.writeFileSync(path.join(s.config.dataDir, "backups", bad), "not a database");
  const refused = cli("restore", bad);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /Can't restore this backup/);
  assert.equal(read(), "after");

  // Leave recent changes in the WAL, as after an abrupt stop.
  const live = new DatabaseSync(s.config.dbFile);
  live.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
  live.prepare("UPDATE settings SET value = ? WHERE key = 'restoreTest'").run(JSON.stringify("wal"));
  const walCopy = fs.readFileSync(`${s.config.dbFile}-wal`);
  live.close();
  fs.writeFileSync(`${s.config.dbFile}-wal`, walCopy);

  const ok = cli("restore", backup.name);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(read(), "before");
  if (process.platform !== "win32") assert.equal(fs.statSync(s.config.dbFile).mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(s.config.dataDir).filter((n) => n.startsWith(".better-yt-restore-")), []);

  // A damaged current database can still be replaced.
  fs.writeFileSync(s.config.dbFile, "damaged database content that is long enough to be read as a header................................................................");
  const recovered = cli("restore", backup.name);
  assert.equal(recovered.status, 0, recovered.stderr);
  assert.equal(read(), "before");
});

test("exports include topics, blocked channels, retention rules and pinned videos", async (t) => {
  const a = await start();
  t.after(a.stop);
  await download(a, ["BenchLab001", "BenchLab002"]);
  const d = a.database;
  const channel = video(a, "BenchLab001").channel_id;
  d.prepare("UPDATE channels SET keep_rule = 'newest:5' WHERE id = ?").run(channel);
  a.app.cleanup.keep("BenchLab001");
  const now = Date.now();
  d.prepare("INSERT INTO topics (account_id, name, kind, origin, state, created_at) VALUES (1, 'Electronics', 'tab', 'manual', 'on', ?), (1, 'removed topic', 'general', 'auto', 'removed', ?)").run(now, now);
  d.prepare("INSERT INTO rec_blocked (account_id, channel_id, name, created_at) VALUES (1, 'UCdeepFieldTest000000001', 'Deep Field', ?)").run(now);

  const parts = ["settings", "preferences"];
  const file = (await a.call("POST", "/api/export", { parts })).body;
  assert.equal(file.settings.mediaStorageId, undefined);
  assert.deepEqual(file.pinnedVideos, ["BenchLab001"]);

  // A fresh server: the video arrives after the settings are restored.
  const b = await start();
  t.after(b.stop);
  const marker = db.settings(b.database).get("mediaStorageId");
  const r = await b.call("POST", "/api/export/restore", { file, parts, mode: "replace" });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(db.settings(b.database).get("mediaStorageId"), marker);
  assert.equal(b.database.prepare("SELECT keep_rule FROM channels WHERE id = ?").get(channel).keep_rule, "newest:5");
  assert.deepEqual(b.database.prepare("SELECT name, state FROM topics ORDER BY name").all().map((x) => [x.name, x.state]), [["Electronics", "on"], ["removed topic", "removed"]]);
  assert.equal(b.database.prepare("SELECT COUNT(*) AS n FROM rec_blocked").get().n, 1);

  await download(b, ["BenchLab001"]);
  assert.equal(video(b, "BenchLab001").pinned, 1);
  assert.equal(video(b, "BenchLab001").storage, "keep");

  // An older export without these fields leaves them alone.
  const old = { ...file };
  for (const k of ["topics", "blockedChannels", "channelRules", "pinnedVideos"]) delete old[k];
  await b.call("POST", "/api/export/restore", { file: old, parts, mode: "replace" });
  assert.equal(b.database.prepare("SELECT COUNT(*) AS n FROM topics").get().n, 2);
  assert.equal(video(b, "BenchLab001").pinned, 1);

  // Personal imports restore personal preferences only.
  await b.call("POST", "/api/users", { name: "Sam", email: "sam@example.test", password: "sams-test-pass", role: "member" });
  const sam = b.client();
  await sam("POST", "/api/auth/sign-in", { email: "sam@example.test", password: "sams-test-pass" });
  const mine = (await a.call("GET", "/api/me/export")).body;
  assert.equal(mine.channelRules, undefined);
  assert.equal(mine.pinnedVideos, undefined);
  const imported = await sam("POST", "/api/me/import", { file: { ...mine, pinnedVideos: ["BenchLab002"], channelRules: [] } });
  assert.equal(imported.status, 200, JSON.stringify(imported.body));
  const samId = b.database.prepare("SELECT id FROM accounts WHERE email = 'sam@example.test'").get().id;
  assert.equal(b.database.prepare("SELECT COUNT(*) AS n FROM topics WHERE account_id = ?").get(samId).n, 2);
  assert.equal(b.database.prepare("SELECT keep_rule FROM channels WHERE id = ?").get(channel).keep_rule, "newest:5");
});

test("found by stress testing: odd input, same-second backups, big bodies, double retries, big libraries", async (t) => {
  const s = await start();
  t.after(s.stop);

  // A preference named like a built-in property is just unknown.
  for (const key of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
    const r = await s.call("PUT", "/api/preferences", JSON.parse(`{"${key}": {"x": 1}}`));
    assert.equal(r.status, 400, key);
  }

  // Two backups in the same second both work.
  const a = await s.call("POST", "/api/backups", {});
  const b = await s.call("POST", "/api/backups", {});
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);

  // A body that's too large gets an answer, not a dropped connection.
  const res = await fetch(`${s.base}/api/auth/sign-in`, { method: "POST", headers: { "content-type": "application/json", origin: s.base }, body: "x".repeat(2 * 1024 * 1024) });
  assert.equal(res.status, 413);

  // Retrying a failed download of a video that's queued again doesn't queue it twice.
  const d = s.database;
  d.prepare("INSERT INTO downloads (url, video_id, storage, status, position, added_at, finished_at) VALUES ('u', 'aaaaaaaaaa1', 'keep', 'failed', 1, 0, 1)").run();
  const failed = Number(d.prepare("SELECT id FROM downloads WHERE status = 'failed'").get().id);
  await s.call("PUT", "/api/downloads/settings", { running: false });
  await s.call("POST", "/api/downloads", { items: [{ id: "aaaaaaaaaa1" }] });
  await s.call("POST", `/api/downloads/${failed}/retry`, {});
  await s.call("POST", "/api/downloads/retry-failed", {});
  assert.equal(d.prepare("SELECT COUNT(*) AS n FROM downloads WHERE video_id = 'aaaaaaaaaa1' AND status IN ('waiting', 'downloading')").get().n, 1);

  // The whole library is listed, not just the newest 1,000.
  const now = Date.now();
  d.prepare("INSERT INTO channels (id, name, folder, created_at, updated_at) VALUES ('UCbigLibraryTest00000001', 'Big', 'channels/Big', 0, 0)").run();
  const add = d.prepare("INSERT INTO videos (id, channel_id, title, season, episode, file, storage, added_at) VALUES (?, 'UCbigLibraryTest00000001', 't', 2024, ?, ?, 'keep', ?)");
  db.transaction(d, () => { for (let i = 0; i < 1100; i++) add.run(`big${String(i).padStart(8, "0")}`, i, `channels/Big/${i}.mp4`, now - i); });
  assert.equal((await s.call("GET", "/api/library")).body.videos.length, 1100);
});
