// MIoT client for Mijia Smart Desktop Fish Tank (xiaomi.fishbowl.m200, region: cn).
// Verified spec: urn:miot-spec-v2:device:fish-tank:0000A0A2:xiaomi-m200:2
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

export const AQUARIUM_DEVICE_ID = 'aquarium';
export const AQUARIUM_FILTER_WARN_PCT = 10;
export const AQUARIUM_FILTER_RESET_PCT = 20;
export const AQUARIUM_CRITICAL_TEMP_MIN = 16;
export const AQUARIUM_CRITICAL_TEMP_MAX = 32;
export const AQUARIUM_FEED_COOLDOWN_KEY = 'aq:feed:cooldown';
export const AQUARIUM_FEED_COOLDOWN_SECONDS = 120; // 2 minutes anti-overfeeding guard

export const AQUARIUM_SPEC = {
  model: 'xiaomi.fishbowl.m200',
  urn: 'urn:miot-spec-v2:device:fish-tank:0000A0A2:xiaomi-m200:2',
  props: {
    on: { siid: 2, piid: 1 },
    waterPump: { siid: 2, piid: 2 },
    pumpFlux: { siid: 2, piid: 3 },
    waterPumpStatus: { siid: 2, piid: 4 },
    temperature: { siid: 2, piid: 6 },
    lightOn: { siid: 3, piid: 1 },
    lightMode: { siid: 3, piid: 2 },
    lightBrightness: { siid: 3, piid: 3 },
    flowSpeed: { siid: 3, piid: 4 },
    feederStatus: { siid: 5, piid: 1 },
    todayFeededNum: { siid: 5, piid: 2 },
    feedProtectSwitch: { siid: 5, piid: 8 },
    feedProtectStatus: { siid: 5, piid: 9 },
    filterPct: { siid: 6, piid: 1 },
    filterHours: { siid: 6, piid: 2 },
    alarm: { siid: 7, piid: 1 },
    indicatorLight: { siid: 8, piid: 1 },
    childLock: { siid: 9, piid: 1 },
    dnd: { siid: 10, piid: 1 },
    exceptionTrigger: { siid: 12, piid: 1 },
    tempStatus: { siid: 13, piid: 1 },
    tempWarnSwitch: { siid: 13, piid: 2 },
    tempWarnMin: { siid: 13, piid: 3 },
    tempWarnMax: { siid: 13, piid: 4 },
  },
  actions: {
    feedFish: { siid: 2, aiid: 1 }, // in: [piid 5 feeding-measure 1..3]
    toggleLightMode: { siid: 3, aiid: 1 },
    resetFilterLife: { siid: 6, aiid: 1 },
  },
};

export const PUMP_STATUS_MAP = {
  0: 'Не вставлен',
  1: 'Закрыт',
  2: 'Работает',
  3: 'Низкий уровень',
  4: 'Заблокирован',
  5: 'Ошибка',
};

export const PUMP_FAULT_STATUSES = new Set([0, 3, 4, 5]);

export const PUMP_FLUX_MAP = {
  0: 'Уровень 1',
  1: 'Уровень 2',
};

export const LIGHT_MODE_MAP = {
  0: 'Дневной',
  1: 'Поток',
  3: 'Цвет 1',
  4: 'Цвет 2',
  5: 'Цвет 3',
  6: 'Цвет 4',
  7: 'Ночник',
  8: 'Цвет 5',
  9: 'Цвет 6',
};

export const TEMP_STATUS_MAP = {
  0: 'Отключён',
  1: 'В норме',
  2: 'Ошибка',
};

const AQUARIUM_SETTINGS = {
  alarm: { ...AQUARIUM_SPEC.props.alarm, label: 'Звук' },
  indicatorLight: { ...AQUARIUM_SPEC.props.indicatorLight, label: 'Индикатор' },
  childLock: { ...AQUARIUM_SPEC.props.childLock, label: 'Замок от детей' },
  dnd: { ...AQUARIUM_SPEC.props.dnd, label: 'Не беспокоить' },
  feedProtectSwitch: { ...AQUARIUM_SPEC.props.feedProtectSwitch, label: 'Защита кормушки' },
  tempWarnSwitch: { ...AQUARIUM_SPEC.props.tempWarnSwitch, label: 'Оповещение по t°' },
};

export function isAquariumSettingKey(key) {
  return Object.hasOwn(AQUARIUM_SETTINGS, key);
}

const POLL_PROP_LIST = Object.values(AQUARIUM_SPEC.props);

export function mapAquariumPropsToSnapshot(items, nowMs = Date.now()) {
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
      errorText: 'Аквариум не в сети',
      rawCode: firstErrorCode,
      updatedAt: nowMs,
    };
  }

  const get = (name, fallback = null) => {
    const def = AQUARIUM_SPEC.props[name];
    const k = `${def.siid}/${def.piid}`;
    return byId.has(k) ? byId.get(k) : fallback;
  };

  const waterPumpStatus = Number(get('waterPumpStatus', 2));
  const tempStatus = Number(get('tempStatus', 1));
  const lightMode = Number(get('lightMode', 0));
  const pumpFlux = Number(get('pumpFlux', 0));

  return {
    online: true,
    errorCode: null,
    errorText: null,
    on: Boolean(get('on', true)),
    waterPump: Boolean(get('waterPump', true)),
    pumpFlux,
    pumpFluxLabel: PUMP_FLUX_MAP[pumpFlux] || 'Уровень 1',
    waterPumpStatus,
    waterPumpStatusLabel: PUMP_STATUS_MAP[waterPumpStatus] || `Код ${waterPumpStatus}`,
    temperature: Number(get('temperature', 25)),
    lightOn: Boolean(get('lightOn', false)),
    lightMode,
    lightModeLabel: LIGHT_MODE_MAP[lightMode] || `Режим ${lightMode}`,
    lightBrightness: clamp(get('lightBrightness', 100), 1, 100, 100),
    flowSpeed: Number(get('flowSpeed', 1)),
    feederStatus: Number(get('feederStatus', 0)),
    todayFeededNum: Math.max(0, Number(get('todayFeededNum', 0)) || 0),
    feedProtectSwitch: Boolean(get('feedProtectSwitch', true)),
    feedProtectStatus: Number(get('feedProtectStatus', 0)),
    filterPct: clamp(get('filterPct', 100), 0, 100, 100),
    filterHours: Math.max(0, Number(get('filterHours', 0)) || 0),
    alarm: Boolean(get('alarm', true)),
    indicatorLight: Boolean(get('indicatorLight', true)),
    childLock: Boolean(get('childLock', false)),
    dnd: Boolean(get('dnd', false)),
    exceptionTrigger: Math.max(0, Number(get('exceptionTrigger', 0)) || 0),
    tempStatus,
    tempStatusLabel: TEMP_STATUS_MAP[tempStatus] || `Код ${tempStatus}`,
    tempWarnSwitch: Boolean(get('tempWarnSwitch', false)),
    tempWarnMin: clamp(get('tempWarnMin', 10), 0, 40, 10),
    tempWarnMax: clamp(get('tempWarnMax', 30), 0, 40, 30),
    updatedAt: nowMs,
  };
}

export async function getAquariumStatus({ saveCache = true, nowMs = Date.now(), session } = {}) {
  const activeSession = session || (await getDeviceSession(AQUARIUM_DEVICE_ID));
  if (!activeSession || !activeSession.did) {
    throw new XiaomiError('NOT_CONFIGURED', 'Аквариум не подключён — сессия Xiaomi не загружена.');
  }

  const allItems = [];
  try {
    for (let i = 0; i < POLL_PROP_LIST.length; i += 12) {
      const chunk = POLL_PROP_LIST.slice(i, i + 12).map((def) => ({
        did: String(activeSession.did),
        siid: def.siid,
        piid: def.piid,
      }));
      const res = await callMiotForDevice(
        AQUARIUM_DEVICE_ID,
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
    const snapshot = mapAquariumPropsToSnapshot(allItems, nowMs);
    if (saveCache) await saveDeviceSnapshot(AQUARIUM_DEVICE_ID, snapshot);
    return snapshot;
  } catch (err) {
    if (err instanceof XiaomiError && saveCache) {
      await saveDeviceSnapshot(AQUARIUM_DEVICE_ID, {
        online: false,
        errorCode: err.code,
        errorText: err.message,
        updatedAt: nowMs,
      });
    }
    throw err;
  }
}

async function setAquariumProp(propDef, value, label, optimisticKey, { session } = {}) {
  const activeSession = session || (await getDeviceSession(AQUARIUM_DEVICE_ID));
  if (!activeSession || !activeSession.did) {
    throw new XiaomiError('NOT_CONFIGURED', 'Аквариум не подключён — сессия Xiaomi не загружена.');
  }
  const res = await setPropsForDevice(
    AQUARIUM_DEVICE_ID,
    activeSession.did,
    [{ siid: propDef.siid, piid: propDef.piid, value }],
    activeSession,
  );
  if (res[0] && res[0].code !== 0) {
    throw mapMiotCode(res[0].code, `Не удалось изменить «${label}».`);
  }
  let fresh;
  try {
    fresh = await getAquariumStatus({ saveCache: false, session: activeSession });
  } catch {
    const cached = (await getCachedDeviceSnapshot(AQUARIUM_DEVICE_ID)) || {};
    fresh = { ...cached, online: true, errorCode: null, errorText: null, updatedAt: Date.now() };
  }
  if (optimisticKey && fresh.online) {
    fresh[optimisticKey] = value;
    if (optimisticKey === 'pumpFlux') fresh.pumpFluxLabel = PUMP_FLUX_MAP[value] || 'Уровень 1';
  }
  await saveDeviceSnapshot(AQUARIUM_DEVICE_ID, fresh);
  return fresh;
}

export async function setAquariumPower(on, opts) {
  return setAquariumProp(AQUARIUM_SPEC.props.on, Boolean(on), 'Питание', 'on', opts);
}

export async function setAquariumPump(on, opts) {
  return setAquariumProp(AQUARIUM_SPEC.props.waterPump, Boolean(on), 'Помпа', 'waterPump', opts);
}

export async function setAquariumPumpFlux(flux, opts) {
  const val = clamp(flux, 0, 1, 0);
  return setAquariumProp(AQUARIUM_SPEC.props.pumpFlux, val, 'Мощность помпы', 'pumpFlux', opts);
}

export async function setAquariumLight(on, opts) {
  return setAquariumProp(AQUARIUM_SPEC.props.lightOn, Boolean(on), 'Подсветка', 'lightOn', opts);
}

export async function setAquariumLightBrightness(brightness, opts) {
  const val = clamp(brightness, 1, 100, 100);
  return setAquariumProp(AQUARIUM_SPEC.props.lightBrightness, val, 'Яркость', 'lightBrightness', opts);
}

export async function toggleAquariumLightMode({ session } = {}) {
  const activeSession = session || (await getDeviceSession(AQUARIUM_DEVICE_ID));
  if (!activeSession || !activeSession.did) {
    throw new XiaomiError('NOT_CONFIGURED', 'Аквариум не подключён — сессия Xiaomi не загружена.');
  }
  await runActionForDevice(AQUARIUM_DEVICE_ID, activeSession.did, AQUARIUM_SPEC.actions.toggleLightMode, [], activeSession);
  return getAquariumStatus({ saveCache: true, session: activeSession });
}

export async function feedAquariumFish(measure = 1, { session } = {}) {
  const activeSession = session || (await getDeviceSession(AQUARIUM_DEVICE_ID));
  if (!activeSession || !activeSession.did) {
    throw new XiaomiError('NOT_CONFIGURED', 'Аквариум не подключён — сессия Xiaomi не загружена.');
  }
  const safeMeasure = clamp(measure, 1, 3, 1);
  // Official MIoT spec requires piid=5 (feeding-measure) as input argument to action 2/1.
  await runActionForDevice(
    AQUARIUM_DEVICE_ID,
    activeSession.did,
    AQUARIUM_SPEC.actions.feedFish,
    [{ piid: 5, value: safeMeasure }],
    activeSession,
  );
  let fresh;
  try {
    fresh = await getAquariumStatus({ saveCache: false, session: activeSession });
  } catch {
    const cached = (await getCachedDeviceSnapshot(AQUARIUM_DEVICE_ID)) || {};
    fresh = {
      ...cached,
      online: true,
      todayFeededNum: (Number(cached.todayFeededNum) || 0) + safeMeasure,
      updatedAt: Date.now(),
    };
  }
  await saveDeviceSnapshot(AQUARIUM_DEVICE_ID, fresh);
  return fresh;
}

export async function setAquariumSetting(key, value, opts) {
  const def = Object.hasOwn(AQUARIUM_SETTINGS, key) ? AQUARIUM_SETTINGS[key] : null;
  if (!def) {
    throw new XiaomiError('NOT_SUPPORTED', `Настройка «${key}» не поддерживается.`);
  }
  return setAquariumProp({ siid: def.siid, piid: def.piid }, Boolean(value), def.label, key, opts);
}

export async function resetAquariumFilter({ session } = {}) {
  const activeSession = session || (await getDeviceSession(AQUARIUM_DEVICE_ID));
  if (!activeSession || !activeSession.did) {
    throw new XiaomiError('NOT_CONFIGURED', 'Аквариум не подключён — сессия Xiaomi не загружена.');
  }
  await runActionForDevice(AQUARIUM_DEVICE_ID, activeSession.did, AQUARIUM_SPEC.actions.resetFilterLife, [], activeSession);
  return getAquariumStatus({ saveCache: true, session: activeSession });
}
