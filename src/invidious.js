/**
 * Streaming through your own Invidious (with invidious-companion): play a
 * video without downloading it. Off by default. Better-YT only talks to the
 * Invidious address set in Server settings; Invidious does the talking to
 * YouTube. If it's off or fails, videos are downloaded as before.
 *
 * Only single-file streams (video and sound together) are used, so the
 * browser can play them directly; YouTube usually offers these up to 360p,
 * sometimes 720p.
 */
const { Readable } = require("node:stream");
const H = require("./http");
const { VIDEO_ID } = require("./lib/links");

const DETAILS_MS = 60 * 60 * 1000;
const PASS_HEADERS = ["content-type", "content-length", "content-range", "accept-ranges", "last-modified", "etag"];

/** Says in plain words why an address couldn't be reached. */
function explain(err, address) {
  const code = err?.cause?.code || err?.cause?.errors?.[0]?.code || err?.code;
  let host = address;
  try { host = new URL(address).hostname; } catch { /* keep the address */ }
  if (err?.name === "TimeoutError") return "No answer within 10 seconds. Check the address, and that Invidious is running.";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") {
    return `There’s no computer called “${host}” from where Better-YT runs. The name “invidious” only works when Better-YT and Invidious run in the same Docker Compose setup; otherwise use the address of the computer running Invidious, like http://192.168.1.20:3000.`;
  }
  if (code === "ECONNREFUSED") return `${host} answered, but nothing is listening on that port. Is Invidious running, and is the port right?`;
  if (code === "EHOSTUNREACH" || code === "ENETUNREACH") return `${host} can’t be reached from where Better-YT runs.`;
  if (/CERT|SSL|TLS/i.test(String(code))) return `${host}’s https certificate wasn’t accepted (${code}).`;
  return err?.message === "fetch failed" ? `Couldn’t connect to ${host}${code ? ` (${code})` : ""}.` : err?.message || "It didn’t answer.";
}

function createInvidious({ settings, log, fetchImpl = fetch }) {
  const conf = () => ({ enabled: settings.get("streaming", false) === true, url: String(settings.get("invidiousUrl", "") || "").replace(/\/+$/, "") });
  const details = new Map();

  function base() {
    const c = conf();
    if (!c.enabled || !c.url) return null;
    return new URL(c.url);
  }

  async function getJson(u, ms = 15000) {
    const res = await fetchImpl(u, { headers: { accept: "application/json", "user-agent": "better-yt" }, redirect: "error", signal: AbortSignal.timeout(ms) });
    if (!res.ok) {
      let msg = `Invidious answered ${res.status}.`;
      try { const j = await res.json(); if (j.error) msg = `Invidious: ${j.error}`; } catch { /* not JSON */ }
      throw new Error(msg);
    }
    return res.json();
  }

  /** The playable single-file streams for a video, best first. */
  async function streams(id) {
    const b = base();
    if (!b) throw new Error("Streaming is turned off.");
    const hit = details.get(id);
    if (hit && Date.now() - hit.at < DETAILS_MS) return hit.value;
    const v = await getJson(new URL(`/api/v1/videos/${id}?local=true&fields=title,author,authorId,lengthSeconds,formatStreams`, b));
    const formats = (v.formatStreams || [])
      .filter((f) => f && f.url && /^video\/(mp4|webm)/.test(f.type || ""))
      .map((f) => ({ itag: String(f.itag), label: f.qualityLabel || f.quality || "", height: Number.parseInt(f.resolution || f.qualityLabel || "0", 10) || 0, type: String(f.type).split(";")[0], url: f.url }))
      .sort((a, b2) => b2.height - a.height || (a.type === "video/mp4" ? -1 : 1));
    if (!formats.length) throw new Error("Invidious has no playable stream for this video.");
    const value = { title: v.title || null, channel: v.author || null, channelId: v.authorId || null, duration: v.lengthSeconds || null, formats };
    details.set(id, { at: Date.now(), value });
    if (details.size > 500) details.delete(details.keys().next().value);
    return value;
  }

  /**
   * Where to fetch a stream from. Invidious may name its public address in
   * stream links; the path is kept and the configured address used, so
   * Better-YT never fetches from anywhere else.
   */
  function onInstance(link) {
    const b = base();
    const u = new URL(link, b);
    return new URL(u.pathname + u.search, b);
  }

  /** Copies a stream from Invidious to the browser, passing Range through. */
  async function relay(req, res, id, itag) {
    let s;
    try {
      s = await streams(id);
    } catch (err) {
      throw new H.HttpError(502, err.message);
    }
    const f = s.formats.find((x) => x.itag === itag) || s.formats[0];
    let target = onInstance(f.url);
    const headers = { "user-agent": "better-yt" };
    if (req.headers.range) headers.range = req.headers.range;
    const controller = new AbortController();
    req.on("close", () => controller.abort());
    let upstream;
    for (let hop = 0; hop < 4; hop++) {
      try {
        upstream = await fetchImpl(target, { headers, redirect: "manual", signal: controller.signal });
      } catch (err) {
        if (controller.signal.aborted) return res.destroy();
        throw new H.HttpError(502, explain(err, base().href));
      }
      if (upstream.status < 300 || upstream.status >= 400) break;
      const next = upstream.headers.get("location");
      if (!next) break;
      target = onInstance(new URL(next, target).href);
    }
    if (upstream.status >= 300 && upstream.status < 400) throw new H.HttpError(502, "Invidious kept redirecting.");
    if (!upstream.ok && upstream.status !== 206) {
      details.delete(id);
      throw new H.HttpError(502, `Invidious couldn’t stream it (${upstream.status}).`);
    }
    const out = { "Cache-Control": "private, no-store" };
    for (const k of PASS_HEADERS) { const v = upstream.headers.get(k); if (v) out[k] = v; }
    if (!out["content-type"]?.startsWith("video/")) out["content-type"] = f.type;
    res.writeHead(upstream.status, out);
    if (req.method === "HEAD" || !upstream.body) return res.end();
    Readable.fromWeb(upstream.body).on("error", () => res.destroy()).pipe(res);
  }

  /** For the Test button: is the instance reachable and able to read a video? */
  async function test(url) {
    const u = new URL(String(url).replace(/\/+$/, ""));
    let stats;
    try {
      stats = await getJson(new URL("/api/v1/stats", u), 10000);
    } catch (err) {
      throw new Error(explain(err, u.href));
    }
    return { version: stats.software?.version || null, name: stats.software?.name || "invidious" };
  }

  return { conf, streams, relay, test, enabled: () => Boolean(base()) };
}

function registerInvidious({ router, settings, invidious, signedIn, admin, log }) {
  router.get("/api/stream/:id", async (req) => {
    signedIn(req);
    if (!VIDEO_ID.test(req.params.id)) throw new H.HttpError(404, "Not found.");
    if (!invidious.enabled()) return { available: false, reason: "off" };
    try {
      const s = await invidious.streams(req.params.id);
      return { available: true, formats: s.formats.map(({ itag, label, type }) => ({ itag, label, type })), title: s.title, duration: s.duration };
    } catch (err) {
      log(`[invidious] ${req.params.id}: ${err.message}`);
      return { available: false, reason: err.message };
    }
  });

  router.get("/api/invidious", (req) => (admin(req), invidious.conf()));
  router.put("/api/invidious", async (req) => {
    admin(req);
    const b = await H.readJson(req);
    if (b.url !== undefined) {
      const url = String(b.url).trim().replace(/\/+$/, "");
      if (url && !/^https?:\/\/[^\s/?#]+(:\d{1,5})?(\/[^\s?#]*)?$/.test(url)) throw new H.HttpError(400, "Enter the Invidious address, like http://invidious:3000.");
      settings.set("invidiousUrl", url);
    }
    if (b.enabled !== undefined) {
      if (b.enabled === true && !invidious.conf().url) throw new H.HttpError(400, "Enter the Invidious address first.");
      settings.set("streaming", b.enabled === true);
    }
    return invidious.conf();
  });
  router.post("/api/invidious/test", async (req) => {
    admin(req);
    const { url } = await H.readJson(req);
    try {
      return { ok: true, ...(await invidious.test(url || invidious.conf().url)) };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  });
}

module.exports = { createInvidious, registerInvidious, explain };
