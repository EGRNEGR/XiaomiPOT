import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import { AUTH_REGISTRY_KEY } from '../tgcloud/lib/auth.js';
import {
  buildClosedStatus,
  buildPinnedStatus,
  closeChatPin,
  pinKey,
  renderChatScreen,
  syncPinnedMessages,
} from '../tgcloud/lib/pinned.js';
import { computeNextRun, defaultScheduleConfig } from '../tgcloud/lib/scheduler.js';
import { BotApiError, getApiCalls, getEnqueuedTasks, kv, resetMocks, setApiHandler } from './mock-sdk.mjs';

beforeEach(() => {
  resetMocks();
});

test('buildPinnedStatus produces compact Line 1 + 2-3 clean lines for all states without middle dots', () => {
  const nowMs = Date.UTC(2026, 11, 30, 5, 0, 0); // 08:00 UTC+3
  const cfg = defaultScheduleConfig();
  const nextRun = computeNextRun(cfg, nowMs);

  const cases = [
    buildPinnedStatus(null, nextRun, nowMs, 180),
    buildPinnedStatus({ online: false, errorText: 'Чайник не в сети' }, nextRun, nowMs, 180),
    buildPinnedStatus({ online: true, fault: 2, faultLabel: 'Нет воды или сухой нагрев', temperature: 99, teaBasketLabel: 'Поднят', teaBasketStatus: 0 }, nextRun, nowMs, 180),
    buildPinnedStatus({ online: true, status: 2, fault: 0, cookMode: 3, cookModeLabel: 'Чёрный чай', temperature: 72, leftTime: 10, teaBasketStatus: 1, autoKeepWarm: true, keepWarmTemp: 65, keepWarmTime: 120 }, nextRun, nowMs, 180),
    buildPinnedStatus({ online: true, status: 3, fault: 0, cookMode: 2, cookModeLabel: 'Зелёный чай', temperature: 24, reservationLeftTime: 30, teaBasketStatus: 0, autoKeepWarm: false }, nextRun, nowMs, 180),
    buildPinnedStatus({ online: true, status: 4, fault: 0, cookMode: 3, cookModeLabel: 'Чёрный чай', temperature: 65, keepWarmTemp: 65, leftTime: 90, teaBasketStatus: 0 }, nextRun, nowMs, 180),
    buildPinnedStatus({ online: true, status: 1, fault: 0, cookMode: 3, temperature: 56, teaBasketStatus: 0 }, nextRun, nowMs, 180),
    buildPinnedStatus({ online: true, status: 1, fault: 0, cookMode: 3, temperature: 56, teaBasketStatus: 0 }, null, nowMs, 180),
    buildClosedStatus(),
  ];

  for (const txt of cases) {
    assert.ok(!txt.includes('\u00b7'), `Middle dot found in: ${txt}`);
    assert.ok(txt.split('\n').length <= 4, `Expected <= 4 lines, got: ${txt}`);
  }
  assert.ok(cases[0].includes('статус не получен'));
  assert.ok(cases[1].includes('Чайник не в сети'));
  assert.ok(cases[2].includes('нет воды'));
  assert.ok(cases[3].includes('10 мин | до 08:10'));
  assert.ok(cases[4].includes('30 мин | в 08:30'));
  assert.ok(cases[5].includes('65 °C | 1ч 30м | до 09:30'));
  assert.equal(cases[6], '🫖 Готов | 56 °C | старт 08:50');
  assert.equal(cases[7], '🫖 Готов | 56 °C | поднят');
  assert.equal(cases[8], '🔒 Сессия закрыта');

  // Target temperature shown cleanly in compact pinned bar without duplicating current temperature (40 °C).
  const activeNoRemBoilFirst = buildPinnedStatus(
    { online: true, status: 2, fault: 0, cookMode: 3, temperature: 40, leftTime: 0, waterMode: 1, soakingTemp: 95, teaBasketStatus: 0, autoKeepWarm: true, keepWarmTemp: 65, keepWarmTime: 120 },
    nextRun,
    nowMs,
    180,
  );
  assert.equal(activeNoRemBoilFirst, '☕ Чёрный чай | 100→95 °C');

  const activeNoRemDirect = buildPinnedStatus(
    { online: true, status: 2, fault: 0, cookMode: 2, temperature: 40, leftTime: 0, waterMode: 0, soakingTemp: 85, teaBasketStatus: 0, autoKeepWarm: false },
    nextRun,
    nowMs,
    180,
  );
  assert.equal(activeNoRemDirect, '🍵 Зелёный чай | до 85 °C');

  const activeNoRemSteeping = buildPinnedStatus(
    { online: true, status: 2, fault: 0, cookMode: 3, temperature: 94, leftTime: 0, waterMode: 1, soakingTemp: 95, teaBasketStatus: 1, autoKeepWarm: true, keepWarmTemp: 65, keepWarmTime: 120 },
    nextRun,
    nowMs,
    180,
  );
  assert.equal(activeNoRemSteeping, '☕ Чёрный чай | заварка 95 °C');

  const activeBoilOnly = buildPinnedStatus(
    { online: true, status: 2, fault: 0, cookMode: 1, temperature: 40, leftTime: 0, waterMode: 1, teaBasketStatus: 0, autoKeepWarm: false },
    nextRun,
    nowMs,
    180,
  );
  assert.equal(activeBoilOnly, '💧 Кипячение воды | до 100 °C');

  const keepWarmNoRem = buildPinnedStatus(
    { online: true, status: 4, fault: 0, cookMode: 3, temperature: 40, leftTime: 0, keepWarmTemp: 65, teaBasketStatus: 0 },
    nextRun,
    nowMs,
    180,
  );
  assert.equal(keepWarmNoRem, '♨️ Подогрев | до 65 °C');
});

test('syncPinnedMessages handles single unified inline pin, dedup, not modified, deleted pin recreate, and 403 isolation', async () => {
  await kv.set(AUTH_REGISTRY_KEY, {
    mode: 'invite',
    ownerId: '1',
    maxUsers: 20,
    users: {
      1: { userId: 1, chatId: 11, role: 'owner', active: true, revoked: false },
      2: { userId: 2, chatId: 22, role: 'member', active: true, revoked: false },
      3: { userId: 3, chatId: 33, role: 'member', active: true, revoked: false },
    },
  });

  const snap1 = { online: true, status: 1, fault: 0, cookMode: 3, temperature: 25, teaBasketStatus: 0 };
  const cfg = defaultScheduleConfig();
  const nowMs = Date.UTC(2026, 11, 30, 5, 0, 0);

  // 1. Initial create: Message 1 pinned silently with NO buttons; Message 2 unpinned with 4-row INLINE keyboard!
  const first = await syncPinnedMessages('init', { snapshot: snap1, schedConfig: cfg, nowMs });
  assert.equal(first.created, 3);
  const pins = getApiCalls('pinChatMessage');
  assert.equal(pins.length, 3);
  assert.ok(pins.every((p) => p.params.disable_notification === true));
  const pinOnlySends = getApiCalls('sendMessage').filter((s) => !s.params.reply_markup);
  const panelSends = getApiCalls('sendMessage').filter((s) => Array.isArray(s.params.reply_markup?.inline_keyboard));
  assert.equal(pinOnlySends.length, 3);
  assert.equal(panelSends.length, 3);
  assert.ok(panelSends.every((s) => s.params.reply_markup.inline_keyboard.length === 4));
  assert.ok(getApiCalls('sendMessage').every((s) => !s.params.reply_markup?.keyboard));

  // 2. Same state -> dedup skips all editMessageText calls.
  const beforeEdits = getApiCalls('editMessageText').length;
  const second = await syncPinnedMessages('noop', { snapshot: snap1, schedConfig: cfg, nowMs });
  assert.equal(second.unchanged, 3);
  assert.equal(getApiCalls('editMessageText').length, beforeEdits);

  // 3. Change state: chat 11 returns "not modified", chat 22 returns "message to edit not found" -> recreated,
  //    chat 33 returns 403 -> marked inactive without breaking others.
  setApiHandler(async (method, params) => {
    if (method === 'editMessageText' && params.chat_id === 11) {
      throw new BotApiError(400, 'Bad Request: message is not modified', 'editMessageText');
    }
    if (method === 'editMessageText' && params.chat_id === 22) {
      throw new BotApiError(400, 'Bad Request: message to edit not found', 'editMessageText');
    }
    if (method === 'editMessageText' && params.chat_id === 33) {
      throw new BotApiError(403, 'Forbidden: bot was blocked by the user', 'editMessageText');
    }
    return undefined;
  });

  const snap2 = { online: true, status: 2, fault: 0, cookMode: 3, temperature: 80, leftTime: 5, teaBasketStatus: 1 };
  const third = await syncPinnedMessages('active', { snapshot: snap2, schedConfig: cfg, nowMs });
  assert.equal(third.edited, 1);
  assert.equal(third.created, 1);
  assert.equal(third.forbidden, 1);

  const rec33 = await kv.get(pinKey(33));
  assert.equal(rec33.active, false);

  // 4. closeChatPin edits existing pin in place with closed banner + login button.
  setApiHandler(null);
  await closeChatPin(11, 1, nowMs);
  const rec11 = await kv.get(pinKey(11));
  assert.equal(rec11.active, false);
  const lastEdit11 = getApiCalls('editMessageText').filter((c) => c.params.chat_id === 11).pop();
  assert.equal(lastEdit11.params.text, '🔒 Сессия закрыта');
  assert.ok(JSON.stringify(lastEdit11.params.reply_markup).includes('auth:start'));
});

test('syncPinnedMessages enqueues continuation task when active users exceed batchSize', async () => {
  const users = {};
  for (let i = 1; i <= 5; i += 1) {
    users[i] = { userId: i, chatId: i * 10, role: i === 1 ? 'owner' : 'member', active: true, revoked: false };
  }
  await kv.set(AUTH_REGISTRY_KEY, { mode: 'invite', ownerId: '1', maxUsers: 20, users });
  const res = await syncPinnedMessages('batch_test', {
    snapshot: { online: true, status: 1, fault: 0, cookMode: 3, temperature: 22, teaBasketStatus: 0 },
    schedConfig: defaultScheduleConfig(),
    batchSize: 2,
  });
  assert.equal(res.created, 2);
  assert.equal(res.continued, true);
  assert.equal(getEnqueuedTasks().length, 1);
  assert.equal(getEnqueuedTasks()[0].name, 'sync_pins');
  assert.equal(getEnqueuedTasks()[0].input.offset, 2);
});

test('verifyPin re-pins existing message without unpinAll/delete churn, and sync preserves submenus and FSM', async () => {
  await kv.set(AUTH_REGISTRY_KEY, {
    mode: 'invite',
    ownerId: '1',
    maxUsers: 20,
    users: {
      1: { userId: 1, chatId: 11, role: 'owner', active: true, revoked: false },
      2: { userId: 2, chatId: 22, role: 'member', active: true, revoked: false },
      3: { userId: 3, chatId: 33, role: 'member', active: true, revoked: false },
    },
  });
  const cfg = defaultScheduleConfig();
  const snapIdle = { online: true, status: 1, fault: 0, cookMode: 3, temperature: 25, teaBasketStatus: 0 };

  await syncPinnedMessages('init', { snapshot: snapIdle, schedConfig: cfg });
  const subMarkup = { inline_keyboard: [[{ text: '← Назад', callback_data: 'dash:home' }]] };
  await renderChatScreen(22, 2, { screen: 'sub', subBody: '🍵 Подменю чая', replyMarkup: subMarkup, snapshot: snapIdle, schedConfig: cfg });
  await renderChatScreen(33, 3, { screen: 'fsm', text: 'Введите время:', replyMarkup: subMarkup, snapshot: snapIdle, schedConfig: cfg });

  const unpinsBefore = getApiCalls('unpinAllChatMessages').length;
  const delsBefore = getApiCalls('deleteMessage').length;
  setApiHandler(async (method) => {
    if (method === 'getChat') return { id: 11, pinned_message: undefined };
    return undefined;
  });

  const snapActive = { online: true, status: 2, fault: 0, cookMode: 3, temperature: 82, leftTime: 7, teaBasketStatus: 1 };
  await syncPinnedMessages('tick_poll', { snapshot: snapActive, schedConfig: cfg, verifyChatId: 11 });

  // No unpinAll or deleteMessage churn on normal verifyPin!
  assert.equal(getApiCalls('unpinAllChatMessages').length, unpinsBefore);
  assert.equal(getApiCalls('deleteMessage').length, delsBefore);

  // User 22: pinned bar (Message 1) updated live with '7 мин'; submenu (Message 2) stays completely intact!
  const rec22 = await kv.get(pinKey(22));
  const barEdit22 = getApiCalls('editMessageText').filter((c) => c.params.chat_id === 22 && c.params.message_id === rec22.pinnedMessageId).pop();
  const panelEdit22 = getApiCalls('editMessageText').filter((c) => c.params.chat_id === 22 && c.params.message_id === rec22.panelMessageId).pop();
  assert.ok(barEdit22 && barEdit22.params.text.includes('7 мин'), 'Pinned bar must update live');
  assert.ok(panelEdit22 && panelEdit22.params.text.includes('🍵 Подменю чая'), 'Submenu body must stay intact');
  assert.deepEqual(panelEdit22.params.reply_markup, subMarkup);

  // User 33: FSM prompt (Message 2) completely untouched while pinned bar updates!
  const rec33 = await kv.get(pinKey(33));
  const panelEdits33 = getApiCalls('editMessageText').filter((c) => c.params.chat_id === 33 && c.params.message_id === rec33.panelMessageId);
  assert.equal(panelEdits33.length, 1, 'FSM panel must not be overwritten by background sync');
});

test('interactive sync forces editMessageText across active chats and respects ensureUser', async () => {
  await kv.set(AUTH_REGISTRY_KEY, {
    mode: 'invite',
    ownerId: '1',
    maxUsers: 20,
    users: {
      1: { userId: 1, chatId: 11, role: 'owner', active: true, revoked: false },
      2: { userId: 2, chatId: 22, role: 'member', active: true, revoked: false },
    },
  });
  const snap = { online: true, status: 1, fault: 0, cookMode: 3, temperature: 25, teaBasketStatus: 0 };
  const cfg = defaultScheduleConfig();
  const nowMs = Date.UTC(2026, 11, 30, 5, 0, 0);

  await syncPinnedMessages('init', { snapshot: snap, schedConfig: cfg, nowMs });
  const editsBefore = getApiCalls('editMessageText').length;

  const res = await syncPinnedMessages('manual_toggle', {
    snapshot: snap,
    schedConfig: cfg,
    nowMs,
    interactive: true,
    ensureUser: { userId: 3, chatId: 33 },
  });
  assert.equal(res.edited, 2);
  assert.equal(res.created, 1);
  assert.equal(getApiCalls('editMessageText').length, editsBefore + 2);
});

test('message to pin not found triggers clean recreate, and active=false prompt is not pinned', async () => {
  await kv.set(AUTH_REGISTRY_KEY, {
    mode: 'invite',
    ownerId: '1',
    maxUsers: 20,
    users: {
      1: { userId: 1, chatId: 11, role: 'owner', active: true, revoked: false },
    },
  });
  // Unauthenticated / active=false prompt must NOT call pinChatMessage.
  const pinsBefore = getApiCalls('pinChatMessage').length;
  await renderChatScreen(99, 99, { screen: 'fsm', text: 'Login prompt', active: false, forceRepin: true });
  assert.equal(getApiCalls('pinChatMessage').length, pinsBefore);

  // If pinChatMessage fails with "message to pin not found", recreate and pin a fresh message.
  const cfg = defaultScheduleConfig();
  const snap = { online: true, status: 1, fault: 0, cookMode: 3, temperature: 25, teaBasketStatus: 0 };
  await syncPinnedMessages('init', { snapshot: snap, schedConfig: cfg });
  let failedOnce = false;
  setApiHandler(async (method) => {
    if (method === 'getChat') return { id: 11, pinned_message: undefined };
    if (method === 'pinChatMessage' && !failedOnce) {
      failedOnce = true;
      throw new BotApiError(400, 'Bad Request: message to pin not found', 'pinChatMessage');
    }
    return undefined;
  });
  const sendsBefore = getApiCalls('sendMessage').length;
  await syncPinnedMessages('verify', { snapshot: snap, schedConfig: cfg, verifyChatId: 11 });
  assert.equal(getApiCalls('sendMessage').length, sendsBefore + 1);
});
