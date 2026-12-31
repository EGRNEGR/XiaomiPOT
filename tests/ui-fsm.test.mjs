import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { beforeEach } from 'node:test';
import { fileURLToPath } from 'node:url';
import handleCallback from '../tgcloud/handlers/callback_query.js';
import handleMessage from '../tgcloud/handlers/message.js';
import { AUTH_REGISTRY_KEY } from '../tgcloud/lib/auth.js';
import { pinKey } from '../tgcloud/lib/pinned.js';
import { getScheduleConfig } from '../tgcloud/lib/scheduler.js';
import { XIAOMI_SESSION_KEY, decryptRc4, encryptRc4, signedNonce } from '../tgcloud/lib/xiaomi.js';
import { getApiCalls, kv, resetMocks, setFetchHandler } from './mock-sdk.mjs';

beforeEach(() => {
  resetMocks();
});

const SSEC = 'MDEyMzQ1Njc4OWFiY2RlZg==';

function setupKettleMock() {
  let basket = 0;
  setFetchHandler(async (url, init) => {
    const nonce = init.body.data._nonce;
    const sn = signedNonce(SSEC, nonce);
    if (url.includes('/miotspec/prop/get')) {
      return {
        status: 200,
        body: encryptRc4(sn, JSON.stringify({
          code: 0,
          result: [
            { siid: 2, piid: 1, code: 0, value: 1 },
            { siid: 2, piid: 2, code: 0, value: 0 },
            { siid: 2, piid: 3, code: 0, value: 3 },
            { siid: 2, piid: 9, code: 0, value: basket },
            { siid: 2, piid: 13, code: 0, value: 56 },
            { siid: 5, piid: 1, code: 0, value: true },
          ],
        })),
      };
    }
    if (url.includes('/miotspec/prop/set')) {
      return { status: 200, body: encryptRc4(sn, JSON.stringify({ code: 0, result: [{ code: 0 }] })) };
    }
    if (url.includes('/miotspec/action')) {
      const payload = JSON.parse(decryptRc4(sn, init.body.data.data));
      if (payload.params?.siid === 4 && payload.params?.aiid === 1) {
        basket = basket === 0 ? 1 : 0;
      }
      return { status: 200, body: encryptRc4(sn, JSON.stringify({ code: 0, result: { code: 0 } })) };
    }
    throw new Error(`Unexpected URL ${url}`);
  });
}

test('single unified pinned dashboard has 4-row grid, removes Reply Keyboard once, flips Start/Stop & Basket, and nests Delay & Logout', async () => {
  setupKettleMock();
  await kv.set(XIAOMI_SESSION_KEY, {
    userId: '1',
    ssecurity: SSEC,
    serviceToken: 'tok',
    region: 'cn',
    did: '555',
    model: 'xiaomi.health_pot.p1pro',
  });
  await kv.set(AUTH_REGISTRY_KEY, {
    mode: 'invite',
    ownerId: '10',
    maxUsers: 20,
    users: {
      10: { userId: 10, chatId: 10, role: 'owner', active: true, revoked: false },
      20: { userId: 20, chatId: 20, role: 'member', active: true, revoked: false },
    },
  });

  // Service pin notification must be auto-deleted with zero bot replies.
  await handleMessage({
    message_id: 77,
    chat: { id: 10 },
    from: { id: 999999, is_bot: true },
    pinned_message: { message_id: 50, text: 'status' },
  });
  assert.ok(getApiCalls('deleteMessage').some((c) => c.params.message_id === 77));
  assert.equal(getApiCalls('sendMessage').length, 0);

  // /start #1 sends remove_keyboard notice and DOES NOT immediately delete it (Android cached Reply Keyboard fix).
  await handleMessage({ message_id: 1, chat: { id: 10 }, from: { id: 10 }, text: '/start' });
  assert.ok(getApiCalls('deleteMessage').some((c) => c.params.message_id === 1));
  const rmCalls = getApiCalls('sendMessage').filter((c) => c.params.reply_markup?.remove_keyboard === true);
  assert.equal(rmCalls.length, 1);
  assert.equal(rmCalls[0].params.text, 'Обновил интерфейс — лишняя нижняя панель скрыта');

  const pinRec = await kv.get(pinKey(10));
  assert.ok(pinRec.pinnedMessageId);
  assert.equal(pinRec.replyKbRemoved, true);
  assert.equal(pinRec.replyKbRemovedVersion, 2);
  assert.ok(pinRec.kbNoticeMessageId, 'Notice message_id must be saved for deferred deletion');
  assert.ok(!getApiCalls('deleteMessage').some((c) => c.params.message_id === pinRec.kbNoticeMessageId), 'Notice must NOT be deleted immediately on /start #1');
  assert.equal(await kv.get('ui:menu:10'), null, 'No separate ui:menu record allowed');

  const firstNoticeId = pinRec.kbNoticeMessageId;

  const dashSend = getApiCalls('sendMessage').find((c) => Array.isArray(c.params.reply_markup?.inline_keyboard));
  const barSend = getApiCalls('sendMessage').find((c) => !c.params.reply_markup && c.params.disable_notification === true);
  assert.ok(barSend, 'Compact pinned bar must be sent with NO inline buttons');
  assert.equal(barSend.params.text, '🫖 Готов | 56 °C | старт 08:50');
  const kb = dashSend.params.reply_markup.inline_keyboard;
  assert.equal(kb.length, 4, 'Dashboard must have strictly 4 rows');
  assert.equal(kb[0][0].callback_data, 'preset:run');
  assert.equal(kb[0][0].text, '▶️ Чёрный чай');
  assert.equal(kb[1][0].callback_data, 'kettle:reheat');
  assert.equal(kb[1][1].callback_data, 'basket:toggle');
  assert.equal(kb[1][1].text, '🫖 Опустить');
  assert.equal(kb[2][0].callback_data, 'tea:menu');
  assert.equal(kb[2][1].callback_data, 'sched:menu');
  assert.equal(kb[3][0].callback_data, 'dash:refresh');
  assert.equal(kb[3][1].callback_data, 'set:menu');
  assert.equal(dashSend.params.text.split('\n')[0], '🫖 Готов, 56 °C, заварник поднят');

  // /start #2 deletes the old deferred kb notice, does NOT send a duplicate remove_keyboard, and sends fresh visible dashboard.
  const oldPinId = pinRec.pinnedMessageId;
  const sendsBeforeStart = getApiCalls('sendMessage').length;
  await handleMessage({ message_id: 2, chat: { id: 10 }, from: { id: 10 }, text: '/start' });
  assert.equal(getApiCalls('sendMessage').filter((c) => c.params.reply_markup?.remove_keyboard === true).length, 1);
  assert.ok(getApiCalls('deleteMessage').some((c) => c.params.message_id === firstNoticeId), 'Deferred kb notice must be deleted on next user action');
  assert.ok(getApiCalls('sendMessage').length > sendsBeforeStart, '/start must send fresh visible dashboard');
  assert.ok(getApiCalls('deleteMessage').some((c) => c.params.message_id === oldPinId), 'Old server copy must be deleted');
  const refreshedPinRec = await kv.get(pinKey(10));
  assert.equal(refreshedPinRec.kbNoticeMessageId, null);

  // Plain-text «старт» (without slash) also restores the fresh pinned dashboard and deletes the text message.
  const sendsBeforeRuStart = getApiCalls('sendMessage').length;
  await handleMessage({ message_id: 22, chat: { id: 10 }, from: { id: 10 }, text: 'старт' });
  assert.ok(getApiCalls('deleteMessage').some((c) => c.params.message_id === 22));
  assert.ok(getApiCalls('sendMessage').length > sendsBeforeRuStart);
  const finalPinRec = await kv.get(pinKey(10));
  const activePinId = finalPinRec.pinnedMessageId;
  assert.ok(activePinId !== oldPinId && activePinId !== refreshedPinRec.pinnedMessageId);

  // Inline button taps edit STRICTLY IN PLACE without unpinAll/recreate churn!
  const unpinsBeforeTaps = getApiCalls('unpinAllChatMessages').length;
  await handleCallback({ id: 'cb1', from: { id: 10 }, message: { chat: { id: 10 }, message_id: activePinId }, data: 'preset:run' });
  let lastEdit = getApiCalls('editMessageText').filter((c) => c.params.chat_id === 10).pop();
  assert.equal(lastEdit.params.reply_markup.inline_keyboard[0][0].callback_data, 'kettle:stop');

  // Stop flips Row 1 back to Quick Start.
  await handleCallback({ id: 'cbStop', from: { id: 10 }, message: { chat: { id: 10 }, message_id: activePinId }, data: 'kettle:stop' });
  lastEdit = getApiCalls('editMessageText').filter((c) => c.params.chat_id === 10).pop();
  assert.equal(lastEdit.params.reply_markup.inline_keyboard[0][0].callback_data, 'preset:run');

  // Reheat flips Row 1 to Stop.
  await handleCallback({ id: 'cbReheat', from: { id: 10 }, message: { chat: { id: 10 }, message_id: activePinId }, data: 'kettle:reheat' });
  lastEdit = getApiCalls('editMessageText').filter((c) => c.params.chat_id === 10).pop();
  assert.equal(lastEdit.params.reply_markup.inline_keyboard[0][0].callback_data, 'kettle:stop');

  // 1-tap Basket toggle flips button text directly without opening submenu.
  await handleCallback({ id: 'cbBasket', from: { id: 10 }, message: { chat: { id: 10 }, message_id: activePinId }, data: 'basket:toggle' });
  lastEdit = getApiCalls('editMessageText').filter((c) => c.params.chat_id === 10).pop();
  assert.equal(lastEdit.params.reply_markup.inline_keyboard[1][1].text, '🫖 Поднять');
  assert.equal(getApiCalls('unpinAllChatMessages').length, unpinsBeforeTaps, 'Inline taps must never recreate pin');

  // Schedule menu contains Delayed Start button.
  await handleCallback({ id: 'cbSched', from: { id: 10 }, message: { chat: { id: 10 }, message_id: activePinId }, data: 'sched:menu' });
  lastEdit = getApiCalls('editMessageText').filter((c) => c.params.chat_id === 10).pop();
  assert.ok(JSON.stringify(lastEdit.params.reply_markup).includes('delay:menu'));

  // FSM schedule time edit updates slot without redeploy.
  await handleCallback({ id: 'cbTime', from: { id: 10 }, message: { chat: { id: 10 }, message_id: activePinId }, data: 'sched:time:morning' });
  await handleMessage({ message_id: 3, chat: { id: 10 }, from: { id: 10 }, text: '09:15' });
  const cfg = await getScheduleConfig();
  assert.equal(cfg.slots[0].time, '09:15');

  // Settings contains Logout + Owner access button; Member does NOT see access button.
  await handleCallback({ id: 'cbSet', from: { id: 10 }, message: { chat: { id: 10 }, message_id: activePinId }, data: 'set:menu' });
  const ownerSet = getApiCalls('editMessageText').filter((c) => c.params.chat_id === 10).pop();
  assert.ok(JSON.stringify(ownerSet.params.reply_markup).includes('auth:logout'));
  assert.ok(JSON.stringify(ownerSet.params.reply_markup).includes('access:menu'));

  await handleCallback({ id: 'cbMemSet', from: { id: 20 }, message: { chat: { id: 20 }, message_id: 200 }, data: 'set:menu' });
  const memberSet = getApiCalls('editMessageText').filter((c) => c.params.chat_id === 20).pop();
  assert.ok(memberSet, 'Member settings should edit chat 20 unified pin in place');
  assert.ok(JSON.stringify(memberSet.params.reply_markup).includes('auth:logout'));
  assert.ok(!JSON.stringify(memberSet.params.reply_markup).includes('access:menu'));

  await handleCallback({ id: 'cbMemAcc', from: { id: 20 }, message: { chat: { id: 20 }, message_id: 200 }, data: 'access:menu' });
  assert.ok(getApiCalls('answerCallbackQuery').some((c) => c.params.callback_query_id === 'cbMemAcc' && c.params.text.includes('только владельцу')));

  // Verify no user-visible UI strings contain «пульт» and no ReplyKeyboardMarkup exists in tgcloud/.
  const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  for (const rel of ['tgcloud/lib/ui.js', 'tgcloud/lib/pinned.js', 'tgcloud/handlers/callback_query.js']) {
    const src = fs.readFileSync(path.join(rootDir, rel), 'utf8');
    assert.ok(!/пульт/i.test(src), `Found "пульт" in ${rel}`);
    assert.ok(!/ReplyKeyboardMarkup|["']keyboard["']\s*:/i.test(src), `Found ReplyKeyboardMarkup in ${rel}`);
  }
});
