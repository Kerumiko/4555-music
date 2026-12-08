'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_WINDOW_MS = 15 * 60 * 1000;
const MAX_BUCKETS = 20_000;

class LoginLimiter {
  constructor({
    file = process.env.AUTH_LIMIT_FILE || path.join(__dirname, '..', 'data', 'login-attempts.json'),
    backend = null,
    maxPerAccount = 10,
    maxPerIp = 50,
    windowMs = DEFAULT_WINDOW_MS,
    now = Date.now
  } = {}) {
    if (backend && (typeof backend.read !== 'function' || typeof backend.write !== 'function'))
      throw new Error('[auth] limiter backend must implement read() and write()');
    this.backend = backend;
    this.file = backend ? null : path.resolve(file);
    this.maxPerAccount = Math.max(1, Number(maxPerAccount) || 10);
    this.maxPerIp = Math.max(1, Number(maxPerIp) || 50);
    this.windowMs = Math.max(1_000, Number(windowMs) || DEFAULT_WINDOW_MS);
    this.now = now;
    this.state = this.read();
  }

  read() {
    let data = null;
    if (this.backend) {
      data = this.backend.read();
    } else {
      try {
        data = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      } catch (error) {
        if (error.code === 'ENOENT') data = null;
        else throw new Error(`[auth] cannot read login limiter state (${this.file}): ${error.message}`);
      }
    }
    if (!data) return { version: 1, accounts: {}, ips: {} };
    if (typeof data !== 'object' || Array.isArray(data) || data.version !== 1 ||
        !data.accounts || typeof data.accounts !== 'object' || Array.isArray(data.accounts) ||
        !data.ips || typeof data.ips !== 'object' || Array.isArray(data.ips)) {
      // Плохие данные не должны навсегда залочить вход — начинаем с чистого счётчика.
      return { version: 1, accounts: {}, ips: {} };
    }
    return { version: 1, accounts: data.accounts, ips: data.ips };
  }

  digest(value) {
    return crypto.createHash('sha256').update(String(value)).digest('hex');
  }

  // OWASP: счётчик неудач должен быть привязан к аккаунту, а не к IP —
  // иначе атакующий обходит блокировку, меняя адреса. IP-счётчик остаётся
  // дополнительной защитой от перебора разных логинов с одного места.
  accountKey(username) {
    return this.digest(String(username).trim().toLowerCase().slice(0, 64));
  }

  ipKey(ip) {
    return this.digest(String(ip).slice(0, 80));
  }

  prune(now) {
    let changed = false;
    for (const group of ['accounts', 'ips']) {
      for (const [key, times] of Object.entries(this.state[group])) {
        const kept = Array.isArray(times)
          ? times.filter(t => Number.isSafeInteger(t) && t <= now && now - t < this.windowMs)
          : [];
        if (!kept.length) {
          delete this.state[group][key];
          changed = true;
        } else if (kept.length !== times.length) {
          this.state[group][key] = kept;
          changed = true;
        }
      }
    }
    return changed;
  }

  trim(group) {
    const entries = Object.entries(this.state[group]);
    if (entries.length <= MAX_BUCKETS) return;
    entries.sort((a, b) => (a[1].at(-1) || 0) - (b[1].at(-1) || 0));
    for (const [key] of entries.slice(0, entries.length - MAX_BUCKETS)) delete this.state[group][key];
  }

  persist() {
    if (this.backend) {
      this.backend.write(this.state);
      return;
    }
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(temp, JSON.stringify(this.state), { mode: 0o600 });
      fs.renameSync(temp, this.file);
    } finally {
      try { fs.unlinkSync(temp); } catch {}
    }
  }

  isBlocked(ip, username) {
    const changed = this.prune(this.now());
    const blocked = (this.state.accounts[this.accountKey(username)] || []).length >= this.maxPerAccount ||
      (this.state.ips[this.ipKey(ip)] || []).length >= this.maxPerIp;
    if (changed) this.persist();
    return blocked;
  }

  recordFailure(ip, username) {
    const now = this.now();
    this.prune(now);
    const accountKey = this.accountKey(username);
    const ipKey = this.ipKey(ip);
    (this.state.accounts[accountKey] ||= []).push(now);
    (this.state.ips[ipKey] ||= []).push(now);
    this.trim('accounts');
    this.trim('ips');
    this.persist();
  }

  clearAccountFailures(ip, username) {
    const key = this.accountKey(username);
    if (this.state.accounts[key]) {
      delete this.state.accounts[key];
      this.persist();
    }
  }
}

// Render free не имеет постоянного диска: счётчики должны жить в том же KV,
// что и пользователи. store.set уже батчит запись (15 с) и ретраит ошибки.
function createStoreBackend(store, section = 'authLimits') {
  if (!store || typeof store.get !== 'function' || typeof store.set !== 'function')
    throw new Error('[auth] store backend requires get() and set()');
  return {
    read: () => store.get(section, null),
    write: state => store.set(section, state)
  };
}

module.exports = { LoginLimiter, createStoreBackend };
