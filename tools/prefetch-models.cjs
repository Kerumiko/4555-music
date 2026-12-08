// Скачивание моделей для глубокого досмотра через зеркало HuggingFace.
const fs = require('fs');
const path = require('path');

const MODELS = path.join(__dirname, '..', 'data', 'models');
const DONE = path.join(MODELS, 'DONE');
const LOG = path.join(__dirname, '..', 'data', 'models.log');

function log(msg) {
  const line = `${new Date().toISOString()} ${msg}`;
  try { fs.appendFileSync(LOG, line + '\n'); } catch {}
  console.log(line);
}

(async () => {
  fs.mkdirSync(MODELS, { recursive: true });
  fs.rmSync(DONE, { force: true });
  const t = require('./transformers.cjs');
  t.env.cacheDir = MODELS;
  t.env.remoteHost = 'https://hf-mirror.com';
  t.env.allowRemoteModels = true;

  let last = '';
  const progress = p => {
    if (p.status === 'progress' && p.total) {
      const pct = Math.round((p.loaded / p.total) * 100);
      const line = `${p.file} ${pct}%`;
      if (line !== last && pct % 10 === 0) { last = line; log(line); }
    }
  };

  log('CLIP…');
  await t.pipeline('zero-shot-image-classification', t.modelPath('clip-vit-base-patch32'), {
    quantized: true, progress_callback: progress
  });
  log('CLIP OK');
  log('Whisper…');
  await t.pipeline('automatic-speech-recognition', t.modelPath('whisper-small'), {
    quantized: true, progress_callback: progress
  });
  log('WHISPER OK');
  fs.writeFileSync(DONE, new Date().toISOString());
  log('DONE');
  process.exit(0);
})().catch(e => {
  log('FAIL ' + e.message);
  process.exit(1);
});
