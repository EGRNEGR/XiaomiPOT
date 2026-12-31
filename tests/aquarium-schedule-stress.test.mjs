import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import handleCallback from '../tgcloud/handlers/callback_query.js';
import handleMessage from '../tgcloud/handlers/message.js';
import {
  AQ_SCHED_CONFIG_KEY,
  MAX_AQ_SLOTS,
  addAquariumSlot,
  computeActiveAquariumState,
  defaultAquariumScheduleConfig,
  deleteAquariumSlot,
  getAquariumScheduleConfig,
  mergeAquariumSlotsToBatch,
  toggleAquariumSlot,
  toggleAquariumSlotDay,
  updateAquariumSlot,
} from '../tgcloud/lib/aquarium_scheduler.js';
import { AUTH_REGISTRY_KEY } from '../tgcloud/lib/auth.js';
import {
  applyAquariumBatch,
  setAquariumTempBounds,
} from '../tgcloud/lib/devices/aquarium.js';
import { pinKey } from '../tgcloud/lib/pinned.js';
import {
  buildAquariumDashboardView,
  buildAquariumLightView,
  buildAquariumScheduleListView,
  buildAquariumSettingsView,
  buildAquariumSlotEditView,
  setFsm,
} from '../tgcloud/lib/ui.js';
import {
  decryptRc4,
  encryptRc4,
  sessionKeyFor,
  signedNonce,
} from '../tgcloud/lib/xiaomi.js';
import aqSchedRunTask from '../tgcloud/tasks/aq_sched_run.js';
import pollAquariumTask from '../tgcloud/tasks/poll_aquarium.js';
import tickTask from '../tgcloud/tasks/tick.js';
import {
  BotApiError,
  kv,
  resetMocks,
  getApiCalls,
  getEnqueuedTasks,
  setApiHandler,
  setFetchHandler,
} from './mock-sdk.mjs';

const TEST_SSECURITY = Buffer.from('0123456789abcdef', 'utf8').toString('base64');

function makeAqSession() {
  return {
    userId: '10001',
    ssecurity: TEST_SSECURITY,
    serviceToken: 'tok_aq_test',
    passToken: 'pass_aq_test',
    did: 'did_aq_1',
    region: 'cn',
    model: 'xiaomi.fishbowl.m200',
    name: 'Mijia Smart Desktop Fish Tank',
  };
}

function encryptReply(nonce, obj) {
  const sn = signedNonce(TEST_SSECURITY, nonce);
  return encryptRc4(sn, JSON.stringify(obj));
}

function makeFakeAqDevice() {
  const state = new Map([
    ['2/1', true],
    ['2/2', true],
    ['2/3', 0],
    ['2/4', 2],
    ['2/6', 25],
    ['3/1', false],
    ['3/2', 0],
    ['3/3', 100],
    ['3/4', 1],
    ['5/1', 0],
    ['5/2', 0],
    ['5/8', true],
    ['5/9', 0],
    ['6/1', 80],
    ['6/2', 500],
    ['7/1', true],
    ['8/1', true],
    ['9/1', false],
    ['10/1', false],
    ['12/1', 0],
    ['13/1', 1],
    ['13/2', false],
    ['13/3', 18],
    ['13/4', 28],
  ]);
  const writeLog = [];
  let actionCount = 0;

  const handler = async (url, init) => {
    const fields = init.body.data;
    const sn = signedNonce(TEST_SSECURITY, fields._nonce);
    const plain = JSON.parse(decryptRc4(sn, fields.data));
    if (url.includes('/miotspec/prop/get')) {
      const req = plain.params;
      const result = req.map((p) => {
        const k = `${p.siid}/${p.piid}`;
        return { did: p.did, siid: p.siid, piid: p.piid, code: 0, value: state.get(k) };
      });
      return { status: 200, body: encryptReply(fields._nonce, { code: 0, result }) };
    }
    if (url.includes('/miotspec/prop/set')) {
      const req = plain.params;
      writeLog.push(req.map((p) => ({ siid: p.siid, piid: p.piid, value: p.value })));
      const result = req.map((p) => {
        state.set(`${p.siid}/${p.piid}`, p.value);
        return { did: p.did, siid: p.siid, piid: p.piid, code: 0 };
      });
      return { status: 200, body: encryptReply(fields._nonce, { code: 0, result }) };
    }
    if (url.includes('/miotspec/action')) {
      actionCount += 1;
      return { status: 200, body: encryptReply(fields._nonce, { code: 0, result: { code: 0 } }) };
    }
    return { status: 200, body: encryptReply(fields._nonce, { code: 0, result: [] }) };
  };

  return {
    state,
    writeLog,
    getActionCount: () => actionCount,
    handler,
  };
}

async function seedUsers() {
  await kv.set(sessionKeyFor('aquarium'), makeAqSession());
  await kv.set(AUTH_REGISTRY_KEY, {
    mode: 'invite',
    ownerId: '1',
    maxUsers: 20,
    users: {
      1: {
        userId: 1,
        chatId: 11,
        role: 'owner',
        active: true,
        revoked: false,
        subscriptions: ['kettle', 'aquarium'],
        notificationsEnabled: true,
      },
      2: {
        userId: 2,
        chatId: 22,
        role: 'member',
        active: true,
        revoked: false,
        subscriptions: ['kettle'],
        notificationsEnabled: true,
      },
      3: {
        userId: 3,
        chatId: 33,
        role: 'member',
        active: true,
        revoked: false,
        subscriptions: ['aquarium'],
        notificationsEnabled: true,
      },
    },
  });
  await kv.set(pinKey(11), {
    chatId: 11,
    userId: 1,
    active: true,
    pinned: true,
    replyKbRemoved: true,
    replyKbRemovedVersion: 2,
    pinnedMessageId: 101,
    screen: 'dash',
    activeTab: 'aquarium',
    lastHash: '',
    updatedAt: 1,
  });
  await kv.set(pinKey(22), {
    chatId: 22,
    userId: 2,
    active: true,
    pinned: true,
    replyKbRemoved: true,
    replyKbRemovedVersion: 2,
    pinnedMessageId: 202,
    screen: 'dash',
    activeTab: 'kettle',
    lastHash: '',
    updatedAt: 1,
  });
}

beforeEach(() => {
  resetMocks();
});

test('Default aquarium schedule matches exact user specification (everyday UTC+3)', () => {
  const cfg = defaultAquariumScheduleConfig();
  assert.equal(cfg.tzOffsetMin, 180);
  assert.equal(cfg.slots.length, 4);

  const byId = new Map(cfg.slots.map((s) => [s.id, s]));
  assert.deepEqual(byId.get('pump_day'), {
    id: 'pump_day',
    type: 'pump',
    name: 'Помпа днём',
    enabled: true,
    time: '07:00',
    days: [1, 2, 3, 4, 5, 6, 7],
    waterPump: true,
    pumpFlux: 1,
  });
  assert.deepEqual(byId.get('pump_night'), {
    id: 'pump_night',
    type: 'pump',
    name: 'Помпа ночью',
    enabled: true,
    time: '23:00',
    days: [1, 2, 3, 4, 5, 6, 7],
    waterPump: true,
    pumpFlux: 0,
  });
  assert.deepEqual(byId.get('light_day'), {
    id: 'light_day',
    type: 'light',
    name: 'Свет днём',
    enabled: true,
    time: '07:00',
    days: [1, 2, 3, 4, 5, 6, 7],
    lightOn: true,
    lightMode: 0,
    lightBrightness: 100,
  });
  assert.deepEqual(byId.get('light_night'), {
    id: 'light_night',
    type: 'light',
    name: 'Свет ночью',
    enabled: true,
    time: '21:00',
    days: [1, 2, 3, 4, 5, 6, 7],
    lightOn: false,
    lightMode: 0,
    lightBrightness: 100,
  });
});

test('48-hour simulation (2880 ticks): edge triggers, manual override preservation, and idempotency', async () => {
  await seedUsers();
  const fake = makeFakeAqDevice();
  setFetchHandler(fake.handler);

  // Start Sunday 2026-12-27 00:00 UTC+3 (= 2026-12-26 21:00 UTC) so we cross midnight AND Sunday->Monday.
  const startUtcMs = Date.UTC(2026, 11, 26, 21, 0, 0);
  const events = [];

  for (let m = 0; m < 2880; m += 1) {
    const nowSec = Math.floor((startUtcMs + m * 60000) / 1000);
    const localDate = new Date((nowSec + 180 * 60) * 1000);
    const hhmm = `${String(localDate.getUTCHours()).padStart(2, '0')}:${String(localDate.getUTCMinutes()).padStart(2, '0')}`;
    const dayIdx = Math.floor(m / 1440);

    // Simulate user dimming light to 35% at day 0 13:00 and turning pump to L1 at day 0 18:00.
    if (dayIdx === 0 && hhmm === '13:00') {
      fake.state.set('3/3', 35);
    }
    if (dayIdx === 0 && hhmm === '18:00') {
      fake.state.set('2/3', 0);
    }

    const taskOffset = getEnqueuedTasks().length;
    await tickTask({}, { task: { schedule: { name: 'kettle-tick', time: nowSec } } });
    const enqueued = getEnqueuedTasks().slice(taskOffset);

    const aqJobs = enqueued.filter((t) => t.name === 'aq_sched_run');
    for (const job of aqJobs) {
      await aqSchedRunTask(job.input);
      events.push({ dayIdx, hhmm, slotIds: [...job.input.slotIds].sort(), lightBr: fake.state.get('3/3'), lightOn: fake.state.get('3/1'), flux: fake.state.get('2/3') });
    }

    // Background poll must NEVER overwrite manual settings.
    const pollJobs = enqueued.filter((t) => t.name === 'poll_aquarium');
    for (const pJob of pollJobs) {
      await pollAquariumTask(pJob.input);
    }

    // Verify manual dim stayed intact from 13:01 until 20:59!
    if (dayIdx === 0 && hhmm === '20:59') {
      assert.equal(fake.state.get('3/3'), 35, 'Manual dim must survive polls and daytime ticks until 21:00');
      assert.equal(fake.state.get('3/1'), true, 'Light must still be on at 20:59');
      assert.equal(fake.state.get('2/3'), 0, 'Manual pump change must survive until 23:00');
    }
    // At 21:00 light turns OFF without touching brightness/mode or pump!
    if (dayIdx === 0 && hhmm === '21:00') {
      const lastWrite = fake.writeLog[fake.writeLog.length - 1];
      assert.deepEqual(lastWrite, [{ siid: 3, piid: 1, value: false }], 'Night light-off must ONLY write 3/1=false');
    }
    // At 23:00 pump quiets without touching light!
    if (dayIdx === 0 && hhmm === '23:00') {
      const lastWrite = fake.writeLog[fake.writeLog.length - 1];
      assert.deepEqual(lastWrite, [
        { siid: 2, piid: 2, value: true },
        { siid: 2, piid: 3, value: 0 },
      ], 'Night pump transition must NOT touch light props');
    }
    // At Day 1 07:00 both pump L2 and bright white 100% are restored together!
    if (dayIdx === 1 && hhmm === '07:00') {
      assert.equal(fake.state.get('3/1'), true);
      assert.equal(fake.state.get('3/2'), 0);
      assert.equal(fake.state.get('3/3'), 100);
      assert.equal(fake.state.get('2/3'), 1);
    }
  }

  // Expect exactly 3 transition minutes per day (07:00 combined, 21:00 light, 23:00 pump) => 6 total in 48h.
  assert.equal(events.length, 6);
  assert.deepEqual(
    events.map((e) => `${e.dayIdx}:${e.hhmm}:${e.slotIds.join('+')}`),
    [
      '0:07:00:light_day+pump_day',
      '0:21:00:light_night',
      '0:23:00:pump_night',
      '1:07:00:light_day+pump_day',
      '1:21:00:light_night',
      '1:23:00:pump_night',
    ],
  );

  // Idempotency stress: calling tick 5 times on an already-fired transition minute emits 0 duplicate jobs.
  const firedSec = Math.floor(Date.UTC(2026, 11, 27, 4, 0, 0) / 1000); // Sun 07:00 UTC+3
  const idemOffset = getEnqueuedTasks().length;
  for (let i = 0; i < 5; i += 1) {
    await tickTask({}, { task: { schedule: { name: 'kettle-tick', time: firedSec } } });
  }
  assert.equal(getEnqueuedTasks().slice(idemOffset).filter((t) => t.name === 'aq_sched_run').length, 0);
});

test('computeActiveAquariumState across all day/week boundaries and ignores feed slots', async () => {
  const cfg = defaultAquariumScheduleConfig();
  cfg.slots.push({
    id: 'feed_am',
    type: 'feed',
    name: 'Корм',
    enabled: true,
    time: '09:00',
    days: [1, 2, 3, 4, 5, 6, 7],
    feedMeasure: 2,
  });

  const cases = [
    // [UTC+3 YYYY-MM-DD HH:MM, expectedLightOn, expectedFlux]
    [[2026, 11, 28, 0, 0], false, 0],   // Mon 00:00 (after Sun 23:00)
    [[2026, 11, 28, 2, 30], false, 0],  // Mon 02:30 (still Sun 23:30 UTC!)
    [[2026, 11, 28, 6, 59], false, 0],  // Mon 06:59
    [[2026, 11, 28, 7, 0], true, 1],    // Mon 07:00
    [[2026, 11, 31, 16, 17], true, 1],  // Thu 16:17
    [[2026, 11, 31, 20, 59], true, 1],  // Thu 20:59
    [[2026, 11, 31, 21, 0], false, 1],  // Thu 21:00
    [[2026, 11, 31, 22, 59], false, 1], // Thu 22:59
    [[2026, 11, 31, 23, 0], false, 0],  // Thu 23:00
    [[2026, 11, 31, 23, 59], false, 0], // Thu 23:59
  ];

  for (const [[y, mo, d, h, mi], expLightOn, expFlux] of cases) {
    const utcMs = Date.UTC(y, mo, d, h, mi, 0) - 180 * 60000;
    const active = computeActiveAquariumState(cfg, utcMs);
    assert.equal(active.changes.lightOn, expLightOn, `lightOn mismatch at ${y}-${mo + 1}-${d} ${h}:${mi}`);
    assert.equal(active.changes.pumpFlux, expFlux, `pumpFlux mismatch at ${y}-${mo + 1}-${d} ${h}:${mi}`);
    assert.equal(active.changes.waterPump, true);
    assert.equal(active.changes.feedMeasure, undefined, 'feed slots must never be applied by applyCurrent');
  }
});

test('CAS concurrency stress: 12 simultaneous mutations converge with zero lost updates', async () => {
  await kv.set(AQ_SCHED_CONFIG_KEY, defaultAquariumScheduleConfig());

  const tasks = [
    addAquariumSlot('light'),
    addAquariumSlot('pump'),
    addAquariumSlot('feed'),
    addAquariumSlot('light'),
    updateAquariumSlot('light_day', { lightBrightness: 88 }),
    updateAquariumSlot('pump_night', { time: '22:30' }),
    toggleAquariumSlot('light_night'),
    toggleAquariumSlotDay('pump_day', 7),
    addAquariumSlot('feed'),
    updateAquariumSlot('light_day', { lightMode: 1 }),
    addAquariumSlot('pump'),
    addAquariumSlot('light'),
  ];

  const results = await Promise.all(tasks);
  assert.ok(results.every(Boolean), 'All concurrent CAS operations should succeed');

  const finalCfg = await getAquariumScheduleConfig();
  // 4 default + 7 added = 11 slots
  assert.equal(finalCfg.slots.length, 11);
  assert.equal(finalCfg.slots.find((s) => s.id === 'light_day').lightBrightness, 88);
  assert.equal(finalCfg.slots.find((s) => s.id === 'light_day').lightMode, 1);
  assert.equal(finalCfg.slots.find((s) => s.id === 'pump_night').time, '22:30');
  assert.equal(finalCfg.slots.find((s) => s.id === 'light_night').enabled, false);
  assert.deepEqual(finalCfg.slots.find((s) => s.id === 'pump_day').days, [1, 2, 3, 4, 5, 6]);
});

test('Security, fuzzing, slot cap, overlapping feed cap, and hostile inputs', async () => {
  await seedUsers();
  const fake = makeFakeAqDevice();
  setFetchHandler(fake.handler);

  // 1. Unsubscribed user (id=2) blocked on every new aq:* callback (0 writes).
  for (const data of ['aq:sch', 'aq:sa:light', 'aq:sapply', 'aq:md:0', 'aq:tmin:+1', 'aq:lm', 'aq:br:50', 'aq:pwr']) {
    await handleCallback({ id: `u_${data}`, from: { id: 2 }, message: { chat: { id: 22, type: 'private' }, message_id: 202 }, data });
  }
  assert.equal(fake.writeLog.length, 0);
  assert.equal(await kv.get(AQ_SCHED_CONFIG_KEY), null);

  // 2. Hostile / malformed callbacks from authorized user (id=1) cause 0 crashes and 0 bad writes.
  for (const data of [
    'aq:md:2',
    'aq:md:__proto__',
    'aq:br:999',
    'aq:br:0',
    'aq:br:NaN',
    'aq:fs:9',
    'aq:sa:__proto__',
    'aq:se:missing',
    'aq:sdel:missing',
    'aq:st:missing',
    'aq:ste:missing',
    'aq:spw:missing',
    'aq:slw:missing',
    'aq:sfd:light_day:9',
    'aq:sd:light_day:8',
    'aq:sdp:light_day:bad',
    'aq:tmin:+99',
  ]) {
    await handleCallback({ id: `h_${data}`, from: { id: 1 }, message: { chat: { id: 11, type: 'private' }, message_id: 101 }, data });
  }
  assert.equal(fake.writeLog.length, 0);

  // 3. Temperature bounds validation: min >= max must fail cleanly.
  await assert.rejects(() => setAquariumTempBounds(28, 28), /меньше верхнего/);
  await assert.rejects(() => setAquariumTempBounds(30, 20), /меньше верхнего/);

  // 4. Hostile FSM inputs rejected cleanly.
  await setFsm(1, 'aq_sched_time', { slotId: 'light_day' });
  await handleMessage({ message_id: 50, chat: { id: 11, type: 'private' }, from: { id: 1 }, text: '25:99' });
  await handleMessage({ message_id: 51, chat: { id: 11, type: 'private' }, from: { id: 1 }, text: 'a'.repeat(5000) });
  assert.equal((await getAquariumScheduleConfig()).slots.find((s) => s.id === 'light_day').time, '07:00');

  await setFsm(1, 'aq_bright_input', {});
  await handleMessage({ message_id: 52, chat: { id: 11, type: 'private' }, from: { id: 1 }, text: '0' });
  await handleMessage({ message_id: 53, chat: { id: 11, type: 'private' }, from: { id: 1 }, text: '101' });
  await handleMessage({ message_id: 54, chat: { id: 11, type: 'private' }, from: { id: 1 }, text: 'abc' });
  assert.equal(fake.writeLog.length, 0);

  // Valid FSM brightness and time inputs succeed.
  await handleMessage({ message_id: 55, chat: { id: 11, type: 'private' }, from: { id: 1 }, text: '42' });
  assert.equal(fake.state.get('3/3'), 42);

  await setFsm(1, 'aq_sched_time', { slotId: 'light_day' });
  await handleMessage({ message_id: 56, chat: { id: 11, type: 'private' }, from: { id: 1 }, text: '06:45' });
  assert.equal((await getAquariumScheduleConfig()).slots.find((s) => s.id === 'light_day').time, '06:45');

  // 5. Slot cap (MAX_AQ_SLOTS = 12) enforced.
  let cfg = await getAquariumScheduleConfig();
  while (cfg.slots.length < MAX_AQ_SLOTS) {
    const r = await addAquariumSlot('light');
    assert.equal(r.ok, true);
    cfg = r.config;
  }
  const overCap = await addAquariumSlot('pump');
  assert.equal(overCap.ok, false);
  assert.equal(overCap.reason, 'LIMIT');

  // Clean deletion works.
  const delRes = await deleteAquariumSlot(cfg.slots[cfg.slots.length - 1].id);
  assert.equal(delRes.ok, true);
  assert.equal(delRes.config.slots.length, MAX_AQ_SLOTS - 1);

  // 6. Overlapping feed slots cap to a single max portion (1..3) and cooldown prevents double feed.
  const merged = mergeAquariumSlotsToBatch([
    { id: 'f1', type: 'feed', enabled: true, feedMeasure: 1 },
    { id: 'f2', type: 'feed', enabled: true, feedMeasure: 3 },
    { id: 'l1', type: 'light', enabled: true, lightOn: false, lightMode: 7, lightBrightness: 50 },
  ]);
  assert.equal(merged.feedMeasure, 3);
  assert.deepEqual(merged.changes, { lightOn: false });
});

test('aq_sched_run retries transient NETWORK error once and isolates 403 alert errors', async () => {
  await seedUsers();
  const fake = makeFakeAqDevice();
  let setAttempts = 0;
  setFetchHandler(async (url, init) => {
    if (url.includes('/miotspec/prop/set')) {
      setAttempts += 1;
      if (setAttempts === 1) throw new Error('simulated transient disconnect');
    }
    return fake.handler(url, init);
  });

  // Mode A: applyCurrent with initDefaults succeeds after 1 transient retry.
  const thu1617 = Math.floor((Date.UTC(2026, 11, 31, 16, 17, 0) - 180 * 60000) / 1000);
  const resOk = await aqSchedRunTask({ applyCurrent: true, initDefaults: true, disableDnd: true, nowSec: thu1617 });
  assert.equal(resOk.ok, true);
  assert.equal(setAttempts, 2);
  assert.equal(resOk.state.lightOn, true);
  assert.equal(resOk.state.lightMode, 0);
  assert.equal(resOk.state.lightBrightness, 100);
  assert.equal(resOk.state.pumpFlux, 1);
  assert.equal(resOk.state.dnd, false);

  // Persistent failure sends error alert to aquarium subscribers (ignoring 403 for user 1) and does not crash.
  setFetchHandler(async () => {
    throw new Error('cloud down');
  });
  setApiHandler(async (method, params) => {
    if (method === 'sendMessage' && params.chat_id === 11) {
      throw new BotApiError(403, 'Forbidden: bot was blocked by the user', 'sendMessage');
    }
    return { message_id: 999, chat: { id: params.chat_id } };
  });

  const resErr = await aqSchedRunTask({ slotIds: ['light_night'], nowSec: thu1617 });
  assert.equal(resErr.ok, false);
  const alerts = getApiCalls('sendMessage').filter((c) => c.params.text && c.params.text.includes('сбой расписания'));
  assert.ok(alerts.some((c) => c.params.chat_id === 33), 'Active subscriber 33 must receive alert despite 403 on chat 11');
  assert.ok(!alerts.some((c) => c.params.chat_id === 22), 'Unsubscribed user 22 must NOT receive aquarium alert');
});

test('All Aquarium views respect callback_data <= 64 UTF-8 bytes and contain zero middle dots', () => {
  const cfg = defaultAquariumScheduleConfig();
  const snap = {
    online: true,
    on: true,
    waterPump: true,
    pumpFlux: 1,
    pumpFluxLabel: 'Уровень 2',
    waterPumpStatus: 2,
    waterPumpStatusLabel: 'Работает',
    temperature: 25,
    lightOn: true,
    lightMode: 0,
    lightModeLabel: 'Дневной',
    lightBrightness: 100,
    flowSpeed: 1,
    filterPct: 80,
    filterHours: 500,
    todayFeededNum: 1,
    alarm: true,
    indicatorLight: true,
    childLock: false,
    dnd: false,
    feedProtectSwitch: true,
    tempWarnSwitch: true,
    tempWarnMin: 18,
    tempWarnMax: 28,
    exceptionTrigger: 0,
  };

  const views = [
    buildAquariumDashboardView(snap, cfg),
    buildAquariumLightView(snap),
    buildAquariumSettingsView(snap),
    buildAquariumScheduleListView(cfg),
    ...cfg.slots.map((s) => buildAquariumSlotEditView(s)),
  ];

  const enc = new TextEncoder();
  for (const view of views) {
    assert.ok(!view.text.includes('\u00b7'), `Middle dot found in view text: ${view.text}`);
    for (const row of view.reply_markup.inline_keyboard) {
      for (const btn of row) {
        assert.ok(!btn.text.includes('\u00b7'), `Middle dot found in button: ${btn.text}`);
        const bytes = enc.encode(btn.callback_data).length;
        assert.ok(bytes <= 64, `callback_data exceeds 64 UTF-8 bytes (${bytes}): ${btn.callback_data}`);
      }
    }
  }
});

test('applyAquariumBatch rejects partial firmware errors without corrupting snapshot', async () => {
  await kv.set(sessionKeyFor('aquarium'), makeAqSession());
  setFetchHandler(async (url, init) => {
    const fields = init.body.data;
    if (url.includes('/miotspec/prop/set')) {
      return {
        status: 200,
        body: encryptReply(fields._nonce, {
          code: 0,
          result: [{ did: 'did_aq_1', siid: 3, piid: 1, code: -704042011 }],
        }),
      };
    }
    return { status: 200, body: encryptReply(fields._nonce, { code: 0, result: [] }) };
  });

  await assert.rejects(() => applyAquariumBatch({ lightOn: true, lightBrightness: 100 }));
});

test('applyAquariumBatch falls back to sequential writes, tolerates matching no-ops, and reports exact failing siid/piid', async () => {
  await kv.set(sessionKeyFor('aquarium'), makeAqSession());
  const fake = makeFakeAqDevice();
  let mode = 'batch_reject_light_params';

  setFetchHandler(async (url, init) => {
    const fields = init.body.data;
    const sn = signedNonce(TEST_SSECURITY, fields._nonce);
    const plain = JSON.parse(decryptRc4(sn, fields.data));

    if (url.includes('/miotspec/prop/set')) {
      const req = plain.params;
      if (mode === 'batch_reject_light_params' && req.length > 1) {
        const result = req.map((p) => {
          if (p.siid === 3 && (p.piid === 2 || p.piid === 3)) {
            return { did: p.did, siid: p.siid, piid: p.piid, code: -704040001 };
          }
          fake.state.set(`${p.siid}/${p.piid}`, p.value);
          return { did: p.did, siid: p.siid, piid: p.piid, code: 0 };
        });
        return { status: 200, body: encryptReply(fields._nonce, { code: 0, result }) };
      }
      if (mode === 'noop_dnd_already_false' && req.some((p) => p.siid === 10 && p.piid === 1)) {
        const result = req.map((p) =>
          p.siid === 10 && p.piid === 1
            ? { did: p.did, siid: p.siid, piid: p.piid, code: -704040001 }
            : { did: p.did, siid: p.siid, piid: p.piid, code: 0 },
        );
        return { status: 200, body: encryptReply(fields._nonce, { code: 0, result }) };
      }
      if (mode === 'real_fail_brightness' && req.some((p) => p.siid === 3 && p.piid === 3)) {
        const result = req.map((p) =>
          p.siid === 3 && p.piid === 3
            ? { did: p.did, siid: p.siid, piid: p.piid, code: -704040001 }
            : { did: p.did, siid: p.siid, piid: p.piid, code: 0 },
        );
        return { status: 200, body: encryptReply(fields._nonce, { code: 0, result }) };
      }
    }
    return fake.handler(url, init);
  });

  // 1. Batch rejects 3/2 & 3/3, sequential retry after 3/1=true succeeds cleanly.
  const s1 = await applyAquariumBatch({ lightOn: true, lightMode: 0, lightBrightness: 85 });
  assert.equal(s1.lightOn, true);
  assert.equal(s1.lightMode, 0);
  assert.equal(s1.lightBrightness, 85);

  // 2. Firmware rejects writing 10/1=false because live dnd is already false => succeeds.
  fake.state.set('10/1', false);
  mode = 'noop_dnd_already_false';
  const s2 = await applyAquariumBatch({ dnd: false });
  assert.equal(s2.dnd, false);

  // 3. Real failure where live brightness (85) != target (40) throws exact siid/piid & code.
  mode = 'real_fail_brightness';
  await assert.rejects(
    () => applyAquariumBatch({ lightOn: true, lightBrightness: 40 }),
    /3\/3.*-704040001/,
  );
});
