const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { start } = require("./helpers");
const { assetName, checkCookies } = require("../src/ytdlp-install");
const ytdlp = require("../src/ytdlp");
const { GRACE_MS } = require("../src/cleanup");

test("the right yt-dlp file is chosen for each computer", () => {
  assert.equal(assetName("linux", "x64"), "yt-dlp_linux");
  assert.equal(assetName("linux", "arm64"), "yt-dlp_linux_aarch64");
  assert.equal(assetName("darwin", "arm64"), "yt-dlp_macos");
  assert.equal(assetName("win32", "x64"), "yt-dlp.exe");
});

/** A stand-in for GitHub's API and release downloads. */
async function fakeGithub(script) {
  const g = { sums: null, script };
  const server = http.createServer((req, res) => {
    const base = `http://127.0.0.1:${server.address().port}`;
    if (req.url === "/repos/yt-dlp/yt-dlp/releases/latest") {
      res.setHeader("content-type", "application/json");
      return res.end(JSON.stringify({ tag_name: "2099.01.01", assets: [
        { name: assetName(), browser_download_url: `${base}/dl/${assetName()}` },
        { name: "SHA2-256SUMS", browser_download_url: `${base}/dl/SHA2-256SUMS` },
      ] }));
    }
    if (req.url === `/dl/${assetName()}`) return res.end(g.script);
    if (req.url === "/dl/SHA2-256SUMS") return res.end(g.sums ?? `${crypto.createHash("sha256").update(g.script).digest("hex")}  ${assetName()}\nffff  other\n`);
    res.writeHead(404); res.end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  g.api = `http://127.0.0.1:${server.address().port}`;
  g.close = () => server.close();
  return g;
}

test("yt-dlp is downloaded, checked against its checksum, and installed", async (t) => {
  const gh = await fakeGithub("#!/bin/sh\necho 2099.01.01\n");
  t.after(gh.close);
  const s = await start({ YTDLP_RELEASES_API: gh.api });
  t.after(s.stop);
  const target = path.join(s.config.dataDir, "bin", process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp");

  gh.sums = `${"0".repeat(64)}  ${assetName()}\n`;
  await assert.rejects(s.app.installer.install(), /checksum/);
  assert.ok(!fs.existsSync(target), "a file that doesn't match isn't installed");

  gh.sums = null;
  assert.equal(await s.app.installer.install(), "2099.01.01");
  assert.ok(fs.existsSync(target));
  assert.equal(fs.statSync(target).mode & 0o111, 0o111, "it can run");

  gh.script = "#!/bin/sh\nexit 3\n";
  await assert.rejects(s.app.installer.install({ force: true }), /didn’t start/);
  assert.match(fs.readFileSync(target, "utf8"), /2099/, "a broken update leaves the working copy alone");

  assert.equal((await s.call("PUT", "/api/ytdlp/settings", { channel: "beta" })).status, 400);
  const st = (await s.call("PUT", "/api/ytdlp/settings", { channel: "nightly", autoUpdate: false })).body;
  assert.deepEqual([st.channel, st.autoUpdate, st.source], ["nightly", false, "env"]);
});

test("YouTube cookies are checked, used by yt-dlp, and never sent back", async (t) => {
  const s = await start();
  t.after(s.stop);
  const good = "# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t1999999999\tSID\tsecret-value\n#HttpOnly_.youtube.com\tTRUE\t/\tTRUE\t1999999999\tHSID\tother\n.google.com\tTRUE\t/\tTRUE\t1999999999\tNID\tx\n";
  assert.deepEqual(checkCookies(good), { youtube: 2, lines: 3 });
  assert.throws(() => checkCookies("hello world"), /cookies\.txt/);
  assert.throws(() => checkCookies(".google.com\tTRUE\t/\tTRUE\t0\tNID\tx\n"), /no YouTube cookies/);

  assert.equal((await s.call("PUT", "/api/cookies", { text: "nope" })).status, 400);
  const saved = (await s.call("PUT", "/api/cookies", { text: good })).body;
  assert.deepEqual([saved.saved, saved.youtube], [true, 2]);
  const shown = await s.call("GET", "/api/cookies");
  assert.ok(!JSON.stringify(shown.body).includes("secret-value"));
  const file = ytdlp.cookiesPath(s.config);
  if (process.platform !== "win32") assert.equal(fs.statSync(file).mode & 0o777, 0o600, "only the server can read it");
  assert.deepEqual(ytdlp.commonArgs(s.config).slice(ytdlp.commonArgs(s.config).indexOf("--cookies"), ytdlp.commonArgs(s.config).indexOf("--cookies") + 2), ["--cookies", file]);
  assert.equal((await s.call("DELETE", "/api/cookies")).body.saved, false);
  assert.ok(!ytdlp.commonArgs(s.config).includes("--cookies"));
});

test("cache cleanup marks the least used cleanable videos, waits a day, then deletes them", async (t) => {
  const s = await start();
  t.after(s.stop);
  await s.call("POST", "/api/downloads", { items: [{ id: "BenchLab001" }, { id: "BenchLab002" }, { id: "BenchLab003" }, { id: "BenchLab004" }], storage: "cache" });
  await s.until((x) => x.history.length === 4 && !x.current && !x.waiting.length);
  const db = s.database;
  const now = Date.now();
  // Oldest first: 001, 002, 003; 004 stays "kept".
  ["BenchLab001", "BenchLab002", "BenchLab003", "BenchLab004"].forEach((id, i) => db.prepare("UPDATE videos SET added_at = ? WHERE id = ?").run(now - (10 - i) * 3600000, id));
  db.prepare("UPDATE videos SET storage = 'keep' WHERE id = 'BenchLab004'").run();
  await s.call("POST", "/api/lists/later/items", { id: "BenchLab001" });
  const size = db.prepare("SELECT size_bytes AS n FROM videos WHERE id = 'BenchLab002'").get().n;
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('cacheLimitGb', ?)").run(JSON.stringify((size * 1.5) / 1e9));

  let r = s.app.cleanup.run(now);
  assert.deepEqual([r.marked, r.deleted], [2, 0]);
  let st = (await s.call("GET", "/api/cleanup")).body;
  assert.deepEqual(st.pending.map((p) => p.id), ["BenchLab002", "BenchLab003"], "Watch later and kept videos are safe");
  assert.ok(st.pending[0].deleteAt >= now + GRACE_MS - 1000);

  // Watching one takes it off the list; keeping another does too.
  await s.call("POST", "/api/videos/BenchLab003/progress", { position: 20, duration: 125 });
  assert.equal((await s.call("GET", "/api/cleanup")).body.pending.length, 1);
  r = s.app.cleanup.run(now + GRACE_MS + 1000);
  assert.equal(r.deleted, 1, "002 goes after a day; 003 was just watched");
  const file = path.join(s.config.mediaDir, db.prepare("SELECT file FROM videos WHERE id = 'BenchLab003'").get().file);
  const dir = path.dirname(file);
  assert.equal(fs.readdirSync(dir).filter((n) => n.includes("BenchLab002")).length, 0, "all of its files are gone");
  assert.equal((await s.call("GET", "/api/watch/BenchLab002")).body.video.inLibrary, false);
  assert.ok(fs.existsSync(file));

  // A raised limit takes everything off the list.
  db.prepare("UPDATE settings SET value = 'null' WHERE key = 'cacheLimitGb'").run();
  s.app.cleanup.run(now + 3 * GRACE_MS);
  assert.equal((await s.call("GET", "/api/cleanup")).body.pending.length, 0);

  // Keep and Delete now from Server settings.
  db.prepare("UPDATE settings SET value = ? WHERE key = 'cacheLimitGb'").run(JSON.stringify(1e-12));
  s.app.cleanup.run(now + 5 * GRACE_MS);
  st = (await s.call("GET", "/api/cleanup")).body;
  assert.deepEqual(st.pending.map((p) => p.id), ["BenchLab003"]);
  assert.equal((await s.call("POST", "/api/cleanup/BenchLab003/keep", {})).body.ok, true);
  assert.equal((await s.call("GET", "/api/cleanup")).body.pending.length, 0);
  assert.equal((await s.call("POST", "/api/cleanup/BenchLab004/delete", {})).status, 404, "only pending videos can be deleted here");
});

test("a channel's keep rule deletes its older videos after a day, sparing saved and kept ones", async (t) => {
  const s = await start();
  t.after(s.stop);
  const ids = ["BenchLab001", "BenchLab002", "BenchLab003", "BenchLab004", "BenchLab005"];
  await s.call("POST", "/api/downloads", { items: ids.map((id) => ({ id })) });
  await s.until((x) => x.history.length === 5 && !x.current && !x.waiting.length);
  const db = s.database;
  const now = Date.now();
  // Upload dates: 001 oldest … 005 newest. All are "kept" videos.
  ids.forEach((id, i) => db.prepare("UPDATE videos SET upload_date = ?, added_at = ? WHERE id = ?").run(`2026010${i + 1}`, now - (10 - i) * 86400000, id));
  const channel = db.prepare("SELECT channel_id AS c FROM videos WHERE id = 'BenchLab001'").get().c;
  await s.call("POST", "/api/lists/later/items", { id: "BenchLab001" });

  // Newest 3: 005, 004, 003 stay; 002 goes; 001 is in Watch later.
  let r = await s.call("PUT", `/api/channels/${channel}/keep`, { rule: "newest:3" });
  assert.equal(r.body.pending, 1);
  let st = (await s.call("GET", "/api/cleanup")).body;
  assert.deepEqual(st.pending.map((p) => [p.id, p.reason, p.rule]), [["BenchLab002", "channel", "newest:3"]]);
  assert.equal((await s.call("GET", `/api/channels/${channel}`)).body.channel.keepRule, "newest:3");

  // Keep pins it for good.
  await s.call("POST", "/api/cleanup/BenchLab002/keep", {});
  assert.equal(s.app.cleanup.run(now + 1000).marked, 0, "a kept video isn't marked again");

  // Only the newest: 004 and 003 are marked, and deleted a day later.
  r = await s.call("PUT", `/api/channels/${channel}/keep`, { rule: "newest:1" });
  assert.equal(r.body.pending, 2);
  assert.equal(s.app.cleanup.run(now + GRACE_MS + 60000).deleted, 2);
  assert.deepEqual(db.prepare("SELECT id FROM videos ORDER BY id").all().map((v) => v.id), ["BenchLab001", "BenchLab002", "BenchLab005"]);

  // Days: 005 was downloaded 5 days ago; the others are saved or kept.
  r = await s.call("PUT", `/api/channels/${channel}/keep`, { rule: "days:7" });
  assert.equal(r.body.pending, 0);
  db.prepare("UPDATE videos SET added_at = ? WHERE id = 'BenchLab005'").run(Date.now() - 8 * 86400000);
  r = await s.call("PUT", `/api/channels/${channel}/keep`, { rule: "days:7" });
  assert.equal(r.body.pending, 1);
  // Back to everything clears the list.
  r = await s.call("PUT", `/api/channels/${channel}/keep`, { rule: null });
  assert.equal(r.body.pending, 0);
  assert.equal((await s.call("GET", "/api/cleanup")).body.pending.length, 0);
  assert.equal((await s.call("PUT", `/api/channels/${channel}/keep`, { rule: "newest:3000" })).status, 400);

  // Only admins.
  await s.call("POST", "/api/users", { name: "Sam", email: "sam@example.test", password: "sams-test-pass", role: "member" });
  const sam = s.client();
  await sam("POST", "/api/auth/sign-in", { email: "sam@example.test", password: "sams-test-pass" });
  assert.equal((await sam("PUT", `/api/channels/${channel}/keep`, { rule: "newest:1" })).status, 403);
  assert.equal((await sam("DELETE", "/api/videos/BenchLab004")).status, 403);
});

test("an admin can delete a video from the server", async (t) => {
  const s = await start();
  t.after(s.stop);
  await s.call("POST", "/api/downloads", { items: [{ id: "BenchLab001" }] });
  await s.until((x) => x.history.length === 1 && !x.current && !x.waiting.length);
  const db = s.database;
  const file = path.join(s.config.mediaDir, db.prepare("SELECT file FROM videos WHERE id = 'BenchLab001'").get().file);
  assert.ok(fs.existsSync(file));
  await s.call("POST", "/api/lists/later/items", { id: "BenchLab001" });
  // Saved by someone: the admin has to confirm.
  const refused = await s.call("DELETE", "/api/videos/BenchLab001");
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /Watch later/);
  assert.ok(fs.existsSync(file));
  assert.equal((await s.call("DELETE", "/api/videos/BenchLab001?saved=delete")).body.ok, true);
  assert.ok(!fs.existsSync(file));
  assert.equal((await s.call("GET", "/api/watch/BenchLab001")).body.video.inLibrary, false);
  assert.deepEqual((await s.call("GET", "/api/lists/later")).body.items.map((v) => v.id), ["BenchLab001"], "it stays in Watch later");
  assert.equal((await s.call("DELETE", "/api/videos/BenchLab001?saved=delete")).status, 404);
  // Not saved by anyone: deleted straight away.
  await s.call("POST", "/api/downloads", { items: [{ id: "BenchLab002" }] });
  await s.until((x) => x.history.length === 2 && !x.current && !x.waiting.length);
  assert.equal((await s.call("DELETE", "/api/videos/BenchLab002")).body.ok, true);
});

test("liked and saved videos are never deleted by cleanup, even once marked", async (t) => {
  const s = await start();
  t.after(s.stop);
  const ids = ["BenchLab001", "BenchLab002", "BenchLab003", "BenchLab004", "BenchLab005"];
  await s.call("POST", "/api/downloads", { items: ids.map((id) => ({ id })), storage: "cache" });
  await s.until((x) => x.history.length === 5 && !x.current && !x.waiting.length);
  const db = s.database;
  const now = Date.now();
  ids.forEach((id, i) => db.prepare("UPDATE videos SET upload_date = ?, added_at = ? WHERE id = ?").run(`2026010${i + 1}`, now - (10 - i) * 86400000, id));
  const channel = db.prepare("SELECT channel_id AS c FROM videos WHERE id = 'BenchLab001'").get().c;
  // 001 liked, 002 in a playlist, 003 in Watch later; 004 and 005 aren't saved.
  await s.call("POST", "/api/lists/liked/items", { id: "BenchLab001" });
  await s.call("POST", "/api/lists", { name: "Mine", items: [{ id: "BenchLab002" }] });
  await s.call("POST", "/api/lists/later/items", { id: "BenchLab003" });
  const pending = async () => (await s.call("GET", "/api/cleanup")).body.pending.map((p) => p.id).sort();

  // Cache limit at almost nothing, and a channel rule keeping only the newest: only 004 and 005 can go.
  db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('cacheLimitGb', ?)").run(JSON.stringify(1e-12));
  await s.call("PUT", `/api/channels/${channel}/keep`, { rule: "newest:1" });
  assert.deepEqual(await pending(), ["BenchLab004", "BenchLab005"]);

  // Liking a marked video takes it off at once; Delete now can't remove it; nor can the run when it's due.
  await s.call("POST", "/api/lists/liked/items", { id: "BenchLab004" });
  assert.deepEqual(await pending(), ["BenchLab005"]);
  db.prepare("UPDATE videos SET pending_delete_at = ?, pending_reason = 'cache' WHERE id = 'BenchLab004'").run(now);
  assert.equal((await s.call("POST", "/api/cleanup/BenchLab004/delete", {})).status, 404);
  db.prepare("UPDATE videos SET pending_delete_at = ? WHERE id = 'BenchLab004'").run(now);
  s.app.cleanup.run(now + 10 * GRACE_MS);
  s.app.cleanup.run(now + 20 * GRACE_MS);
  assert.deepEqual(db.prepare("SELECT id FROM videos ORDER BY id").all().map((v) => v.id), ids.slice(0, 4), "only the unsaved 005 was deleted");
});
