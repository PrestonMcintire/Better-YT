const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { start } = require("./helpers");

async function withVideo(env) {
  const s = await start(env);
  await s.call("POST", "/api/downloads", { items: [{ id: "BenchLab001" }] });
  await s.until((x) => x.history.length === 1);
  return s;
}
const waitFor = async (s, id, status) => {
  for (let i = 0; i < 100; i++) {
    const c = (await s.call("GET", `/api/clips/${id}`)).body.clip;
    if (c.status === status) return c;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`clip never reached ${status}`);
};

test("a clip is cut, filed as a Season 00 special, streamed and deleted", async (t) => {
  const s = await withVideo();
  t.after(s.stop);
  const made = await s.call("POST", "/api/clips", { videoId: "BenchLab001", start: 12.34, end: 42.3, title: "The good bit" });
  assert.equal(made.status, 200, JSON.stringify(made.body));
  const id = made.body.clip.id;
  assert.match(id, /^clip-[a-f0-9]{8}$/);
  const clip = await waitFor(s, id, "done");
  assert.equal(clip.start, 12.3);
  assert.equal(clip.duration, 30);
  assert.equal(clip.mine, true);

  const dir = path.join(s.config.mediaDir, "channels/Bench Lab [UCbenchLabTest0000000001]/Season 00");
  const files = fs.readdirSync(dir).sort();
  assert.deepEqual(files, [".info.json", ".mp4", ".nfo", "-thumb.jpg"].map((x) => `Bench Lab - S00E0001 - The good bit [${id}]${x}`).sort());
  const info = JSON.parse(fs.readFileSync(path.join(dir, `Bench Lab - S00E0001 - The good bit [${id}].info.json`), "utf8"));
  assert.deepEqual([info.type, info.source.id, info.start, info.end], ["clip", "BenchLab001", 12.3, 42.3]);
  assert.match(fs.readFileSync(path.join(dir, `Bench Lab - S00E0001 - The good bit [${id}].nfo`), "utf8"), /<season>0<\/season>\s+<episode>1<\/episode>/);

  const media = await s.call("GET", `/media/clip/video/${id}`);
  assert.equal(media.status, 200);
  assert.equal(media.headers.get("content-type"), "video/mp4");
  assert.match(media.body, /^fake clip from .+ at 12\.3 for 30$/);
  assert.equal((await fetch(`${s.base}/media/clip/video/${id}`)).status, 401);

  assert.equal((await s.call("GET", "/api/clips")).body.clips.length, 1);
  assert.equal((await s.call("GET", "/api/clips?channel=UCbenchLabTest0000000001")).body.clips[0].id, id);
  assert.equal((await s.call("GET", "/api/clips?video=BenchLab001")).body.clips[0].id, id);

  // A second clip takes the next special number.
  const second = (await s.call("POST", "/api/clips", { videoId: "BenchLab001", start: 0, end: 5 })).body.clip;
  assert.equal(second.title, "Video BenchLab001 / with: odd <chars> (0:00)");
  await waitFor(s, second.id, "done");
  assert.ok(fs.readdirSync(dir).some((f) => f.includes("S00E0002")));

  assert.equal((await s.call("DELETE", `/api/clips/${id}`)).status, 200);
  assert.ok(!fs.readdirSync(dir).some((f) => f.includes(id)));
  assert.equal((await s.call("GET", `/api/clips/${id}`)).status, 404);
});

test("clips are checked: on the server, long enough, not too long", async (t) => {
  const s = await withVideo();
  t.after(s.stop);
  const err = async (body) => (await s.call("POST", "/api/clips", body)).body.error;
  assert.match(await err({ videoId: "BenchLab099", start: 0, end: 10 }), /Download it first/);
  assert.match(await err({ videoId: "BenchLab001", start: 10, end: 10.5 }), /at least a second/);
  assert.match(await err({ videoId: "BenchLab001", start: 0, end: 91 }), /at most 1:30/);
  assert.match(await err({ videoId: "BenchLab001", start: 100, end: 130 }), /ends after the video/);
  assert.equal((await s.call("PUT", "/api/clips/settings", { maxSeconds: 45 })).status, 400);
  assert.equal((await s.call("PUT", "/api/clips/settings", { maxSeconds: 120 })).body.maxSeconds, 120);
  assert.equal((await s.call("POST", "/api/clips", { videoId: "BenchLab001", start: 0, end: 110 })).status, 200);
  assert.equal((await s.call("GET", "/api/clips/limits")).body.maxSeconds, 120);
});

test("a failed clip says why and can be retried", async (t) => {
  const s = await withVideo();
  t.after(() => { delete process.env.FAKE_FFMPEG_MODE; return s.stop(); });
  process.env.FAKE_FFMPEG_MODE = "fail";
  const { clip } = (await s.call("POST", "/api/clips", { videoId: "BenchLab001", start: 1, end: 3 })).body;
  const failed = await waitFor(s, clip.id, "failed");
  assert.match(failed.error, /converter failed: Invalid data/);
  delete process.env.FAKE_FFMPEG_MODE;
  assert.equal((await s.call("POST", `/api/clips/${clip.id}/retry`, {})).body.ok, true);
  await waitFor(s, clip.id, "done");
});
