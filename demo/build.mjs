// Builds the static demo into _site/: the real app from public/, demo/shim.js in
// front of it, and the demo data and files. No dependencies.
//
//   node demo/build.mjs                 site served at the root (for trying it locally)
//   node demo/build.mjs --base /Better-YT    site served under /Better-YT/ (GitHub Pages)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "_site");
const i = process.argv.indexOf("--base");
const base = (i > 0 ? process.argv[i + 1] : "").replace(/\/+$/, "");
if (base && !/^\/[\w.-]+(\/[\w.-]+)*$/.test(base)) throw new Error(`--base should look like /Better-YT, not ${base}`);

fs.rmSync(out, { recursive: true, force: true });
fs.cpSync(path.join(root, "public"), out, { recursive: true });

// The app reads location.pathname; the demo hands it the path without the base.
let swapped = 0;
for (const f of fs.readdirSync(path.join(out, "js"))) {
  const file = path.join(out, "js", f);
  const src = fs.readFileSync(file, "utf8");
  const next = src.replaceAll("location.pathname", "__byt.path");
  swapped += (src.length - next.length) / ("location.pathname".length - "__byt.path".length);
  fs.writeFileSync(file, next);
}
if (!swapped) throw new Error("Found no location.pathname in public/js: the demo’s path handling needs updating.");

const page = fs.readFileSync(path.join(out, "index.html"), "utf8");
const links = ['href="/icon.svg"', 'href="/app.css"', 'src="/js/main.js"'];
for (const l of links) if (!page.includes(l)) throw new Error(`index.html no longer has ${l}: update demo/build.mjs.`);
const html = links.reduce((p, l) => p.replace(l, l.replace('="/', `="${base}/`)), page)
  .replace("<title>Better-YT</title>", "<title>Better-YT demo</title>\n<meta name=\"description\" content=\"Try Better-YT, a self-hosted YouTube library, in your browser. The demo library is the Blender open movies (CC BY) and NASA videos, shown as still mock-ups.\">")
  .replace('<link rel="stylesheet"', `<script>window.BYT_BASE = ${JSON.stringify(base)};</script>\n<script src="${base}/demo-shim.js"></script>\n<link rel="stylesheet"`);
fs.writeFileSync(path.join(out, "index.html"), html);
// GitHub Pages answers unknown paths with 404.html, so /watch/… links still open the app.
fs.writeFileSync(path.join(out, "404.html"), html);

fs.copyFileSync(path.join(root, "demo", "shim.js"), path.join(out, "demo-shim.js"));
const media = path.join(out, "demo-media");
fs.cpSync(path.join(root, "demo", "media"), media, { recursive: true });
fs.copyFileSync(path.join(root, "demo", "fixtures.json"), path.join(media, "fixtures.json"));
const files = fs.readdirSync(media, { recursive: true }).map((f) => f.split(path.sep).join("/")).filter((f) => /\.(jpg|mp4)$/.test(f));
fs.writeFileSync(path.join(media, "files.json"), JSON.stringify(files));
fs.writeFileSync(path.join(out, ".nojekyll"), "");
console.log(`Built _site/ for ${base || "/"}: ${swapped} path reads swapped, ${files.length} media files.`);
