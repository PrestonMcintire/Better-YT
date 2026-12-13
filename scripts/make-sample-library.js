#!/usr/bin/env node
/**
 * Writes a small fake library in the fixed layout, for checking that
 * Jellyfin and Plex read it correctly. Videos are 5-second test patterns.
 *
 *   node scripts/make-sample-library.js <output-folder>
 *
 * Refuses to write into a folder that exists and wasn't made by this script.
 */
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const L = require("../src/lib/layout");
const { tvshowNfo, episodeNfo } = require("../src/lib/nfo");

const MARKER = ".better-yt-sample";

const CHANNELS = [
  {
    id: "UCbenchLabSample000000001",
    name: "Bench Lab",
    about: "Electronics builds and repairs. Sample channel.",
    color: "0x2d3a4a",
    videos: [
      { id: "BenchLab001", date: "20251104", title: "Fixing a thirty year old radio", minutes: 18 },
      { id: "BenchLab002", date: "20260312", title: "Building a synth from scrap parts", minutes: 36 },
      { id: "BenchLab003", date: "20260312", title: "Same-day upload: why your solder joints fail", minutes: 8 },
      { id: "BenchLab004", date: "20260407", title: "A very long title to check how long names are shortened in Jellyfin and Plex, with ünïcödé, emoji 🎛️ and symbols like / : * ? < > | that can't go in file names", minutes: 22 },
    ],
    clips: [{ id: "clipBench01", date: "20260312", title: "First sound from the synth", seconds: 24, from: "BenchLab002" }],
  },
  {
    id: "UCslowKitchenSample00001",
    name: "Slow Kitchen",
    about: "Recipes that take their time. Sample channel.",
    color: "0x3f4a2d",
    videos: [
      { id: "SlowKitch01", date: "20260105", title: "A very patient sourdough", minutes: 15 },
      { id: "SlowKitch02", date: "20260220", title: "Fish & chips <the slow way>", minutes: 11 },
    ],
    clips: [],
  },
];

function ffmpeg(args) {
  execFileSync("ffmpeg", ["-v", "error", "-y", ...args], { stdio: ["ignore", "ignore", "inherit"] });
}

function image(file, color, size) {
  ffmpeg(["-f", "lavfi", "-i", `color=c=${color}:s=${size}`, "-frames:v", "1", file]);
}

function video(file, color) {
  ffmpeg([
    "-f", "lavfi", "-i", `testsrc2=size=640x360:rate=25:duration=5`,
    "-f", "lavfi", "-i", "sine=frequency=440:duration=5",
    "-vf", `drawbox=x=0:y=0:w=640:h=60:color=${color}:t=fill`,
    "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-movflags", "+faststart",
    "-shortest", file,
  ]);
}

function write(root, rel, content) {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function prepare(root) {
  if (fs.existsSync(root)) {
    if (!fs.existsSync(path.join(root, MARKER))) {
      throw new Error(`${root} already exists and wasn't made by this script. Choose another folder.`);
    }
    fs.rmSync(root, { recursive: true });
  }
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(path.join(root, MARKER), "Made by scripts/make-sample-library.js. Safe to delete.\n");
}

function main() {
  const out = process.argv[2];
  if (!out) {
    console.error("Usage: node scripts/make-sample-library.js <output-folder>");
    process.exit(1);
  }
  const root = path.resolve(out);
  prepare(root);

  let files = 0;
  for (const ch of CHANNELS) {
    const cp = L.channelPaths({ channelName: ch.name, channelId: ch.id });
    write(root, cp.nfo, tvshowNfo({ title: ch.name, plot: ch.about, channelId: ch.id, url: `https://www.youtube.com/channel/${ch.id}` }));
    write(root, cp.info, JSON.stringify({ id: ch.id, name: ch.name, description: ch.about }, null, 2));
    fs.mkdirSync(path.join(root, cp.dir), { recursive: true });
    image(path.join(root, cp.poster), ch.color, "600x900");
    image(path.join(root, cp.banner), ch.color, "1000x185");
    files += 5;

    const used = new Map();
    const add = (item, season, episode, plot, durationSeconds) => {
      const p = L.episodePaths({ channelName: ch.name, channelId: ch.id, season, episode, title: item.title, id: item.id });
      fs.mkdirSync(path.join(root, p.dir), { recursive: true });
      video(path.join(root, p.video), ch.color);
      image(path.join(root, p.thumb), ch.color, "1280x720");
      write(root, p.nfo, episodeNfo({ title: item.title, showTitle: ch.name, plot, season, episode, uploadDate: item.date, durationSeconds, id: item.id }));
      write(root, p.info, JSON.stringify({ id: item.id, title: item.title, channel: ch.name, channel_id: ch.id, upload_date: item.date, duration: durationSeconds, sample: true }, null, 2));
      files += 4;
      console.log(`  ${p.video}`);
    };

    for (const v of [...ch.videos].sort((a, b) => a.date.localeCompare(b.date))) {
      const { year } = L.parseUploadDate(v.date);
      const taken = used.get(year) || [];
      const episode = L.nextEpisode(v.date, taken);
      used.set(year, [...taken, episode]);
      add(v, year, episode, `Sample video uploaded ${v.date}.`, v.minutes * 60);
    }
    const specials = [];
    for (const c of ch.clips) {
      const episode = L.nextSpecial(specials);
      specials.push(episode);
      add(c, L.SPECIALS_SEASON, episode, `Clip from ${c.from}.`, c.seconds);
    }
  }
  console.log(`\nWrote ${files} files to ${root}`);
  console.log(`Add ${path.join(root, "channels")} to Jellyfin or Plex as a TV shows library.`);
}

main();
