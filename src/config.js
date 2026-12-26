/**
 * Deployment facts, read once from the environment. Preferences live in the
 * database instead; this file only says where things are.
 */
const path = require("node:path");
const { version } = require("../package.json");

const root = path.resolve(__dirname, "..");

function load(env = process.env) {
  const dataDir = path.resolve(env.BETTER_YT_DATA_DIR || path.join(root, "data"));
  return {
    version,
    host: env.HOST || "127.0.0.1",
    port: Number(env.PORT) || 3847,
    dataDir,
    mediaDir: path.resolve(env.BETTER_YT_MEDIA_DIR || path.join(root, "media")),
    dbFile: path.join(dataDir, "better-yt.db"),
    publicDir: path.join(root, "public"),
    /** Only trust X-Forwarded-Proto when a reverse proxy is known to set it. */
    trustProxy: env.TRUST_PROXY === "1",
    /** Downloads wait when the media drive has less free space than this. */
    minFreeBytes: env.BETTER_YT_MIN_FREE_MB !== undefined && env.BETTER_YT_MIN_FREE_MB !== "" && Number.isFinite(Number(env.BETTER_YT_MIN_FREE_MB)) && Number(env.BETTER_YT_MIN_FREE_MB) >= 0
      ? Number(env.BETTER_YT_MIN_FREE_MB) * 1e6 : 1000 * 1e6,
    /** Skip the internet check in tests and offline development. */
    offline: env.BETTER_YT_OFFLINE === "1",
    /** Optional path to yt-dlp; otherwise data/bin/yt-dlp, then PATH. */
    ytdlpPath: env.YTDLP_PATH ? path.resolve(env.YTDLP_PATH) : null,
    /** Optional path to ffmpeg, used to cut clips; otherwise ffmpeg from PATH. */
    ffmpegPath: env.FFMPEG_PATH ? path.resolve(env.FFMPEG_PATH) : "ffmpeg",
    sponsorblockUrl: env.SPONSORBLOCK_URL || "https://sponsor.ajay.app",
    rydUrl: env.RYD_URL || "https://returnyoutubedislikeapi.com",
    updateRepo: /^[\w.-]+\/[\w.-]+$/.test(env.BETTER_YT_REPO || "") ? env.BETTER_YT_REPO : "PrestonMcintire/Better-YT",
    updateToken: env.BETTER_YT_UPDATE_TOKEN || null,
    ytdlpReleasesApi: env.YTDLP_RELEASES_API || "https://api.github.com",
  };
}

module.exports = { load };
