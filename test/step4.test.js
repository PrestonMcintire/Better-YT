const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const crypto = require("node:crypto");
const { start } = require("./helpers");

async function downloaded(s, ids) {
  await s.call("POST", "/api/downloads", { items: ids.map((id) => ({ id })) });
  await s.until((x) => x.history.length >= ids.length && !x.current && !x.waiting.length);
}

test("Watch later, Liked and playlists keep order and per-person state", async (t) => {
  const s = await start();
  t.after(s.stop);
  await downloaded(s, ["BenchLab001", "BenchLab002"]);

  await s.call("POST", "/api/lists/liked/items", { id: "BenchLab001" });
  assert.deepEqual((await s.call("GET", "/api/videos/BenchLab001/saved")).body, { later: false, liked: true, saved: false, playlists: [] });

  // Watch later puts the newest first and queues anything not downloaded.
  await s.call("POST", "/api/lists/later/items", { id: "BenchLab001" });
  const r = await s.call("POST", "/api/lists/later/items", { id: "aaaaaaaaaa9", title: "Not here yet" });
  assert.equal(r.body.queued, 1);
  let later = (await s.call("GET", "/api/lists/later")).body;
  assert.deepEqual(later.items.map((i) => [i.id, i.inLibrary]), [["aaaaaaaaaa9", false], ["BenchLab001", true]]);
  assert.equal(later.items[0].title, "Not here yet");

  const made = await s.call("POST", "/api/lists", { name: "  Favourites ", items: [{ id: "BenchLab002" }, { id: "BenchLab001" }] });
  const id = made.body.list.id;
  assert.equal(made.body.list.name, "Favourites");
  await s.call("POST", `/api/lists/${id}/items`, { id: "BenchLab001" });
  let pl = (await s.call("GET", `/api/lists/${id}`)).body;
  assert.deepEqual(pl.items.map((i) => i.id), ["BenchLab002", "BenchLab001"], "no duplicates");
  await s.call("POST", `/api/lists/${id}/order`, { ids: ["BenchLab001", "BenchLab002"] });
  pl = (await s.call("GET", `/api/lists/${id}`)).body;
  assert.deepEqual(pl.items.map((i) => i.id), ["BenchLab001", "BenchLab002"]);
  await s.call("PUT", `/api/lists/${id}`, { name: "Best" });
  assert.equal((await s.call("GET", "/api/lists")).body.lists[0].name, "Best");
  await s.call("DELETE", `/api/lists/${id}/items/BenchLab001`);
  assert.equal((await s.call("GET", `/api/lists/${id}`)).body.items.length, 1);

  assert.equal((await s.call("DELETE", "/api/lists/later")).status, 400, "special lists stay");
  assert.equal((await s.call("GET", "/api/lists/999")).status, 404);
  assert.equal((await s.call("DELETE", `/api/lists/${id}`)).body.ok, true);
  const kept = (await s.call("POST", "/api/lists", { name: "Mine" })).body.list.id;

  // Someone else can't see these lists.
  await s.call("POST", "/api/users", { name: "Sam", email: "sam@example.test", password: "another-test-pw", role: "member" });
  await s.call("POST", "/api/auth/sign-in", { email: "sam@example.test", password: "another-test-pw" });
  assert.equal((await s.call("GET", "/api/lists/later")).body.items.length, 0);
  assert.equal((await s.call("GET", `/api/lists/${kept}`)).status, 404);
  assert.equal((await s.call("POST", `/api/lists/${kept}/items`, { id: "BenchLab001" })).status, 404);
});

test("a YouTube playlist can be saved as a list, and saving again refreshes it", async (t) => {
  const s = await start();
  t.after(s.stop);
  const link = "https://www.youtube.com/playlist?list=PLtest0000000000001";
  const first = await s.call("POST", "/api/lists/import", { link, download: false });
  assert.equal(first.body.list.name, "Sample playlist");
  assert.equal(first.body.queued, 0);
  const again = await s.call("POST", "/api/lists/import", { link, download: true });
  assert.equal(again.body.list.id, first.body.list.id);
  assert.equal(again.body.queued, 2);
  const items = (await s.call("GET", `/api/lists/${first.body.list.id}`)).body.items;
  assert.deepEqual(items.map((i) => i.id), ["aaaaaaaaaa1", "aaaaaaaaaa2"]);
  assert.equal((await s.call("POST", "/api/lists/import", { link: "https://youtu.be/BenchLab001" })).status, 400);
});

test("preferences are validated and merged with defaults", async (t) => {
  const s = await start();
  t.after(s.stop);
  let p = (await s.call("GET", "/api/preferences")).body.preferences;
  assert.equal(p.showComments, true);
  assert.equal(p.sponsorblock.sponsor, "skip");
  p = (await s.call("PUT", "/api/preferences", { showComments: false, sponsorblock: { intro: "skip" } })).body.preferences;
  assert.equal(p.showComments, false);
  assert.deepEqual([p.sponsorblock.intro, p.sponsorblock.sponsor], ["skip", "skip"]);
  assert.equal((await s.call("PUT", "/api/preferences", { sponsorblock: { intro: "explode" } })).status, 400);
  assert.equal((await s.call("PUT", "/api/preferences", { isAdmin: true })).status, 400);
});

test("your own name and password can be changed", async (t) => {
  const s = await start();
  t.after(s.stop);
  assert.equal((await s.call("PUT", "/api/me", { name: "Pat" })).body.account.name, "Pat");
  assert.equal((await s.call("POST", "/api/me/password", { current: "wrong", next: "a-new-password" })).status, 400);
  assert.equal((await s.call("POST", "/api/me/password", { current: "a-test-password", next: "a-new-password" })).status, 200);
  assert.equal((await s.call("GET", "/api/me")).status, 200, "this session stays signed in");
  assert.equal((await s.call("POST", "/api/auth/sign-in", { email: "admin@example.test", password: "a-new-password" })).status, 200);
});

test("admins manage accounts, and the last admin is protected", async (t) => {
  const s = await start();
  t.after(s.stop);
  const me = (await s.call("GET", "/api/me")).body.account;
  assert.equal((await s.call("PUT", `/api/users/${me.id}`, { role: "member" })).status, 400);
  assert.equal((await s.call("DELETE", `/api/users/${me.id}`)).status, 400);
  const u = (await s.call("POST", "/api/users", { name: "Guest", email: "g@example.test", password: "guest-test-pw", role: "guest" })).body.user;
  assert.equal(u.role, "guest");
  assert.equal((await s.call("PUT", `/api/users/${u.id}`, { role: "boss" })).status, 400);
  assert.equal((await s.call("PUT", `/api/users/${u.id}`, { status: "disabled" })).body.user.status, "disabled");
  assert.equal((await s.call("GET", "/api/users")).body.users.length, 2);

  await s.call("PUT", `/api/users/${u.id}`, { status: "active", password: "guest-new-pw1" });
  await s.call("POST", "/api/auth/sign-in", { email: "g@example.test", password: "guest-new-pw1" });
  assert.equal((await s.call("GET", "/api/users")).status, 403);
  assert.equal((await s.call("GET", "/api/settings")).status, 403);
});

test("server settings are validated; comment files can be deleted", async (t) => {
  const s = await start();
  t.after(s.stop);
  await downloaded(s, ["BenchLab001"]);
  let st = (await s.call("GET", "/api/settings")).body.settings;
  assert.equal(st.quality, "1080p");
  assert.equal(st.system.commentFiles, 1);
  assert.equal(st.system.videos, 1);
  assert.equal((await s.call("PUT", "/api/settings", { quality: "8K" })).status, 400);
  assert.equal((await s.call("PUT", "/api/settings", { proxy: "ftp://nope" })).status, 400);
  st = (await s.call("PUT", "/api/settings", { quality: "720p", downloadComments: false, proxy: "socks5://gluetun:1080", cacheLimitGb: null, queue: { delaySeconds: 5, jitterSeconds: 1 } })).body.settings;
  assert.deepEqual([st.quality, st.downloadComments, st.proxy, st.cacheLimitGb, st.queue.delaySeconds], ["720p", false, "socks5://gluetun:1080", null, 5]);
  assert.ok(require("../src/ytdlp").commonArgs(s.config).includes("socks5://gluetun:1080"));
  await s.call("PUT", "/api/settings", { proxy: "" });

  const comments = (await s.call("GET", "/api/videos/BenchLab001/comments")).body;
  assert.equal(comments.saved, true);
  assert.equal(comments.threads[0].text, "nice");
  assert.equal((await s.call("POST", "/api/settings/delete-comments", {})).body.removed, 1);
  assert.equal((await s.call("GET", "/api/videos/BenchLab001/comments")).body.saved, false);
});

test("comments are grouped into threads with pinned first", () => {
  const { threads } = require("../src/extras");
  const list = threads([
    { id: "a", text: "low", like_count: 1, parent: "root" },
    { id: "b", text: "high", like_count: 50, parent: "root" },
    { id: "p", text: "pinned", like_count: 0, parent: "root", is_pinned: true },
    { id: "a.1", text: "reply", parent: "a", timestamp: 5 },
  ], "top");
  assert.deepEqual(list.map((c) => c.id), ["p", "b", "a"]);
  assert.deepEqual(list[2].replies.map((c) => c.text), ["reply"]);
});

test("the bell lists new uploads after subscribing, and can be silenced per channel", async (t) => {
  const s = await start();
  t.after(() => { delete process.env.FAKE_CHANNEL_IDS; return s.stop(); });
  process.env.FAKE_CHANNEL_IDS = "aaaaaaaaaa1";
  await s.call("POST", "/api/subscriptions", { channel: "@BenchLab", mode: "none" });
  assert.equal((await s.call("GET", "/api/bell")).body.items.length, 0, "the first listing isn't news");
  await new Promise((r) => setTimeout(r, 5));
  process.env.FAKE_CHANNEL_IDS = "aaaaaaaaaa2,aaaaaaaaaa1";
  await s.app.channels.checkAll();
  let bell = (await s.call("GET", "/api/bell")).body;
  assert.deepEqual([bell.items.map((i) => i.id), bell.unread], [["aaaaaaaaaa2"], 1]);
  await s.call("POST", "/api/bell/seen", {});
  assert.equal((await s.call("GET", "/api/bell")).body.unread, 0);
  await s.call("PUT", "/api/subscriptions/UCbenchLabTest0000000001/notify", { notify: false });
  assert.equal((await s.call("GET", "/api/bell")).body.items.length, 0);
  assert.equal((await s.call("GET", "/api/subscriptions")).body.channels[0].notify, false);
});

test("SponsorBlock segments are fetched by hash prefix and cached", async (t) => {
  const asked = [];
  const sb = http.createServer((req, res) => {
    asked.push(req.url);
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify([
      { videoID: "someoneElse", segments: [{ category: "sponsor", actionType: "skip", segment: [1, 2] }] },
      { videoID: "BenchLab001", segments: [
        { category: "intro", actionType: "skip", segment: [0, 5] },
        { category: "sponsor", actionType: "skip", segment: [30, 45.5] },
        { category: "made_up", actionType: "skip", segment: [50, 60] },
      ] },
    ]));
  });
  await new Promise((r) => sb.listen(0, "127.0.0.1", r));
  t.after(() => sb.close());
  const s = await start({ SPONSORBLOCK_URL: `http://127.0.0.1:${sb.address().port}` });
  t.after(s.stop);
  const one = (await s.call("GET", "/api/videos/BenchLab001/segments")).body.segments;
  assert.deepEqual(one.map((x) => [x.category, x.start, x.end]), [["intro", 0, 5], ["sponsor", 30, 45.5]]);
  await s.call("GET", "/api/videos/BenchLab001/segments");
  assert.equal(asked.length, 1, "second time comes from the cache");
  const prefix = crypto.createHash("sha256").update("BenchLab001").digest("hex").slice(0, 4);
  assert.ok(asked[0].startsWith(`/api/skipSegments/${prefix}?`));
  assert.ok(!asked[0].includes("BenchLab001"), "the video ID isn't sent");
});

test("library videos can be downloaded as a file", async (t) => {
  const s = await start();
  t.after(s.stop);
  await downloaded(s, ["BenchLab001"]);
  const res = await s.call("GET", "/media/video/BenchLab001?download=1");
  assert.match(res.headers.get("content-disposition"), /^attachment; filename=".*\[BenchLab001\]\.mp4"; filename\*=UTF-8''/);
  assert.equal((await s.call("GET", "/media/video/BenchLab001")).headers.get("content-disposition"), null);
});

test("Save keeps a video without a playlist, downloading it if needed", async (t) => {
  const s = await start();
  t.after(s.stop);
  await downloaded(s, ["BenchLab001"]);
  await s.call("POST", "/api/lists/saved/items", { id: "BenchLab001" });
  assert.deepEqual((await s.call("GET", "/api/videos/BenchLab001/saved")).body, { later: false, liked: false, saved: true, playlists: [] });
  // One that isn't on the server yet is queued for download, kept.
  const r = await s.call("POST", "/api/lists/saved/items", { id: "aaaaaaaaaa9", title: "Not here yet" });
  assert.equal(r.body.queued, 1);
  assert.deepEqual((await s.call("GET", "/api/lists/saved")).body.items.map((i) => i.id), ["aaaaaaaaaa9", "BenchLab001"]);
  assert.equal((await s.call("GET", "/api/lists")).body.lists.length, 0, "Saved isn't a playlist");
  // An admin deleting it is warned.
  const refused = await s.call("DELETE", "/api/videos/BenchLab001");
  assert.equal(refused.status, 409);
  assert.match(refused.body.error, /Saved/);
  await s.call("DELETE", "/api/lists/saved/items/BenchLab001");
  assert.equal((await s.call("GET", "/api/videos/BenchLab001/saved")).body.saved, false);
});

test("the Saved migration keeps every existing list and item", () => {
  const { DatabaseSync } = require("node:sqlite");
  const { MIGRATIONS, open } = require("../src/db");
  const fs = require("node:fs");
  const os = require("node:os");
  const path = require("node:path");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "byt-mig-"));
  const file = path.join(dir, "old.db");
  // A database as it was before migration 15, with lists in it.
  const old = new DatabaseSync(file);
  old.exec("PRAGMA foreign_keys = ON; CREATE TABLE migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL, applied_at INTEGER NOT NULL)");
  for (const m of MIGRATIONS.filter((x) => x.id < 15)) {
    old.exec(m.sql);
    old.prepare("INSERT INTO migrations VALUES (?, ?, 0)").run(m.id, m.name);
  }
  old.prepare("INSERT INTO accounts (id, name, email, role, created_at) VALUES (1, 'A', 'a@example.test', 'admin', 0)").run();
  old.exec(`INSERT INTO lists (id, account_id, kind, name, created_at, updated_at) VALUES (1, 1, 'liked', 'Liked', 0, 0), (2, 1, 'playlist', 'Mine', 0, 0);
    INSERT INTO list_items (list_id, video_id, position, added_at) VALUES (1, 'aaaaaaaaaa1', 1, 0), (2, 'aaaaaaaaaa2', 1, 0), (2, 'aaaaaaaaaa3', 2, 0);`);
  old.close();
  const db = open(file);
  {
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM list_items").get().n, 3);
    assert.deepEqual(db.prepare("SELECT id, kind FROM lists ORDER BY id").all().map((r) => [r.id, r.kind]), [[1, "liked"], [2, "playlist"]]);
    db.prepare("INSERT INTO lists (account_id, kind, name, created_at, updated_at) VALUES (1, 'saved', 'Saved', 0, 0)").run();
    // Lists still cascade to their items.
    db.prepare("DELETE FROM lists WHERE id = 2").run();
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM list_items").get().n, 1);
  }
  db.close();
  fs.rmSync(dir, { recursive: true, force: true });
});
