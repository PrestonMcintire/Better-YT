/**
 * Runs yt-dlp. Every argument is built here from known values; URLs come
 * only from links.parseLink, never straight from a request.
 */
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { CHANNEL_ID } = require("./lib/links");
const { parseYtDlpError } = require("./lib/error-parse");

/** Prefer the original language, then codecs every browser plays. */
const FORMAT_SORT = "hasvid,hasaud,lang,vcodec:h264,acodec:mp4a,res,br";
const HEIGHTS = { "1080p": 1080, "720p": 720 };

/**
 * When YouTube refuses a stream, the same download often works through a
 * different player client (learned in Better-YT 1.x).
 */
const FALLBACK_CLIENT = "web_safari";
const NEEDS_FALLBACK = /http error 403|403:\s*forbidden|no video formats found|requested format is not available|this video is drm protected/i;

function binary(config) {
  if (config.ytdlpPath) return config.ytdlpPath;
  const local = path.join(config.dataDir, "bin", "yt-dlp");
  return fs.existsSync(local) ? local : "yt-dlp";
}

function formatArgs(quality) {
  const h = HEIGHTS[quality];
  const f = h ? `bv*[height<=${h}]+ba/b[height<=${h}]/bv*+ba/b` : "bv*+ba/b";
  return ["-f", f, "-S", FORMAT_SORT, "--merge-output-format", "mp4"];
}

/** A proxy for all YouTube traffic (for example Gluetun), set from Server settings. */
let proxy = "";
const setProxy = (url) => { proxy = url || ""; };

/** Where the admin's YouTube cookies.txt is kept, if uploaded. */
const cookiesPath = (config) => path.join(config.dataDir, "secrets", "cookies.txt");

function commonArgs(config) {
  const cookies = cookiesPath(config);
  return [
    ...(proxy ? ["--proxy", proxy] : []),
    ...(fs.existsSync(cookies) ? ["--cookies", cookies] : []),
    "--ignore-config",
    "--no-color",
    "--cache-dir", path.join(config.dataDir, "cache", "yt-dlp"),
    "--js-runtimes", `node:${process.execPath}`,
    "--add-header", "Accept-Language:en-US,en",
    "--force-ipv4",
  ];
}

/** Arguments to download one video into `dir` as video.*, thumb.jpg, info.info.json. */
function downloadArgs(config, { url, dir, quality, comments, fallback = false }) {
  const youtube = [comments && "max_comments=1000,all,100,10", fallback && `player_client=${FALLBACK_CLIENT}`].filter(Boolean).join(";");
  return [
    ...commonArgs(config),
    "--no-playlist",
    "--newline",
    "--progress-template", "download:byt-progress %(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.total_bytes_estimate)s",
    ...formatArgs(quality),
    "--write-info-json",
    "--write-thumbnail", "--convert-thumbnails", "jpg",
    ...(comments ? ["--write-comments"] : []),
    ...(youtube ? ["--extractor-args", `youtube:${youtube}`] : []),
    "-o", path.join(dir, "video.%(ext)s"),
    "-o", `thumbnail:${path.join(dir, "thumb.%(ext)s")}`,
    "-o", `infojson:${path.join(dir, "info")}`,
    "--", url,
  ];
}

/**
 * Runs yt-dlp. Resolves with stdout; rejects with a readable message and the
 * raw output kept for logs. `onLine` gets each stdout line as it arrives.
 */
function run(config, args, { onLine, signal, timeoutMs = 6 * 60 * 60 * 1000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary(config), args, { stdio: ["ignore", "pipe", "pipe"], signal });
    let out = "";
    let err = "";
    let pending = "";
    const timer = setTimeout(() => child.kill("SIGTERM"), timeoutMs);
    child.stdout.on("data", (chunk) => {
      const text = chunk.toString();
      out += text;
      if (out.length > 64 * 1024 * 1024) child.kill("SIGTERM");
      if (!onLine) return;
      pending += text;
      const lines = pending.split("\n");
      pending = lines.pop();
      for (const line of lines) onLine(line);
    });
    child.stderr.on("data", (chunk) => {
      err = (err + chunk.toString()).slice(-20000);
    });
    child.on("error", (e) => {
      clearTimeout(timer);
      if (e.name === "AbortError") return reject(Object.assign(new Error("Cancelled."), { cancelled: true }));
      if (e.code === "ENOENT") return reject(new Error("The video downloader (yt-dlp) isn't installed."));
      reject(e);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) return resolve(out);
      if (signal?.aborted) return reject(Object.assign(new Error("Cancelled."), { cancelled: true }));
      const parsed = parseYtDlpError(err || `yt-dlp exited with code ${code}`);
      reject(Object.assign(new Error(parsed.message), { raw: parsed.raw, retryable: parsed.retryable, category: parsed.category }));
    });
  });
}

/** Parses a progress line into a 0–1 fraction, or null. */
function progressOf(line) {
  const m = /^byt-progress (\S+) (\S+) (\S+)/.exec(line.trim());
  if (!m) return null;
  const done = Number(m[1]);
  const total = Number(m[2]) || Number(m[3]);
  return done >= 0 && total > 0 ? Math.min(1, done / total) : null;
}

const clean = (text, max = 300) => String(text ?? "").replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max);
const ID = /^[A-Za-z0-9_-]{11}$/;

function entriesOf(data) {
  return (data.entries || [])
    .filter((e) => e && ID.test(e.id || ""))
    .map((e) => ({ id: e.id, title: clean(e.title || e.id), duration: Number.isFinite(e.duration) ? Math.round(e.duration) : null, channel: clean(e.channel || e.uploader || "", 120) || null, channelId: CHANNEL_ID.test(e.channel_id || "") ? e.channel_id : null }));
}

/** Lists the videos in a playlist or channel without downloading them. */
async function listEntries(config, url, { limit = 5000 } = {}) {
  const out = await run(config, [...commonArgs(config), "--flat-playlist", "-J", "--playlist-end", String(limit), "--", url], { timeoutMs: 5 * 60 * 1000 });
  const data = JSON.parse(out);
  const channelId = [data.channel_id, data.id].find((x) => CHANNEL_ID.test(x || "")) || null;
  const thumb = (name) => (data.thumbnails || []).find((t) => t.id === name)?.url || null;
  return {
    title: clean(data.channel || data.title || ""),
    entries: entriesOf(data),
    channel: channelId ? {
      id: channelId,
      name: clean(data.channel || data.uploader || data.title || channelId, 120),
      handle: /^@[A-Za-z0-9_.-]{3,30}$/.test(data.uploader_id || "") ? data.uploader_id : null,
      description: clean(data.description || "", 5000) || null,
      url: `https://www.youtube.com/channel/${channelId}`,
      avatar: thumb("avatar_uncropped"),
      banner: thumb("banner_uncropped"),
    } : null,
  };
}

/** Searches YouTube. The query only ever follows the fixed ytsearch prefix. */
async function search(config, query, { limit = 20 } = {}) {
  const q = clean(query, 200);
  if (!q) return [];
  const out = await run(config, [...commonArgs(config), "--flat-playlist", "-J", "--", `ytsearch${limit}:${q}`], { timeoutMs: 60 * 1000 });
  return entriesOf(JSON.parse(out));
}

/** Everything YouTube says about one video, without downloading it. */
async function videoInfo(config, id) {
  const out = await run(config, [...commonArgs(config), "--skip-download", "--dump-json", "--no-playlist", "--", `https://www.youtube.com/watch?v=${id}`], { timeoutMs: 120000 });
  return JSON.parse(out);
}

module.exports = { cookiesPath, videoInfo, setProxy, commonArgs, NEEDS_FALLBACK, binary, formatArgs, downloadArgs, run, progressOf, listEntries, search, FORMAT_SORT };
