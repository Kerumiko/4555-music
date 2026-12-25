// Небольшой Discord-бот для ИИ-аватара Аи: только по токену БОТА из
// DISCORD_BOT_TOKEN (никогда не пользовательский токен). Читает сообщения
// в разрешённом канале и состав голосового канала, отдаёт контекст в мозг
// и отвечает от себя тем же character. Не включается без токена.
'use strict';
const WebSocket = require('ws');
const brain = require('./avatar-brain.cjs');

const API = 'https://discord.com/api/v10';
const INTENTS = (1 << 0) | (1 << 1) | (1 << 9) | (1 << 10) | (1 << 15); // GUILDS, MEMBERS, GUILD_VOICE_STATES, GUILD_MESSAGES, MESSAGE_CONTENT

function tokenOf(env = process.env) { return String(env.DISCORD_BOT_TOKEN || '').trim(); }
function channelOf(env = process.env) { return String(env.DISCORD_AVATAR_CHANNEL || '').trim(); }

async function rest(path, token, opts = {}) {
  const r = await fetch(API + path, Object.assign({
    headers: { Authorization: 'Bot ' + token, 'Content-Type': 'application/json' }
  }, opts));
  if (r.status === 204) return {};
  const t = await r.text();
  let j = {};
  try { j = JSON.parse(t); } catch {}
  if (!r.ok) throw new Error('Discord ' + r.status + ': ' + String(j.message || t.slice(0, 120)));
  return j;
}

function voiceMembers(guildId, voiceStates) {
  const out = [];
  for (const [k, v] of voiceStates.entries()) {
    if (v.guild_id === guildId && v.channel_id) out.push(v.nick || v.user?.username || v.user_id);
  }
  return out;
}

async function start(env = process.env, opts = {}) {
  const token = tokenOf(env);
  if (!token) return { started: false, reason: 'no DISCORD_BOT_TOKEN' };
  const onlyChannel = channelOf(env);
  const voiceStates = new Map();
  let seq = null, heartbeatAck = true, sessionId = null, resumeUrl = null;
  let ws = null, heart, lastReply = 0;

  async function reply(channelId, text) {
    if (!text) return;
    await rest(`/channels/${channelId}/messages`, token, {
      method: 'POST', body: JSON.stringify({ content: String(text).slice(0, 280) })
    });
  }
  function send(op, d) { if (ws && ws.readyState === 1) ws.send(JSON.stringify({ op, d })); }
  function heartbeat() {
    if (!heartbeatAck) { try { ws?.close(); } catch {} return; }
    heartbeatAck = false;
    send(1, seq);
  }
  function hello(d) {
    heart && clearInterval(heart);
    heart = setInterval(heartbeat, d.heartbeat_interval).unref();
    if (sessionId && resumeUrl) {
      send(6, { token, session_id: sessionId, seq });
    } else {
      send(2, { token, intents: INTENTS, properties: { os: 'linux', browser: '4555-avatar', device: '4555-avatar' } });
    }
  }
  async function dispatch(t, d) {
    if (t === 'READY') {
      sessionId = d.session_id;
      resumeUrl = d.resume_gateway_url;
      console.log('[avatar-discord] готов как ' + d.user?.username);
    }
    if (t === 'VOICE_STATE_UPDATE' && d.guild_id) {
      if (d.channel_id) voiceStates.set(d.user_id, d);
      else voiceStates.delete(d.user_id);
    }
    if (t === 'MESSAGE_CREATE' && d.content && !d.author?.bot) {
      if (onlyChannel && d.channel_id !== onlyChannel) return;
      if (Date.now() - lastReply < 8000) return;
      const guildVoice = voiceMembers(d.guild_id, voiceStates).join(', ');
      const a = await brain.think({
        ukey: 'discord:' + (d.guild_id || d.channel_id),
        event: 'discord',
        who: d.author?.username,
        message: d.content,
        audio: guildVoice ? 'В голосовом канале сейчас: ' + guildVoice : ''
      });
      if (a.text) {
        lastReply = Date.now();
        await reply(d.channel_id, a.text);
        if (opts.onReply) opts.onReply(a);
      }
    }
  }
  function connect(url) {
    ws = new WebSocket(url || 'wss://gateway.discord.gg/?v=10&encoding=json');
    ws.on('message', raw => {
      let m;
      try { m = JSON.parse(String(raw)); } catch { return; }
      if (m.s != null) seq = m.s;
      if (m.op === 0) Promise.resolve(dispatch(m.t, m.d)).catch(e => console.warn('[avatar-discord] ' + e.message));
      if (m.op === 1) heartbeat();
      if (m.op === 10) hello(m.d);
      if (m.op === 11) heartbeatAck = true;
      if (m.op === 9) { sessionId = null; setTimeout(() => connect(), 1200); }
    });
    ws.on('close', () => { heart && clearInterval(heart); setTimeout(() => connect(resumeUrl), 2500); });
    ws.on('error', e => console.warn('[avatar-discord] ' + e.message));
  }
  connect();
  return { started: true, stop() { heart && clearInterval(heart); try { ws?.close(); } catch {} } };
}

module.exports = { start, tokenOf, channelOf, voiceMembers, INTENTS };
