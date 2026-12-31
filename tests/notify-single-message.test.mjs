import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import {
  AQ_SCHED_CONFIG_KEY,
  defaultAquariumScheduleConfig,
} from '../tgcloud/lib/aquarium_scheduler.js';
import { AUTH_REGISTRY_KEY } from '../tgcloud/lib/auth.js';
import {
  clearAllDeviceNotificationsForChat,
  dispatchNotifications,
  notifyLastMsgKey,
} from '../tgcloud/lib/notify.js';
import { encryptRc4, sessionKeyFor, signedNonce } from '../tgcloud/lib/xiaomi.js';
import aqSchedRunTask from '../tgcloud/tasks/aq_sched_run.js';
import {
  BotApiError,
  getApiCalls,
  kv,
  resetMocks,
  setApiHandler,
  setFetchHandler,
} from './mock-sdk.mjs';

const TEST_SSECURITY = Buffer.from('0123456789abcdef', 'utf8').toString('base64');

function encryptReply(nonce, obj) {
  return encryptRc4(signedNonce(TEST_SSECURITY, nonce), JSON.stringify(obj));
}

beforeEach(() => {
  resetMocks();
});

test('Single latest message per device: kettle chain replaces previous without touching vacuum/aquarium', async () => {
  const user = [{ userId: 1, chatId: 11, notificationsEnabled: true }];

  // 1. Kettle scheduled start -> msg A
  await dispatchNotifications('kettle', [{ kind: 'kettle_schedule', text: '⏰ Запущено по расписанию: Чёрный чай (08:50)' }], { users: user });
  const k1 = await kv.get(notifyLastMsgKey('kettle', 11));
  assert.ok(k1.messageId);
  assert.equal(getApiCalls('deleteMessage').length, 0);

  // 2. Kettle tea ready (keep_warm) -> deletes msg A, saves msg B
  await dispatchNotifications('kettle', [{ kind: 'brew_done_keep_warm', text: '☕ Чайник: «Чёрный чай» готов' }], { users: user });
  const k2 = await kv.get(notifyLastMsgKey('kettle', 11));
  assert.notEqual(k2.messageId, k1.messageId);
  assert.deepEqual(
    getApiCalls('deleteMessage').map((c) => c.params.message_id),
    [k1.messageId],
  );

  // 3. Kettle keep_warm done -> deletes msg B, saves msg C
  await dispatchNotifications('kettle', [{ kind: 'keep_warm_done', text: '♨️ Чайник: автоподогрев завершён' }], { users: user });
  const k3 = await kv.get(notifyLastMsgKey('kettle', 11));
  assert.notEqual(k3.messageId, k2.messageId);
  assert.deepEqual(
    getApiCalls('deleteMessage').map((c) => c.params.message_id),
    [k1.messageId, k2.messageId],
  );

  // 4. Vacuum & Aquarium send their own messages -> MUST NOT delete kettle msg C!
  await dispatchNotifications('vacuum', [{ kind: 'vac_clean_done', text: '🤖 Пылесос: уборка завершена' }], { users: user });
  await dispatchNotifications('aquarium', [{ kind: 'aq_schedule_done', text: '🐟 Аквариум: по расписанию (21:00) — Свет выкл.' }], { users: user });
  assert.equal(getApiCalls('deleteMessage').length, 2, 'Sending vacuum/aquarium must NOT delete kettle message');

  const v1 = await kv.get(notifyLastMsgKey('vacuum', 11));
  const a1 = await kv.get(notifyLastMsgKey('aquarium', 11));
  assert.ok(v1.messageId && a1.messageId);
  assert.notEqual(v1.messageId, k3.messageId);
  assert.notEqual(a1.messageId, k3.messageId);

  // 5. Next vacuum alert deletes ONLY v1, leaving k3 and a1 intact.
  await dispatchNotifications('vacuum', [{ kind: 'vac_fault', text: '⚠️ Пылесос: Уборка завершена — снимите и промойте тряпки.' }], { users: user });
  assert.deepEqual(
    getApiCalls('deleteMessage').map((c) => c.params.message_id),
    [k1.messageId, k2.messageId, v1.messageId],
  );
  assert.equal((await kv.get(notifyLastMsgKey('kettle', 11))).messageId, k3.messageId);
  assert.equal((await kv.get(notifyLastMsgKey('aquarium', 11))).messageId, a1.messageId);
});

test('Multi-user independence, simultaneous coalescing, and send/delete failure resilience', async () => {
  const users = [
    { userId: 1, chatId: 11, notificationsEnabled: true },
    { userId: 2, chatId: 22, notificationsEnabled: true },
  ];

  // Simultaneous events for the same device coalesce into ONE sendMessage per user.
  const d1 = await dispatchNotifications(
    'aquarium',
    [
      { kind: 'aq_schedule_done', text: '🐟 Аквариум: по расписанию (09:00) — Свет: Дневной 100%.' },
      { kind: 'aq_schedule_feed', text: '🍤 Аквариум: покормлено по расписанию (×1).' },
    ],
    { users },
  );
  assert.equal(d1.sent, 2);
  assert.equal(getApiCalls('sendMessage').length, 2);
  const firstMsg = getApiCalls('sendMessage')[0].params.text;
  assert.ok(firstMsg.includes('Свет: Дневной 100%'));
  assert.ok(firstMsg.includes('покормлено по расписанию'));

  const u1Old = (await kv.get(notifyLastMsgKey('aquarium', 11))).messageId;
  const u2Old = (await kv.get(notifyLastMsgKey('aquarium', 22))).messageId;

  // Chat 11 gets 403 -> its old message is NOT deleted; chat 22 deleteMessage throws -> delivery still succeeds!
  setApiHandler(async (method, params) => {
    if (method === 'sendMessage' && params.chat_id === 11) {
      throw new BotApiError(403, 'Forbidden: bot was blocked', method);
    }
    if (method === 'deleteMessage' && params.chat_id === 22) {
      throw new BotApiError(400, 'Bad Request: message to delete not found', method);
    }
    return undefined;
  });

  const d2 = await dispatchNotifications('aquarium', [{ kind: 'aq_schedule_done', text: '🐟 Аквариум: Свет выкл.' }], { users });
  assert.equal(d2.sent, 1);
  assert.equal(d2.forbidden, 1);
  assert.equal(d2.errors, 0);
  // Old message for blocked chat 11 was NOT deleted.
  assert.ok(!getApiCalls('deleteMessage').some((c) => c.params.chat_id === 11 && c.params.message_id === u1Old));
  assert.equal((await kv.get(notifyLastMsgKey('aquarium', 11))).messageId, u1Old);
  // Chat 22 moved forward to its new message ID despite failed delete.
  assert.notEqual((await kv.get(notifyLastMsgKey('aquarium', 22))).messageId, u2Old);
});

test('aq_sched_run sends replacement notification on scheduled light transition and logout clears all 3', async () => {
  await kv.set(sessionKeyFor('aquarium'), {
    userId: '10001',
    ssecurity: TEST_SSECURITY,
    serviceToken: 'tok',
    passToken: 'pass',
    did: 'did_aq',
    region: 'cn',
    model: 'xiaomi.fishbowl.m200',
  });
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
        subscriptions: ['kettle', 'vacuum', 'aquarium'],
        notificationsEnabled: true,
      },
    },
  });
  await kv.set(AQ_SCHED_CONFIG_KEY, defaultAquariumScheduleConfig());

  setFetchHandler(async (url, init) => {
    const fields = init.body.data;
    if (url.includes('/miotspec/prop/set')) {
      return { status: 200, body: encryptReply(fields._nonce, { code: 0, result: [{ siid: 3, piid: 1, code: 0 }] }) };
    }
    if (url.includes('/miotspec/prop/get')) {
      return { status: 200, body: encryptReply(fields._nonce, { code: 0, result: [{ siid: 3, piid: 1, code: 0, value: false }, { siid: 2, piid: 6, code: 0, value: 24 }] }) };
    }
    return { status: 200, body: encryptReply(fields._nonce, { code: 0, result: [] }) };
  });

  // 07:00 light+pump transition sends 1 aquarium message.
  const r1 = await aqSchedRunTask({ slotIds: ['light_day', 'pump_day'] });
  assert.equal(r1.ok, true);
  const firstAqId = (await kv.get(notifyLastMsgKey('aquarium', 11))).messageId;
  assert.ok(firstAqId);

  // 21:00 light off sends new message and deletes the 07:00 message!
  const r2 = await aqSchedRunTask({ slotIds: ['light_night'] });
  assert.equal(r2.ok, true);
  const secondAqId = (await kv.get(notifyLastMsgKey('aquarium', 11))).messageId;
  assert.notEqual(secondAqId, firstAqId);
  assert.ok(getApiCalls('sendMessage').some((c) => c.params.text.includes('Свет выкл')));
  assert.ok(getApiCalls('deleteMessage').some((c) => c.params.chat_id === 11 && c.params.message_id === firstAqId));

  // Logout clears stored latest notification messages across all 3 devices.
  await kv.set(notifyLastMsgKey('kettle', 11), { messageId: 701, at: Date.now() });
  await kv.set(notifyLastMsgKey('vacuum', 11), { messageId: 702, at: Date.now() });
  await clearAllDeviceNotificationsForChat(11);
  assert.equal(await kv.get(notifyLastMsgKey('kettle', 11)), null);
  assert.equal(await kv.get(notifyLastMsgKey('vacuum', 11)), null);
  assert.equal(await kv.get(notifyLastMsgKey('aquarium', 11)), null);
  const deletedIds = getApiCalls('deleteMessage').map((c) => c.params.message_id);
  assert.ok(deletedIds.includes(701));
  assert.ok(deletedIds.includes(702));
  assert.ok(deletedIds.includes(secondAqId));
});
