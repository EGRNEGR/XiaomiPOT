// Unified minimalist UI builders, 4-row dashboard grid, submenus, and FSM state in sdk/kv.
// No Reply Keyboard — all interactions live in Inline buttons on the single pinned message.

import { api, kv } from 'sdk';
import {
  DEFAULT_TZ_OFFSET_MIN,
  WEEKDAY_SHORT,
  computeNextRun,
  formatCountdownRun,
  formatDaysShort,
  formatDurationRu,
  getPreset,
  toLocalParts,
} from './scheduler.js';
import { COOK_MODES, WATER_MODES } from './xiaomi.js';
import {
  CLEANING_VACUUM_STATUSES,
  VACUUM_CONSUMABLE_WARN_PCT,
  decodeVacuumFault,
  formatVacuumFaultSummary,
  getLowVacuumConsumables,
  isVacuumActive,
} from './devices/vacuum.js';
import {
  formatAquariumScheduleBrief,
  formatAquariumSlotAction,
} from './aquarium_scheduler.js';
import {
  AQUARIUM_FILTER_WARN_PCT,
  FLOW_SPEED_MAP,
  LIGHT_MODE_MAP,
  PUMP_FAULT_STATUSES,
  formatAquariumExceptionLines,
} from './devices/aquarium.js';

export const DEVICE_META = {
  kettle: { id: 'kettle', code: 'kt', label: 'Чайник', emoji: '🫖' },
  vacuum: { id: 'vacuum', code: 'vac', label: 'Пылесос', emoji: '🤖' },
  aquarium: { id: 'aquarium', code: 'aq', label: 'Аквариум', emoji: '🐟' },
};

export const DEVICE_CODE_TO_ID = {
  kt: 'kettle',
  vac: 'vacuum',
  aq: 'aquarium',
};

export function buildDeviceTabRow(subscriptions, activeTab) {
  if (!Array.isArray(subscriptions) || subscriptions.length < 2) return null;
  return subscriptions
    .filter((id) => Object.hasOwn(DEVICE_META, id))
    .map((id) => {
      const m = DEVICE_META[id];
      return {
        text: id === activeTab ? `✅ ${m.label}` : `${m.emoji} ${m.label}`,
        callback_data: `dev:tab:${m.code}`,
      };
    });
}

export function prependDeviceTabs(inlineKeyboard, subscriptions, activeTab) {
  const tabRow = buildDeviceTabRow(subscriptions, activeTab);
  if (!tabRow) return inlineKeyboard;
  return [tabRow, ...inlineKeyboard];
}

function formatDurationCompact(totalMinutes) {
  const mins = Math.max(0, Math.round(Number(totalMinutes) || 0));
  if (mins === 0) return '<1 мин';
  if (mins < 60) return `${mins} мин`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  return m === 0 ? `${h} ч` : `${h}ч ${m}м`;
}

export function buildVacuumStatusLine(snap) {
  if (!snap) return '⚠️ Пылесос | статус не получен';
  if (snap.online === false || snap.errorText) return `⚠️ Пылесос | ${snap.errorText || 'не в сети'}`;
  if (snap.status === 4) {
    const decoded = decodeVacuumFault(snap.fault);
    return decoded
      ? `⚠️ Пылесос | ${decoded.title} | ${snap.battery}%`
      : `⚠️ Пылесос | ошибка | ${snap.battery}%`;
  }
  if (CLEANING_VACUUM_STATUSES.has(snap.status)) {
    const area = snap.cleanArea ? ` | ${snap.cleanArea} м²` : '';
    return `🤖 ${snap.statusLabel}${area} | ${snap.battery}%`;
  }
  if (snap.status === 8 && snap.dryLeftTime > 0) {
    return `🤖 Сушка | ${formatDurationCompact(snap.dryLeftTime)}`;
  }
  if (snap.status === 5 || snap.status === 9 || snap.status === 10 || snap.status === 22) {
    return `🤖 ${snap.statusLabel} | ${snap.battery}%`;
  }
  const low = getLowVacuumConsumables(snap, VACUUM_CONSUMABLE_WARN_PCT);
  if (low.length > 0) {
    return `🤖 На базе | ${snap.battery}% | износ (${low.length})`;
  }
  return `🤖 ${snap.statusLabel} | ${snap.battery}%`;
}

export function buildAquariumStatusLine(snap) {
  if (!snap) return '⚠️ Аквариум | статус не получен';
  if (snap.online === false || snap.errorText) return `⚠️ Аквариум | ${snap.errorText || 'не в сети'}`;
  if (PUMP_FAULT_STATUSES.has(snap.waterPumpStatus)) {
    return `⚠️ Аквариум | помпа (${snap.waterPumpStatusLabel.toLowerCase()})`;
  }
  if (snap.tempStatus === 0 || snap.tempStatus === 2) {
    return `⚠️ Аквариум | датчик t° (${snap.tempStatusLabel.toLowerCase()})`;
  }
  const lightText = snap.lightOn ? 'свет вкл' : 'свет выкл';
  const filterWarn = snap.filterPct <= AQUARIUM_FILTER_WARN_PCT ? ` | фильтр ${snap.filterPct}%` : '';
  return `🐟 ${snap.temperature} °C | ${lightText}${filterWarn}`;
}

// Compute the single-line Telegram pinned preview strictly from the chat's subscribed devices.
export function buildMultiStatusLine(snapshots, subscriptions, activeTab, nextRun, nowMs = Date.now(), tzOffsetMin = DEFAULT_TZ_OFFSET_MIN) {
  const subs = Array.isArray(subscriptions) && subscriptions.length > 0 ? subscriptions : ['kettle'];
  if (subs.length === 1) {
    const only = subs[0];
    if (only === 'vacuum') return buildVacuumStatusLine(snapshots?.vacuum);
    if (only === 'aquarium') return buildAquariumStatusLine(snapshots?.aquarium);
    return buildStatusLine(snapshots?.kettle, nextRun, nowMs, tzOffsetMin);
  }

  // Priority: hardware errors -> active kettle/vacuum work -> active tab summary.
  if (subs.includes('kettle')) {
    const k = snapshots?.kettle;
    if (k && k.online && k.fault > 0) return buildStatusLine(k, nextRun, nowMs, tzOffsetMin);
  }
  if (subs.includes('vacuum')) {
    const v = snapshots?.vacuum;
    if (v && v.online && v.status === 4) return buildVacuumStatusLine(v);
  }
  if (subs.includes('aquarium')) {
    const a = snapshots?.aquarium;
    if (a && a.online && (PUMP_FAULT_STATUSES.has(a.waterPumpStatus) || a.tempStatus === 0 || a.tempStatus === 2)) {
      return buildAquariumStatusLine(a);
    }
  }
  if (subs.includes('kettle')) {
    const k = snapshots?.kettle;
    if (k && k.online && (k.status === 2 || k.status === 3 || k.status === 4)) {
      return buildStatusLine(k, nextRun, nowMs, tzOffsetMin);
    }
  }
  if (subs.includes('vacuum')) {
    const v = snapshots?.vacuum;
    if (isVacuumActive(v)) return buildVacuumStatusLine(v);
  }

  const target = subs.includes(activeTab) ? activeTab : subs[0];
  if (target === 'vacuum') return buildVacuumStatusLine(snapshots?.vacuum);
  if (target === 'aquarium') return buildAquariumStatusLine(snapshots?.aquarium);
  return buildStatusLine(snapshots?.kettle, nextRun, nowMs, tzOffsetMin);
}

export const FSM_TTL_SECONDS = 600;

function fsmKey(userId) {
  return `fsm:${userId}`;
}

export async function getFsm(userId) {
  return kv.get(fsmKey(userId));
}

export async function setFsm(userId, step, data = {}) {
  await kv.set(fsmKey(userId), { step, data, updatedAt: Date.now() }, { ttl: FSM_TTL_SECONDS });
}

export async function clearFsm(userId) {
  await kv.delete(fsmKey(userId));
}

export async function safeDeleteMessage(chatId, messageId) {
  try {
    await api.deleteMessage({ chat_id: chatId, message_id: messageId });
    return true;
  } catch {
    return false;
  }
}

// Sends remove_keyboard without deleting immediately so mobile (Android) clients reliably hide cached Reply Keyboards.
// Returns the notice message_id so the next user interaction can delete it cleanly.
export async function removeReplyKeyboard(chatId) {
  try {
    const sent = await api.sendMessage({
      chat_id: chatId,
      text: 'Обновил интерфейс — лишняя нижняя панель скрыта',
      reply_markup: { remove_keyboard: true },
      disable_notification: true,
    });
    return sent?.message_id ?? null;
  } catch {
    return null;
  }
}

function formatFinishClock(nowMs, addMinutes, tzOffsetMin) {
  const target = toLocalParts(nowMs + Math.max(0, addMinutes) * 60000, tzOffsetMin);
  return target.hhmm;
}

// Ultra-compact single-line summary for Telegram's pinned top bar (fits without clipping on mobile).
export function buildStatusLine(snapshot, nextRun, nowMs = Date.now(), tzOffsetMin = DEFAULT_TZ_OFFSET_MIN) {
  if (!snapshot) {
    return '⚠️ Чайник | статус не получен';
  }
  if (snapshot.online === false || snapshot.errorText) {
    return `⚠️ ${snapshot.errorText || 'Чайник не в сети'}`;
  }
  if (snapshot.fault && snapshot.fault !== 0) {
    const label = String(snapshot.faultLabel || `код ${snapshot.fault}`).toLowerCase();
    return `⚠️ Чайник | ${label}`;
  }

  const basketText = snapshot.teaBasketStatus === 1 ? 'опущен' : 'поднят';
  const modeDef = COOK_MODES[snapshot.cookMode];
  const modeTitle = modeDef ? `${modeDef.emoji} ${modeDef.name}` : snapshot.cookModeLabel || 'Чай';
  const modeName = modeDef ? modeDef.name : snapshot.cookModeLabel || 'Чай';

  if (snapshot.status === 2) {
    const rem = Number(snapshot.leftTime) || 0;
    if (rem > 0) {
      const endClock = formatFinishClock(nowMs, rem, tzOffsetMin);
      return `${modeTitle} | ${formatDurationCompact(rem)} | до ${endClock}`;
    }
    if (snapshot.cookMode === 1) {
      return `${modeTitle} | до 100 °C`;
    }
    if (snapshot.cookMode === 7) {
      const targetKw = Number(snapshot.keepWarmTemp) || modeDef?.keepWarmTemp || 65;
      return `${modeTitle} | до ${targetKw} °C`;
    }
    const soakTemp = Number(snapshot.soakingTemp) || modeDef?.soakingTemp || 95;
    if (snapshot.teaBasketStatus === 1) {
      return `${modeTitle} | заварка ${soakTemp} °C`;
    }
    if (snapshot.waterMode === 1 && soakTemp < 100) {
      return `${modeTitle} | 100→${soakTemp} °C`;
    }
    return `${modeTitle} | до ${soakTemp} °C`;
  }
  if (snapshot.status === 3) {
    const rem = Number(snapshot.reservationLeftTime) || 0;
    if (rem > 0) {
      const startClock = formatFinishClock(nowMs, rem, tzOffsetMin);
      return `⏳ ${modeName} | ${formatDurationCompact(rem)} | в ${startClock}`;
    }
    return `⏳ ${modeName} | отложенный старт`;
  }
  if (snapshot.status === 4) {
    const rem = Number(snapshot.leftTime) || 0;
    if (rem > 0) {
      const endClock = formatFinishClock(nowMs, rem, tzOffsetMin);
      return `♨️ ${snapshot.keepWarmTemp} °C | ${formatDurationCompact(rem)} | до ${endClock}`;
    }
    return `♨️ Подогрев | до ${snapshot.keepWarmTemp} °C`;
  }

  if (nextRun && nextRun.hhmm) {
    return `🫖 Готов | ${snapshot.temperature} °C | старт ${nextRun.hhmm}`;
  }
  return `🫖 Готов | ${snapshot.temperature} °C | ${basketText}`;
}

export function buildDetailedKettleHeader(snapshot, nowMs = Date.now(), tzOffsetMin = DEFAULT_TZ_OFFSET_MIN) {
  if (!snapshot) {
    return '⚠️ Статус не получен — нажмите «Обновить»';
  }
  if (snapshot.online === false || snapshot.errorText) {
    return `⚠️ ${snapshot.errorText || 'Чайник не в сети'}`;
  }
  if (snapshot.fault && snapshot.fault !== 0) {
    const label = String(snapshot.faultLabel || `код ${snapshot.fault}`).toLowerCase();
    return `⚠️ Ошибка: ${label}`;
  }

  const basketText = snapshot.teaBasketStatus === 1 ? 'опущен' : 'поднят';
  const modeDef = COOK_MODES[snapshot.cookMode];
  const modeTitle = modeDef ? `${modeDef.emoji} ${modeDef.name}` : snapshot.cookModeLabel || 'Чай';
  const modeName = modeDef ? modeDef.name : snapshot.cookModeLabel || 'Чай';

  if (snapshot.status === 2) {
    const rem = Number(snapshot.leftTime) || 0;
    if (rem > 0) {
      const endClock = formatFinishClock(nowMs, rem, tzOffsetMin);
      return `${modeTitle} — осталось ${formatDurationRu(rem)} (до ${endClock})`;
    }
    if (snapshot.cookMode === 1) {
      return `${modeTitle} — нагрев до 100 °C`;
    }
    if (snapshot.cookMode === 7) {
      const targetKw = Number(snapshot.keepWarmTemp) || modeDef?.keepWarmTemp || 65;
      return `${modeTitle} — нагрев до ${targetKw} °C`;
    }
    const soakTemp = Number(snapshot.soakingTemp) || modeDef?.soakingTemp || 95;
    if (snapshot.teaBasketStatus === 1) {
      return `${modeTitle} — заваривание при ${soakTemp} °C`;
    }
    if (snapshot.waterMode === 1 && soakTemp < 100) {
      return `${modeTitle} — нагрев до 100 °C (заварка ${soakTemp} °C)`;
    }
    return `${modeTitle} — нагрев до ${soakTemp} °C`;
  }
  if (snapshot.status === 3) {
    const rem = Number(snapshot.reservationLeftTime) || 0;
    if (rem > 0) {
      const startClock = formatFinishClock(nowMs, rem, tzOffsetMin);
      return `⏳ ${modeName} — старт в ${startClock} (через ${formatDurationRu(rem)})`;
    }
    return `⏳ ${modeName} — отложенный старт`;
  }
  if (snapshot.status === 4) {
    const rem = Number(snapshot.leftTime) || 0;
    if (rem > 0) {
      const endClock = formatFinishClock(nowMs, rem, tzOffsetMin);
      return `♨️ Подогрев ${snapshot.keepWarmTemp} °C — осталось ${formatDurationRu(rem)} (до ${endClock})`;
    }
    return `♨️ Подогрев до ${snapshot.keepWarmTemp} °C`;
  }

  return `🫖 Готов, ${snapshot.temperature} °C, заварник ${basketText}`;
}

export function composeSubmenuText(_statusLine, subBody) {
  return String(subBody || '');
}

export function buildClosedView() {
  return {
    text: '🔒 Сессия закрыта',
    reply_markup: {
      inline_keyboard: [[{ text: '🔑 Войти', callback_data: 'auth:start' }]],
    },
  };
}

export function buildLoginPromptView(text) {
  return {
    text,
    reply_markup: {
      inline_keyboard: [[{ text: '✖️ Отмена', callback_data: 'auth:cancel' }]],
    },
  };
}

export function buildUnauthStartView({ isFirstOwner = false } = {}) {
  const lines = isFirstOwner
    ? [
        '🫖 Mijia Kettle 2 Pro',
        'Первый вход привяжет вас как владельца (owner).',
        'Нажмите «Войти», затем введите логин и пароль бота.',
      ]
    : [
        '🫖 Mijia Kettle 2 Pro',
        'Доступ по приглашению от владельца.',
        'Нажмите «Войти», чтобы ввести код приглашения, логин и пароль.',
      ];
  return {
    text: lines.join('\n'),
    reply_markup: {
      inline_keyboard: [[{ text: '🔑 Войти', callback_data: 'auth:start' }]],
    },
  };
}

// Interactive dashboard panel (Message 2, unpinned, below compact pinned bar).
export function buildDashboardView(snapshot, preset, schedConfig, nowMs = Date.now()) {
  const tzOffsetMin = Number.isFinite(schedConfig?.tzOffsetMin) ? schedConfig.tzOffsetMin : DEFAULT_TZ_OFFSET_MIN;
  const nextRun = computeNextRun(schedConfig, nowMs);
  const statusLine = buildDetailedKettleHeader(snapshot, nowMs, tzOffsetMin);
  const lines = [statusLine];

  if (!snapshot || !snapshot.online) {
    lines.push(`⏰ ${formatCountdownRun(nextRun)}`);
  } else {
    const basketText = snapshot.teaBasketStatus === 1 ? 'опущен' : 'поднят';
    const modeDef = COOK_MODES[snapshot.cookMode];
    const modeName = modeDef ? modeDef.name : snapshot.cookModeLabel || 'Чай';

    if (snapshot.fault && snapshot.fault !== 0) {
      lines.push(`Сейчас: ${snapshot.temperature} °C, заварник ${basketText}`);
      lines.push(`⏰ ${formatCountdownRun(nextRun)}`);
    } else if (snapshot.status === 2 || snapshot.status === 3) {
      lines.push(`Сейчас: ${snapshot.temperature} °C, заварник ${basketText}`);
      lines.push(
        snapshot.autoKeepWarm
          ? `Автоподогрев: ${snapshot.keepWarmTemp} °C на ${formatDurationRu(snapshot.keepWarmTime)}`
          : 'Автоподогрев выключен',
      );
    } else if (snapshot.status === 4) {
      lines.push(`Сейчас: ${snapshot.temperature} °C, режим: ${modeName}, заварник ${basketText}`);
      lines.push(`⏰ ${formatCountdownRun(nextRun)}`);
    } else {
      lines.push(`Режим: ${modeName}`);
      lines.push(`⏰ ${formatCountdownRun(nextRun)}`);
    }

    if (snapshot.remoteControllable === false) {
      lines.push('⚠️ Удалённое управление отключено на чайнике');
    }
  }

  const isActive = Boolean(
    snapshot && snapshot.online && (snapshot.status === 2 || snapshot.status === 3 || snapshot.status === 4),
  );
  const reheatTemp = preset.keepWarmTemp || 65;
  const basketBtn = snapshot && snapshot.online && snapshot.teaBasketStatus === 1
    ? '🫖 Поднять'
    : '🫖 Опустить';

  const keyboard = [
    // Row 1: Preset run (concise name so tea never clips) + always-available emergency Stop
    isActive
      ? [{ text: '⏹ Стоп', callback_data: 'kettle:stop' }]
      : [
          { text: `▶️ ${preset.label}`, callback_data: 'preset:run' },
          { text: '⏹ Стоп', callback_data: 'kettle:stop' },
        ],
    // Row 2: Quick reheat + 1-tap tea basket toggle
    [
      { text: `♨️ Подогреть (${reheatTemp} °C)`, callback_data: 'kettle:reheat' },
      { text: basketBtn, callback_data: 'basket:toggle' },
    ],
    // Row 3: Modes + Schedule (Delayed start lives inside Schedule)
    [
      { text: '🍵 Чай и режимы', callback_data: 'tea:menu' },
      { text: '⏰ Расписание', callback_data: 'sched:menu' },
    ],
    // Row 4: Refresh + Settings (Logout, access & rare params live inside Settings)
    [
      { text: '🔄 Обновить', callback_data: 'dash:refresh' },
      { text: '⚙️ Настройки', callback_data: 'set:menu' },
    ],
  ];

  return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboard } };
}

export function buildTeaMenuView() {
  const modes = Object.values(COOK_MODES);
  const keyboard = [];
  for (let i = 0; i < modes.length; i += 2) {
    const row = [
      { text: `${modes[i].emoji} ${modes[i].name}`, callback_data: `tea:pick:${modes[i].id}` },
    ];
    if (modes[i + 1]) {
      row.push({ text: `${modes[i + 1].emoji} ${modes[i + 1].name}`, callback_data: `tea:pick:${modes[i + 1].id}` });
    }
    keyboard.push(row);
  }
  keyboard.push([{ text: '← Назад', callback_data: 'dash:home' }]);
  return {
    text: '🍵 Выберите режим или сорт чая:',
    reply_markup: { inline_keyboard: keyboard },
  };
}

export function buildTeaConfigView(draft) {
  const modeDef = COOK_MODES[draft.cookMode] || COOK_MODES[3];
  const lines = [
    `${modeDef.emoji} ${modeDef.name}`,
    `Вода: ${WATER_MODES[draft.waterMode] || 'С кипячением'}`,
  ];
  if (modeDef.tunableSoak) {
    lines.push(`Заваривание: ${draft.soakingTemp} °C, ${draft.soakingTime} мин`);
  }
  lines.push(
    draft.autoKeepWarm
      ? `Автоподогрев: вкл (${draft.keepWarmTemp} °C, ${formatDurationRu(draft.keepWarmTime)})`
      : 'Автоподогрев: выкл',
  );

  const keyboard = [];
  if (modeDef.tunableSoak) {
    keyboard.push([
      { text: `Вода: ${draft.waterMode === 1 ? 'с кипячением' : 'чистая'}`, callback_data: 'tea:water' },
    ]);
    keyboard.push([
      { text: '−5 °C', callback_data: 'tea:temp:-5' },
      { text: `Заварка ${draft.soakingTemp} °C`, callback_data: 'tea:temp:ask' },
      { text: '+5 °C', callback_data: 'tea:temp:+5' },
    ]);
    keyboard.push([
      { text: '−1 мин', callback_data: 'tea:time:-1' },
      { text: `Время ${draft.soakingTime} мин`, callback_data: 'tea:time:ask' },
      { text: '+1 мин', callback_data: 'tea:time:+1' },
    ]);
  }

  keyboard.push([
    {
      text: draft.autoKeepWarm ? '♨️ Автоподогрев: вкл' : '♨️ Автоподогрев: выкл',
      callback_data: 'tea:kw:toggle',
    },
  ]);

  if (draft.autoKeepWarm || draft.cookMode === 7) {
    keyboard.push([
      { text: '−5 °C', callback_data: 'tea:kwtemp:-5' },
      { text: `Подогрев ${draft.keepWarmTemp} °C`, callback_data: 'tea:kwtemp:ask' },
      { text: '+5 °C', callback_data: 'tea:kwtemp:+5' },
    ]);
    keyboard.push([
      { text: '30 мин', callback_data: 'tea:kwtime:30' },
      { text: '1 ч', callback_data: 'tea:kwtime:60' },
      { text: '2 ч', callback_data: 'tea:kwtime:120' },
      { text: '4 ч', callback_data: 'tea:kwtime:240' },
    ]);
  }

  keyboard.push([
    { text: '▶️ Запустить', callback_data: 'tea:run' },
    { text: '⏳ Отложить', callback_data: 'delay:menu' },
  ]);
  keyboard.push([
    { text: '⭐ В пресет', callback_data: 'tea:savepreset' },
    { text: '← Назад', callback_data: 'tea:menu' },
  ]);

  return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboard } };
}

export function buildDelayView(draft, snapshot) {
  const modeDef = COOK_MODES[draft.cookMode] || COOK_MODES[3];
  const lines = [
    '⏳ Отложенный старт (встроенный таймер чайника)',
    `Режим: ${modeDef.emoji} ${modeDef.name}`,
  ];
  if (snapshot && snapshot.online && snapshot.status === 3 && snapshot.reservationLeftTime > 0) {
    lines.push(`Активный таймер: старт через ${formatDurationRu(snapshot.reservationLeftTime)}`);
  }

  const keyboard = [
    [
      { text: '15 мин', callback_data: 'delay:run:15' },
      { text: '30 мин', callback_data: 'delay:run:30' },
      { text: '1 ч', callback_data: 'delay:run:60' },
      { text: '2 ч', callback_data: 'delay:run:120' },
    ],
    [{ text: '⌨️ Ввести время (ЧЧ:ММ или мин)', callback_data: 'delay:ask' }],
  ];
  if (snapshot && snapshot.online && snapshot.status === 3) {
    keyboard.push([{ text: '⏹ Отменить таймер', callback_data: 'kettle:stop' }]);
  }
  keyboard.push([{ text: '← К расписанию', callback_data: 'sched:menu' }]);

  return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboard } };
}

export function buildScheduleMenuView(schedConfig, nowMs = Date.now()) {
  const nextRun = computeNextRun(schedConfig, nowMs);
  const lines = ['⏰ Расписание (UTC+3)', formatCountdownRun(nextRun), ''];

  const keyboard = [];
  for (const slot of schedConfig.slots) {
    const modeDef = COOK_MODES[slot.cookMode] || COOK_MODES[3];
    const flag = slot.enabled ? '🟢' : '⚪';
    lines.push(`${flag} ${slot.time} — ${modeDef.name} (${formatDaysShort(slot.days)})`);
    keyboard.push([
      {
        text: `${flag} ${slot.time}, ${modeDef.name}`,
        callback_data: `sched:edit:${slot.id}`,
      },
      {
        text: slot.enabled ? 'Выкл' : 'Вкл',
        callback_data: `sched:tog:${slot.id}`,
      },
    ]);
  }

  const actionsRow = [{ text: '⏳ Отложенный старт', callback_data: 'delay:menu' }];
  if (schedConfig.slots.length < 6) {
    actionsRow.push({ text: '➕ Добавить слот', callback_data: 'sched:add' });
  }
  keyboard.push(actionsRow);
  keyboard.push([{ text: '← Назад', callback_data: 'dash:home' }]);

  return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboard } };
}

export function buildScheduleEditView(slot, canDelete) {
  const modeDef = COOK_MODES[slot.cookMode] || COOK_MODES[3];
  const lines = [
    `⏰ Слот: ${slot.name}`,
    `Статус: ${slot.enabled ? 'включён' : 'выключен'}`,
    `Время: ${slot.time} (UTC+3)`,
    `Дни: ${formatDaysShort(slot.days)}`,
    `Режим: ${modeDef.emoji} ${modeDef.name}`,
  ];
  if (modeDef.tunableSoak) {
    lines.push(`Заваривание: ${slot.soakingTemp} °C, ${slot.soakingTime} мин (${WATER_MODES[slot.waterMode] || 'С кипячением'})`);
  }
  lines.push(
    slot.autoKeepWarm
      ? `Автоподогрев: вкл (${slot.keepWarmTemp} °C, ${formatDurationRu(slot.keepWarmTime)})`
      : 'Автоподогрев: выкл',
  );

  const daySet = new Set((slot.days || []).map(Number));
  const dayRow = [1, 2, 3, 4, 5, 6, 7].map((d) => ({
    text: daySet.has(d) ? `${WEEKDAY_SHORT[d]}✓` : WEEKDAY_SHORT[d],
    callback_data: `sched:day:${slot.id}:${d}`,
  }));

  const keyboard = [
    [
      { text: slot.enabled ? '⏸ Выключить' : '▶️ Включить', callback_data: `sched:tog:${slot.id}:edit` },
      { text: `🕒 ${slot.time}`, callback_data: `sched:time:${slot.id}` },
    ],
    dayRow,
    [
      { text: `🍵 ${modeDef.name}`, callback_data: `sched:mode:${slot.id}` },
      { text: slot.autoKeepWarm ? '♨️ Подогрев: вкл' : '♨️ Подогрев: выкл', callback_data: `sched:kw:${slot.id}` },
    ],
  ];

  if (modeDef.tunableSoak) {
    keyboard.push([
      { text: '−5 °C', callback_data: `sched:temp:${slot.id}:-5` },
      { text: `${slot.soakingTemp} °C`, callback_data: 'sched:noop' },
      { text: '+5 °C', callback_data: `sched:temp:${slot.id}:+5` },
      { text: '−1 м', callback_data: `sched:soak:${slot.id}:-1` },
      { text: `${slot.soakingTime} м`, callback_data: 'sched:noop' },
      { text: '+1 м', callback_data: `sched:soak:${slot.id}:+1` },
    ]);
  }
  if (slot.autoKeepWarm) {
    keyboard.push([
      { text: '30 мин', callback_data: `sched:kwtime:${slot.id}:30` },
      { text: '1 ч', callback_data: `sched:kwtime:${slot.id}:60` },
      { text: '2 ч', callback_data: `sched:kwtime:${slot.id}:120` },
      { text: '4 ч', callback_data: `sched:kwtime:${slot.id}:240` },
    ]);
  }

  const bottom = [{ text: '← К расписанию', callback_data: 'sched:menu' }];
  if (canDelete) {
    bottom.unshift({ text: '🗑 Удалить', callback_data: `sched:del:${slot.id}` });
  }
  keyboard.push(bottom);

  return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboard } };
}

export function buildScheduleModePickerView(slotId) {
  const modes = Object.values(COOK_MODES);
  const keyboard = [];
  for (let i = 0; i < modes.length; i += 2) {
    const row = [
      { text: `${modes[i].emoji} ${modes[i].name}`, callback_data: `sched:setmode:${slotId}:${modes[i].id}` },
    ];
    if (modes[i + 1]) {
      row.push({
        text: `${modes[i + 1].emoji} ${modes[i + 1].name}`,
        callback_data: `sched:setmode:${slotId}:${modes[i + 1].id}`,
      });
    }
    keyboard.push(row);
  }
  keyboard.push([{ text: '← Назад', callback_data: `sched:edit:${slotId}` }]);
  return { text: '🍵 Выберите режим для слота:', reply_markup: { inline_keyboard: keyboard } };
}

export function buildSettingsView(snapshot, isUserOwner) {
  const on = (val) => (val ? 'вкл' : 'выкл');
  const known = snapshot && snapshot.online;
  const lines = [
    '⚙️ Настройки чайника и бота',
    known
      ? `Звук: ${on(snapshot.alarm)}, память при снятии: ${on(snapshot.potLiftMemory)}`
      : 'Настройки устройства подтянутся после обновления статуса.',
  ];
  if (known) {
    lines.push(
      `Автовыключение экрана: ${on(snapshot.autoOffScreen)}, напоминание о добавках: ${on(snapshot.additionalFeed)}`,
    );
  }

  const keyboard = [
    [
      { text: `🔔 Звук: ${known ? on(snapshot.alarm) : '—'}`, callback_data: 'set:tog:alarm' },
      { text: `🧠 Память: ${known ? on(snapshot.potLiftMemory) : '—'}`, callback_data: 'set:tog:potLiftMemory' },
    ],
    [
      { text: `🌙 Экран: ${known ? on(snapshot.autoOffScreen) : '—'}`, callback_data: 'set:tog:autoOffScreen' },
      { text: `➕ Добавки: ${known ? on(snapshot.additionalFeed) : '—'}`, callback_data: 'set:tog:additionalFeed' },
    ],
    [{ text: '📌 Перезакрепить главный экран', callback_data: 'pin:recreate' }],
  ];

  if (isUserOwner) {
    keyboard.push([{ text: '👥 Доступ и приглашения', callback_data: 'access:menu' }]);
  }
  keyboard.push([{ text: '📱 Мои устройства', callback_data: 'dev:menu' }]);
  keyboard.push([
    { text: '🔒 Выйти', callback_data: 'auth:logout' },
    { text: '← Назад', callback_data: 'dash:home' },
  ]);

  return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboard } };
}

export function buildVacuumDashboardView(snap) {
  const statusLine = buildVacuumStatusLine(snap);
  const lines = [statusLine];

  if (snap && snap.online) {
    const timeArea = snap.cleanTime || snap.cleanArea
      ? `Последняя: ${snap.cleanArea} м², ${snap.cleanTime} мин`
      : `Всего уборок: ${snap.totals?.count || 0}`;
    lines.push(`Режим: ${snap.modeLabel}, влажность: ${snap.mopModeLabel}`);
    lines.push(`${timeArea}, бак: ${snap.waterboxInstalled ? 'есть' : 'нет'}`);
    const faultSummary = formatVacuumFaultSummary(snap);
    for (const item of faultSummary.items) {
      lines.push(`⚠️ ${item.text}`);
    }
    const low = getLowVacuumConsumables(snap, VACUUM_CONSUMABLE_WARN_PCT);
    if (low.length > 0) {
      lines.push(`🧹 Износ: ${low.map((i) => `${i.label} ${i.pct}%`).join(', ')}`);
    }
  }

  const active = isVacuumActive(snap);
  const drying = Boolean(snap && snap.online && snap.status === 8);
  const row1 = active && !drying
    ? [
        { text: '⏸ Пауза', callback_data: 'vac:stop' },
        { text: '🏠 На базу', callback_data: 'vac:dock' },
      ]
    : [
        { text: '▶️ Уборка', callback_data: 'vac:start' },
        { text: '🏠 На базу', callback_data: 'vac:dock' },
      ];

  const keyboard = [
    row1,
    [
      { text: '💨 Сброс пыли', callback_data: 'vac:dust' },
      { text: '🧽 Мойка тряпок', callback_data: 'vac:wash' },
    ],
    [
      drying
        ? { text: '⏹ Стоп сушки', callback_data: 'vac:sdry' }
        : { text: '♨️ Сушка', callback_data: 'vac:dry' },
      { text: '🧹 Расходники', callback_data: 'vac:cons' },
    ],
    [
      { text: '🔄 Обновить', callback_data: 'vac:ref' },
      { text: '⚙️ Настройки', callback_data: 'vac:set' },
    ],
  ];

  return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboard } };
}

export function buildVacuumConsumablesView(snap) {
  const c = snap?.consumables || {
    main: { pct: 0, hours: 0 },
    side: { pct: 0, hours: 0 },
    filter: { pct: 0, hours: 0 },
    mop: { pct: 0, hours: 0 },
  };
  const lines = [
    '🧹 Расходники пылесоса',
    `Основная щётка: ${c.main.pct}% (${c.main.hours} ч)`,
    `Боковая щётка: ${c.side.pct}% (${c.side.hours} ч)`,
    `Фильтр: ${c.filter.pct}% (${c.filter.hours} ч)`,
    `Тряпки (мопы): ${c.mop.pct}% (${c.mop.hours} ч)`,
  ];
  const keyboard = [
    [
      { text: '↺ Основная', callback_data: 'vac:rst:main' },
      { text: '↺ Боковая', callback_data: 'vac:rst:side' },
    ],
    [
      { text: '↺ Фильтр', callback_data: 'vac:rst:filter' },
      { text: '↺ Тряпки', callback_data: 'vac:rst:mop' },
    ],
    [{ text: '← Назад', callback_data: 'dash:home' }],
  ];
  return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboard } };
}

export function buildVacuumSettingsView(snap) {
  const on = (v) => (v ? 'вкл' : 'выкл');
  const known = snap && snap.online;
  const lines = [
    '⚙️ Настройки пылесоса',
    known
      ? `Мощность: ${snap.modeLabel}, влажность: ${snap.mopModeLabel}, звук: ${snap.volume}%`
      : 'Данные подтянутся после обновления статуса.',
  ];
  const keyboard = [
    [
      { text: 'Тихий', callback_data: 'vac:mode:0' },
      { text: 'Обычн.', callback_data: 'vac:mode:1' },
      { text: 'Сильн.', callback_data: 'vac:mode:2' },
      { text: 'Турбо', callback_data: 'vac:mode:3' },
    ],
    [
      { text: 'Вода: мин', callback_data: 'vac:mop:1' },
      { text: 'Вода: сред', callback_data: 'vac:mop:2' },
      { text: 'Вода: макс', callback_data: 'vac:mop:3' },
    ],
    [
      { text: `🔕 DND: ${known ? on(snap.dnd) : '—'}`, callback_data: 'vac:tog:dnd' },
      { text: `🔒 Замок: ${known ? on(snap.childLock) : '—'}`, callback_data: 'vac:tog:childLock' },
    ],
    [
      { text: `🔁 Доуборка: ${known ? on(snap.breakpointRestart) : '—'}`, callback_data: 'vac:tog:breakpointRestart' },
      { text: `🧶 Ковёр: ${known ? on(snap.carpetPress) : '—'}`, callback_data: 'vac:tog:carpetPress' },
    ],
    [
      { text: '📍 Найти', callback_data: 'vac:find' },
      { text: '📱 Мои устройства', callback_data: 'dev:menu' },
    ],
    [
      { text: '🔒 Выйти', callback_data: 'auth:logout' },
      { text: '← Назад', callback_data: 'dash:home' },
    ],
  ];
  return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboard } };
}

export function buildAquariumDashboardView(snap, aqSchedConfig = null, nowMs = Date.now()) {
  const statusLine = buildAquariumStatusLine(snap);
  const lines = [statusLine];

  if (snap && snap.online) {
    const lightDesc = snap.lightOn ? `${snap.lightModeLabel} ${snap.lightBrightness}%` : 'выкл';
    lines.push(`Помпа: ${snap.waterPump ? 'вкл' : 'выкл'} (${snap.pumpFluxLabel}, ${snap.waterPumpStatusLabel.toLowerCase()}), свет: ${lightDesc}`);
    lines.push(`Фильтр: ${snap.filterPct}% (${snap.filterHours} ч), кормлений сегодня: ${snap.todayFeededNum}`);
    if (snap.exceptionTrigger > 0) {
      lines.push(...formatAquariumExceptionLines(snap.exceptionTrigger, { filterPct: snap.filterPct }));
    }
  }
  if (aqSchedConfig) {
    lines.push(formatAquariumScheduleBrief(aqSchedConfig, nowMs));
  }

  const lightBtn = snap && snap.online && snap.lightOn ? '💡 Свет: выкл' : '💡 Свет: вкл';
  const pumpBtn = snap && snap.online && snap.waterPump ? '🌊 Помпа: выкл' : '🌊 Помпа: вкл';
  const fluxBtn = snap && snap.online && snap.pumpFlux === 1 ? '⚡ Поток: Ур. 1' : '⚡ Поток: Ур. 2';

  const keyboard = [
    [
      { text: '🍤 Корм ×1', callback_data: 'aq:feed:1' },
      { text: '🍤 ×2', callback_data: 'aq:feed:2' },
      { text: '🍤 ×3', callback_data: 'aq:feed:3' },
    ],
    [
      { text: lightBtn, callback_data: 'aq:light' },
      { text: '🎨 Свет и яркость', callback_data: 'aq:lm' },
    ],
    [
      { text: pumpBtn, callback_data: 'aq:pump' },
      { text: fluxBtn, callback_data: 'aq:flux' },
    ],
    [
      { text: '⏰ График', callback_data: 'aq:sch' },
      { text: '⚙️ Опции', callback_data: 'aq:set' },
      { text: '🔄', callback_data: 'aq:ref' },
    ],
  ];

  return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboard } };
}

export function buildAquariumLightView(snap) {
  const known = snap && snap.online;
  const lightLabel = known ? (snap.lightOn ? `вкл (${snap.lightModeLabel}, ${snap.lightBrightness}%)` : 'выкл') : '—';
  const flowLabel = known ? (FLOW_SPEED_MAP[snap.flowSpeed] || 'Средняя') : '—';
  const lines = [
    '🎨 Свет и яркость аквариума',
    `Сейчас: ${lightLabel}`,
    `Скорость перелива: ${flowLabel}`,
  ];
  const brBtn = (pct) => ({
    text: known && snap.lightBrightness === pct ? `• ${pct}%` : `${pct}%`,
    callback_data: `aq:br:${pct}`,
  });
  const mdBtn = (code, label) => ({
    text: known && snap.lightMode === code ? `• ${label}` : label,
    callback_data: `aq:md:${code}`,
  });
  const fsBtn = (code, label) => ({
    text: known && snap.flowSpeed === code ? `• ${label}` : label,
    callback_data: `aq:fs:${code}`,
  });
  const keyboard = [
    [brBtn(10), brBtn(25), brBtn(50), brBtn(75), brBtn(100)],
    [mdBtn(0, '☀️ Дневной'), mdBtn(1, '🌊 Поток'), mdBtn(7, '🌙 Ночник')],
    [mdBtn(3, 'Цвет 1'), mdBtn(4, 'Цвет 2'), mdBtn(5, 'Цвет 3')],
    [mdBtn(6, 'Цвет 4'), mdBtn(8, 'Цвет 5'), mdBtn(9, 'Цвет 6')],
    [fsBtn(0, 'Медленно'), fsBtn(1, 'Средне'), fsBtn(2, 'Быстро')],
    [
      { text: known && snap.lightOn ? '💡 Выключить' : '💡 Включить', callback_data: 'aq:lmtog' },
      { text: '⌨️ Своя яркость', callback_data: 'aq:brcust' },
    ],
    [{ text: '← Назад', callback_data: 'dash:home' }],
  ];
  return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboard } };
}

export function buildAquariumSettingsView(snap) {
  const on = (v) => (v ? 'вкл' : 'выкл');
  const known = snap && snap.online;
  const lines = [
    '⚙️ Настройки аквариума',
    known
      ? `Свет: ${snap.lightModeLabel}, яркость ${snap.lightBrightness}%, фильтр: ${snap.filterPct}%`
      : 'Данные подтянутся после обновления статуса.',
  ];
  if (known) {
    lines.push(`Питание: ${on(snap.on)}, порог t°: ${snap.tempWarnMin}–${snap.tempWarnMax} °C (${on(snap.tempWarnSwitch)})`);
  }
  const keyboard = [
    [
      { text: 'min −1°', callback_data: 'aq:tmin:-1' },
      { text: 'min +1°', callback_data: 'aq:tmin:+1' },
      { text: 'max −1°', callback_data: 'aq:tmax:-1' },
      { text: 'max +1°', callback_data: 'aq:tmax:+1' },
    ],
    [
      { text: `🔔 Звук: ${known ? on(snap.alarm) : '—'}`, callback_data: 'aq:tog:alarm' },
      { text: `💡 Индик.: ${known ? on(snap.indicatorLight) : '—'}`, callback_data: 'aq:tog:indicatorLight' },
    ],
    [
      { text: `🔒 Замок: ${known ? on(snap.childLock) : '—'}`, callback_data: 'aq:tog:childLock' },
      { text: `🔕 DND: ${known ? on(snap.dnd) : '—'}`, callback_data: 'aq:tog:dnd' },
    ],
    [
      { text: `🛡 Защита корма: ${known ? on(snap.feedProtectSwitch) : '—'}`, callback_data: 'aq:tog:feedProtectSwitch' },
      { text: `🌡 Алерты t°: ${known ? on(snap.tempWarnSwitch) : '—'}`, callback_data: 'aq:tog:tempWarnSwitch' },
    ],
    [
      { text: known && !snap.on ? '🔌 Включить питание' : '🔌 Выключить питание', callback_data: 'aq:pwr' },
      { text: '↺ Сброс фильтра', callback_data: 'aq:rstf' },
    ],
    [
      { text: '⏰ Расписание', callback_data: 'aq:sch' },
      { text: '📱 Мои устройства', callback_data: 'dev:menu' },
    ],
    [
      { text: '🔒 Выйти', callback_data: 'auth:logout' },
      { text: '← Назад', callback_data: 'dash:home' },
    ],
  ];
  return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboard } };
}

export function buildAquariumScheduleListView(aqSchedConfig, nowMs = Date.now()) {
  const slots = [...(aqSchedConfig?.slots || [])].sort((a, b) => String(a.time).localeCompare(String(b.time)));
  const lines = [
    '⏰ Расписание аквариума (UTC+3)',
    formatAquariumScheduleBrief(aqSchedConfig, nowMs),
    'Ручные правки света или помпы сохраняются до следующего срабатывания по расписанию.',
  ];

  const keyboard = [];
  if (slots.length === 0) {
    lines.push('', 'Правил пока нет.');
  } else {
    lines.push('');
    for (const s of slots) {
      const icon = s.enabled ? '✅' : '⚪';
      const action = formatAquariumSlotAction(s);
      const days = formatDaysShort(s.days);
      lines.push(`${icon} ${s.time} — ${action} (${days})`);
      keyboard.push([
        { text: `${s.time} ${action}`, callback_data: `aq:se:${s.id}` },
        { text: s.enabled ? 'Вкл' : 'Выкл', callback_data: `aq:st:${s.id}` },
      ]);
    }
  }

  keyboard.push([
    { text: '➕ Свет', callback_data: 'aq:sa:light' },
    { text: '➕ Помпа', callback_data: 'aq:sa:pump' },
    { text: '➕ Корм', callback_data: 'aq:sa:feed' },
  ]);
  keyboard.push([
    { text: '▶️ Применить сейчас', callback_data: 'aq:sapply' },
    { text: '↺ Сброс базы', callback_data: 'aq:sreset' },
  ]);
  keyboard.push([{ text: '← Назад', callback_data: 'dash:home' }]);

  return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboard } };
}

export function buildAquariumSlotEditView(slot) {
  const typeLabel = slot.type === 'pump' ? 'Помпа' : slot.type === 'light' ? 'Свет' : 'Кормление';
  const lines = [
    `⏰ Правило: ${slot.name} (${typeLabel})`,
    `Статус: ${slot.enabled ? 'включено' : 'выключено'}`,
    `Время: ${slot.time} (UTC+3), дни: ${formatDaysShort(slot.days)}`,
    `Действие: ${formatAquariumSlotAction(slot)}`,
  ];

  const keyboard = [
    [
      { text: slot.enabled ? '✅ Включено' : '⚪ Выключено', callback_data: `aq:ste:${slot.id}` },
      { text: `🕒 Время: ${slot.time}`, callback_data: `aq:stm:${slot.id}` },
    ],
  ];

  if (slot.type === 'pump') {
    keyboard.push([
      { text: slot.waterPump ? '🌊 Помпа: вкл' : '🌊 Помпа: выкл', callback_data: `aq:spw:${slot.id}` },
      { text: slot.pumpFlux === 1 ? '⚡ Ур. 2 (сильнее)' : '⚡ Ур. 1 (тише)', callback_data: `aq:spf:${slot.id}` },
    ]);
  } else if (slot.type === 'light') {
    const modeName = LIGHT_MODE_MAP[slot.lightMode] || 'Дневной';
    keyboard.push([
      { text: slot.lightOn ? '💡 Свет: вкл' : '💡 Свет: выкл', callback_data: `aq:slw:${slot.id}` },
      { text: `🎨 ${modeName}`, callback_data: `aq:slm:${slot.id}` },
    ]);
    if (slot.lightOn) {
      keyboard.push(
        [25, 50, 75, 100].map((pct) => ({
          text: slot.lightBrightness === pct ? `• ${pct}%` : `${pct}%`,
          callback_data: `aq:slb:${slot.id}:${pct}`,
        })),
      );
    }
  } else {
    keyboard.push(
      [1, 2, 3].map((n) => ({
        text: slot.feedMeasure === n ? `• 🍤 ×${n}` : `🍤 ×${n}`,
        callback_data: `aq:sfd:${slot.id}:${n}`,
      })),
    );
  }

  const daySet = new Set((slot.days || []).map(Number));
  keyboard.push(
    [1, 2, 3, 4, 5, 6, 7].map((d) => ({
      text: daySet.has(d) ? `•${WEEKDAY_SHORT[d]}` : WEEKDAY_SHORT[d],
      callback_data: `aq:sd:${slot.id}:${d}`,
    })),
  );
  keyboard.push([
    { text: 'Каждый день', callback_data: `aq:sdp:${slot.id}:all` },
    { text: 'Будни', callback_data: `aq:sdp:${slot.id}:work` },
    { text: 'Выходные', callback_data: `aq:sdp:${slot.id}:wknd` },
  ]);
  keyboard.push([
    { text: '🗑 Удалить', callback_data: `aq:sdel:${slot.id}` },
    { text: '← К расписанию', callback_data: 'aq:sch' },
  ]);

  return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboard } };
}

export function buildResetConfirmView(title, confirmCallback, cancelCallback) {
  return {
    text: `⚠️ Сбросить счётчик «${title}» до 100%?\nНажмите «Подтвердить» только после физической замены.`,
    reply_markup: {
      inline_keyboard: [
        [
          { text: '✅ Подтвердить сброс', callback_data: confirmCallback },
          { text: '✖️ Отмена', callback_data: cancelCallback },
        ],
      ],
    },
  };
}

export function buildMyDevicesView(subscriptions, notificationsEnabled, connectedIds = ['kettle']) {
  const subs = new Set(subscriptions || ['kettle']);
  const connected = new Set(connectedIds || ['kettle']);
  const lines = [
    '📱 Мои устройства и уведомления',
    'Включите устройства, которые хотите видеть на главном экране и получать по ним оповещения.',
    `Уведомления: ${notificationsEnabled ? 'включены' : 'выключены'}`,
  ];

  const keyboard = [];
  for (const id of ['kettle', 'vacuum', 'aquarium']) {
    const meta = DEVICE_META[id];
    const isConnected = connected.has(id);
    if (!isConnected && !subs.has(id)) {
      lines.push(`• ${meta.emoji} ${meta.label} — ещё не подключено`);
      continue;
    }
    const active = subs.has(id);
    keyboard.push([
      {
        text: `${active ? '✅' : '⚪'} ${meta.emoji} ${meta.label}`,
        callback_data: `dev:tog:${meta.code}`,
      },
    ]);
  }

  keyboard.push([
    {
      text: notificationsEnabled ? '🔔 Уведомления: вкл' : '🔕 Уведомления: выкл',
      callback_data: 'dev:notif',
    },
  ]);
  keyboard.push([{ text: '← Назад', callback_data: 'dash:home' }]);

  return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboard } };
}

export function buildAccessMenuView(users, invites, botUsername = '', nowMs = Date.now()) {
  const activeCount = users.filter((u) => u && u.active && !u.revoked).length;
  const lines = ['👥 Доступ и приглашения (только владелец)', ''];
  lines.push(`Пользователей: ${users.length} (в синхронизации: ${activeCount})`);
  const keyboard = [[{ text: '➕ Создать приглашение', callback_data: 'access:invite:new' }]];

  for (const u of users) {
    const tag = u.username ? `@${u.username}` : u.firstName || `id ${u.userId}`;
    const roleLabel = u.role === 'owner' ? 'владелец' : u.active ? 'активен' : 'вышел';
    lines.push(`• ${tag} — ${roleLabel}`);
    if (u.role !== 'owner') {
      keyboard.push([{ text: `❌ Отозвать ${tag}`, callback_data: `access:revoke:${u.userId}` }]);
    }
  }

  if (invites.length > 0) {
    lines.push('', `Активные приглашения: ${invites.length}`);
    for (const inv of invites) {
      const leftHours = Math.max(1, Math.ceil((inv.expiresAt - nowMs) / 3600000));
      const linkNote = botUsername ? `https://t.me/${botUsername}?start=inv_${inv.code}` : `код ${inv.code}`;
      lines.push(`• ${linkNote} (истекает через ${leftHours} ч)`);
      keyboard.push([{ text: `🗑 Удалить инвайт ${inv.id}`, callback_data: `access:invdel:${inv.id}` }]);
    }
  } else {
    lines.push('', 'Активных приглашений нет.');
  }

  keyboard.push([{ text: '← Назад', callback_data: 'set:menu' }]);
  return { text: lines.join('\n'), reply_markup: { inline_keyboard: keyboard } };
}

export function draftFromPreset(preset) {
  return {
    cookMode: preset.cookMode,
    waterMode: preset.waterMode,
    soakingTemp: preset.soakingTemp,
    soakingTime: preset.soakingTime,
    autoKeepWarm: preset.autoKeepWarm,
    keepWarmTime: preset.keepWarmTime,
    keepWarmTemp: preset.keepWarmTemp,
  };
}

export async function getDraftOrDefault(userId) {
  const stored = await kv.get(`ui:draft:${userId}`);
  if (stored && typeof stored === 'object' && stored.cookMode) return stored;
  const preset = await getPreset();
  return draftFromPreset(preset);
}

export async function saveDraft(userId, draft) {
  await kv.set(`ui:draft:${userId}`, draft, { ttl: 86400 });
  return draft;
}

export function getTzOffsetMin() {
  return DEFAULT_TZ_OFFSET_MIN;
}
