/**
 * Accounts and sign-in sessions. Session tokens are random; only their
 * SHA-256 is stored, so a copied database can't be used to sign in.
 */
const crypto = require("node:crypto");
const passwords = require("./lib/passwords");

const ROLES = ["admin", "member", "guest"];
const SESSION_DAYS = 30;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const sha256 = (text) => crypto.createHash("sha256").update(text).digest("hex");

function publicAccount(row) {
  if (!row) return null;
  return { id: row.id, name: row.name, email: row.email, role: row.role, status: row.status };
}

function createAccounts(db) {
  const q = {
    count: db.prepare("SELECT COUNT(*) AS n FROM accounts"),
    byId: db.prepare("SELECT * FROM accounts WHERE id = ?"),
    byEmail: db.prepare("SELECT * FROM accounts WHERE email = ?"),
    insert: db.prepare("INSERT INTO accounts (name, email, password_hash, role, status, created_at) VALUES (?, ?, ?, ?, ?, ?)"),
    touch: db.prepare("UPDATE accounts SET last_login_at = ? WHERE id = ?"),
    addSession: db.prepare("INSERT INTO sessions (token_hash, account_id, created_at, expires_at) VALUES (?, ?, ?, ?)"),
    session: db.prepare(
      "SELECT a.* FROM sessions s JOIN accounts a ON a.id = s.account_id WHERE s.token_hash = ? AND s.expires_at > ? AND a.status = 'active'"
    ),
    endSession: db.prepare("DELETE FROM sessions WHERE token_hash = ?"),
    sweep: db.prepare("DELETE FROM sessions WHERE expires_at <= ?"),
  };

  /** Returns { error } for something the person can fix, else { account }. */
  function validate({ name, email, password, role }) {
    const n = String(name ?? "").trim();
    const e = String(email ?? "").trim();
    if (!n) return { error: "Enter a name." };
    if (n.length > 80) return { error: "That name is too long." };
    if (!EMAIL.test(e) || e.length > 254) return { error: "Enter a valid email address." };
    if (!ROLES.includes(role)) return { error: "Unknown role." };
    const weak = passwords.problem(password);
    if (weak) return { error: weak };
    if (q.byEmail.get(e)) return { error: "An account with that email already exists." };
    return { name: n, email: e };
  }

  return {
    count: () => q.count.get().n,
    get: (id) => publicAccount(q.byId.get(id)),

    /** Validates first; hashing is slow, so call this outside a transaction. */
    async prepare(input) {
      const checked = validate(input);
      if (checked.error) return checked;
      return { ...checked, role: input.role, passwordHash: await passwords.hash(input.password) };
    },

    insert({ name, email, role, passwordHash }) {
      const info = q.insert.run(name, email, passwordHash, role, "active", Date.now());
      return publicAccount(q.byId.get(Number(info.lastInsertRowid)));
    },

    /** The same wait whether or not the email exists, so it can't be probed. */
    async signIn(email, password) {
      const row = q.byEmail.get(String(email ?? "").trim());
      const ok = await passwords.verify(password, row?.password_hash || "scrypt$32768$8$1$AAAAAAAAAAAAAAAAAAAAAA==$AA==");
      if (!row || !ok || row.status !== "active") return null;
      q.touch.run(Date.now(), row.id);
      return publicAccount(row);
    },

    startSession(accountId, now = Date.now()) {
      const token = crypto.randomBytes(32).toString("base64url");
      q.addSession.run(sha256(token), accountId, now, now + SESSION_DAYS * 86400000);
      q.sweep.run(now);
      return { token, maxAgeSeconds: SESSION_DAYS * 86400 };
    },

    fromSession(token, now = Date.now()) {
      if (typeof token !== "string" || token.length < 20 || token.length > 100) return null;
      return publicAccount(q.session.get(sha256(token), now));
    },

    endSession(token) {
      if (typeof token === "string") q.endSession.run(sha256(token));
    },
  };
}

module.exports = { createAccounts, ROLES, SESSION_DAYS };
