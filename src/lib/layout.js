/**
 * The fixed media layout. Every path Better-YT writes under the media folder
 * is built here, so the rules live in one place:
 *
 *   channels/<Channel> [<channel-id>]/Season <year>/<Channel> - S<year>E<mmddNN> - <Title> [<video-id>].<ext>
 *
 * Episode numbers are assigned once and never change. Files are found by the
 * bracketed ID, never by title, so a title change on YouTube moves nothing.
 */
const path = require("node:path");

/** Room left for the longest suffix (".comments.json") under the 255-byte name limit. */
const MAX_NAME_BYTES = 200;
const MAX_TITLE_BYTES = 120;
const SPECIALS_SEASON = 0;

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const BRACKET_ID = /\[([A-Za-z0-9_-]+)\]$/;

/** Cut a string to at most `max` UTF-8 bytes without splitting a character. */
function truncateBytes(text, max) {
  let out = "";
  let bytes = 0;
  for (const ch of text) {
    const size = Buffer.byteLength(ch);
    if (bytes + size > max) break;
    out += ch;
    bytes += size;
  }
  return out;
}

/**
 * Make text safe as one path segment on Linux, macOS and Windows shares.
 * Never returns an empty string, ".", ".." or a name ending in a dot or space.
 */
function safeName(raw, maxBytes = MAX_TITLE_BYTES) {
  let name = String(raw ?? "")
    .normalize("NFC")
    .replace(/[\t\n\r\v\f]/g, " ")
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/[\\/:*?"<>|]/g, " ")
    .replace(/[[\]]/g, (b) => (b === "[" ? "(" : ")"))
    .replace(/\s+/g, " ")
    .trim();
  name = truncateBytes(name, maxBytes).replace(/[. ]+$/, "");
  if (!name || /^\.+$/.test(name)) return "Untitled";
  return name;
}

function assertId(id, label) {
  if (typeof id !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(id)) {
    throw new Error(`Invalid ${label}: ${JSON.stringify(id)}`);
  }
}

function channelFolder(channelName, channelId) {
  assertId(channelId, "channel ID");
  return `${safeName(channelName)} [${channelId}]`;
}

function seasonFolder(season) {
  if (!Number.isInteger(season) || season < 0 || season > 9999) {
    throw new Error(`Invalid season: ${season}`);
  }
  return `Season ${String(season).padStart(2, "0")}`;
}

/** "20260312" → { year: 2026, month: 3, day: 12 } */
function parseUploadDate(date) {
  const m = /^(\d{4})(\d{2})(\d{2})$/.exec(String(date || ""));
  if (!m) throw new Error(`Invalid upload date: ${JSON.stringify(date)}`);
  const [year, month, day] = m.slice(1).map(Number);
  const check = new Date(Date.UTC(year, month - 1, day));
  if (check.getUTCMonth() !== month - 1 || check.getUTCDate() !== day) {
    throw new Error(`Invalid upload date: ${date}`);
  }
  return { year, month, day };
}

/** Episode number for the `count`-th upload of a day: 12 March, first → 31201. */
function episodeNumber(uploadDate, count) {
  const { month, day } = parseUploadDate(uploadDate);
  if (!Number.isInteger(count) || count < 1 || count > 99) {
    throw new Error(`Daily count must be 1–99, got ${count}`);
  }
  return month * 10000 + day * 100 + count;
}

/**
 * The next free episode number for an upload date, given the numbers already
 * used in that season. Specials (clips) are numbered 1, 2, 3… instead.
 */
function nextEpisode(uploadDate, usedNumbers) {
  const used = new Set(usedNumbers);
  for (let count = 1; count <= 99; count++) {
    const n = episodeNumber(uploadDate, count);
    if (!used.has(n)) return n;
  }
  throw new Error(`More than 99 uploads on ${uploadDate}`);
}

function nextSpecial(usedNumbers) {
  const used = new Set(usedNumbers);
  let n = 1;
  while (used.has(n)) n++;
  return n;
}

function episodeCode(season, episode) {
  const e = season === SPECIALS_SEASON ? String(episode).padStart(4, "0") : String(episode).padStart(6, "0");
  return `S${String(season).padStart(2, "0")}E${e}`;
}

/** File name without extension, shared by the video and its sidecars. */
function episodeBase({ channelName, season, episode, title, id }) {
  assertId(id, "video ID");
  const channel = safeName(channelName, 60);
  const fixed = `${channel} - ${episodeCode(season, episode)} -  [${id}]`;
  const room = Math.max(20, MAX_NAME_BYTES - Buffer.byteLength(fixed));
  const shortTitle = safeName(title, Math.min(MAX_TITLE_BYTES, room));
  return `${channel} - ${episodeCode(season, episode)} - ${shortTitle} [${id}]`;
}

/** Every file for one video or clip, relative to the media root. */
function episodePaths({ channelName, channelId, season, episode, title, id, ext = "mp4" }) {
  if (!/^[a-z0-9]{2,5}$/.test(ext)) throw new Error(`Invalid extension: ${ext}`);
  const dir = path.posix.join("channels", channelFolder(channelName, channelId), seasonFolder(season));
  const base = episodeBase({ channelName, season, episode, title, id });
  const at = (suffix) => path.posix.join(dir, base + suffix);
  return {
    dir,
    base,
    video: at(`.${ext}`),
    nfo: at(".nfo"),
    info: at(".info.json"),
    thumb: at("-thumb.jpg"),
    comments: at(".comments.json"),
  };
}

function channelPaths({ channelName, channelId }) {
  const dir = path.posix.join("channels", channelFolder(channelName, channelId));
  return {
    dir,
    nfo: path.posix.join(dir, "tvshow.nfo"),
    poster: path.posix.join(dir, "poster.jpg"),
    banner: path.posix.join(dir, "banner.jpg"),
    info: path.posix.join(dir, "channel.json"),
  };
}

/** The ID in brackets at the end of a file or folder name, if any. */
function idFromName(name) {
  const stem = String(name).replace(/(\.comments\.json|\.info\.json|-thumb\.jpg|\.[a-z0-9]{2,5})$/i, "");
  const m = BRACKET_ID.exec(stem);
  return m ? m[1] : null;
}

module.exports = {
  MAX_NAME_BYTES,
  SPECIALS_SEASON,
  VIDEO_ID,
  safeName,
  truncateBytes,
  channelFolder,
  seasonFolder,
  parseUploadDate,
  episodeNumber,
  nextEpisode,
  nextSpecial,
  episodeCode,
  episodeBase,
  episodePaths,
  channelPaths,
  idFromName,
};
