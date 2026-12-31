// Unified diff-based notification engine with strict deduplication, anti-spam,
// manual-stop suppression, consumable thresholds + hysteresis, and subscription routing.

import { api, kv, BotApiError } from 'sdk';
import { getSubscribedUsers } from './auth.js';
import {
  AQUARIUM_CRITICAL_TEMP_MAX,
  AQUARIUM_CRITICAL_TEMP_MIN,
  AQUARIUM_FILTER_RESET_PCT,
  AQUARIUM_FILTER_WARN_PCT,
  PUMP_FAULT_STATUSES,
  PUMP_STATUS_MAP,
  TEMP_STATUS_MAP,
  formatAquariumExceptionLines,
} from './devices/aquarium.js';
import {
  CLEANING_VACUUM_STATUSES,
  DOCKED_VACUUM_STATUSES,
  VACUUM_CONSUMABLE_RESET_PCT,
  VACUUM_CONSUMABLE_WARN_PCT,
  decodeVacuumFault,
} from './devices/vacuum.js';
import { COOK_MODES } from './xiaomi.js';

export const NOTIFY_STATE_PREFIX = 'notify:state:';
export const MANUAL_STOP_SUPPRESS_MS = 180000; // 3 minutes

function stateKey(deviceId) {
  return `${NOTIFY_STATE_PREFIX}${deviceId}`;
}

function emptyState() {
  return {
    initialized: false,
    lastSnapshot: null,
    suppressStopUntil: 0,
    sessionExpiredNotified: false,
    lowConsumables: {},
    lowBatteryNotified: false,
    lastFaultCode: 0,
    lastExceptionMask: 0,
    tempAlertSide: null, // 'low' | 'high' | null
    updatedAt: 0,
  };
}

export async function getNotifyState(deviceId) {
  const rec = await kv.get(stateKey(deviceId));
  return rec && typeof rec === 'object'
    ? { ...emptyState(), ...rec, lowConsumables: { ...(rec.lowConsumables || {}) } }
    : emptyState();
}

export async function saveNotifyState(deviceId, state) {
  await kv.set(stateKey(deviceId), state);
}

export async function markManualKettleStop(nowMs = Date.now()) {
  const st = await getNotifyState('kettle');
  st.suppressStopUntil = nowMs + MANUAL_STOP_SUPPRESS_MS;
  st.updatedAt = nowMs;
  await saveNotifyState('kettle', st);
}

export function diffKettleEvents(prev, curr, state, nowMs = Date.now()) {
  const events = [];
  const next = { ...state, lowConsumables: { ...(state.lowConsumables || {}) } };

  // Session expired transition (once per outage until restored).
  if (curr && curr.errorCode === 'SESSION_EXPIRED') {
    if (!next.sessionExpiredNotified) {
      events.push({
        kind: 'session_expired',
        text: '🔑 Чайник: сессия Xiaomi истекла — обновите вход через локальный экстрактор.',
      });
      next.sessionExpiredNotified = true;
    }
    next.updatedAt = nowMs;
    return { events, nextState: next };
  }

  // Transient network / HTTP errors never fire alerts or wipe baseline snapshot.
  if (!curr || curr.online === false) {
    next.updatedAt = nowMs;
    return { events, nextState: next };
  }

  // Recovered online after session expired.
  if (next.sessionExpiredNotified) {
    next.sessionExpiredNotified = false;
  }

  // First valid snapshot after deploy: set baseline with ZERO alerts.
  if (!next.initialized || !prev || prev.online === false) {
    next.initialized = true;
    next.lastSnapshot = {
      status: curr.status,
      fault: Number(curr.fault) || 0,
      cookMode: curr.cookMode,
      keepWarmTemp: curr.keepWarmTemp,
      temperature: curr.temperature,
    };
    next.lastFaultCode = Number(curr.fault) || 0;
    next.updatedAt = nowMs;
    return { events, nextState: next };
  }

  const prevStatus = Number(prev.status);
  const currStatus = Number(curr.status);
  const currFault = Number(curr.fault) || 0;
  const modeName = COOK_MODES[curr.cookMode || prev.cookMode]?.name || 'Чай';
  const wasSuppressed = Boolean(next.suppressStopUntil && nowMs <= next.suppressStopUntil);

  // Hardware fault transitions.
  if (currFault > 0 && currFault !== next.lastFaultCode) {
    const label = curr.faultLabel || `код ${currFault}`;
    events.push({
      kind: 'kettle_fault',
      text: `⚠️ Чайник: ${label}. Проверьте воду и установку на базе.`,
    });
    next.lastFaultCode = currFault;
  } else if (currFault === 0 && next.lastFaultCode > 0) {
    next.lastFaultCode = 0;
  }

  // Brewing / boiling completion transitions.
  if (prevStatus === 2 && currStatus === 4) {
    const temp = curr.keepWarmTemp || 65;
    events.push({
      kind: 'brew_done_keep_warm',
      text: `☕ Чайник: «${modeName}» готов — перешёл в автоподогрев ${temp} °C.`,
    });
  } else if (prevStatus === 2 && currStatus === 1) {
    if (wasSuppressed) {
      next.suppressStopUntil = 0;
    } else {
      const actionLabel = (curr.cookMode || prev.cookMode) === 1 ? 'кипячение завершено' : `«${modeName}» готов`;
      events.push({
        kind: 'brew_done_idle',
        text: `✅ Чайник: ${actionLabel} (${curr.temperature} °C).`,
      });
    }
  } else if (prevStatus === 4 && currStatus === 1) {
    if (wasSuppressed) {
      next.suppressStopUntil = 0;
    } else {
      events.push({
        kind: 'keep_warm_done',
        text: `♨️ Чайник: автоподогрев завершён (${curr.temperature} °C).`,
      });
    }
  } else if (currStatus === 1 && wasSuppressed) {
    next.suppressStopUntil = 0;
  }

  next.lastSnapshot = {
    status: currStatus,
    fault: currFault,
    cookMode: curr.cookMode,
    keepWarmTemp: curr.keepWarmTemp,
    temperature: curr.temperature,
  };
  next.updatedAt = nowMs;
  return { events, nextState: next };
}

export function diffVacuumEvents(prev, curr, state, nowMs = Date.now()) {
  const events = [];
  const next = { ...state, lowConsumables: { ...(state.lowConsumables || {}) } };

  if (curr && curr.errorCode === 'SESSION_EXPIRED') {
    if (!next.sessionExpiredNotified) {
      events.push({
        kind: 'vac_session_expired',
        text: '🔑 Пылесос: сессия Xiaomi истекла — обновите вход для аккаунта RU.',
      });
      next.sessionExpiredNotified = true;
    }
    next.updatedAt = nowMs;
    return { events, nextState: next };
  }

  if (!curr || curr.online === false) {
    next.updatedAt = nowMs;
    return { events, nextState: next };
  }

  if (next.sessionExpiredNotified) next.sessionExpiredNotified = false;

  const consMap = [
    ['main', 'Основная щётка'],
    ['side', 'Боковая щётка'],
    ['filter', 'Фильтр'],
    ['mop', 'Тряпки (мопы)'],
  ];

  // First snapshot: record baseline WITHOUT blasting existing low consumables or fault 68.
  if (!next.initialized || !prev || prev.online === false) {
    next.initialized = true;
    next.lastFaultCode = Number(curr.fault) || 0;
    next.lowBatteryNotified = Boolean(curr.battery <= 15 && curr.chargingState !== 1);
    for (const [k] of consMap) {
      const pct = curr.consumables?.[k]?.pct;
      if (Number.isFinite(pct) && pct <= VACUUM_CONSUMABLE_WARN_PCT) {
        next.lowConsumables[k] = true;
      }
    }
    next.lastSnapshot = { status: curr.status, fault: Number(curr.fault) || 0, battery: curr.battery };
    next.updatedAt = nowMs;
    return { events, nextState: next };
  }

  const prevStatus = Number(prev.status);
  const currStatus = Number(curr.status);
  const currFault = Number(curr.fault) || 0;

  // Cleaning completed.
  if (CLEANING_VACUUM_STATUSES.has(prevStatus) && DOCKED_VACUUM_STATUSES.has(currStatus)) {
    const area = curr.cleanArea ? `${curr.cleanArea} м²` : '';
    const mins = curr.cleanTime ? `${curr.cleanTime} мин` : '';
    const details = [area, mins].filter(Boolean).join(', ');
    events.push({
      kind: 'vac_clean_done',
      text: `🤖 Пылесос: уборка завершена${details ? ` (${details})` : ''}. Статус: ${curr.statusLabel}.`,
    });
  }

  // Stuck / new error code.
  if (currStatus === 4 && prevStatus !== 4) {
    const decoded = decodeVacuumFault(currFault);
    events.push({
      kind: 'vac_error',
      text: decoded
        ? `⚠️ Пылесос: ошибка или застревание — ${decoded.text}.`
        : '⚠️ Пылесос: ошибка или застревание.',
    });
    next.lastFaultCode = currFault;
  } else if (currFault > 0 && currFault !== next.lastFaultCode) {
    const decoded = decodeVacuumFault(currFault);
    events.push({
      kind: 'vac_fault',
      text: `⚠️ Пылесос: ${decoded.text}.`,
    });
    next.lastFaultCode = currFault;
  } else if (currFault === 0 && next.lastFaultCode > 0) {
    next.lastFaultCode = 0;
  }

  // Consumables threshold alerts with hysteresis reset.
  for (const [k, label] of consMap) {
    const pct = curr.consumables?.[k]?.pct;
    if (!Number.isFinite(pct)) continue;
    if (pct <= VACUUM_CONSUMABLE_WARN_PCT && !next.lowConsumables[k]) {
      events.push({
        kind: `vac_cons_${k}`,
        text: `🧹 Пылесос: пора заменить расходник «${label}» (осталось ${pct}%).`,
      });
      next.lowConsumables[k] = true;
    } else if (pct > VACUUM_CONSUMABLE_RESET_PCT && next.lowConsumables[k]) {
      next.lowConsumables[k] = false;
    }
  }

  // Low battery while not charging.
  if (curr.battery <= 15 && curr.chargingState !== 1 && !next.lowBatteryNotified) {
    events.push({
      kind: 'vac_low_battery',
      text: `🔋 Пылесос: низкий заряд (${curr.battery}%).`,
    });
    next.lowBatteryNotified = true;
  } else if (curr.battery >= 25 || curr.chargingState === 1) {
    next.lowBatteryNotified = false;
  }

  next.lastSnapshot = { status: currStatus, fault: currFault, battery: curr.battery };
  next.updatedAt = nowMs;
  return { events, nextState: next };
}

export function diffAquariumEvents(prev, curr, state, nowMs = Date.now()) {
  const events = [];
  const next = { ...state, lowConsumables: { ...(state.lowConsumables || {}) } };

  if (curr && curr.errorCode === 'SESSION_EXPIRED') {
    if (!next.sessionExpiredNotified) {
      events.push({
        kind: 'aq_session_expired',
        text: '🔑 Аквариум: сессия Xiaomi истекла — обновите вход для аккаунта CN.',
      });
      next.sessionExpiredNotified = true;
    }
    next.updatedAt = nowMs;
    return { events, nextState: next };
  }

  if (!curr || curr.online === false) {
    next.updatedAt = nowMs;
    return { events, nextState: next };
  }

  if (next.sessionExpiredNotified) next.sessionExpiredNotified = false;

  // First snapshot: record baseline without spamming pre-existing filter/exception flags.
  if (!next.initialized || !prev || prev.online === false) {
    next.initialized = true;
    next.lastExceptionMask = Number(curr.exceptionTrigger) || 0;
    if (Number.isFinite(curr.filterPct) && curr.filterPct <= AQUARIUM_FILTER_WARN_PCT) {
      next.lowConsumables.filter = true;
    }
    next.lastSnapshot = {
      waterPumpStatus: curr.waterPumpStatus,
      tempStatus: curr.tempStatus,
      temperature: curr.temperature,
      exceptionTrigger: Number(curr.exceptionTrigger) || 0,
    };
    next.updatedAt = nowMs;
    return { events, nextState: next };
  }

  // Water pump fault/blocked/not-inserted.
  const prevPump = Number(prev.waterPumpStatus);
  const currPump = Number(curr.waterPumpStatus);
  if (PUMP_FAULT_STATUSES.has(currPump) && currPump !== prevPump) {
    events.push({
      kind: 'aq_pump_fault',
      text: `⚠️ Аквариум: проблема с помпой/фильтром (${PUMP_STATUS_MAP[currPump] || `код ${currPump}`}).`,
    });
  }

  // Temperature sensor fault.
  const prevTempSt = Number(prev.tempStatus);
  const currTempSt = Number(curr.tempStatus);
  if ((currTempSt === 0 || currTempSt === 2) && currTempSt !== prevTempSt) {
    events.push({
      kind: 'aq_temp_sensor',
      text: `⚠️ Аквариум: датчик температуры — ${TEMP_STATUS_MAP[currTempSt] || `код ${currTempSt}`}.`,
    });
  }

  // Temperature out-of-range (user thresholds when enabled, else critical safety limits).
  const minLimit = curr.tempWarnSwitch ? Number(curr.tempWarnMin) : AQUARIUM_CRITICAL_TEMP_MIN;
  const maxLimit = curr.tempWarnSwitch ? Number(curr.tempWarnMax) : AQUARIUM_CRITICAL_TEMP_MAX;
  const temp = Number(curr.temperature);
  if (Number.isFinite(temp)) {
    if (temp < minLimit && next.tempAlertSide !== 'low') {
      events.push({
        kind: 'aq_temp_low',
        text: `🥶 Аквариум: низкая температура воды (${temp} °C, порог ${minLimit} °C).`,
      });
      next.tempAlertSide = 'low';
    } else if (temp > maxLimit && next.tempAlertSide !== 'high') {
      events.push({
        kind: 'aq_temp_high',
        text: `🌡 Аквариум: высокая температура воды (${temp} °C, порог ${maxLimit} °C).`,
      });
      next.tempAlertSide = 'high';
    } else if (
      (next.tempAlertSide === 'low' && temp >= minLimit + 1) ||
      (next.tempAlertSide === 'high' && temp <= maxLimit - 1)
    ) {
      next.tempAlertSide = null;
    }
  }

  // Filter life threshold with hysteresis reset.
  if (Number.isFinite(curr.filterPct)) {
    if (curr.filterPct <= AQUARIUM_FILTER_WARN_PCT && !next.lowConsumables.filter) {
      events.push({
        kind: 'aq_filter_low',
        text: `🧽 Аквариум: пора заменить фильтр (осталось ${curr.filterPct}%).`,
      });
      next.lowConsumables.filter = true;
    } else if (curr.filterPct > AQUARIUM_FILTER_RESET_PCT && next.lowConsumables.filter) {
      next.lowConsumables.filter = false;
    }
  }

  // Exception card bitmask change: alert strictly on newly set bits only.
  const prevMask = (Number(next.lastExceptionMask) || 0) >>> 0;
  const currMask = (Number(curr.exceptionTrigger) || 0) >>> 0;
  const newlySetMask = (currMask & (~prevMask)) >>> 0;
  if (newlySetMask !== 0) {
    const exLines = formatAquariumExceptionLines(newlySetMask, { filterPct: curr.filterPct });
    if (exLines.length > 0) {
      const text = exLines.length === 1
        ? `⚠️ Аквариум: ${exLines[0].replace(/^⚠️\s*/, '')}`
        : `Аквариум:\n${exLines.join('\n')}`;
      events.push({
        kind: 'aq_exception',
        text,
      });
    }
  }
  next.lastExceptionMask = currMask;

  next.lastSnapshot = {
    waterPumpStatus: currPump,
    tempStatus: currTempSt,
    temperature: curr.temperature,
    exceptionTrigger: currMask,
  };
  next.updatedAt = nowMs;
  return { events, nextState: next };
}

function isForbiddenBotError(err) {
  if (!(err instanceof BotApiError)) return false;
  if (err.code === 403) return true;
  const d = String(err.description || '').toLowerCase();
  return d.includes('chat not found') || d.includes('bot was blocked') || d.includes('user is deactivated');
}

async function markPinChatInactive(chatId) {
  const key = `pin:chat:${chatId}`;
  const rec = await kv.get(key, { consistent: true });
  if (rec && rec.active !== false) {
    await kv.set(key, { ...rec, active: false, updatedAt: Date.now() });
  }
}

export const NOTIFY_LAST_MSG_TTL_SECONDS = 259200; // 3 days

export function notifyLastMsgKey(deviceId, chatId) {
  return `notify:lastmsg:${deviceId}:${chatId}`;
}

async function safeDeleteNotifMessage(chatId, messageId) {
  try {
    await api.deleteMessage({ chat_id: chatId, message_id: messageId });
  } catch {
    // Ignore already-deleted or >48h messages; never break notification delivery.
  }
}

export async function clearAllDeviceNotificationsForChat(chatId) {
  const devices = ['kettle', 'vacuum', 'aquarium'];
  const keys = devices.map((d) => notifyLastMsgKey(d, chatId));
  const records = await kv.getMany(keys);
  await Promise.all(
    keys.map(async (key, idx) => {
      const rec = records[idx];
      if (rec && rec.messageId) {
        await safeDeleteNotifMessage(chatId, rec.messageId);
      }
      await kv.delete(key);
    }),
  );
}

export async function dispatchNotifications(deviceId, events, opts = {}) {
  const validTexts = (events || []).map((e) => (e && e.text ? String(e.text).trim() : '')).filter(Boolean);
  const summary = { sent: 0, forbidden: 0, rateLimited: 0, errors: 0 };
  if (validTexts.length === 0) return summary;

  const text = validTexts.join('\n');
  const users = opts.users || (await getSubscribedUsers(deviceId, { consistent: false }));
  if (users.length === 0) return summary;

  const msgKeys = users.map((u) => notifyLastMsgKey(deviceId, u.chatId));
  const prevRecords = await kv.getMany(msgKeys);

  const results = await Promise.all(
    users.map(async (user, i) => {
      const key = msgKeys[i];
      const prevRec = prevRecords[i] || null;
      try {
        const sent = await api.sendMessage({
          chat_id: user.chatId,
          text,
          disable_notification: false,
        });
        const newMsgId = sent && sent.message_id ? sent.message_id : null;
        if (newMsgId) {
          await kv.set(key, { messageId: newMsgId, at: Date.now() }, { ttl: NOTIFY_LAST_MSG_TTL_SECONDS });
          if (prevRec && prevRec.messageId && prevRec.messageId !== newMsgId) {
            await safeDeleteNotifMessage(user.chatId, prevRec.messageId);
          }
        }
        return 'sent';
      } catch (err) {
        if (isForbiddenBotError(err)) {
          await markPinChatInactive(user.chatId);
          return 'forbidden';
        }
        if (err instanceof BotApiError && err.code === 429) {
          return 'rate_limited';
        }
        return 'error';
      }
    }),
  );

  for (const r of results) {
    if (r === 'sent') summary.sent += 1;
    else if (r === 'forbidden') summary.forbidden += 1;
    else if (r === 'rate_limited') summary.rateLimited += 1;
    else summary.errors += 1;
  }
  return summary;
}

export async function processDeviceTransition(deviceId, currSnapshot, opts = {}) {
  const nowMs = opts.nowMs || Date.now();
  const state = await getNotifyState(deviceId);
  const prev = state.lastSnapshot;
  const differ =
    deviceId === 'vacuum'
      ? diffVacuumEvents
      : deviceId === 'aquarium'
        ? diffAquariumEvents
        : diffKettleEvents;
  const { events, nextState } = differ(prev, currSnapshot, state, nowMs);
  await saveNotifyState(deviceId, nextState);
  if (events.length === 0) return { events: [], delivery: null };
  const delivery = await dispatchNotifications(deviceId, events, opts);
  return { events, delivery };
}
