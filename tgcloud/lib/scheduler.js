// Flexible schedule storage, UTC+3 time math, 1-tap preset, and idempotency claims.

import { kv } from 'sdk';
import { COOK_MODES, clamp } from './xiaomi.js';

export const SCHEDULE_CONFIG_KEY = 'sched:config';
export const PRESET_KEY = 'kettle:preset';
export const DEFAULT_TZ_OFFSET_MIN = 180; // UTC+3

export const WEEKDAY_SHORT = {
  1: 'Пн',
  2: 'Вт',
  3: 'Ср',
  4: 'Чт',
  5: 'Пт',
  6: 'Сб',
  7: 'Вс',
};

export function defaultPreset() {
  return {
    label: 'Чёрный чай',
    time: '08:50',
    cookMode: 3,
    waterMode: 1,
    soakingTemp: 95,
    soakingTime: 3,
    autoKeepWarm: true,
    keepWarmTime: 120,
    keepWarmTemp: 65,
  };
}

export function defaultScheduleConfig() {
  return {
    tzOffsetMin: DEFAULT_TZ_OFFSET_MIN,
    slots: [
      {
        id: 'morning',
        name: 'Утренний чай',
        enabled: true,
        time: '08:50',
        days: [1, 2, 3, 4, 5, 6, 7],
        cookMode: 3,
        waterMode: 1,
        soakingTemp: 95,
        soakingTime: 3,
        autoKeepWarm: true,
        keepWarmTime: 120,
        keepWarmTemp: 65,
      },
    ],
  };
}

function pad2(n) {
  return n < 10 ? `0${n}` : String(n);
}

export function toLocalParts(nowMs, tzOffsetMin = DEFAULT_TZ_OFFSET_MIN) {
  const shifted = new Date(nowMs + tzOffsetMin * 60000);
  const year = shifted.getUTCFullYear();
  const month = shifted.getUTCMonth() + 1;
  const day = shifted.getUTCDate();
  const hour = shifted.getUTCHours();
  const minute = shifted.getUTCMinutes();
  const rawDay = shifted.getUTCDay();
  const weekday = rawDay === 0 ? 7 : rawDay;
  return {
    year,
    month,
    day,
    hour,
    minute,
    weekday,
    dateStr: `${year}-${pad2(month)}-${pad2(day)}`,
    hhmm: `${pad2(hour)}:${pad2(minute)}`,
    shortDate: `${pad2(day)}.${pad2(month)}`,
  };
}

export function parseHHMM(input) {
  const clean = String(input || '').trim();
  const match = /^(\d{1,2}):(\d{2})$/.exec(clean);
  if (!match) return null;
  const hour = Number(match[1]);
  const minute = Number(match[2]);
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return null;
  return { hour, minute, hhmm: `${pad2(hour)}:${pad2(minute)}` };
}

export function formatDaysShort(days) {
  const sorted = [...new Set((days || []).map(Number).filter((d) => d >= 1 && d <= 7))].sort((a, b) => a - b);
  if (sorted.length === 0) return 'нет дней';
  if (sorted.length === 7) return 'ежедневно';
  if (sorted.length === 5 && sorted.join(',') === '1,2,3,4,5') return 'будни';
  if (sorted.length === 2 && sorted.join(',') === '6,7') return 'выходные';
  return sorted.map((d) => WEEKDAY_SHORT[d]).join(', ');
}

export function formatDurationRu(totalMinutes) {
  const mins = Math.max(0, Math.round(Number(totalMinutes) || 0));
  if (mins === 0) return 'меньше минуты';
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h === 0) return `${m} мин`;
  if (m === 0) return `${h} ч`;
  return `${h} ч ${m} мин`;
}

export function computeNextRun(config, nowMs = Date.now()) {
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
        const diffMin = Math.ceil((targetUtcMs - nowMs) / 60000);
        best = {
          slot,
          runAtMs: targetUtcMs,
          diffMin,
          hhmm: parsed.hhmm,
          dateStr: targetLocal.dateStr,
          shortDate: targetLocal.shortDate,
          isToday: dayOffset === 0,
          isTomorrow: dayOffset === 1,
          weekdayLabel: WEEKDAY_SHORT[targetLocal.weekday],
        };
      }
      break;
    }
  }
  return best;
}

export function formatCountdownRun(nextRun) {
  if (!nextRun) return 'Расписание выключено';
  const dayWord = nextRun.isToday
    ? 'сегодня'
    : nextRun.isTomorrow
      ? 'завтра'
      : `${nextRun.weekdayLabel}, ${nextRun.shortDate}`;
  const modeName = COOK_MODES[nextRun.slot.cookMode]?.name || nextRun.slot.name || 'Чай';
  return `До запуска: ${formatDurationRu(nextRun.diffMin)} — ${dayWord} в ${nextRun.hhmm}, ${modeName}`;
}

export function findDueSlots(config, nowMs = Date.now()) {
  if (!config || !Array.isArray(config.slots)) return [];
  const tzOffsetMin = Number.isFinite(config.tzOffsetMin) ? config.tzOffsetMin : DEFAULT_TZ_OFFSET_MIN;
  const local = toLocalParts(nowMs, tzOffsetMin);
  return config.slots.filter((slot) => {
    if (!slot || !slot.enabled) return false;
    const parsed = parseHHMM(slot.time);
    if (!parsed || parsed.hhmm !== local.hhmm) return false;
    return (slot.days || []).map(Number).includes(local.weekday);
  });
}

export async function claimSlotRun(dateStr, slotId, nowSec = Math.floor(Date.now() / 1000)) {
  const key = `sched:fired:${dateStr}:${slotId}`;
  return kv.add(key, { firedAt: nowSec }, { ttl: 172800 });
}

export async function getScheduleConfig() {
  const stored = await kv.get(SCHEDULE_CONFIG_KEY);
  if (!stored || !Array.isArray(stored.slots)) {
    return defaultScheduleConfig();
  }
  return {
    tzOffsetMin: Number.isFinite(stored.tzOffsetMin) ? stored.tzOffsetMin : DEFAULT_TZ_OFFSET_MIN,
    slots: stored.slots,
  };
}

export async function saveScheduleConfig(config) {
  const normalized = {
    tzOffsetMin: Number.isFinite(config.tzOffsetMin) ? config.tzOffsetMin : DEFAULT_TZ_OFFSET_MIN,
    slots: Array.isArray(config.slots) ? config.slots : [],
  };
  await kv.set(SCHEDULE_CONFIG_KEY, normalized);
  return normalized;
}

export async function getPreset() {
  const stored = await kv.get(PRESET_KEY);
  if (!stored || typeof stored !== 'object') return defaultPreset();
  return { ...defaultPreset(), ...stored };
}

export async function savePreset(preset) {
  const base = defaultPreset();
  const cookMode = clamp(preset.cookMode, 1, 8, base.cookMode);
  const modeDef = COOK_MODES[cookMode] || COOK_MODES[3];
  const next = {
    label: String(preset.label || modeDef.name).trim().slice(0, 28) || modeDef.name,
    time: parseHHMM(preset.time)?.hhmm || base.time,
    cookMode,
    waterMode: clamp(preset.waterMode, 0, 1, modeDef.waterMode),
    soakingTemp: clamp(preset.soakingTemp, 1, 100, modeDef.soakingTemp),
    soakingTime: clamp(preset.soakingTime, 1, 25, modeDef.soakingTime),
    autoKeepWarm: preset.autoKeepWarm !== undefined ? Boolean(preset.autoKeepWarm) : modeDef.autoKeepWarm,
    keepWarmTime: clamp(preset.keepWarmTime, 1, 1440, modeDef.keepWarmTime),
    keepWarmTemp: clamp(preset.keepWarmTemp, 40, 90, modeDef.keepWarmTemp),
  };
  await kv.set(PRESET_KEY, next);
  return next;
}

async function mutateScheduleConfig(mutator) {
  for (let i = 0; i < 6; i += 1) {
    const raw = await kv.get(SCHEDULE_CONFIG_KEY, { consistent: true });
    const base = raw && Array.isArray(raw.slots)
      ? {
          tzOffsetMin: Number.isFinite(raw.tzOffsetMin) ? raw.tzOffsetMin : DEFAULT_TZ_OFFSET_MIN,
          slots: raw.slots.map((s) => ({
            ...s,
            days: Array.isArray(s?.days) ? [...s.days] : [],
          })),
        }
      : defaultScheduleConfig();
    const outcome = mutator(base);
    if (outcome.abort) return outcome.result;
    const cas = await kv.compareAndSwap(SCHEDULE_CONFIG_KEY, raw, outcome.next);
    if (cas.ok) return outcome.result;
  }
  throw new Error('Failed to update schedule due to contention');
}

export async function toggleSlot(slotId) {
  return mutateScheduleConfig((cfg) => {
    const slot = cfg.slots.find((s) => s.id === slotId);
    if (!slot) return { abort: true, result: null };
    slot.enabled = !slot.enabled;
    return { abort: false, next: cfg, result: { config: cfg, slot: { ...slot, days: [...slot.days] } } };
  });
}

export async function updateSlot(slotId, patch) {
  return mutateScheduleConfig((cfg) => {
    const slot = cfg.slots.find((s) => s.id === slotId);
    if (!slot) return { abort: true, result: null };
    if (patch.name !== undefined) slot.name = String(patch.name).trim().slice(0, 32) || slot.name;
    if (patch.enabled !== undefined) slot.enabled = Boolean(patch.enabled);
    if (patch.time !== undefined) {
      const parsed = parseHHMM(patch.time);
      if (parsed) slot.time = parsed.hhmm;
    }
    if (Array.isArray(patch.days)) {
      slot.days = [...new Set(patch.days.map(Number).filter((d) => d >= 1 && d <= 7))].sort((a, b) => a - b);
    }
    if (patch.cookMode !== undefined) {
      slot.cookMode = clamp(patch.cookMode, 1, 8, slot.cookMode);
    }
    if (patch.waterMode !== undefined) slot.waterMode = clamp(patch.waterMode, 0, 1, slot.waterMode);
    if (patch.soakingTemp !== undefined) slot.soakingTemp = clamp(patch.soakingTemp, 1, 100, slot.soakingTemp);
    if (patch.soakingTime !== undefined) slot.soakingTime = clamp(patch.soakingTime, 1, 25, slot.soakingTime);
    if (patch.autoKeepWarm !== undefined) slot.autoKeepWarm = Boolean(patch.autoKeepWarm);
    if (patch.keepWarmTime !== undefined) slot.keepWarmTime = clamp(patch.keepWarmTime, 1, 1440, slot.keepWarmTime);
    if (patch.keepWarmTemp !== undefined) slot.keepWarmTemp = clamp(patch.keepWarmTemp, 40, 90, slot.keepWarmTemp);
    return { abort: false, next: cfg, result: { config: cfg, slot: { ...slot, days: [...slot.days] } } };
  });
}

export async function toggleSlotDay(slotId, weekday) {
  const day = Number(weekday);
  if (day < 1 || day > 7) return null;
  return mutateScheduleConfig((cfg) => {
    const slot = cfg.slots.find((s) => s.id === slotId);
    if (!slot) return { abort: true, result: null };
    const current = new Set((slot.days || []).map(Number));
    if (current.has(day)) {
      current.delete(day);
    } else {
      current.add(day);
    }
    slot.days = [...current].sort((a, b) => a - b);
    return { abort: false, next: cfg, result: { config: cfg, slot: { ...slot, days: [...slot.days] } } };
  });
}

export async function addSlot(preset) {
  const base = preset || defaultPreset();
  return mutateScheduleConfig((cfg) => {
    if (cfg.slots.length >= 6) return { abort: true, result: { ok: false, reason: 'LIMIT' } };
    const id = `slot_${Date.now().toString(36)}`;
    const slot = {
      id,
      name: `Слот ${cfg.slots.length + 1}`,
      enabled: false,
      time: base.time || '18:00',
      days: [1, 2, 3, 4, 5],
      cookMode: clamp(base.cookMode, 1, 8, 3),
      waterMode: clamp(base.waterMode, 0, 1, 1),
      soakingTemp: clamp(base.soakingTemp, 1, 100, 95),
      soakingTime: clamp(base.soakingTime, 1, 25, 3),
      autoKeepWarm: Boolean(base.autoKeepWarm),
      keepWarmTime: clamp(base.keepWarmTime, 1, 1440, 120),
      keepWarmTemp: clamp(base.keepWarmTemp, 40, 90, 65),
    };
    cfg.slots.push(slot);
    return { abort: false, next: cfg, result: { ok: true, config: cfg, slot: { ...slot, days: [...slot.days] } } };
  });
}

export async function deleteSlot(slotId) {
  return mutateScheduleConfig((cfg) => {
    if (cfg.slots.length <= 1) return { abort: true, result: { ok: false, reason: 'MIN_ONE' } };
    const next = cfg.slots.filter((s) => s.id !== slotId);
    if (next.length === cfg.slots.length) return { abort: true, result: { ok: false, reason: 'NOT_FOUND' } };
    cfg.slots = next;
    return { abort: false, next: cfg, result: { ok: true, config: cfg } };
  });
}
