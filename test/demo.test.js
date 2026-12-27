/* Keeps the GitHub Pages demo (demo/) in step with the app.
 *
 * 1. Every request the app makes has an answer in the demo's fake server, even if
 *    the answer is "turned off in the demo".
 * 2. The demo answers in the same shape as the real server. */
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { loadDemo } = require("./demo-harness");

const JS = path.join(__dirname, "..", "public", "js");

/** Every api("METHOD", "/api/…") call in the app, with ${…} parts filled in. */
function appRequests() {
  const found = new Map();
  for (const f of fs.readdirSync(JS)) {
    const src = fs.readFileSync(path.join(JS, f), "utf8");
    for (const m of src.matchAll(/api\("([A-Z]+)", ([`"])(.*?)\2/g)) {
      const url = m[3].replace(/\$\{[^}]*\}/g, "x1").split("?")[0];
      found.set(`${m[1]} ${url}`, { method: m[1], url, file: f });
    }
  }
  return [...found.values()];
}

test("the demo answers every request the app makes", () => {
  const demo = loadDemo();
  const requests = appRequests();
  assert.ok(requests.length > 100, `found only ${requests.length} requests in public/js: has api() changed?`);
  const missing = requests.filter((r) => !demo.handles(r.method, r.url)).map((r) => `${r.method} ${r.url}   (${r.file})`);
  assert.deepEqual(missing, [], `demo/shim.js has no answer for these. Add one with on(…), or on(…, no) if the demo can't do it:\n  ${missing.join("\n  ")}`);
});

/** Fields the real answer has that the demo's lacks, as paths like "video.width" or "items[].thumb". */
function missingFields(real, fake, at = "") {
  if (real === null || fake === null || typeof real !== "object" || typeof fake !== "object") return [];
  if (Array.isArray(real)) return Array.isArray(fake) && real.length && fake.length ? missingFields(real[0], fake[0], `${at}[]`) : [];
  const out = [];
  for (const k of Object.keys(real)) {
    const p = at ? `${at}.${k}` : k;
    if (!(k in fake)) out.push(p);
    else out.push(...missingFields(real[k], fake[k], p));
  }
  return out;
}

test("the demo answers in the same shape as the real server", async (t) => {
  const { start } = require("./helpers");
  const s = await start();
  t.after(s.stop);
  // Give the real server one of everything the demo has.
  const VID = "BenchLab001";
  const CH = "UCbenchLabTest0000000001";
  await s.call("POST", "/api/downloads", { items: [{ id: VID }] });
  await s.until((x) => x.history.length === 1);
  await s.call("POST", "/api/subscriptions", { channel: CH, mode: "none" });
  for (const l of ["liked", "later", "saved"]) await s.call("POST", `/api/lists/${l}/items`, { id: VID });
  const pl = (await s.call("POST", "/api/lists", { name: "Mine", items: [{ id: VID }] })).body.list.id;
  await s.call("POST", `/api/videos/${VID}/progress`, { position: 20, duration: 77 });
  const clip = (await s.call("POST", "/api/clips", { videoId: VID, start: 5, end: 15, title: "Bit" })).body.clip.id;
  for (let i = 0; i < 100 && (await s.call("GET", `/api/clips/${clip}`)).body.clip.status !== "done"; i++) await new Promise((r) => setTimeout(r, 20));
  const topic = (await s.call("POST", "/api/topics", { name: "Bench", kind: "tab" })).body.topic.id;

  // The same questions, about the demo's own videos.
  const demo = loadDemo();
  const D = { vid: "aqz-KE-bpKQ", ch: "UCSMOQeBJ2RAnuFungnQOxLg", pl: 5, clip: "clip-4f1f57fc", topic: 1 };
  const pairs = [
    ["/api/status"], ["/api/me"], ["/api/preferences"], ["/api/library"], ["/api/bell"],
    ["/api/lists"], ["/api/lists/later"], ["/api/lists/liked"], ["/api/lists/saved"], [`/api/lists/${pl}`, `/api/lists/${D.pl}`],
    [`/api/watch/${VID}`, `/api/watch/${D.vid}`], [`/api/videos/${VID}`, `/api/videos/${D.vid}`],
    [`/api/videos/${VID}/saved`, `/api/videos/${D.vid}/saved`], [`/api/videos/${VID}/preview`, `/api/videos/${D.vid}/preview`],
    [`/api/videos/${VID}/comments`, `/api/videos/${D.vid}/comments`],
    ["/api/subscriptions"], [`/api/channels/${CH}`, `/api/channels/${D.ch}`], [`/api/channels/${CH}/videos?offset=0`, `/api/channels/${D.ch}/videos?offset=0`],
    ["/api/clips"], [`/api/clips/${clip}`, `/api/clips/${D.clip}`], ["/api/clips/limits"],
    ["/api/topics"], [`/api/topics/${topic}/videos`, `/api/topics/${D.topic}/videos`],
    ["/api/recommendations?limit=30&count=1"], ["/api/recommendations/blocked"], ["/api/recommendations/settings"],
    ["/api/search?q=Bench&where=library", "/api/search?q=bunny&where=library"],
    ["/api/downloads"], ["/api/downloads/summary"],
    ["/api/settings"], ["/api/users"], ["/api/cleanup"], ["/api/backups"], ["/api/import"], ["/api/sso"],
    ["/api/updates"], ["/api/ytdlp"], ["/api/cookies"], ["/api/invidious"], ["/api/me/sign-in"],
  ];
  const problems = [];
  for (const [realUrl, fakeUrl = realUrl] of pairs) {
    const real = await s.call("GET", realUrl);
    if (real.status !== 200) { problems.push(`${realUrl}: the real server answered ${real.status}, so it can't be compared`); continue; }
    const fake = await demo.call("GET", fakeUrl);
    if (fake.status !== 200) { problems.push(`${fakeUrl}: the demo answered ${fake.status}: ${fake.body.error}`); continue; }
    for (const f of missingFields(real.body, fake.body)) problems.push(`${realUrl}: the demo's answer has no ${f}`);
  }
  assert.deepEqual(problems, [], `The demo has fallen behind the server. Update demo/shim.js (or re-record demo/fixtures.json):\n  ${problems.join("\n  ")}`);
});
