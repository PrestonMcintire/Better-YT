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
