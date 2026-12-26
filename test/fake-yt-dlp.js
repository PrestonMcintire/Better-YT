#!/usr/bin/env node
/**
 * Stands in for yt-dlp in tests. Writes the same files the real one would
 * for the arguments Better-YT passes. FAKE_YTDLP_MODE: ok | fail | slow.
 */
const fs = require("node:fs");
const path = require("node:path");

const args = process.argv.slice(2);
const mode = process.env.FAKE_YTDLP_MODE || "ok";
const url = args[args.indexOf("--") + 1] || "";

if (args.includes("--dump-json") && args.includes("--skip-download")) {
  const id = new URL(url).searchParams.get("v");
  if (mode === "fail" || id === "deletedVid0") {
    process.stderr.write("ERROR: [youtube] " + id + ": Video unavailable\n");
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({
    id, title: `Looked up ${id}`, description: "From YouTube.", channel: "Bench Lab", channel_id: "UCbenchLabTest0000000001",
    upload_date: "20240105", duration: 77, webpage_url: url, formats: [{ huge: true }],
    view_count: 12345, like_count: 678, comment_count: 2,
    comments: args.includes("--write-comments") ? [
      { id: "top1", text: "First!", author: "@viewer", like_count: 5, timestamp: 1700000000, parent: "root" },
      { id: "rep1", text: "Not quite", author: "@other", like_count: 1, timestamp: 1700000100, parent: "top1" },
    ] : undefined,
  }));
  process.exit(0);
}
if (args.includes("--flat-playlist")) {
  if (mode === "fail") {
    process.stderr.write("ERROR: [youtube] This channel does not exist.\n");
    process.exit(1);
  }
  if (url.startsWith("ytsearch")) {
    const q = url.slice(url.indexOf(":") + 1);
    process.stdout.write(JSON.stringify({ entries: [
      { id: "searchRes01", title: `Result for ${q}`, duration: 61, channel: "Deep Field", channel_id: "UCdeepFieldTest000000001" },
      { id: "searchRes02", title: "Another result", duration: 300, channel: "Deep Field", channel_id: "UCdeepFieldTest000000001" },
    ] }));
    process.exit(0);
  }
  if (/\/channel\/|\/@/.test(url)) {
    const end = args.includes("--playlist-end") ? Number(args[args.indexOf("--playlist-end") + 1]) : Infinity;
    const ids = (process.env.FAKE_CHANNEL_IDS || "aaaaaaaaaa1,aaaaaaaaaa2").split(",").slice(0, end);
    process.stdout.write(JSON.stringify({
      id: "UCbenchLabTest0000000001", channel_id: "UCbenchLabTest0000000001", channel: "Bench Lab", title: "Bench Lab - Videos",
      uploader_id: "@BenchLab", description: "Electronics.",
      entries: ids.map((id, i) => ({ id, title: `Upload ${id}`, duration: 100 + i })),
    }));
    process.exit(0);
  }
  process.stdout.write(JSON.stringify({ title: "Sample playlist", entries: [{ id: "aaaaaaaaaa1", title: "First" }, { id: "aaaaaaaaaa2", title: "Second" }, { id: "not-an-id", title: "Bad" }] }));
  process.exit(0);
}
if (mode === "fail") {
  process.stderr.write("WARNING: noise\nERROR: [youtube] abc: Sign in to confirm you're not a bot\n");
  process.exit(1);
}
if (mode === "network" || mode === "network-once") {
  const counter = process.env.FAKE_YTDLP_COUNTER;
  const count = counter && fs.existsSync(counter) ? Number(fs.readFileSync(counter, "utf8")) : 0;
  if (counter) fs.writeFileSync(counter, String(count + 1));
  if (mode === "network" || count === 0) {
    process.stderr.write("ERROR: [youtube] abc: connection reset ECONNRESET\n");
    process.exit(1);
  }
}
if (mode === "private") {
  process.stderr.write("ERROR: [youtube] abc: Private video\n");
  process.exit(1);
}
if (mode === "403-once" && !args.join(" ").includes("player_client=web_safari")) {
  process.stderr.write("ERROR: unable to download video data: HTTP Error 403: Forbidden\n");
  process.exit(1);
}

const templates = {};
for (let i = 0; i < args.length; i++) {
  if (args[i] !== "-o") continue;
  const v = args[i + 1];
  const m = /^(thumbnail|infojson):(.*)$/.exec(v);
  templates[m ? m[1] : "video"] = m ? m[2] : v;
}
const id = new URL(url).searchParams.get("v");

function finish() {
  console.log("byt-progress 500 1000 NA");
  console.log("byt-progress 1000 1000 NA");
  fs.writeFileSync(templates.video.replace("%(ext)s", "mp4"), "fake video " + id);
  fs.writeFileSync(templates.thumbnail.replace("%(ext)s", "jpg"), "fake jpg");
  fs.writeFileSync(templates.infojson + ".info.json", JSON.stringify({
    id,
    title: `Video ${id} / with: odd <chars>`,
    description: "A test video.",
    channel: process.env.FAKE_CHANNEL || "Bench Lab",
    channel_id: "UCbenchLabTest0000000001",
    upload_date: process.env.FAKE_DATE || "20260312",
    duration: 125,
    like_count: 678,
    formats: [{ huge: true }],
    comments: args.includes("--write-comments") ? [{ id: "c1", text: "nice" }] : undefined,
    webpage_url: url,
  }));
  process.exit(0);
}

if (mode === "slow") setTimeout(finish, 3000);
else finish();
