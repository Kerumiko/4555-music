'use strict';
// Одноразовая правка настроек канала enenot_. Владелец канала не может зайти
// в кабинет сам (это аккаунт парня) и попросила переключить рамку плеера на
// новогоднюю и выключить AI-ответы на «кусь» со стороны сервера.
//
// Флаг в настройках не даёт правке сработать повторно: если стример потом сам
// сменит рамку или включит AI-ответы, сервер это не откатит.

const OWNER = 'enenot_';
const FLAG = 'enenotOwnerFix';

function isEnot(u) {
  return [u && u.username, u && u.lower, u && u.twitchLogin]
    .filter(Boolean)
    .some(x => String(x).trim().toLowerCase() === OWNER);
}

// users — массив аккаунтов, usettings — объект настроек по id.
// Возвращает id аккаунтов, чьи настройки изменились (их нужно сохранить).
function applyEnotFix(users, usettings) {
  const changed = [];
  for (const u of Array.isArray(users) ? users : []) {
    if (!u || !u.id || !isEnot(u)) continue;
    const s = usettings && usettings[u.id];
    if (!s || typeof s !== 'object' || s[FLAG]) continue;
    s[FLAG] = true;
    if (s.playerFrame === 'enot' || s.playerFrame === 'raccoon') {
      s.playerFrame = 'enotNewYear';
      s.shopItems = { ...(s.shopItems || {}), enotNewYear: true };
    }
    s.aiChatEnabled = false;
    changed.push(u.id);
  }
  return changed;
}

module.exports = { applyEnotFix, OWNER, FLAG };
