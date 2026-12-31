import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { beforeEach } from 'node:test';
import { fileURLToPath } from 'node:url';
import handleCallback from '../tgcloud/handlers/callback_query.js';
import handleMessage from '../tgcloud/handlers/message.js';
import {
  AUTH_CREDS_KEY,
  AUTH_REGISTRY_KEY,
  GLOBAL_LOCK_KEY,
  MAX_ACTIVE_INVITES,
  MAX_GLOBAL_FAILED_ATTEMPTS,
  checkLockout,
  createInvite,
  hashCredentials,
  isAuthorized,
  loginUser,
  recordFailedAttempt,
  revokeUser,
} from '../tgcloud/lib/auth.js';
import { randomBytes } from '../tgcloud/lib/crypto.js';
import { pinKey, renderChatScreen, syncPinnedMessages } from '../tgcloud/lib/pinned.js';
import {
  defaultScheduleConfig,
  getScheduleConfig,
  saveScheduleConfig,
  toggleSlotDay,
} from '../tgcloud/lib/scheduler.js';
import {
  XIAOMI_REFRESH_COOLDOWN_KEY,
  XIAOMI_SESSION_KEY,
  XiaomiError,
  decryptRc4,
  encryptRc4,
  getApiBase,
  getKettleStatus,
  isRefreshBlocked,
  refreshSession,
  setDeviceSetting,
  signedNonce,
  startBrew,
  stopKettle,
} from '../tgcloud/lib/xiaomi.js';
import adminSeedTask from '../tgcloud/tasks/admin_seed.js';
import pollKettleTask from '../tgcloud/tasks/poll_kettle.js';
import tickTask from '../tgcloud/tasks/tick.js';
import {
  BotApiError,
  cache,
  getApiCalls,
  getEnqueuedTasks,
  kv,
  resetMocks,
  setApiHandler,
  setFetchHandler,
} from './mock-sdk.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SSEC = 'MDEyMzQ1Njc4OWFiY2RlZg==';

function encryptReply(nonce, obj) {
  return encryptRc4(signedNonce(SSEC, nonce), JSON.stringify(obj));
}

function makeSession(extra = {}) {
  return {
    userId: '10001',
    ssecurity: SSEC,
    serviceToken: 'tok_mock',
    passToken: 'pass_mock',
    region: 'cn',
    did: '555',
    model: 'xiaomi.health_pot.p1pro',
    userAgent: 'TEST-UA',
    ...extra,
  };
}

function setupBasicKettle(overrides = {}, propSetReject = null) {
  const defaults = {
    '2/1': 1,
    '2/2': 0,
    '2/3': 3,
    '2/4': 0,
    '2/5': true,
    '2/6': 120,
    '2/7': 65,
    '2/8': 1,
    '2/9': 0,
    '2/12': 0,
    '2/13': 25,
    '5/1': true,
    ...overrides,
  };
  let startCookCount = 0;
  let stopCookCount = 0;
  let basketToggleCount = 0;

  setFetchHandler(async (url, init) => {
    const fields = init.body.data;
    const sn = signedNonce(SSEC, fields._nonce);
    const reqObj = JSON.parse(decryptRc4(sn, fields.data));

    if (url.includes('/miotspec/prop/get')) {
      const result = reqObj.params.map((p) => {
        const k = `${p.siid}/${p.piid}`;
        if (defaults[k] === 'FAIL') {
          return { did: p.did, siid: p.siid, piid: p.piid, code: -704040003 };
        }
        if (Object.hasOwn(defaults, k)) {
          return { did: p.did, siid: p.siid, piid: p.piid, code: 0, value: defaults[k] };
        }
        return { did: p.did, siid: p.siid, piid: p.piid, code: -704040003 };
      });
      return { status: 200, body: encryptReply(fields._nonce, { code: 0, result }) };
    }
    if (url.includes('/miotspec/prop/set')) {
      const result = reqObj.params.map((p) => ({
        did: p.did,
        siid: p.siid,
        piid: p.piid,
        code: propSetReject ? propSetReject(p) : 0,
      }));
      return { status: 200, body: encryptReply(fields._nonce, { code: 0, result }) };
    }
    if (url.includes('/miotspec/action')) {
      if (reqObj.params.siid === 2 && reqObj.params.aiid === 1) startCookCount += 1;
      if (reqObj.params.siid === 2 && reqObj.params.aiid === 2) stopCookCount += 1;
      if (reqObj.params.siid === 4 && reqObj.params.aiid === 1) basketToggleCount += 1;
      return { status: 200, body: encryptReply(fields._nonce, { code: 0, result: { code: 0 } }) };
    }
    throw new Error(`Unexpected URL ${url}`);
  });

  return {
    get startCookCount() {
      return startCookCount;
    },
    get stopCookCount() {
      return stopCookCount;
    },
    get basketToggleCount() {
      return basketToggleCount;
    },
  };
}

beforeEach(() => {
  resetMocks();
});

test('F-01: concurrent loginUser blocks second user without invite and sanitizes names', async () => {
  const creds = await hashCredentials('owner', 'DummyPass123!', 1000);
  await kv.set(AUTH_CREDS_KEY, creds);

  const [r1, r2] = await Promise.all([
    loginUser({ userId: 10, chatId: 10, firstName: 'Line1\nLine2\n' + 'x'.repeat(60), login: 'owner', password: 'DummyPass123!', nowMs: 100000 }),
    loginUser({ userId: 20, chatId: 20, firstName: 'Eve', login: 'owner', password: 'DummyPass123!', nowMs: 100000 }),
  ]);

  const outcomes = [r1, r2];
  assert.equal(outcomes.filter((r) => r.ok).length, 1);
  assert.equal(outcomes.find((r) => !r.ok).reason, 'INVITE_REQUIRED');
  const reg = await kv.get(AUTH_REGISTRY_KEY);
  assert.equal(Object.keys(reg.users).length, 1);
  if (reg.users['10']) {
    assert.ok(!reg.users['10'].firstName.includes('\n'));
    assert.ok(reg.users['10'].firstName.length <= 40);
  } else {
    assert.equal(reg.users['20'].firstName, 'Eve');
  }
});

test('F-02: lockout is preserved under concurrency, resets after expiry, and enforces global limit', async () => {
  const t0 = 1_000_000;
  for (let i = 0; i < 4; i += 1) {
    await recordFailedAttempt(777, t0);
  }
  const [f5, f6] = await Promise.all([
    recordFailedAttempt(777, t0),
    recordFailedAttempt(777, t0),
  ]);
  assert.equal(f5.locked, true);
  assert.equal(f6.locked, true);
  const statusAfter = await checkLockout(777, t0 + 1000);
  assert.equal(statusAfter.locked, true);
  assert.equal(statusAfter.attempts, 5);

  // Post-expiry resets counter cleanly.
  const afterExpiry = await recordFailedAttempt(777, t0 + 16 * 60 * 1000);
  assert.equal(afterExpiry.attempts, 1);
  assert.equal(afterExpiry.locked, false);

  // Global brute-force cap across distinct user IDs.
  await kv.delete(GLOBAL_LOCK_KEY);
  for (let i = 1; i <= MAX_GLOBAL_FAILED_ATTEMPTS; i += 1) {
    const r = await recordFailedAttempt(9000 + i, t0 + 20 * 60 * 1000);
    if (i === MAX_GLOBAL_FAILED_ATTEMPTS) assert.equal(r.locked, true);
  }
  const freshUserLock = await checkLockout(99999, t0 + 20 * 60 * 1000 + 1000);
  assert.equal(freshUserLock.locked, true);
});

test('F-03: startBrew fails closed on missing safety props, checks reservationLeftTime, and tick skips busy kettle', async () => {
  await kv.set(XIAOMI_SESSION_KEY, makeSession());

  const k1 = setupBasicKettle({ '2/2': 'FAIL' });
  await assert.rejects(
    () => startBrew({ cookMode: 3 }),
    (err) => err instanceof XiaomiError && err.code === 'STATE_UNKNOWN',
  );
  assert.equal(k1.startCookCount, 0);

  const k2 = setupBasicKettle({}, (p) => (p.siid === 2 && p.piid === 12 ? -704040001 : 0));
  await assert.rejects(
    () => startBrew({ cookMode: 3, reservationMinutes: 90 }),
    (err) => err instanceof XiaomiError,
  );
  assert.equal(k2.startCookCount, 0);

  await kv.set(AUTH_REGISTRY_KEY, {
    mode: 'invite',
    ownerId: '10',
    maxUsers: 20,
    users: { 10: { userId: 10, chatId: 10, role: 'owner', active: true, revoked: false } },
  });
  await saveScheduleConfig(defaultScheduleConfig());
  const k3 = setupBasicKettle({ '2/1': 2, '2/13': 88 });
  const nominalSec = Math.floor(Date.UTC(2026, 11, 30, 5, 50, 0) / 1000);
  await tickTask({}, { task: { schedule: { name: 'kettle-tick', time: nominalSec } } });
  assert.equal(k3.startCookCount, 0);
});

test('F-04 & F-16: refreshSession cooldown blocks repeated hits, admin_seed validates iterations & clears cooldown', async () => {
  await kv.set(XIAOMI_SESSION_KEY, makeSession());
  await kv.set(AUTH_REGISTRY_KEY, {
    mode: 'invite',
    ownerId: '10',
    maxUsers: 20,
    users: { 10: { userId: 10, chatId: 10, role: 'owner', active: true, revoked: false } },
  });

  let loginHits = 0;
  setFetchHandler(async (url) => {
    if (url.includes('account.xiaomi.com/pass/serviceLogin')) {
      loginHits += 1;
      return { status: 200, body: '&&&START&&&{"code":70016,"desc":"invalid passToken"}' };
    }
    return { status: 401, body: 'unauthorized' };
  });

  for (const minute of [0, 5, 10]) {
    const tSec = Math.floor(Date.UTC(2026, 11, 30, 5, minute, 0) / 1000);
    await pollKettleTask({ nowSec: tSec });
  }
  assert.equal(loginHits, 1);
  assert.equal(await isRefreshBlocked('kettle'), true);

  // admin_seed rejects out-of-range iterations.
  await assert.rejects(() =>
    adminSeedTask({
      authCreds: { login: 'u', saltB64: 'AA==', hashB64: 'BB==', iterations: 500 },
    }),
  );

  // admin_seed clears refresh cooldown on new session.
  await adminSeedTask({
    xiaomiSession: makeSession(),
  });
  assert.equal(await kv.get(XIAOMI_REFRESH_COOLDOWN_KEY), null);
});

test('F-05 & F-10 & F-16: cron preserves submenu under race, unfreezes expired FSM, skips 403 chats, retries 429', async () => {
  await kv.set(AUTH_REGISTRY_KEY, {
    mode: 'invite',
    ownerId: '10',
    maxUsers: 20,
    users: {
      10: { userId: 10, chatId: 10, role: 'owner', active: true, revoked: false },
      20: { userId: 20, chatId: 20, role: 'member', active: true, revoked: false },
      33: { userId: 33, chatId: 33, role: 'member', active: true, revoked: false },
    },
  });
  const cfg = defaultScheduleConfig();
  const snapIdle = { online: true, status: 1, fault: 0, cookMode: 3, temperature: 25, teaBasketStatus: 0 };
  const t0 = Date.UTC(2026, 11, 30, 5, 0, 0);

  setApiHandler(async (method, params) => {
    if (params.chat_id === 33 && (method === 'editMessageText' || method === 'sendMessage')) {
      throw new BotApiError(403, 'Forbidden: bot was blocked by the user', method);
    }
    return undefined;
  });

  await syncPinnedMessages('init', { snapshot: snapIdle, schedConfig: cfg, nowMs: t0 });
  const sends33AfterInit = getApiCalls('sendMessage').filter((c) => c.params.chat_id === 33).length;
  assert.equal(sends33AfterInit, 1);

  // Subsequent ticks must skip 403-blocked chat 33.
  await syncPinnedMessages('t2', { snapshot: snapIdle, schedConfig: cfg, nowMs: t0 + 1000 });
  assert.equal(getApiCalls('sendMessage').filter((c) => c.params.chat_id === 33).length, 1);

  // In-flight race: chat 10 opens submenu while sync already read 'dash'.
  const origGetMany = kv.getMany.bind(kv);
  let raceDone = false;
  kv.getMany = async (keys, opts) => {
    const res = await origGetMany(keys, opts);
    if (!raceDone && keys.includes(pinKey(10))) {
      raceDone = true;
      await renderChatScreen(10, 10, {
        screen: 'sub',
        subBody: '🍵 Подменю чая',
        replyMarkup: { inline_keyboard: [[{ text: '← Назад', callback_data: 'dash:home' }]] },
        snapshot: snapIdle,
        schedConfig: cfg,
        nowMs: t0 + 2000,
      });
    }
    return res;
  };
  try {
    const snapActive = { online: true, status: 2, fault: 0, cookMode: 3, temperature: 80, leftTime: 5, teaBasketStatus: 1 };
    await syncPinnedMessages('tick_poll', { snapshot: snapActive, schedConfig: cfg, nowMs: t0 + 3000 });
  } finally {
    kv.getMany = origGetMany;
  }
  assert.equal((await kv.get(pinKey(10))).screen, 'sub');

  // Expired FSM (> 600s) unfreezes automatically.
  await renderChatScreen(20, 20, {
    screen: 'fsm',
    text: 'Введите время:',
    replyMarkup: { inline_keyboard: [[{ text: '✖️ Отмена', callback_data: 'auth:cancel' }]] },
    nowMs: t0,
  });
  const edits20Before = getApiCalls('editMessageText').filter((c) => c.params.chat_id === 20).length;
  const snapLater = { online: true, status: 2, fault: 0, cookMode: 3, temperature: 92, leftTime: 2, teaBasketStatus: 1 };
  await syncPinnedMessages('tick_poll', { snapshot: snapLater, schedConfig: cfg, nowMs: t0 + 20 * 60 * 1000 });
  assert.ok(getApiCalls('editMessageText').filter((c) => c.params.chat_id === 20).length > edits20Before);

  // Telegram 429 schedules retry with retry_after.
  setApiHandler(async (method, params) => {
    if (method === 'editMessageText' && params.chat_id === 20) {
      throw new BotApiError(429, 'Too Many Requests', method, { retry_after: 7 });
    }
    return undefined;
  });
  const snap429 = { online: true, status: 2, fault: 0, cookMode: 3, temperature: 93, leftTime: 1, teaBasketStatus: 1 };
  const res429 = await syncPinnedMessages('tick_poll', { snapshot: snap429, schedConfig: cfg, nowMs: t0 + 21 * 60 * 1000 });
  assert.equal(res429.continued, true);
  const retryTask = getEnqueuedTasks().pop();
  assert.equal(retryTask.name, 'sync_pins');
  assert.equal(retryTask.opts.delay, 7);
});

test('F-06 & F-11: basket lock blocks double-tap while /stop bypasses lock and deletes message AFTER stopping', async () => {
  const k = setupBasicKettle({ '2/9': 0 });
  await kv.set(XIAOMI_SESSION_KEY, makeSession());
  await kv.set(AUTH_REGISTRY_KEY, {
    mode: 'invite',
    ownerId: '10',
    maxUsers: 20,
    users: { 10: { userId: 10, chatId: 10, role: 'owner', active: true, revoked: false } },
  });
  await kv.set(pinKey(10), {
    chatId: 10,
    userId: 10,
    active: true,
    pinned: true,
    replyKbRemoved: true,
    pinnedMessageId: 101,
    screen: 'dash',
    lastHash: 'x',
    updatedAt: 1,
  });

  await Promise.all([
    handleCallback({ id: 'b1', from: { id: 10 }, message: { chat: { id: 10 }, message_id: 101 }, data: 'basket:toggle' }),
    handleCallback({ id: 'b2', from: { id: 10 }, message: { chat: { id: 10 }, message_id: 101 }, data: 'basket:toggle' }),
  ]);
  assert.equal(k.basketToggleCount, 1);

  // Even while command lock is held, /stop and kettle:stop execute immediately.
  await cache.set('lock:cmd:kettle', 1, { ttl: 4 });
  const order = [];
  const origFetch = setFetchHandler;
  origFetch(async (url, init) => {
    const fields = init.body.data;
    const sn = signedNonce(SSEC, fields._nonce);
    if (url.includes('/miotspec/action')) {
      order.push('stop_action');
      return { status: 200, body: encryptReply(fields._nonce, { code: 0, result: { code: 0 } }) };
    }
    if (url.includes('/miotspec/prop/get')) {
      return { status: 200, body: encryptReply(fields._nonce, { code: 0, result: [{ siid: 2, piid: 1, code: 0, value: 1 }, { siid: 2, piid: 2, code: 0, value: 0 }, { siid: 2, piid: 13, code: 0, value: 60 }, { siid: 5, piid: 1, code: 0, value: true }] }) };
    }
    return { status: 200, body: encryptReply(fields._nonce, { code: 0, result: [] }) };
  });
  setApiHandler(async (method) => {
    if (method === 'deleteMessage') order.push('delete_msg');
    return undefined;
  });

  await handleMessage({ message_id: 88, chat: { id: 10, type: 'private' }, from: { id: 10 }, text: 'стоп' });
  assert.equal(order[0], 'stop_action', '/stop must stop kettle BEFORE deleting message');
  assert.ok(order.includes('delete_msg'));

  // Dashboard Row 1 always contains kettle:stop even when idle.
  const edit10 = getApiCalls('editMessageText').filter((c) => c.params.chat_id === 10).pop();
  assert.ok(edit10.params.reply_markup.inline_keyboard[0].some((b) => b.callback_data === 'kettle:stop'));
});

test('F-07 & F-08 & F-09: allowlist region/URL, prototype guard, invite cap, private-only chat, revoke clears FSM', async () => {
  assert.throws(() => getApiBase('evil.example#'), (e) => e instanceof XiaomiError && e.code === 'INVALID_REGION');

  setFetchHandler(async () => ({
    status: 200,
    body: '&&&START&&&' + JSON.stringify({ ssecurity: SSEC, location: 'http://insecure.attacker.test/steal' }),
  }));
  await assert.rejects(() => refreshSession(makeSession()), (e) => e instanceof XiaomiError && e.code === 'SESSION_EXPIRED');

  await kv.delete(XIAOMI_REFRESH_COOLDOWN_KEY);
  setFetchHandler(async () => ({
    status: 200,
    body: '&&&START&&&' + JSON.stringify({ ssecurity: SSEC, location: 'https://mi.com.evil.test/steal' }),
  }));
  await assert.rejects(() => refreshSession(makeSession()), (e) => e instanceof XiaomiError && e.code === 'SESSION_EXPIRED');
  await kv.delete(XIAOMI_REFRESH_COOLDOWN_KEY);

  await kv.set(XIAOMI_SESSION_KEY, makeSession());
  await assert.rejects(() => setDeviceSetting('constructor', true), (e) => e instanceof XiaomiError && e.code === 'NOT_SUPPORTED');

  await kv.set(AUTH_REGISTRY_KEY, {
    mode: 'invite',
    ownerId: '10',
    maxUsers: 20,
    users: {
      10: { userId: 10, chatId: 10, role: 'owner', active: true, revoked: false },
      20: { userId: 20, chatId: 20, role: 'member', active: true, revoked: false },
    },
  });
  assert.equal((await revokeUser(10, 'constructor')).reason, 'INVALID_USER_ID');

  // Active invites cap.
  for (let i = 0; i < MAX_ACTIVE_INVITES; i += 1) {
    assert.equal((await createInvite(10)).ok, true);
  }
  assert.equal((await createInvite(10)).reason, 'INVITE_LIMIT');

  // Group chat messages/callbacks are ignored.
  await handleMessage({ message_id: 5, chat: { id: -100999, type: 'supergroup' }, from: { id: 10 }, text: '/start' });
  await handleCallback({ id: 'grp1', from: { id: 10 }, message: { chat: { id: -100999, type: 'supergroup' }, message_id: 5 }, data: 'dash:home' });
  assert.equal(getApiCalls('sendMessage').length, 0);
  assert.equal(getApiCalls('pinChatMessage').length, 0);

  // Revoke clears target FSM.
  await kv.set('fsm:20', { step: 'sched_time', data: { slotId: 'morning' }, updatedAt: Date.now() });
  await kv.set(pinKey(10), {
    chatId: 10,
    userId: 10,
    active: true,
    pinned: true,
    replyKbRemoved: true,
    pinnedMessageId: 101,
    screen: 'sub',
    lastHash: 'x',
    updatedAt: 1,
  });
  await handleCallback({ id: 'rev20', from: { id: 10 }, message: { chat: { id: 10, type: 'private' }, message_id: 101 }, data: 'access:revoke:20' });
  assert.equal(await kv.get('fsm:20'), null);
  assert.equal(await isAuthorized(20), false);
});

test('F-12 & F-13 & F-14 & F-16: wrapped fetch error, safe post-action read, CAS schedule, no Math.random fallback, clean auth error check', async () => {
  await kv.set(XIAOMI_SESSION_KEY, makeSession());
  setFetchHandler(async () => {
    throw new Error('ECONNRESET mock');
  });
  await assert.rejects(() => getKettleStatus(), (e) => e instanceof XiaomiError && e.code === 'NETWORK_ERROR');
  assert.equal((await kv.get('kettle:snapshot')).online, false);

  // Generic MIoT code -1 must NOT trigger passToken refresh.
  let refreshCalls = 0;
  setFetchHandler(async (url, init) => {
    if (url.includes('account.xiaomi.com')) {
      refreshCalls += 1;
      return { status: 200, body: '&&&START&&&{"code":70016}' };
    }
    const fields = init.body.data;
    return { status: 200, body: encryptReply(fields._nonce, { code: -1, message: 'generic error' }) };
  });
  await assert.rejects(() => getKettleStatus(), (e) => e instanceof XiaomiError && e.code === 'MIOT_ERROR');
  assert.equal(refreshCalls, 0);

  // Post-action read failure in stopKettle still succeeds optimistically.
  let propFails = false;
  setFetchHandler(async (url, init) => {
    const fields = init.body.data;
    if (url.includes('/miotspec/action')) {
      propFails = true;
      return { status: 200, body: encryptReply(fields._nonce, { code: 0, result: { code: 0 } }) };
    }
    if (propFails) throw new Error('timeout after stop');
    return { status: 200, body: encryptReply(fields._nonce, { code: 0, result: [] }) };
  });
  const stopped = await stopKettle();
  assert.equal(stopped.status, 1);

  // CAS schedule preserves both concurrent weekday toggles.
  await saveScheduleConfig({
    tzOffsetMin: 180,
    slots: [{ id: 'morning', name: 'Test', enabled: true, time: '08:50', days: [], cookMode: 3, waterMode: 1, soakingTemp: 95, soakingTime: 3, autoKeepWarm: true, keepWarmTime: 120, keepWarmTemp: 65 }],
  });
  await Promise.all([toggleSlotDay('morning', 1), toggleSlotDay('morning', 2)]);
  assert.deepEqual((await getScheduleConfig()).slots[0].days, [1, 2]);

  // access:invdel reports missing invite accurately; unknown callback answers toast.
  await kv.set(AUTH_REGISTRY_KEY, {
    mode: 'invite',
    ownerId: '10',
    maxUsers: 20,
    users: { 10: { userId: 10, chatId: 10, role: 'owner', active: true, revoked: false } },
  });
  await kv.set(pinKey(10), {
    chatId: 10,
    userId: 10,
    active: true,
    pinned: true,
    replyKbRemoved: true,
    pinnedMessageId: 101,
    screen: 'sub',
    lastHash: 'x',
    updatedAt: 1,
  });
  await handleCallback({ id: 'invmiss', from: { id: 10 }, message: { chat: { id: 10, type: 'private' }, message_id: 101 }, data: 'access:invdel:NOEXIST1' });
  const invToast = getApiCalls('answerCallbackQuery').find((c) => c.params.callback_query_id === 'invmiss');
  assert.equal(invToast.params.text, 'Приглашение не найдено');

  await handleCallback({ id: 'unk1', from: { id: 10 }, message: { chat: { id: 10, type: 'private' }, message_id: 101 }, data: 'unknown:action' });
  const unkToast = getApiCalls('answerCallbackQuery').find((c) => c.params.callback_query_id === 'unk1');
  assert.equal(unkToast.params.text, 'Кнопка устарела');

  // F-14: randomBytes fails closed when CSPRNG is absent, and Math.random does not exist in tgcloud/.
  const origCrypto = globalThis.crypto;
  Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });
  try {
    assert.throws(() => randomBytes(16), /CSPRNG/);
  } finally {
    Object.defineProperty(globalThis, 'crypto', { value: origCrypto, configurable: true });
  }
  const cryptoSrc = fs.readFileSync(path.resolve(__dirname, '..', 'tgcloud', 'lib', 'crypto.js'), 'utf8');
  assert.ok(!cryptoSrc.includes('Math.random'));
});
