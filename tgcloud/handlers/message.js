// handlers/message.js — commands (/start, /logout), auth FSM (password deletion), and parameter FSM.
// All UI renders inside the single pinned dashboard message; zero Reply Keyboard clutter.

import {
  getAquariumScheduleConfig,
  updateAquariumSlot,
} from '../lib/aquarium_scheduler.js';
import {
  getRegistry,
  getUserProfile,
  isAuthorized,
  loginUser,
  logoutUser,
} from '../lib/auth.js';
import { setAquariumLightBrightness } from '../lib/devices/aquarium.js';
import {
  cleanupPendingKbNotice,
  closeChatPin,
  renderChatScreen,
  renderDashboardOnPin,
  syncPinnedMessages,
} from '../lib/pinned.js';
import { clearAllDeviceNotificationsForChat, markManualKettleStop } from '../lib/notify.js';
import {
  getScheduleConfig,
  parseHHMM,
  toLocalParts,
  updateSlot,
} from '../lib/scheduler.js';
import {
  buildAquariumLightView,
  buildAquariumScheduleListView,
  buildAquariumSlotEditView,
  buildDelayView,
  buildLoginPromptView,
  buildScheduleEditView,
  buildTeaConfigView,
  buildUnauthStartView,
  clearFsm,
  getDraftOrDefault,
  getFsm,
  removeReplyKeyboard,
  safeDeleteMessage,
  saveDraft,
  setFsm,
} from '../lib/ui.js';
import {
  getCachedSnapshot,
  getKettleStatus,
  startBrew,
  stopKettle,
} from '../lib/xiaomi.js';

function formatLoginFailure(res) {
  if (res.reason === 'LOCKED') {
    return `🔒 Слишком много попыток входа. Попробуйте через ${res.retryMinutes} мин.`;
  }
  if (res.reason === 'NOT_CONFIGURED') {
    return '⚠️ Доступ бота ещё не настроен — обратитесь к владельцу.';
  }
  if (res.reason === 'MAX_USERS_REACHED') {
    return '⚠️ Достигнут лимит пользователей бота.';
  }
  if (res.reason === 'INVITE_REQUIRED') {
    return '⚠️ Нужен код приглашения от владельца.';
  }
  if (res.reason === 'INVALID_INVITE') {
    const suffix = res.locked
      ? ` Блокировка на ${res.retryMinutes} мин.`
      : ` Осталось попыток: ${res.remainingAttempts}.`;
    return `❌ Код приглашения недействителен или уже использован.${suffix}`;
  }
  const suffix = res.locked
    ? ` Блокировка на ${res.retryMinutes} мин.`
    : ` Осталось попыток: ${res.remainingAttempts}.`;
  return `❌ Неверный логин или пароль.${suffix}`;
}

function parseDelayMinutes(rawText, nowMs, tzOffsetMin) {
  const clean = String(rawText || '').trim();
  if (/^\d{1,4}$/.test(clean)) {
    const mins = Number(clean);
    return mins >= 1 && mins <= 1440 ? mins : null;
  }
  const hhmm = parseHHMM(clean);
  if (!hhmm) return null;
  const nowLocal = toLocalParts(nowMs, tzOffsetMin);
  let targetUtcMs =
    Date.UTC(nowLocal.year, nowLocal.month - 1, nowLocal.day, hhmm.hour, hhmm.minute, 0, 0) -
    tzOffsetMin * 60000;
  if (targetUtcMs <= nowMs) {
    targetUtcMs += 86400000;
  }
  const diffMin = Math.ceil((targetUtcMs - nowMs) / 60000);
  return diffMin >= 1 && diffMin <= 1440 ? diffMin : null;
}

export default async function (message) {
  if (!message || !message.chat || !message.from) return;
  if (message.chat.type && message.chat.type !== 'private') return;
  // Auto-delete Telegram pin service notifications ("pinned a message") to keep the chat spotless.
  if (message.pinned_message) {
    await safeDeleteMessage(message.chat.id, message.message_id);
    return;
  }
  // Ignore messages authored by bots (including this bot's own pin events).
  if (message.from.is_bot) return;

  const chatId = message.chat.id;
  const userId = message.from.id;
  const text = String(message.text || '').trim();
  const textLower = text.toLowerCase();
  const username = message.from.username || '';
  const firstName = message.from.first_name || '';

  // Clean up any deferred remove_keyboard notice left from an earlier /start or /logout.
  await cleanupPendingKbNotice(chatId);

  const authorized = await isAuthorized(userId);
  const isStartTrigger = text.startsWith('/start') || textLower === 'старт';
  const isMenuTrigger =
    text === '/menu' ||
    textLower === 'пульт' ||
    textLower === 'меню' ||
    textLower === 'главный экран';
  const isStopTrigger = text === '/stop' || textLower === 'стоп';

  // Emergency /stop (or «стоп») — stops the kettle FIRST (only for kettle subscribers), then deletes user's message.
  if (authorized && isStopTrigger) {
    const profile = await getUserProfile(userId, { consistent: true });
    if (!profile?.subscriptions?.includes('kettle')) {
      await safeDeleteMessage(chatId, message.message_id);
      return;
    }
    let stoppedSnap = null;
    let stopError = null;
    try {
      await markManualKettleStop();
      stoppedSnap = await stopKettle();
    } catch (err) {
      stopError = err;
    }
    await safeDeleteMessage(chatId, message.message_id);
    await clearFsm(userId);
    if (stopError) {
      const snap = await getCachedSnapshot();
      await renderDashboardOnPin(chatId, userId, snap, { banner: `⚠️ ${stopError.message}` });
    } else {
      await renderDashboardOnPin(chatId, userId, stoppedSnap);
      await syncPinnedMessages('stop_cmd', { snapshot: stoppedSnap, skipChatId: chatId, interactive: true });
    }
    return;
  }

  // /logout — deletes command, hides any legacy Reply Keyboard (deferred delete), replaces pinned card with closed state.
  if (text === '/logout') {
    await safeDeleteMessage(chatId, message.message_id);
    await clearFsm(userId);
    await clearAllDeviceNotificationsForChat(chatId);
    await logoutUser(userId);
    const kbMsgId = await removeReplyKeyboard(chatId);
    await closeChatPin(chatId, userId, Date.now(), { kbNoticeMessageId: kbMsgId });
    return;
  }

  // /cancel — deletes command, clears FSM, returns to single pinned dashboard (or login screen).
  if (text === '/cancel') {
    await safeDeleteMessage(chatId, message.message_id);
    await clearFsm(userId);
    if (!authorized) {
      const reg = await getRegistry();
      const view = buildUnauthStartView({ isFirstOwner: reg.ownerId === null });
      await renderChatScreen(chatId, userId, {
        screen: 'fsm',
        text: view.text,
        replyMarkup: view.reply_markup,
        active: false,
      });
    } else {
      const snap = await getCachedSnapshot();
      await renderDashboardOnPin(chatId, userId, snap, { ensureKbRemoved: true });
    }
    return;
  }

  // /start (with optional deep-link invite `inv_<code>`) or plain-text «старт»
  if (isStartTrigger) {
    await safeDeleteMessage(chatId, message.message_id);
    await clearFsm(userId);
    const parts = text.split(/\s+/);
    const startArg = text.startsWith('/start') ? (parts[1] || '') : '';

    if (authorized) {
      let snap = await getCachedSnapshot();
      if (!snap) {
        try {
          snap = await getKettleStatus({ saveCache: true });
        } catch {
          snap = await getCachedSnapshot();
        }
      }
      // Always send a fresh visible pinned dashboard on explicit /start (fixes cleared-history invisible edits)
      // while deleting the old server-side copy so strictly 1 message remains.
      await renderDashboardOnPin(chatId, userId, snap, {
        forceRepin: true,
        ensureKbRemoved: true,
        syncCommands: true,
      });
      await syncPinnedMessages('start', { snapshot: snap, skipChatId: chatId, interactive: true });
      return;
    }

    const reg = await getRegistry();
    const existing = reg.users[String(userId)];
    const isFirstOwner = reg.ownerId === null;
    const needsInvite = !isFirstOwner && (!existing || existing.revoked);

    if (startArg.startsWith('inv_') && needsInvite) {
      const inviteCode = startArg.slice(4).trim();
      await setFsm(userId, 'auth_login', { inviteCode });
      const view = buildLoginPromptView('🎟 Приглашение принято.\nВведите логин бота:');
      await renderChatScreen(chatId, userId, {
        screen: 'fsm',
        text: view.text,
        replyMarkup: view.reply_markup,
        active: false,
        forceRepin: true,
        ensureKbRemoved: true,
        syncCommands: true,
      });
      return;
    }

    const view = buildUnauthStartView({ isFirstOwner });
    await renderChatScreen(chatId, userId, {
      screen: 'fsm',
      text: view.text,
      replyMarkup: view.reply_markup,
      active: false,
      forceRepin: true,
      ensureKbRemoved: true,
      syncCommands: true,
    });
    return;
  }

  const fsm = await getFsm(userId);

  // Auth FSM (available before login).
  if (fsm && fsm.step === 'auth_invite') {
    await safeDeleteMessage(chatId, message.message_id);
    if (!text) return;
    await setFsm(userId, 'auth_login', { inviteCode: text });
    const view = buildLoginPromptView('Введите логин бота:');
    await renderChatScreen(chatId, userId, {
      screen: 'fsm',
      text: view.text,
      replyMarkup: view.reply_markup,
      active: false,
    });
    return;
  }

  if (fsm && fsm.step === 'auth_login') {
    await safeDeleteMessage(chatId, message.message_id);
    if (!text) return;
    await setFsm(userId, 'auth_password', {
      inviteCode: fsm.data?.inviteCode || '',
      login: text,
    });
    const view = buildLoginPromptView('Введите пароль (сообщение будет сразу удалено):');
    await renderChatScreen(chatId, userId, {
      screen: 'fsm',
      text: view.text,
      replyMarkup: view.reply_markup,
      active: false,
    });
    return;
  }

  if (fsm && fsm.step === 'auth_password') {
    const deleted = await safeDeleteMessage(chatId, message.message_id);
    const deleteWarning = deleted
      ? ''
      : '⚠️ Не удалось удалить сообщение с паролем — удалите его вручную!';

    const loginRes = await loginUser({
      userId,
      chatId,
      username,
      firstName,
      login: fsm.data?.login || '',
      password: text,
      inviteCode: fsm.data?.inviteCode || '',
    });

    await clearFsm(userId);

    if (!loginRes.ok) {
      const reg = await getRegistry();
      const view = buildUnauthStartView({ isFirstOwner: reg.ownerId === null });
      const errPrefix = deleteWarning
        ? `${formatLoginFailure(loginRes)}\n${deleteWarning}`
        : formatLoginFailure(loginRes);
      await renderChatScreen(chatId, userId, {
        screen: 'fsm',
        text: `${errPrefix}\n\n${view.text}`,
        replyMarkup: view.reply_markup,
        active: false,
      });
      return;
    }

    let snap = null;
    try {
      snap = await getKettleStatus({ saveCache: true });
    } catch {
      snap = await getCachedSnapshot();
    }
    const schedConfig = await getScheduleConfig();
    await renderDashboardOnPin(chatId, userId, snap, {
      schedConfig,
      banner: deleteWarning || null,
      verifyPin: true,
      ensureKbRemoved: true,
      syncCommands: true,
    });
    await syncPinnedMessages('login', {
      snapshot: snap,
      schedConfig,
      skipChatId: chatId,
      interactive: true,
    });
    return;
  }

  // Block all other messages for unauthorized users (auto-delete stray text to prevent spam).
  if (!authorized) {
    await safeDeleteMessage(chatId, message.message_id);
    const reg = await getRegistry();
    const view = buildUnauthStartView({ isFirstOwner: reg.ownerId === null });
    await renderChatScreen(chatId, userId, {
      screen: 'fsm',
      text: view.text,
      replyMarkup: view.reply_markup,
      active: false,
    });
    return;
  }

  // /menu (or «пульт» / «меню») returns a fresh visible pinned dashboard.
  if (isMenuTrigger) {
    await safeDeleteMessage(chatId, message.message_id);
    await clearFsm(userId);
    const snap = await getCachedSnapshot();
    await renderDashboardOnPin(chatId, userId, snap, { forceRepin: true, ensureKbRemoved: true });
    return;
  }

  // Delete stray non-FSM text so chat stays completely clean.
  if (!fsm) {
    if (text) {
      await safeDeleteMessage(chatId, message.message_id);
    }
    return;
  }

  // Operational FSM inputs.
  if (fsm.step === 'sched_time') {
    await safeDeleteMessage(chatId, message.message_id);
    const parsed = parseHHMM(text);
    const slotId = fsm.data?.slotId;
    if (!parsed) {
      const view = buildLoginPromptView('Неверный формат. Введите время как ЧЧ:ММ (например, 08:50):');
      await renderChatScreen(chatId, userId, {
        screen: 'fsm',
        text: view.text,
        replyMarkup: view.reply_markup,
      });
      return;
    }
    await clearFsm(userId);
    const updated = await updateSlot(slotId, { time: parsed.hhmm });
    if (!updated) {
      const snap = await getCachedSnapshot();
      await renderDashboardOnPin(chatId, userId, snap);
      return;
    }
    const editView = buildScheduleEditView(updated.slot, updated.config.slots.length > 1);
    const snap = await getCachedSnapshot();
    await renderChatScreen(chatId, userId, {
      screen: 'sub',
      subBody: editView.text,
      replyMarkup: editView.reply_markup,
      snapshot: snap,
      schedConfig: updated.config,
    });
    await syncPinnedMessages('schedule_change', {
      snapshot: snap,
      schedConfig: updated.config,
      skipChatId: chatId,
      interactive: true,
    });
    return;
  }

  if (fsm.step === 'delay_input') {
    await safeDeleteMessage(chatId, message.message_id);
    const schedConfig = await getScheduleConfig();
    const mins = parseDelayMinutes(text, Date.now(), schedConfig.tzOffsetMin);
    if (!mins) {
      const view = buildLoginPromptView('Введите число минут (1–1440) или время старта ЧЧ:ММ:');
      await renderChatScreen(chatId, userId, {
        screen: 'fsm',
        text: view.text,
        replyMarkup: view.reply_markup,
      });
      return;
    }
    await clearFsm(userId);
    const draft = await getDraftOrDefault(userId);
    try {
      const snap = await startBrew({ ...draft, reservationMinutes: mins });
      await renderDashboardOnPin(chatId, userId, snap, { schedConfig });
      await syncPinnedMessages('delay_start', {
        snapshot: snap,
        schedConfig,
        skipChatId: chatId,
        interactive: true,
      });
    } catch (err) {
      const snap = await getCachedSnapshot();
      const delayView = buildDelayView(draft, snap);
      await renderChatScreen(chatId, userId, {
        screen: 'sub',
        subBody: `⚠️ ${err.message}\n\n${delayView.text}`,
        replyMarkup: delayView.reply_markup,
        snapshot: snap,
        schedConfig,
      });
    }
    return;
  }

  if (fsm.step === 'tea_temp' || fsm.step === 'tea_time' || fsm.step === 'kw_temp') {
    await safeDeleteMessage(chatId, message.message_id);
    const num = Number(text.replace(',', '.'));
    const limits =
      fsm.step === 'tea_temp'
        ? { min: 1, max: 100, field: 'soakingTemp', label: 'температуру заваривания (1–100 °C)' }
        : fsm.step === 'tea_time'
          ? { min: 1, max: 25, field: 'soakingTime', label: 'время заваривания (1–25 мин)' }
          : { min: 40, max: 90, field: 'keepWarmTemp', label: 'температуру подогрева (40–90 °C)' };

    if (!Number.isFinite(num) || num < limits.min || num > limits.max) {
      const view = buildLoginPromptView(`Введите корректную ${limits.label}:`);
      await renderChatScreen(chatId, userId, {
        screen: 'fsm',
        text: view.text,
        replyMarkup: view.reply_markup,
      });
      return;
    }
    await clearFsm(userId);
    const draft = await getDraftOrDefault(userId);
    draft[limits.field] = Math.round(num);
    await saveDraft(userId, draft);
    const view = buildTeaConfigView(draft);
    await renderChatScreen(chatId, userId, {
      screen: 'sub',
      subBody: view.text,
      replyMarkup: view.reply_markup,
    });
    return;
  }

  if (fsm.step === 'aq_sched_time') {
    await safeDeleteMessage(chatId, message.message_id);
    const profile = await getUserProfile(userId);
    if (!(profile?.subscriptions || []).includes('aquarium')) {
      await clearFsm(userId);
      const snap = await getCachedSnapshot();
      await renderDashboardOnPin(chatId, userId, snap);
      return;
    }
    const parsed = text.length <= 16 ? parseHHMM(text) : null;
    const slotId = fsm.data?.slotId;
    if (!parsed) {
      const view = buildLoginPromptView('Неверный формат. Введите время как ЧЧ:ММ (например, 07:00):');
      await renderChatScreen(chatId, userId, {
        screen: 'fsm',
        activeTab: 'aquarium',
        text: view.text,
        replyMarkup: view.reply_markup,
      });
      return;
    }
    await clearFsm(userId);
    const updated = await updateAquariumSlot(slotId, { time: parsed.hhmm });
    if (!updated) {
      const cfg = await getAquariumScheduleConfig();
      const listView = buildAquariumScheduleListView(cfg);
      await renderChatScreen(chatId, userId, {
        screen: 'sub',
        activeTab: 'aquarium',
        subBody: listView.text,
        replyMarkup: listView.reply_markup,
      });
      return;
    }
    const editView = buildAquariumSlotEditView(updated.slot);
    await renderChatScreen(chatId, userId, {
      screen: 'sub',
      activeTab: 'aquarium',
      subBody: editView.text,
      replyMarkup: editView.reply_markup,
    });
    await syncPinnedMessages('aq_sched_change', { skipChatId: chatId, interactive: true });
    return;
  }

  if (fsm.step === 'aq_bright_input') {
    await safeDeleteMessage(chatId, message.message_id);
    const profile = await getUserProfile(userId);
    if (!(profile?.subscriptions || []).includes('aquarium')) {
      await clearFsm(userId);
      const snap = await getCachedSnapshot();
      await renderDashboardOnPin(chatId, userId, snap);
      return;
    }
    const clean = text.trim();
    if (!/^\d{1,3}$/.test(clean) || Number(clean) < 1 || Number(clean) > 100) {
      const view = buildLoginPromptView('Введите целое число яркости от 1 до 100:');
      await renderChatScreen(chatId, userId, {
        screen: 'fsm',
        activeTab: 'aquarium',
        text: view.text,
        replyMarkup: view.reply_markup,
      });
      return;
    }
    const val = Number(clean);
    await clearFsm(userId);
    try {
      const snap = await setAquariumLightBrightness(val);
      const view = buildAquariumLightView(snap);
      await renderChatScreen(chatId, userId, {
        screen: 'sub',
        activeTab: 'aquarium',
        subBody: view.text,
        replyMarkup: view.reply_markup,
      });
      await syncPinnedMessages('aq_bright', { skipChatId: chatId, interactive: true });
    } catch (err) {
      const view = buildLoginPromptView(`⚠️ ${err.message}\nПопробуйте ещё раз (1–100):`);
      await setFsm(userId, 'aq_bright_input', {});
      await renderChatScreen(chatId, userId, {
        screen: 'fsm',
        activeTab: 'aquarium',
        text: view.text,
        replyMarkup: view.reply_markup,
      });
    }
  }
}
