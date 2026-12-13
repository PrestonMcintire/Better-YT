/**
 * Runs yt-dlp. Every argument is built here from known values; URLs come
 * only from links.parseLink, never straight from a request.
 */
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");
const { parseYtDlpError } = require("./lib/error-parse");

/** Prefer the original language, then codecs every browser plays. */
const FORMAT_SORT = "hasvid,hasaud,lang,vcodec:h264,acodec:mp4a,res,br";
const HEIGHTS = { "1080p": 1080, "720p": 720 };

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

function commonArgs(config) {
  return [
    "--ignore-config",
    "--no-color",
    "--cache-dir", path.join(config.dataDir, "cache", "yt-dlp"),
    "--js-runtimes", `node:${process.execPath}`,
    "--add-header", "Accept-Language:en-US,en",
    "--force-ipv4",
  ];
}

/** Arguments to download one video into `dir` as video.*, thumb.jpg, info.info.json. */
function downloadArgs(config, { url, dir, quality, comments }) {
  return [
    ...commonArgs(config),
    "--no-playlist",
    "--newline",
    "--progress-template", "download:byt-progress %(progress.downloaded_bytes)s %(progress.total_bytes)s %(progress.total_bytes_estimate)s",
    ...formatArgs(quality),
    "--write-info-json",
    "--write-thumbnail", "--convert-thumbnails", "jpg",
    ...(comments ? ["--write-comments", "--extractor-args", "youtube:max_comments=1000,all,100,10"] : []),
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
      reject(Object.assign(new Error(parsed.message), { raw: parsed.raw, retryable: parsed.retryable }));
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

/** Lists the videos in a playlist or channel without downloading them. */
async function listEntries(config, url, { limit = 5000 } = {}) {
  const out = await run(config, [...commonArgs(config), "--flat-playlist", "-J", "--playlist-end", String(limit), "--", url], { timeoutMs: 5 * 60 * 1000 });
  const data = JSON.parse(out);
  const entries = (data.entries || [])
    .filter((e) => e && /^[A-Za-z0-9_-]{11}$/.test(e.id || ""))
    .map((e) => ({ id: e.id, title: String(e.title || e.id).slice(0, 300) }));
  return { title: String(data.title || data.channel || "").slice(0, 300), entries };
}

module.exports = { binary, formatArgs, downloadArgs, run, progressOf, listEntries, FORMAT_SORT };
