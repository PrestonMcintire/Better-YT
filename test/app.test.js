const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { load } = require("../src/config");
const db = require("../src/db");
const { createApp } = require("../src/app");

/** A fresh server on a random port with its own database and folders. */
async function start() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "byt-test-"));
  const config = load({ BETTER_YT_DATA_DIR: path.join(dir, "data"), BETTER_YT_MEDIA_DIR: path.join(dir, "media"), BETTER_YT_OFFLINE: "1" });
  const database = db.open(config.dbFile);
  const lines = [];
  const app = createApp({ config, db: database, log: (l) => lines.push(l) });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = "";
  async function call(method, url, body, headers = {}) {
    const res = await fetch(base + url, {
      method,
      headers: { ...(body ? { "content-type": "application/json" } : {}), ...(cookie ? { cookie } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0];
    const type = res.headers.get("content-type") || "";
    return { status: res.status, headers: res.headers, body: type.includes("json") ? await res.json() : await res.text() };
  }
  const code = () => /setup code: (\S+)/.exec(lines.join("\n"))?.[1];
  const stop = async () => { await app.close(); await new Promise((r) => server.close(r)); database.close(); fs.rmSync(dir, { recursive: true, force: true }); };
  return { call, code, lines, stop, forgetCookie: () => (cookie = ""), config };
}

const admin = { name: "Preston", email: "admin@example.test", password: "a-test-password" };

test("a new server asks for setup and prints a code", async (t) => {
  const s = await start();
  t.after(s.stop);
  assert.match(s.code(), /^[A-Z2-9]{4}-[A-Z2-9]{4}$/);
  const status = await s.call("GET", "/api/status");
  assert.equal(status.body.configured, false);
  assert.equal(status.body.account, null);
  assert.equal((await s.call("GET", "/api/me")).status, 401);
});

test("the setup code is required, and checked loosely for typing", async (t) => {
  const s = await start();
  t.after(s.stop);
  assert.equal((await s.call("POST", "/api/setup/code", { code: "AAAA-AAAA" })).status, 401);
  assert.equal((await s.call("POST", "/api/setup/code", { code: s.code().toLowerCase().replace("-", " ") })).status, 200);
  const checks = await s.call("POST", "/api/setup/checks", { code: s.code() });
  assert.equal(checks.status, 200);
  assert.ok(checks.body.checks.find((c) => c.id === "media").ok);
  assert.equal(checks.body.checks.find((c) => c.id === "internet").detail, "skipped");
  assert.equal((await s.call("POST", "/api/setup/checks", { code: "nope" })).status, 401);
});

test("too many wrong codes replace the code", async (t) => {
  const s = await start();
  t.after(s.stop);
  const first = s.code();
  for (let i = 0; i < 10; i++) await s.call("POST", "/api/setup/code", { code: "WRONG-CODE" });
  const second = /setup code: (\S+)\s+\(too many/.exec(s.lines.join("\n"))?.[1];
  assert.ok(second && second !== first);
  assert.equal((await s.call("POST", "/api/setup/code", { code: first })).status, 401);
  assert.equal((await s.call("POST", "/api/setup/code", { code: second })).status, 200);
});

test("finishing setup creates the admin, signs in, and can't be repeated", async (t) => {
  const s = await start();
  t.after(s.stop);
  const bad = await s.call("POST", "/api/setup/complete", { code: s.code(), admin: { ...admin, password: "short" } });
  assert.equal(bad.status, 400);
  assert.match(bad.body.error, /8 characters/);

  const done = await s.call("POST", "/api/setup/complete", { code: s.code(), admin, settings: { cache: "100 GB", quality: "720p", comments: false, stream: true, evil: "x" } });
  assert.equal(done.status, 200);
  assert.equal(done.body.account.role, "admin");
  assert.equal(done.body.account.password_hash, undefined);
  assert.match(done.headers.get("set-cookie"), /byt_session=.+HttpOnly; SameSite=Lax/);

  const me = await s.call("GET", "/api/me");
  assert.equal(me.body.account.email, admin.email);
  assert.equal((await s.call("GET", "/api/status")).body.configured, true);

  const again = await s.call("POST", "/api/setup/complete", { code: s.code(), admin: { ...admin, email: "x@example.test" } });
  assert.equal(again.status, 409);
});

test("sign in, sign out and wrong passwords", async (t) => {
  const s = await start();
  t.after(s.stop);
  await s.call("POST", "/api/setup/complete", { code: s.code(), admin });
  await s.call("POST", "/api/auth/sign-out", {});
  assert.equal((await s.call("GET", "/api/me")).status, 401);

  const wrong = await s.call("POST", "/api/auth/sign-in", { email: admin.email, password: "not-the-password" });
  assert.equal(wrong.status, 401);
  const unknown = await s.call("POST", "/api/auth/sign-in", { email: "nobody@example.test", password: "whatever-123" });
  assert.equal(unknown.body.error, wrong.body.error);

  const ok = await s.call("POST", "/api/auth/sign-in", { email: admin.email.toUpperCase(), password: admin.password });
  assert.equal(ok.status, 200);
  assert.equal((await s.call("GET", "/api/me")).status, 200);
});

test("repeated wrong passwords are slowed down", async (t) => {
  const s = await start();
  t.after(s.stop);
  await s.call("POST", "/api/setup/complete", { code: s.code(), admin });
  s.forgetCookie();
  for (let i = 0; i < 10; i++) await s.call("POST", "/api/auth/sign-in", { email: admin.email, password: "wrong-wrong" });
  const blocked = await s.call("POST", "/api/auth/sign-in", { email: admin.email, password: admin.password });
  assert.equal(blocked.status, 429);
});

test("writes from other sites and non-JSON bodies are refused", async (t) => {
  const s = await start();
  t.after(s.stop);
  const cross = await s.call("POST", "/api/setup/code", { code: s.code() }, { origin: "https://evil.example" });
  assert.equal(cross.status, 403);
  const form = await s.call("POST", "/api/auth/sign-in", null, { "content-type": "application/x-www-form-urlencoded" });
  assert.equal(form.status, 415);
});

test("pages fall back to the app, and files can't be read outside it", async (t) => {
  const s = await start();
  t.after(s.stop);
  const page = await s.call("GET", "/watch-later");
  assert.equal(page.status, 200);
  assert.match(page.body, /<div id="app"/);
  assert.match(page.headers.get("content-security-policy"), /default-src 'self'/);
  assert.equal((await s.call("GET", "/../package.json")).status, 404);
  assert.equal((await s.call("GET", "/%2e%2e/package.json")).status, 404);
  assert.equal((await s.call("GET", "/api/nope")).status, 404);
});

test("migrations run once and survive reopening", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "byt-db-"));
  const file = path.join(dir, "t.db");
  db.open(file).close();
  const again = db.open(file);
  assert.equal(again.prepare("SELECT COUNT(*) n FROM migrations").get().n, db.MIGRATIONS.length);
  again.close();
  fs.rmSync(dir, { recursive: true });
});
