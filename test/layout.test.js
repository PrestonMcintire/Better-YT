const test = require("node:test");
const assert = require("node:assert/strict");
const L = require("../src/lib/layout");
const { tvshowNfo, episodeNfo, xml } = require("../src/lib/nfo");

const bytes = (s) => Buffer.byteLength(s);

test("safeName removes characters that break paths", () => {
  assert.equal(L.safeName('a/b\\c:d*e?f"g<h>i|j'), "a b c d e f g h i j");
  assert.equal(L.safeName("  many   spaces  "), "many spaces");
  assert.equal(L.safeName("tab\tand\nnewline"), "tab and newline");
  assert.equal(L.safeName("ends with dots..."), "ends with dots");
  assert.equal(L.safeName("Live [4K]"), "Live (4K)");
  assert.equal(L.safeName(""), "Untitled");
  assert.equal(L.safeName(".."), "Untitled");
  assert.equal(L.safeName(null), "Untitled");
});

test("safeName cuts long names without splitting characters", () => {
  const long = "Ünïcödé 🎬 ".repeat(40);
  const out = L.safeName(long, 50);
  assert.ok(bytes(out) <= 50);
  assert.ok(!out.includes("�"));
  assert.equal(out, out.normalize("NFC"));
});

test("episode numbers follow month, day and daily count", () => {
  assert.equal(L.episodeNumber("20260312", 1), 31201);
  assert.equal(L.episodeNumber("20261231", 2), 123102);
  assert.equal(L.episodeCode(2026, 31201), "S2026E031201");
  assert.equal(L.episodeCode(0, 3), "S00E0003");
  assert.throws(() => L.episodeNumber("20260230", 1));
  assert.throws(() => L.episodeNumber("2026-03-12", 1));
  assert.throws(() => L.episodeNumber("20260312", 100));
});

test("next episode skips numbers already taken that day", () => {
  assert.equal(L.nextEpisode("20260312", []), 31201);
  assert.equal(L.nextEpisode("20260312", [31201, 31202]), 31203);
  assert.equal(L.nextEpisode("20260312", [31202]), 31201);
  assert.equal(L.nextSpecial([1, 2, 4]), 3);
});

test("paths use the agreed layout", () => {
  const p = L.episodePaths({ channelName: "Bench Lab", channelId: "UCabc123", season: 2026, episode: 31201, title: "Building a synth", id: "dQw4w9WgXcQ" });
  assert.equal(p.dir, "channels/Bench Lab [UCabc123]/Season 2026");
  assert.equal(p.video, "channels/Bench Lab [UCabc123]/Season 2026/Bench Lab - S2026E031201 - Building a synth [dQw4w9WgXcQ].mp4");
  assert.ok(p.thumb.endsWith("[dQw4w9WgXcQ]-thumb.jpg"));
  assert.ok(p.nfo.endsWith("[dQw4w9WgXcQ].nfo"));
  assert.equal(L.channelPaths({ channelName: "Bench Lab", channelId: "UCabc123" }).nfo, "channels/Bench Lab [UCabc123]/tvshow.nfo");
});

test("every file name stays under the length limit", () => {
  const p = L.episodePaths({ channelName: "C".repeat(300), channelId: "UCabc123", season: 2026, episode: 123199, title: "語".repeat(400), id: "dQw4w9WgXcQ" });
  for (const file of [p.video, p.nfo, p.info, p.thumb, p.comments]) {
    const name = file.split("/").pop();
    assert.ok(bytes(name) <= 255, `${bytes(name)} bytes: ${name}`);
  }
  assert.ok(p.base.endsWith("[dQw4w9WgXcQ]"));
});

test("IDs are validated so they can't escape the folder", () => {
  const base = { channelName: "x", channelId: "UCabc", season: 2026, episode: 31201, title: "t" };
  assert.throws(() => L.episodePaths({ ...base, id: "../../etc" }));
  assert.throws(() => L.episodePaths({ ...base, id: "a b" }));
  assert.throws(() => L.channelFolder("x", "../up"));
  assert.throws(() => L.episodePaths({ ...base, id: "dQw4w9WgXcQ", ext: "../x" }));
});

test("the ID is read back from any of the files", () => {
  const p = L.episodePaths({ channelName: "A [weird] name", channelId: "UCabc", season: 2026, episode: 31201, title: "Title [with brackets]", id: "dQw4w9WgXcQ" });
  for (const file of [p.video, p.nfo, p.info, p.thumb, p.comments]) {
    assert.equal(L.idFromName(file.split("/").pop()), "dQw4w9WgXcQ");
  }
  assert.equal(L.idFromName("Bench Lab [UCabc123]"), "UCabc123");
  assert.equal(L.idFromName("no id here.mp4"), null);
});

test("NFO files escape text and carry the dates", () => {
  assert.equal(xml(`<a & "b">`), "&lt;a &amp; &quot;b&quot;&gt;");
  const ep = episodeNfo({ title: "Fish & chips <live>", showTitle: "Slow Kitchen", season: 2026, episode: 31201, uploadDate: "20260312", durationSeconds: 905, id: "dQw4w9WgXcQ" });
  assert.match(ep, /<title>Fish &amp; chips &lt;live&gt;<\/title>/);
  assert.match(ep, /<aired>2026-03-12<\/aired>/);
  assert.match(ep, /<runtime>15<\/runtime>/);
  assert.match(ep, /<uniqueid type="youtube" default="true">dQw4w9WgXcQ<\/uniqueid>/);
  assert.doesNotMatch(ep, /<plot>/);
  assert.match(tvshowNfo({ title: "Bench Lab", channelId: "UCabc" }), /<tvshow>[\s\S]*<title>Bench Lab<\/title>/);
});
