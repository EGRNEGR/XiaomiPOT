// MIoT client for Xiaomi Robot Vacuum X20+ (xiaomi.vacuum.c102gl, region: ru).
// Verified spec: urn:miot-spec-v2:device:vacuum:0000A006:xiaomi-c102gl:1
// Every property/action below returned code=0 on live firmware.

import {
  XiaomiError,
  callMiotForDevice,
  clamp,
  getCachedDeviceSnapshot,
  getDeviceSession,
  isOfflineMiotCode,
  mapMiotCode,
  runActionForDevice,
  saveDeviceSnapshot,
  setPropsForDevice,
} from '../xiaomi.js';

export const VACUUM_DEVICE_ID = 'vacuum';
export const VACUUM_CONSUMABLE_WARN_PCT = 10;
export const VACUUM_CONSUMABLE_RESET_PCT = 20;

export const VACUUM_SPEC = {
  model: 'xiaomi.vacuum.c102gl',
  urn: 'urn:miot-spec-v2:device:vacuum:0000A006:xiaomi-c102gl:1',
  props: {
    status: { siid: 2, piid: 1 },
    fault: { siid: 2, piid: 2 },
    mode: { siid: 2, piid: 3 },
    dryLeftTime: { siid: 2, piid: 5 },
    battery: { siid: 3, piid: 1 },
    chargingState: { siid: 3, piid: 2 },
    cleanTime: { siid: 4, piid: 2 },
    cleanArea: { siid: 4, piid: 3 },
    mopMode: { siid: 4, piid: 5 },
    waterbox: { siid: 4, piid: 6 },
    breakpointRestart: { siid: 4, piid: 11 },
    carpetPress: { siid: 4, piid: 12 },
    faults: { siid: 4, piid: 18 },
    childLock: { siid: 4, piid: 27 },
    dnd: { siid: 5, piid: 1 },
    volume: { siid: 7, piid: 1 },
    mainBrushHours: { siid: 9, piid: 1 },
    mainBrushPct: { siid: 9, piid: 2 },
    sideBrushHours: { siid: 10, piid: 1 },
    sideBrushPct: { siid: 10, piid: 2 },
    filterPct: { siid: 11, piid: 1 },
    filterHours: { siid: 11, piid: 2 },
    mopPct: { siid: 18, piid: 1 },
    mopHours: { siid: 18, piid: 2 },
    totalTime: { siid: 12, piid: 2 },
    totalTimes: { siid: 12, piid: 3 },
    totalArea: { siid: 12, piid: 4 },
  },
  actions: {
    startSweep: { siid: 2, aiid: 1 },
    stopSweep: { siid: 2, aiid: 2 },
    startDustArrest: { siid: 2, aiid: 4 },
    startMopWash: { siid: 2, aiid: 6 },
    startDry: { siid: 2, aiid: 8 },
    stopDry: { siid: 2, aiid: 9 },
    startCharge: { siid: 3, aiid: 1 },
    findRobot: { siid: 7, aiid: 1 },
    resetMainBrush: { siid: 9, aiid: 1 },
    resetSideBrush: { siid: 10, aiid: 1 },
    resetFilter: { siid: 11, aiid: 1 },
    resetMop: { siid: 18, aiid: 1 },
  },
};

export const VACUUM_STATUS_MAP = {
  1: 'Сухая уборка',
  2: 'Ожидание',
  3: 'Пауза',
  4: 'Ошибка',
  5: 'Едет на базу',
  6: 'Зарядка',
  7: 'Влажная уборка',
  8: 'Сушка тряпок',
  9: 'Мойка тряпок',
  10: 'Едет на мойку',
  11: 'Построение карты',
  12: 'Уборка и мойка',
  13: 'На базе (100%)',
  14: 'Обновление',
  19: 'Проверка воды',
  21: 'Пауза мойки',
  22: 'Сброс пыли',
  23: 'Удалённое управление',
};

export const VACUUM_MODE_MAP = {
  0: 'Тихий',
  1: 'Обычный',
  2: 'Сильный',
  3: 'Турбо',
};

export const VACUUM_MOP_MAP = {
  1: 'Низкая',
  2: 'Средняя',
  3: 'Высокая',
};

export const ACTIVE_VACUUM_STATUSES = new Set([1, 3, 5, 7, 8, 9, 10, 11, 12, 19, 21, 22, 23]);
export const CLEANING_VACUUM_STATUSES = new Set([1, 7, 12]);
export const DOCKED_VACUUM_STATUSES = new Set([2, 6, 8, 9, 13, 22]);

const VACUUM_SETTINGS = {
  dnd: { ...VACUUM_SPEC.props.dnd, kind: 'bool', label: 'Не беспокоить' },
  childLock: { ...VACUUM_SPEC.props.childLock, kind: 'uint8', label: 'Замок от детей' },
  breakpointRestart: { ...VACUUM_SPEC.props.breakpointRestart, kind: 'uint8', label: 'Доуборка после зарядки' },
  carpetPress: { ...VACUUM_SPEC.props.carpetPress, kind: 'uint8', label: 'Буст на коврах' },
};

const CONSUMABLE_RESETS = {
  main: { action: VACUUM_SPEC.actions.resetMainBrush, label: 'Основная щётка' },
  side: { action: VACUUM_SPEC.actions.resetSideBrush, label: 'Боковая щётка' },
  filter: { action: VACUUM_SPEC.actions.resetFilter, label: 'Фильтр' },
  mop: { action: VACUUM_SPEC.actions.resetMop, label: 'Тряпки (мопы)' },
};

export function isVacuumSettingKey(key) {
  return Object.hasOwn(VACUUM_SETTINGS, key);
}

export function isVacuumActive(snapshot) {
  return Boolean(snapshot && snapshot.online && ACTIVE_VACUUM_STATUSES.has(snapshot.status));
}

export function isVacuumCleaning(snapshot) {
  return Boolean(snapshot && snapshot.online && CLEANING_VACUUM_STATUSES.has(snapshot.status));
}

export function getLowVacuumConsumables(snapshot, thresholdPct = VACUUM_CONSUMABLE_WARN_PCT) {
  if (!snapshot || !snapshot.online || !snapshot.consumables) return [];
  const items = [
    { key: 'main', label: 'Основная щётка', ...snapshot.consumables.main },
    { key: 'side', label: 'Боковая щётка', ...snapshot.consumables.side },
    { key: 'filter', label: 'Фильтр', ...snapshot.consumables.filter },
    { key: 'mop', label: 'Тряпки (мопы)', ...snapshot.consumables.mop },
  ];
  return items.filter((item) => Number.isFinite(item.pct) && item.pct <= thresholdPct);
}

const POLL_PROP_LIST = Object.values(VACUUM_SPEC.props);

export function mapVacuumPropsToSnapshot(items, nowMs = Date.now()) {
  const byId = new Map();
  let okCount = 0;
  let offlineHit = false;
  let firstErrorCode = null;

  for (const item of items || []) {
    const key = `${item.siid}/${item.piid}`;
    if (item.code === 0) {
      okCount += 1;
      byId.set(key, item.value);
    } else {
      if (firstErrorCode === null) firstErrorCode = item.code;
      if (isOfflineMiotCode(item.code)) offlineHit = true;
    }
  }

  if (okCount === 0 || offlineHit) {
    return {
      online: false,
      errorCode: 'OFFLINE',
      errorText: 'Пылесос не в сети',
      rawCode: firstErrorCode,
      updatedAt: nowMs,
    };
  }

  const get = (name, fallback = null) => {
    const def = VACUUM_SPEC.props[name];
    const k = `${def.siid}/${def.piid}`;
    return byId.has(k) ? byId.get(k) : fallback;
  };

  const status = Number(get('status', 2));
  const fault = Number(get('fault', 0)) || 0;
  const faultsRaw = String(get('faults', '') || '').trim();
  const mode = Number(get('mode', 1));
  const mopMode = Number(get('mopMode', 2));
  const battery = clamp(get('battery', 0), 0, 100, 0);

  return {
    online: true,
    errorCode: null,
    errorText: null,
    status,
    statusLabel: VACUUM_STATUS_MAP[status] || `Статус ${status}`,
    fault,
    faultsRaw,
    mode,
    modeLabel: VACUUM_MODE_MAP[mode] || 'Обычный',
    dryLeftTime: Math.max(0, Number(get('dryLeftTime', 0)) || 0),
    battery,
    chargingState: Number(get('chargingState', 2)),
    cleanTime: Math.max(0, Number(get('cleanTime', 0)) || 0),
    cleanArea: Math.max(0, Number(get('cleanArea', 0)) || 0),
    mopMode,
    mopModeLabel: VACUUM_MOP_MAP[mopMode] || 'Средняя',
    waterboxInstalled: Number(get('waterbox', 0)) === 1,
    breakpointRestart: Number(get('breakpointRestart', 0)) === 1,
    carpetPress: Number(get('carpetPress', 0)) === 1,
    childLock: Number(get('childLock', 0)) === 1,
    dnd: Boolean(get('dnd', false)),
    volume: clamp(get('volume', 75), 0, 100, 75),
    consumables: {
      main: {
        pct: clamp(get('mainBrushPct', 100), 0, 100, 100),
        hours: Math.max(0, Number(get('mainBrushHours', 0)) || 0),
      },
      side: {
        pct: clamp(get('sideBrushPct', 100), 0, 100, 100),
        hours: Math.max(0, Number(get('sideBrushHours', 0)) || 0),
      },
      filter: {
        pct: clamp(get('filterPct', 100), 0, 100, 100),
        hours: Math.max(0, Number(get('filterHours', 0)) || 0),
      },
      mop: {
        pct: clamp(get('mopPct', 100), 0, 100, 100),
        hours: Math.max(0, Number(get('mopHours', 0)) || 0),
      },
    },
    totals: {
      timeMin: Math.max(0, Number(get('totalTime', 0)) || 0),
      count: Math.max(0, Number(get('totalTimes', 0)) || 0),
      area: Math.max(0, Number(get('totalArea', 0)) || 0),
    },
    updatedAt: nowMs,
  };
}

export async function getVacuumStatus({ saveCache = true, nowMs = Date.now(), session } = {}) {
  const activeSession = session || (await getDeviceSession(VACUUM_DEVICE_ID));
  if (!activeSession || !activeSession.did) {
    throw new XiaomiError('NOT_CONFIGURED', 'Пылесос не подключён — сессия Xiaomi не загружена.');
  }

  const allItems = [];
  try {
    // Request in chunks of 14 properties for reliable MIoT responses.
    for (let i = 0; i < POLL_PROP_LIST.length; i += 14) {
      const chunk = POLL_PROP_LIST.slice(i, i + 14).map((def) => ({
        did: String(activeSession.did),
        siid: def.siid,
        piid: def.piid,
      }));
      const res = await callMiotForDevice(
        VACUUM_DEVICE_ID,
        '/miotspec/prop/get',
        { params: chunk },
        { session: activeSession, nowMs },
      );
      if (res.code !== 0 && !Array.isArray(res.result)) {
        throw mapMiotCode(res.code, res.message);
      }
      if (Array.isArray(res.result)) {
        allItems.push(...res.result);
      }
    }
    const snapshot = mapVacuumPropsToSnapshot(allItems, nowMs);
    if (saveCache) await saveDeviceSnapshot(VACUUM_DEVICE_ID, snapshot);
    return snapshot;
  } catch (err) {
    if (err instanceof XiaomiError && saveCache) {
      await saveDeviceSnapshot(VACUUM_DEVICE_ID, {
        online: false,
        errorCode: err.code,
        errorText: err.message,
        updatedAt: nowMs,
      });
    }
    throw err;
  }
}

async function execVacuumAction(actionDef, optimisticPatch, { session } = {}) {
  const activeSession = session || (await getDeviceSession(VACUUM_DEVICE_ID));
  if (!activeSession || !activeSession.did) {
    throw new XiaomiError('NOT_CONFIGURED', 'Пылесос не подключён — сессия Xiaomi не загружена.');
  }
  await runActionForDevice(VACUUM_DEVICE_ID, activeSession.did, actionDef, [], activeSession);
  let fresh;
  try {
    fresh = await getVacuumStatus({ saveCache: false, session: activeSession });
  } catch {
    const cached = (await getCachedDeviceSnapshot(VACUUM_DEVICE_ID)) || {};
    fresh = { ...cached, online: true, errorCode: null, errorText: null, updatedAt: Date.now() };
  }
  if (optimisticPatch && fresh.online) {
    Object.assign(fresh, optimisticPatch(fresh));
  }
  await saveDeviceSnapshot(VACUUM_DEVICE_ID, fresh);
  return fresh;
}

export async function startVacuumClean(opts) {
  return execVacuumAction(
    VACUUM_SPEC.actions.startSweep,
    (s) => (DOCKED_VACUUM_STATUSES.has(s.status) ? { status: 12, statusLabel: VACUUM_STATUS_MAP[12] } : {}),
    opts,
  );
}

export async function stopVacuumClean(opts) {
  return execVacuumAction(
    VACUUM_SPEC.actions.stopSweep,
    (s) => (CLEANING_VACUUM_STATUSES.has(s.status) ? { status: 3, statusLabel: VACUUM_STATUS_MAP[3] } : {}),
    opts,
  );
}

export async function sendVacuumToDock(opts) {
  return execVacuumAction(
    VACUUM_SPEC.actions.startCharge,
    (s) => (s.status !== 6 && s.status !== 13 ? { status: 5, statusLabel: VACUUM_STATUS_MAP[5] } : {}),
    opts,
  );
}

export async function startVacuumDustArrest(opts) {
  return execVacuumAction(VACUUM_SPEC.actions.startDustArrest, null, opts);
}

export async function startVacuumMopWash(opts) {
  return execVacuumAction(VACUUM_SPEC.actions.startMopWash, null, opts);
}

export async function startVacuumDry(opts) {
  return execVacuumAction(
    VACUUM_SPEC.actions.startDry,
    () => ({ status: 8, statusLabel: VACUUM_STATUS_MAP[8] }),
    opts,
  );
}

export async function stopVacuumDry(opts) {
  return execVacuumAction(
    VACUUM_SPEC.actions.stopDry,
    (s) => (s.status === 8 ? { status: 13, statusLabel: VACUUM_STATUS_MAP[13], dryLeftTime: 0 } : {}),
    opts,
  );
}

export async function findVacuumRobot(opts) {
  return execVacuumAction(VACUUM_SPEC.actions.findRobot, null, opts);
}

export async function setVacuumMode(mode, { session } = {}) {
  const activeSession = session || (await getDeviceSession(VACUUM_DEVICE_ID));
  if (!activeSession || !activeSession.did) {
    throw new XiaomiError('NOT_CONFIGURED', 'Пылесос не подключён — сессия Xiaomi не загружена.');
  }
  const safeMode = clamp(mode, 0, 3, 1);
  const res = await setPropsForDevice(
    VACUUM_DEVICE_ID,
    activeSession.did,
    [{ ...VACUUM_SPEC.props.mode, value: safeMode }],
    activeSession,
  );
  if (res[0] && res[0].code !== 0) {
    throw mapMiotCode(res[0].code, 'Не удалось изменить мощность всасывания.');
  }
  return getVacuumStatus({ saveCache: true, session: activeSession });
}

export async function setVacuumMopMode(mopMode, { session } = {}) {
  const activeSession = session || (await getDeviceSession(VACUUM_DEVICE_ID));
  if (!activeSession || !activeSession.did) {
    throw new XiaomiError('NOT_CONFIGURED', 'Пылесос не подключён — сессия Xiaomi не загружена.');
  }
  const safeMop = clamp(mopMode, 1, 3, 2);
  const res = await setPropsForDevice(
    VACUUM_DEVICE_ID,
    activeSession.did,
    [{ ...VACUUM_SPEC.props.mopMode, value: safeMop }],
    activeSession,
  );
  if (res[0] && res[0].code !== 0) {
    throw mapMiotCode(res[0].code, 'Не удалось изменить уровень влажности.');
  }
  return getVacuumStatus({ saveCache: true, session: activeSession });
}

export async function setVacuumSetting(key, value, { session } = {}) {
  const def = Object.hasOwn(VACUUM_SETTINGS, key) ? VACUUM_SETTINGS[key] : null;
  if (!def) {
    throw new XiaomiError('NOT_SUPPORTED', `Настройка «${key}» не поддерживается.`);
  }
  const activeSession = session || (await getDeviceSession(VACUUM_DEVICE_ID));
  if (!activeSession || !activeSession.did) {
    throw new XiaomiError('NOT_CONFIGURED', 'Пылесос не подключён — сессия Xiaomi не загружена.');
  }
  const wireVal = def.kind === 'bool' ? Boolean(value) : value ? 1 : 0;
  const res = await setPropsForDevice(
    VACUUM_DEVICE_ID,
    activeSession.did,
    [{ siid: def.siid, piid: def.piid, value: wireVal }],
    activeSession,
  );
  if (res[0] && res[0].code !== 0) {
    throw mapMiotCode(res[0].code, `Не удалось изменить настройку «${def.label}».`);
  }
  return getVacuumStatus({ saveCache: true, session: activeSession });
}

export async function resetVacuumConsumable(partKey, { session } = {}) {
  const def = Object.hasOwn(CONSUMABLE_RESETS, partKey) ? CONSUMABLE_RESETS[partKey] : null;
  if (!def) {
    throw new XiaomiError('NOT_SUPPORTED', 'Неизвестный расходник.');
  }
  return execVacuumAction(def.action, null, { session });
}
