const test = require("node:test");
const assert = require("node:assert/strict");
const { start } = require("./helpers");
const { words } = require("../src/recommend");

test("title words skip filler, numbers and bracketed tags", () => {
  assert.deepEqual(words("The BEST Tornado Siren (Official Video) [4K] - 2024 test of the sirens"), ["tornado", "siren", "test", "sirens"]);
});

test("recommendations come from this server's signals, and learn from feedback", async (t) => {
  const s = await start();
  t.after(s.stop);
  const recs = async () => (await s.call("GET", "/api/recommendations?limit=30")).body;
  const ids = async () => (await recs()).videos.map((v) => v.id);

  // A downloaded video and a subscribed channel's uploads.
  await s.call("POST", "/api/downloads", { items: [{ id: "BenchLab001" }] });
  await s.until((x) => x.history.length === 1);
  await s.call("POST", "/api/subscriptions", { channel: "https://www.youtube.com/@BenchLab", mode: "none" });
  let r = await recs();
  assert.deepEqual(r.videos.map((v) => v.id).sort(), ["BenchLab001", "aaaaaaaaaa1", "aaaaaaaaaa2"]);
  const listed = r.videos.find((v) => v.id === "aaaaaaaaaa1");
  assert.equal(listed.reason, "From Bench Lab, which you subscribe to");
  assert.equal(listed.inLibrary, false);
  assert.equal(listed.recommended, true);
  assert.equal(r.inAll, 8);

  // Watched videos aren't suggested again.
  await s.call("POST", "/api/videos/BenchLab001/progress", { position: 120, duration: 125 });
  assert.ok(!(await ids()).includes("BenchLab001"));

  // Words from liked videos lead to a YouTube search in the background.
  for (const [id, title] of [["likedVideo1", "Tornado siren in Iowa"], ["likedVideo2", "Tornado siren at night"]]) {
    await s.call("POST", "/api/lists/liked/items", { id, title, channel: "Elsewhere", channelId: "UCelsewhereTest000000001" });
  }
  const searched = async () => { for (let i = 0; i < 50 && !s.database.prepare("SELECT 1 FROM cache WHERE key = 'recs:found:1'").get(); i++) await new Promise((res) => setTimeout(res, 20)); };
  // The first search (from the finished video's title) is kept for 4 hours; start over for this check.
  await searched();
  s.database.prepare("DELETE FROM cache WHERE key = 'recs:found:1'").run();
  await recs();
  await searched();
  r = await recs();
  const found = r.videos.find((v) => v.id === "searchRes01");
  assert.ok(found, JSON.stringify(r.videos));
  assert.equal(found.title, "Result for tornado siren");
  assert.equal(found.reason, "Because you watch videos about “tornado”");

  // Not interested hides it; undo brings it back.
  await s.call("POST", "/api/recommendations/aaaaaaaaaa1/not-interested", { channelId: "UCbenchLabTest0000000001" });
  assert.ok(!(await ids()).includes("aaaaaaaaaa1"));
  await s.call("POST", "/api/recommendations/aaaaaaaaaa1/not-interested", { undo: true });
  assert.ok((await ids()).includes("aaaaaaaaaa1"));

  // Shown again and again but never opened: it fades, then goes. Counted at most hourly.
  const v = { id: "aaaaaaaaaa2", inLibrary: false, channelId: "UCbenchLabTest0000000001" };
  const now = Date.now();
  for (let i = 0; i < 3; i++) s.app.recommender.shown(1, [v], now);
  assert.equal(s.database.prepare("SELECT shown FROM rec_seen WHERE video_id = 'aaaaaaaaaa2'").get().shown, 1);
  for (let i = 1; i < 6; i++) s.app.recommender.shown(1, [v], now + i * 2 * 60 * 60 * 1000);
  assert.ok(!(await ids()).includes("aaaaaaaaaa2"));
  // Opening it counts as interest: it's no longer treated as ignored.
  await s.call("GET", "/api/watch/aaaaaaaaaa2");
  assert.equal(s.database.prepare("SELECT opened FROM rec_seen WHERE video_id = 'aaaaaaaaaa2'").get().opened, 1);
  assert.ok((await ids()).includes("aaaaaaaaaa2"));

  // Home asks with count=1, which records what was shown.
  await s.call("GET", "/api/recommendations?count=1");
  assert.ok(s.database.prepare("SELECT shown FROM rec_seen WHERE video_id = 'searchRes01'").get().shown >= 1);

  // Sources: each one off removes that kind of video.
  const setSources = (v) => s.call("PUT", "/api/preferences", { recsSources: v });
  await setSources({ topics: false });
  assert.ok(!(await ids()).includes("searchRes01"), "topic search results go");
  assert.ok((await ids()).includes("aaaaaaaaaa1"), "subscriptions stay");
  await setSources({ topics: false, subscribed: false, server: false });
  assert.ok((await ids()).includes("aaaaaaaaaa1"), "still allowed: a channel you watch");
  await setSources({ topics: false, subscribed: false, server: false, watched: false });
  assert.deepEqual(await ids(), []);
  assert.equal((await setSources({ everything: true })).status, 400);
  await setSources({ subscribed: true, watched: true, topics: true, server: true });

  // An admin can stop topic searches for everyone.
  assert.equal((await s.call("PUT", "/api/settings", { recsTopics: false })).body.settings.recsTopics, false);
  assert.ok(!(await ids()).includes("searchRes01"));
  assert.deepEqual((await s.call("GET", "/api/recommendations/settings")).body, { enabled: true, topics: false });
  await s.call("PUT", "/api/settings", { recsTopics: true });

  // Turned off in Preferences, or for everyone by an admin.
  await s.call("PUT", "/api/preferences", { recommendations: false });
  assert.deepEqual(await recs(), { videos: [], off: true, inAll: 0, byAdmin: false });
  await s.call("PUT", "/api/preferences", { recommendations: true });
  await s.call("PUT", "/api/settings", { recsEnabled: false });
  assert.deepEqual(await recs(), { videos: [], off: true, inAll: 0, byAdmin: true });
  assert.equal((await s.call("PUT", "/api/preferences", { recsInAll: "lots" })).status, 400);
});

test("followed topics search YouTube, lead the suggestions and can be removed", async (t) => {
  const s = await start();
  t.after(s.stop);
  assert.equal((await s.call("POST", "/api/topics", { name: "x" })).status, 400);
  const { topic } = (await s.call("POST", "/api/topics", { name: "  Sirens " })).body;
  assert.equal(topic.name, "Sirens");
  assert.equal((await s.call("POST", "/api/topics", { name: "sirens" })).body.topic.id, topic.id, "no duplicates");

  const page = (await s.call("GET", `/api/topics/${topic.id}/videos`)).body;
  assert.deepEqual(page.videos.map((v) => [v.id, v.title, v.reason]), [
    ["searchRes01", "Result for Sirens", "Because you follow “Sirens”"],
    ["searchRes02", "Another result", "Because you follow “Sirens”"],
  ]);
  const recs = (await s.call("GET", "/api/recommendations")).body.videos;
  assert.equal(recs[0].reason, "Because you follow “Sirens”");
  assert.deepEqual((await s.call("GET", "/api/topics")).body, { topics: [{ id: topic.id, name: "Sirens", ready: true }], searchable: true });

  // Still followed when its source switch is off: a topic is an explicit choice.
  await s.call("PUT", "/api/preferences", { recsSources: { topics: false, subscribed: false, watched: false, server: false } });
  assert.ok((await s.call("GET", "/api/recommendations")).body.videos.some((v) => v.id === "searchRes01"));

  // Admins can stop all topic searches.
  await s.call("PUT", "/api/settings", { recsTopics: false });
  assert.equal((await s.call("POST", "/api/topics", { name: "Trains" })).status, 403);
  assert.equal((await s.call("GET", "/api/recommendations")).body.videos.length, 0);
  await s.call("PUT", "/api/settings", { recsTopics: true });

  assert.equal((await s.call("DELETE", `/api/topics/${topic.id}`)).status, 200);
  assert.equal((await s.call("GET", `/api/topics/${topic.id}/videos`)).status, 404);
  assert.deepEqual((await s.call("GET", "/api/topics")).body.topics, []);
});
