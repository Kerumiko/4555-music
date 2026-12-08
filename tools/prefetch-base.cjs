const t = require('./transformers.cjs');
t.env.cacheDir = 'D:/Projects/4555-new/data/models';
t.env.remoteHost = 'https://hf-mirror.com';
(async () => {
  await t.pipeline('automatic-speech-recognition', t.modelPath('whisper-base'), { quantized: true });
  console.log('base ok');
})().catch(e => { console.error('FAIL ' + e.message); process.exit(1); });
