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

  // Words that keep coming up in what you like become automatic topics, searched in the background.
  for (const [id, title] of [["likedVideo1", "Tornado siren in Iowa"], ["likedVideo2", "Tornado siren at night"]]) {
    await s.call("POST", "/api/lists/liked/items", { id, title, channel: "Elsewhere", channelId: "UCelsewhereTest000000001" });
  }
  await recs();
  const auto = (await s.call("GET", "/api/topics")).body.topics.filter((x) => x.origin === "auto");
  assert.deepEqual(auto.map((x) => [x.name, x.kind, x.on]).sort(), [["siren", "general", true], ["tornado", "general", true]]);
  for (let i = 0; i < 50 && !s.database.prepare("SELECT 1 FROM cache WHERE key = 'recs:topic:siren'").get(); i++) await new Promise((res) => setTimeout(res, 20));
  r = await recs();
  const found = r.videos.find((v) => v.id === "searchRes01");
  assert.ok(found, JSON.stringify(r.videos));
  assert.match(found.reason, /^Because you watch videos about “(tornado|siren)”$/);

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

test("tab topics are manual and stay in their tab; suggestion topics mix in and can be paused", async (t) => {
  const s = await start();
  t.after(s.stop);
  const add = (name, kind) => s.call("POST", "/api/topics", { name, kind });
  const recIds = async () => (await s.call("GET", "/api/recommendations")).body.videos.map((v) => v.id);
  assert.equal((await add("x", "tab")).status, 400);
  assert.equal((await add("Trains", "everything")).status, 400);

  // A tab topic: its own list on Home, not mixed into suggestions.
  const tab = (await add("  Sirens ", "tab")).body.topic;
  assert.deepEqual([tab.name, tab.kind, tab.origin], ["Sirens", "tab", "manual"]);
  assert.equal((await add("sirens", "tab")).body.topic.id, tab.id, "no duplicates");
  const page = (await s.call("GET", `/api/topics/${tab.id}/videos`)).body;
  assert.deepEqual(page.videos.map((v) => [v.id, v.title]), [["searchRes01", "Result for Sirens"], ["searchRes02", "Another result"]]);
  assert.deepEqual(await recIds(), [], "tab topics aren't suggestions");
  assert.equal((await s.call("PUT", `/api/topics/${tab.id}`, { on: false })).status, 400, "tab topics can only be removed");

  // A topic for suggestions, with the same name: separate, and mixed in.
  const general = (await add("Sirens", "general")).body.topic;
  assert.notEqual(general.id, tab.id);
  for (let i = 0; i < 50 && !(await recIds()).length; i++) await new Promise((res) => setTimeout(res, 20));
  const first = (await s.call("GET", "/api/recommendations")).body.videos[0];
  assert.equal(first.reason, "Because you like “Sirens”");
  assert.equal((await s.call("GET", `/api/topics/${general.id}/videos`)).status, 404, "no tab for it");

  // Paused, then resumed.
  assert.equal((await s.call("PUT", `/api/topics/${general.id}`, { on: false })).body.topic.on, false);
  assert.deepEqual(await recIds(), []);
  await s.call("PUT", `/api/topics/${general.id}`, { on: true });
  assert.ok((await recIds()).includes("searchRes01"));

  // Still mixed in with every automatic source off: it was chosen by hand.
  await s.call("PUT", "/api/preferences", { recsSources: { topics: false, subscribed: false, watched: false, server: false } });
  assert.ok((await recIds()).includes("searchRes01"));

  // Admins can stop all topic searches.
  await s.call("PUT", "/api/settings", { recsTopics: false });
  assert.equal((await add("Trains", "tab")).status, 403);
  assert.deepEqual(await recIds(), []);
  await s.call("PUT", "/api/settings", { recsTopics: true });

  assert.equal((await s.call("DELETE", `/api/topics/${tab.id}`)).status, 200);
  assert.equal((await s.call("GET", `/api/topics/${tab.id}/videos`)).status, 404);
  assert.deepEqual((await s.call("GET", "/api/topics")).body.topics.map((x) => [x.name, x.kind]), [["Sirens", "general"]]);
});

test("automatic topics come from repeated words; a removed one doesn't come back", async (t) => {
  const s = await start();
  t.after(s.stop);
  const like = (id, title) => s.call("POST", "/api/lists/liked/items", { id, title, channel: "Elsewhere", channelId: "UCelsewhereTest000000001" });
  await like("likedVideo1", "Steam trains in winter");
  await like("likedVideo2", "Steam trains at dawn");
  const topics = async () => (await s.call("GET", "/api/topics")).body.topics;
  assert.deepEqual((await topics()).map((x) => [x.name, x.origin]).sort(), [["steam", "auto"], ["trains", "auto"]]);

  const steam = (await topics()).find((x) => x.name === "steam");
  assert.equal((await s.call("DELETE", `/api/topics/${steam.id}`)).status, 200);
  await like("likedVideo3", "Steam trains up close");
  assert.deepEqual((await topics()).map((x) => x.name), ["trains"], "steam stays removed");

  // Adding it by hand brings it back as yours.
  assert.equal((await s.call("POST", "/api/topics", { name: "Steam", kind: "general" })).body.topic.origin, "manual");
  assert.deepEqual((await topics()).map((x) => [x.name, x.origin]).sort(), [["steam", "manual"], ["trains", "auto"]]);

  // A video with nothing going for it (old, unknown channel) is still suggested without errors.
  await s.call("POST", "/api/downloads", { items: [{ id: "BenchLab001" }] });
  await s.until((x) => x.history.length === 1);
  const plain = await s.call("GET", "/api/recommendations");
  assert.equal(plain.status, 200, JSON.stringify(plain.body));
  assert.equal(plain.body.videos.find((v) => v.id === "BenchLab001").reason, "On your server");

  // Turning automatic topics off stops new ones and leaves yours.
  await s.call("PUT", "/api/preferences", { recsSources: { topics: false } });
  await like("likedVideo4", "Diesel engines roar");
  await like("likedVideo5", "Diesel engines idle");
  assert.ok(!(await topics()).some((x) => x.name === "diesel"));
});

test("with little history, the last finished title becomes a removable topic, not a hidden search", async (t) => {
  const s = await start();
  t.after(s.stop);
  await s.call("POST", "/api/downloads", { items: [{ id: "BenchLab001" }] });
  await s.until((x) => x.history.length === 1);
  await s.call("POST", "/api/videos/BenchLab001/progress", { position: 120, duration: 125 });
  const topics = async () => (await s.call("GET", "/api/topics")).body.topics.map((x) => [x.name, x.origin]);
  assert.deepEqual(await topics(), [["benchlab001 odd chars", "auto"]]);

  let r;
  for (let i = 0; i < 50; i++) {
    r = (await s.call("GET", "/api/recommendations")).body.videos;
    if (r.some((v) => v.via)) break;
    await new Promise((res) => setTimeout(res, 20));
  }
  const viaTopic = r.find((v) => v.via);
  assert.equal(viaTopic.via.name, "benchlab001 odd chars");
  assert.equal(viaTopic.reason, "Because you watch videos about “benchlab001 odd chars”");
  assert.ok(!s.database.prepare("SELECT value FROM cache WHERE key = 'recs:found:1'").get()?.value.includes("query"), "no hidden searches");

  // "Stop suggesting" removes it for good, and its videos go with it.
  assert.equal((await s.call("DELETE", `/api/topics/${viaTopic.via.id}`)).status, 200);
  assert.deepEqual(await topics(), []);
  assert.ok(!(await s.call("GET", "/api/recommendations")).body.videos.some((v) => v.via));
});

test("a channel can be kept out of suggestions, and let back in", async (t) => {
  const s = await start();
  t.after(s.stop);
  await s.call("POST", "/api/subscriptions", { channel: "https://www.youtube.com/@BenchLab", mode: "none" });
  const ids = async () => (await s.call("GET", "/api/recommendations")).body.videos.map((v) => v.id);
  assert.deepEqual((await ids()).sort(), ["aaaaaaaaaa1", "aaaaaaaaaa2"]);
  assert.equal((await s.call("POST", "/api/recommendations/blocked", { channelId: "bad id!" })).status, 400);
  await s.call("POST", "/api/recommendations/blocked", { channelId: "UCbenchLabTest0000000001", name: "Bench Lab" });
  assert.deepEqual(await ids(), []);
  assert.deepEqual((await s.call("GET", "/api/recommendations/blocked")).body.channels, [{ id: "UCbenchLabTest0000000001", name: "Bench Lab" }]);
  assert.equal((await s.call("DELETE", "/api/recommendations/blocked/UCbenchLabTest0000000001")).status, 200);
  assert.equal((await ids()).length, 2);
});

test("a channel can be kept out from Preferences by name, link or @handle", async (t) => {
  const s = await start();
  t.after(s.stop);
  await s.call("POST", "/api/subscriptions", { channel: "https://www.youtube.com/@BenchLab", mode: "none" });
  const blocked = async () => (await s.call("GET", "/api/recommendations/blocked")).body.channels.map((c) => c.id);
  // By its name on this server, in any case.
  let r = await s.call("POST", "/api/recommendations/blocked", { text: "bench lab" });
  assert.deepEqual(r.body.channel, { id: "UCbenchLabTest0000000001", name: "Bench Lab" });
  assert.deepEqual(await blocked(), ["UCbenchLabTest0000000001"]);
  await s.call("DELETE", "/api/recommendations/blocked/UCbenchLabTest0000000001");
  // By link or handle, looked up on YouTube.
  r = await s.call("POST", "/api/recommendations/blocked", { text: "@BenchLab" });
  assert.equal(r.body.channel.id, "UCbenchLabTest0000000001");
  await s.call("DELETE", "/api/recommendations/blocked/UCbenchLabTest0000000001");
  r = await s.call("POST", "/api/recommendations/blocked", { text: "https://www.youtube.com/channel/UCbenchLabTest0000000001" });
  assert.equal(r.body.channel.name, "Bench Lab");
  // Anything else is refused with a hint.
  assert.equal((await s.call("POST", "/api/recommendations/blocked", { text: "https://www.youtube.com/watch?v=aaaaaaaaaa1" })).status, 400);
  assert.equal((await s.call("POST", "/api/recommendations/blocked", { text: "Someone not here" })).status, 400);
});
