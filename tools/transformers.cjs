'use strict';
// Единая точка входа для локальных моделей «глаз и ушей».
// Другой ИИ заменил @xenova/transformers на @huggingface/transformers, но
// инструменты продолжали требовать старое имя — deep-agent падал ещё до
// проверки трека. Новый пакет умеет грузить те же модели, но ищет файлы
// без суффикса _quantized, поэтому для уже скачанных моделей делаем жёсткие
// ссылки (ноль дополнительных мегабайт), а не скачиваем 500 МБ заново.
const fs = require('fs');
const path = require('path');

let mod;
let backend = 'huggingface';
try {
  mod = require('@huggingface/transformers');
} catch {
  mod = require('@xenova/transformers');
  backend = 'xenova';
}

const MODELS = path.join(__dirname, '..', 'data', 'models');
const ALIASES = [
  ['encoder_model_quantized.onnx', 'encoder_model.onnx'],
  ['decoder_model_merged_quantized.onnx', 'decoder_model_merged.onnx'],
  ['model_quantized.onnx', 'model.onnx']
];

function ensureLegacyNames(dir) {
  const onnx = path.join(dir, 'onnx');
  if (!fs.existsSync(onnx)) return dir;
  for (const [src, dst] of ALIASES) {
    const from = path.join(onnx, src);
    const to = path.join(onnx, dst);
    if (!fs.existsSync(from) || fs.existsSync(to)) continue;
    try { fs.linkSync(from, to); } catch { try { fs.copyFileSync(from, to); } catch {} }
  }
  return dir;
}

// Возвращает локальный путь, если модель уже скачана, иначе id для загрузки.
function modelPath(name) {
  if (mod.env) mod.env.cacheDir = MODELS;
  const dir = path.join(MODELS, 'Xenova', name);
  return fs.existsSync(path.join(dir, 'config.json')) ? ensureLegacyNames(dir) : `Xenova/${name}`;
}

module.exports = {
  pipeline: mod.pipeline,
  env: mod.env,
  MODELS,
  modelPath,
  backend
};
