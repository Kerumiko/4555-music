'use strict';
// Единая точка входа для локальных моделей «глаз и ушей».
// Актуальный пакет @huggingface/transformers объявлен в devDependencies;
// старый @xenova/transformers оставлен только как запасной путь (установки,
// где новый пакет ещё не поставился). v4 ищет ONNX-файлы без суффикса
// _quantized, поэтому для уже скачанных моделей делаем жёсткие ссылки
// (ноль дополнительных мегабайт), а не скачиваем 500 МБ заново.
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
  const dir = path.join(MODELS, 'Xenova', name);
  const local = fs.existsSync(path.join(dir, 'config.json'));
  if (local) ensureLegacyNames(dir);
  if (mod.env) {
    mod.env.cacheDir = MODELS;
    // Библиотека ищет модели относительно localModelPath, а абсолютный путь
    // принимала за id репозитория и лезла на huggingface.co с локальным путём
    // внутри URL (прогрев падал с «Could not locate file»). Отдаём id, корень
    // задаём здесь; уже скачанные модели читаются с диска.
    mod.env.localModelPath = MODELS;
    mod.env.allowLocalModels = true;
    mod.env.allowRemoteModels = true;
  }
  return `Xenova/${name}`;
}

// В transformers.js v3+ опция quantized заменена на dtype: 'q8' — это тот же
// 8-битный вариант, который раньше включался quantized: true. Старый пакет
// @xenova/transformers понимает только quantized — выбираем по бэкенду.
const quant = backend === 'huggingface' ? { dtype: 'q8' } : { quantized: true };

module.exports = {
  pipeline: mod.pipeline,
  env: mod.env,
  MODELS,
  modelPath,
  quant,
  backend
};
