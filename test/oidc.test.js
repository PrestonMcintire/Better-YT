const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");
const crypto = require("node:crypto");
const oidc = require("../src/lib/oidc");

test("a provider that rotates its key under the same key ID still signs people in", async (t) => {
  let pair = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwks = () => ({ keys: [{ ...pair.publicKey.export({ format: "jwk" }), kid: "main", alg: "RS256", use: "sig" }] });
  const server = http.createServer((req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(jwks())); });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => { server.close(); oidc.forget(); });
  const doc = { issuer: "https://idp.example.test", jwks_uri: `http://127.0.0.1:${server.address().port}/jwks` };
  const sign = (claims) => {
    const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
    const body = `${b64({ alg: "RS256", kid: "main" })}.${b64(claims)}`;
    return `${body}.${crypto.sign("sha256", Buffer.from(body), pair.privateKey).toString("base64url")}`;
  };
  const now = Math.floor(Date.now() / 1000);
  const claims = { iss: doc.issuer, aud: "client", sub: "u1", nonce: "n", iat: now, exp: now + 300 };
  assert.equal((await oidc.verifyIdToken(doc, sign(claims), { clientId: "client", nonce: "n" })).sub, "u1");
  pair = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 }); // rotated, same kid
  assert.equal((await oidc.verifyIdToken(doc, sign(claims), { clientId: "client", nonce: "n" })).sub, "u1");
});

test("name and email come from userinfo when the ID token leaves them out (as Authelia does)", async (t) => {
  const pair = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
  let userinfo = {};
  let base = "";
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const server = http.createServer((req, res) => {
    const send = (o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    const url = new URL(req.url, base);
    if (url.pathname === "/.well-known/openid-configuration") return send({ issuer: base, authorization_endpoint: `${base}/auth`, token_endpoint: `${base}/token`, userinfo_endpoint: `${base}/userinfo`, jwks_uri: `${base}/jwks` });
    if (url.pathname === "/jwks") return send({ keys: [{ ...pair.publicKey.export({ format: "jwk" }), kid: "k", alg: "RS256", use: "sig" }] });
    if (url.pathname === "/token") {
      const now = Math.floor(Date.now() / 1000);
      const body = `${b64({ alg: "RS256", kid: "k" })}.${b64({ iss: base, aud: "client", sub: "u1", nonce: "n", iat: now, exp: now + 300 })}`;
      return send({ access_token: "at", id_token: `${body}.${crypto.sign("sha256", Buffer.from(body), pair.privateKey).toString("base64url")}` });
    }
    if (url.pathname === "/userinfo") return req.headers.authorization === "Bearer at" ? send(userinfo) : (res.writeHead(401), res.end("{}"));
    res.writeHead(404); res.end();
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${server.address().port}`;
  t.after(() => { server.close(); oidc.forget(); });
  const finish = () => oidc.finish({ issuer: base, clientId: "client", clientSecret: "s", redirectUri: "http://x/cb" },
    new URLSearchParams({ state: "st", code: "c" }), { state: "st", nonce: "n", verifier: "v" });

  userinfo = { sub: "u1", email: "alex@example.test", name: "Alex Tester" };
  assert.deepEqual(await finish(), { issuer: base, sub: "u1", email: "alex@example.test", name: "Alex Tester" });
  // Userinfo about someone else is ignored.
  userinfo = { sub: "u2", email: "other@example.test", name: "Other" };
  const r = await finish();
  assert.equal(r.email, null);
  assert.equal(r.name, null);
});
