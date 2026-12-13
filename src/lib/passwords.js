/**
 * Password hashing with scrypt, built into Node. The stored format matches
 * Better-YT 1.x (`scrypt$N$r$p$salt$hash`), so moved accounts keep working.
 */
const crypto = require("node:crypto");
const { promisify } = require("node:util");

const scrypt = promisify(crypto.scrypt);
const N = 32768;
const R = 8;
const P = 1;
const KEY_LEN = 64;
const MAXMEM = 256 * 1024 * 1024;
const MIN_LENGTH = 8;
const MAX_LENGTH = 512;

async function hash(password) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(String(password), salt, KEY_LEN, { N, r: R, p: P, maxmem: MAXMEM });
  return ["scrypt", N, R, P, salt.toString("base64"), key.toString("base64")].join("$");
}

/** Constant-time check. Never throws; malformed hashes simply don't match. */
async function verify(password, stored) {
  try {
    const parts = String(stored || "").split("$");
    if (parts.length !== 6 || parts[0] !== "scrypt") return false;
    const [n, r, p] = parts.slice(1, 4).map(Number);
    const salt = Buffer.from(parts[4], "base64");
    const expected = Buffer.from(parts[5], "base64");
    if (!n || !r || !p || n > 1 << 20 || !salt.length || !expected.length) return false;
    const actual = await scrypt(String(password), salt, expected.length, { N: n, r, p, maxmem: MAXMEM });
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

/** A message for the person, or null when the password is acceptable. */
function problem(password) {
  const s = String(password ?? "");
  if (s.length < MIN_LENGTH) return `Use at least ${MIN_LENGTH} characters for the password.`;
  if (s.length > MAX_LENGTH) return "That password is too long.";
  return null;
}

module.exports = { hash, verify, problem, MIN_LENGTH };
