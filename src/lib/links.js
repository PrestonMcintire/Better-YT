/**
 * Recognises YouTube links pasted by people. Returns a canonical URL so the
 * downloader never receives anything we didn't build ourselves.
 */
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const PLAYLIST_ID = /^[A-Za-z0-9_-]{12,64}$/;
const CHANNEL_ID = /^UC[A-Za-z0-9_-]{22}$/;
const HANDLE = /^@[A-Za-z0-9_.-]{3,30}$/;
const HOSTS = new Set(["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be", "www.youtu.be"]);

const video = (id) => ({ kind: "video", id, url: `https://www.youtube.com/watch?v=${id}` });

/** @returns {{kind:'video'|'playlist'|'channel', id:string, url:string}|null} */
function parseLink(raw) {
  const text = String(raw ?? "").trim();
  if (!text || text.length > 2000) return null;
  if (HANDLE.test(text)) return { kind: "channel", id: text, url: `https://www.youtube.com/${text}/videos` };

  let u;
  try {
    u = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  } catch {
    return null;
  }
  if (!HOSTS.has(u.hostname.toLowerCase())) return null;
  const parts = u.pathname.split("/").filter(Boolean);

  if (u.hostname.toLowerCase().endsWith("youtu.be")) {
    return VIDEO_ID.test(parts[0] || "") ? video(parts[0]) : null;
  }
  const v = u.searchParams.get("v");
  if (parts[0] === "watch" && v && VIDEO_ID.test(v)) return video(v);
  if (["shorts", "live", "embed", "v"].includes(parts[0]) && VIDEO_ID.test(parts[1] || "")) return video(parts[1]);

  const list = u.searchParams.get("list");
  if (parts[0] === "playlist" && list && PLAYLIST_ID.test(list)) {
    return { kind: "playlist", id: list, url: `https://www.youtube.com/playlist?list=${list}` };
  }
  if (parts[0] === "channel" && CHANNEL_ID.test(parts[1] || "")) {
    return { kind: "channel", id: parts[1], url: `https://www.youtube.com/channel/${parts[1]}/videos` };
  }
  if (HANDLE.test(parts[0] || "")) {
    return { kind: "channel", id: parts[0], url: `https://www.youtube.com/${parts[0]}/videos` };
  }
  return null;
}

module.exports = { parseLink, VIDEO_ID, CHANNEL_ID };
