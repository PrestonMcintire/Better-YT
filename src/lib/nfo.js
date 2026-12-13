/**
 * NFO files: the small XML sidecars Jellyfin and Plex read for titles,
 * descriptions and dates. Better-YT writes them; it never reads them back as
 * the source of truth (info.json and the database are).
 */

function xml(text) {
  return String(text ?? "")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function tag(name, value) {
  if (value === undefined || value === null || value === "") return null;
  return `  <${name}>${xml(value)}</${name}>`;
}

function doc(root, lines) {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    `<${root}>`,
    ...lines.filter(Boolean),
    `</${root}>`,
    "",
  ].join("\n");
}

/** "20260312" → "2026-03-12" */
function isoDate(uploadDate) {
  const m = /^(\d{4})(\d{2})(\d{2})$/.exec(String(uploadDate || ""));
  return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
}

function tvshowNfo({ title, plot, channelId, url }) {
  return doc("tvshow", [
    tag("title", title),
    tag("plot", plot),
    tag("studio", "YouTube"),
    channelId ? `  <uniqueid type="youtube" default="true">${xml(channelId)}</uniqueid>` : null,
    tag("url", url),
  ]);
}

function episodeNfo({ title, showTitle, plot, season, episode, uploadDate, durationSeconds, id, url }) {
  const aired = isoDate(uploadDate);
  return doc("episodedetails", [
    tag("title", title),
    tag("showtitle", showTitle),
    tag("season", season),
    tag("episode", episode),
    tag("aired", aired),
    tag("premiered", aired),
    tag("plot", plot),
    durationSeconds ? tag("runtime", Math.max(1, Math.round(durationSeconds / 60))) : null,
    id ? `  <uniqueid type="youtube" default="true">${xml(id)}</uniqueid>` : null,
    tag("url", url),
  ]);
}

module.exports = { xml, tvshowNfo, episodeNfo, isoDate };
