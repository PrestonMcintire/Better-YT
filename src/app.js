/**
 * Builds the request handler. Kept separate from listening so tests can run
 * it on a random port with a throwaway database.
 */
const path = require("node:path");
const { createAccounts } = require("./accounts");
const { settings: createSettings, transaction } = require("./db");
const { createSetupGate, systemChecks, cleanSettings } = require("./setup");
const H = require("./http");

const COOKIE = "byt_session";
const SIGN_IN_LIMIT = 10;
const SIGN_IN_WINDOW_MS = 15 * 60 * 1000;

function createApp({ config, db, log = console.log }) {
  const accounts = createAccounts(db);
  const settings = createSettings(db);
  const gate = createSetupGate({ log });
  const router = H.createRouter();
  const failures = new Map();

  const configured = () => accounts.count() > 0;
  if (!configured()) gate.issue();

  function isHttps(req) {
    return Boolean(req.socket.encrypted) || (config.trustProxy && req.headers["x-forwarded-proto"] === "https");
  }

  function setSession(req, res, accountId) {
    const { token, maxAgeSeconds } = accounts.startSession(accountId);
    const secure = isHttps(req) ? "; Secure" : "";
    res.setHeader("Set-Cookie", `${COOKIE}=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSeconds}${secure}`);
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

  // ---- request handling ---------------------------------------------------

  return async function handle(req, res) {
    H.securityHeaders(res);
    const url = new URL(req.url, "http://local");
    const { pathname } = url;
    try {
      if (pathname.startsWith("/api/")) {
        if (req.method !== "GET" && req.method !== "HEAD" && !H.sameOrigin(req)) {
          throw new H.HttpError(403, "Request blocked: it didn't come from this site.");
        }
        req.account = accounts.fromSession(H.parseCookies(req.headers.cookie)[COOKIE]);
        const found = router.match(req.method, pathname);
        if (!found) throw new H.HttpError(404, "Not found.");
        req.params = found.params;
        const result = await found.handler(req, res);
        if (!res.headersSent) H.sendJson(res, 200, result ?? { ok: true });
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") throw new H.HttpError(405, "Method not allowed.");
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
  };
}

module.exports = { createApp, COOKIE };
