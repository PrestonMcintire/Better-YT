const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { start } = require("./helpers");
const { compare } = require("../src/updates");

test("versions compare, with pre-releases before their release", () => {
  assert.equal(compare("v2.1.0", "2.0.0"), 1);
  assert.equal(compare("2.0.0", "2.0.0-dev"), 1);
  assert.equal(compare("2.0.0-dev", "2.0.0"), -1);
  assert.equal(compare("v2.0.0", "2.0.0"), 0);
  assert.equal(compare("2.0.10", "2.0.9"), 1);
});

test("database snapshots can be made, listed, downloaded and removed", async (t) => {
  const s = await start();
  t.after(s.stop);
  const made = (await s.call("POST", "/api/backups", {})).body.backup;
  assert.match(made.name, /^better-yt-manual-.*\.db$/);
  assert.equal((await s.call("GET", "/api/backups")).body.backups.length, 1);
  const dl = await s.call("GET", `/api/backups/${made.name}`);
  assert.equal(dl.status, 200);
  assert.match(dl.headers.get("content-disposition"), /attachment/);
  assert.equal((await s.call("GET", "/api/backups/..%2Fbetter-yt.db")).status, 404);
  assert.equal((await s.call("DELETE", `/api/backups/${made.name}`)).body.ok, true);
  assert.equal((await s.call("GET", "/api/backups")).body.backups.length, 0);
});

test("export files leave secrets out unless locked, and restore by merging or replacing", async (t) => {
  const a = await start();
  t.after(a.stop);
  await a.call("POST", "/api/users", { name: "Sam", email: "sam@example.test", password: "sams-test-pass", role: "member" });
  await a.call("PUT", "/api/settings", { quality: "720p", proxy: "socks5://gluetun:1080" });
  await a.call("POST", "/api/lists", { name: "Trips", items: [{ id: "BenchLab001", title: "One" }] });
  await a.call("POST", "/api/lists/liked/items", { id: "BenchLab002", title: "Two" });
  await a.call("PUT", "/api/preferences", { autoplay: false });
  await a.call("POST", "/api/subscriptions", { channel: "@BenchLab", mode: "none" });
  a.database.prepare("INSERT INTO watch_progress (account_id, video_id, position, duration, completed, updated_at) VALUES (1, 'BenchLab001', 40, 100, 0, 1000)").run();

  const all = ["settings", "accounts", "lists", "progress", "subscriptions", "preferences"];
  const plain = (await a.call("POST", "/api/export", { parts: all })).body;
  assert.equal(plain.format, "better-yt-export");
  assert.equal(plain.secrets, undefined);
  assert.ok(!JSON.stringify(plain).includes("scrypt$"), "no password hashes");
  assert.ok(!JSON.stringify(plain).includes("gluetun"), "no proxy");
  assert.equal((await a.call("POST", "/api/export", { parts: all, passphrase: "short" })).status, 400);
  const locked = (await a.call("POST", "/api/export", { parts: all, passphrase: "a long passphrase" })).body;
  assert.ok(locked.secrets.data);

  // A second, fresh server takes the file.
  const b = await start();
  t.after(b.stop);
  assert.equal((await b.call("POST", "/api/export/restore", { file: locked, parts: all, mode: "merge", passphrase: "wrong passphrase" })).status, 400);
  assert.equal((await b.call("POST", "/api/export/restore", { file: { format: "nope" }, parts: all })).status, 400);
  const r = (await b.call("POST", "/api/export/restore", { file: locked, parts: all, mode: "merge", passphrase: "a long passphrase" })).body.restored;
  assert.equal(r.accounts, 1, "Sam is added; the admin already exists");
  const st = (await b.call("GET", "/api/settings")).body.settings;
  assert.deepEqual([st.quality, st.proxy], ["720p", "socks5://gluetun:1080"]);
  const lists = (await b.call("GET", "/api/lists")).body.lists;
  assert.deepEqual(lists.map((l) => [l.name, l.count]), [["Trips", 1]]);
  assert.equal((await b.call("GET", "/api/lists/liked")).body.items[0].id, "BenchLab002");
  assert.equal((await b.call("GET", "/api/preferences")).body.preferences.autoplay, false);
  assert.equal((await b.call("GET", "/api/subscriptions")).body.channels[0].id, "UCbenchLabTest0000000001");
  assert.equal(b.database.prepare("SELECT position FROM watch_progress").get().position, 40);

  // Merging again changes nothing; replacing backs up first.
  const again = (await b.call("POST", "/api/export/restore", { file: locked, parts: ["lists"], mode: "merge", passphrase: "a long passphrase" })).body.restored;
  assert.equal(again.listItems || 0, 0);
  await b.call("POST", "/api/lists", { name: "Extra" });
  const rep = (await b.call("POST", "/api/export/restore", { file: plain, parts: ["lists"], mode: "replace" })).body;
  assert.match(rep.backup, /^better-yt-pre-restore-/);
  assert.deepEqual((await b.call("GET", "/api/lists")).body.lists.map((l) => l.name), ["Trips"]);

  // Sam's password came over in the locked file.
  assert.equal((await b.call("POST", "/api/auth/sign-in", { email: "sam@example.test", password: "sams-test-pass" })).status, 200);
});

test("each person can export and import their own data", async (t) => {
  const s = await start();
  t.after(s.stop);
  await s.call("POST", "/api/lists", { name: "Mine", items: [{ id: "BenchLab001" }] });
  const file = (await s.call("GET", "/api/me/export")).body;
  assert.equal(file.accounts.length, 1);
  assert.equal(file.settings, undefined);
  await s.call("POST", "/api/users", { name: "Sam", email: "sam@example.test", password: "sams-test-pass", role: "member" });
  const sam = s.client();
  await sam("POST", "/api/auth/sign-in", { email: "sam@example.test", password: "sams-test-pass" });
  const r = (await sam("POST", "/api/me/import", { file })).body.restored;
  assert.equal(r.lists, 1);
  assert.deepEqual((await sam("GET", "/api/lists")).body.lists.map((l) => l.name), ["Mine"]);
  assert.deepEqual((await s.call("GET", "/api/lists")).body.lists.map((l) => l.name), ["Mine"], "the admin's own list is untouched");
});

/** A tiny OpenID Connect provider for tests. */
async function fakeProvider() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const other = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "k1", alg: "RS256", use: "sig" };
  const codes = new Map();
  const p = { user: { sub: "user-1", email: "pat@example.test", name: "Pat" }, wrongKey: false };
  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, p.issuer);
    const json = (v, code = 200) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(v)); };
    if (u.pathname === "/.well-known/openid-configuration") {
      return json({ issuer: p.issuer, authorization_endpoint: `${p.issuer}/authorize`, token_endpoint: `${p.issuer}/token`, jwks_uri: `${p.issuer}/jwks`, token_endpoint_auth_methods_supported: ["client_secret_basic"] });
    }
    if (u.pathname === "/jwks") return json({ keys: [jwk] });
    if (u.pathname === "/authorize") {
      const code = crypto.randomBytes(8).toString("hex");
      codes.set(code, { nonce: u.searchParams.get("nonce"), challenge: u.searchParams.get("code_challenge"), redirect: u.searchParams.get("redirect_uri"), user: { ...p.user } });
      res.writeHead(302, { location: `${u.searchParams.get("redirect_uri")}?code=${code}&state=${u.searchParams.get("state")}` });
      return res.end();
    }
    if (u.pathname === "/token") {
      let body = "";
      for await (const c of req) body += c;
      const f = new URLSearchParams(body);
      const c = codes.get(f.get("code"));
      const basic = Buffer.from(String(req.headers.authorization || "").replace(/^Basic /, ""), "base64").toString();
      if (!c || basic !== "byt-client:byt-secret" || c.redirect !== f.get("redirect_uri")) return json({ error: "invalid_grant" }, 400);
      if (crypto.createHash("sha256").update(f.get("code_verifier")).digest("base64url") !== c.challenge) return json({ error: "invalid_grant", error_description: "PKCE" }, 400);
      codes.delete(f.get("code"));
      const now = Math.floor(Date.now() / 1000);
      const enc = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
      const head = enc({ alg: "RS256", kid: "k1" });
      const claims = enc({ iss: p.issuer, aud: "byt-client", sub: c.user.sub, email: c.user.email, name: c.user.name, nonce: c.nonce, iat: now, exp: now + 300 });
      const sig = crypto.sign("sha256", Buffer.from(`${head}.${claims}`), p.wrongKey ? other.privateKey : privateKey).toString("base64url");
      return json({ access_token: "x", token_type: "Bearer", id_token: `${head}.${claims}.${sig}` });
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  p.issuer = `http://127.0.0.1:${server.address().port}`;
  p.close = () => server.close();
  return p;
}

/** Runs a browser through /auth/sso/start → provider → callback; returns where it ends up. */
async function ssoFlow(call, mode = "") {
  let r = await call("GET", `/auth/sso/start${mode ? `?mode=${mode}` : ""}`, null, {}, { redirect: "manual" });
  assert.equal(r.status, 302, JSON.stringify(r.body));
  r = await call("GET", r.headers.get("location"), null, {}, { redirect: "manual" });
  r = await call("GET", r.headers.get("location"), null, {}, { redirect: "manual" });
  return r.headers.get("location");
}

test("single sign-on: approval, linking, SSO only, and recovery keys", async (t) => {
  const idp = await fakeProvider();
  t.after(idp.close);
  const s = await start();
  t.after(s.stop);
  const sso = { issuer: idp.issuer, clientId: "byt-client", clientSecret: "byt-secret", enabled: true, label: "Sign in with Test" };
  assert.equal((await s.call("PUT", "/api/sso", { ...sso, issuer: "ftp://nope" })).status, 400);
  assert.equal((await s.call("PUT", "/api/sso", sso)).status, 200);
  const conf = (await s.call("GET", "/api/sso")).body;
  assert.equal(conf.sso.clientSecret, "", "the secret isn't sent back");
  assert.equal(conf.redirectUri, `${s.base}/auth/sso/callback`);
  assert.deepEqual((await s.call("GET", "/api/status")).body.sso, { enabled: true, label: "Sign in with Test", only: false });

  // The admin's test run reports who signed in, without signing anyone in.
  assert.equal(await ssoFlow(s.call, "test"), "/settings?tab=signin");
  assert.equal((await s.call("GET", "/api/sso")).body.lastTest.subject, "user-1");

  // Someone new waits for approval, even with a matching email.
  const pat = s.client();
  assert.equal(await ssoFlow(pat), "/?sso=pending");
  const waiting = (await s.call("GET", "/api/users")).body.users.find((u) => u.status === "pending");
  assert.equal(waiting.email, "pat@example.test");
  assert.equal(waiting.sso, true);
  await s.call("PUT", `/api/users/${waiting.id}`, { status: "active" });
  assert.equal(await ssoFlow(pat), "/");
  assert.equal((await pat("GET", "/api/me")).body.account.email, "pat@example.test");

  // A forged signature is refused.
  idp.wrongKey = true;
  assert.equal(await ssoFlow(s.client()), "/?sso=failed");
  idp.wrongKey = false;

  // SSO only needs an admin to have signed in with SSO first.
  assert.equal((await s.call("PUT", "/api/sso", { ssoOnly: true })).status, 400);
  idp.user = { sub: "admin-1", email: "someone-else@example.test", name: "Admin" };
  assert.equal(await ssoFlow(s.call, "link"), "/preferences?sso=linked");
  assert.equal((await s.call("GET", "/api/me/sign-in")).body.linked, true);
  const adminBrowser = s.client();
  assert.equal(await ssoFlow(adminBrowser), "/");
  assert.equal((await adminBrowser("GET", "/api/me")).body.account.email, "admin@example.test");
  assert.equal((await s.call("PUT", "/api/sso", { ssoOnly: true })).status, 200);
  assert.equal((await s.client()("POST", "/api/auth/sign-in", { email: "admin@example.test", password: "a-test-password" })).status, 403);

  // A recovery key gets in once.
  const { key } = (await s.call("POST", "/api/me/recovery-key", {})).body;
  assert.match(key, /^[A-Z2-9]{5}(-[A-Z2-9]{5}){3}$/);
  const lost = s.client();
  assert.equal((await lost("POST", "/api/auth/recover", { email: "admin@example.test", key: "WRONG-KEY" })).status, 401);
  assert.equal((await lost("POST", "/api/auth/recover", { email: "admin@example.test", key: key.toLowerCase() })).status, 200);
  assert.equal((await lost("GET", "/api/me")).status, 200);
  assert.equal((await s.client()("POST", "/api/auth/recover", { email: "admin@example.test", key })).status, 401, "used up");

  // Unlinking needs a password to fall back on; Pat has none.
  assert.equal((await s.call("DELETE", `/api/users/${waiting.id}/sso`)).status, 400);
  assert.equal((await s.call("DELETE", "/api/me/sso")).status, 200);
});

test("an admin can join a waiting SSO sign-in to an existing account", async (t) => {
  const idp = await fakeProvider();
  t.after(idp.close);
  const s = await start();
  t.after(s.stop);
  await s.call("PUT", "/api/sso", { issuer: idp.issuer, clientId: "byt-client", clientSecret: "byt-secret", enabled: true });
  const sam = (await s.call("POST", "/api/users", { name: "Sam", email: "sam@example.test", password: "sams-test-pass", role: "member" })).body.user;
  idp.user = { sub: "sam-sub", email: "sam@example.test", name: "Sam" };
  const browser = s.client();
  assert.equal(await ssoFlow(browser), "/?sso=pending");
  const waiting = (await s.call("GET", "/api/users")).body.users.find((u) => u.status === "pending");
  assert.notEqual(waiting.email, "sam@example.test", "an email already in use isn't reused");
  await s.call("POST", `/api/users/${waiting.id}/link`, { to: sam.id });
  assert.equal(await ssoFlow(browser), "/");
  assert.equal((await browser("GET", "/api/me")).body.account.id, sam.id);
});

test("updates: checks GitHub, asks the helper, and backs up first", async (t) => {
  const s = await start();
  t.after(s.stop);
  assert.equal((await s.call("POST", "/api/updates/apply", {})).status, 400, "nothing newer known");
  s.database.prepare("INSERT INTO settings (key, value) VALUES ('updateCheck', ?)").run(JSON.stringify({ latest: "v9.0.0", notes: "Big things", checkedAt: Date.now() }));
  let st = (await s.call("GET", "/api/updates")).body;
  assert.deepEqual([st.available, st.latest], [true, "v9.0.0"]);
  st = (await s.call("POST", "/api/updates/apply", {})).body;
  assert.equal(st.request.version, "v9.0.0");
  assert.match(st.request.backup, /^better-yt-pre-update-.*-v9\.0\.0\.db$/);
  assert.ok(fs.existsSync(path.join(s.config.dataDir, "update", "request.json")));
  assert.ok(fs.existsSync(path.join(s.config.dataDir, "backups", st.request.backup)));
  await s.call("PUT", "/api/updates/settings", { autoUpdate: true });
  assert.match(fs.readFileSync(path.join(s.config.dataDir, "update", "config.json"), "utf8"), /"autoUpdate": true/);
  assert.equal((await s.call("DELETE", "/api/updates/apply")).body.request, null);
});
