// CAS-protected edge-triggered schedule manager for Aquarium (xiaomi.fishbowl.m200).
// Manual changes on the tank, Mi Home, or Telegram are preserved until the next
// scheduled transition of that subsystem (pump or light).

import { kv } from 'sdk';
import { randomBytes } from './crypto.js';
import { LIGHT_MODE_MAP, VALID_LIGHT_MODES } from './devices/aquarium.js';
import { DEFAULT_TZ_OFFSET_MIN, WEEKDAY_SHORT, parseHHMM, toLocalParts } from './scheduler.js';
import { clamp } from './xiaomi.js';

export const AQ_SCHED_CONFIG_KEY = 'aq:sched:config';
export const MAX_AQ_SLOTS = 12;
export const VALID_AQ_TYPES = new Set(['pump', 'light', 'feed']);

const SLOT_ID_RE = /^[a-zA-Z0-9_-]{1,20}$/;

function bytesToHex(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

export function defaultAquariumScheduleConfig() {
  return {
    tzOffsetMin: DEFAULT_TZ_OFFSET_MIN,
    slots: [
      {
        id: 'pump_day',
        type: 'pump',
        name: 'Помпа днём',
        enabled: true,
        time: '07:00',
        days: [1, 2, 3, 4, 5, 6, 7],
        waterPump: true,
        pumpFlux: 1,
      },
      {
        id: 'pump_night',
        type: 'pump',
        name: 'Помпа ночью',
        enabled: true,
        time: '23:00',
        days: [1, 2, 3, 4, 5, 6, 7],
        waterPump: true,
        pumpFlux: 0,
      },
      {
        id: 'light_day',
        type: 'light',
        name: 'Свет днём',
        enabled: true,
        time: '07:00',
        days: [1, 2, 3, 4, 5, 6, 7],
        lightOn: true,
        lightMode: 0,
        lightBrightness: 100,
      },
      {
        id: 'light_night',
        type: 'light',
        name: 'Свет ночью',
        enabled: true,
        time: '21:00',
        days: [1, 2, 3, 4, 5, 6, 7],
        lightOn: false,
        lightMode: 0,
        lightBrightness: 100,
      },
    ],
  };
}

export function normalizeAquariumSlot(raw, idx = 0) {
  if (!raw || typeof raw !== 'object') return null;
  const type = String(raw.type || '');
  if (!VALID_AQ_TYPES.has(type)) return null;
  const parsedTime = parseHHMM(raw.time);
  const idRaw = String(raw.id || '').trim();
  const id = SLOT_ID_RE.test(idRaw) ? idRaw : `slot_${idx}`;
  const days = [...new Set((Array.isArray(raw.days) ? raw.days : []).map(Number).filter((d) => d >= 1 && d <= 7))].sort(
    (a, b) => a - b,
  );
  const base = {
    id,
    type,
    name: String(raw.name || `Правило ${idx + 1}`).trim().slice(0, 28) || `Правило ${idx + 1}`,
    enabled: Boolean(raw.enabled),
    time: parsedTime ? parsedTime.hhmm : '07:00',
    days,
  };
  if (type === 'pump') {
    return {
      ...base,
      waterPump: raw.waterPump !== undefined ? Boolean(raw.waterPump) : true,
      pumpFlux: clamp(raw.pumpFlux, 0, 1, 0),
    };
  }
  if (type === 'light') {
    const modeNum = Number(raw.lightMode);
    return {
      ...base,
      lightOn: raw.lightOn !== undefined ? Boolean(raw.lightOn) : true,
      lightMode: Number.isInteger(modeNum) && VALID_LIGHT_MODES.has(modeNum) ? modeNum : 0,
      lightBrightness: clamp(raw.lightBrightness, 1, 100, 100),
    };
  }
  return {
    ...base,
    feedMeasure: clamp(raw.feedMeasure, 1, 3, 1),
  };
}

function normalizeConfig(stored) {
  if (!stored || !Array.isArray(stored.slots)) {
    return defaultAquariumScheduleConfig();
  }
  const seen = new Set();
  const slots = [];
  for (let i = 0; i < stored.slots.length; i += 1) {
    const s = normalizeAquariumSlot(stored.slots[i], i);
    if (!s || seen.has(s.id)) continue;
    seen.add(s.id);
    slots.push(s);
  }
  return {
    tzOffsetMin: Number.isFinite(stored.tzOffsetMin) ? stored.tzOffsetMin : DEFAULT_TZ_OFFSET_MIN,
    slots,
  };
}

export async function getAquariumScheduleConfig() {
  const stored = await kv.get(AQ_SCHED_CONFIG_KEY);
  return normalizeConfig(stored);
}

export async function saveAquariumScheduleConfig(config) {
  const normalized = normalizeConfig(config);
  await kv.set(AQ_SCHED_CONFIG_KEY, normalized);
  return normalized;
}

export async function resetAquariumScheduleDefaults() {
  const defaults = defaultAquariumScheduleConfig();
  await kv.set(AQ_SCHED_CONFIG_KEY, defaults);
  return defaults;
}

async function mutateAquariumScheduleConfig(mutator) {
  for (let i = 0; i < 16; i += 1) {
    const raw = await kv.get(AQ_SCHED_CONFIG_KEY, { consistent: true });
    const base = normalizeConfig(raw);
    const cloned = {
      tzOffsetMin: base.tzOffsetMin,
      slots: base.slots.map((s) => ({ ...s, days: [...s.days] })),
    };
    const outcome = mutator(cloned);
    if (outcome.abort) return outcome.result;
    const cas = await kv.compareAndSwap(AQ_SCHED_CONFIG_KEY, raw, outcome.next);
    if (cas.ok) return outcome.result;
  }
  throw new Error('Не удалось сохранить расписание аквариума — попробуйте ещё раз.');
}

export async function toggleAquariumSlot(slotId) {
  return mutateAquariumScheduleConfig((cfg) => {
    const slot = cfg.slots.find((s) => s.id === slotId);
    if (!slot) return { abort: true, result: null };
    slot.enabled = !slot.enabled;
    return { abort: false, next: cfg, result: { config: cfg, slot: { ...slot, days: [...slot.days] } } };
  });
}

export async function updateAquariumSlot(slotId, patch = {}) {
  return mutateAquariumScheduleConfig((cfg) => {
    const slot = cfg.slots.find((s) => s.id === slotId);
    if (!slot) return { abort: true, result: null };
    if (patch.name !== undefined) slot.name = String(patch.name).trim().slice(0, 28) || slot.name;
    if (patch.enabled !== undefined) slot.enabled = Boolean(patch.enabled);
    if (patch.time !== undefined) {
      const parsed = parseHHMM(patch.time);
      if (parsed) slot.time = parsed.hhmm;
    }
    if (Array.isArray(patch.days)) {
      slot.days = [...new Set(patch.days.map(Number).filter((d) => d >= 1 && d <= 7))].sort((a, b) => a - b);
    }
    if (slot.type === 'pump') {
      if (patch.waterPump !== undefined) slot.waterPump = Boolean(patch.waterPump);
      if (patch.pumpFlux !== undefined) slot.pumpFlux = clamp(patch.pumpFlux, 0, 1, slot.pumpFlux);
    } else if (slot.type === 'light') {
      if (patch.lightOn !== undefined) slot.lightOn = Boolean(patch.lightOn);
      if (patch.lightMode !== undefined) {
        const modeNum = Number(patch.lightMode);
        if (Number.isInteger(modeNum) && VALID_LIGHT_MODES.has(modeNum)) {
          slot.lightMode = modeNum;
        }
      }
      if (patch.lightBrightness !== undefined) {
        slot.lightBrightness = clamp(patch.lightBrightness, 1, 100, slot.lightBrightness);
      }
    } else if (slot.type === 'feed') {
      if (patch.feedMeasure !== undefined) {
        slot.feedMeasure = clamp(patch.feedMeasure, 1, 3, slot.feedMeasure);
      }
    }
    return { abort: false, next: cfg, result: { config: cfg, slot: { ...slot, days: [...slot.days] } } };
  });
}

export async function toggleAquariumSlotDay(slotId, weekday) {
  const day = Number(weekday);
  if (!Number.isInteger(day) || day < 1 || day > 7) return null;
  return mutateAquariumScheduleConfig((cfg) => {
    const slot = cfg.slots.find((s) => s.id === slotId);
    if (!slot) return { abort: true, result: null };
    const set = new Set((slot.days || []).map(Number));
    if (set.has(day)) set.delete(day);
    else set.add(day);
    slot.days = [...set].sort((a, b) => a - b);
    return { abort: false, next: cfg, result: { config: cfg, slot: { ...slot, days: [...slot.days] } } };
  });
}

export async function setAquariumSlotDaysPreset(slotId, preset) {
  let days = null;
  if (preset === 'all') days = [1, 2, 3, 4, 5, 6, 7];
  else if (preset === 'work') days = [1, 2, 3, 4, 5];
  else if (preset === 'wknd') days = [6, 7];
  else return null;
  return updateAquariumSlot(slotId, { days });
}

export async function addAquariumSlot(type) {
  if (!VALID_AQ_TYPES.has(type)) {
    return { ok: false, reason: 'INVALID_TYPE' };
  }
  return mutateAquariumScheduleConfig((cfg) => {
    if (cfg.slots.length >= MAX_AQ_SLOTS) {
      return { abort: true, result: { ok: false, reason: 'LIMIT' } };
    }
    const existingIds = new Set(cfg.slots.map((s) => s.id));
    let id = `aq_${bytesToHex(randomBytes(3))}`;
    while (existingIds.has(id)) {
      id = `aq_${bytesToHex(randomBytes(3))}`;
    }

    let slot;
    if (type === 'light') {
      slot = {
        id,
        type: 'light',
        name: 'Свет',
        enabled: true,
        time: '18:00',
        days: [1, 2, 3, 4, 5, 6, 7],
        lightOn: true,
        lightMode: 0,
        lightBrightness: 75,
      };
    } else if (type === 'pump') {
      slot = {
        id,
        type: 'pump',
        name: 'Помпа',
        enabled: true,
        time: '22:00',
        days: [1, 2, 3, 4, 5, 6, 7],
        waterPump: true,
        pumpFlux: 0,
      };
    } else {
      slot = {
        id,
        type: 'feed',
        name: 'Кормление',
        enabled: true,
        time: '09:00',
        days: [1, 2, 3, 4, 5, 6, 7],
        feedMeasure: 1,
      };
    }
    cfg.slots.push(slot);
    return { abort: false, next: cfg, result: { ok: true, config: cfg, slot: { ...slot, days: [...slot.days] } } };
  });
}

export async function deleteAquariumSlot(slotId) {
  return mutateAquariumScheduleConfig((cfg) => {
    const next = cfg.slots.filter((s) => s.id !== slotId);
    if (next.length === cfg.slots.length) {
      return { abort: true, result: { ok: false, reason: 'NOT_FOUND' } };
    }
    cfg.slots = next;
    return { abort: false, next: cfg, result: { ok: true, config: cfg } };
  });
}

// Strictly edge-triggered: matches only the exact HH:MM and weekday of enabled slots.
export function findDueAquariumSlots(config, nowMs = Date.now()) {
  if (!config || !Array.isArray(config.slots)) return [];
  const tzOffsetMin = Number.isFinite(config.tzOffsetMin) ? config.tzOffsetMin : DEFAULT_TZ_OFFSET_MIN;
  const local = toLocalParts(nowMs, tzOffsetMin);
  return config.slots.filter((slot) => {
    if (!slot || !slot.enabled) return false;
    const parsed = parseHHMM(slot.time);
    if (!parsed || parsed.hhmm !== local.hhmm) return false;
    return Array.isArray(slot.days) && slot.days.map(Number).includes(local.weekday);
  });
}

export async function claimAquariumSlotRun(dateStr, slotId, nowSec = Math.floor(Date.now() / 1000)) {
  const key = `aq:sched:fired:${dateStr}:${slotId}`;
  return kv.add(key, { firedAt: nowSec }, { ttl: 172800 });
}

export async function releaseAquariumSlotClaim(dateStr, slotId) {
  const key = `aq:sched:fired:${dateStr}:${slotId}`;
  await kv.delete(key);
}

export function computeNextAquariumRun(config, nowMs = Date.now()) {
  if (!config || !Array.isArray(config.slots)) return null;
  const tzOffsetMin = Number.isFinite(config.tzOffsetMin) ? config.tzOffsetMin : DEFAULT_TZ_OFFSET_MIN;
  const nowLocal = toLocalParts(nowMs, tzOffsetMin);
  let best = null;

  for (const slot of config.slots) {
    if (!slot || !slot.enabled) continue;
    const parsed = parseHHMM(slot.time);
    if (!parsed) continue;
    const days = new Set((slot.days || []).map(Number));
    if (days.size === 0) continue;

    for (let dayOffset = 0; dayOffset <= 7; dayOffset += 1) {
      const targetUtcMs =
        Date.UTC(nowLocal.year, nowLocal.month - 1, nowLocal.day + dayOffset, parsed.hour, parsed.minute, 0, 0) -
        tzOffsetMin * 60000;
      if (targetUtcMs <= nowMs) continue;
      const targetLocal = toLocalParts(targetUtcMs, tzOffsetMin);
      if (!days.has(targetLocal.weekday)) continue;
      if (!best || targetUtcMs < best.runAtMs) {
        best = {
          slot,
          runAtMs: targetUtcMs,
          hhmm: parsed.hhmm,
          isToday: dayOffset === 0,
          isTomorrow: dayOffset === 1,
          shortDate: targetLocal.shortDate,
          weekdayLabel: WEEKDAY_SHORT[targetLocal.weekday],
        };
      }
      break;
    }
  }
  return best;
}

// Finds the most recently elapsed pump slot and light slot to compute the current
// target state for manual "apply now" (never includes feed slots).
export function computeActiveAquariumState(config, nowMs = Date.now()) {
  const tzOffsetMin = Number.isFinite(config?.tzOffsetMin) ? config.tzOffsetMin : DEFAULT_TZ_OFFSET_MIN;
  const nowLocal = toLocalParts(nowMs, tzOffsetMin);
  let bestPump = null;
  let bestPumpMs = -Infinity;
  let bestLight = null;
  let bestLightMs = -Infinity;

  for (const slot of config?.slots || []) {
    if (!slot || !slot.enabled) continue;
    if (slot.type !== 'pump' && slot.type !== 'light') continue;
    const parsed = parseHHMM(slot.time);
    if (!parsed) continue;
    const days = new Set((slot.days || []).map(Number));
    if (days.size === 0) continue;

    for (let dayOffset = 0; dayOffset <= 7; dayOffset += 1) {
      const candidateUtcMs =
        Date.UTC(nowLocal.year, nowLocal.month - 1, nowLocal.day - dayOffset, parsed.hour, parsed.minute, 0, 0) -
        tzOffsetMin * 60000;
      if (candidateUtcMs > nowMs) continue;
      const candidateLocal = toLocalParts(candidateUtcMs, tzOffsetMin);
      if (!days.has(candidateLocal.weekday)) continue;
      if (slot.type === 'pump' && candidateUtcMs > bestPumpMs) {
        bestPumpMs = candidateUtcMs;
        bestPump = slot;
      } else if (slot.type === 'light' && candidateUtcMs > bestLightMs) {
        bestLightMs = candidateUtcMs;
        bestLight = slot;
      }
      break;
    }
  }

  const changes = {};
  if (bestPump) {
    changes.waterPump = Boolean(bestPump.waterPump);
    if (bestPump.waterPump) {
      changes.pumpFlux = clamp(bestPump.pumpFlux, 0, 1, 0);
    }
  }
  if (bestLight) {
    changes.lightOn = Boolean(bestLight.lightOn);
    if (bestLight.lightOn) {
      changes.lightMode = VALID_LIGHT_MODES.has(Number(bestLight.lightMode)) ? Number(bestLight.lightMode) : 0;
      changes.lightBrightness = clamp(bestLight.lightBrightness, 1, 100, 100);
    }
  }

  return { pumpSlot: bestPump, lightSlot: bestLight, changes };
}

// Combines slots due in the same minute without touching unrelated subsystems.
// Multiple overlapping feed slots cap to a single feeding (max portion 1..3) for fish safety.
export function mergeAquariumSlotsToBatch(slots) {
  const changes = {};
  let feedMeasure = 0;
  for (const slot of slots || []) {
    if (!slot || !slot.enabled) continue;
    if (slot.type === 'pump') {
      changes.waterPump = Boolean(slot.waterPump);
      if (slot.waterPump) {
        changes.pumpFlux = clamp(slot.pumpFlux, 0, 1, 0);
      }
    } else if (slot.type === 'light') {
      if (slot.lightOn) {
        changes.lightOn = true;
        changes.lightMode = VALID_LIGHT_MODES.has(Number(slot.lightMode)) ? Number(slot.lightMode) : 0;
        changes.lightBrightness = clamp(slot.lightBrightness, 1, 100, 100);
      } else {
        changes.lightOn = false;
        delete changes.lightMode;
        delete changes.lightBrightness;
      }
    } else if (slot.type === 'feed') {
      const m = clamp(slot.feedMeasure, 1, 3, 1);
      if (m > feedMeasure) feedMeasure = m;
    }
  }
  return { changes, feedMeasure };
}

export function formatAquariumSlotAction(slot) {
  if (!slot) return '';
  if (slot.type === 'pump') {
    if (!slot.waterPump) return 'Помпа выкл';
    return slot.pumpFlux === 1 ? 'Помпа Ур. 2 (сильнее)' : 'Помпа Ур. 1 (тише)';
  }
  if (slot.type === 'light') {
    if (!slot.lightOn) return 'Свет выкл';
    const modeLabel = LIGHT_MODE_MAP[slot.lightMode] || 'Дневной';
    return `Свет: ${modeLabel} ${slot.lightBrightness}%`;
  }
  return `Корм ×${clamp(slot.feedMeasure, 1, 3, 1)}`;
}

export function formatAquariumScheduleBrief(config, nowMs = Date.now()) {
  const next = computeNextAquariumRun(config, nowMs);
  if (!next) return '⏰ Расписание выключено';
  const dayWord = next.isToday
    ? 'сегодня'
    : next.isTomorrow
      ? 'завтра'
      : `${next.weekdayLabel}, ${next.shortDate}`;
  return `⏰ Ближайшее: ${formatAquariumSlotAction(next.slot)} — ${dayWord} в ${next.hhmm}`;
}
