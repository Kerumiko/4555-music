'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const PUBLIC = path.join(__dirname, '..', 'public');

// Версия ассетов = хеш содержимого всех JS/CSS. Меняется сама, когда меняется
// хоть один файл — больше не надо вручную поднимать ?v= после каждого деплоя.
function hashFiles(files) {
  const h = crypto.createHash('sha256');
  for (const file of files.slice().sort()) {
    h.update(path.basename(file));
    h.update('\0');
    try { h.update(fs.readFileSync(file)); } catch {}
    h.update('\0');
  }
  return h.digest('hex').slice(0, 12);
}

function assetFiles() {
  const out = [];
  for (const dir of ['js', 'css']) {
    const full = path.join(PUBLIC, dir);
    let list = [];
    try { list = fs.readdirSync(full, { withFileTypes: true }); } catch { continue; }
    for (const e of list) {
      if (!e.isFile() || /\.(map|txt|md)$/i.test(e.name)) continue;
      out.push(path.join(full, e.name));
    }
  }
  return out;
}

let cached = null;
function version() {
  if (!cached) cached = hashFiles(assetFiles());
  return cached;
}

function html(name) {
  const file = path.join(PUBLIC, path.basename(name));
  return fs.readFileSync(file, 'utf8').replace(/__ASSET_VERSION__/g, version());
}

module.exports = { hashFiles, assetFiles, version, html };
