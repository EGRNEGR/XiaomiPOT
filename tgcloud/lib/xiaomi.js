// Xiaomi MIoT Cloud client for xiaomi.health_pot.p1pro (Mijia Smart Multifunctional Kettle 2 Pro).
// Official spec: urn:miot-spec-v2:device:health-pot:0000A051:xiaomi-p1pro:1

import { fetch, kv } from 'sdk';
import {
  base64Decode,
  base64Encode,
  concatBytes,
  randomBytes,
  rc4Drop1024,
  sha1,
  sha256,
  utf8Decode,
  utf8Encode,
} from './crypto.js';

export const XIAOMI_SESSION_KEY = 'xiaomi:session';
export const KETTLE_SNAPSHOT_KEY = 'kettle:snapshot';
export const XIAOMI_REFRESH_COOLDOWN_KEY = 'xiaomi:refresh_blocked';
export const REFRESH_COOLDOWN_SECONDS = 21600; // 6 hours
export const DEVICE_IDS = ['kettle', 'vacuum', 'aquarium'];

const ALLOWED_REGIONS = new Set(['cn', 'de', 'i2', 'ru', 'sg', 'us']);
const XIAOMI_HTTPS_RE = /^https:\/\/([a-z0-9-]+\.)*(mi\.com|xiaomi\.com)(:\d+)?(\/|\?|$)/i;

export function sessionKeyFor(deviceId = 'kettle') {
  return `xiaomi:session:${deviceId}`;
}

export function snapshotKeyFor(deviceId = 'kettle') {
  return deviceId === 'kettle' ? KETTLE_SNAPSHOT_KEY : `device:snapshot:${deviceId}`;
}

export function refreshCooldownKeyFor(deviceId = 'kettle') {
  return `xiaomi:refresh_blocked:${deviceId}`;
}

export async function isRefreshBlocked(deviceId = 'kettle') {
  const keys = deviceId === 'kettle'
    ? [refreshCooldownKeyFor('kettle'), XIAOMI_REFRESH_COOLDOWN_KEY]
    : [refreshCooldownKeyFor(deviceId)];
  const vals = await kv.getMany(keys, { consistent: true });
  return vals.some(Boolean);
}

export function isWritableSetting(key) {
  return Object.hasOwn(WRITABLE_SETTINGS, key);
}

export async function blockRefreshCooldown(reason, deviceId = 'kettle') {
  await kv.set(
    refreshCooldownKeyFor(deviceId),
    { at: Date.now(), reason: String(reason || 'failed').slice(0, 64) },
    { ttl: REFRESH_COOLDOWN_SECONDS },
  );
}

export async function clearRefreshCooldown(deviceId = 'kettle') {
  await kv.delete(refreshCooldownKeyFor(deviceId));
  if (deviceId === 'kettle') {
    await kv.delete(XIAOMI_REFRESH_COOLDOWN_KEY);
  }
}

export async function getDeviceSession(deviceId = 'kettle') {
  const keyed = await kv.get(sessionKeyFor(deviceId));
  if (keyed && typeof keyed === 'object') return keyed;
  if (deviceId === 'kettle') {
    const legacy = await kv.get(XIAOMI_SESSION_KEY);
    if (legacy && typeof legacy === 'object') {
      // Lazy migration keeps legacy key intact for rollback safety.
      await kv.set(sessionKeyFor('kettle'), legacy);
      return legacy;
    }
  }
  return null;
}

export async function getConnectedDeviceIds() {
  const [kettleKeyed, vacuumKeyed, aquariumKeyed, legacyKettle] = await kv.getMany([
    sessionKeyFor('kettle'),
    sessionKeyFor('vacuum'),
    sessionKeyFor('aquarium'),
    XIAOMI_SESSION_KEY,
  ]);
  const out = [];
  if ((kettleKeyed && kettleKeyed.did) || (legacyKettle && legacyKettle.did)) out.push('kettle');
  if (vacuumKeyed && vacuumKeyed.did) out.push('vacuum');
  if (aquariumKeyed && aquariumKeyed.did) out.push('aquarium');
  return out;
}

export async function getCachedDeviceSnapshot(deviceId = 'kettle') {
  return kv.get(snapshotKeyFor(deviceId));
}

export async function saveDeviceSnapshot(deviceId, snapshot) {
  await kv.set(snapshotKeyFor(deviceId), snapshot);
  return snapshot;
}

export const SPEC = {
  model: 'xiaomi.health_pot.p1pro',
  urn: 'urn:miot-spec-v2:device:health-pot:0000A051:xiaomi-p1pro:1',
  props: {
    status: { siid: 2, piid: 1 },
    fault: { siid: 2, piid: 2 },
    cookMode: { siid: 2, piid: 3 },
    leftTime: { siid: 2, piid: 4 },
    autoKeepWarm: { siid: 2, piid: 5 },
    keepWarmTime: { siid: 2, piid: 6 },
    keepWarmTemp: { siid: 2, piid: 7 },
    waterMode: { siid: 2, piid: 8 },
    teaBasketStatus: { siid: 2, piid: 9 },
    recipeId: { siid: 2, piid: 10 },
    recipeCommand: { siid: 2, piid: 11 },
    reservationLeftTime: { siid: 2, piid: 12 },
    temperature: { siid: 2, piid: 13 },
    potLiftMemory: { siid: 2, piid: 14 },
    alarm: { siid: 3, piid: 1 },
    soakingTime: { siid: 4, piid: 1 },
    soakingTemp: { siid: 4, piid: 2 },
    autoOffScreen: { siid: 4, piid: 3 },
    additionalFeed: { siid: 4, piid: 8 },
    remoteControllable: { siid: 5, piid: 1 },
  },
  actions: {
    startCook: { siid: 2, aiid: 1 },
    cancelCooking: { siid: 2, aiid: 2 },
    switchTeaBasket: { siid: 4, aiid: 1 },
  },
  ranges: {
    soakingTime: [1, 25],
    soakingTemp: [1, 100],
    keepWarmTime: [1, 1440],
    keepWarmTemp: [40, 90],
    reservationLeftTime: [0, 1440],
  },
};

export const STATUS_MAP = {
  1: 'Ожидание',
  2: 'Нагрев и заваривание',
  3: 'Отложенный старт',
  4: 'Подогрев',
};

export const FAULT_MAP = {
  0: 'Без ошибок',
  1: 'Ошибка датчика температуры',
  2: 'Нет воды или сухой нагрев',
  3: 'Чайник снят с базы',
};

export const WATER_MODES = {
  0: 'Чистая вода',
  1: 'С кипячением',
};

export const BASKET_STATUS = {
  0: 'Поднят',
  1: 'Опущен',
};

export const COOK_MODES = {
  1: { id: 1, name: 'Кипячение воды', emoji: '💧', soakingTemp: 100, soakingTime: 1, waterMode: 1, keepWarmTemp: 65, keepWarmTime: 120, autoKeepWarm: false, tunableSoak: false },
  2: { id: 2, name: 'Зелёный чай', emoji: '🍵', soakingTemp: 85, soakingTime: 3, waterMode: 1, keepWarmTemp: 60, keepWarmTime: 120, autoKeepWarm: true, tunableSoak: true },
  3: { id: 3, name: 'Чёрный чай', emoji: '☕', soakingTemp: 95, soakingTime: 3, waterMode: 1, keepWarmTemp: 65, keepWarmTime: 120, autoKeepWarm: true, tunableSoak: true },
  4: { id: 4, name: 'Пуэр', emoji: '🫖', soakingTemp: 98, soakingTime: 5, waterMode: 1, keepWarmTemp: 75, keepWarmTime: 120, autoKeepWarm: true, tunableSoak: true },
  5: { id: 5, name: 'Фруктовый чай', emoji: '🍎', soakingTemp: 90, soakingTime: 8, waterMode: 1, keepWarmTemp: 60, keepWarmTime: 120, autoKeepWarm: true, tunableSoak: true },
  6: { id: 6, name: 'Цветочный чай', emoji: '🌸', soakingTemp: 85, soakingTime: 5, waterMode: 1, keepWarmTemp: 60, keepWarmTime: 120, autoKeepWarm: true, tunableSoak: true },
  7: { id: 7, name: 'Подогрев', emoji: '♨️', soakingTemp: 65, soakingTime: 1, waterMode: 0, keepWarmTemp: 65, keepWarmTime: 120, autoKeepWarm: true, tunableSoak: false },
  8: { id: 8, name: 'Свой режим', emoji: '🧪', soakingTemp: 90, soakingTime: 5, waterMode: 1, keepWarmTemp: 65, keepWarmTime: 120, autoKeepWarm: true, tunableSoak: true },
};

const WRITABLE_SETTINGS = {
  alarm: { ...SPEC.props.alarm, label: 'Звук' },
  potLiftMemory: { ...SPEC.props.potLiftMemory, label: 'Память при снятии' },
  autoOffScreen: { ...SPEC.props.autoOffScreen, label: 'Автовыключение экрана' },
  additionalFeed: { ...SPEC.props.additionalFeed, label: 'Напоминание о добавках' },
};

const OFFLINE_CODES = new Set([
  -704042011,
  -704030013,
  -704010000,
  -704220025,
  -704083036,
]);

export class XiaomiError extends Error {
  constructor(code, message, rawCode = null) {
    super(message);
    this.name = 'XiaomiError';
    this.code = code;
    this.rawCode = rawCode;
  }
}

export function clamp(value, min, max, fallback) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.max(min, Math.min(max, Math.round(num)));
}

export function getApiBase(region = 'cn') {
  const r = String(region || 'cn').trim().toLowerCase();
  if (!ALLOWED_REGIONS.has(r)) {
    throw new XiaomiError('INVALID_REGION', `Недопустимый регион Xiaomi: ${r}`);
  }
  return r === 'cn' ? 'https://api.io.mi.com/app' : `https://${r}.api.io.mi.com/app`;
}

export function generateNonce(nowMs = Date.now()) {
  const rand = randomBytes(8);
  const minCount = Math.floor(nowMs / 60000);
  const timeBytes = new Uint8Array([
    (minCount >>> 24) & 0xff,
    (minCount >>> 16) & 0xff,
    (minCount >>> 8) & 0xff,
    minCount & 0xff,
  ]);
  return base64Encode(concatBytes(rand, timeBytes));
}

export function signedNonce(ssecurity, nonce) {
  const hash = sha256(concatBytes(base64Decode(ssecurity), base64Decode(nonce)));
  return base64Encode(hash);
}

export function generateEncSignature(apiPath, method, signedNonceB64, orderedEntries) {
  const normalizedPath = apiPath.startsWith('/app/') ? apiPath.slice(4) : apiPath;
  const parts = [String(method).toUpperCase(), normalizedPath];
  for (const [k, v] of orderedEntries) {
    parts.push(`${k}=${v}`);
  }
  parts.push(signedNonceB64);
  return base64Encode(sha1(utf8Encode(parts.join('&'))));
}

export function encryptRc4(signedNonceB64, plaintextStr) {
  const key = base64Decode(signedNonceB64);
  const encrypted = rc4Drop1024(key, utf8Encode(plaintextStr));
  return base64Encode(encrypted);
}

export function decryptRc4(signedNonceB64, base64Cipher) {
  const key = base64Decode(signedNonceB64);
  const decrypted = rc4Drop1024(key, base64Decode(base64Cipher));
  return utf8Decode(decrypted);
}

export function generateEncParams(apiPath, method, ssecurity, nonce, dataString) {
  const sNonce = signedNonce(ssecurity, nonce);
  const rc4Hash = generateEncSignature(apiPath, method, sNonce, [['data', dataString]]);
  const encData = encryptRc4(sNonce, dataString);
  const encHash = encryptRc4(sNonce, rc4Hash);
  const signature = generateEncSignature(apiPath, method, sNonce, [
    ['data', encData],
    ['rc4_hash__', encHash],
  ]);
  return {
    data: encData,
    rc4_hash__: encHash,
    signature,
    ssecurity,
    _nonce: nonce,
  };
}

function parseXiaomiJsonPrefix(text) {
  const cleaned = String(text).replace(/^&&&START&&&/, '');
  return JSON.parse(cleaned);
}

function extractCookieValue(headers, cookieName) {
  if (!headers) return null;
  const values = [];
  if (typeof headers.get === 'function') {
    const direct = headers.get('set-cookie');
    if (direct) values.push(direct);
  }
  if (typeof headers.entries === 'function') {
    for (const [k, v] of headers.entries()) {
      if (String(k).toLowerCase() === 'set-cookie' && v) {
        values.push(v);
      }
    }
  }
  const needle = `${cookieName}=`;
  for (const raw of values) {
    const parts = String(raw).split(/,(?=\s*[^;=]+=[^;]*)/);
    for (const part of parts) {
      const idx = part.indexOf(needle);
      if (idx === -1) continue;
      const after = part.slice(idx + needle.length);
      const end = after.indexOf(';');
      const token = (end === -1 ? after : after.slice(0, end)).trim();
      if (token) return token;
    }
  }
  return null;
}

function isAuthErrorPayload(payload) {
  if (!payload || typeof payload !== 'object') return false;
  if (payload.code === 401) return true;
  const msg = String(payload.message || payload.desc || '').toLowerCase();
  return (
    msg.includes('invalid token') ||
    msg.includes('auth failed') ||
    msg.includes('unauthorized') ||
    msg.includes('servicetoken') ||
    msg.includes('service token')
  );
}

function mapMiotCodeToError(code, fallbackMessage) {
  if (OFFLINE_CODES.has(code)) {
    return new XiaomiError('OFFLINE', 'Чайник не в сети — проверьте питание и Wi-Fi.', code);
  }
  if (code === -704040003) {
    return new XiaomiError('NOT_SUPPORTED', 'Параметр не поддерживается текущей прошивкой.', code);
  }
  if (code === -704053036 || code === -704040001) {
    return new XiaomiError('BUSY', 'Команда сейчас недоступна в текущем состоянии чайника.', code);
  }
  return new XiaomiError('MIOT_ERROR', fallbackMessage || `Ошибка чайника (код ${code}).`, code);
}

export async function refreshSession(session, { deviceId = 'kettle' } = {}) {
  if (await isRefreshBlocked(deviceId)) {
    throw new XiaomiError(
      'SESSION_EXPIRED',
      'Сессия Xiaomi истекла — повторные попытки приостановлены, обновите вход через экстрактор.',
    );
  }
  if (!session || !session.userId || !session.passToken) {
    await blockRefreshCooldown('missing_pass_token', deviceId);
    throw new XiaomiError(
      'SESSION_EXPIRED',
      'Сессия Xiaomi истекла — обновите вход через локальный экстрактор.',
    );
  }
  const ua = session.userAgent || 'APP/com.xiaomi.mihome APPV/10.5.201';
  let loginRes;
  try {
    loginRes = await fetch('https://account.xiaomi.com/pass/serviceLogin?sid=xiaomiio&_json=true', {
      method: 'GET',
      headers: {
        'User-Agent': ua,
        Cookie: `userId=${session.userId}; passToken=${session.passToken}`,
      },
    });
  } catch {
    throw new XiaomiError('NETWORK_ERROR', 'Нет связи с облаком Xiaomi.');
  }
  if (!loginRes.ok) {
    await blockRefreshCooldown(`login_http_${loginRes.status}`, deviceId);
    throw new XiaomiError(
      'SESSION_EXPIRED',
      'Не удалось обновить сессию Xiaomi — повторите вход через экстрактор.',
      loginRes.status,
    );
  }
  const loginText = await loginRes.text();
  let loginJson;
  try {
    loginJson = parseXiaomiJsonPrefix(loginText);
  } catch {
    await blockRefreshCooldown('login_parse_error', deviceId);
    throw new XiaomiError('SESSION_EXPIRED', 'Некорректный ответ авторизации Xiaomi.');
  }
  if (!loginJson.ssecurity || !loginJson.location) {
    await blockRefreshCooldown(`login_code_${loginJson.code ?? 'none'}`, deviceId);
    throw new XiaomiError(
      'SESSION_EXPIRED',
      'Сессия Xiaomi истекла — обновите вход через локальный экстрактор.',
      loginJson.code ?? null,
    );
  }
  if (!XIAOMI_HTTPS_RE.test(String(loginJson.location))) {
    await blockRefreshCooldown('invalid_location_url', deviceId);
    throw new XiaomiError('SESSION_EXPIRED', 'Недопустимый redirect URL авторизации Xiaomi.');
  }

  let stsRes;
  try {
    stsRes = await fetch(loginJson.location, {
      method: 'GET',
      headers: { 'User-Agent': ua },
    });
  } catch {
    throw new XiaomiError('NETWORK_ERROR', 'Нет связи с облаком Xiaomi.');
  }
  if (!stsRes.ok) {
    await blockRefreshCooldown(`sts_http_${stsRes.status}`, deviceId);
    throw new XiaomiError(
      'SESSION_EXPIRED',
      'Не удалось получить новый serviceToken Xiaomi.',
      stsRes.status,
    );
  }
  const newServiceToken = extractCookieValue(stsRes.headers, 'serviceToken');
  if (!newServiceToken) {
    await blockRefreshCooldown('missing_service_token', deviceId);
    throw new XiaomiError('SESSION_EXPIRED', 'Xiaomi не вернул serviceToken при обновлении.');
  }

  const updated = {
    ...session,
    ssecurity: loginJson.ssecurity,
    serviceToken: newServiceToken,
    passToken: loginJson.passToken || session.passToken,
    cUserId: loginJson.cUserId || session.cUserId || null,
    updatedAt: Date.now(),
  };
  await kv.set(sessionKeyFor(deviceId), updated);
  if (deviceId === 'kettle') {
    await kv.set(XIAOMI_SESSION_KEY, updated);
  }
  await clearRefreshCooldown(deviceId);
  return updated;
}

export async function getSession() {
  return getDeviceSession('kettle');
}

export async function callMiot(apiPath, payloadObj, opts = {}) {
  const deviceId = opts.deviceId || 'kettle';
  const session = opts.session || (await getDeviceSession(deviceId));
  if (!session || !session.ssecurity || !session.serviceToken || !session.userId || !session.did) {
    throw new XiaomiError(
      'NOT_CONFIGURED',
      'Устройство не подключено — сессия Xiaomi ещё не загружена.',
    );
  }

  const doRequest = async (sess) => {
    const nonce = opts.nonce || generateNonce(opts.nowMs);
    const dataString = JSON.stringify(payloadObj);
    const fields = generateEncParams(apiPath, 'POST', sess.ssecurity, nonce, dataString);
    const url = `${getApiBase(sess.region)}${apiPath}`;
    let res;
    try {
      res = await fetch(url, {
        method: 'POST',
        headers: {
          'Accept-Encoding': 'identity',
          'User-Agent': sess.userAgent || 'APP/com.xiaomi.mihome APPV/10.5.201',
          'x-xiaomi-protocal-flag-cli': 'PROTOCAL-HTTP2',
          'MIOT-ENCRYPT-ALGORITHM': 'ENCRYPT-RC4',
          Cookie:
            `userId=${sess.userId}; yetAnotherServiceToken=${sess.serviceToken}; ` +
            `serviceToken=${sess.serviceToken}; locale=ru_RU; timezone=GMT+03:00; ` +
            'is_daylight=0; dst_offset=0; channel=MI_APP_STORE',
        },
        body: fetch.body.form(fields),
      });
    } catch {
      throw new XiaomiError('NETWORK_ERROR', 'Нет связи с облаком Xiaomi.');
    }

    if (res.status === 401) {
      return { authExpired: true, status: 401, payload: null };
    }
    if (!res.ok) {
      throw new XiaomiError('HTTP_ERROR', `Ошибка облака Xiaomi (HTTP ${res.status}).`, res.status);
    }
    const rawText = await res.text();
    const sNonce = signedNonce(sess.ssecurity, nonce);
    let parsed;
    try {
      const decrypted = decryptRc4(sNonce, rawText.trim());
      parsed = JSON.parse(decrypted);
    } catch {
      try {
        parsed = JSON.parse(rawText);
      } catch {
        throw new XiaomiError('DECRYPT_ERROR', 'Не удалось расшифровать ответ облака Xiaomi.');
      }
    }
    if (isAuthErrorPayload(parsed)) {
      return { authExpired: true, status: res.status, payload: parsed };
    }
    return { authExpired: false, status: res.status, payload: parsed };
  };

  let attempt = await doRequest(session);
  if (attempt.authExpired && !opts.noRefresh) {
    const refreshed = await refreshSession(session, { deviceId });
    attempt = await doRequest(refreshed);
  }
  if (attempt.authExpired) {
    throw new XiaomiError(
      'SESSION_EXPIRED',
      'Сессия Xiaomi истекла — обновите вход через локальный экстрактор.',
      attempt.payload?.code ?? 401,
    );
  }
  return attempt.payload;
}

const STATUS_PROP_ENTRIES = Object.entries(SPEC.props).filter(
  ([key]) => key !== 'recipeId' && key !== 'recipeCommand',
);

export function mapPropsToSnapshot(items, nowMs = Date.now()) {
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
      if (OFFLINE_CODES.has(item.code)) offlineHit = true;
    }
  }

  if (okCount === 0 || offlineHit) {
    return {
      online: false,
      errorCode: 'OFFLINE',
      errorText: 'Чайник не в сети',
      rawCode: firstErrorCode,
      updatedAt: nowMs,
    };
  }

  const get = (propName, fallback = null) => {
    const def = SPEC.props[propName];
    const k = `${def.siid}/${def.piid}`;
    return byId.has(k) ? byId.get(k) : fallback;
  };

  const status = get('status', 1);
  const fault = get('fault', 0);
  const cookMode = get('cookMode', 1);
  const waterMode = get('waterMode', 1);
  const teaBasketStatus = get('teaBasketStatus', 0);
  const remoteControllable = get('remoteControllable', true);

  return {
    online: true,
    errorCode: null,
    errorText: null,
    status,
    hasStatus: byId.has(`${SPEC.props.status.siid}/${SPEC.props.status.piid}`),
    statusLabel: STATUS_MAP[status] || 'Неизвестно',
    fault,
    hasFault: byId.has(`${SPEC.props.fault.siid}/${SPEC.props.fault.piid}`),
    faultLabel: FAULT_MAP[fault] || (fault ? `Код ${fault}` : 'Без ошибок'),
    cookMode,
    cookModeLabel: COOK_MODES[cookMode]?.name || `Режим ${cookMode}`,
    leftTime: Number(get('leftTime', 0)) || 0,
    autoKeepWarm: Boolean(get('autoKeepWarm', false)),
    keepWarmTime: Number(get('keepWarmTime', 120)) || 120,
    keepWarmTemp: Number(get('keepWarmTemp', 65)) || 65,
    waterMode,
    waterModeLabel: WATER_MODES[waterMode] || 'С кипячением',
    teaBasketStatus,
    teaBasketLabel: BASKET_STATUS[teaBasketStatus] || 'Неизвестно',
    reservationLeftTime: Number(get('reservationLeftTime', 0)) || 0,
    temperature: Number(get('temperature', 0)),
    potLiftMemory: Boolean(get('potLiftMemory', false)),
    alarm: Boolean(get('alarm', true)),
    soakingTime: Number(get('soakingTime', 3)) || 3,
    soakingTemp: Number(get('soakingTemp', 95)) || 95,
    autoOffScreen: Boolean(get('autoOffScreen', false)),
    additionalFeed: Boolean(get('additionalFeed', false)),
    remoteControllable: remoteControllable !== false,
    hasRemoteControllable: byId.has(`${SPEC.props.remoteControllable.siid}/${SPEC.props.remoteControllable.piid}`),
    updatedAt: nowMs,
  };
}

export function isOfflineMiotCode(code) {
  return OFFLINE_CODES.has(code);
}

export function mapMiotCode(code, fallbackMessage) {
  return mapMiotCodeToError(code, fallbackMessage);
}

export async function callMiotForDevice(deviceId, apiPath, payloadObj, opts = {}) {
  return callMiot(apiPath, payloadObj, { ...opts, deviceId });
}

export async function setPropsForDevice(deviceId, did, entries, session) {
  if (!entries.length) return [];
  const params = entries.map((e) => ({
    did: String(did),
    siid: e.siid,
    piid: e.piid,
    value: e.value,
  }));
  const res = await callMiotForDevice(deviceId, '/miotspec/prop/set', { params }, { session });
  if (res.code !== 0 && !Array.isArray(res.result)) {
    throw mapMiotCodeToError(res.code, 'Ошибка изменения параметра устройства.');
  }
  return res.result || [];
}

export async function runActionForDevice(deviceId, did, actionDef, args = [], session) {
  const res = await callMiotForDevice(
    deviceId,
    '/miotspec/action',
    {
      params: {
        did: String(did),
        siid: actionDef.siid,
        aiid: actionDef.aiid,
        in: args,
      },
    },
    { session },
  );
  if (res.code !== 0) {
    throw mapMiotCodeToError(res.code, 'Ошибка выполнения команды.');
  }
  const innerCode = res.result?.code;
  if (innerCode !== undefined && innerCode !== 0) {
    throw mapMiotCodeToError(innerCode, 'Устройство отклонило команду.');
  }
  return res.result;
}

export async function getKettleStatus({ saveCache = true, nowMs = Date.now(), session } = {}) {
  const activeSession = session || (await getDeviceSession('kettle'));
  if (!activeSession || !activeSession.did) {
    throw new XiaomiError('NOT_CONFIGURED', 'Чайник не подключён — сессия Xiaomi не загружена.');
  }
  const params = STATUS_PROP_ENTRIES.map(([, def]) => ({
    did: String(activeSession.did),
    siid: def.siid,
    piid: def.piid,
  }));

  try {
    const res = await callMiot('/miotspec/prop/get', { params }, { deviceId: 'kettle', session: activeSession, nowMs });
    if (res.code !== 0 && !Array.isArray(res.result)) {
      throw mapMiotCodeToError(res.code, res.message);
    }
    const snapshot = mapPropsToSnapshot(res.result || [], nowMs);
    if (saveCache) {
      await kv.set(KETTLE_SNAPSHOT_KEY, snapshot);
    }
    return snapshot;
  } catch (err) {
    if (err instanceof XiaomiError && saveCache) {
      const offlineSnap = {
        online: false,
        errorCode: err.code,
        errorText: err.message,
        updatedAt: nowMs,
      };
      await kv.set(KETTLE_SNAPSHOT_KEY, offlineSnap);
    }
    throw err;
  }
}

export async function getCachedSnapshot() {
  return kv.get(KETTLE_SNAPSHOT_KEY);
}

async function setPropsBestEffort(did, entries, session) {
  if (!entries.length) return [];
  const params = entries.map((e) => ({
    did: String(did),
    siid: e.siid,
    piid: e.piid,
    value: e.value,
  }));
  const res = await callMiot('/miotspec/prop/set', { params }, { session });
  if (res.code !== 0 && !Array.isArray(res.result)) {
    throw mapMiotCodeToError(res.code, res.message);
  }
  return res.result || [];
}

async function runAction(did, actionDef, args = [], session) {
  const res = await callMiot(
    '/miotspec/action',
    {
      params: {
        did: String(did),
        siid: actionDef.siid,
        aiid: actionDef.aiid,
        in: args,
      },
    },
    { session },
  );
  if (res.code !== 0) {
    throw mapMiotCodeToError(res.code, res.message);
  }
  const innerCode = res.result?.code;
  if (innerCode !== undefined && innerCode !== 0) {
    throw mapMiotCodeToError(innerCode, 'Чайник отклонил команду.');
  }
  return res.result;
}

export async function startBrew(rawParams = {}, { session } = {}) {
  const activeSession = session || (await getSession());
  if (!activeSession || !activeSession.did) {
    throw new XiaomiError('NOT_CONFIGURED', 'Чайник не подключён — сессия Xiaomi не загружена.');
  }

  const preStatus = await getKettleStatus({ saveCache: true, session: activeSession });
  if (!preStatus.online) {
    throw new XiaomiError('OFFLINE', 'Чайник не в сети — запуск отменён.');
  }
  if (preStatus.fault && preStatus.fault !== 0) {
    throw new XiaomiError('DEVICE_FAULT', `Нельзя запустить: ${preStatus.faultLabel}.`);
  }
  if (preStatus.remoteControllable === false) {
    throw new XiaomiError('REMOTE_LOCKED', 'Удалённое управление отключено на чайнике.');
  }
  if (preStatus.hasFault === false || preStatus.hasStatus === false || preStatus.hasRemoteControllable === false) {
    throw new XiaomiError('STATE_UNKNOWN', 'Не удалось проверить датчики безопасности чайника — запуск отменён.');
  }
  if (rawParams.requireIdle && preStatus.status !== 1) {
    throw new XiaomiError('BUSY', `Чайник уже занят (${preStatus.statusLabel}) — автозапуск пропущен.`);
  }

  const cookMode = clamp(rawParams.cookMode, 1, 8, 3);
  const modeDefaults = COOK_MODES[cookMode] || COOK_MODES[3];
  const autoKeepWarm =
    rawParams.autoKeepWarm !== undefined ? Boolean(rawParams.autoKeepWarm) : modeDefaults.autoKeepWarm;
  const keepWarmTime = clamp(rawParams.keepWarmTime, 1, 1440, modeDefaults.keepWarmTime);
  const keepWarmTemp = clamp(rawParams.keepWarmTemp, 40, 90, modeDefaults.keepWarmTemp);
  const waterMode = clamp(rawParams.waterMode, 0, 1, modeDefaults.waterMode);
  const soakingTemp = clamp(rawParams.soakingTemp, 1, 100, modeDefaults.soakingTemp);
  const soakingTime = clamp(rawParams.soakingTime, 1, 25, modeDefaults.soakingTime);
  const reservationMinutes = clamp(rawParams.reservationMinutes, 0, 1440, 0);

  // Step 1: set cook-mode first so firmware loads mode defaults.
  const modeRes = await setPropsBestEffort(
    activeSession.did,
    [{ ...SPEC.props.cookMode, value: cookMode }],
    activeSession,
  );
  if (modeRes[0] && modeRes[0].code !== 0) {
    throw mapMiotCodeToError(modeRes[0].code, 'Не удалось выбрать режим приготовления.');
  }

  // Step 2: apply tuning properties for the selected mode (non-fatal per-item firmware quirks).
  const tuning = [
    { ...SPEC.props.autoKeepWarm, value: autoKeepWarm },
    { ...SPEC.props.reservationLeftTime, value: reservationMinutes },
  ];
  if (autoKeepWarm || cookMode === 7) {
    tuning.push({ ...SPEC.props.keepWarmTime, value: keepWarmTime });
    tuning.push({ ...SPEC.props.keepWarmTemp, value: keepWarmTemp });
  }
  if (modeDefaults.tunableSoak) {
    tuning.push({ ...SPEC.props.waterMode, value: waterMode });
    tuning.push({ ...SPEC.props.soakingTemp, value: soakingTemp });
    tuning.push({ ...SPEC.props.soakingTime, value: soakingTime });
  } else if (cookMode === 1) {
    tuning.push({ ...SPEC.props.waterMode, value: 1 });
  } else if (cookMode === 7) {
    tuning.push({ ...SPEC.props.waterMode, value: 0 });
  }

  const tuningRes = await setPropsBestEffort(activeSession.did, tuning, activeSession);
  if (reservationMinutes > 0) {
    const resItem = tuningRes.find(
      (r) => r && r.siid === SPEC.props.reservationLeftTime.siid && r.piid === SPEC.props.reservationLeftTime.piid,
    );
    if (!resItem || resItem.code !== 0) {
      throw mapMiotCodeToError(resItem?.code ?? -1, 'Не удалось установить отложенный старт — запуск отменён.');
    }
  }

  // Step 3: trigger start-cook action.
  await runAction(activeSession.did, SPEC.actions.startCook, [], activeSession);

  let fresh;
  try {
    fresh = await getKettleStatus({ saveCache: false, session: activeSession });
  } catch {
    fresh = { ...preStatus, status: 1, updatedAt: Date.now() };
  }
  // Compensate brief Xiaomi Cloud propagation lag so UI switches to Stop immediately.
  if (fresh.online && fresh.status === 1) {
    const optimisticStatus = reservationMinutes > 0 ? 3 : cookMode === 7 ? 4 : 2;
    fresh.status = optimisticStatus;
    fresh.statusLabel = STATUS_MAP[optimisticStatus];
    fresh.cookMode = cookMode;
    fresh.cookModeLabel = modeDefaults.name;
    fresh.autoKeepWarm = autoKeepWarm;
    fresh.keepWarmTime = keepWarmTime;
    fresh.keepWarmTemp = keepWarmTemp;
    fresh.waterMode = waterMode;
    fresh.soakingTemp = soakingTemp;
    fresh.soakingTime = soakingTime;
    if (reservationMinutes > 0) {
      fresh.reservationLeftTime = reservationMinutes;
    }
  }
  await kv.set(KETTLE_SNAPSHOT_KEY, fresh);
  return fresh;
}

export async function reheatTea({ keepWarmTemp = 65, keepWarmTime = 120 } = {}, opts = {}) {
  return startBrew(
    {
      cookMode: 7,
      waterMode: 0,
      autoKeepWarm: true,
      keepWarmTemp,
      keepWarmTime,
      reservationMinutes: 0,
    },
    opts,
  );
}

export async function stopKettle({ session } = {}) {
  const activeSession = session || (await getSession());
  if (!activeSession || !activeSession.did) {
    throw new XiaomiError('NOT_CONFIGURED', 'Чайник не подключён — сессия Xiaomi не загружена.');
  }
  await runAction(activeSession.did, SPEC.actions.cancelCooking, [], activeSession);
  let fresh;
  try {
    fresh = await getKettleStatus({ saveCache: false, session: activeSession });
  } catch {
    const cached = (await getCachedSnapshot()) || {};
    fresh = {
      ...cached,
      online: true,
      errorCode: null,
      errorText: null,
      status: 1,
      statusLabel: STATUS_MAP[1],
      leftTime: 0,
      reservationLeftTime: 0,
      updatedAt: Date.now(),
    };
  }
  // Compensate brief Xiaomi Cloud propagation lag so UI switches to Quick Start immediately.
  if (fresh.online && fresh.status !== 1) {
    fresh.status = 1;
    fresh.statusLabel = STATUS_MAP[1];
    fresh.leftTime = 0;
    fresh.reservationLeftTime = 0;
  }
  await kv.set(KETTLE_SNAPSHOT_KEY, fresh);
  return fresh;
}

export async function switchTeaBasket({ session } = {}) {
  const activeSession = session || (await getSession());
  if (!activeSession || !activeSession.did) {
    throw new XiaomiError('NOT_CONFIGURED', 'Чайник не подключён — сессия Xiaomi не загружена.');
  }
  const prevSnap = await getCachedSnapshot();
  const prevBasket = prevSnap?.teaBasketStatus;
  await runAction(activeSession.did, SPEC.actions.switchTeaBasket, [], activeSession);
  let fresh;
  try {
    fresh = await getKettleStatus({ saveCache: false, session: activeSession });
  } catch {
    const toggled = prevBasket === 1 ? 0 : 1;
    fresh = {
      ...(prevSnap || {}),
      online: true,
      errorCode: null,
      errorText: null,
      teaBasketStatus: toggled,
      teaBasketLabel: BASKET_STATUS[toggled],
      updatedAt: Date.now(),
    };
  }
  // Compensate brief Xiaomi Cloud propagation lag so the 1-tap toggle flips immediately.
  if (fresh.online && (prevBasket === 0 || prevBasket === 1) && fresh.teaBasketStatus === prevBasket) {
    fresh.teaBasketStatus = prevBasket === 1 ? 0 : 1;
    fresh.teaBasketLabel = BASKET_STATUS[fresh.teaBasketStatus];
  }
  await kv.set(KETTLE_SNAPSHOT_KEY, fresh);
  return fresh;
}

export async function setDeviceSetting(key, value, { session } = {}) {
  const def = Object.hasOwn(WRITABLE_SETTINGS, key) ? WRITABLE_SETTINGS[key] : null;
  if (!def) {
    throw new XiaomiError('NOT_SUPPORTED', `Настройка «${key}» не поддерживается.`);
  }
  const activeSession = session || (await getSession());
  if (!activeSession || !activeSession.did) {
    throw new XiaomiError('NOT_CONFIGURED', 'Чайник не подключён — сессия Xiaomi не загружена.');
  }
  const res = await setPropsBestEffort(
    activeSession.did,
    [{ siid: def.siid, piid: def.piid, value: Boolean(value) }],
    activeSession,
  );
  if (res[0] && res[0].code !== 0) {
    throw mapMiotCodeToError(res[0].code, `Не удалось изменить настройку «${def.label}».`);
  }
  return getKettleStatus({ saveCache: true, session: activeSession });
}
