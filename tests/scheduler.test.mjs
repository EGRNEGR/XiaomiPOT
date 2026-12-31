import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { AUTH_REGISTRY_KEY } from '../tgcloud/lib/auth.js';
import {
  claimSlotRun,
  computeNextRun,
  defaultScheduleConfig,
  findDueSlots,
  formatCountdownRun,
  parseHHMM,
  saveScheduleConfig,
  toLocalParts,
} from '../tgcloud/lib/scheduler.js';
import { XIAOMI_SESSION_KEY, encryptRc4, signedNonce } from '../tgcloud/lib/xiaomi.js';
import tickTask from '../tgcloud/tasks/tick.js';
import { getApiCalls, kv, resetMocks, setFetchHandler } from './mock-sdk.mjs';

beforeEach(() => {
  resetMocks();
});

test('UTC+3 math, parseHHMM, and nextRun calculation', () => {
  assert.deepEqual(parseHHMM('8:50'), { hour: 8, minute: 50, hhmm: '08:50' });
  assert.equal(parseHHMM('25:00'), null);
  assert.equal(parseHHMM('08:99'), null);

  // 2026-12-30 05:00 UTC = 2026-12-30 08:00 UTC+3 (Wednesday)
  const morningUtcMs = Date.UTC(2026, 11, 30, 5, 0, 0);
  const local = toLocalParts(morningUtcMs, 180);
  assert.equal(local.hhmm, '08:00');
  assert.equal(local.weekday, 3);

  const cfg = defaultScheduleConfig();
  const nextToday = computeNextRun(cfg, morningUtcMs);
  assert.equal(nextToday.isToday, true);
  assert.equal(nextToday.diffMin, 50);
  assert.ok(formatCountdownRun(nextToday).includes('50 мин'));
  assert.ok(formatCountdownRun(nextToday).includes('сегодня в 08:50'));
  assert.ok(!formatCountdownRun(nextToday).includes('\u00b7'));

  // 2026-12-30 06:00 UTC = 09:00 UTC+3 (after 08:50) -> tomorrow
  const afterUtcMs = Date.UTC(2026, 11, 30, 6, 0, 0);
  const nextTomorrow = computeNextRun(cfg, afterUtcMs);
  assert.equal(nextTomorrow.isTomorrow, true);
  assert.equal(nextTomorrow.hhmm, '08:50');

  // Disabled schedule
  cfg.slots[0].enabled = false;
  assert.equal(computeNextRun(cfg, morningUtcMs), null);
  assert.equal(formatCountdownRun(null), 'Расписание выключено');
});

test('claimSlotRun and tick task guarantee strict idempotency against double start', async () => {
  assert.equal(await claimSlotRun('2026-12-30', 'morning', 1000), true);
  assert.equal(await claimSlotRun('2026-12-30', 'morning', 1001), false);

  const ssecurity = 'MDEyMzQ1Njc4OWFiY2RlZg==';
  await kv.set(XIAOMI_SESSION_KEY, {
    userId: '1',
    ssecurity,
    serviceToken: 'tok',
    region: 'cn',
    did: '999',
    model: 'xiaomi.health_pot.p1pro',
  });
  await kv.set(AUTH_REGISTRY_KEY, {
    mode: 'invite',
    ownerId: '10',
    maxUsers: 20,
    users: {
      10: { userId: 10, chatId: 10, role: 'owner', active: true, revoked: false },
    },
  });
  await saveScheduleConfig({
    tzOffsetMin: 180,
    slots: [
      {
        id: 'testslot',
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
  });

  let startActions = 0;
  setFetchHandler(async (url, init) => {
    const nonce = init.body.data._nonce;
    const sn = signedNonce(ssecurity, nonce);
    if (url.includes('/miotspec/prop/get')) {
      return {
        status: 200,
        body: encryptRc4(sn, JSON.stringify({
          code: 0,
          result: [
            { siid: 2, piid: 1, code: 0, value: 1 },
            { siid: 2, piid: 2, code: 0, value: 0 },
            { siid: 2, piid: 13, code: 0, value: 25 },
            { siid: 5, piid: 1, code: 0, value: true },
          ],
        })),
      };
    }
    if (url.includes('/miotspec/prop/set')) {
      return { status: 200, body: encryptRc4(sn, JSON.stringify({ code: 0, result: [{ code: 0 }] })) };
    }
    if (url.includes('/miotspec/action')) {
      startActions += 1;
      return { status: 200, body: encryptRc4(sn, JSON.stringify({ code: 0, result: { code: 0 } })) };
    }
    throw new Error(`Unexpected URL ${url}`);
  });

  // 2026-12-30 05:50 UTC = 08:50 UTC+3
  const nominalSec = Math.floor(Date.UTC(2026, 11, 30, 5, 50, 0) / 1000);
  const due = findDueSlots(defaultScheduleConfig(), nominalSec * 1000);
  assert.equal(due.length, 1);

  await tickTask({}, { task: { schedule: { name: 'kettle-tick', time: nominalSec } } });
  await tickTask({}, { task: { schedule: { name: 'kettle-tick', time: nominalSec } } });

  assert.equal(startActions, 1, 'Scheduled brew must fire exactly once');
  const notifyMsgs = getApiCalls('sendMessage').filter((c) => c.params.text.includes('Запущено по расписанию'));
  assert.equal(notifyMsgs.length, 1);
});
