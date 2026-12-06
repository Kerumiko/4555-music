// Подключение к OBS Studio через obs-websocket v5 (перенесено из TEST/lib/obs-client.js).
// Использование: node tools/obs.cjs status | node tools/obs.cjs player <url>
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const WebSocket = require('ws');

function cfg() {
  const p = path.join(process.env.APPDATA || '', 'obs-studio', 'plugin_config', 'obs-websocket', 'config.json');
  const c = JSON.parse(fs.readFileSync(p, 'utf8'));
  return { url: `ws://127.0.0.1:${Number(c.server_port) || 4455}`, password: c.server_password || '' };
}

const sha = s => crypto.createHash('sha256').update(s).digest('base64');

function connect() {
  const c = cfg();
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(c.url);
    let id = 0;
    const pending = new Map();
    const fail = e => { for (const p of pending.values()) p.reject(e); pending.clear(); reject(e); };
    ws.on('error', fail);
    ws.on('close', () => fail(new Error('OBS WebSocket закрыт')));
    ws.on('message', buf => {
      let m; try { m = JSON.parse(buf.toString()); } catch { return; }
      if (m.op === 0) {
        const h = m.d || {};
        const auth = h.authentication
          ? sha(sha(c.password + h.authentication.salt) + h.authentication.challenge)
          : undefined;
        ws.send(JSON.stringify({ op: 1, d: { rpcVersion: 1, ...(auth ? { authentication: auth } : {}) } }));
      } else if (m.op === 2) {
        resolve({
          request(type, data = {}) {
            return new Promise((res, rej) => {
              const rid = String(++id);
              pending.set(rid, { res, rej });
              ws.send(JSON.stringify({ op: 6, d: { requestType: type, requestId: rid, requestData: data } }));
              setTimeout(() => { if (pending.delete(rid)) rej(new Error(`timeout ${type}`)); }, 8000);
            });
          },
          close: () => ws.close()
        });
      } else if (m.op === 7) {
        const p = pending.get(m.d.requestId);
        if (!p) return;
        pending.delete(m.d.requestId);
        if (m.d.requestStatus?.result) p.res(m.d.responseData || {});
        else p.rej(new Error(`${m.d.requestType}: ${m.d.requestStatus?.comment || 'error'}`));
      }
    });
  });
}

async function status(obs) {
  const v = await obs.request('GetVersion');
  const scenes = await obs.request('GetSceneList');
  const out = { obs: v.obsVersion, current: scenes.currentProgramSceneName, scenes: [] };
  for (const s of scenes.scenes || []) {
    const items = (await obs.request('GetSceneItemList', { sceneName: s.sceneName })).sceneItems || [];
    const sources = [];
    for (const i of items) {
      let url = '';
      try {
        const r = await obs.request('GetInputSettings', { inputName: i.sourceName });
        url = r.inputSettings?.url || r.inputSettings?.file || '';
      } catch {}
      sources.push({ name: i.sourceName, enabled: i.sceneItemEnabled, url });
    }
    out.scenes.push({ name: s.sceneName, sources });
  }
  return out;
}

(async () => {
  const [cmd, arg] = process.argv.slice(2);
  const obs = await connect();
  try {
    if (cmd === 'status') {
      console.log(JSON.stringify(await status(obs), null, 2));
    } else if (cmd === 'player' && arg) {
      const scenes = (await obs.request('GetSceneList')).scenes || [];
      const current = (await obs.request('GetSceneList')).currentProgramSceneName;
      const scene = scenes.find(s => s.sceneName === 'Плеер 4555') ? 'Плеер 4555' : current;
      const items = (await obs.request('GetSceneItemList', { sceneName: scene })).sceneItems || [];
      const candidates = items.filter(i => /player|widget|4555|плеер/i.test(i.sourceName));
      let name = candidates[0]?.sourceName;
      if (!name) {
        name = '4555 — плеер';
        await obs.request('CreateInput', {
          sceneName: scene, inputName: name, inputKind: 'browser_source',
          inputSettings: { url: arg, width: 1920, height: 1080, reroute_audio: true },
          sceneItemEnabled: true
        });
        console.log(`created: ${name}`);
      } else {
        await obs.request('SetInputSettings', { inputName: name, inputSettings: { url: arg }, overlay: true });
        console.log(`updated: ${name}`);
      }
      try { await obs.request('RefreshBrowserSource', { inputName: name }); } catch {}
      console.log(JSON.stringify(await status(obs), null, 2));
    } else if (cmd === 'raccoon' && arg) {
      // Отдельный источник с енотом поверх плеера. Плеер не трогаем вообще.
      const file = process.argv[4] || path.join(__dirname, '..', 'public', 'frames', 'raccoon_player_frame_1920x1080.png');
      const name = '🦝 Рамка енот';
      const items = (await obs.request('GetSceneItemList', { sceneName: arg })).sceneItems || [];
      let item = items.find(i => i.sourceName === name);
      if (!item) {
        const inputs = (await obs.request('GetInputList')).inputs || [];
        let r;
        if (inputs.some(i => i.inputName === name)) {
          // Источник уже есть глобально — просто добавляем его в эту сцену.
          r = await obs.request('CreateSceneItem', { sceneName: arg, sourceName: name, sceneItemEnabled: true });
        } else {
          r = await obs.request('CreateInput', {
            sceneName: arg, inputName: name, inputKind: 'image_source',
            inputSettings: { file }, sceneItemEnabled: true
          });
        }
        item = { sceneItemId: r.sceneItemId, sourceName: name };
      } else {
        await obs.request('SetInputSettings', { inputName: name, inputSettings: { file } });
        await obs.request('SetSceneItemEnabled', { sceneName: arg, sceneItemId: item.sceneItemId, sceneItemEnabled: true });
      }
      await obs.request('SetSceneItemTransform', {
        sceneName: arg, sceneItemId: item.sceneItemId,
        sceneItemTransform: {
          positionX: 0, positionY: 0, alignment: 5,
          boundsType: 'OBS_BOUNDS_NONE', boundsAlignment: 5,
          boundsWidth: 1, boundsHeight: 1, scaleX: 1, scaleY: 1
        }
      });
      const after = (await obs.request('GetSceneItemList', { sceneName: arg })).sceneItems || [];
      await obs.request('SetSceneItemIndex', { sceneName: arg, sceneItemId: item.sceneItemId, sceneItemIndex: Math.max(0, after.length - 1) });
      const player = after.find(i => /4555.*плеер/i.test(i.sourceName));
      let playerUrl = '';
      if (player) {
        try { playerUrl = (await obs.request('GetInputSettings', { inputName: player.sourceName })).inputSettings?.url || ''; } catch {}
      }
      console.log(JSON.stringify({ scene: arg, source: name, file, topIndex: after.length - 1, playerUntouched: playerUrl }, null, 2));
    } else if (cmd === 'frame' && arg) {
      // Добавляем существующую рамку чата в сцену, НЕ трогая источник плеера.
      const frameName = process.argv[4] || '🩸 Рамка чата — стиль канала';
      const items = (await obs.request('GetSceneItemList', { sceneName: arg })).sceneItems || [];
      let item = items.find(i => i.sourceName === frameName);
      if (!item) {
        const r = await obs.request('CreateSceneItem', { sceneName: arg, sourceName: frameName, sceneItemEnabled: true });
        item = { sceneItemId: r.sceneItemId, sourceName: frameName };
      } else {
        await obs.request('SetSceneItemEnabled', { sceneName: arg, sceneItemId: item.sceneItemId, sceneItemEnabled: true });
      }
      const transform = {
        positionX: 0, positionY: 0, alignment: 5,
        boundsType: 'OBS_BOUNDS_NONE', boundsAlignment: 5,
        boundsWidth: 1, boundsHeight: 1, scaleX: 1, scaleY: 1
      };
      await obs.request('SetSceneItemTransform', { sceneName: arg, sceneItemId: item.sceneItemId, sceneItemTransform: transform });
      const after = (await obs.request('GetSceneItemList', { sceneName: arg })).sceneItems || [];
      await obs.request('SetSceneItemIndex', { sceneName: arg, sceneItemId: item.sceneItemId, sceneItemIndex: Math.max(0, after.length - 1) });
      try { await obs.request('RefreshBrowserSource', { inputName: frameName }); } catch {}
      const playerItem = after.find(i => /4555.*плеер/i.test(i.sourceName));
      let playerUrl = '';
      if (playerItem) {
        try { playerUrl = (await obs.request('GetInputSettings', { inputName: playerItem.sourceName })).inputSettings?.url || ''; } catch {}
      }
      console.log(JSON.stringify({ scene: arg, frame: frameName, itemId: item.sceneItemId, topIndex: after.length - 1, playerUntouched: playerUrl }, null, 2));
    } else if (cmd === 'enable' && arg) {
      const sourceName = process.argv[4];
      const items = (await obs.request('GetSceneItemList', { sceneName: arg })).sceneItems || [];
      const changed = [];
      for (const i of items.filter(i => i.sourceName === sourceName)) {
        await obs.request('SetSceneItemEnabled', { sceneName: arg, sceneItemId: i.sceneItemId, sceneItemEnabled: true });
        changed.push(i.sceneItemId);
      }
      console.log(JSON.stringify({ scene: arg, source: sourceName, enabledIds: changed }, null, 2));
    } else if (cmd === 'disable' && arg) {
      const sourceName = process.argv[4];
      const items = (await obs.request('GetSceneItemList', { sceneName: arg })).sceneItems || [];
      const changed = [];
      for (const i of items.filter(i => i.sourceName === sourceName)) {
        await obs.request('SetSceneItemEnabled', { sceneName: arg, sceneItemId: i.sceneItemId, sceneItemEnabled: false });
        changed.push(i.sceneItemId);
      }
      console.log(JSON.stringify({ scene: arg, source: sourceName, disabledIds: changed }, null, 2));
    } else if (cmd === 'addplayer' && arg) {
      const scene = arg, url = process.argv[4], name = '🎵 4555 — плеер';
      const items = (await obs.request('GetSceneItemList', { sceneName: scene })).sceneItems || [];
      let item = items.find(i => i.sourceName === name);
      if (!item) {
        const inputs = (await obs.request('GetInputList')).inputs || [];
        let r;
        if (inputs.some(i => i.inputName === name)) {
          r = await obs.request('CreateSceneItem', { sceneName: scene, sourceName: name, sceneItemEnabled: true });
        } else {
          r = await obs.request('CreateInput', {
            sceneName: scene, inputName: name, inputKind: 'browser_source',
            inputSettings: { url, width: 1920, height: 1080, reroute_audio: true }, sceneItemEnabled: true
          });
        }
        item = { sceneItemId: r.sceneItemId };
      } else {
        await obs.request('SetInputSettings', { inputName: name, inputSettings: { url }, overlay: true });
      }
      await obs.request('SetSceneItemEnabled', { sceneName: scene, sceneItemId: item.sceneItemId, sceneItemEnabled: true });
      await obs.request('SetSceneItemTransform', {
        sceneName: scene, sceneItemId: item.sceneItemId,
        sceneItemTransform: { positionX: 0, positionY: 0, alignment: 5, boundsType: 'OBS_BOUNDS_NONE', boundsAlignment: 5, boundsWidth: 1, boundsHeight: 1, scaleX: 1, scaleY: 1 }
      });
      console.log(JSON.stringify({ scene, source: name, url }, null, 2));
    } else if (cmd === 'seturl' && arg) {
      const sourceName = process.argv[4], url = process.argv[5];
      await obs.request('SetInputSettings', { inputName: sourceName, inputSettings: { url }, overlay: true });
      try { await obs.request('RefreshBrowserSource', { inputName: sourceName }); } catch {}
      console.log(JSON.stringify({ source: sourceName, url }, null, 2));
    } else if (cmd === 'refresh' && arg) {
      try { await obs.request('RefreshBrowserSource', { inputName: arg }); console.log('refreshed ' + arg); }
      catch (e) { console.log('refresh failed: ' + e.message); }
    } else if (cmd === 'fullscreen' && arg) {
      const sourceName = process.argv[4];
      const items = (await obs.request('GetSceneItemList', { sceneName: arg })).sceneItems || [];
      const ids = [];
      for (const i of items.filter(i => i.sourceName === sourceName)) {
        await obs.request('SetSceneItemTransform', {
          sceneName: arg, sceneItemId: i.sceneItemId,
          sceneItemTransform: {
            positionX: 0, positionY: 0, alignment: 5,
            boundsType: 'OBS_BOUNDS_NONE', boundsAlignment: 5,
            boundsWidth: 1, boundsHeight: 1, scaleX: 1, scaleY: 1
          }
        });
        ids.push(i.sceneItemId);
      }
      console.log(JSON.stringify({ scene: arg, source: sourceName, fullscreenIds: ids }, null, 2));
    } else if (cmd === 'lock' && arg) {
      const sourceName = process.argv[4];
      const items = (await obs.request('GetSceneItemList', { sceneName: arg })).sceneItems || [];
      const ids = [];
      for (const i of items.filter(i => i.sourceName === sourceName)) {
        await obs.request('SetSceneItemLocked', { sceneName: arg, sceneItemId: i.sceneItemId, sceneItemLocked: true });
        ids.push(i.sceneItemId);
      }
      console.log(JSON.stringify({ scene: arg, source: sourceName, lockedIds: ids }, null, 2));
    } else if (cmd === 'unlock' && arg) {
      const sourceName = process.argv[4];
      const items = (await obs.request('GetSceneItemList', { sceneName: arg })).sceneItems || [];
      const ids = [];
      for (const i of items.filter(i => i.sourceName === sourceName)) {
        await obs.request('SetSceneItemLocked', { sceneName: arg, sceneItemId: i.sceneItemId, sceneItemLocked: false });
        ids.push(i.sceneItemId);
      }
      console.log(JSON.stringify({ scene: arg, source: sourceName, unlockedIds: ids }, null, 2));
    } else if (cmd === 'transform' && arg) {
      const sourceName = process.argv[4];
      const items = (await obs.request('GetSceneItemList', { sceneName: arg })).sceneItems || [];
      const out = [];
      for (const i of items.filter(i => i.sourceName === sourceName)) {
        out.push(await obs.request('GetSceneItemTransform', { sceneName: arg, sceneItemId: i.sceneItemId }));
      }
      console.log(JSON.stringify(out, null, 2));
    } else if (cmd === 'settings' && arg) {
      console.log(JSON.stringify(await obs.request('GetInputSettings', { inputName: arg }), null, 2));
    } else if (cmd === 'preview' && arg) {
      try {
        await obs.request('SetCurrentPreviewScene', { sceneName: arg });
        console.log('preview scene:', arg);
      } catch (e) {
        console.log('preview unavailable:', e.message);
        await obs.request('SetCurrentProgramScene', { sceneName: arg });
        console.log('program scene:', arg);
      }
    } else if (cmd === 'playerall' && arg) {
      // Меняем URL у всех существующих источников плеера и включаем его
      // в музыкальной сцене — там пользователь будет тестировать.
      const enableScene = process.argv[4] || '🎵 Музыка — 4555';
      const scenes = (await obs.request('GetSceneList')).scenes || [];
      const names = new Set();
      for (const s of scenes) {
        const items = (await obs.request('GetSceneItemList', { sceneName: s.sceneName })).sceneItems || [];
        for (const i of items.filter(i => /4555.*плеер|плеер.*4555/i.test(i.sourceName))) {
          names.add(i.sourceName);
          await obs.request('SetInputSettings', {
            inputName: i.sourceName, inputSettings: { url: arg, width: 1920, height: 1080, reroute_audio: true }, overlay: true
          });
          if (s.sceneName === enableScene) {
            await obs.request('SetSceneItemEnabled', { sceneName: s.sceneName, sceneItemId: i.sceneItemId, sceneItemEnabled: true });
          }
        }
      }
      for (const name of names) { try { await obs.request('RefreshBrowserSource', { inputName: name }); } catch {} }
      console.log(JSON.stringify({ updated: [...names], enabledIn: enableScene, url: arg }, null, 2));
    } else {
      console.log('usage: node tools/obs.cjs status | player <url> | playerall <url> [scene]');
    }
  } finally { obs.close(); }
})().catch(e => { console.error('OBS error:', e.message); process.exitCode = 1; });
