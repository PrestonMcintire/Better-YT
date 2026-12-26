/**
 * A small OpenID Connect client: discovery, the authorization-code flow
 * with PKCE, and ID token checks (signature against the provider's keys,
 * issuer, audience, expiry, nonce). Built on Node's fetch and crypto.
 */
const crypto = require("node:crypto");

const CACHE_MS = 60 * 60 * 1000;
const docs = new Map();
const keysets = new Map();

const b64url = (buf) => Buffer.from(buf).toString("base64url");
const trim = (u) => String(u || "").replace(/\/+$/, "");

async function getJson(url, init = {}) {
  const res = await fetch(url, { ...init, redirect: "error", signal: AbortSignal.timeout(10000) });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { throw new Error(`${new URL(url).host} didn’t answer with JSON (status ${res.status}).`); }
  if (!res.ok) throw new Error(data.error_description || data.error || `${new URL(url).host} answered ${res.status}.`);
  return data;
}

/** The provider's configuration, from its issuer address. */
async function discover(issuer) {
  const key = trim(issuer);
  const hit = docs.get(key);
  if (hit && Date.now() - hit.at < CACHE_MS) return hit.doc;
  const u = new URL(`${key}/.well-known/openid-configuration`);
  if (u.protocol !== "https:" && !/^(localhost|127\.0\.0\.1)$/.test(u.hostname)) throw new Error("The issuer address must use https.");
  const doc = await getJson(u);
  if (trim(doc.issuer) !== key) throw new Error(`The provider says its issuer is “${doc.issuer}”, not “${issuer}”.`);
  for (const k of ["authorization_endpoint", "token_endpoint", "jwks_uri"]) if (!doc[k]) throw new Error(`The provider’s configuration has no ${k}.`);
  docs.set(key, { doc, at: Date.now() });
  return doc;
}

/** Starts a sign-in: the address to send the browser to, and what to remember. */
async function start({ issuer, clientId, redirectUri, scopes = "openid email profile" }) {
  const doc = await discover(issuer);
  const verifier = b64url(crypto.randomBytes(32));
  const flow = { state: b64url(crypto.randomBytes(16)), nonce: b64url(crypto.randomBytes(16)), verifier };
  const url = new URL(doc.authorization_endpoint);
  url.search = new URLSearchParams({
    response_type: "code", client_id: clientId, redirect_uri: redirectUri, scope: scopes.includes("openid") ? scopes : `openid ${scopes}`,
    state: flow.state, nonce: flow.nonce, code_challenge: b64url(crypto.createHash("sha256").update(verifier).digest()), code_challenge_method: "S256",
  }).toString();
  return { url: url.href, flow };
}

async function keysFor(doc, kid, refresh = false) {
  let set = keysets.get(doc.jwks_uri);
  if (!set || refresh || Date.now() - set.at > CACHE_MS) {
    set = { keys: (await getJson(doc.jwks_uri)).keys || [], at: Date.now() };
    keysets.set(doc.jwks_uri, set);
  }
  return set.keys.filter((k) => !kid || k.kid === kid);
}

const ALGS = {
  RS256: ["sha256", {}], RS384: ["sha384", {}], RS512: ["sha512", {}],
  PS256: ["sha256", { padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 }],
  PS384: ["sha384", { padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: 48 }],
  PS512: ["sha512", { padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: 64 }],
  ES256: ["sha256", { dsaEncoding: "ieee-p1363" }], ES384: ["sha384", { dsaEncoding: "ieee-p1363" }], ES512: ["sha512", { dsaEncoding: "ieee-p1363" }],
};

/** Checks an ID token and returns its claims. */
async function verifyIdToken(doc, token, { clientId, clientSecret, nonce, now = Date.now() }) {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) throw new Error("The ID token is malformed.");
  const header = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
  const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
  const data = Buffer.from(`${parts[0]}.${parts[1]}`);
  const sig = Buffer.from(parts[2], "base64url");

  let ok = false;
  if (/^HS(256|384|512)$/.test(header.alg)) {
    const expected = crypto.createHmac(`sha${header.alg.slice(2)}`, String(clientSecret || "")).update(data).digest();
    ok = clientSecret && expected.length === sig.length && crypto.timingSafeEqual(expected, sig);
  } else if (ALGS[header.alg]) {
    const [hash, opts] = ALGS[header.alg];
    const matches = (keys) => keys.some((jwk) => {
      try {
        return crypto.verify(hash, data, { key: crypto.createPublicKey({ key: jwk, format: "jwk" }), ...opts }, sig);
      } catch { return false; /* not this key */ }
    });
    // Cached keys first; if none fit (the provider rotated them), fetch them again once.
    ok = matches(await keysFor(doc, header.kid)) || matches(await keysFor(doc, header.kid, true));
  } else throw new Error(`The ID token uses an unsupported signature (${header.alg}).`);
  if (!ok) throw new Error("The ID token’s signature doesn’t match the provider’s keys.");

  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  const skew = 120;
  if (trim(claims.iss) !== trim(doc.issuer)) throw new Error("The ID token comes from a different issuer.");
  if (!aud.includes(clientId) || (aud.length > 1 && claims.azp && claims.azp !== clientId)) throw new Error("The ID token is meant for a different client.");
  if (!(claims.exp > now / 1000 - skew)) throw new Error("The ID token has expired.");
  if (claims.iat && claims.iat > now / 1000 + skew) throw new Error("The ID token is from the future; check the server’s clock.");
  if (claims.nonce !== nonce) throw new Error("The ID token doesn’t belong to this sign-in.");
  if (typeof claims.sub !== "string" || !claims.sub) throw new Error("The ID token has no subject.");
  return claims;
}

/** Finishes a sign-in from the callback's query string. */
async function finish({ issuer, clientId, clientSecret, redirectUri }, params, flow) {
  if (params.get("error")) throw new Error(params.get("error_description") || params.get("error"));
  if (!flow || params.get("state") !== flow.state) throw new Error("This sign-in has expired or didn’t start here. Try again.");
  const code = params.get("code");
  if (!code) throw new Error("The provider didn’t send a sign-in code.");
  const doc = await discover(issuer);
  const methods = doc.token_endpoint_auth_methods_supported || ["client_secret_basic"];
  const body = new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: redirectUri, code_verifier: flow.verifier });
  const headers = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
  if (clientSecret && methods.includes("client_secret_basic")) {
    headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString("base64")}`;
  } else {
    body.set("client_id", clientId);
    if (clientSecret) body.set("client_secret", clientSecret);
  }
  const tokens = await getJson(doc.token_endpoint, { method: "POST", headers, body });
  if (!tokens.id_token) throw new Error("The provider didn’t return an ID token.");
  const claims = await verifyIdToken(doc, tokens.id_token, { clientId, clientSecret, nonce: flow.nonce });
  // Some providers (Authelia 4.39 and later, by default) put name and email only
  // in userinfo. It's only used if it describes the same person as the ID token.
  let extra = {};
  const str = (v) => (typeof v === "string" && v ? v : null);
  if ((!str(claims.email) || !(str(claims.name) || str(claims.preferred_username))) && doc.userinfo_endpoint && tokens.access_token) {
    try {
      const info = await getJson(doc.userinfo_endpoint, { headers: { authorization: `Bearer ${tokens.access_token}`, accept: "application/json" } });
      if (info && info.sub === claims.sub) extra = info;
    } catch { /* name and email are optional */ }
  }
  const pick = (k) => str(claims[k]) || str(extra[k]);
  return {
    issuer: trim(doc.issuer),
    sub: claims.sub,
    email: pick("email"),
    name: pick("name") || pick("preferred_username"),
  };
}

module.exports = { discover, start, finish, verifyIdToken, forget: () => { docs.clear(); keysets.clear(); } };
