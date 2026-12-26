const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { load } = require("../src/config");
const db = require("../src/db");
const { createApp } = require("../src/app");

const FAKE = path.join(__dirname, "fake-yt-dlp.js");
fs.chmodSync(FAKE, 0o755);
const FAKE_FFMPEG = path.join(__dirname, "fake-ffmpeg.js");
fs.chmodSync(FAKE_FFMPEG, 0o755);

async function start(env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "byt-dl-"));
  const config = load({ BETTER_YT_DATA_DIR: path.join(dir, "data"), BETTER_YT_MEDIA_DIR: path.join(dir, "media"), BETTER_YT_OFFLINE: "1", YTDLP_PATH: FAKE, FFMPEG_PATH: FAKE_FFMPEG, ...env });
  const database = db.open(config.dbFile);
  const lines = [];
  const app = createApp({ config, db: database, log: (l) => lines.push(l), sleep: () => Promise.resolve(), autoCheck: false });
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  /** A browser of its own: cookies are kept per client. */
  function client() {
    const jar = new Map();
    return async function call(method, url, body, headers = {}, { redirect = "follow" } = {}) {
      const cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
      const res = await fetch(url.startsWith("http") ? url : base + url, { method, redirect, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(cookie ? { cookie } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined });
      for (const set of res.headers.getSetCookie()) {
        const [pair, ...attrs] = set.split(";");
        const i = pair.indexOf("=");
        const name = pair.slice(0, i).trim();
        if (/max-age=0/i.test(attrs.join(";"))) jar.delete(name); else jar.set(name, pair.slice(i + 1));
      }
      const type = res.headers.get("content-type") || "";
      return { status: res.status, headers: res.headers, body: type.includes("json") ? await res.json() : await res.text() };
    };
  }
  const call = client();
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
  return { call, client, base, until, stop, config, database, lines, app, server };
}

module.exports = { start };
