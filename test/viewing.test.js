const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { start } = require("./helpers");

async function downloaded(s, ids) {
  await s.call("POST", "/api/downloads", { items: ids.map((id) => ({ id })) });
  await s.until((x) => x.history.length >= ids.length && !x.current && !x.waiting.length);
}

test("watch progress is saved per person and marks videos finished", async (t) => {
  const s = await start();
  t.after(s.stop);
  await downloaded(s, ["BenchLab001"]);
  const save = (position) => s.call("POST", "/api/videos/BenchLab001/progress", { position, duration: 125 });
  assert.equal((await save(4)).body.saved, false, "a few seconds don't count");
  assert.equal((await save(60)).body.completed, false);
  let lib = (await s.call("GET", "/api/library")).body.videos;
  assert.deepEqual(lib[0].progress && [lib[0].progress.position, lib[0].progress.completed], [60, false]);
  assert.equal((await save(120)).body.completed, true);
  await s.call("POST", "/api/videos/BenchLab001/progress", { reset: true });
  lib = (await s.call("GET", "/api/library")).body.videos;
  assert.equal(lib[0].progress, null);
  assert.equal((await s.call("POST", "/api/videos/bad/progress", { position: 1 })).status, 404);
});

test("library search matches titles and channels, with wildcards escaped", async (t) => {
  const s = await start();
  t.after(s.stop);
  await downloaded(s, ["BenchLab001"]);
  const find = async (q) => (await s.call("GET", `/api/search?q=${encodeURIComponent(q)}`)).body.results.map((r) => r.id);
  assert.deepEqual(await find("benchlab001"), ["BenchLab001"]);
  assert.deepEqual(await find("bench lab"), ["BenchLab001"]);
  assert.deepEqual(await find("%"), []);
  assert.deepEqual(await find("nothing like it"), []);
});

test("YouTube search is cached and fills in the video page", async (t) => {
  const s = await start();
  t.after(() => { delete process.env.FAKE_YTDLP_MODE; return s.stop(); });
  const first = await s.call("GET", "/api/search?where=youtube&q=radio%20telescopes");
  assert.deepEqual(first.body.results.map((r) => r.id), ["searchRes01", "searchRes02"]);
  assert.equal(first.body.results[0].thumb, "/media/yt-thumb/searchRes01");
  process.env.FAKE_YTDLP_MODE = "fail";
  const again = await s.call("GET", "/api/search?where=youtube&q=Radio%20Telescopes");
  assert.equal(again.status, 200, "served from cache");
  delete process.env.FAKE_YTDLP_MODE;

  const page = await s.call("GET", "/api/watch/searchRes01");
  assert.equal(page.body.video.inLibrary, false);
  assert.equal(page.body.video.title, "Result for radio telescopes");
  assert.equal(page.body.video.channel, "Deep Field");
});

test("watching a video that isn't saved downloads it first, ahead of the queue", async (t) => {
  const s = await start();
  t.after(() => { delete process.env.FAKE_YTDLP_MODE; return s.stop(); });
  await s.call("PUT", "/api/downloads/settings", { running: false });
  await s.call("POST", "/api/downloads", { items: [{ id: "BenchLab001" }, { id: "BenchLab002" }] });
  const fetched = await s.call("POST", "/api/watch/BenchLab009/fetch", {});
  assert.equal(fetched.body.status, "waiting");
  const order = (await s.call("GET", "/api/downloads")).body.waiting.map((w) => w.videoId);
  assert.deepEqual(order, ["BenchLab009", "BenchLab001", "BenchLab002"]);
  await s.call("PUT", "/api/downloads/settings", { running: true });
  await s.until((x) => x.history.length === 3);
  const page = await s.call("GET", "/api/watch/BenchLab009");
  assert.equal(page.body.video.inLibrary, true);
  assert.equal(s.database.prepare("SELECT storage FROM videos WHERE id = 'BenchLab009'").get().storage, "cache");
  assert.deepEqual(page.body.upNext.map((v) => v.id).sort(), ["BenchLab001", "BenchLab002"]);
});

test("subscribing lists a channel, and the checker queues only new uploads", async (t) => {
  const s = await start();
  t.after(() => { delete process.env.FAKE_CHANNEL_IDS; return s.stop(); });
  const sub = await s.call("POST", "/api/subscriptions", { channel: "https://www.youtube.com/@BenchLab", mode: "new" });
  assert.equal(sub.status, 200, JSON.stringify(sub.body));
  assert.equal(sub.body.channel.id, "UCbenchLabTest0000000001");
  assert.equal(sub.body.channel.mode, "new");
  assert.equal(sub.body.queued, 0, "existing uploads aren't downloaded");

  const subs = (await s.call("GET", "/api/subscriptions")).body;
  assert.deepEqual(subs.channels.map((c) => c.name), ["Bench Lab"]);
  assert.deepEqual(subs.feed.map((v) => v.id), ["aaaaaaaaaa1", "aaaaaaaaaa2"]);
  assert.equal(subs.feed[0].inLibrary, false);

  process.env.FAKE_CHANNEL_IDS = "newUpload01,aaaaaaaaaa1,aaaaaaaaaa2";
  await s.app.channels.checkAll();
  const queued = (await s.until((x) => x.history.length === 1)).history.map((x) => x.videoId);
  assert.deepEqual(queued, ["newUpload01"]);
  assert.equal((await s.call("GET", "/api/subscriptions")).body.feed[0].id, "newUpload01");

  const ch = (await s.call("GET", "/api/channels/UCbenchLabTest0000000001")).body;
  assert.equal(ch.channel.subscribed, true);
  assert.deepEqual(ch.saved.map((v) => v.id), ["newUpload01"]);
  assert.deepEqual(ch.listed.map((v) => v.id), ["aaaaaaaaaa1", "aaaaaaaaaa2"]);
  assert.ok(fs.existsSync(path.join(s.config.mediaDir, "channels/Bench Lab [UCbenchLabTest0000000001]/tvshow.nfo")));

  await s.call("PUT", "/api/subscriptions/UCbenchLabTest0000000001", { mode: "none" });
  process.env.FAKE_CHANNEL_IDS = "newUpload02,newUpload01,aaaaaaaaaa1,aaaaaaaaaa2";
  await s.app.channels.checkAll();
  assert.equal((await s.call("GET", "/api/downloads")).body.waiting.length, 0, "follow-only doesn't download");
  assert.equal((await s.call("DELETE", "/api/subscriptions/UCbenchLabTest0000000001")).body.ok, true);
  assert.deepEqual((await s.call("GET", "/api/subscriptions")).body.channels, []);
});

test("subscribing to a whole channel queues everything; bad links are refused", async (t) => {
  const s = await start();
  t.after(s.stop);
  await s.call("PUT", "/api/downloads/settings", { running: false });
  const all = await s.call("POST", "/api/subscriptions", { channel: "@BenchLab", mode: "all" });
  assert.equal(all.body.queued, 2);
  assert.equal((await s.call("POST", "/api/subscriptions", { channel: "https://youtu.be/BenchLab001" })).status, 400);
  assert.equal((await s.call("POST", "/api/subscriptions", { channel: "@BenchLab", mode: "everything" })).status, 400);
});

test("old cached answers and thumbnails are pruned by the hourly cleanup", async (t) => {
  const s = await start();
  t.after(s.stop);
  const day = 24 * 60 * 60 * 1000;
  const put = s.database.prepare("INSERT INTO cache (key, value, fetched_at) VALUES (?, '{}', ?)");
  put.run("search:old", Date.now() - 40 * day);
  put.run("search:new", Date.now() - 2 * day);
  const dir = path.join(s.config.dataDir, "cache", "thumbs");
  fs.mkdirSync(dir, { recursive: true });
  const old = path.join(dir, "oldThumb001.jpg");
  const fresh = path.join(dir, "newThumb001.jpg");
  fs.writeFileSync(old, "x");
  fs.writeFileSync(fresh, "x");
  const past = new Date(Date.now() - 40 * day);
  fs.utimesSync(old, past, past);
  s.app.cleanup.run();
  assert.deepEqual(s.database.prepare("SELECT key FROM cache WHERE key GLOB 'search:*'").all().map((r) => r.key), ["search:new"]);
  assert.deepEqual(fs.readdirSync(dir), ["newThumb001.jpg"]);
});
