/**
 * Updates from tagged GitHub releases. The app only checks and asks: it
 * writes a request file in the data folder, and the small host helper
 * (scripts/update.sh) does the backup, download, restart, health check and
 * rollback. The app never gets Docker access.
 */
const fs = require("node:fs");
const path = require("node:path");
const H = require("./http");

const CHECK_EVERY_MS = 12 * 60 * 60 * 1000;

/** Compares versions like 2.1.0 and 2.0.0-dev; a pre-release sorts before its release. */
function compare(a, b) {
  const parse = (v) => {
    const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(String(v || "").trim());
    return m ? { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] || null } : null;
  };
  const x = parse(a);
  const y = parse(b);
  if (!x || !y) return 0;
  for (let i = 0; i < 3; i++) if (x.nums[i] !== y.nums[i]) return x.nums[i] < y.nums[i] ? -1 : 1;
  if (x.pre === y.pre) return 0;
  if (!x.pre) return 1;
  if (!y.pre) return -1;
  return x.pre < y.pre ? -1 : 1;
}

function registerUpdates({ router, config, settings, snapshots, admin, log, autoCheck = true, fetchImpl = fetch }) {
  const dir = path.join(config.dataDir, "update");
  const file = (name) => path.join(dir, name);
  const readJson = (name) => { try { return JSON.parse(fs.readFileSync(file(name), "utf8")); } catch { return null; } };
  const writeJson = (name, value) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(file(name), JSON.stringify(value, null, 2)); };

  async function check() {
    const repo = config.updateRepo;
    const headers = { accept: "application/vnd.github+json", "user-agent": "better-yt-update-check" };
    if (config.updateToken) headers.authorization = `Bearer ${config.updateToken}`;
    let result;
    try {
      if (config.offline) throw new Error("Better-YT is set to offline.");
      const res = await fetchImpl(`https://api.github.com/repos/${repo}/releases/latest`, { headers, signal: AbortSignal.timeout(10000) });
      if (res.status === 404) throw new Error("No releases found. The repository may be private or have no releases yet.");
      if (!res.ok) throw new Error(`GitHub answered ${res.status}.`);
      const r = await res.json();
      if (!/^v?\d+\.\d+\.\d+/.test(r.tag_name || "")) throw new Error("The latest release has no version tag.");
      result = { latest: r.tag_name, notes: String(r.body || "").slice(0, 20000), url: r.html_url || null, publishedAt: r.published_at || null, error: null };
    } catch (err) {
      result = { ...(settings.get("updateCheck", {}) || {}), error: err.message };
    }
    result.checkedAt = Date.now();
    settings.set("updateCheck", result);
    return result;
  }

  function state() {
    const c = settings.get("updateCheck", {}) || {};
    return {
      current: config.version, repo: config.updateRepo,
      latest: c.latest || null, notes: c.notes || "", url: c.url || null, publishedAt: c.publishedAt || null, checkedAt: c.checkedAt || null, error: c.error || null,
      available: Boolean(c.latest && compare(c.latest, config.version) > 0),
      autoUpdate: settings.get("autoUpdate", false),
      request: readJson("request.json"),
      helper: readJson("status.json"),
    };
  }

  router.get("/api/updates", (req) => (admin(req), state()));
  router.post("/api/updates/check", async (req) => (admin(req), await check(), state()));

  router.put("/api/updates/settings", async (req) => {
    admin(req);
    const { autoUpdate } = await H.readJson(req);
    if (typeof autoUpdate !== "boolean") throw new H.HttpError(400, "Say on or off.");
    settings.set("autoUpdate", autoUpdate);
    writeJson("config.json", { autoUpdate, window: "02:00-05:00" });
    return state();
  });

  router.post("/api/updates/apply", (req) => {
    const a = admin(req);
    const s = state();
    if (!s.available) throw new H.HttpError(400, "There’s no newer version to install.");
    const backup = snapshots.make("pre-update", s.latest).name;
    writeJson("request.json", { version: s.latest, from: config.version, requestedAt: new Date().toISOString(), by: a.email, backup });
    log(`[update] ${a.email} asked for ${s.latest}; backup ${backup}`);
    return state();
  });

  router.delete("/api/updates/apply", (req) => {
    admin(req);
    try { fs.unlinkSync(file("request.json")); } catch { /* none */ }
    return state();
  });

  let timer = null;
  if (autoCheck) {
    timer = setTimeout(function loop() { check().catch(() => {}); timer = setTimeout(loop, CHECK_EVERY_MS); timer.unref(); }, 2 * 60 * 1000);
    timer.unref();
  }
  return { check, state, close: () => clearTimeout(timer) };
}

module.exports = { registerUpdates, compare };
