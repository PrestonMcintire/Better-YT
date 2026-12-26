const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { start } = require("./helpers");
const { idFromName, fromOldInfo, fromOldComments } = require("../src/importer");
const passwords = require("../src/lib/passwords");

const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };

async function settle(s, check, ms = 5000) {
  const end = Date.now() + ms;
  for (;;) {
    const st = (await s.call("GET", "/api/import")).body;
    if (check(st)) return st;
    if (Date.now() > end) throw new Error("timed out: " + JSON.stringify({ counts: st.counts, job: st.job, rows: st.rows }));
    await new Promise((r) => setTimeout(r, 30));
  }
}

test("YouTube IDs are found in file names without catching ordinary words", () => {
  assert.equal(idFromName("My video [dQw4w9WgXcQ]"), "dQw4w9WgXcQ");
  assert.equal(idFromName("Channel - S2024E010501 - Title [a_b-c1d2e3f]"), "a_b-c1d2e3f");
  assert.equal(idFromName("Something - dQw4w9WgXcQ"), "dQw4w9WgXcQ");
  assert.equal(idFromName("A Documentary"), null, "an 11-letter word isn't an ID");
  assert.equal(idFromName("holiday"), null);
});

test("Better-YT 1.x details and comments are converted to yt-dlp's names", () => {
  const info = fromOldInfo({ youtubeId: "RaRS16srl_4", title: "T", uploader: "Chan", channelUrl: "https://www.youtube.com/channel/UCGdaA79QfeWId58F2-85HZg", uploadDate: "20251021", duration: 7 });
  assert.deepEqual([info.id, info.channel_id, info.channel, info.upload_date], ["RaRS16srl_4", "UCGdaA79QfeWId58F2-85HZg", "Chan", "20251021"]);
  const c = fromOldComments([{ id: "a", text: "hi", likeCount: 3, created: 1779494400000, parent: null, isPinned: true }, { id: "b", text: "re", parent: "a" }]);
  assert.deepEqual(c.map((x) => [x.id, x.parent, x.like_count, x.is_pinned]), [["a", "root", 3, true], ["b", "a", 0, false]]);
  assert.equal(c[0].timestamp, 1779494400);
});

test("the import folder: details from files, YouTube or by hand, then filed with playlists", async (t) => {
  const s = await start();
  t.after(s.stop);
  const dir = path.join(s.config.mediaDir, "import");
  write(path.join(dir, "Road trip", "Day one [BenchLab010].mp4"), "video 10");
  write(path.join(dir, "Road trip", "Day one [BenchLab010].info.json"), JSON.stringify({ id: "BenchLab010", title: "Day one", channel: "Bench Lab", channel_id: "UCbenchLabTest0000000001", upload_date: "20230601", comments: [{ id: "c", text: "wow" }] }));
  write(path.join(dir, "Road trip", "Day one [BenchLab010].jpg"), "jpg");
  write(path.join(dir, "loose - BenchLab011.mp4"), "video 11");
  write(path.join(dir, "no id here.mkv"), "video ?");
  write(path.join(dir, "notes.txt"), "not a video");

  assert.equal((await s.call("POST", "/api/import/scan", { source: "folder" })).body.found, 3);
  let st = await settle(s, (x) => !x.counts.lookup && !x.looking);
  const by = (name) => st.rows.find((r) => r.file.includes(name));
  assert.equal(by("Day one").status, "ready");
  assert.equal(by("Day one").playlist, "Road trip");
  assert.equal(by("loose").status, "ready", "looked up on YouTube");
  assert.equal(by("loose").title, "Looked up BenchLab011");
  assert.equal(by("no id").status, "needs-id");

  assert.equal((await s.call("PUT", `/api/import/${by("no id").id}`, { videoId: "not an id!" })).status, 400);
  await s.call("PUT", `/api/import/${by("no id").id}`, { videoId: "https://youtu.be/BenchLab012" });
  st = await settle(s, (x) => x.counts.ready === 3);

  await s.call("POST", "/api/import/run", {});
  st = await settle(s, (x) => !x.job.running && x.job.finishedAt);
  assert.deepEqual([st.job.done, st.job.failed], [3, 0], JSON.stringify(st.rows));
  const lib = (await s.call("GET", "/api/library")).body.videos.map((v) => v.id).sort();
  assert.deepEqual(lib, ["BenchLab010", "BenchLab011", "BenchLab012"]);
  const v = (await s.call("GET", "/api/watch/BenchLab010")).body.video;
  assert.equal(v.title, "Day one");
  assert.equal((await s.call("GET", "/api/videos/BenchLab010/comments")).body.threads[0].text, "wow");
  assert.ok(fs.existsSync(path.join(s.config.mediaDir, "channels", "Bench Lab [UCbenchLabTest0000000001]", "Season 2023")));
  assert.deepEqual(fs.readdirSync(dir).sort(), ["notes.txt"], "imported files and their folders are gone; other files stay");
  const lists = (await s.call("GET", "/api/lists")).body.lists;
  assert.deepEqual(lists.map((l) => [l.name, l.count]), [["Road trip", 1]]);
});

test("a deleted video can be filled in by hand; skipped ones stay put", async (t) => {
  const s = await start();
  t.after(s.stop);
  const dir = path.join(s.config.mediaDir, "import");
  write(path.join(dir, "gone [deletedVid0].mp4"), "video");
  write(path.join(dir, "skip me [BenchLab013].mp4"), "video");
  await s.call("POST", "/api/import/scan", { source: "folder" });
  let st = await settle(s, (x) => !x.counts.lookup && !x.looking);
  const gone = st.rows.find((r) => r.videoId === "deletedVid0");
  assert.equal(gone.status, "failed");
  assert.match(gone.error, /unavailable/i);
  assert.equal((await s.call("PUT", `/api/import/${gone.id}`, { channelId: "nope" })).status, 400);
  await s.call("PUT", `/api/import/${gone.id}`, { title: "Lost video", channelId: "UCdeepFieldTest000000001", channel: "Deep Field", uploadDate: "2019-02-03" });
  await s.call("POST", `/api/import/${st.rows.find((r) => r.videoId === "BenchLab013").id}/skip`, {});
  st = (await s.call("GET", "/api/import")).body;
  assert.deepEqual([st.counts.ready, st.counts.skipped], [1, 1]);
  await s.call("POST", "/api/import/run", {});
  st = await settle(s, (x) => x.job.finishedAt);
  assert.equal(st.job.done, 1);
  assert.equal((await s.call("GET", "/api/watch/deletedVid0")).body.video.title, "Lost video");
  assert.ok(fs.existsSync(path.join(dir, "skip me [BenchLab013].mp4")));
  assert.ok(fs.readdirSync(path.join(s.config.mediaDir, "channels")).includes("Deep Field [UCdeepFieldTest000000001]"));
});

test("a Better-YT 1.x library moves over with progress, likes, playlists, subscriptions and accounts", async (t) => {
  const s = await start();
  t.after(s.stop);
  const old = fs.mkdtempSync(path.join(os.tmpdir(), "byt-old-"));
  t.after(() => fs.rmSync(old, { recursive: true, force: true }));
  const chan = "https://www.youtube.com/channel/UColdChannelTest00000001";
  const video = (uuid, yt, title, extra = {}) => {
    write(path.join(old, "media", "Old_Chan", yt, "video.mp4"), `old ${yt}`);
    write(path.join(old, "media", "Old_Chan", yt, "thumb.jpg"), "jpg");
    write(path.join(old, "meta", "Old_Chan", yt, "info.json"), JSON.stringify({
      id: uuid, youtubeId: yt, title, uploader: "Old Chan", channelUrl: chan, uploadDate: "20200102", duration: 60,
      channelSlug: "Old_Chan", mediaPath: `Old_Chan/${yt}/video.mp4`, thumbPath: `Old_Chan/${yt}/thumb.jpg`, ...extra,
    }));
  };
  video("uuid-1", "OldVideo001", "First", { reaction: "like", comments: [{ id: "x", text: "old comment", likeCount: 2, parent: null }] });
  video("uuid-2", "OldVideo002", "Second");
  // The same YouTube video a second time, under another 1.x ID, sharing the file.
  write(path.join(old, "meta", "Old_Chan", "OldVideo002 [dup]", "info.json"), JSON.stringify({
    id: "uuid-2b", youtubeId: "OldVideo002", title: "Second", uploader: "Old Chan", channelUrl: chan, mediaPath: "Old_Chan/OldVideo002/video.mp4" }));
  write(path.join(old, "meta", "Old_Chan", "missing", "info.json"), JSON.stringify({ id: "uuid-3", youtubeId: "OldVideo003", mediaPath: "Old_Chan/missing/video.mp4" }));
  write(path.join(old, "system", "progress.json"), JSON.stringify({ "uuid-2b": { position: 30, duration: 60, updated: 2, completed: false } }));
  write(path.join(old, "system", "clips.json"), JSON.stringify({ version: 1, clips: {
    a: { id: "a", videoId: "uuid-2", start: 0, end: 10, title: "Rapid A" },
    b: { id: "b", videoId: "uuid-2b", start: 0, end: 10, title: "Rapid B" },
    c: { id: "c", videoId: "uuid-gone", start: 0, end: 5, title: "Not here" },
  } }));
  write(path.join(old, "system", "interests.json"), JSON.stringify({ version: 1, topics: [
    { label: "self hosting", source: "user", state: "active" }, { label: "inferred", source: "auto", state: "active" }, { label: "muted", source: "user", state: "muted" },
  ] }));
  write(path.join(old, "system", "watch-history.json"), JSON.stringify({ version: 1, entries: [{ videoId: "uuid-1", completedAt: 1700000000000 }] }));
  write(path.join(old, "system", "settings.json"), JSON.stringify({
    playlists: [{ id: "liked", name: "Liked", videoIds: ["uuid-2b"] }, { id: "favorites", name: "Favorites", videoIds: [] }, { id: "p1", name: "Best of", videoIds: ["uuid-2", "uuid-1", "uuid-gone", "uuid-2b"] }],
    pinnedVideoIds: ["uuid-2b"],
    channelSubscriptions: [{ channelId: "UColdChannelTest00000001", name: "Old Chan" }, { channelUrl: "https://www.youtube.com/channel/UCotherChannel0000000001", name: "Other" }],
  }));
  write(path.join(old, "system", "accounts.json"), JSON.stringify({ users: [
    { email: "admin@example.test", passwordHash: await passwords.hash("ignored-pass"), role: "admin" },
    { email: "kid@example.test", displayName: "Kid", passwordHash: await passwords.hash("kids-old-pass"), role: "guest", status: "active" },
  ] }));

  assert.equal((await s.call("POST", "/api/import/scan", { source: "old", path: path.join(old, "media") })).status, 400, "the wrong folder is refused");
  // One field for both: the import folder, a 1.x folder, or a clear refusal.
  assert.equal((await s.call("POST", "/api/import/scan", { path: s.config.mediaDir + "/import" })).body.kind, "folder");
  const wrong = await s.call("POST", "/api/import/scan", { path: path.join(old, "media") });
  assert.equal(wrong.status, 400);
  assert.match(wrong.body.error, /isn’t the import folder/);
  assert.equal((await s.call("POST", "/api/import/scan", { path: old })).body.kind, "old");
  const scan = (await s.call("POST", "/api/import/scan", { source: "old", path: old })).body;
  assert.deepEqual([scan.found, scan.missing, scan.playlists, scan.subscriptions, scan.accounts, scan.clips], [2, 1, 1, 2, 2, 3], "the duplicate counts once");
  let st = await settle(s, (x) => x.counts.ready === 2);
  await s.call("POST", "/api/import/run", { mode: "copy" });
  st = await settle(s, (x) => x.job.finishedAt);
  assert.equal(st.job.done, 2, JSON.stringify(st.rows));
  assert.match(st.job.note, /1 playlist, 2 subscriptions, 1 account, 2 clips \(being cut now\), 1 kept video and 1 topic\./);

  assert.ok(fs.existsSync(path.join(old, "media", "Old_Chan", "OldVideo001", "video.mp4")), "copy leaves the old library alone");
  const lib = (await s.call("GET", "/api/library")).body.videos;
  const byId = Object.fromEntries(lib.map((v) => [v.id, v]));
  assert.equal(byId.OldVideo001.progress.completed, true);
  assert.equal(byId.OldVideo002.progress.position, 30);
  assert.deepEqual((await s.call("GET", "/api/lists/liked")).body.items.map((i) => i.id).sort(), ["OldVideo001", "OldVideo002"], "likes from either copy count");
  assert.deepEqual((await s.call("GET", "/api/clips")).body.clips.map((c) => c.title).sort(), ["Rapid A", "Rapid B"]);
  assert.equal(s.database.prepare("SELECT pinned FROM videos WHERE id = 'OldVideo002'").get().pinned, 1);
  assert.deepEqual((await s.call("GET", "/api/topics")).body.topics.filter((t) => t.kind === "general" && t.origin === "manual").map((t) => t.name), ["self hosting"]);
  const best = (await s.call("GET", "/api/lists")).body.lists.find((l) => l.name === "Best of");
  assert.deepEqual((await s.call("GET", `/api/lists/${best.id}`)).body.items.map((i) => i.id), ["OldVideo002", "OldVideo001"]);
  assert.equal((await s.call("GET", "/api/videos/OldVideo001/comments")).body.threads[0].text, "old comment");
  assert.deepEqual((await s.call("GET", "/api/subscriptions")).body.channels.map((c) => c.name).sort(), ["Old Chan", "Other"]);

  // The moved account signs in with its old password.
  assert.equal((await s.call("POST", "/api/auth/sign-in", { email: "kid@example.test", password: "kids-old-pass" })).status, 200);
  assert.equal((await s.call("GET", "/api/me")).body.account.role, "guest");
  assert.equal((await s.call("GET", "/api/import")).status, 403, "only admins import");
});
