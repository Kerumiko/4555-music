const t = require('./transformers.cjs');
t.env.cacheDir = t.MODELS;
t.env.remoteHost = 'https://hf-mirror.com';
(async () => {
  await t.pipeline('automatic-speech-recognition', t.modelPath('whisper-base'), { ...t.quant });
  console.log('base ok');
})().catch(e => { console.error('FAIL ' + e.message); process.exit(1); });
