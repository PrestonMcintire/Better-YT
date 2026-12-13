/**
 * First-run setup: a one-time code printed in the server log stops anyone
 * else on the network from claiming a new server, then the admin account is
 * created last, together with the chosen settings.
 */
const crypto = require("node:crypto");
const fs = require("node:fs");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");

const run = promisify(execFile);
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const MAX_WRONG = 10;

function makeCode() {
  const bytes = crypto.randomBytes(8);
  const chars = Array.from(bytes, (b) => ALPHABET[b % ALPHABET.length]).join("");
  return `${chars.slice(0, 4)}-${chars.slice(4)}`;
}

const normalise = (code) => String(code ?? "").trim().toUpperCase().replace(/[^A-Z0-9]/g, "");

/** Holds the current code in memory only. A restart prints a new one. */
function createSetupGate({ log = console.log } = {}) {
  let hash = null;
  let wrong = 0;
  const digest = (code) => crypto.createHash("sha256").update(normalise(code)).digest();

  function issue(reason) {
    const code = makeCode();
    hash = digest(code);
    wrong = 0;
    log(`\n  Better-YT setup code: ${code}${reason ? `  (${reason})` : ""}\n  Open Better-YT in your browser and enter it to finish setting up.\n`);
    return code;
  }

  return {
    issue,
    close() {
      hash = null;
    },
    get open() {
      return hash !== null;
    },
    /** True when the code matches. Too many wrong tries replace the code. */
    check(code) {
      if (!hash) return false;
      const ok = crypto.timingSafeEqual(digest(code), hash);
      if (!ok && ++wrong >= MAX_WRONG) issue("too many wrong attempts, new code");
      return ok;
    },
  };
}

async function found(cmd, args) {
  try {
    const { stdout } = await run(cmd, args, { timeout: 5000 });
    return stdout.split("\n")[0].trim();
  } catch {
    return null;
  }
}

function folder(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
    const s = fs.statfsSync(dir);
    return { ok: true, freeBytes: Number(s.bavail) * Number(s.bsize) };
  } catch (err) {
    return { ok: false, error: err.code || err.message };
  }
}

const gb = (bytes) => `${Math.floor(bytes / 1e9)} GB free`;

async function systemChecks(config) {
  const [ffmpeg, ytdlp, online] = await Promise.all([
    found("ffmpeg", ["-version"]),
    found("yt-dlp", ["--version"]),
    config.offline
      ? Promise.resolve(null)
      : fetch("https://www.youtube.com/generate_204", { method: "HEAD", signal: AbortSignal.timeout(5000) })
          .then((r) => r.ok || r.status === 204)
          .catch(() => false),
  ]);
  const data = folder(config.dataDir);
  const media = folder(config.mediaDir);
  return {
    mediaDir: config.mediaDir,
    mediaFree: media.ok ? gb(media.freeBytes) : null,
    checks: [
      { id: "ffmpeg", name: "Video converter (ffmpeg)", ok: !!ffmpeg, required: true, detail: ffmpeg ? "found" : "not found" },
      { id: "ytdlp", name: "Video downloader (yt-dlp)", ok: !!ytdlp, required: false, detail: ytdlp ? `version ${ytdlp}` : "installed automatically after setup" },
      { id: "data", name: "Data folder", ok: data.ok, required: true, detail: data.ok ? "writable" : `can't write (${data.error})` },
      { id: "media", name: "Media folder", ok: media.ok, required: true, detail: media.ok ? `writable, ${gb(media.freeBytes)}` : `can't write (${media.error})` },
      { id: "internet", name: "Internet and YouTube", ok: online !== false, required: false, detail: online === null ? "skipped" : online ? "reachable" : "not reachable" },
    ],
  };
}

const CACHE = { "50 GB": 50, "100 GB": 100, "200 GB": 200, "No limit": null };
const QUALITY = ["1080p", "720p", "Best available"];

/** Only known values are kept; anything else falls back to the default. */
function cleanSettings(raw = {}) {
  return {
    cacheLimitGb: Object.hasOwn(CACHE, raw.cache) ? CACHE[raw.cache] : 50,
    quality: QUALITY.includes(raw.quality) ? raw.quality : "1080p",
    downloadComments: raw.comments !== false,
    streaming: raw.stream === true,
    vpn: raw.vpn === true,
  };
}

module.exports = { createSetupGate, systemChecks, cleanSettings, makeCode };
