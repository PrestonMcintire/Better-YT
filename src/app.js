/**
 * Builds the request handler. Kept separate from listening so tests can run
 * it on a random port with a throwaway database.
 */
const path = require("node:path");
const { createAccounts } = require("./accounts");
const { settings: createSettings, transaction } = require("./db");
const { createSetupGate, systemChecks, cleanSettings } = require("./setup");
const H = require("./http");
const fs = require("node:fs");
const { createLibrary } = require("./library");
const { createDownloads } = require("./downloads");
const { parseLink, VIDEO_ID } = require("./lib/links");
const ytdlp = require("./ytdlp");
const { createChannels } = require("./channels");
const { registerViewing, createCache } = require("./viewing");
const { registerLists } = require("./lists");
const { registerPeople } = require("./people");
const { registerExtras } = require("./extras");
const { createImporter, registerImport } = require("./importer");
const { registerSso } = require("./sso");
const { createSnapshots, createExporter, registerBackup } = require("./backup");
const { registerUpdates } = require("./updates");
const { createCleanup, registerCleanup } = require("./cleanup");
const { createLookup } = require("./lookup");
const { createClips, registerClips } = require("./clips");
const { createRecommender, registerRecommendations } = require("./recommend");
const { createYtdlpInstaller, registerYtdlp } = require("./ytdlp-install");
const { createInvidious, registerInvidious } = require("./invidious");

const COOKIE = "byt_session";
const SIGN_IN_LIMIT = 10;
const SIGN_IN_WINDOW_MS = 15 * 60 * 1000;

function createApp({ config, db, log = console.log, sleep, autoCheck = true }) {
  const accounts = createAccounts(db);
  const settings = createSettings(db);
  const gate = createSetupGate({ log });
  const router = H.createRouter();
  const failures = new Map();
  const library = createLibrary({ db, config });
  let cleanup = null;
  const downloads = createDownloads({ db, config, library, log, sleep, onFiled: () => cleanup?.run() });
  const lookup = createLookup({ db, config, cache: createCache(db), library, log });
  const recommender = createRecommender({ db, config, cache: createCache(db), library, settings, log });
  cleanup = createCleanup({ db, library, settings, log, auto: autoCheck, onRun: (now) => lookup.purge(now) });
  const channels = createChannels({ db, config, library, downloads, log, autoCheck, pauseMs: autoCheck ? 3000 : 0 });

  function signedIn(req) {
    if (!req.account) throw new H.HttpError(401, "Sign in to continue.");
    return req.account;
  }
  function canDownload(req) {
    const a = signedIn(req);
    if (a.role === "guest") throw new H.HttpError(403, "Guests can’t download videos.");
    return a;
  }
  function admin(req) {
    const a = signedIn(req);
    if (a.role !== "admin") throw new H.HttpError(403, "Only admins can do that.");
    return a;
  }

  ytdlp.setProxy(settings.get("proxy", ""));
  const sso = registerSso({ router, db, config, settings, accounts, setSession: (...a) => setSession(...a), isHttps: (r) => isHttps(r), signedIn, admin, log });
  const configured = () => accounts.count() > 0;
  if (!configured()) gate.issue();

  function isHttps(req) {
    return Boolean(req.socket.encrypted) || (config.trustProxy && req.headers["x-forwarded-proto"] === "https");
  }

  function setSession(req, res, accountId) {
    const { token, maxAgeSeconds } = accounts.startSession(accountId);
    const secure = isHttps(req) ? "; Secure" : "";
    const cookie = `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`;
    if (res) res.setHeader("Set-Cookie", cookie);
    return cookie;
  }

  function clientIp(req) {
    return req.socket.remoteAddress || "unknown";
  }

  function tooManyFailures(ip, now = Date.now()) {
    const f = failures.get(ip);
    if (!f || f.until < now) return false;
    return f.count >= SIGN_IN_LIMIT;
  }

  function noteFailure(ip, now = Date.now()) {
    const f = failures.get(ip);
    if (!f || f.until < now) failures.set(ip, { count: 1, until: now + SIGN_IN_WINDOW_MS });
    else f.count += 1;
  }

  function requireSetupCode(body) {
    if (configured()) throw new H.HttpError(409, "This server is already set up.");
    if (!gate.check(body.code)) throw new H.HttpError(401, "That code isn't right. Check the code printed in your terminal.");
  }

  // ---- routes -------------------------------------------------------------

  router.get("/api/health", () => ({ ok: true, version: config.version }));

  router.get("/api/status", (req) => ({
    version: config.version,
    configured: configured(),
    account: req.account,
    sso: sso.publicConf(),
  }));

  router.post("/api/setup/code", async (req) => {
    requireSetupCode(await H.readJson(req));
    return { ok: true };
  });

  router.post("/api/setup/checks", async (req) => {
    requireSetupCode(await H.readJson(req));
    return systemChecks(config);
  });

  router.post("/api/setup/complete", async (req, res) => {
    const body = await H.readJson(req);
    requireSetupCode(body);
    const admin = body.admin || {};
    const prepared = await accounts.prepare({ name: admin.name, email: admin.email, password: admin.password, role: "admin" });
    if (prepared.error) throw new H.HttpError(400, prepared.error);
    const chosen = cleanSettings(body.settings);
    const account = transaction(db, () => {
      if (accounts.count() > 0) throw new H.HttpError(409, "This server is already set up.");
      for (const [key, value] of Object.entries(chosen)) settings.set(key, value);
      settings.set("setupCompletedAt", Date.now());
      return accounts.insert(prepared);
    });
    gate.close();
    setSession(req, res, account.id);
    log(`[setup] admin account created for ${account.email}`);
    return { account };
  });

  router.post("/api/auth/sign-in", async (req, res) => {
    if (sso.ssoOnly()) throw new H.HttpError(403, "This server uses single sign-on. Use the sign-on button, or a recovery key.");
    const ip = clientIp(req);
    if (tooManyFailures(ip)) throw new H.HttpError(429, "Too many attempts. Wait 15 minutes and try again.");
    const body = await H.readJson(req);
    const account = await accounts.signIn(body.email, body.password);
    if (!account) {
      noteFailure(ip);
      throw new H.HttpError(401, "That email and password don’t match.");
    }
    failures.delete(ip);
    setSession(req, res, account.id);
    return { account };
  });

  router.post("/api/auth/sign-out", (req, res) => {
    accounts.endSession(H.parseCookies(req.headers.cookie)[COOKIE]);
    res.setHeader("Set-Cookie", `${COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`);
    return { ok: true };
  });

  router.get("/api/me", (req) => {
    if (!req.account) throw new H.HttpError(401, "Sign in to continue.");
    return { account: req.account };
  });

  // ---- library and downloads ----------------------------------------------

  router.post("/api/links/resolve", async (req) => {
    canDownload(req);
    const { text } = await H.readJson(req);
    const link = parseLink(text);
    if (!link) throw new H.HttpError(400, "That isn’t a YouTube video, playlist or channel link.");
    if (link.kind === "video") return { ...link, inLibrary: library.has(link.id) };
    try {
      const list = await ytdlp.listEntries(config, link.url);
      return { kind: link.kind, id: link.id, title: list.title, count: list.entries.length, entries: list.entries };
    } catch (err) {
      throw new H.HttpError(502, err.message);
    }
  });

  router.post("/api/downloads", async (req) => {
    const account = canDownload(req);
    const body = await H.readJson(req);
    const items = (Array.isArray(body.items) ? body.items : []).slice(0, 5000)
      .filter((it) => it && VIDEO_ID.test(it.id))
      .map((it) => ({ id: it.id, title: typeof it.title === "string" ? it.title.slice(0, 300) : null }));
    if (!items.length) throw new H.HttpError(400, "Nothing to download.");
    return downloads.add(items, { storage: body.storage === "cache" ? "cache" : "keep", addedBy: account.id });
  });

  router.get("/api/downloads", (req) => (signedIn(req), downloads.state()));
  router.get("/api/downloads/summary", (req) => (signedIn(req), downloads.summary()));

  function ownOrAdmin(req) {
    const a = canDownload(req);
    const row = db.prepare("SELECT added_by FROM downloads WHERE id = ?").get(Number(req.params.id));
    if (!row) throw new H.HttpError(404, "That download no longer exists.");
    if (a.role !== "admin" && row.added_by !== a.id) throw new H.HttpError(403, "Only admins can change other people’s downloads.");
  }
  router.post("/api/downloads/:id/retry", (req) => (ownOrAdmin(req), { ok: downloads.retry(req.params.id) }));
  router.post("/api/downloads/:id/cancel", (req) => (ownOrAdmin(req), downloads.cancel(req.params.id), { ok: true }));
  router.delete("/api/downloads/:id", (req) => (ownOrAdmin(req), { ok: downloads.remove(req.params.id) }));

  router.post("/api/downloads/reorder", async (req) => {
    admin(req);
    const { ids } = await H.readJson(req);
    if (!Array.isArray(ids)) throw new H.HttpError(400, "Send the new order.");
    downloads.reorder(ids.slice(0, 10000).map(Number).filter(Number.isInteger));
    return { ok: true };
  });
  router.post("/api/downloads/retry-failed", (req) => (admin(req), { retried: downloads.retryFailed() }));
  router.post("/api/downloads/clear", async (req) => {
    admin(req);
    const { what } = await H.readJson(req);
    return { removed: downloads.clear(what === "waiting" ? "waiting" : "history") };
  });
  router.put("/api/downloads/settings", async (req) => {
    admin(req);
    const body = await H.readJson(req);
    if (body.running !== undefined) downloads.setRunning(body.running);
    downloads.setTiming(body);
    return downloads.state();
  });

  router.get("/api/videos", (req) => {
    signedIn(req);
    const url = new URL(req.url, "http://local");
    return { videos: library.list({ limit: Number(url.searchParams.get("limit")) || 60, offset: Number(url.searchParams.get("offset")) || 0 }) };
  });
  router.get("/api/videos/:id", (req) => {
    signedIn(req);
    const video = library.get(req.params.id);
    if (!video) throw new H.HttpError(404, "That video isn’t in your library.");
    return { video };
  });

  /** Streams a library file, supporting seeking (HTTP Range). */
  function sendMedia(req, res, file, type, download = false) {
    let stat;
    try { stat = fs.statSync(file); } catch { throw new H.HttpError(404, "That file is missing from the media folder."); }
    const headers = { "Content-Type": type, "Accept-Ranges": "bytes", "Cache-Control": "private, max-age=3600" };
    if (download) {
      const name = path.basename(file);
      headers["Content-Disposition"] = `attachment; filename="${name.replace(/[^\x20-\x7e]|["\\]/g, "_")}"; filename*=UTF-8''${encodeURIComponent(name)}`;
    }
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || "");
    if (m && (m[1] || m[2])) {
      let start = m[1] ? Number(m[1]) : Math.max(0, stat.size - Number(m[2]));
      let end = m[1] && m[2] ? Math.min(Number(m[2]), stat.size - 1) : stat.size - 1;
      if (start > end || start >= stat.size) {
        res.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
        return res.end();
      }
      res.writeHead(206, { ...headers, "Content-Range": `bytes ${start}-${end}/${stat.size}`, "Content-Length": end - start + 1 });
      return req.method === "HEAD" ? res.end() : fs.createReadStream(file, { start, end }).pipe(res);
    }
    res.writeHead(200, { ...headers, "Content-Length": stat.size });
    return req.method === "HEAD" ? res.end() : fs.createReadStream(file).pipe(res);
  }

  const mediaFile = registerViewing({ router, db, config, library, downloads, channels, lookup, signedIn, canDownload, log, onWatched: (id) => cleanup.touched(id), onOpened: (accountId, id) => recommender.opened(accountId, id) });
  registerCleanup({ router, cleanup, admin });
  const installer = createYtdlpInstaller({ config, settings, log, autoCheck });
  registerYtdlp({ router, config, settings, installer, admin });
  const invidious = createInvidious({ settings, log });
  registerInvidious({ router, settings, invidious, signedIn, admin, log });

  const lists = registerLists({ router, db, config, library, downloads, signedIn, canDownload });
  const importer = createImporter({ db, config, library, settings, accounts, log, sleep });
  registerImport({ router, db, importer, lists, admin });
  const snapshots = createSnapshots({ db, config, log, auto: autoCheck });
  registerBackup({ router, db, config, settings, snapshots, exporter: createExporter({ db, config, settings }), signedIn, admin });
  const updates = registerUpdates({ router, config, settings, snapshots, admin, log, autoCheck });
  registerPeople({ router, db, config, settings, accounts, library, downloads, signedIn, admin });
  registerExtras({ router, db, config, library, lookup, signedIn, cache: createCache(db), log });
  const clips = createClips({ db, config, library, settings, log });
  registerRecommendations({ router, recommender, signedIn });
  registerClips({ router, clips, settings, signedIn, canDownload });

  const MEDIA_TYPES = { mp4: "video/mp4", m4v: "video/mp4", webm: "video/webm", mkv: "video/x-matroska", mov: "video/quicktime" };

  // ---- request handling ---------------------------------------------------

  async function handle(req, res) {
    H.securityHeaders(res);
    const url = new URL(req.url, "http://local");
    const { pathname } = url;
    try {
      if (pathname.startsWith("/api/") || pathname.startsWith("/auth/")) {
        if (req.method !== "GET" && req.method !== "HEAD" && !H.sameOrigin(req)) {
          throw new H.HttpError(403, "Request blocked: it didn't come from this site.");
        }
        req.sessionToken = H.parseCookies(req.headers.cookie)[COOKIE];
        req.account = accounts.fromSession(req.sessionToken);
        const found = router.match(req.method, pathname);
        if (!found) throw new H.HttpError(404, "Not found.");
        req.params = found.params;
        const result = await found.handler(req, res);
        if (!res.headersSent) H.sendJson(res, 200, result ?? { ok: true });
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") throw new H.HttpError(405, "Method not allowed.");
      if (pathname.startsWith("/media/")) {
        if (!accounts.fromSession(H.parseCookies(req.headers.cookie)[COOKIE])) throw new H.HttpError(401, "Sign in to continue.");
        const image = await mediaFile(pathname);
        if (image === null) throw new H.HttpError(404, "Not found.");
        if (image) return sendMedia(req, res, image, "image/jpeg");
      }
      const stream = /^\/media\/stream\/([A-Za-z0-9_-]{11})$/.exec(pathname);
      if (stream) {
        if (!accounts.fromSession(H.parseCookies(req.headers.cookie)[COOKIE])) throw new H.HttpError(401, "Sign in to continue.");
        if (!invidious.enabled()) throw new H.HttpError(404, "Streaming is turned off.");
        return await invidious.relay(req, res, stream[1], url.searchParams.get("itag") || "");
      }
      const clip = /^\/media\/clip\/(video|thumb)\/(clip-[a-f0-9]{8})$/.exec(pathname);
      if (clip) {
        if (!accounts.fromSession(H.parseCookies(req.headers.cookie)[COOKIE])) throw new H.HttpError(401, "Sign in to continue.");
        const file = clips.filePath(clip[2], clip[1]);
        if (!file) throw new H.HttpError(404, "Not found.");
        return sendMedia(req, res, file, clip[1] === "thumb" ? "image/jpeg" : "video/mp4", clip[1] === "video" && url.searchParams.get("download") === "1");
      }
      const media = /^\/media\/(video|thumb)\/([A-Za-z0-9_-]{11})$/.exec(pathname);
      if (media) {
        if (!accounts.fromSession(H.parseCookies(req.headers.cookie)[COOKIE])) throw new H.HttpError(401, "Sign in to continue.");
        const file = library.filePath(media[2], media[1]);
        if (!file) throw new H.HttpError(404, "Not found.");
        const type = media[1] === "thumb" ? "image/jpeg" : MEDIA_TYPES[file.split(".").pop()] || "application/octet-stream";
        return sendMedia(req, res, file, type, media[1] === "video" && url.searchParams.get("download") === "1");
      }
      if (pathname !== "/" && H.serveStatic(config.publicDir, req, res, pathname)) return;
      if (path.extname(pathname)) throw new H.HttpError(404, "Not found.");
      // Every page is drawn by the browser app.
      H.serveStatic(config.publicDir, req, res, "/index.html");
    } catch (err) {
      const status = err instanceof H.HttpError ? err.status : 500;
      if (status === 500) log(`[error] ${req.method} ${pathname}: ${err.stack || err.message}`);
      if (res.headersSent) return res.end();
      H.sendJson(res, status, { error: status === 500 ? "Something went wrong on the server." : err.message });
    }
  }

  handle.close = () => (channels.close(), downloads.close(), snapshots.close(), updates.close(), cleanup.close(), installer.close(), clips.close());
  handle.channels = channels;
  handle.importer = importer;
  handle.cleanup = cleanup;
  handle.lookup = lookup;
  handle.clips = clips;
  handle.recommender = recommender;
  handle.installer = installer;
  return handle;
}

module.exports = { createApp, COOKIE };
