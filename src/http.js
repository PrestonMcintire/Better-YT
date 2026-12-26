/**
 * A small HTTP layer on Node's built-in server: routes, JSON bodies,
 * cookies, static files and security headers. No framework needed.
 */
const fs = require("node:fs");
const path = require("node:path");
const { pipeline } = require("node:stream");

/** Sends a file; a read error or a disconnected client ends only this response. */
function sendFile(file, res, options) {
  const stream = options ? fs.createReadStream(file, options) : fs.createReadStream(file);
  pipeline(stream, res, (err) => {
    if (err && err.code !== "ERR_STREAM_PREMATURE_CLOSE") res.destroy();
  });
  return res;
}

const MAX_BODY = 1024 * 1024;
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".ico": "image/x-icon",
  ".json": "application/json",
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

function parseCookies(header) {
  const out = Object.create(null);
  for (const part of String(header || "").split(";")) {
    const i = part.indexOf("=");
    if (i < 1) continue;
    const key = part.slice(0, i).trim();
    try {
      out[key] = decodeURIComponent(part.slice(i + 1).trim());
    } catch {
      /* ignore a malformed cookie */
    }
  }
  return out;
}

function readJson(req, { maxBytes = MAX_BODY } = {}) {
  return new Promise((resolve, reject) => {
    const type = String(req.headers["content-type"] || "");
    if (!type.startsWith("application/json")) return reject(new HttpError(415, "Send JSON."));
    let size = 0;
    const chunks = [];
    let tooLarge = false;
    req.on("data", (c) => {
      size += c.length;
      if (tooLarge) {
        // Read and drop the rest so the answer reaches the browser; give up on a flood.
        if (size > maxBytes * 16) req.destroy();
        return;
      }
      if (size > maxBytes) {
        tooLarge = true;
        chunks.length = 0;
        reject(new HttpError(413, "That request is too large."));
      } else chunks.push(c);
    });
    req.on("end", () => {
      if (tooLarge) return;
      if (!size) return resolve({});
      try {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        resolve(body && typeof body === "object" && !Array.isArray(body) ? body : {});
      } catch {
        reject(new HttpError(400, "That request isn't valid JSON."));
      }
    });
    req.on("error", reject);
  });
}

function securityHeaders(res) {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Referrer-Policy", "same-origin");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self'; script-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'"
  );
}

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(body);
}

/**
 * Blocks cross-site form posts: a write must come from this site's own pages.
 * Browsers always send Origin on cross-site POSTs.
 */
function sameOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function createRouter() {
  const routes = [];
  const add = (method) => (pattern, handler) => {
    const keys = [];
    const re = new RegExp(
      "^" + pattern.replace(/:(\w+)/g, (_, k) => (keys.push(k), "([^/]+)")) + "/?$"
    );
    routes.push({ method, re, keys, handler });
  };

  function match(method, pathname) {
    for (const r of routes) {
      if (r.method !== method) continue;
      const m = r.re.exec(pathname);
      if (m) return { handler: r.handler, params: Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])])) };
    }
    return null;
  }

  return { get: add("GET"), post: add("POST"), put: add("PUT"), delete: add("DELETE"), match };
}

/** Serves files from `dir` without ever leaving it. */
function serveStatic(dir, req, res, pathname) {
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    return false;
  }
  const file = path.resolve(dir, "." + rel);
  if (!file.startsWith(dir + path.sep)) return false;
  let stat;
  try {
    stat = fs.statSync(file);
  } catch {
    return false;
  }
  if (!stat.isFile()) return false;
  res.writeHead(200, {
    "Content-Type": TYPES[path.extname(file)] || "application/octet-stream",
    "Content-Length": stat.size,
    "Cache-Control": "no-cache",
  });
  if (req.method === "HEAD") res.end();
  else sendFile(file, res);
  return true;
}

module.exports = { HttpError, sendFile, parseCookies, readJson, sendJson, securityHeaders, sameOrigin, createRouter, serveStatic };
