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
