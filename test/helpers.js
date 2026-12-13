const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { load } = require("../src/config");
const db = require("../src/db");
const { createApp } = require("../src/app");

const FAKE = path.join(__dirname, "fake-yt-dlp.js");
fs.chmodSync(FAKE, 0o755);

async function start(env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "byt-dl-"));
  const config = load({ BETTER_YT_DATA_DIR: path.join(dir, "data"), BETTER_YT_MEDIA_DIR: path.join(dir, "media"), BETTER_YT_OFFLINE: "1", YTDLP_PATH: FAKE, ...env });
  const database = db.open(config.dbFile);
  const lines = [];
  const app = createApp({ config, db: database, log: (l) => lines.push(l), sleep: () => Promise.resolve(), autoCheck: false });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = "";
  async function call(method, url, body, headers = {}) {
    const res = await fetch(base + url, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(cookie ? { cookie } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
    const set = res.headers.get("set-cookie");
    if (set) cookie = set.split(";")[0];
    const type = res.headers.get("content-type") || "";
    return { status: res.status, headers: res.headers, body: type.includes("json") ? await res.json() : await res.text() };
  }
  const code = /setup code: (\S+)/.exec(lines.join("\n"))[1];
  await call("POST", "/api/setup/complete", { code, admin: { name: "Admin", email: "admin@example.test", password: "a-test-password" }, settings: { comments: true } });
  async function until(check, ms = 5000) {
    const end = Date.now() + ms;
    for (;;) {
      const s = (await call("GET", "/api/downloads")).body;
      if (check(s)) return s;
      if (Date.now() > end) throw new Error("timed out: " + JSON.stringify(s));
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  const stop = async () => {
    await app.close();
    await new Promise((r) => server.close(r));
    database.close();
    fs.rmSync(dir, { recursive: true, force: true });
  };
  return { call, until, stop, config, database, lines, app };
}

module.exports = { start };
