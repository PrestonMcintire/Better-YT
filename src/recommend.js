/**
 * Recommendations: private, worked out on this server from what each person
 * does here. No AI and no YouTube account: one weighted sum per video.
 *
 *   candidates  videos on the server nobody has watched yet; recent uploads
 *               listed for any channel the server knows; and a few YouTube
 *               searches built from the words in what you watch and like
 *               (refreshed in the background every 4 hours)
 *   signals     channels you finish videos from (fading over a month),
 *               subscriptions, likes, words in titles you enjoyed, newness;
 *               against: videos shown several times but never opened,
 *               "Not interested", channels you give up on early
 *   diversity   at most two per channel and four per topic, one slot for a channel you don't
 *               know yet, and a slightly shuffled tail so Home isn't the same
 *               every visit
 *
 * Nothing about what you watch leaves the server except those search words.
 * People can also follow topics ("Sirens"): each is a YouTube search whose
 * results are suggested with a strong boost, and has its own tab on Home.
 * Each person chooses the sources (subscriptions, channels watched, topics,
 * this server); admins can turn recommendations or topic searches off for all.
 */
const ytdlp = require("./ytdlp");
const { createPreferences } = require("./people");
const H = require("./http");
const { VIDEO_ID } = require("./lib/links");

const DAY = 24 * 60 * 60 * 1000;
const HALF_LIFE_DAYS = 30;
const DISCOVER_EVERY_MS = 4 * 60 * 60 * 1000;
const PER_CHANNEL = 2;
const PER_TOPIC = 4;
const MAX_TOPICS = 30;
const TOPIC_RESULTS = 40;
const W = { followed: 0.9, affinity: 1.0, subscription: 0.6, like: 0.5, interest: 0.8, fresh: 0.3, ready: 0.15, ignored: 0.35, notInterested: 0.9 };
const AMOUNTS = { none: 0, few: 4, some: 8, many: 16 };

const STOP = new Set(("a an the and or of in on to for with my at is it by from new this that how what why you your our are was be its not " +
  "video videos official full hd 4k live part episode ep vs feat ft just about into out up best first").split(" "));

function words(title) {
  return [...new Set(String(title || "").toLowerCase()
    .replace(/[([{][^)\]}]{0,40}[)\]}]/g, " ")
    .split(/[^\p{L}\p{N}']+/u)
    .filter((w) => w.length >= 3 && !STOP.has(w) && !/^\d+$/.test(w)))];
}
const saturate = (v, half) => (v > 0 ? v / (v + half) : 0);

function createRecommender({ db, config, cache, library, settings, log }) {
  const prefs = createPreferences(db);
  const q = {
    watched: db.prepare(`SELECT p.video_id, p.position, p.duration, p.completed, p.updated_at,
        COALESCE(v.channel_id, (SELECT cv.channel_id FROM channel_videos cv WHERE cv.video_id = p.video_id LIMIT 1)) AS channel_id,
        COALESCE(v.title, (SELECT cv.title FROM channel_videos cv WHERE cv.video_id = p.video_id LIMIT 1)) AS title
      FROM watch_progress p LEFT JOIN videos v ON v.id = p.video_id WHERE p.account_id = ?`),
    liked: db.prepare(`SELECT i.video_id, i.title, i.channel_id FROM list_items i JOIN lists l ON l.id = i.list_id WHERE l.account_id = ? AND l.kind = 'liked'`),
    subs: db.prepare("SELECT channel_id FROM subscriptions WHERE account_id = ?"),
    hasListing: db.prepare("SELECT 1 FROM channel_videos WHERE channel_id = ? LIMIT 1"),
    feedback: db.prepare("SELECT video_id, channel_id, shown, opened, hidden FROM rec_seen WHERE account_id = ?"),
    library: db.prepare(`SELECT v.id, v.title, v.duration, v.upload_date, v.added_at, v.thumb IS NOT NULL AS has_thumb, c.id AS channel_id, c.name AS channel
      FROM videos v JOIN channels c ON c.id = v.channel_id`),
    listed: db.prepare(`SELECT id, title, duration, first_seen, channel_id, channel FROM (
        SELECT cv.video_id AS id, cv.title, cv.duration, cv.first_seen, c.id AS channel_id, c.name AS channel,
          ROW_NUMBER() OVER (PARTITION BY cv.channel_id ORDER BY cv.list_order) AS n
        FROM channel_videos cv JOIN channels c ON c.id = cv.channel_id)
      WHERE n <= 30`),
    show: db.prepare(`INSERT INTO rec_seen (account_id, video_id, channel_id, shown, last_shown) VALUES (?, ?, ?, 1, ?)
      ON CONFLICT DO UPDATE SET shown = shown + 1, last_shown = excluded.last_shown WHERE last_shown IS NULL OR last_shown < ?`),
    open: db.prepare(`INSERT INTO rec_seen (account_id, video_id, opened) VALUES (?, ?, 1) ON CONFLICT DO UPDATE SET opened = 1`),
    hide: db.prepare(`INSERT INTO rec_seen (account_id, video_id, channel_id, hidden) VALUES (?, ?, ?, 1) ON CONFLICT DO UPDATE SET hidden = 1, channel_id = COALESCE(excluded.channel_id, channel_id)`),
    unhide: db.prepare("UPDATE rec_seen SET hidden = 0 WHERE account_id = ? AND video_id = ?"),
    topics: db.prepare("SELECT id, name, created_at FROM topics WHERE account_id = ? ORDER BY created_at"),
    topic: db.prepare("SELECT id, name FROM topics WHERE id = ? AND account_id = ?"),
    addTopic: db.prepare("INSERT INTO topics (account_id, name, created_at) VALUES (?, ?, ?) ON CONFLICT DO NOTHING"),
    topicByName: db.prepare("SELECT id, name FROM topics WHERE account_id = ? AND name = ? COLLATE NOCASE"),
    dropTopic: db.prepare("DELETE FROM topics WHERE id = ? AND account_id = ?"),
  };

  // ---- topics people follow: each is a YouTube search, kept for 4 hours and shared ----

  const topicKey = (name) => `recs:topic:${name.toLowerCase()}`;
  const topicSearches = new Map();
  const topicsAllowed = () => settings.get("recsTopics", true) && settings.get("recsEnabled", true);
  /** The search results for a topic, searching YouTube if they're missing or old. */
  function searchTopic(name, { force = false } = {}) {
    const cached = cache.get(topicKey(name), DISCOVER_EVERY_MS);
    if (cached && !force) return Promise.resolve(cached.videos);
    const k = name.toLowerCase();
    if (!topicSearches.has(k)) {
      topicSearches.set(k, ytdlp.search(config, name, { limit: TOPIC_RESULTS })
        .then((videos) => { cache.set(topicKey(name), { videos, at: Date.now() }); return videos; })
        .finally(() => topicSearches.delete(k)));
    }
    return topicSearches.get(k);
  }
  /** Old results, whatever their age (used while a fresh search runs). */
  const topicResults = (name) => cache.get(topicKey(name), 7 * DAY)?.videos || [];
  function refreshTopics(accountId) {
    if (!topicsAllowed()) return false;
    let started = false;
    for (const t of q.topics.all(accountId)) {
      if (cache.get(topicKey(t.name), DISCOVER_EVERY_MS) || topicSearches.has(t.name.toLowerCase())) continue;
      started = true;
      searchTopic(t.name).catch((err) => log(`[topics] “${t.name}”: ${err.message}`));
    }
    return started;
  }
  /** "Sirens" also matches "siren" in a title. */
  const topicMatcher = (name) => {
    const stem = name.toLowerCase().replace(/(es|s)$/, "");
    return (title) => String(title || "").toLowerCase().includes(stem.length >= 3 ? stem : name.toLowerCase());
  };

  /** Everything known about one person's taste, from this server only. */
  function signals(accountId, now = Date.now()) {
    const affinity = new Map();
    const terms = new Map();
    const seen = new Set();
    const add = (map, k, v) => k && map.set(k, (map.get(k) || 0) + v);
    for (const w of q.watched.all(accountId)) {
      seen.add(w.video_id);
      const frac = w.duration > 0 ? w.position / w.duration : 0;
      const weight = w.completed ? 1 : frac >= 0.5 ? 0.6 : frac < 0.15 && w.position < 90 ? -0.25 : 0.3;
      const fade = 0.5 ** ((now - w.updated_at) / DAY / HALF_LIFE_DAYS);
      add(affinity, w.channel_id, weight * fade);
      if (weight > 0) for (const t of words(w.title)) add(terms, t, weight * fade);
    }
    const recent = q.watched.all(accountId).filter((w) => w.completed && w.title).sort((a, b) => b.updated_at - a.updated_at).map((w) => w.title).slice(0, 3);
    const likes = new Map();
    for (const l of q.liked.all(accountId)) {
      add(likes, l.channel_id, 1);
      for (const t of words(l.title)) add(terms, t, 1);
    }
    const subs = new Set(q.subs.all(accountId).map((r) => r.channel_id));
    const feedback = new Map();
    const tiredOf = new Map();
    for (const f of q.feedback.all(accountId)) {
      feedback.set(f.video_id, f);
      if (f.hidden) add(tiredOf, f.channel_id, 1);
    }
    // A word only counts once it shows up in more than one thing you liked or watched.
    for (const [t, v] of terms) if (v < 1.2) terms.delete(t);
    const followed = topicsAllowed() ? q.topics.all(accountId).map((t) => ({ name: t.name, matches: topicMatcher(t.name) })) : [];
    return { affinity, terms, seen, likes, subs, feedback, tiredOf, recent, followed };
  }

  // ---- candidates ----

  function candidates(accountId) {
    const out = new Map();
    for (const r of q.library.all()) {
      const ud = /^(\d{4})(\d{2})(\d{2})$/.exec(r.upload_date || "");
      out.set(r.id, { id: r.id, title: r.title, duration: r.duration, channelId: r.channel_id, channel: r.channel, inLibrary: true,
        thumb: r.has_thumb ? `/media/thumb/${r.id}` : null, at: ud ? Date.parse(`${ud[1]}-${ud[2]}-${ud[3]}T12:00:00Z`) : r.added_at });
    }
    for (const r of q.listed.all()) {
      if (!out.has(r.id)) out.set(r.id, { id: r.id, title: r.title, duration: r.duration, channelId: r.channel_id, channel: r.channel, inLibrary: false, thumb: `/media/yt-thumb/${r.id}`, at: r.first_seen });
    }
    if (topicsAllowed()) {
      for (const t of q.topics.all(accountId)) {
        for (const r of topicResults(t.name)) {
          if (!out.has(r.id) && VIDEO_ID.test(r.id)) out.set(r.id, { ...r, inLibrary: false, thumb: `/media/yt-thumb/${r.id}`, at: null, found: true, followed: t.name });
        }
      }
    }
    for (const r of cache.get(`recs:found:${accountId}`, 7 * DAY)?.videos || []) {
      if (!out.has(r.id) && VIDEO_ID.test(r.id)) out.set(r.id, { ...r, inLibrary: false, thumb: `/media/yt-thumb/${r.id}`, at: null, found: true });
    }
    return [...out.values()];
  }

  /** YouTube searches from your strongest words, in the background. */
  const searching = new Set();
  function discover(accountId, s, allow) {
    const key = `recs:found:${accountId}`;
    if (searching.has(accountId) || cache.get(key, DISCOVER_EVERY_MS)) return false;
    const top = [...s.terms].sort((a, b) => b[1] - a[1]).map(([t]) => t).slice(0, 6);
    const queries = !allow.topics ? [] : [top.length >= 2 ? `${top[0]} ${top[1]}` : null, top.length >= 4 ? `${top[2]} ${top[3]}` : null].filter(Boolean);
    // Not much history yet: search for things like the last videos you finished.
    for (const title of allow.topics ? s.recent : []) {
      if (queries.length >= 3) break;
      const q = words(title).slice(0, 4).join(" ");
      if (q && !queries.includes(q)) queries.push(q);
    }
    // Recent uploads from the channels you watch most, when the server has no list of them yet.
    const channels = !allow.watched ? [] : [...s.affinity].filter(([id, v]) => v > 0.3 && !s.subs.has(id) && !q.hasListing.get(id))
      .sort((a, b) => b[1] - a[1]).slice(0, 2).map(([id]) => id);
    if (!queries.length && !channels.length) return false;
    searching.add(accountId);
    (async () => {
      const videos = [];
      for (const id of channels) {
        try {
          const list = await ytdlp.listEntries(config, `https://www.youtube.com/channel/${id}/videos`, { limit: 15 });
          const name = list.channel?.name || list.title || "";
          videos.push(...list.entries.map((v) => ({ ...v, channelId: v.channelId || id, channel: v.channel || name })));
        } catch (err) {
          log(`[recs] channel list failed: ${err.message}`);
        }
      }
      for (const query of queries) {
        try {
          videos.push(...(await ytdlp.search(config, query, { limit: 15 })).map((v) => ({ ...v, query })));
        } catch (err) {
          log(`[recs] search failed: ${err.message}`);
        }
      }
      cache.set(key, { videos, at: Date.now() });
    })().finally(() => searching.delete(accountId));
    return true;
  }

  // ---- ranking ----

  function score(c, s, now) {
    const aff = s.affinity.get(c.channelId) || 0;
    const followed = c.followed || s.followed.find((t) => t.matches(c.title))?.name || null;
    const parts = {
      followed: followed ? W.followed : 0,
      affinity: aff > 0 ? W.affinity * saturate(aff, 2) : W.affinity * Math.max(-1, aff / 2),
      subscription: s.subs.has(c.channelId) ? W.subscription : 0,
      like: W.like * saturate(s.likes.get(c.channelId) || 0, 1),
      interest: 0,
      fresh: c.at && now - c.at < 14 * DAY ? W.fresh * (1 - (now - c.at) / (14 * DAY)) : 0,
      ready: c.inLibrary ? W.ready : 0,
    };
    let best = null;
    let interest = 0;
    for (const t of words(c.title)) {
      const v = s.terms.get(t) || 0;
      interest += v;
      if (v && (!best || v > s.terms.get(best))) best = t;
    }
    parts.interest = W.interest * saturate(interest, 3);
    const f = s.feedback.get(c.id);
    const ignored = f && !f.opened && f.shown >= 2 ? W.ignored * (f.shown - 1) : 0;
    const tired = W.notInterested * saturate(s.tiredOf.get(c.channelId) || 0, 1);
    const total = Object.values(parts).reduce((a, b) => a + b, 0) - ignored - tired + Math.random() * 0.05;
    const known = aff !== 0 || s.subs.has(c.channelId) || s.likes.has(c.channelId);
    const lead = Object.entries(parts).filter(([k]) => k !== "ready").sort((a, b) => b[1] - a[1])[0];
    const reason = !lead || lead[1] <= 0.05
      ? (c.found && c.query ? `Like videos you’ve watched` : c.inLibrary ? "On your server" : `New from ${c.channel}`)
      : lead[0] === "followed" ? `Because you follow “${followed}”`
      : lead[0] === "subscription" ? `From ${c.channel}, which you subscribe to`
      : lead[0] === "affinity" || lead[0] === "like" ? `Because you watch ${c.channel}`
      : lead[0] === "interest" ? `Because you watch videos about “${best}”`
      : `New from ${c.channel}`;
    const topic = lead && lead[0] === "followed" ? followed : lead && lead[0] === "interest" && lead[1] > 0.05 ? best : c.query || null;
    return { ...c, score: total, known, reason, topic };
  }

  /** The ranked list for one person. */
  /** What this person (and the server) allow suggestions to come from. */
  function sources(accountId) {
    const p = prefs.get(accountId).recsSources;
    return { ...p, topics: p.topics && settings.get("recsTopics", true) };
  }

  /** A candidate may be shown if any of the places it comes from is allowed. */
  function allowed(c, s, allow) {
    if (c.followed) return true;
    if (allow.server && (c.inLibrary || !c.found)) return true;
    if (allow.subscribed && s.subs.has(c.channelId)) return true;
    if (allow.watched && ((s.affinity.get(c.channelId) || 0) > 0 || s.likes.has(c.channelId) || (c.found && !c.query))) return true;
    if (allow.topics && c.found && c.query) return true;
    return false;
  }

  function recommend(accountId, { limit = 24, now = Date.now() } = {}) {
    const s = signals(accountId, now);
    const allow = sources(accountId);
    const refreshing = discover(accountId, s, allow) | refreshTopics(accountId);
    const pool = candidates(accountId)
      .filter((c) => allowed(c, s, allow))
      .filter((c) => !s.seen.has(c.id))
      .filter((c) => { const f = s.feedback.get(c.id); return !(f && (f.hidden || (!f.opened && f.shown >= 6))); })
      .map((c) => score(c, s, now))
      .sort((a, b) => b.score - a.score);

    const picked = [];
    const perChannel = new Map();
    const perTopic = new Map();
    const fits = (c) => (perChannel.get(c.channelId) || 0) < PER_CHANNEL && (!c.topic || (perTopic.get(c.topic) || 0) < PER_TOPIC);
    const take = (c) => {
      picked.push(c);
      perChannel.set(c.channelId, (perChannel.get(c.channelId) || 0) + 1);
      if (c.topic) perTopic.set(c.topic, (perTopic.get(c.topic) || 0) + 1);
    };
    const head = Math.ceil(limit * 0.75);
    for (const c of pool) { if (picked.length >= head) break; if (fits(c)) take(c); }
    // The tail: weighted draws from what's left, so it isn't the same every visit.
    const rest = pool.filter((c) => !picked.includes(c) && fits(c)).slice(0, limit * 3);
    while (picked.length < limit && rest.length) {
      const floor = Math.min(...rest.map((c) => c.score));
      const weights = rest.map((c) => c.score - floor + 0.1);
      let r = Math.random() * weights.reduce((a, b) => a + b, 0);
      let i = 0;
      while ((r -= weights[i]) > 0 && i < rest.length - 1) i++;
      const [c] = rest.splice(i, 1);
      if (fits(c)) take(c);
    }
    // On a small server the cap would leave Home half empty: fill the rest anyway.
    for (const c of pool) { if (picked.length >= limit) break; if (!picked.includes(c)) take(c); }
    // One slot for a channel you haven't watched, liked or subscribed to.
    if (picked.length >= 6 && !picked.some((c) => !c.known)) {
      const fresh = pool.find((c) => !c.known && !picked.includes(c));
      if (fresh) picked.splice(4, 1, { ...fresh, reason: "Something different" });
    }
    return {
      videos: picked.map(({ score: _s, known: _k, at: _a, found: _f, query: _q, topic: _t, followed: _fo, ...v }) => ({ ...v, recommended: true })),
      refreshing: Boolean(refreshing),
    };
  }

  return {
    recommend, signals,
    /** Counts what Home showed, at most once an hour per video. */
    shown(accountId, videos, now = Date.now()) {
      for (const v of videos) if (!v.inLibrary) q.show.run(accountId, v.id, v.channelId || null, now, now - 60 * 60 * 1000);
    },
    opened: (accountId, id) => q.open.run(accountId, id),
    notInterested: (accountId, id, channelId) => q.hide.run(accountId, id, channelId || null),
    undo: (accountId, id) => q.unhide.run(accountId, id),
    amountInAll: (accountId) => {
      const p = prefs.get(accountId);
      return p.recommendations && settings.get("recsEnabled", true) ? AMOUNTS[p.recsInAll] ?? AMOUNTS.some : 0;
    },
    enabled: (accountId) => settings.get("recsEnabled", true) && prefs.get(accountId).recommendations,
    topics: (accountId) => q.topics.all(accountId).map((t) => ({ id: t.id, name: t.name, ready: Boolean(cache.get(topicKey(t.name), 7 * DAY)) })),
    addTopic(accountId, raw) {
      const name = String(raw ?? "").replace(/[\u0000-\u001f]/g, " ").replace(/\s+/g, " ").trim();
      if (name.length < 2 || name.length > 60) throw new H.HttpError(400, "A topic is 2 to 60 characters, like “Tornado sirens”.");
      if (!topicsAllowed()) throw new H.HttpError(403, "An admin has turned topic searches off on this server.");
      if (q.topics.all(accountId).length >= MAX_TOPICS) throw new H.HttpError(400, `You can follow up to ${MAX_TOPICS} topics.`);
      q.addTopic.run(accountId, name, Date.now());
      const t = q.topicByName.get(accountId, name);
      searchTopic(t.name).catch((err) => log(`[topics] “${t.name}”: ${err.message}`));
      return { id: t.id, name: t.name };
    },
    removeTopic: (accountId, id) => q.dropTopic.run(Number(id), accountId).changes > 0,
    /** A topic's videos, for its tab on Home: waits for the search the first time. */
    async topicVideos(accountId, id) {
      const t = q.topic.get(Number(id), accountId);
      if (!t) throw new H.HttpError(404, "You don’t follow that topic.");
      if (!topicsAllowed()) throw new H.HttpError(403, "An admin has turned topic searches off on this server.");
      let list = topicResults(t.name);
      const fresh = cache.get(topicKey(t.name), DISCOVER_EVERY_MS);
      if (!list.length) {
        try { list = await searchTopic(t.name); } catch (err) { throw new H.HttpError(502, `Couldn’t search YouTube for “${t.name}”: ${err.message}`); }
      } else if (!fresh) searchTopic(t.name).catch((err) => log(`[topics] “${t.name}”: ${err.message}`));
      const s = signals(accountId);
      const videos = list.filter((v) => VIDEO_ID.test(v.id) && !s.seen.has(v.id) && !s.feedback.get(v.id)?.hidden)
        .map((v) => ({ ...v, inLibrary: library.has?.(v.id) ?? false, thumb: library.has?.(v.id) ? `/media/thumb/${v.id}` : `/media/yt-thumb/${v.id}`, recommended: true, reason: `Because you follow “${t.name}”` }));
      return { topic: { id: t.id, name: t.name }, videos };
    },
    serverSettings: () => ({ enabled: settings.get("recsEnabled", true), topics: settings.get("recsTopics", true) }),
  };
}

function registerRecommendations({ router, recommender, signedIn }) {
  /** What the server allows, so Preferences can say so. */
  router.get("/api/recommendations/settings", (req) => (signedIn(req), recommender.serverSettings()));
  router.get("/api/recommendations", (req) => {
    const a = signedIn(req);
    if (!recommender.enabled(a.id)) return { videos: [], off: true, inAll: 0, byAdmin: !recommender.serverSettings().enabled };
    const url = new URL(req.url, "http://local");
    const limit = Math.max(1, Math.min(60, Number(url.searchParams.get("limit")) || 24));
    const r = recommender.recommend(a.id, { limit });
    if (url.searchParams.get("count") === "1") recommender.shown(a.id, r.videos);
    return { ...r, inAll: recommender.amountInAll(a.id) };
  });
  router.get("/api/topics", (req) => {
    const a = signedIn(req);
    return { topics: recommender.topics(a.id), searchable: recommender.serverSettings().topics && recommender.serverSettings().enabled };
  });
  router.post("/api/topics", async (req) => {
    const a = signedIn(req);
    return { topic: recommender.addTopic(a.id, (await H.readJson(req)).name) };
  });
  router.delete("/api/topics/:id", (req) => {
    const a = signedIn(req);
    if (!recommender.removeTopic(a.id, req.params.id)) throw new H.HttpError(404, "You don’t follow that topic.");
    return { ok: true };
  });
  router.get("/api/topics/:id/videos", async (req) => recommender.topicVideos(signedIn(req).id, req.params.id));
  router.post("/api/recommendations/:id/not-interested", async (req) => {
    const a = signedIn(req);
    if (!VIDEO_ID.test(req.params.id)) throw new H.HttpError(404, "Not found.");
    const { channelId, undo } = await H.readJson(req);
    if (undo) recommender.undo(a.id, req.params.id);
    else recommender.notInterested(a.id, req.params.id, typeof channelId === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(channelId) ? channelId : null);
    return { ok: true };
  });
}

module.exports = { createRecommender, registerRecommendations, words, AMOUNTS };
