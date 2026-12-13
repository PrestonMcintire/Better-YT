const test = require("node:test");
const assert = require("node:assert/strict");
const { start } = require("./helpers");

const ids = Array.from({ length: 150 }, (_, i) => `vid${String(i).padStart(8, "0")}`);

test("a channel shows more videos page by page, indexing the whole channel once", async (t) => {
  process.env.FAKE_CHANNEL_IDS = ids.join(",");
  const s = await start();
  t.after(() => { delete process.env.FAKE_CHANNEL_IDS; return s.stop(); });
  const page = (await s.call("GET", "/api/channels/UCbenchLabTest0000000001")).body;
  assert.equal(page.listed.length, 30, "the recent uploads first");
  assert.deepEqual([page.total, page.indexed, page.more], [30, false, true]);

  // Past the recent ones: the whole channel is listed, in channel order.
  let r = (await s.call("GET", "/api/channels/UCbenchLabTest0000000001/videos?offset=30")).body;
  assert.deepEqual([r.videos.length, r.total, r.indexed, r.more], [60, 150, true, true]);
  assert.equal(r.videos[0].id, ids[30]);
  assert.equal(r.videos[0].channel, "Bench Lab");
  r = (await s.call("GET", "/api/channels/UCbenchLabTest0000000001/videos?offset=90")).body;
  assert.deepEqual([r.videos.length, r.more], [60, false]);
  assert.equal(r.videos.at(-1).id, ids[149]);

  // The subscriptions feed and the bell aren't flooded by old uploads.
  await s.call("POST", "/api/subscriptions", { channel: "UCbenchLabTest0000000001", mode: "none" });
  const feed = (await s.call("GET", "/api/subscriptions")).body.feed;
  assert.equal(feed[0].id, ids[0]);
});

test("searching a channel covers every upload", async (t) => {
  process.env.FAKE_CHANNEL_IDS = ids.join(",");
  const s = await start();
  t.after(() => { delete process.env.FAKE_CHANNEL_IDS; return s.stop(); });
  await s.call("GET", "/api/channels/UCbenchLabTest0000000001");
  const r = (await s.call("GET", `/api/channels/UCbenchLabTest0000000001/search?q=${ids[142]}`)).body;
  assert.deepEqual(r.videos.map((v) => v.id), [ids[142]]);
  assert.deepEqual([r.total, r.indexed], [150, true]);
  assert.equal((await s.call("GET", "/api/channels/UCbenchLabTest0000000001/search?q=100%25")).body.videos.length, 0, "% is literal");
  assert.equal((await s.call("GET", "/api/channels/UCnotAChannel/search?q=x")).status, 404);
});
