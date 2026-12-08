'use strict';
const crypto = require('node:crypto');

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const STEP_MS = 30_000;
const DIGITS = 6;

function base32Encode(buf) {
  let bits = 0, value = 0, out = '';
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) { out += ALPHABET[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}
function base32Decode(str) {
  const clean = String(str || '').toUpperCase().replace(/=+$/, '').replace(/\s+/g, '');
  let bits = 0, value = 0;
  const out = [];
  for (const ch of clean) {
    const idx = ALPHABET.indexOf(ch);
    if (idx < 0) continue;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(out);
}
function generateSecret() { return base32Encode(crypto.randomBytes(20)); }

function otpauthUrl(secret, account, issuer = '4555') {
  const label = encodeURIComponent(`${issuer}:${account || 'owner'}`);
  return `otpauth://totp/${label}?secret=${encodeURIComponent(secret)}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
}

function codeAt(secret, counter) {
  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(BigInt(counter));
  const mac = crypto.createHmac('sha1', base32Decode(secret)).update(buf).digest();
  const off = mac[mac.length - 1] & 0x0f;
  const num = (mac.readUInt32BE(off) & 0x7fffffff) % 10 ** DIGITS;
  return String(num).padStart(DIGITS, '0');
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function verify(secret, code, now = Date.now(), window = 1) {
  const clean = String(code || '').replace(/\D/g, '');
  if (clean.length !== DIGITS) return false;
  const counter = Math.floor(now / STEP_MS);
  for (let d = -window; d <= window; d++) {
    if (safeEqual(codeAt(secret, counter + d), clean)) return true;
  }
  return false;
}

function generateRecoveryCodes(count = 8) {
  const plain = [], hashes = [];
  for (let i = 0; i < count; i++) {
    const bytes = crypto.randomBytes(6).toString('hex').toUpperCase();
    const code = `${bytes.slice(0, 4)}-${bytes.slice(4, 8)}-${bytes.slice(8, 12)}`;
    plain.push(code);
    hashes.push(crypto.createHash('sha256').update(code).digest('hex'));
  }
  return { plain, hashes };
}
function verifyRecovery(hashes, code) {
  const hash = crypto.createHash('sha256').update(String(code || '').trim().toUpperCase()).digest('hex');
  return hashes.findIndex(h => safeEqual(h, hash));
}

module.exports = { generateSecret, otpauthUrl, verify, codeAt, generateRecoveryCodes, verifyRecovery, STEP_MS };
