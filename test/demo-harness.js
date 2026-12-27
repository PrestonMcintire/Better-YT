/**
 * Loads demo/shim.js in Node, with just enough of a browser around it, so tests
 * can ask the demo's fake server the same questions the app asks.
 */
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const DEMO = path.join(__dirname, "..", "demo");

/** A class whose prototype has the given properties as setters, like a DOM element. */
function element(...props) {
  const C = class {};
  for (const p of props) Object.defineProperty(C.prototype, p, { configurable: true, get() { return this[`_${p}`]; }, set(v) { this[`_${p}`] = v; } });
  return C;
}

function loadDemo() {
  const store = () => { const m = new Map(); return { getItem: (k) => m.get(k) ?? null, setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k) }; };
  const files = fs.readdirSync(path.join(DEMO, "media"), { recursive: true }).map((f) => f.split(path.sep).join("/")).filter((f) => /\.(jpg|mp4)$/.test(f));
  // The demo loads its data with fetch; hand it the files from demo/.
  const realFetch = async (url) => {
    const name = new URL(url, "http://demo.test").pathname;
    if (name === "/demo-media/fixtures.json") return new Response(fs.readFileSync(path.join(DEMO, "fixtures.json")));
    if (name === "/demo-media/files.json") return new Response(JSON.stringify(files));
    throw new Error(`the demo fetched ${url}`);
  };
  const window = {
    BYT_BASE: "",
    fetch: realFetch,
    addEventListener() {},
    document: { addEventListener() {} },
    localStorage: store(),
    sessionStorage: store(),
    location: { origin: "http://demo.test", pathname: "/", href: "http://demo.test/" },
    History: class { pushState() {} replaceState() {} },
    Element: class { setAttribute() {} },
    HTMLImageElement: element("src"),
    HTMLMediaElement: element("src"),
    HTMLAnchorElement: element("href"),
    HTMLVideoElement: element("poster"),
    Response, URL, URLSearchParams, structuredClone, crypto, setTimeout, console,
  };
  window.window = window;
  vm.runInNewContext(fs.readFileSync(path.join(DEMO, "shim.js"), "utf8"), window, { filename: "demo/shim.js" });
  return {
    /** Asks the demo, as the app's api() does. */
    async call(method, url, body) {
      const res = await window.fetch(url, { method, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, body: await res.json() };
    },
    handles: (method, p) => window.__bytDemo.handles(method, p),
  };
}

module.exports = { loadDemo };
