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

export const VALID_LIGHT_MODES = new Set([0, 1, 3, 4, 5, 6, 7, 8, 9]);
export const LIGHT_MODE_ORDER = [0, 1, 7, 3, 4, 5, 6, 8, 9];

export const FLOW_SPEED_MAP = {
  0: 'Низкая',
  1: 'Средняя',
  2: 'Высокая',
};

export const TEMP_STATUS_MAP = {
  0: 'Отключён',
  1: 'В норме',
  2: 'Ошибка',
};

// Extensible dictionary for exception-card bitmask (SIID 12 / PIID 1, uint32).
// Both bits confirmed via Mi Home on xiaomi.fishbowl.m200:
//   1  -> "灯照时间过长" (light on too long)
//   16 -> "滤材过期" (filter expired)
// Additional bits can be added as they are confirmed.
export const AQUARIUM_EXCEPTION_BITS = {
  1: { title: 'Свет горит слишком долго', hint: 'рекомендуется выключить, чтобы не росли водоросли' },
  16: { title: 'Фильтр просрочен', hint: 'замените фильтрующий элемент' },
};

export function extractActiveBits(mask) {
  const m = (Number(mask) || 0) >>> 0;
  const bits = [];
  for (let bitIdx = 0; bitIdx < 32; bitIdx += 1) {
    const bitVal = (1 << bitIdx) >>> 0;
    if ((m & bitVal) !== 0) {
      bits.push(bitVal);
    }
  }
  return bits;
}

export function decodeAquariumExceptions(mask, opts = {}) {
  const dictionary = opts.dictionary || AQUARIUM_EXCEPTION_BITS;
  const unsigned = (Number(mask) || 0) >>> 0;
  const bits = extractActiveBits(unsigned);
  let hasUnknown = false;
  let hasKnownFilterExpired = false;

  const items = bits.map((bit) => {
    if (Object.hasOwn(dictionary, bit)) {
      const def = dictionary[bit];
      if (bit === 16) hasKnownFilterExpired = true;
      return {
        bit,
        known: true,
        title: String(def.title || ''),
        hint: def.hint ? String(def.hint) : '',
      };
    }
    hasUnknown = true;
    return {
      bit,
      known: false,
      title: `Предупреждение Mi Home (бит ${bit})`,
      hint: 'проверьте Mi Home',
    };
  });

  // Sort known warnings before supplementary unknown bits.
  items.sort((a, b) => (a.known === b.known ? a.bit - b.bit : a.known ? -1 : 1));

  const filterHint =
    items.length > 0 &&
    hasUnknown &&
    !hasKnownFilterExpired &&
    Number.isFinite(opts.filterPct) &&
    opts.filterPct === 0
      ? 'Возможно связано с истёкшим фильтром (0%).'
      : null;

  return { mask: unsigned, bits, items, hasUnknown, filterHint };
}

export function formatAquariumExceptionLines(mask, opts = {}) {
  const decoded = decodeAquariumExceptions(mask, opts);
  if (decoded.items.length === 0) return [];

  const hasKnown = decoded.items.some((i) => i.known);
  const lines = [];

  if (hasKnown) {
    for (const item of decoded.items) {
      if (item.known) {
        lines.push(`⚠️ ${item.title}${item.hint ? ` — ${item.hint}` : ''}`);
      } else {
        lines.push(`ℹ️ Доп. предупреждение (бит ${item.bit})`);
      }
    }
  } else if (decoded.items.length === 1) {
    lines.push(`⚠️ Предупреждение Mi Home (бит ${decoded.items[0].bit})`);
  } else {
    lines.push(`⚠️ Предупреждения Mi Home (биты ${decoded.bits.join(', ')})`);
  }

  if (decoded.filterHint) {
    lines.push(`💡 ${decoded.filterHint}`);
  }
  return lines;
}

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
    if (isOfflineMiotCode(res[0].code)) {
      throw new XiaomiError('OFFLINE', `Аквариум не в сети (код ${res[0].code}).`, res[0].code);
    }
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
    if (optimisticKey === 'lightMode') fresh.lightModeLabel = LIGHT_MODE_MAP[value] || `Режим ${value}`;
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

export async function setAquariumLightMode(mode, opts) {
  const val = Number(mode);
  if (!Number.isInteger(val) || !VALID_LIGHT_MODES.has(val)) {
    throw new XiaomiError('INVALID_INPUT', 'Неизвестный режим света.');
  }
  return setAquariumProp(AQUARIUM_SPEC.props.lightMode, val, 'Режим света', 'lightMode', opts);
}

export async function setAquariumLightBrightness(brightness, opts) {
  const val = clamp(brightness, 1, 100, 100);
  return setAquariumProp(AQUARIUM_SPEC.props.lightBrightness, val, 'Яркость', 'lightBrightness', opts);
}

export async function setAquariumFlowSpeed(speed, opts) {
  const val = clamp(speed, 0, 2, 1);
  return setAquariumProp(AQUARIUM_SPEC.props.flowSpeed, val, 'Скорость перелива', 'flowSpeed', opts);
}

export async function setAquariumTempBounds(minTemp, maxTemp, { session } = {}) {
  const minVal = clamp(minTemp, 0, 40, 10);
  const maxVal = clamp(maxTemp, 0, 40, 30);
  if (minVal >= maxVal) {
    throw new XiaomiError('INVALID_INPUT', 'Нижний порог должен быть меньше верхнего.');
  }
  const activeSession = session || (await getDeviceSession(AQUARIUM_DEVICE_ID));
  if (!activeSession || !activeSession.did) {
    throw new XiaomiError('NOT_CONFIGURED', 'Аквариум не подключён — сессия Xiaomi не загружена.');
  }
  const res = await setPropsForDevice(
    AQUARIUM_DEVICE_ID,
    activeSession.did,
    [
      { siid: AQUARIUM_SPEC.props.tempWarnMin.siid, piid: AQUARIUM_SPEC.props.tempWarnMin.piid, value: minVal },
      { siid: AQUARIUM_SPEC.props.tempWarnMax.siid, piid: AQUARIUM_SPEC.props.tempWarnMax.piid, value: maxVal },
    ],
    activeSession,
  );
  for (const item of res || []) {
    if (item && item.code !== 0) {
      throw mapMiotCode(item.code, 'Не удалось изменить пороги температуры.');
    }
  }
  let fresh;
  try {
    fresh = await getAquariumStatus({ saveCache: false, session: activeSession });
  } catch {
    const cached = (await getCachedDeviceSnapshot(AQUARIUM_DEVICE_ID)) || {};
    fresh = { ...cached, online: true, errorCode: null, errorText: null, updatedAt: Date.now() };
  }
  if (fresh.online) {
    fresh.tempWarnMin = minVal;
    fresh.tempWarnMax = maxVal;
  }
  await saveDeviceSnapshot(AQUARIUM_DEVICE_ID, fresh);
  return fresh;
}

// Applies a batch of safe MIoT property changes in order; when turning light OFF,
// never writes lightMode or lightBrightness to avoid waking or altering stored settings.
export async function applyAquariumBatch(changes = {}, { session } = {}) {
  const activeSession = session || (await getDeviceSession(AQUARIUM_DEVICE_ID));
  if (!activeSession || !activeSession.did) {
    throw new XiaomiError('NOT_CONFIGURED', 'Аквариум не подключён — сессия Xiaomi не загружена.');
  }
  const props = [];
  const optimistic = {};

  if (changes.dnd !== undefined) {
    const v = Boolean(changes.dnd);
    props.push({ siid: AQUARIUM_SPEC.props.dnd.siid, piid: AQUARIUM_SPEC.props.dnd.piid, value: v });
    optimistic.dnd = v;
  }
  if (changes.waterPump !== undefined) {
    const v = Boolean(changes.waterPump);
    props.push({ siid: AQUARIUM_SPEC.props.waterPump.siid, piid: AQUARIUM_SPEC.props.waterPump.piid, value: v });
    optimistic.waterPump = v;
  }
  if (changes.pumpFlux !== undefined) {
    const v = clamp(changes.pumpFlux, 0, 1, 0);
    props.push({ siid: AQUARIUM_SPEC.props.pumpFlux.siid, piid: AQUARIUM_SPEC.props.pumpFlux.piid, value: v });
    optimistic.pumpFlux = v;
    optimistic.pumpFluxLabel = PUMP_FLUX_MAP[v] || 'Уровень 1';
  }
  if (changes.lightOn === false) {
    props.push({ siid: AQUARIUM_SPEC.props.lightOn.siid, piid: AQUARIUM_SPEC.props.lightOn.piid, value: false });
    optimistic.lightOn = false;
  } else {
    if (changes.lightOn === true) {
      props.push({ siid: AQUARIUM_SPEC.props.lightOn.siid, piid: AQUARIUM_SPEC.props.lightOn.piid, value: true });
      optimistic.lightOn = true;
    }
    if (changes.lightMode !== undefined && VALID_LIGHT_MODES.has(Number(changes.lightMode))) {
      const v = Number(changes.lightMode);
      props.push({ siid: AQUARIUM_SPEC.props.lightMode.siid, piid: AQUARIUM_SPEC.props.lightMode.piid, value: v });
      optimistic.lightMode = v;
      optimistic.lightModeLabel = LIGHT_MODE_MAP[v] || `Режим ${v}`;
    }
    if (changes.lightBrightness !== undefined) {
      const v = clamp(changes.lightBrightness, 1, 100, 100);
      props.push({ siid: AQUARIUM_SPEC.props.lightBrightness.siid, piid: AQUARIUM_SPEC.props.lightBrightness.piid, value: v });
      optimistic.lightBrightness = v;
    }
    if (changes.flowSpeed !== undefined) {
      const v = clamp(changes.flowSpeed, 0, 2, 1);
      props.push({ siid: AQUARIUM_SPEC.props.flowSpeed.siid, piid: AQUARIUM_SPEC.props.flowSpeed.piid, value: v });
      optimistic.flowSpeed = v;
    }
  }

  if (props.length === 0) {
    return getAquariumStatus({ saveCache: true, session: activeSession });
  }

  const PROP_TO_SNAP_KEY = {
    '10/1': 'dnd',
    '2/2': 'waterPump',
    '2/3': 'pumpFlux',
    '3/1': 'lightOn',
    '3/2': 'lightMode',
    '3/3': 'lightBrightness',
    '3/4': 'flowSpeed',
  };

  const res = await setPropsForDevice(AQUARIUM_DEVICE_ID, activeSession.did, props, activeSession);
  const resByKey = new Map();
  for (const item of res || []) {
    if (item && item.siid !== undefined && item.piid !== undefined) {
      resByKey.set(`${item.siid}/${item.piid}`, item);
    }
  }

  const failedProps = [];
  const batchErrors = [];
  for (const entry of props) {
    const item = resByKey.get(`${entry.siid}/${entry.piid}`);
    if (!item) {
      failedProps.push(entry);
      batchErrors.push(`${entry.siid}/${entry.piid}=missing`);
    } else if (item.code !== 0) {
      if (isOfflineMiotCode(item.code)) {
        throw new XiaomiError(
          'OFFLINE',
          `Аквариум не в сети (${entry.siid}/${entry.piid}, код ${item.code}).`,
          item.code,
        );
      }
      failedProps.push(entry);
      batchErrors.push(`${entry.siid}/${entry.piid}=${item.code}`);
    }
  }

  let fresh = null;
  if (failedProps.length > 0) {
    const stillFailed = [];
    for (const entry of failedProps) {
      const singleRes = await setPropsForDevice(AQUARIUM_DEVICE_ID, activeSession.did, [entry], activeSession);
      const item = Array.isArray(singleRes) ? singleRes[0] : null;
      const code = item ? item.code : -1;
      if (code !== 0) {
        if (isOfflineMiotCode(code)) {
          throw new XiaomiError(
            'OFFLINE',
            `Аквариум не в сети (${entry.siid}/${entry.piid}, код ${code}, batch: ${batchErrors.join(', ')}).`,
            code,
          );
        }
        stillFailed.push({ entry, code });
      }
    }

    if (stillFailed.length > 0) {
      try {
        fresh = await getAquariumStatus({ saveCache: false, session: activeSession });
      } catch {
        const bad = stillFailed[0];
        const mapped = mapMiotCode(bad.code);
        throw new XiaomiError(
          mapped.code,
          `Не удалось применить параметр ${bad.entry.siid}/${bad.entry.piid} (код ${bad.code}, batch: ${batchErrors.join(', ')}).`,
          bad.code,
        );
      }

      for (const bad of stillFailed) {
        const field = PROP_TO_SNAP_KEY[`${bad.entry.siid}/${bad.entry.piid}`];
        const alreadyMatches = fresh && fresh.online && field && fresh[field] === bad.entry.value;
        if (!alreadyMatches) {
          const mapped = mapMiotCode(bad.code);
          throw new XiaomiError(
            mapped.code,
            `Не удалось применить параметр ${bad.entry.siid}/${bad.entry.piid} (код ${bad.code}, batch: ${batchErrors.join(', ')}).`,
            bad.code,
          );
        }
      }
    }
  }

  if (!fresh) {
    try {
      fresh = await getAquariumStatus({ saveCache: false, session: activeSession });
    } catch {
      const cached = (await getCachedDeviceSnapshot(AQUARIUM_DEVICE_ID)) || {};
      fresh = { ...cached, online: true, errorCode: null, errorText: null, updatedAt: Date.now() };
    }
  }
  if (fresh.online) {
    Object.assign(fresh, optimistic);
  }
  await saveDeviceSnapshot(AQUARIUM_DEVICE_ID, fresh);
  return fresh;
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
