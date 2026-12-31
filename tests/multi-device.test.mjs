import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import handleCallback from '../tgcloud/handlers/callback_query.js';
import {
  AUTH_CREDS_KEY,
  AUTH_REGISTRY_KEY,
  getActiveUsers,
  getSubscribedUsers,
  getUserProfile,
  hashCredentials,
  loginUser,
  toggleUserNotifications,
  toggleUserSubscription,
} from '../tgcloud/lib/auth.js';
import {
  getAquariumStatus,
  mapAquariumPropsToSnapshot,
} from '../tgcloud/lib/devices/aquarium.js';
import {
  getVacuumStatus,
  mapVacuumPropsToSnapshot,
} from '../tgcloud/lib/devices/vacuum.js';
import {
  diffAquariumEvents,
  diffKettleEvents,
  diffVacuumEvents,
  dispatchNotifications,
  markManualKettleStop,
  processDeviceTransition,
} from '../tgcloud/lib/notify.js';
import {
  buildDeviceDashboardForChat,
  pinKey,
  syncPinnedMessages,
} from '../tgcloud/lib/pinned.js';
import { defaultScheduleConfig } from '../tgcloud/lib/scheduler.js';
import {
  buildAquariumDashboardView,
  buildAquariumSettingsView,
  buildMyDevicesView,
  buildVacuumConsumablesView,
  buildVacuumDashboardView,
  buildVacuumSettingsView,
} from '../tgcloud/lib/ui.js';
import {
  XIAOMI_SESSION_KEY,
  blockRefreshCooldown,
  encryptRc4,
  getDeviceSession,
  isRefreshBlocked,
  refreshCooldownKeyFor,
  sessionKeyFor,
  signedNonce,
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

const SSEC = 'MDEyMzQ1Njc4OWFiY2RlZg==';

function encryptReply(nonce, obj) {
  return encryptRc4(signedNonce(SSEC, nonce), JSON.stringify(obj));
}

function makeSess(did, region = 'cn', model = 'xiaomi.health_pot.p1pro') {
  return {
    userId: '10001',
    ssecurity: SSEC,
    serviceToken: 'tok_' + did,
    passToken: 'pass_' + did,
    region,
    did,
    model,
    userAgent: 'TEST-UA',
  };
}

function baseNotifyState() {
  return {
    initialized: false,
    lastSnapshot: null,
    suppressStopUntil: 0,
    sessionExpiredNotified: false,
    lowConsumables: {},
    lowBatteryNotified: false,
    lastFaultCode: 0,
    lastExceptionMask: 0,
    tempAlertSide: null,
    updatedAt: 0,
  };
}

beforeEach(() => {
  resetMocks();
});

test('Kettle notifications: baseline silent, brew->keep_warm, brew->idle, keep_warm->idle, manual stop suppressed, fault, session expired, network silent', async () => {
  const t0 = 1_000_000;
  let st = baseNotifyState();

  // First snapshot: ZERO alerts.
  let r = diffKettleEvents(null, { online: true, status: 1, fault: 0, cookMode: 3, temperature: 25, keepWarmTemp: 65 }, st, t0);
  assert.equal(r.events.length, 0);
  st = r.nextState;

  // Network drop: ZERO alerts, baseline preserved.
  r = diffKettleEvents(st.lastSnapshot, { online: false, errorCode: 'NETWORK_ERROR', errorText: 'Нет связи' }, st, t0 + 1000);
  assert.equal(r.events.length, 0);
  assert.equal(r.nextState.lastSnapshot.status, 1);
  st = r.nextState;

  // Kettle starts brewing (1 -> 2): silent transition.
  r = diffKettleEvents(st.lastSnapshot, { online: true, status: 2, fault: 0, cookMode: 3, temperature: 70, keepWarmTemp: 65 }, st, t0 + 2000);
  assert.equal(r.events.length, 0);
  st = r.nextState;

  // Brew done -> keep warm (2 -> 4): alert!
  r = diffKettleEvents(st.lastSnapshot, { online: true, status: 4, fault: 0, cookMode: 3, temperature: 92, keepWarmTemp: 65 }, st, t0 + 3000);
  assert.equal(r.events.length, 1);
  assert.equal(r.events[0].kind, 'brew_done_keep_warm');
  st = r.nextState;

  // Repeated keep warm poll: ZERO duplicate alerts.
  r = diffKettleEvents(st.lastSnapshot, { online: true, status: 4, fault: 0, cookMode: 3, temperature: 65, keepWarmTemp: 65 }, st, t0 + 4000);
  assert.equal(r.events.length, 0);
  st = r.nextState;

  // Keep warm finishes (4 -> 1): alert!
  r = diffKettleEvents(st.lastSnapshot, { online: true, status: 1, fault: 0, cookMode: 3, temperature: 55, keepWarmTemp: 65 }, st, t0 + 5000);
  assert.equal(r.events.length, 1);
  assert.equal(r.events[0].kind, 'keep_warm_done');
  st = r.nextState;

  // Hardware fault (0 -> 2): alert once, no repeat.
  r = diffKettleEvents(st.lastSnapshot, { online: true, status: 1, fault: 2, faultLabel: 'Нет воды или сухой нагрев', cookMode: 3, temperature: 95 }, st, t0 + 6000);
  assert.equal(r.events.length, 1);
  assert.equal(r.events[0].kind, 'kettle_fault');
  st = r.nextState;
  r = diffKettleEvents(st.lastSnapshot, { online: true, status: 1, fault: 2, faultLabel: 'Нет воды или сухой нагрев', cookMode: 3, temperature: 95 }, st, t0 + 7000);
  assert.equal(r.events.length, 0);
  st = r.nextState;

  // Fault clears, brew runs, manual stop suppresses false completion alert.
  r = diffKettleEvents(st.lastSnapshot, { online: true, status: 2, fault: 0, cookMode: 3, temperature: 60 }, st, t0 + 8000);
  st = { ...r.nextState, suppressStopUntil: t0 + 60000 };
  r = diffKettleEvents(st.lastSnapshot, { online: true, status: 1, fault: 0, cookMode: 3, temperature: 62 }, st, t0 + 9000);
  assert.equal(r.events.length, 0, 'Manual Stop must suppress false completion alert');
  st = r.nextState;

  // Session expired emits ONCE until recovered.
  r = diffKettleEvents(st.lastSnapshot, { online: false, errorCode: 'SESSION_EXPIRED' }, st, t0 + 10000);
  assert.equal(r.events.length, 1);
  assert.equal(r.events[0].kind, 'session_expired');
  st = r.nextState;
  r = diffKettleEvents(st.lastSnapshot, { online: false, errorCode: 'SESSION_EXPIRED' }, st, t0 + 11000);
  assert.equal(r.events.length, 0);

  // markManualKettleStop persists marker in KV.
  await markManualKettleStop(t0);
  const stored = await kv.get('notify:state:kettle');
  assert.ok(stored.suppressStopUntil > t0);
});

test('Vacuum & Aquarium notifications: baseline silent, transitions, consumable hysteresis, exceptions', () => {
  const t0 = 2_000_000;

  // Vacuum baseline with pre-existing low consumables + fault 68 -> ZERO alerts.
  let vst = baseNotifyState();
  let vr = diffVacuumEvents(null, {
    online: true, status: 13, statusLabel: 'На базе (100%)', fault: 68, battery: 100, chargingState: 1,
    consumables: { main: { pct: 1, hours: 2 }, side: { pct: 0, hours: 0 }, filter: { pct: 50, hours: 50 }, mop: { pct: 0, hours: 0 } },
  }, vst, t0);
  assert.equal(vr.events.length, 0);
  vst = vr.nextState;

  // Vacuum cleaning -> docked completes + filter drops <= 10%.
  vr = diffVacuumEvents(vst.lastSnapshot, {
    online: true, status: 12, statusLabel: 'Уборка и мойка', fault: 68, battery: 90, chargingState: 2,
    consumables: { main: { pct: 1, hours: 2 }, side: { pct: 0, hours: 0 }, filter: { pct: 12, hours: 10 }, mop: { pct: 0, hours: 0 } },
  }, vst, t0 + 1000);
  assert.equal(vr.events.length, 0);
  vst = vr.nextState;

  vr = diffVacuumEvents(vst.lastSnapshot, {
    online: true, status: 6, statusLabel: 'Зарядка', fault: 68, battery: 80, chargingState: 1, cleanArea: 45, cleanTime: 50,
    consumables: { main: { pct: 1, hours: 2 }, side: { pct: 0, hours: 0 }, filter: { pct: 9, hours: 8 }, mop: { pct: 0, hours: 0 } },
  }, vst, t0 + 2000);
  assert.equal(vr.events.length, 2);
  assert.deepEqual(vr.events.map((e) => e.kind), ['vac_clean_done', 'vac_cons_filter']);
  vst = vr.nextState;

  // Filter replaced (> 20%) resets alert flag; dropping <= 10% again alerts again.
  vr = diffVacuumEvents(vst.lastSnapshot, {
    online: true, status: 13, statusLabel: 'На базе (100%)', fault: 0, battery: 100, chargingState: 1,
    consumables: { main: { pct: 100, hours: 300 }, side: { pct: 100, hours: 200 }, filter: { pct: 100, hours: 1000 }, mop: { pct: 100, hours: 100 } },
  }, vst, t0 + 3000);
  assert.equal(vr.events.length, 0);
  assert.equal(vr.nextState.lowConsumables.filter, false);
  vst = vr.nextState;

  vr = diffVacuumEvents(vst.lastSnapshot, {
    online: true, status: 13, statusLabel: 'На базе (100%)', fault: 0, battery: 100, chargingState: 1,
    consumables: { main: { pct: 100, hours: 300 }, side: { pct: 100, hours: 200 }, filter: { pct: 8, hours: 8 }, mop: { pct: 100, hours: 100 } },
  }, vst, t0 + 4000);
  assert.equal(vr.events.length, 1);
  assert.equal(vr.events[0].kind, 'vac_cons_filter');

  // Aquarium baseline silent (even with filterPct=0 and exceptionTrigger=16).
  let ast = baseNotifyState();
  let ar = diffAquariumEvents(null, {
    online: true, waterPumpStatus: 2, tempStatus: 1, temperature: 25, tempWarnSwitch: false, filterPct: 0, exceptionTrigger: 16,
  }, ast, t0);
  assert.equal(ar.events.length, 0);
  ast = ar.nextState;

  // Pump blocked + critical high temp + new exception mask.
  ar = diffAquariumEvents(ast.lastSnapshot, {
    online: true, waterPumpStatus: 4, tempStatus: 1, temperature: 33, tempWarnSwitch: false, filterPct: 0, exceptionTrigger: 48,
  }, ast, t0 + 1000);
  assert.deepEqual(ar.events.map((e) => e.kind), ['aq_pump_fault', 'aq_temp_high', 'aq_exception']);
});

test('Multi-account sessions: lazy migration from legacy xiaomi:session, isolated cooldowns, per-device admin_seed', async () => {
  // Legacy kettle session migrated lazily without deleting legacy key.
  await kv.set(XIAOMI_SESSION_KEY, makeSess('k1', 'cn', 'xiaomi.health_pot.p1pro'));
  const kettleSess = await getDeviceSession('kettle');
  assert.equal(kettleSess.did, 'k1');
  assert.equal((await kv.get(sessionKeyFor('kettle'))).did, 'k1');
  assert.equal((await kv.get(XIAOMI_SESSION_KEY)).did, 'k1');

  // Block cooldown ONLY for vacuum.
  await blockRefreshCooldown('invalid_pass_token', 'vacuum');
  assert.equal(await isRefreshBlocked('vacuum'), true);
  assert.equal(await isRefreshBlocked('kettle'), false);
  assert.equal(await isRefreshBlocked('aquarium'), false);

  // Per-device admin_seed updates aquarium & clears aquarium cooldown WITHOUT touching kettle or auth:creds.
  await kv.set(AUTH_CREDS_KEY, { alg: 'pbkdf2-sha256', login: 'adm', saltB64: 'AA==', hashB64: 'BB==', iterations: 25000 });
  await blockRefreshCooldown('expired', 'aquarium');
  const res = await adminSeedTask({
    deviceSession: {
      deviceId: 'aquarium',
      session: makeSess('a1', 'cn', 'xiaomi.fishbowl.m200'),
    },
  });
  assert.deepEqual(res.updated, ['xiaomi_session:aquarium']);
  assert.equal(await isRefreshBlocked('aquarium'), false);
  assert.equal(await isRefreshBlocked('vacuum'), true);
  assert.equal((await kv.get(sessionKeyFor('kettle'))).did, 'k1');
  assert.equal((await kv.get(AUTH_CREDS_KEY)).login, 'adm');
  assert.ok(await kv.get(refreshCooldownKeyFor('vacuum')));
});

test('Auth lazy migration defaults to kettle only, subscription routing isolates 403', async () => {
  // Legacy user record without subscriptions field -> defaults to ['kettle'] and notificationsEnabled: true.
  await kv.set(AUTH_REGISTRY_KEY, {
    mode: 'invite',
    ownerId: '1',
    maxUsers: 20,
    users: {
      1: { userId: 1, chatId: 11, role: 'owner', active: true, revoked: false },
      2: { userId: 2, chatId: 22, role: 'member', active: true, revoked: false, subscriptions: ['kettle', 'vacuum'], notificationsEnabled: true },
      3: { userId: 3, chatId: 33, role: 'member', active: true, revoked: false, subscriptions: ['vacuum'], notificationsEnabled: false },
      4: { userId: 4, chatId: 44, role: 'member', active: true, revoked: false, subscriptions: ['kettle', 'vacuum'], notificationsEnabled: true },
    },
  });

  const active = await getActiveUsers();
  assert.deepEqual(active.find((u) => u.userId === 1).subscriptions, ['kettle']);
  assert.equal(active.find((u) => u.userId === 1).notificationsEnabled, true);

  // Min-1 subscription guard.
  assert.equal((await toggleUserSubscription(1, 'kettle')).reason, 'MIN_ONE');
  const addVac = await toggleUserSubscription(1, 'vacuum');
  assert.equal(addVac.ok, true);
  assert.deepEqual(addVac.subscriptions, ['kettle', 'vacuum']);
  await toggleUserNotifications(1);
  assert.equal((await getUserProfile(1)).notificationsEnabled, false);

  // Only user 2 and user 4 receive vacuum notifications (user 1 muted, user 3 muted).
  const vacSubs = await getSubscribedUsers('vacuum');
  assert.deepEqual(vacSubs.map((u) => u.userId).sort(), [2, 4]);

  // 403 on chat 44 does not stop delivery to chat 22.
  setApiHandler(async (method, params) => {
    if (method === 'sendMessage' && params.chat_id === 44) {
      throw new BotApiError(403, 'Forbidden: bot was blocked', method);
    }
    return undefined;
  });
  await kv.set(pinKey(44), { chatId: 44, userId: 4, active: true, pinned: true, pinnedMessageId: 400, lastHash: '', updatedAt: 1 });
  const delivery = await dispatchNotifications('vacuum', [{ kind: 'vac_clean_done', text: 'Уборка завершена' }]);
  assert.equal(delivery.sent, 1);
  assert.equal(delivery.forbidden, 1);
  assert.equal((await kv.get(pinKey(44))).active, false);

  // Newly logged in user also gets default subscriptions: ['kettle'].
  const creds = await hashCredentials('u', 'Pass1234', 1000);
  await kv.set(AUTH_CREDS_KEY, creds);
  await kv.set(AUTH_REGISTRY_KEY, { mode: 'invite', ownerId: null, maxUsers: 20, users: {} });
  const first = await loginUser({ userId: 99, chatId: 99, login: 'u', password: 'Pass1234' });
  assert.equal(first.ok, true);
  assert.deepEqual(first.user.subscriptions, ['kettle']);
  assert.equal(first.user.notificationsEnabled, true);
});

test('Adaptive UI for 1/2/3 devices, per-chat activeTab preserved under cron, and callback_data <= 64 UTF-8 bytes', async () => {
  const snapshots = {
    kettle: { online: true, status: 1, fault: 0, cookMode: 3, temperature: 52, teaBasketStatus: 0 },
    vacuum: { online: true, status: 13, statusLabel: 'На базе (100%)', fault: 0, battery: 100, modeLabel: 'Обычный', mopModeLabel: 'Средняя', waterboxInstalled: true, cleanArea: 45, cleanTime: 56, consumables: { main: { pct: 50, hours: 150 }, side: { pct: 50, hours: 100 }, filter: { pct: 50, hours: 500 }, mop: { pct: 50, hours: 50 } } },
    aquarium: { online: true, on: true, waterPump: true, pumpFlux: 1, pumpFluxLabel: 'Уровень 2', waterPumpStatus: 2, waterPumpStatusLabel: 'Работает', temperature: 25, lightOn: false, lightModeLabel: 'Цвет 1', lightBrightness: 100, filterPct: 80, filterHours: 200, todayFeededNum: 1, exceptionTrigger: 0, tempStatus: 1, tempStatusLabel: 'В норме', tempWarnMin: 18, tempWarnMax: 28, tempWarnSwitch: false },
  };
  const preset = { label: 'Чёрный чай', keepWarmTemp: 65 };
  const sched = defaultScheduleConfig();
  const nowMs = Date.UTC(2026, 11, 30, 5, 0, 0);

  // 1 device: NO tab row, strictly 4 rows, NO mention of vacuum/aquarium.
  const v1 = buildDeviceDashboardForChat(snapshots, preset, sched, ['kettle'], 'kettle', nowMs);
  assert.equal(v1.reply_markup.inline_keyboard.length, 4);
  assert.ok(!v1.text.includes('Пылесос') && !v1.text.includes('Аквариум'));
  assert.ok(!JSON.stringify(v1.reply_markup).includes('dev:tab:'));

  // 2 devices: 1 tab row (2 buttons) + 4 device rows = 5 rows.
  const v2 = buildDeviceDashboardForChat(snapshots, preset, sched, ['kettle', 'vacuum'], 'vacuum', nowMs);
  assert.equal(v2.reply_markup.inline_keyboard.length, 5);
  assert.equal(v2.reply_markup.inline_keyboard[0].length, 2);
  assert.ok(v2.reply_markup.inline_keyboard[0][1].text.startsWith('• '));

  // 3 devices: 1 tab row (3 buttons) + 4 device rows = 5 rows.
  const v3 = buildDeviceDashboardForChat(snapshots, preset, sched, ['kettle', 'vacuum', 'aquarium'], 'aquarium', nowMs);
  assert.equal(v3.reply_markup.inline_keyboard.length, 5);
  assert.equal(v3.reply_markup.inline_keyboard[0].length, 3);
  assert.ok(v3.reply_markup.inline_keyboard[0][2].text.startsWith('• '));

  // Per-chat activeTab survives cron sync without resetting to kettle.
  await kv.set(AUTH_REGISTRY_KEY, {
    mode: 'invite',
    ownerId: '1',
    maxUsers: 20,
    users: {
      1: { userId: 1, chatId: 11, role: 'owner', active: true, revoked: false, subscriptions: ['kettle', 'vacuum', 'aquarium'], notificationsEnabled: true },
      2: { userId: 2, chatId: 22, role: 'member', active: true, revoked: false, subscriptions: ['kettle'], notificationsEnabled: true },
    },
  });
  await kv.set(pinKey(11), { chatId: 11, userId: 1, active: true, pinned: true, pinnedMessageId: 101, screen: 'dash', activeTab: 'vacuum', lastHash: '', updatedAt: 1 });
  await kv.set(pinKey(22), { chatId: 22, userId: 2, active: true, pinned: true, pinnedMessageId: 202, screen: 'dash', activeTab: 'kettle', lastHash: '', updatedAt: 1 });
  await syncPinnedMessages('cron', { snapshots, schedConfig: sched, nowMs });
  assert.equal((await kv.get(pinKey(11))).activeTab, 'vacuum');
  const edit22 = getApiCalls('editMessageText').filter((c) => c.params.chat_id === 22).pop();
  assert.ok(!edit22.params.text.includes('Пылесос') && !JSON.stringify(edit22.params.reply_markup).includes('dev:tab:'));

  // All callback_data across every new view must be <= 64 UTF-8 bytes & zero middle dot.
  const encoder = new TextEncoder();
  const views = [
    v1, v2, v3,
    buildVacuumDashboardView(snapshots.vacuum),
    buildVacuumConsumablesView(snapshots.vacuum),
    buildVacuumSettingsView(snapshots.vacuum),
    buildAquariumDashboardView(snapshots.aquarium),
    buildAquariumSettingsView(snapshots.aquarium),
    buildMyDevicesView(['kettle', 'vacuum', 'aquarium'], true, ['kettle', 'vacuum', 'aquarium']),
  ];
  for (const vw of views) {
    assert.ok(!vw.text.includes('\u00b7'), `Middle dot in view: ${vw.text}`);
    for (const row of vw.reply_markup.inline_keyboard) {
      for (const btn of row) {
        assert.ok(!btn.text.includes('\u00b7'), `Middle dot in button: ${btn.text}`);
        assert.ok(encoder.encode(btn.callback_data).length <= 64, `callback_data > 64 bytes: ${btn.callback_data}`);
      }
    }
  }
});

test('Vacuum pause/dock bypass lock; tick.js enqueues staggered poll tasks', async () => {
  await kv.set(sessionKeyFor('kettle'), makeSess('k1', 'cn', 'xiaomi.health_pot.p1pro'));
  await kv.set(sessionKeyFor('vacuum'), makeSess('v1', 'ru', 'xiaomi.vacuum.c102gl'));
  await kv.set(sessionKeyFor('aquarium'), makeSess('a1', 'cn', 'xiaomi.fishbowl.m200'));
  await kv.set(AUTH_REGISTRY_KEY, {
    mode: 'invite',
    ownerId: '1',
    maxUsers: 20,
    users: { 1: { userId: 1, chatId: 11, role: 'owner', active: true, revoked: false, subscriptions: ['kettle', 'vacuum', 'aquarium'], notificationsEnabled: true } },
  });
  await kv.set(pinKey(11), { chatId: 11, userId: 1, active: true, pinned: true, replyKbRemoved: true, pinnedMessageId: 101, screen: 'dash', activeTab: 'vacuum', lastHash: '', updatedAt: 1 });

  let stopActions = 0;
  setFetchHandler(async (url, init) => {
    const fields = init.body.data;
    if (url.includes('/miotspec/action')) {
      stopActions += 1;
      return { status: 200, body: encryptReply(fields._nonce, { code: 0, result: { code: 0 } }) };
    }
    if (url.includes('/miotspec/prop/get')) {
      return { status: 200, body: encryptReply(fields._nonce, { code: 0, result: [{ siid: 2, piid: 1, code: 0, value: 3 }, { siid: 3, piid: 1, code: 0, value: 80 }] }) };
    }
    return { status: 200, body: encryptReply(fields._nonce, { code: 0, result: [] }) };
  });

  // Even while vacuum lock is held, vac:stop executes immediately!
  await cache.set('lock:cmd:vacuum', 1, { ttl: 4 });
  await handleCallback({ id: 'vs1', from: { id: 1 }, message: { chat: { id: 11, type: 'private' }, message_id: 101 }, data: 'vac:stop' });
  assert.equal(stopActions, 1);

  // Minute 0 (idle devices, no snapshots): tick enqueues all 3 independent poll tasks.
  const tSec = Math.floor(Date.UTC(2026, 11, 30, 5, 0, 0) / 1000);
  await tickTask({}, { task: { schedule: { name: 'kettle-tick', time: tSec } } });
  const enqueued = getEnqueuedTasks().map((t) => t.name).sort();
  assert.deepEqual(enqueued, ['poll_aquarium', 'poll_kettle', 'poll_vacuum']);

  // Verify snapshot mappers for verified firmware props.
  const vacSnap = mapVacuumPropsToSnapshot([
    { siid: 2, piid: 1, code: 0, value: 13 },
    { siid: 2, piid: 2, code: 0, value: 68 },
    { siid: 3, piid: 1, code: 0, value: 100 },
    { siid: 9, piid: 2, code: 0, value: 1 },
  ]);
  assert.equal(vacSnap.status, 13);
  assert.equal(vacSnap.consumables.main.pct, 1);

  const aqSnap = mapAquariumPropsToSnapshot([
    { siid: 2, piid: 4, code: 0, value: 2 },
    { siid: 2, piid: 6, code: 0, value: 25 },
    { siid: 6, piid: 1, code: 0, value: 0 },
    { siid: 12, piid: 1, code: 0, value: 16 },
  ]);
  assert.equal(aqSnap.temperature, 25);
  assert.equal(aqSnap.filterPct, 0);
  assert.equal(aqSnap.exceptionTrigger, 16);

  // Direct status call uses proper chunking & returns snapshot.
  assert.equal((await getVacuumStatus()).online, true);
  assert.equal((await getAquariumStatus()).online, true);
});

test('Pre-deploy guards: subscription enforcement, 2-step reset confirm, feed cooldown, and poll inflight dedup', async () => {
  await kv.set(sessionKeyFor('kettle'), makeSess('k1', 'cn', 'xiaomi.health_pot.p1pro'));
  await kv.set(sessionKeyFor('vacuum'), makeSess('v1', 'ru', 'xiaomi.vacuum.c102gl'));
  await kv.set(sessionKeyFor('aquarium'), makeSess('a1', 'cn', 'xiaomi.fishbowl.m200'));
  await kv.set(AUTH_REGISTRY_KEY, {
    mode: 'invite',
    ownerId: '1',
    maxUsers: 20,
    users: {
      1: { userId: 1, chatId: 11, role: 'owner', active: true, revoked: false, subscriptions: ['kettle'], notificationsEnabled: true },
      2: { userId: 2, chatId: 22, role: 'member', active: true, revoked: false, subscriptions: ['vacuum', 'aquarium'], notificationsEnabled: true },
    },
  });
  await kv.set(pinKey(11), { chatId: 11, userId: 1, active: true, pinned: true, replyKbRemoved: true, pinnedMessageId: 101, screen: 'dash', activeTab: 'kettle', lastHash: '', updatedAt: 1 });
  await kv.set(pinKey(22), { chatId: 22, userId: 2, active: true, pinned: true, replyKbRemoved: true, pinnedMessageId: 202, screen: 'dash', activeTab: 'vacuum', lastHash: '', updatedAt: 1 });

  let actionCalls = 0;
  let failFeed = false;
  setFetchHandler(async (url, init) => {
    const fields = init.body.data;
    if (url.includes('/miotspec/action')) {
      if (failFeed) return { status: 500, body: 'err' };
      actionCalls += 1;
      return { status: 200, body: encryptReply(fields._nonce, { code: 0, result: { code: 0 } }) };
    }
    if (url.includes('/miotspec/prop/get')) {
      return { status: 200, body: encryptReply(fields._nonce, { code: 0, result: [{ siid: 2, piid: 1, code: 0, value: 1 }, { siid: 2, piid: 6, code: 0, value: 25 }] }) };
    }
    return { status: 200, body: encryptReply(fields._nonce, { code: 0, result: [] }) };
  });

  // 1. Unsubscribed user cannot control vacuum, aquarium, or kettle.
  await handleCallback({ id: 'u1', from: { id: 1 }, message: { chat: { id: 11, type: 'private' }, message_id: 101 }, data: 'vac:start' });
  await handleCallback({ id: 'u2', from: { id: 1 }, message: { chat: { id: 11, type: 'private' }, message_id: 101 }, data: 'aq:feed:1' });
  await handleCallback({ id: 'u3', from: { id: 2 }, message: { chat: { id: 22, type: 'private' }, message_id: 202 }, data: 'kettle:reheat' });
  assert.equal(actionCalls, 0);

  // Strict feed portion range (1..3 only).
  await handleCallback({ id: 'fbad1', from: { id: 2 }, message: { chat: { id: 22, type: 'private' }, message_id: 202 }, data: 'aq:feed:9' });
  await handleCallback({ id: 'fbad2', from: { id: 2 }, message: { chat: { id: 22, type: 'private' }, message_id: 202 }, data: 'aq:feed:abc' });
  assert.equal(actionCalls, 0);

  // 2. 2-step reset confirmation: first click sends 0 MIoT actions, confirms execute reset.
  await handleCallback({ id: 'vr1', from: { id: 2 }, message: { chat: { id: 22, type: 'private' }, message_id: 202 }, data: 'vac:rst:main' });
  await handleCallback({ id: 'ar1', from: { id: 2 }, message: { chat: { id: 22, type: 'private' }, message_id: 202 }, data: 'aq:rstf' });
  assert.equal(actionCalls, 0);
  const confirmEdit = getApiCalls('editMessageText').filter((c) => c.params.chat_id === 22).pop();
  assert.ok(confirmEdit.params.text.includes('Сбросить счётчик'));
  assert.ok(JSON.stringify(confirmEdit.params.reply_markup).includes('aq:rstfok'));

  await handleCallback({ id: 'vr2', from: { id: 2 }, message: { chat: { id: 22, type: 'private' }, message_id: 202 }, data: 'vac:rstok:main' });
  await handleCallback({ id: 'ar2', from: { id: 2 }, message: { chat: { id: 22, type: 'private' }, message_id: 202 }, data: 'aq:rstfok' });
  assert.equal(actionCalls, 2);

  // 3. Anti-overfeeding cooldown blocks duplicate feed within 2 min; failure releases cooldown.
  failFeed = true;
  await handleCallback({ id: 'ffail', from: { id: 2 }, message: { chat: { id: 22, type: 'private' }, message_id: 202 }, data: 'aq:feed:1' });
  assert.equal(await kv.get('aq:feed:cooldown'), null, 'Failed feed must release cooldown');
  failFeed = false;
  await handleCallback({ id: 'fok1', from: { id: 2 }, message: { chat: { id: 22, type: 'private' }, message_id: 202 }, data: 'aq:feed:1' });
  await handleCallback({ id: 'fok2', from: { id: 2 }, message: { chat: { id: 22, type: 'private' }, message_id: 202 }, data: 'aq:feed:2' });
  assert.equal(actionCalls, 3, 'Duplicate feed within cooldown must be blocked');
  assert.ok(getApiCalls('answerCallbackQuery').some((c) => c.params.callback_query_id === 'fok2' && c.params.text.includes('недавно покормлены')));

  // 4. Poll queue deduplication: repeated tick skips inflight tasks; poll task clears guard in finally.
  const tSec = Math.floor(Date.UTC(2026, 11, 30, 5, 0, 0) / 1000);
  await tickTask({}, { task: { schedule: { name: 'kettle-tick', time: tSec } } });
  const firstBatch = getEnqueuedTasks().length;
  assert.equal(firstBatch, 3);
  await tickTask({}, { task: { schedule: { name: 'kettle-tick', time: tSec } } });
  assert.equal(getEnqueuedTasks().length, 3, 'In-flight guard must suppress duplicate polls');

  await pollKettleTask({ nowSec: tSec });
  assert.equal(await cache.get('poll:inflight:kettle'), null, 'poll_kettle must release inflight guard in finally');

  // Verify callback_data length for new confirm buttons.
  const enc = new TextEncoder();
  for (const cd of ['vac:rstok:main', 'vac:rstok:side', 'vac:rstok:filter', 'vac:rstok:mop', 'aq:rstfok']) {
    assert.ok(enc.encode(cd).length <= 64);
  }
});
