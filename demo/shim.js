/* Better-YT demo: runs the real app in the browser with no server.
 * The videos are mock-ups: each is its thumbnail as a still, silent picture at the
 * video's real length, so the player works without showing any footage.
 *
 * The app's requests to /api/ are answered here from demo data (fixtures.json),
 * and what you change is kept in this browser's localStorage. /media/ links point
 * at the small files in demo-media/. The site can live under a sub-path (such as
 * /Better-YT/ on GitHub Pages): links are prefixed with it and the app sees paths
 * without it. build.mjs puts the base path in BYT_BASE and loads this before the app. */
(() => {
  "use strict";
  const BASE = window.BYT_BASE || "";
  const KEY = "better-yt-demo-v1";
  const NOT_HERE = "That needs a real Better-YT server, so it’s turned off in this demo.";

  // ---- paths: the app sees "/watch/…", the address bar shows BASE + "/watch/…" ----
  const strip = (p) => (BASE && (p === BASE || p.startsWith(`${BASE}/`)) ? p.slice(BASE.length) || "/" : p);
  window.__byt = { get path() { return strip(location.pathname); } };
  const prefix = (url) => {
    if (typeof url !== "string" || !url.startsWith("/") || url.startsWith("//")) return url;
    if (url.startsWith("/media/")) return media(url);
    return BASE && !url.startsWith(`${BASE}/`) ? BASE + url : url;
  };
  for (const name of ["pushState", "replaceState"]) {
    const orig = History.prototype[name];
    History.prototype[name] = function (state, title, url) { return orig.call(this, state, title, url == null ? url : prefix(String(url))); };
  }
  const setAttr = Element.prototype.setAttribute;
  Element.prototype.setAttribute = function (name, value) {
    return setAttr.call(this, name, (name === "href" || name === "src" || name === "poster") ? prefix(String(value)) : value);
  };
  for (const [proto, prop] of [[HTMLImageElement.prototype, "src"], [HTMLMediaElement.prototype, "src"], [HTMLAnchorElement.prototype, "href"], [HTMLVideoElement.prototype, "poster"]]) {
    const d = Object.getOwnPropertyDescriptor(proto, prop);
    Object.defineProperty(proto, prop, { ...d, set(v) { d.set.call(this, prefix(String(v))); } });
  }

  let F = null; // fixtures
  const have = new Set(); // files in demo-media
  function media(url) {
    const [path] = url.split("?");
    const m = path.match(/^\/media\/([a-z-]+)\/(.+)$/);
    if (!m) return url;
    const [, kind, rest] = m;
    const file = (f) => `${BASE}/demo-media/${f}`;
    if (kind === "thumb") return have.has(`thumb/${rest}.jpg`) ? file(`thumb/${rest}.jpg`) : `https://i.ytimg.com/vi/${rest}/mqdefault.jpg`;
    if (kind === "yt-thumb") return `https://i.ytimg.com/vi/${rest}/mqdefault.jpg`;
    if (kind === "video") return file(`video/${rest}.mp4`);
    if (kind === "channel") return ""; // no channel images in the demo: the app shows initials
    if (kind === "clip") { const [what, id] = rest.split("/"); const own = S?.clips.find((c) => c.id === id); return own?.from ? media(`/media/${what === "video" ? "video" : "thumb"}/${own.from}`) : file(`clip/${id}.${what === "video" ? "mp4" : "jpg"}`); }
    return url;
  }

  // ---- state: what the visitor changed, on top of the fixtures ----
  let S = null;
  const fresh = () => ({
    library: [...F.library],
    lists: structuredClone(F.lists),
    nextList: 100,
    progress: Object.fromEntries(Object.entries(F.progress).map(([id, p], i) => [id, { ...p, at: Date.now() - i * 3600e3 }])),
    subs: structuredClone(F.subscriptions),
    topics: structuredClone(F.topics),
    nextTopic: 100,
    blocked: [],
    notInterested: [],
    prefs: structuredClone(F.preferences),
    clips: structuredClone(F.clips),
    keep: {},
    settings: structuredClone(F.get["/api/settings"].settings),
    name: F.status.account.name,
    bellSeen: false,
    extra: {}, // videos the visitor added to lists from somewhere we don't list
  });
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(S)); } catch { /* full or blocked: keep it in memory */ } };
  function load() {
    try { S = JSON.parse(localStorage.getItem(KEY)); } catch { S = null; }
    if (!S || !S.lists) S = fresh();
  }

  // ---- videos as the app shows them ----
  const info = (id) => F.videos[id] || S.extra[id];
  const inLib = (id) => S.library.includes(id);
  const card = (id) => {
    const v = info(id);
    return v && { ...v, inLibrary: inLib(id), queue: null, progress: S.progress[id] || null };
  };
  const cards = (ids) => ids.map(card).filter(Boolean);
  const blockedCh = () => new Set(S.blocked.map((c) => c.id));
  const listOf = (key) => (key === "later" || key === "liked" || key === "saved" ? S.lists[key] : S.lists.playlists.find((l) => String(l.id) === String(key))?.items);
  const NAMES = { later: "Watch later", liked: "Liked", saved: "Saved" };
  const listInfo = (key) => {
    const pl = S.lists.playlists.find((l) => String(l.id) === String(key));
    const items = listOf(key);
    return { id: pl ? pl.id : key, kind: pl ? "playlist" : key, name: pl ? pl.name : NAMES[key], sourceId: null, count: items.length, thumb: items[0] ? card(items[0])?.thumb : null };
  };
  const remember = (v) => { if (v && v.id && !F.videos[v.id]) S.extra[v.id] = { id: v.id, title: v.title, duration: v.duration, channel: v.channel, channelId: v.channelId, thumb: v.thumb }; };
  const channelInfo = (id) => {
    const c = F.channels[id];
    if (!c) return null;
    const sub = S.subs.find((s) => s.id === id);
    return { ...c.channel, subscribed: Boolean(sub), mode: sub?.mode || "none", keepRule: S.keep[id] ?? null };
  };
  const feed = () => {
    const subs = new Set(S.subs.map((s) => s.id));
    const ids = F.feed.filter((id) => subs.has(info(id)?.channelId));
    for (const s of S.subs) if (!ids.some((id) => info(id)?.channelId === s.id)) ids.push(...(F.channels[s.id]?.listed || []).slice(0, 20));
    return ids;
  };
  const recs = () => {
    if (!S.prefs.recommendations) return [];
    const topicOn = new Map(S.topics.map((t) => [t.id, t.on]));
    const blocked = blockedCh();
    return F.recs.filter((r) => !S.notInterested.includes(r.id) && !blocked.has(info(r.id)?.channelId) && (!r.via || topicOn.get(r.via.id)))
      .map((r) => ({ ...card(r.id), reason: r.reason, via: r.via, recommended: true }));
  };

  // ---- the fake API ----
  const routes = [];
  const on = (method, pattern, fn) => routes.push([method, new RegExp(`^${pattern.replace(/:\w+/g, "([^/]+)")}$`), fn]);
  class Fail extends Error { constructor(status, msg) { super(msg); this.status = status; } }
  const no = () => { throw new Fail(400, NOT_HERE); };

  on("GET", "/api/status", () => ({ ...F.status, account: { ...F.status.account, name: S.name } }));
  on("GET", "/api/me", () => ({ account: { ...F.status.account, name: S.name } }));
  on("PUT", "/api/me", (b) => { if (!String(b.name || "").trim()) throw new Fail(400, "Enter a name."); S.name = String(b.name).trim().slice(0, 60); return { account: { ...F.status.account, name: S.name } }; });
  on("GET", "/api/preferences", () => ({ preferences: S.prefs }));
  on("PUT", "/api/preferences", (b) => { Object.assign(S.prefs, b); return { preferences: S.prefs }; });

  on("GET", "/api/library", () => ({ videos: cards(S.library) }));
  on("GET", "/api/videos", () => ({ videos: cards(S.library) }));
  on("GET", "/api/search", (b, q) => {
    const words = (q.get("q") || "").toLowerCase().split(/\s+/).filter(Boolean);
    const pool = q.get("where") === "youtube" ? Object.keys(F.videos) : S.library;
    const hit = (id) => { const v = info(id); const t = `${v.title} ${v.channel}`.toLowerCase(); return words.every((w) => t.includes(w)); };
    return { results: cards(pool.filter(hit)).slice(0, 60) };
  });

  on("GET", "/api/recommendations", () => ({ videos: recs(), refreshing: false, inAll: 8, off: !S.prefs.recommendations || undefined }));
  on("POST", "/api/recommendations/:id/not-interested", (b, q, id) => {
    S.notInterested = S.notInterested.filter((x) => x !== id);
    if (!b.undo) S.notInterested.push(id);
    return {};
  });
  on("GET", "/api/recommendations/blocked", () => ({ channels: S.blocked }));
  on("POST", "/api/recommendations/blocked", (b) => {
    let ch = b.channelId ? { id: b.channelId, name: b.name || b.channelId } : null;
    if (!ch) {
      const text = String(b.text || "").trim().toLowerCase().replace(/^@/, "");
      const v = Object.values(F.videos).find((x) => x.channel?.toLowerCase() === text || x.channelId?.toLowerCase() === text);
      if (!v) throw new Fail(400, "No channel by that name in the demo. Try “Blender” or “NASA”.");
      ch = { id: v.channelId, name: v.channel };
    }
    if (!S.blocked.some((c) => c.id === ch.id)) S.blocked.push(ch);
    return { channel: ch };
  });
  on("DELETE", "/api/recommendations/blocked/:id", (b, q, id) => { S.blocked = S.blocked.filter((c) => c.id !== decodeURIComponent(id)); return {}; });
  on("GET", "/api/recommendations/settings", () => F.get["/api/recommendations/settings"]);

  on("GET", "/api/topics", () => ({ topics: S.topics, searchable: true }));
  on("POST", "/api/topics", (b) => {
    const name = String(b.name || "").trim();
    if (!name) throw new Fail(400, "Type a topic.");
    if (S.topics.some((t) => t.name.toLowerCase() === name.toLowerCase() && t.kind === b.kind)) throw new Fail(400, "You already have that one.");
    const topic = { id: S.nextTopic++, name: name.slice(0, 60), kind: b.kind === "tab" ? "tab" : "general", origin: "manual", on: true, ready: true };
    S.topics.push(topic);
    return { topic };
  });
  on("PUT", "/api/topics/:id", (b, q, id) => { const t = S.topics.find((x) => String(x.id) === id); if (!t) throw new Fail(404, "No such topic."); if ("on" in b) t.on = Boolean(b.on); return { topic: t }; });
  on("DELETE", "/api/topics/:id", (b, q, id) => { S.topics = S.topics.filter((x) => String(x.id) !== id); return {}; });
  on("GET", "/api/topics/:id/videos", (b, q, id) => {
    const t = S.topics.find((x) => String(x.id) === id);
    if (!t) throw new Fail(404, "No such topic.");
    const words = t.name.toLowerCase().split(/\s+/).filter((w) => w.length > 2);
    const blocked = blockedCh();
    const pool = Object.keys(F.videos).filter((x) => !S.notInterested.includes(x) && !blocked.has(info(x).channelId));
    const match = pool.filter((x) => { const s = `${info(x).title} ${info(x).channel}`.toLowerCase(); return words.some((w) => s.includes(w)); });
    const rest = pool.filter((x) => !match.includes(x) && !inLib(x));
    return { topic: { id: t.id, name: t.name }, videos: [...match, ...rest].slice(0, 30).map((x) => ({ ...card(x), recommended: true, reason: null })) };
  });

  on("GET", "/api/subscriptions", () => ({ channels: S.subs, feed: cards(feed()) }));
  on("POST", "/api/subscriptions", (b) => {
    const c = channelInfo(String(b.channel || ""));
    if (!c) no();
    if (!S.subs.some((s) => s.id === c.id)) S.subs.push({ id: c.id, name: c.name, mode: b.mode || "new", notify: true, avatar: c.avatar });
    return { channel: channelInfo(c.id) };
  });
  on("DELETE", "/api/subscriptions/:id", (b, q, id) => { S.subs = S.subs.filter((s) => s.id !== id); return {}; });
  on("PUT", "/api/subscriptions/:id", (b, q, id) => { const s = S.subs.find((x) => x.id === id); if (s) s.mode = b.mode; return {}; });
  on("PUT", "/api/subscriptions/:id/notify", (b, q, id) => { const s = S.subs.find((x) => x.id === id); if (s) s.notify = Boolean(b.notify); return {}; });
  on("GET", "/api/bell", () => {
    const items = cards(feed().slice(0, 8)).map((v, i) => ({ ...v, at: Date.now() - (i + 1) * 5 * 3600e3, unread: !S.bellSeen && i < 3 }));
    return { items, unread: S.bellSeen ? 0 : Math.min(3, items.length) };
  });
  on("POST", "/api/bell/seen", () => { S.bellSeen = true; return {}; });

  const PAGE = 60;
  on("GET", "/api/channels/:id", (b, q, id) => {
    const c = F.channels[id];
    if (!c) throw new Fail(404, "That channel isn’t in the demo.");
    const listed = c.listed.filter((x) => !inLib(x));
    return { channel: channelInfo(id), saved: cards(S.library.filter((x) => info(x).channelId === id)), listed: cards(listed.slice(0, PAGE)), total: c.total, indexed: true, more: listed.length > PAGE };
  });
  on("GET", "/api/channels/:id/videos", (b, q, id) => {
    const c = F.channels[id];
    const listed = (c?.listed || []).filter((x) => !inLib(x));
    const from = Number(q.get("offset")) || 0;
    return { videos: cards(listed.slice(from, from + PAGE)), total: c?.total || 0, indexed: true, more: listed.length > from + PAGE };
  });
  on("GET", "/api/channels/:id/search", (b, q, id) => {
    const words = (q.get("q") || "").toLowerCase().split(/\s+/).filter(Boolean);
    const ids = Object.keys(F.videos).filter((x) => info(x).channelId === id && words.every((w) => info(x).title.toLowerCase().includes(w)));
    return { videos: cards(ids), results: cards(ids) };
  });
  on("POST", "/api/channels/:id/refresh", () => ({ fresh: 0 }));
  on("PUT", "/api/channels/:id/keep", (b, q, id) => { S.keep[id] = b.rule || null; return { channel: channelInfo(id), rule: S.keep[id] }; });

  on("GET", "/api/watch/:id", (b, q, id) => {
    const v = info(id);
    if (!v) throw new Fail(404, "That video isn’t in the demo.");
    const p = S.progress[id];
    const c = channelInfo(v.channelId);
    return {
      video: { description: "", ...v, inLibrary: inLib(id), storage: inLib(id) ? "keep" : null, queue: null },
      progress: p || null,
      upNext: cards(S.library.filter((x) => x !== id)).slice(0, 12),
      channel: c || { id: v.channelId, name: v.channel },
    };
  });
  on("GET", "/api/videos/:id", (b, q, id) => { const v = info(id); if (!v) throw new Fail(404, "That video isn’t in the demo."); return { video: { ...v, storage: inLib(id) ? "keep" : null } }; });
  on("GET", "/api/videos/:id/preview", (b, q, id) => { const v = info(id); if (!v) throw new Fail(404, "That video isn’t in the demo."); return { video: { description: "", ...v, ...(F.votes[id] || {}) } }; });
  on("GET", "/api/videos/:id/saved", (b, q, id) => ({ later: S.lists.later.includes(id), liked: S.lists.liked.includes(id), saved: S.lists.saved.includes(id), playlists: S.lists.playlists.filter((l) => l.items.includes(id)).map((l) => l.id) }));
  on("GET", "/api/videos/:id/segments", (b, q, id) => ({ segments: F.segments[id] || [] }));
  on("GET", "/api/videos/:id/votes", (b, q, id) => F.votes[id] || { views: null, likes: null, dislikes: null });
  on("GET", "/api/videos/:id/comments", () => ({ total: 0, threads: [], more: false, saved: false, fetched: false }));
  on("POST", "/api/videos/:id/comments/fetch", no);
  on("POST", "/api/videos/:id/progress", (b, q, id) => {
    const done = b.duration > 0 && b.position / b.duration > 0.95;
    S.progress[id] = { position: b.position, duration: b.duration, completed: done ? 1 : 0, at: Date.now() };
    return {};
  });
  on("GET", "/api/stream/:id", () => ({ available: false }));
  on("DELETE", "/api/videos/:id", (b, q, id) => {
    const lists = [["Liked", S.lists.liked], ["Watch later", S.lists.later], ["Saved", S.lists.saved], ...S.lists.playlists.map((l) => [l.name, l.items])].filter(([, items]) => items.includes(id));
    if (lists.length && q.get("saved") !== "delete") throw new Fail(409, `Someone has this video in ${lists.map(([n]) => n).join(", ")}.`);
    S.library = S.library.filter((x) => x !== id);
    return {};
  });

  on("GET", "/api/lists", () => ({ lists: S.lists.playlists.map((l) => listInfo(l.id)) }));
  on("POST", "/api/lists", (b) => {
    const name = String(b.name || "").trim();
    if (!name) throw new Fail(400, "Give the playlist a name.");
    (b.items || []).forEach(remember);
    const l = { id: S.nextList++, name: name.slice(0, 100), items: [...new Set((b.items || []).map((v) => v.id))] };
    S.lists.playlists.unshift(l);
    return { list: listInfo(l.id) };
  });
  on("POST", "/api/lists/import", no);
  on("GET", "/api/lists/:key", (b, q, key) => { if (!listOf(key)) throw new Fail(404, "No such list."); return { list: listInfo(key), items: cards(listOf(key)) }; });
  on("PUT", "/api/lists/:key", (b, q, key) => { const l = S.lists.playlists.find((x) => String(x.id) === key); if (!l) throw new Fail(404, "No such list."); if (String(b.name || "").trim()) l.name = String(b.name).trim(); return { list: listInfo(key) }; });
  on("DELETE", "/api/lists/:key", (b, q, key) => { S.lists.playlists = S.lists.playlists.filter((x) => String(x.id) !== key); return {}; });
  on("POST", "/api/lists/:key/items", (b, q, key) => {
    const items = listOf(key);
    if (!items) throw new Fail(404, "No such list.");
    remember(b);
    if (!items.includes(b.id)) key === "liked" ? items.push(b.id) : items.unshift(b.id);
    return { queued: false };
  });
  on("DELETE", "/api/lists/:key/items/:video", (b, q, key, video) => { const items = listOf(key); if (items) items.splice(0, items.length, ...items.filter((x) => x !== video)); return {}; });
  on("POST", "/api/lists/:key/order", (b, q, key) => { const items = listOf(key); if (items) items.splice(0, items.length, ...b.ids.filter((x) => items.includes(x))); return {}; });

  on("GET", "/api/clips", (b, q) => ({ clips: S.clips.filter((c) => !q.get("channel") || c.channelId === q.get("channel")), maxSeconds: F.get["/api/clips/limits"].maxSeconds }));
  on("GET", "/api/clips/limits", () => F.get["/api/clips/limits"]);
  on("PUT", "/api/clips/settings", (b) => ({ maxSeconds: b.maxSeconds }));
  on("POST", "/api/clips", (b) => {
    const v = info(b.videoId);
    if (!v) throw new Fail(404, "That video isn’t in the demo.");
    const title = String(b.title || "").trim() || `${v.title} clip`;
    const id = `clip-${crypto.getRandomValues(new Uint32Array(1))[0].toString(16).padStart(8, "0")}`;
    const clip = { id, videoId: v.id, title, sourceTitle: v.title, start: b.start, end: b.end, duration: Math.round(b.end - b.start), status: "done", error: null, channel: v.channel, channelId: v.channelId, creator: S.name, createdAt: Date.now(), sizeBytes: 0, mine: true, sourceInLibrary: inLib(v.id), thumb: `/media/clip/thumb/${id}`, src: `/media/clip/video/${id}`, from: v.id };
    S.clips.unshift(clip);
    return { clip };
  });
  on("GET", "/api/clips/:id", (b, q, id) => { const clip = S.clips.find((c) => c.id === id); if (!clip) throw new Fail(404, "No such clip."); return { clip }; });
  on("DELETE", "/api/clips/:id", (b, q, id) => { S.clips = S.clips.filter((c) => c.id !== id); return {}; });

  on("GET", "/api/downloads/summary", () => ({ active: false, waiting: 0, failed: 0 }));
  on("GET", "/api/downloads", () => ({ ...F.downloads, history: F.downloads.history.filter((x) => x.status === "done") }));
  on("GET", "/api/settings", () => ({ settings: { ...S.settings, system: { ...S.settings.system, version: F.status.version, ytdlp: "2026.12.20" } } }));
  on("PUT", "/api/settings", (b) => { Object.assign(S.settings, b); return { settings: S.settings }; });
  on("POST", "/api/auth/sign-out", () => { throw new Fail(400, "You can’t sign out of the demo."); });
  // Server settings pages show what a real server answered; changing them is turned off.
  for (const k of ["/api/users", "/api/cleanup", "/api/backups", "/api/import", "/api/sso", "/api/updates", "/api/ytdlp", "/api/cookies", "/api/invidious", "/api/me/sign-in"]) on("GET", k, () => F.get[k]);

  // Things a demo can't do: they answer that they're turned off. test/demo.test.js
  // fails when the app makes a request that's neither answered above nor listed here.
  for (const r of [
    "POST /api/auth/sign-in", "POST /api/auth/recover", "POST /api/setup/code", "POST /api/setup/checks", "POST /api/setup/complete",
    "POST /api/links/resolve", "POST /api/watch/:id/fetch", "POST /api/clips/:id/retry",
    "POST /api/downloads", "DELETE /api/downloads/:id", "POST /api/downloads/:id/cancel", "POST /api/downloads/:id/retry",
    "POST /api/downloads/clear", "POST /api/downloads/reorder", "POST /api/downloads/retry-failed", "PUT /api/downloads/settings",
    "GET /api/me/export", "POST /api/me/import", "POST /api/me/password", "POST /api/me/recovery-key", "DELETE /api/me/sso",
    "POST /api/users", "PUT /api/users/:id", "DELETE /api/users/:id", "POST /api/users/:id/link", "DELETE /api/users/:id/sso",
    "POST /api/import/scan", "POST /api/import/run", "POST /api/import/retry", "POST /api/import/clear", "PUT /api/import/:id",
    "POST /api/import/:id/skip", "POST /api/import/:id/unskip",
    "POST /api/cleanup/run", "POST /api/cleanup/:id/keep", "POST /api/cleanup/:id/delete", "POST /api/settings/delete-comments",
    "POST /api/backups", "DELETE /api/backups/:name", "POST /api/export", "POST /api/export/restore",
    "PUT /api/sso", "PUT /api/cookies", "DELETE /api/cookies", "PUT /api/invidious", "POST /api/invidious/test",
    "POST /api/updates/check", "POST /api/updates/apply", "DELETE /api/updates/apply", "PUT /api/updates/settings",
    "POST /api/ytdlp/update", "PUT /api/ytdlp/settings",
  ]) { const [m, p] = r.split(" "); on(m, p, no); }

  // For test/demo.test.js: whether the demo answers a request itself.
  window.__bytDemo = { handles: (method, path) => routes.some(([m, re]) => m === method && re.test(path)) };

  async function answer(method, url, body) {
    const u = new URL(url, location.origin);
    for (const [m, re, fn] of routes) {
      const hit = m === method && re.exec(u.pathname);
      if (!hit) continue;
      const data = await fn(body || {}, u.searchParams, ...hit.slice(1).map(decodeURIComponent));
      if (method !== "GET") save();
      return [200, data ?? {}];
    }
    // Anything else changes the server (downloads, imports, backups, users…).
    return method === "GET" ? [404, { error: "That isn’t part of the demo." }] : [400, { error: NOT_HERE }];
  }

  const ready = (async () => {
    const [fx, files] = await Promise.all([
      fetch(`${BASE}/demo-media/fixtures.json`).then((r) => r.json()),
      fetch(`${BASE}/demo-media/files.json`).then((r) => r.json()),
    ]);
    F = fx;
    files.forEach((f) => have.add(f));
    load();
  })();

  const realFetch = window.fetch.bind(window);
  window.fetch = async (input, init = {}) => {
    const url = typeof input === "string" ? input : input.url;
    const path = new URL(url, location.origin).pathname;
    if (!strip(path).startsWith("/api/")) return realFetch(input, init);
    await ready;
    let status, data;
    try {
      [status, data] = await answer((init.method || "GET").toUpperCase(), strip(path) + new URL(url, location.origin).search, init.body ? JSON.parse(init.body) : null);
    } catch (err) {
      [status, data] = [err.status || 500, { error: err.message }];
    }
    await new Promise((r) => setTimeout(r, 60)); // a server takes a moment
    // Media links in answers point at the demo files (some end up in CSS, out of reach of the patches above).
    const body = JSON.stringify(data, (k, v) => (typeof v === "string" && v.startsWith("/media/") ? media(v) : v));
    return new Response(body, { status, headers: { "content-type": "application/json" } });
  };

  // ---- a label on every video that plays: they're stills, not footage ----
  document.addEventListener("play", (e) => {
    const video = e.target;
    if (!(video instanceof HTMLVideoElement) || video.classList.contains("hero-video")) return;
    const box = video.closest(".pl") || video.parentElement;
    if (!box || box.querySelector(".byt-demo-video")) return;
    const label = document.createElement("div");
    label.className = "byt-demo-video";
    label.setAttribute("role", "note");
    const span = (className, textContent) => Object.assign(document.createElement("span"), { className, textContent });
    label.append(Object.assign(document.createElement("b"), { textContent: "Demo video" }),
      span("byt-long", " · just a still picture, so nothing moves or plays sound. This is how the demo works, not a bug. Better-YT plays your real downloaded videos."),
      span("byt-short", " · a still picture on purpose, not a bug."));
    box.append(label);
  }, true);

  // ---- the demo badge ----
  addEventListener("DOMContentLoaded", () => {
    const css = document.createElement("style");
    css.textContent = `.byt-demo{position:fixed;right:12px;bottom:12px;z-index:9999;display:flex;gap:10px;align-items:center;padding:8px 12px;border-radius:999px;background:#2a241c;color:#e9e2d6;border:1px solid #4a4033;font:13px/1.2 system-ui,sans-serif;box-shadow:0 4px 18px #0006}
.byt-demo a,.byt-demo button{color:#f0a57c;background:none;border:0;padding:0;font:inherit;cursor:pointer;text-decoration:underline}
.byt-demo b{color:#d97a4e}
.byt-demo button[aria-label]{text-decoration:none;font-size:16px;color:#a99d8c}
.byt-demo{white-space:nowrap}
.byt-demo-video{position:absolute;top:12px;left:12px;right:12px;max-width:560px;z-index:5;padding:8px 12px;border-radius:10px;background:#16130ee6;color:#e9e2d6;border:1px solid #4a4033;font:13px/1.4 system-ui,sans-serif;pointer-events:none}
.byt-demo-video b{color:#d97a4e}
.byt-demo-video .byt-short{display:none}
@media (max-width:640px){.byt-demo-video{font-size:12px;top:8px;left:8px;right:auto;padding:5px 10px}.byt-demo-video .byt-long{display:none}.byt-demo-video .byt-short{display:inline}}
@media (max-width:640px){.byt-demo .byt-note{display:none}}`;
    const bar = document.createElement("div");
    bar.className = "byt-demo";
    bar.setAttribute("role", "note");
    const reset = document.createElement("button");
    reset.textContent = "Reset";
    reset.title = "Undo everything you changed in the demo";
    reset.addEventListener("click", () => { localStorage.removeItem(KEY); location.href = `${BASE}/`; });
    const repo = document.createElement("a");
    repo.href = "https://github.com/PrestonMcintire/Better-YT";
    repo.textContent = "Get Better-YT";
    const text = document.createElement("span");
    text.append(Object.assign(document.createElement("b"), { textContent: "Demo" }), Object.assign(document.createElement("span"), { className: "byt-note", textContent: " · changes stay in this browser" }));
    const hide = document.createElement("button");
    hide.textContent = "×";
    hide.setAttribute("aria-label", "Hide the demo note");
    hide.addEventListener("click", () => { bar.remove(); sessionStorage.setItem(`${KEY}-hidden`, "1"); });
    const credits = document.createElement("a");
    credits.href = "https://github.com/PrestonMcintire/Better-YT/tree/main/demo#credits";
    credits.textContent = "Credits";
    credits.className = "byt-note";
    bar.append(text, reset, repo, credits, hide);
    if (sessionStorage.getItem(`${KEY}-hidden`)) return;
    document.head.append(css);
    document.body.append(bar);
  });
})();
