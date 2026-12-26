// Passwords and sign-in tokens.
//
// There are two roles, each with its own password:
//   user  - you. Full access: chats, files, terminal.
//   agent - an outside Claude. Can only read and write "connected" chats.
//
// Tokens are signed, not stored. Changing a role's password invalidates every
// token for that role, because the token is bound to the password record.
import { createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

const scryptAsync = promisify(scrypt);
const COST = { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
const DAY = 24 * 60 * 60 * 1000;
const TTL = { user: 30 * DAY, agent: 365 * DAY };
export const ROLES = ['user', 'agent'];
export const MIN_PASSWORD = 10;

const same = (a, b) => {
  const x = Buffer.from(a), y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};

export class Auth {
  constructor(dataDir) {
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    this.file = join(dataDir, 'auth.json');
    if (!existsSync(this.file)) this.#save({ secret: randomBytes(32).toString('hex'), passwords: {} });
    this.failures = new Map();
  }

  #save(data) {
    const tmp = `${this.file}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.file);
  }

  // Re-read when the file changes, so `myai set-password` works while running.
  #load() {
    const { mtimeMs, ino } = statSync(this.file);
    const stamp = `${mtimeMs}:${ino}`;
    if (stamp !== this.stamp) {
      this.data = JSON.parse(readFileSync(this.file, 'utf8'));
      this.stamp = stamp;
    }
    return this.data;
  }

  hasPassword(role) {
    return Boolean(this.#load().passwords[role]);
  }

  async setPassword(role, password) {
    if (!ROLES.includes(role)) throw new Error(`Unknown role: ${role}`);
    if (password.length < MIN_PASSWORD) throw new Error(`Use at least ${MIN_PASSWORD} characters.`);
    const data = structuredClone(this.#load());
    for (const other of ROLES) {
      if (other !== role && data.passwords[other] && await this.#matches(password, data.passwords[other])) {
        throw new Error('Your password and the Claude password must be different.');
      }
    }
    const salt = randomBytes(16).toString('hex');
    const hash = (await scryptAsync(password, salt, 32, COST)).toString('hex');
    data.passwords[role] = { salt, hash };
    this.#save(data);
  }

  async #matches(password, record) {
    return same((await scryptAsync(password, record.salt, 32, COST)).toString('hex'), record.hash);
  }

  // Returns the role the password belongs to, or null.
  async check(password) {
    let role = null;
    for (const [name, record] of Object.entries(this.#load().passwords)) {
      if (await this.#matches(password, record)) role = name;
    }
    return role;
  }

  // Slow down guessing: after 5 misses, each further one doubles the wait.
  retryAfter(ip, now = Date.now()) {
    const f = this.failures.get(ip);
    return f && f.until > now ? Math.ceil((f.until - now) / 1000) : 0;
  }

  recordFailure(ip, now = Date.now()) {
    if (this.failures.size > 5000) this.failures.clear();
    const f = this.failures.get(ip) ?? { count: 0, until: 0 };
    f.count += 1;
    if (f.count >= 5) f.until = now + Math.min(15 * 60, 5 * 2 ** (f.count - 5)) * 1000;
    this.failures.set(ip, f);
  }

  clearFailures(ip) {
    this.failures.delete(ip);
  }

  #sign(role, exp) {
    const { secret, passwords } = this.#load();
    return createHmac('sha256', secret).update(`${role}.${exp}.${passwords[role].hash}`).digest('base64url');
  }

  issue(role) {
    if (!this.hasPassword(role)) throw new Error(`No password is set for ${role}.`);
    const exp = Date.now() + TTL[role];
    return { token: `${role}.${exp}.${this.#sign(role, exp)}`, maxAge: Math.floor(TTL[role] / 1000) };
  }

  verify(token) {
    const [role, exp, sig, extra] = String(token ?? '').split('.');
    if (extra !== undefined || !sig || !ROLES.includes(role) || !this.hasPassword(role)) return null;
    if (!(Number(exp) > Date.now())) return null;
    return same(sig, this.#sign(role, exp)) ? role : null;
  }
}
