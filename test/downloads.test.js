const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { parseLink } = require("../src/lib/links");
const ytdlp = require("../src/ytdlp");

const { start } = require("./helpers");

const files = (root) => fs.readdirSync(root, { recursive: true }).map(String).sort();

test("links are recognised and rebuilt from the ID only", () => {
  assert.deepEqual(parseLink("https://youtu.be/dQw4w9WgXcQ?t=3"), { kind: "video", id: "dQw4w9WgXcQ", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" });
  assert.equal(parseLink("youtube.com/watch?v=dQw4w9WgXcQ&list=PLx").kind, "video");
  assert.equal(parseLink("https://www.youtube.com/shorts/dQw4w9WgXcQ").id, "dQw4w9WgXcQ");
  assert.equal(parseLink("https://www.youtube.com/playlist?list=PLabc123def456").kind, "playlist");
  assert.equal(parseLink("https://www.youtube.com/@BenchLab").url, "https://www.youtube.com/@BenchLab/videos");
  assert.equal(parseLink("@BenchLab").kind, "channel");
  assert.equal(parseLink("https://www.youtube.com/channel/UCabcdefghijklmnopqrstuv").kind, "channel");
  for (const bad of ["", "hello", "https://evil.com/watch?v=dQw4w9WgXcQ", "https://youtube.com/watch?v=short", "https://youtube.com.evil.com/watch?v=dQw4w9WgXcQ", "--exec=rm"]) {
    assert.equal(parseLink(bad), null, bad);
  }
});

test("quality picks a height cap and browser-friendly codecs", () => {
  assert.match(ytdlp.formatArgs("720p")[1], /height<=720/);
  assert.doesNotMatch(ytdlp.formatArgs("Best available")[1], /height/);
  assert.equal(ytdlp.progressOf("byt-progress 250 NA 1000"), 0.25);
  assert.equal(ytdlp.progressOf("[download] other"), null);
});

test("a pasted link downloads and is filed into the layout", async (t) => {
  const s = await start();
  t.after(s.stop);
  const link = await s.call("POST", "/api/links/resolve", { text: "https://youtu.be/BenchLab001" });
  assert.equal(link.body.kind, "video");
  assert.equal(link.body.inLibrary, false);

  const preview = await s.call("GET", "/api/videos/BenchLab001/preview");
  assert.equal(preview.status, 200);
  assert.deepEqual(
    { title: preview.body.video.title, channel: preview.body.video.channel, date: preview.body.video.uploadDate, desc: preview.body.video.description, thumb: preview.body.video.thumb },
    { title: "Looked up BenchLab001", channel: "Bench Lab", date: "2024-01-05", desc: "From YouTube.", thumb: "/media/yt-thumb/BenchLab001" });
  assert.equal((await s.call("GET", "/api/videos/deletedVid0/preview")).body.error, "YouTube says this video isn’t available.");
  assert.equal((await s.call("GET", "/api/videos/not-an-id/preview")).status, 404);

  const added = await s.call("POST", "/api/downloads", { items: [{ id: "BenchLab001" }] });
  assert.deepEqual(added.body, { added: 1, skipped: 0 });
  const state = await s.until((x) => x.history.length === 1);
  assert.equal(state.history[0].status, "done", JSON.stringify(state));

  const all = files(s.config.mediaDir);
  const dir = "channels/Bench Lab [UCbenchLabTest0000000001]/Season 2026/";
  for (const suffix of [".mp4", "-thumb.jpg", ".nfo", ".info.json", ".comments.json"]) {
    assert.ok(all.includes(`${dir}Bench Lab - S2026E031201 - Video BenchLab001 with odd (chars) [BenchLab001]${suffix}`.replace("(chars)", "chars")), suffix);
  }
  assert.ok(all.includes("channels/Bench Lab [UCbenchLabTest0000000001]/tvshow.nfo"));
  assert.ok(!all.some((f) => f.startsWith(".incoming/") && f.length > ".incoming/".length + 3), "incoming cleaned up");

  const info = JSON.parse(fs.readFileSync(path.join(s.config.mediaDir, all.find((f) => f.endsWith(".info.json"))), "utf8"));
  assert.equal(info.formats, undefined);
  assert.equal(info.comments, undefined);

  const list = await s.call("GET", "/api/videos");
  assert.equal(list.body.videos.length, 1);
  assert.equal(list.body.videos[0].channel, "Bench Lab");
  assert.equal(list.body.videos[0].thumb, "/media/thumb/BenchLab001");
  assert.equal((await s.call("POST", "/api/links/resolve", { text: "https://youtu.be/BenchLab001" })).body.inLibrary, true);
});

test("videos stream with seeking, and only when signed in", async (t) => {
  const s = await start();
  t.after(s.stop);
  await s.call("POST", "/api/downloads", { items: [{ id: "BenchLab001" }] });
  await s.until((x) => x.history.length === 1);
  const whole = await s.call("GET", "/media/video/BenchLab001");
  assert.equal(whole.status, 200);
  assert.equal(whole.body, "fake video BenchLab001");
  const part = await s.call("GET", "/media/video/BenchLab001", null, { range: "bytes=5-9" });
  assert.equal(part.status, 206);
  assert.equal(part.body, "video");
  assert.equal(part.headers.get("content-range"), `bytes 5-9/${"fake video BenchLab001".length}`);
  assert.equal((await s.call("GET", "/media/video/BenchLab001", null, { range: "bytes=999-" })).status, 416);
  await s.call("POST", "/api/auth/sign-out", {});
  assert.equal((await s.call("GET", "/media/video/BenchLab001")).status, 401);
});

test("same-day uploads get the next episode number; repeats are skipped", async (t) => {
  const s = await start();
  t.after(s.stop);
  await s.call("POST", "/api/downloads", { items: [{ id: "BenchLab001" }, { id: "BenchLab002" }, { id: "BenchLab001" }] });
  await s.until((x) => x.history.length === 2 && !x.current && !x.waiting.length);
  const eps = s.database.prepare("SELECT id, episode FROM videos ORDER BY episode").all().map((r) => `${r.id}:${r.episode}`);
  assert.deepEqual(eps, ["BenchLab001:31201", "BenchLab002:31202"]);
  const again = await s.call("POST", "/api/downloads", { items: [{ id: "BenchLab002" }] });
  assert.deepEqual(again.body, { added: 0, skipped: 1 });
});

test("failures are readable, and can be retried", async (t) => {
  const s = await start();
  t.after(() => { delete process.env.FAKE_YTDLP_MODE; return s.stop(); });
  process.env.FAKE_YTDLP_MODE = "fail";
  await s.call("POST", "/api/downloads", { items: [{ id: "BenchLab003" }] });
  const failed = await s.until((x) => x.history[0]?.status === "failed");
  assert.match(failed.history[0].error, /sign-in verification/);
  assert.ok(!s.database.prepare("SELECT 1 FROM videos").get());

  delete process.env.FAKE_YTDLP_MODE;
  await s.call("POST", `/api/downloads/${failed.history[0].id}/retry`, {});
  const done = await s.until((x) => x.history[0]?.status === "done");
  assert.equal(done.history.length, 1);
});

test("a refused stream is retried once with another player client", async (t) => {
  const s = await start();
  t.after(() => { delete process.env.FAKE_YTDLP_MODE; return s.stop(); });
  process.env.FAKE_YTDLP_MODE = "403-once";
  await s.call("POST", "/api/downloads", { items: [{ id: "BenchLab006" }] });
  const done = await s.until((x) => x.history.length === 1);
  assert.equal(done.history[0].status, "done", JSON.stringify(done.history[0]));
  assert.ok(s.lines.some((l) => /another player client/.test(l)));
});

test("stopping the queue puts the current download back in line", async (t) => {
  const s = await start();
  t.after(() => { delete process.env.FAKE_YTDLP_MODE; return s.stop(); });
  process.env.FAKE_YTDLP_MODE = "slow";
  await s.call("POST", "/api/downloads", { items: [{ id: "BenchLab004" }, { id: "BenchLab005" }] });
  await s.until((x) => x.current);
  await s.call("PUT", "/api/downloads/settings", { running: false });
  const paused = await s.until((x) => !x.current);
  assert.equal(paused.running, false);
  assert.deepEqual(paused.waiting.map((w) => w.videoId), ["BenchLab004", "BenchLab005"]);
  assert.equal(paused.history.length, 0);

  await s.call("POST", "/api/downloads/reorder", { ids: [paused.waiting[1].id, paused.waiting[0].id] });
  assert.deepEqual((await s.call("GET", "/api/downloads")).body.waiting.map((w) => w.videoId), ["BenchLab005", "BenchLab004"]);
});

test("playlists list their videos; guests can't download", async (t) => {
  const s = await start();
  t.after(s.stop);
  const pl = await s.call("POST", "/api/links/resolve", { text: "https://www.youtube.com/playlist?list=PLabc123def456" });
  assert.equal(pl.body.count, 2);
  assert.deepEqual(pl.body.entries.map((e) => e.id), ["aaaaaaaaaa1", "aaaaaaaaaa2"]);
  assert.equal((await s.call("POST", "/api/links/resolve", { text: "not a link" })).status, 400);
  assert.equal((await s.call("POST", "/api/downloads", { items: [{ id: "../../etc/pw" }] })).status, 400);

  s.database.prepare("UPDATE accounts SET role = 'guest'").run();
  assert.equal((await s.call("POST", "/api/downloads", { items: [{ id: "BenchLab001" }] })).status, 403);
  assert.equal((await s.call("PUT", "/api/downloads/settings", { running: false })).status, 403);
});

test("details of a saved video come from the library, without asking YouTube", async (t) => {
  const s = await start();
  t.after(s.stop);
  await s.call("POST", "/api/downloads", { items: [{ id: "BenchLab001" }] });
  await s.until((x) => x.history.length === 1);
  process.env.FAKE_YTDLP_MODE = "fail";
  t.after(() => { delete process.env.FAKE_YTDLP_MODE; });
  const v = (await s.call("GET", "/api/videos/BenchLab001/preview")).body.video;
  assert.deepEqual([v.title, v.description, v.uploadDate, v.likes, v.thumb], ["Video BenchLab001 / with: odd <chars>", "A test video.", "2026-03-12", 678, "/media/thumb/BenchLab001"]);
});
