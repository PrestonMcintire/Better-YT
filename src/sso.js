/**
 * Single sign-on with any OpenID Connect provider (Authentik, Authelia,
 * Keycloak, Google…). Rules carried over from Better-YT 1.x:
 * - accounts are matched by the provider's subject, never by email;
 * - someone new waits for an admin to approve them;
 * - "SSO only" can be switched on only after an admin has signed in with SSO,
 *   and BYT_FORCE_PASSWORD_LOGIN=1 or a recovery key always gets you back in.
 */
const crypto = require("node:crypto");
const H = require("./http");
const oidc = require("./lib/oidc");
const passwords = require("./lib/passwords");

const FLOW_COOKIE = "byt_sso";
const FLOW_MS = 10 * 60 * 1000;
const KEY_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function recoveryKey() {
  const bytes = crypto.randomBytes(20);
  const chars = [...bytes].map((b) => KEY_ALPHABET[b % KEY_ALPHABET.length]).join("");
  return chars.match(/.{5}/g).join("-");
}

function registerSso({ router, db, config, settings, accounts, setSession, isHttps, signedIn, admin, log }) {
  const flows = new Map();
  let lastTest = null;
  const q = {
    account: db.prepare("SELECT * FROM accounts WHERE id = ?"),
    bySso: db.prepare("SELECT * FROM accounts WHERE sso_issuer = ? AND sso_subject = ?"),
    byEmail: db.prepare("SELECT 1 FROM accounts WHERE email = ?"),
    link: db.prepare("UPDATE accounts SET sso_issuer = ?, sso_subject = ? WHERE id = ?"),
    unlink: db.prepare("UPDATE accounts SET sso_issuer = NULL, sso_subject = NULL WHERE id = ?"),
    add: db.prepare("INSERT INTO accounts (name, email, password_hash, role, status, sso_issuer, sso_subject, created_at) VALUES (?, ?, NULL, 'member', 'pending', ?, ?, ?)"),
    remove: db.prepare("DELETE FROM accounts WHERE id = ?"),
    setKey: db.prepare("UPDATE accounts SET recovery_key_hash = ? WHERE id = ?"),
    byEmailRow: db.prepare("SELECT * FROM accounts WHERE email = ?"),
    touch: db.prepare("UPDATE accounts SET last_login_at = ? WHERE id = ?"),
  };

  const conf = () => ({ enabled: false, issuer: "", clientId: "", clientSecret: "", scopes: "openid email profile", label: "Sign in with SSO", ssoOnly: false, ...settings.get("sso", {}) });
  const forcePassword = () => process.env.BYT_FORCE_PASSWORD_LOGIN === "1";
  const ready = (c = conf()) => Boolean(c.enabled && c.issuer && c.clientId);
  /** Passwords are turned off only when an admin has proven SSO works for them. */
  const ssoOnly = () => { const c = conf(); return ready(c) && c.ssoOnly && settings.get("ssoAdminSignedIn", false) && !forcePassword(); };
  const redirectUri = (req) => `${isHttps(req) ? "https" : "http"}://${req.headers.host}/auth/sso/callback`;

  function sweep() {
    const now = Date.now();
    for (const [k, f] of flows) if (now - f.at > FLOW_MS) flows.delete(k);
  }
  const back = (res, location, cookies = []) => {
    res.writeHead(302, { Location: location, "Set-Cookie": [`${FLOW_COOKIE}=; Path=/auth/sso; HttpOnly; SameSite=Lax; Max-Age=0`, ...cookies], "Cache-Control": "no-store" });
    res.end();
  };

  // ---- the flow ----

  router.get("/auth/sso/start", async (req, res) => {
    const c = conf();
    const mode = new URL(req.url, "http://local").searchParams.get("mode");
    if (mode === "test") admin(req);
    else if (!ready(c)) throw new H.HttpError(404, "Single sign-on isn’t set up.");
    if (mode === "link") signedIn(req);
    sweep();
    const uri = redirectUri(req);
    let started;
    try {
      started = await oidc.start({ issuer: c.issuer, clientId: c.clientId, redirectUri: uri, scopes: c.scopes });
    } catch (err) {
      log(`[sso] couldn't start: ${err.message}`);
      if (mode === "test") { lastTest = { ok: false, error: err.message, at: Date.now() }; return back(res, "/settings?tab=signin"); }
      return back(res, "/?sso=failed");
    }
    const id = crypto.randomBytes(18).toString("base64url");
    flows.set(id, { ...started.flow, mode: ["link", "test"].includes(mode) ? mode : "signin", accountId: req.account?.id || null, redirectUri: uri, at: Date.now() });
    const secure = isHttps(req) ? "; Secure" : "";
    res.writeHead(302, { Location: started.url, "Set-Cookie": `${FLOW_COOKIE}=${id}; Path=/auth/sso; HttpOnly; SameSite=Lax; Max-Age=600${secure}`, "Cache-Control": "no-store" });
    res.end();
  });

  router.get("/auth/sso/callback", async (req, res) => {
    const c = conf();
    const id = H.parseCookies(req.headers.cookie)[FLOW_COOKIE];
    const flow = id ? flows.get(id) : null;
    if (id) flows.delete(id);
    const params = new URL(req.url, "http://local").searchParams;
    let who;
    try {
      if (!flow || Date.now() - flow.at > FLOW_MS) throw new Error("This sign-in has expired or didn’t start here. Try again.");
      who = await oidc.finish({ issuer: c.issuer, clientId: c.clientId, clientSecret: c.clientSecret, redirectUri: flow.redirectUri }, params, flow);
    } catch (err) {
      log(`[sso] sign-in failed: ${err.message}`);
      if (flow?.mode === "test") { lastTest = { ok: false, error: err.message, at: Date.now() }; return back(res, "/settings?tab=signin"); }
      return back(res, flow?.mode === "link" ? "/preferences?sso=failed" : "/?sso=failed");
    }

    if (flow.mode === "test") {
      const existing = q.bySso.get(who.issuer, who.sub);
      lastTest = { ok: true, subject: who.sub, email: who.email, name: who.name, linkedTo: existing ? existing.email : null, at: Date.now() };
      return back(res, "/settings?tab=signin");
    }

    const existing = q.bySso.get(who.issuer, who.sub);
    if (flow.mode === "link") {
      const me = flow.accountId && q.account.get(flow.accountId);
      if (!me) return back(res, "/?sso=failed");
      if (existing && existing.id !== me.id) return back(res, "/preferences?sso=taken");
      q.link.run(who.issuer, who.sub, me.id);
      log(`[sso] linked account ${me.id}`);
      return back(res, "/preferences?sso=linked");
    }

    if (existing) {
      if (existing.status === "pending") return back(res, "/?sso=pending");
      if (existing.status !== "active") return back(res, "/?sso=disabled");
      if (existing.role === "admin") settings.set("ssoAdminSignedIn", true);
      q.touch.run(Date.now(), existing.id);
      const cookie = setSession(req, null, existing.id);
      return back(res, "/", [cookie]);
    }

    // Someone new: they wait for an admin. Never matched to an account by email.
    const email = who.email && !q.byEmail.get(who.email) ? who.email.slice(0, 254)
      : `sso-${crypto.createHash("sha256").update(`${who.issuer} ${who.sub}`).digest("hex").slice(0, 16)}@sso.invalid`;
    q.add.run(String(who.name || who.email || "New person").slice(0, 80), email, who.issuer, who.sub, Date.now());
    log(`[sso] new account waiting for approval: ${email}`);
    return back(res, "/?sso=pending");
  });

  // ---- what the sign-in page needs ----

  const publicConf = () => { const c = conf(); return { enabled: ready(c), label: c.label || "Sign in with SSO", only: ssoOnly() }; };

  // ---- admins ----

  router.get("/api/sso", (req) => {
    admin(req);
    const c = conf();
    return {
      sso: { ...c, clientSecret: "", hasSecret: Boolean(c.clientSecret) },
      redirectUri: redirectUri(req), adminSignedIn: settings.get("ssoAdminSignedIn", false), forcePassword: forcePassword(), active: ssoOnly(), lastTest,
    };
  });

  router.put("/api/sso", async (req) => {
    admin(req);
    const b = await H.readJson(req);
    const c = conf();
    const next = { ...c };
    if (b.issuer !== undefined) {
      const issuer = String(b.issuer).trim().replace(/\/+$/, "");
      if (issuer && !/^https:\/\/[^\s]+$|^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?(\/[^\s]*)?$/.test(issuer)) throw new H.HttpError(400, "The issuer address must start with https://.");
      if (issuer !== c.issuer) oidc.forget();
      next.issuer = issuer;
    }
    if (b.clientId !== undefined) next.clientId = String(b.clientId).trim().slice(0, 300);
    if (b.clientSecret) next.clientSecret = String(b.clientSecret).slice(0, 1000);
    if (b.scopes !== undefined) next.scopes = String(b.scopes).trim().slice(0, 300) || "openid email profile";
    if (b.label !== undefined) next.label = String(b.label).trim().slice(0, 60) || "Sign in with SSO";
    if (b.enabled !== undefined) next.enabled = b.enabled === true;
    if (b.ssoOnly !== undefined) {
      if (b.ssoOnly === true && !settings.get("ssoAdminSignedIn", false)) throw new H.HttpError(400, "Sign in with SSO as an admin first, so you can’t lock yourself out.");
      next.ssoOnly = b.ssoOnly === true;
    }
    if (next.enabled && (!next.issuer || !next.clientId)) throw new H.HttpError(400, "Fill in the issuer and client ID first.");
    if (next.enabled && next.issuer !== c.issuer) {
      try { await oidc.discover(next.issuer); } catch (err) { throw new H.HttpError(400, `Couldn’t reach the provider: ${err.message}`); }
    }
    settings.set("sso", next);
    return { ok: true };
  });

  /** Joins a waiting SSO sign-in to an existing account. */
  router.post("/api/users/:id/link", async (req) => {
    admin(req);
    const pending = q.account.get(Number(req.params.id));
    const { to } = await H.readJson(req);
    const target = q.account.get(Number(to));
    if (!pending || pending.status !== "pending" || !pending.sso_subject) throw new H.HttpError(400, "Only a waiting single sign-on account can be linked.");
    if (!target || target.id === pending.id) throw new H.HttpError(400, "Choose the account to link it to.");
    if (target.sso_subject) throw new H.HttpError(400, "That account is already linked to a single sign-on identity.");
    q.remove.run(pending.id);
    q.link.run(pending.sso_issuer, pending.sso_subject, target.id);
    return { ok: true };
  });

  router.delete("/api/users/:id/sso", (req) => {
    admin(req);
    const a = q.account.get(Number(req.params.id));
    if (!a) throw new H.HttpError(404, "That account doesn’t exist.");
    if (!a.password_hash) throw new H.HttpError(400, "This account has no password, so unlinking would lock it out. Set a password first.");
    q.unlink.run(a.id);
    return { ok: true };
  });

  // ---- you ----

  router.get("/api/me/sign-in", (req) => {
    const a = q.account.get(signedIn(req).id);
    return { linked: Boolean(a.sso_subject), hasPassword: Boolean(a.password_hash), hasRecoveryKey: Boolean(a.recovery_key_hash), sso: publicConf() };
  });

  router.delete("/api/me/sso", (req) => {
    const a = q.account.get(signedIn(req).id);
    if (!a.password_hash) throw new H.HttpError(400, "Set a password first, so you can still sign in after unlinking.");
    q.unlink.run(a.id);
    return { ok: true };
  });

  router.post("/api/me/recovery-key", async (req) => {
    const a = signedIn(req);
    const key = recoveryKey();
    q.setKey.run(await passwords.hash(key), a.id);
    return { key };
  });

  // Gets you in when single sign-on is broken. Each key works once.
  const recoverFailures = new Map();
  router.post("/api/auth/recover", async (req, res) => {
    const ip = req.socket.remoteAddress || "unknown";
    const f = recoverFailures.get(ip);
    if (f && f.until > Date.now() && f.count >= 5) throw new H.HttpError(429, "Too many attempts. Wait 15 minutes and try again.");
    const { email, key } = await H.readJson(req);
    const row = q.byEmailRow.get(String(email || "").trim());
    const ok = await passwords.verify(String(key || "").trim().toUpperCase(), row?.recovery_key_hash || "scrypt$32768$8$1$AAAAAAAAAAAAAAAAAAAAAA==$AA==");
    if (!row || !ok || row.status !== "active") {
      if (!f || f.until < Date.now()) recoverFailures.set(ip, { count: 1, until: Date.now() + 15 * 60 * 1000 });
      else f.count++;
      throw new H.HttpError(401, "That email and recovery key don’t match.");
    }
    q.setKey.run(null, row.id);
    setSession(req, res, row.id);
    log(`[sso] account ${row.id} signed in with a recovery key`);
    return { account: accounts.fromId ? accounts.fromId(row.id) : { id: row.id, name: row.name, email: row.email, role: row.role, status: row.status } };
  });

  return { publicConf, ssoOnly };
}

module.exports = { registerSso, recoveryKey };
