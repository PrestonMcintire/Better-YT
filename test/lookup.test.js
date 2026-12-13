const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { start } = require("./helpers");

/** A stand-in Return YouTube Dislike. */
async function fakeRyd() {
  const asked = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    asked.push(u.searchParams.get("videoId"));
    if (u.pathname !== "/votes") { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ id: u.searchParams.get("videoId"), likes: 700, dislikes: 42, viewCount: 12345 }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, asked, close: () => server.close() };
}

test("unsaved videos get details, likes, optional dislikes and comments, gone after a day", async (t) => {
  const ryd = await fakeRyd();
  const s = await start({ RYD_URL: ryd.url });
  t.after(() => (s.stop(), ryd.close()));

  // Details and likes, looked up once.
  const p = (await s.call("GET", "/api/videos/BenchLab002/preview")).body.video;
  assert.equal(p.likes, 678);
  assert.equal(p.views, 12345);
  const w = (await s.call("GET", "/api/watch/BenchLab002")).body.video;
  assert.equal(w.description, "From YouTube.");
  assert.equal(w.looked, true);

  // Dislikes stay off until the person turns them on: nobody else is asked.
  let votes = (await s.call("GET", "/api/videos/BenchLab002/votes")).body;
  assert.deepEqual(votes, { views: 12345, likes: 678, dislikes: null });
  assert.equal(ryd.asked.length, 0);
  assert.equal((await s.call("PUT", "/api/preferences", { dislikes: true })).status, 200);
  votes = (await s.call("GET", "/api/videos/BenchLab002/votes")).body;
  assert.equal(votes.dislikes, 42);
  assert.equal(votes.estimated, true);
  await s.call("GET", "/api/videos/BenchLab002/votes");
  assert.deepEqual(ryd.asked, ["BenchLab002"], "asked once, then cached");

  // Comments only when asked for.
  assert.equal((await s.call("GET", "/api/videos/BenchLab002/comments")).body.fetched, false);
  assert.equal((await s.call("POST", "/api/videos/BenchLab002/comments/fetch", {})).status, 200);
  const c = (await s.call("GET", "/api/videos/BenchLab002/comments")).body;
  assert.equal(c.fetched, true);
  assert.equal(c.saved, false);
  assert.equal(c.threads[0].text, "First!");
  assert.equal(c.threads[0].replies[0].text, "Not quite");

  // A day later, everything looked up is gone.
  const keys = () => s.database.prepare("SELECT key FROM cache WHERE key GLOB 'look:*' ORDER BY key").all().map((r) => r.key);
  assert.deepEqual(keys(), ["look:comments:BenchLab002", "look:info:BenchLab002", "look:ryd:BenchLab002"]);
  s.app.lookup.purge(Date.now() + 23 * 60 * 60 * 1000);
  assert.equal(keys().length, 3);
  s.app.lookup.purge(Date.now() + 25 * 60 * 60 * 1000);
  assert.deepEqual(keys(), []);
  assert.equal((await s.call("GET", "/api/watch/BenchLab002")).body.video.looked, false);
  assert.equal((await s.call("GET", "/api/videos/BenchLab002/comments")).body.fetched, false);
});

test("downloading a video drops its looked-up details and comments", async (t) => {
  const s = await start();
  t.after(s.stop);
  await s.call("GET", "/api/videos/BenchLab001/preview");
  await s.call("POST", "/api/videos/BenchLab001/comments/fetch", {});
  await s.call("POST", "/api/downloads", { items: [{ id: "BenchLab001" }] });
  const state = await s.until((x) => x.history.length === 1);
  assert.equal(state.history[0].status, "done");
  s.app.cleanup.run();
  assert.equal(s.database.prepare("SELECT COUNT(*) AS n FROM cache WHERE key GLOB 'look:*'").get().n, 0);
  // Saved videos read likes from their own info file.
  assert.equal((await s.call("GET", "/api/videos/BenchLab001/votes")).body.likes, 678);
});
