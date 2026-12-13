/**
 * Keeps yt-dlp itself installed and up to date in data/bin. YouTube changes
 * often and yt-dlp follows within days, so an old copy soon stops working.
 *
 * - stable: yt-dlp/yt-dlp releases; nightly: yt-dlp/yt-dlp-nightly-builds,
 *   where YouTube fixes land first.
 * - Every download is checked against the release's SHA2-256SUMS before it
 *   replaces the working copy.
 */
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const H = require("./http");
const ytdlp = require("./ytdlp");

const REPOS = { stable: "yt-dlp/yt-dlp", nightly: "yt-dlp/yt-dlp-nightly-builds" };
const CHECK_EVERY_MS = 24 * 60 * 60 * 1000;
const MAX_BYTES = 200 * 1024 * 1024;

/** The release file for this computer. */
function assetName(platform = process.platform, arch = process.arch) {
  if (platform === "darwin") return "yt-dlp_macos";
  if (platform === "win32") return "yt-dlp.exe";
  return arch === "arm64" ? "yt-dlp_linux_aarch64" : "yt-dlp_linux";
}

function createYtdlpInstaller({ config, settings, log, autoCheck = true, fetchImpl = fetch }) {
  const dir = path.join(config.dataDir, "bin");
  const target = path.join(dir, process.platform === "win32" ? "yt-dlp.exe" : "yt-dlp");
  const api = (config.ytdlpReleasesApi || "https://api.github.com").replace(/\/+$/, "");
  const job = { running: false, error: null, last: null };
  let version = null;
  let checked = false;
  let checking = null;

  const channel = () => (settings.get("ytdlpChannel", "stable") === "nightly" ? "nightly" : "stable");
  const source = () => (config.ytdlpPath ? "env" : fs.existsSync(target) ? "data" : "system");

  /** Asks yt-dlp its version (slow to start, so one question at a time, remembered). */
  function currentVersion() {
    if (!checking) {
      checking = ytdlp.run(config, ["--version"], { timeoutMs: 30000 })
        .then((v) => v.trim(), () => null)
        .then((v) => { version = v; checked = true; checking = null; return v; });
    }
    return checking;
  }

  async function latest(ch = channel()) {
    const res = await fetchImpl(`${api}/repos/${REPOS[ch]}/releases/latest`, { headers: { accept: "application/vnd.github+json", "user-agent": "better-yt" }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new Error(`GitHub answered ${res.status} when asked for the latest yt-dlp.`);
    const r = await res.json();
    const want = assetName();
    const asset = (r.assets || []).find((a) => a.name === want);
    const sums = (r.assets || []).find((a) => a.name === "SHA2-256SUMS");
    if (!asset || !sums) throw new Error(`The yt-dlp release ${r.tag_name} has no ${want} or checksums.`);
    return { tag: r.tag_name, url: asset.browser_download_url, sumsUrl: sums.browser_download_url, name: want };
  }

  async function bytes(url) {
    const res = await fetchImpl(url, { headers: { "user-agent": "better-yt" }, signal: AbortSignal.timeout(5 * 60 * 1000) });
    if (!res.ok) throw new Error(`Downloading ${path.basename(new URL(url).pathname)} failed (${res.status}).`);
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > MAX_BYTES) throw new Error("The yt-dlp download is unexpectedly large.");
    return buf;
  }

  /** Downloads, checks and installs the latest yt-dlp. Returns the new version. */
  async function install({ ch = channel(), force = false } = {}) {
    if (job.running) throw new Error("yt-dlp is already being updated.");
    job.running = true;
    job.error = null;
    try {
      const rel = await latest(ch);
      const have = source() === "data" ? await currentVersion() : null;
      if (!force && have && rel.tag.replace(/^v/, "") === have) {
        job.last = { at: Date.now(), result: `Already up to date (${have}).` };
        return have;
      }
      const [file, sums] = await Promise.all([bytes(rel.url), bytes(rel.sumsUrl)]);
      const line = sums.toString("utf8").split("\n").find((l) => l.trim().endsWith(` ${rel.name}`) || l.trim().endsWith(`*${rel.name}`));
      const expected = line ? line.trim().split(/\s+/)[0].toLowerCase() : null;
      const actual = crypto.createHash("sha256").update(file).digest("hex");
      if (!expected || expected !== actual) throw new Error("The downloaded yt-dlp didn’t match its published checksum, so it wasn’t installed.");
      fs.mkdirSync(dir, { recursive: true });
      const tmp = `${target}.new`;
      fs.writeFileSync(tmp, file, { mode: 0o755 });
      // Check the new copy runs before it replaces the working one.
      let v;
      try {
        v = (await ytdlp.run({ ...config, ytdlpPath: tmp }, ["--version"], { timeoutMs: 60000 })).trim();
      } catch (err) {
        fs.rmSync(tmp, { force: true });
        throw new Error(`The new yt-dlp didn’t start: ${err.message}`);
      }
      fs.renameSync(tmp, target);
      settings.set("ytdlpInstalled", { version: v, channel: ch, at: Date.now() });
      version = v;
      checked = true;
      job.last = { at: Date.now(), result: `Installed yt-dlp ${v} (${ch}).` };
      log(`[yt-dlp] installed ${v} (${ch})`);
      return v;
    } catch (err) {
      job.error = err.message;
      job.last = { at: Date.now(), result: err.message };
      log(`[yt-dlp] update failed: ${err.message}`);
      throw err;
    } finally {
      job.running = false;
    }
  }

  async function state() {
    if (!checked) currentVersion();
    return {
      version, checking: !checked, source: source(), path: source() === "env" ? config.ytdlpPath : source() === "data" ? target : "yt-dlp",
      channel: channel(), autoUpdate: settings.get("ytdlpAutoUpdate", true), updating: job.running, error: job.error, last: job.last,
    };
  }

  // On start: install if there's none at all; then keep it current once a day.
  let timer = null;
  if (autoCheck && !config.offline) {
    const tick = async () => {
      try {
        const missing = !(await currentVersion());
        if (missing || (settings.get("ytdlpAutoUpdate", true) && source() !== "env")) await install();
      } catch { /* logged */ }
      timer = setTimeout(tick, CHECK_EVERY_MS);
      timer.unref();
    };
    timer = setTimeout(tick, 5000);
    timer.unref();
  }

  return { install, state, currentVersion, close: () => clearTimeout(timer) };
}

// ---------------- YouTube cookies ----------------

/** Checks a cookies.txt (Netscape format) and counts its YouTube cookies. */
function checkCookies(text) {
  const t = String(text || "");
  if (!t.trim()) throw new Error("The file is empty.");
  if (t.length > 1024 * 1024) throw new Error("That file is too large for a cookies file.");
  let youtube = 0;
  let lines = 0;
  for (const raw of t.split(/\r?\n/)) {
    const line = raw.startsWith("#HttpOnly_") ? raw.slice(10) : raw;
    if (!line.trim() || line.startsWith("#")) continue;
    const f = line.split("\t");
    if (f.length < 7) throw new Error("This doesn’t look like a cookies.txt file (Netscape format). Export it with a browser extension such as “Get cookies.txt LOCALLY”.");
    lines++;
    if (/(^|\.)youtube\.com$/i.test(f[0].trim())) youtube++;
  }
  if (!lines) throw new Error("The file has no cookies in it.");
  if (!youtube) throw new Error("The file has no YouTube cookies. Sign in to YouTube in that browser, then export again.");
  return { youtube, lines };
}

function registerYtdlp({ router, config, settings, installer, admin }) {
  const cookieFile = ytdlp.cookiesPath(config);

  router.get("/api/ytdlp", async (req) => (admin(req), await installer.state()));
  router.post("/api/ytdlp/update", async (req) => {
    admin(req);
    installer.install({ force: true }).catch(() => {});
    await new Promise((r) => setTimeout(r, 50));
    return installer.state();
  });
  router.put("/api/ytdlp/settings", async (req) => {
    admin(req);
    const b = await H.readJson(req);
    if (b.channel !== undefined) {
      if (!["stable", "nightly"].includes(b.channel)) throw new H.HttpError(400, "Choose stable or nightly.");
      settings.set("ytdlpChannel", b.channel);
    }
    if (b.autoUpdate !== undefined) settings.set("ytdlpAutoUpdate", b.autoUpdate === true);
    return installer.state();
  });

  const cookieState = () => {
    try {
      const st = fs.statSync(cookieFile);
      return { saved: true, at: st.mtimeMs, ...checkCookies(fs.readFileSync(cookieFile, "utf8")) };
    } catch {
      return { saved: false };
    }
  };
  router.get("/api/cookies", (req) => (admin(req), cookieState()));
  router.put("/api/cookies", async (req) => {
    admin(req);
    const { text } = await H.readJson(req, { maxBytes: 2 * 1024 * 1024 });
    try { checkCookies(text); } catch (err) { throw new H.HttpError(400, err.message); }
    fs.mkdirSync(path.dirname(cookieFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(cookieFile, text, { mode: 0o600 });
    return cookieState();
  });
  router.delete("/api/cookies", (req) => {
    admin(req);
    fs.rmSync(cookieFile, { force: true });
    return cookieState();
  });
}

module.exports = { createYtdlpInstaller, registerYtdlp, checkCookies, assetName, REPOS };
