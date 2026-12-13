const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const { start } = require("./helpers");
const { explain } = require("../src/invidious");

test("unreachable addresses are explained in plain words", () => {
  const err = (code) => Object.assign(new TypeError("fetch failed"), { cause: { code } });
  assert.match(explain(err("ENOTFOUND"), "http://invidious:3000"), /no computer called “invidious”.*same Docker Compose/);
  assert.match(explain(err("ECONNREFUSED"), "http://10.0.0.5:3000"), /10\.0\.0\.5 answered, but nothing is listening/);
  assert.match(explain(Object.assign(new Error("x"), { name: "TimeoutError" }), "http://a"), /10 seconds/);
});

/** A stand-in Invidious: details, a redirect, and a stream that honours Range. */
async function fakeInvidious() {
  const video = Buffer.from("0123456789".repeat(100));
  const seen = [];
  const server = http.createServer((req, res) => {
    seen.push(req.url);
    const u = new URL(req.url, "http://x");
    const json = (v, code = 200) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(v)); };
    if (u.pathname === "/api/v1/stats") return json({ software: { name: "invidious", version: "2.2026.1" } });
    if (u.pathname === "/api/v1/videos/BenchLab009") {
      return json({ title: "Streamed", author: "Bench Lab", authorId: "UCbenchLabTest0000000001", lengthSeconds: 60, formatStreams: [
        { itag: "18", type: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"', qualityLabel: "360p", resolution: "360p", url: "https://public.example.org/latest_version?id=BenchLab009&itag=18&local=true" },
        { itag: "22", type: 'video/mp4; codecs="avc1.64001F, mp4a.40.2"', qualityLabel: "720p", resolution: "720p", url: "/videoplayback?itag=22" },
      ] });
    }
    if (u.pathname === "/api/v1/videos/BenchLab008") return json({ error: "This video is unavailable" }, 500);
    if (u.pathname === "/latest_version") { res.writeHead(302, { location: `https://elsewhere.example.com/videoplayback?itag=${u.searchParams.get("itag")}` }); return res.end(); }
    if (u.pathname === "/videoplayback") {
      const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range || "");
      if (m) {
        const s = Number(m[1]);
        const e = m[2] ? Number(m[2]) : video.length - 1;
        res.writeHead(206, { "content-type": "video/mp4", "content-range": `bytes ${s}-${e}/${video.length}`, "content-length": e - s + 1, "accept-ranges": "bytes", "set-cookie": "tracking=1" });
        return res.end(video.subarray(s, e + 1));
      }
      res.writeHead(200, { "content-type": "video/mp4", "content-length": video.length });
      return res.end(video);
    }
    res.writeHead(404); res.end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${server.address().port}`, seen, close: () => server.close() };
}

test("streaming through Invidious: off by default, then plays with seeking", async (t) => {
  const inv = await fakeInvidious();
  t.after(inv.close);
  const s = await start();
  t.after(s.stop);

  assert.deepEqual((await s.call("GET", "/api/stream/BenchLab009")).body, { available: false, reason: "off" });
  assert.equal((await s.call("GET", "/media/stream/BenchLab009")).status, 404);
  assert.equal((await s.call("PUT", "/api/invidious", { enabled: true })).status, 400, "needs an address first");
  assert.equal((await s.call("PUT", "/api/invidious", { url: "ftp://nope" })).status, 400);

  assert.deepEqual((await s.call("POST", "/api/invidious/test", { url: inv.url })).body, { ok: true, version: "2.2026.1", name: "invidious" });
  assert.equal((await s.call("POST", "/api/invidious/test", { url: "http://127.0.0.1:9" })).body.ok, false);
  const closed = (await s.call("POST", "/api/invidious/test", { url: "http://127.0.0.1:3999" })).body;
  assert.match(closed.error, /nothing is listening/);
  await s.call("PUT", "/api/invidious", { url: `${inv.url}/`, enabled: true });

  const st = (await s.call("GET", "/api/stream/BenchLab009")).body;
  assert.equal(st.available, true);
  assert.deepEqual(st.formats.map((f) => [f.itag, f.label]), [["22", "720p"], ["18", "360p"]], "best first");
  assert.equal(JSON.stringify(st).includes("public.example"), false, "stream links stay on the server");

  // Seeking: Range goes through, and links naming another host are fetched from the configured one.
  const part = await s.call("GET", "/media/stream/BenchLab009?itag=18", null, { range: "bytes=10-19" });
  assert.equal(part.status, 206);
  assert.equal(part.body, "0123456789");
  assert.equal(part.headers.get("content-range"), "bytes 10-19/1000");
  assert.equal(part.headers.get("set-cookie"), null, "only stream headers are passed on");
  assert.ok(inv.seen.includes("/latest_version?id=BenchLab009&itag=18&local=true"));
  assert.ok(inv.seen.includes("/videoplayback?itag=18"), "the redirect was followed on the same Invidious");

  const whole = await s.call("GET", "/media/stream/BenchLab009?itag=22");
  assert.equal(whole.status, 200);
  assert.equal(whole.body.length, 1000);

  assert.equal((await s.call("GET", "/api/stream/BenchLab008")).body.available, false);
  assert.equal((await s.call("GET", "/media/stream/BenchLab008")).status, 502, "a video Invidious can't play is a clear failure, not a crash");
  assert.equal((await s.client()("GET", "/media/stream/BenchLab009")).status, 401, "signed-in people only");

  await s.call("PUT", "/api/invidious", { enabled: false });
  assert.equal((await s.call("GET", "/api/stream/BenchLab009")).body.available, false);
});
