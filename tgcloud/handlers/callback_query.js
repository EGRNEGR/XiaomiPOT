// handlers/callback_query.js — inline navigation strictly inside the single pinned dashboard message.

import { api, cache, kv } from 'sdk';
import {
  addAquariumSlot,
  computeActiveAquariumState,
  deleteAquariumSlot,
  getAquariumScheduleConfig,
  resetAquariumScheduleDefaults,
  setAquariumSlotDaysPreset,
  toggleAquariumSlot,
  toggleAquariumSlotDay,
  updateAquariumSlot,
} from '../lib/aquarium_scheduler.js';
import {
  createInvite,
  getRegistry,
  getUserProfile,
  isAuthorized,
  isOwner,
  listInvites,
  listUsers,
  logoutUser,
  revokeInvite,
  revokeUser,
  toggleUserNotifications,
  toggleUserSubscription,
} from '../lib/auth.js';
import {
  AQUARIUM_FEED_COOLDOWN_KEY,
  AQUARIUM_FEED_COOLDOWN_SECONDS,
  LIGHT_MODE_MAP,
  LIGHT_MODE_ORDER,
  VALID_LIGHT_MODES,
  applyAquariumBatch,
  feedAquariumFish,
  getAquariumStatus,
  isAquariumSettingKey,
  resetAquariumFilter,
  setAquariumFlowSpeed,
  setAquariumLight,
  setAquariumLightBrightness,
  setAquariumLightMode,
  setAquariumPower,
  setAquariumPump,
  setAquariumPumpFlux,
  setAquariumSetting,
  setAquariumTempBounds,
  toggleAquariumLightMode,
} from '../lib/devices/aquarium.js';
import {
  findVacuumRobot,
  getVacuumStatus,
  isVacuumSettingKey,
  resetVacuumConsumable,
  sendVacuumToDock,
  setVacuumMode,
  setVacuumMopMode,
  setVacuumSetting,
  startVacuumClean,
  startVacuumDry,
  startVacuumDustArrest,
  startVacuumMopWash,
  stopVacuumClean,
  stopVacuumDry,
} from '../lib/devices/vacuum.js';
import {
  clearAllDeviceNotificationsForChat,
  markManualKettleStop,
  processDeviceTransition,
} from '../lib/notify.js';
import {
  closeChatPin,
  pinKey,
  renderChatScreen,
  renderDashboardOnPin,
  syncPinnedMessages,
} from '../lib/pinned.js';
import {
  addSlot,
  deleteSlot,
  getPreset,
  getScheduleConfig,
  savePreset,
  toggleSlot,
  toggleSlotDay,
  updateSlot,
} from '../lib/scheduler.js';
import {
  DEVICE_CODE_TO_ID,
  buildAccessMenuView,
  buildAquariumLightView,
  buildAquariumScheduleListView,
  buildAquariumSettingsView,
  buildAquariumSlotEditView,
  buildDelayView,
  buildLoginPromptView,
  buildMyDevicesView,
  buildResetConfirmView,
  buildScheduleEditView,
  buildScheduleMenuView,
  buildScheduleModePickerView,
  buildSettingsView,
  buildTeaConfigView,
  buildTeaMenuView,
  buildUnauthStartView,
  buildVacuumConsumablesView,
  buildVacuumSettingsView,
  clearFsm,
  getDraftOrDefault,
  removeReplyKeyboard,
  safeDeleteMessage,
  saveDraft,
  setFsm,
} from '../lib/ui.js';
import {
  COOK_MODES,
  clamp,
  getCachedDeviceSnapshot,
  getCachedSnapshot,
  getConnectedDeviceIds,
  getKettleStatus,
  isWritableSetting,
  reheatTea,
  setDeviceSetting,
  startBrew,
  stopKettle,
  switchTeaBasket,
} from '../lib/xiaomi.js';

async function toast(callbackQueryId, text = '', showAlert = false) {
  try {
    await api.answerCallbackQuery({
      callback_query_id: callbackQueryId,
      text: text ? String(text).slice(0, 190) : undefined,
      show_alert: showAlert || undefined,
    });
  } catch {
    // Ignore expired callback query answers.
  }
}

async function getBotUsername() {
  try {
    const me = await api.getMe();
    return me?.username || '';
  } catch {
    return '';
  }
}

export default async function (cb) {
  if (!cb || !cb.from || !cb.message) return;
  if (cb.message.chat?.type && cb.message.chat.type !== 'private') return;
  const userId = cb.from.id;
  const chatId = cb.message.chat.id;
  const data = String(cb.data || '');

  // Auth flow callbacks (allowed before login).
  if (data === 'auth:start') {
    if (await isAuthorized(userId)) {
      await clearFsm(userId);
      const snap = await getCachedSnapshot();
      await renderDashboardOnPin(chatId, userId, snap, { ensureKbRemoved: true, verifyPin: true });
      await syncPinnedMessages('auth_already_logged_in', { snapshot: snap, skipChatId: chatId, interactive: true });
      await toast(cb.id, 'Вы уже вошли');
      return;
    }
    const reg = await getRegistry();
    const existing = reg.users[String(userId)];
    const isFirstOwner = reg.ownerId === null;
    const needsInvite = !isFirstOwner && (!existing || existing.revoked);

    if (needsInvite) {
      await setFsm(userId, 'auth_invite', {});
      const view = buildLoginPromptView('Введите код приглашения от владельца:');
      await renderChatScreen(chatId, userId, {
        screen: 'fsm',
        text: view.text,
        replyMarkup: view.reply_markup,
        active: false,
      });
      await toast(cb.id, 'Введите код приглашения');
    } else {
      await setFsm(userId, 'auth_login', {});
      const view = buildLoginPromptView('Введите логин бота:');
      await renderChatScreen(chatId, userId, {
        screen: 'fsm',
        text: view.text,
        replyMarkup: view.reply_markup,
        active: false,
      });
      await toast(cb.id, 'Введите логин');
    }
    return;
  }

  if (data === 'auth:cancel') {
    await clearFsm(userId);
    const authorized = await isAuthorized(userId);
    if (authorized) {
      const snap = await getCachedSnapshot();
      await renderDashboardOnPin(chatId, userId, snap);
    } else {
      const reg = await getRegistry();
      const view = buildUnauthStartView({ isFirstOwner: reg.ownerId === null });
      await renderChatScreen(chatId, userId, {
        screen: 'fsm',
        text: view.text,
        replyMarkup: view.reply_markup,
        active: false,
      });
    }
    await toast(cb.id, 'Отменено');
    return;
  }

  // Enforce authorization for every operational action.
  const authorized = await isAuthorized(userId);
  if (!authorized) {
    const reg = await getRegistry();
    const view = buildUnauthStartView({ isFirstOwner: reg.ownerId === null });
    await renderChatScreen(chatId, userId, {
      screen: 'fsm',
      text: view.text,
      replyMarkup: view.reply_markup,
      active: false,
    });
    await toast(cb.id, 'Требуется вход', true);
    return;
  }

  // Delete any deferred remove_keyboard notice left from an earlier /start on the user's next button tap.
  const existingPin = await kv.get(pinKey(chatId), { consistent: true });
  let commonPinOpts = existingPin
    ? { existingRecord: existingPin }
    : { ensureKbRemoved: false };
  if (existingPin?.kbNoticeMessageId && data !== 'auth:logout') {
    await safeDeleteMessage(chatId, existingPin.kbNoticeMessageId);
    commonPinOpts = { existingRecord: { ...existingPin, kbNoticeMessageId: null } };
  }

  if (data === 'auth:logout') {
    if (existingPin?.kbNoticeMessageId) {
      await safeDeleteMessage(chatId, existingPin.kbNoticeMessageId);
    }
    await clearFsm(userId);
    await clearAllDeviceNotificationsForChat(chatId);
    await logoutUser(userId);
    const kbMsgId = await removeReplyKeyboard(chatId);
    await closeChatPin(chatId, userId, Date.now(), { kbNoticeMessageId: kbMsgId });
    await toast(cb.id, 'Вы вышли из бота');
    return;
  }

  if (data === 'sched:noop') {
    await toast(cb.id);
    return;
  }

  if (data === 'dash:home') {
    await clearFsm(userId);
    const snap = await getCachedSnapshot();
    await renderDashboardOnPin(chatId, userId, snap, commonPinOpts);
    await toast(cb.id);
    return;
  }

  if (data === 'dash:refresh') {
    try {
      const snap = await getKettleStatus({ saveCache: true });
      await renderDashboardOnPin(chatId, userId, snap, { ...commonPinOpts, verifyPin: true });
      await syncPinnedMessages('refresh', { snapshot: snap, skipChatId: chatId, interactive: true });
      await toast(cb.id, snap.online ? 'Статус обновлён' : 'Чайник не в сети');
    } catch (err) {
      const snap = await getCachedSnapshot();
      await renderDashboardOnPin(chatId, userId, snap, commonPinOpts);
      await toast(cb.id, err.message, true);
    }
    return;
  }

  async function withDeviceLock(deviceId, fn) {
    const lockName = `lock:cmd:${deviceId}`;
    const acquired = await cache.add(lockName, 1, { ttl: 4 });
    if (!acquired) {
      await toast(cb.id, 'Команда уже выполняется — подождите пару секунд');
      return;
    }
    try {
      await fn();
    } finally {
      await cache.delete(lockName);
    }
  }

  async function withKettleLock(fn) {
    return withDeviceLock('kettle', fn);
  }

  const userProfile = await getUserProfile(userId, { consistent: true });
  const userSubs = userProfile?.subscriptions || ['kettle'];
  async function requireSubscription(deviceId) {
    if (userSubs.includes(deviceId)) return true;
    await toast(cb.id, 'Устройство не включено в ваших подписках', true);
    return false;
  }

  const VAC_RESET_LABELS = {
    main: 'Основная щётка',
    side: 'Боковая щётка',
    filter: 'Фильтр',
    mop: 'Тряпки (мопы)',
  };

  // Device tabs & personal subscription management ("Мои устройства")
  if (data.startsWith('dev:tab:')) {
    const code = data.split(':')[2];
    const targetId = Object.hasOwn(DEVICE_CODE_TO_ID, code) ? DEVICE_CODE_TO_ID[code] : null;
    if (!targetId) {
      await toast(cb.id, 'Неизвестное устройство', true);
      return;
    }
    const profile = await getUserProfile(userId, { consistent: true });
    if (!profile || !profile.subscriptions.includes(targetId)) {
      await toast(cb.id, 'Устройство не включено в подписках', true);
      return;
    }
    const snap = await getCachedSnapshot();
    await renderDashboardOnPin(chatId, userId, snap, {
      ...commonPinOpts,
      activeTab: targetId,
      userProfile: profile,
    });
    await toast(cb.id);
    return;
  }

  if (data === 'dev:menu') {
    const [profile, connectedIds] = await Promise.all([
      getUserProfile(userId, { consistent: true }),
      getConnectedDeviceIds(),
    ]);
    const view = buildMyDevicesView(
      profile?.subscriptions || ['kettle'],
      profile?.notificationsEnabled !== false,
      connectedIds,
    );
    await renderChatScreen(chatId, userId, {
      ...commonPinOpts,
      screen: 'sub',
      subBody: view.text,
      replyMarkup: view.reply_markup,
      userProfile: profile,
    });
    await toast(cb.id);
    return;
  }

  if (data.startsWith('dev:tog:')) {
    const code = data.split(':')[2];
    const devId = Object.hasOwn(DEVICE_CODE_TO_ID, code) ? DEVICE_CODE_TO_ID[code] : null;
    if (!devId) {
      await toast(cb.id, 'Неизвестное устройство', true);
      return;
    }
    const connectedIds = await getConnectedDeviceIds();
    const res = await toggleUserSubscription(userId, devId);
    if (!res.ok) {
      await toast(
        cb.id,
        res.reason === 'MIN_ONE' ? 'Нужно отслеживать хотя бы 1 устройство' : 'Ошибка сохранения',
        true,
      );
      return;
    }
    const profile = await getUserProfile(userId, { consistent: true });
    const nextTab = res.subscriptions.includes(existingPin?.activeTab)
      ? existingPin.activeTab
      : res.subscriptions[0];
    const view = buildMyDevicesView(
      res.subscriptions,
      profile?.notificationsEnabled !== false,
      connectedIds,
    );
    await renderChatScreen(chatId, userId, {
      ...commonPinOpts,
      activeTab: nextTab,
      screen: 'sub',
      subBody: view.text,
      replyMarkup: view.reply_markup,
      userProfile: profile,
    });
    await toast(cb.id, res.enabled ? 'Добавлено на главный экран' : 'Убрано с главного экрана');
    return;
  }

  if (data === 'dev:notif') {
    const [res, connectedIds] = await Promise.all([
      toggleUserNotifications(userId),
      getConnectedDeviceIds(),
    ]);
    const profile = await getUserProfile(userId, { consistent: true });
    const view = buildMyDevicesView(
      profile?.subscriptions || ['kettle'],
      res.ok ? res.notificationsEnabled : profile?.notificationsEnabled !== false,
      connectedIds,
    );
    await renderChatScreen(chatId, userId, {
      ...commonPinOpts,
      screen: 'sub',
      subBody: view.text,
      replyMarkup: view.reply_markup,
      userProfile: profile,
    });
    await toast(cb.id, res.notificationsEnabled ? 'Уведомления включены' : 'Уведомления выключены');
    return;
  }

  // Vacuum (xiaomi.vacuum.c102gl, ru) inline controls
  if (data.startsWith('vac:')) {
    if (!(await requireSubscription('vacuum'))) return;
    const vacOpts = { ...commonPinOpts, activeTab: 'vacuum' };

    // Emergency pause / dock MUST bypass the command lock!
    if (data === 'vac:stop') {
      try {
        const snap = await stopVacuumClean();
        await renderDashboardOnPin(chatId, userId, undefined, vacOpts);
        await syncPinnedMessages('vac_stop', { skipChatId: chatId, interactive: true });
        await toast(cb.id, `Пылесос: ${snap.statusLabel.toLowerCase()}`);
      } catch (err) {
        await toast(cb.id, err.message, true);
      }
      return;
    }

    if (data === 'vac:dock') {
      try {
        await sendVacuumToDock();
        await renderDashboardOnPin(chatId, userId, undefined, vacOpts);
        await syncPinnedMessages('vac_dock', { skipChatId: chatId, interactive: true });
        await toast(cb.id, 'Отправлен на базу');
      } catch (err) {
        await toast(cb.id, err.message, true);
      }
      return;
    }

    if (data === 'vac:ref') {
      try {
        const snap = await getVacuumStatus({ saveCache: true });
        await processDeviceTransition('vacuum', snap);
        await renderDashboardOnPin(chatId, userId, undefined, vacOpts);
        await syncPinnedMessages('vac_ref', { skipChatId: chatId, interactive: true });
        await toast(cb.id, snap.online ? 'Статус пылесоса обновлён' : 'Пылесос не в сети');
      } catch (err) {
        await renderDashboardOnPin(chatId, userId, undefined, vacOpts);
        await toast(cb.id, err.message, true);
      }
      return;
    }

    if (data === 'vac:cons') {
      const snap = await getCachedDeviceSnapshot('vacuum');
      const view = buildVacuumConsumablesView(snap);
      await renderChatScreen(chatId, userId, {
        ...vacOpts,
        screen: 'sub',
        subBody: view.text,
        replyMarkup: view.reply_markup,
      });
      await toast(cb.id);
      return;
    }

    if (data === 'vac:set') {
      const snap = await getCachedDeviceSnapshot('vacuum');
      const view = buildVacuumSettingsView(snap);
      await renderChatScreen(chatId, userId, {
        ...vacOpts,
        screen: 'sub',
        subBody: view.text,
        replyMarkup: view.reply_markup,
      });
      await toast(cb.id);
      return;
    }

    await withDeviceLock('vacuum', async () => {
      try {
        if (data === 'vac:start') {
          await startVacuumClean();
          await renderDashboardOnPin(chatId, userId, undefined, vacOpts);
          await syncPinnedMessages('vac_start', { skipChatId: chatId, interactive: true });
          await toast(cb.id, 'Уборка запущена');
        } else if (data === 'vac:dust') {
          await startVacuumDustArrest();
          await renderDashboardOnPin(chatId, userId, undefined, vacOpts);
          await toast(cb.id, 'Сброс пыли запущен');
        } else if (data === 'vac:wash') {
          await startVacuumMopWash();
          await renderDashboardOnPin(chatId, userId, undefined, vacOpts);
          await toast(cb.id, 'Мойка тряпок запущена');
        } else if (data === 'vac:dry') {
          await startVacuumDry();
          await renderDashboardOnPin(chatId, userId, undefined, vacOpts);
          await toast(cb.id, 'Сушка тряпок запущена');
        } else if (data === 'vac:sdry') {
          await stopVacuumDry();
          await renderDashboardOnPin(chatId, userId, undefined, vacOpts);
          await toast(cb.id, 'Сушка остановлена');
        } else if (data === 'vac:find') {
          await findVacuumRobot();
          await toast(cb.id, 'Пылесос подаёт сигнал');
        } else if (data.startsWith('vac:mode:')) {
          const mode = clamp(data.split(':')[2], 0, 3, 1);
          const snap = await setVacuumMode(mode);
          const view = buildVacuumSettingsView(snap);
          await renderChatScreen(chatId, userId, { ...vacOpts, screen: 'sub', subBody: view.text, replyMarkup: view.reply_markup });
          await toast(cb.id, `Мощность: ${snap.modeLabel}`);
        } else if (data.startsWith('vac:mop:')) {
          const mop = clamp(data.split(':')[2], 1, 3, 2);
          const snap = await setVacuumMopMode(mop);
          const view = buildVacuumSettingsView(snap);
          await renderChatScreen(chatId, userId, { ...vacOpts, screen: 'sub', subBody: view.text, replyMarkup: view.reply_markup });
          await toast(cb.id, `Влажность: ${snap.mopModeLabel}`);
        } else if (data.startsWith('vac:tog:')) {
          const key = data.split(':')[2];
          if (!isVacuumSettingKey(key)) {
            await toast(cb.id, 'Настройка не поддерживается', true);
            return;
          }
          const cur = (await getCachedDeviceSnapshot('vacuum')) || (await getVacuumStatus({ saveCache: true }));
          const snap = await setVacuumSetting(key, !cur[key]);
          const view = buildVacuumSettingsView(snap);
          await renderChatScreen(chatId, userId, { ...vacOpts, screen: 'sub', subBody: view.text, replyMarkup: view.reply_markup });
          await toast(cb.id, 'Сохранено');
        } else if (data.startsWith('vac:rst:')) {
          const part = data.split(':')[2];
          if (!Object.hasOwn(VAC_RESET_LABELS, part)) {
            await toast(cb.id, 'Неизвестный расходник', true);
            return;
          }
          const view = buildResetConfirmView(VAC_RESET_LABELS[part], `vac:rstok:${part}`, 'vac:cons');
          await renderChatScreen(chatId, userId, { ...vacOpts, screen: 'sub', subBody: view.text, replyMarkup: view.reply_markup });
          await toast(cb.id);
        } else if (data.startsWith('vac:rstok:')) {
          const part = data.split(':')[2];
          if (!Object.hasOwn(VAC_RESET_LABELS, part)) {
            await toast(cb.id, 'Неизвестный расходник', true);
            return;
          }
          const snap = await resetVacuumConsumable(part);
          const view = buildVacuumConsumablesView(snap);
          await renderChatScreen(chatId, userId, { ...vacOpts, screen: 'sub', subBody: view.text, replyMarkup: view.reply_markup });
          await toast(cb.id, 'Счётчик расходника сброшен');
        } else {
          await toast(cb.id, 'Кнопка устарела');
        }
      } catch (err) {
        await toast(cb.id, err.message, true);
      }
    });
    return;
  }

  // Aquarium (xiaomi.fishbowl.m200, cn) inline controls
  if (data.startsWith('aq:')) {
    if (!(await requireSubscription('aquarium'))) return;
    const aqOpts = { ...commonPinOpts, activeTab: 'aquarium' };

    if (data === 'aq:ref') {
      try {
        const snap = await getAquariumStatus({ saveCache: true });
        await processDeviceTransition('aquarium', snap);
        await renderDashboardOnPin(chatId, userId, undefined, aqOpts);
        await syncPinnedMessages('aq_ref', { skipChatId: chatId, interactive: true });
        await toast(cb.id, snap.online ? 'Статус аквариума обновлён' : 'Аквариум не в сети');
      } catch (err) {
        await renderDashboardOnPin(chatId, userId, undefined, aqOpts);
        await toast(cb.id, err.message, true);
      }
      return;
    }

    if (data === 'aq:set') {
      const snap = await getCachedDeviceSnapshot('aquarium');
      const view = buildAquariumSettingsView(snap);
      await renderChatScreen(chatId, userId, {
        ...aqOpts,
        screen: 'sub',
        subBody: view.text,
        replyMarkup: view.reply_markup,
      });
      await toast(cb.id);
      return;
    }

    if (data.startsWith('aq:feed:')) {
      const rawCount = data.split(':')[2];
      if (!/^[123]$/.test(rawCount || '')) {
        await toast(cb.id, 'Некорректная порция (1–3)', true);
        return;
      }
      const count = Number(rawCount);
      await withDeviceLock('aquarium', async () => {
        const feedClaimed = await kv.add(
          AQUARIUM_FEED_COOLDOWN_KEY,
          { at: Date.now(), by: userId },
          { ttl: AQUARIUM_FEED_COOLDOWN_SECONDS },
        );
        if (!feedClaimed) {
          await toast(cb.id, '⏳ Рыбки недавно покормлены — подождите 2 мин', true);
          return;
        }
        try {
          await feedAquariumFish(count);
          await renderDashboardOnPin(chatId, userId, undefined, aqOpts);
          await syncPinnedMessages('aq_feed', { skipChatId: chatId, interactive: true });
          await toast(cb.id, `Покормлено (порция ×${count})`);
        } catch (err) {
          await kv.delete(AQUARIUM_FEED_COOLDOWN_KEY);
          await toast(cb.id, err.message, true);
        }
      });
      return;
    }

    if (data === 'aq:lm') {
      const snap = await getCachedDeviceSnapshot('aquarium');
      const view = buildAquariumLightView(snap);
      await renderChatScreen(chatId, userId, {
        ...aqOpts,
        screen: 'sub',
        subBody: view.text,
        replyMarkup: view.reply_markup,
      });
      await toast(cb.id);
      return;
    }

    if (data === 'aq:brcust') {
      await setFsm(userId, 'aq_bright_input', {});
      const view = buildLoginPromptView('Введите яркость подсветки аквариума (целое число от 1 до 100):');
      await renderChatScreen(chatId, userId, {
        ...aqOpts,
        screen: 'fsm',
        text: view.text,
        replyMarkup: view.reply_markup,
      });
      await toast(cb.id);
      return;
    }

    if (data === 'aq:sch') {
      const cfg = await getAquariumScheduleConfig();
      const view = buildAquariumScheduleListView(cfg);
      await renderChatScreen(chatId, userId, {
        ...aqOpts,
        screen: 'sub',
        subBody: view.text,
        replyMarkup: view.reply_markup,
      });
      await toast(cb.id);
      return;
    }

    if (data.startsWith('aq:se:')) {
      const slotId = data.slice('aq:se:'.length);
      const cfg = await getAquariumScheduleConfig();
      const slot = cfg.slots.find((s) => s.id === slotId);
      if (!slot) {
        const view = buildAquariumScheduleListView(cfg);
        await renderChatScreen(chatId, userId, { ...aqOpts, screen: 'sub', subBody: view.text, replyMarkup: view.reply_markup });
        await toast(cb.id, 'Слот не найден', true);
        return;
      }
      const view = buildAquariumSlotEditView(slot);
      await renderChatScreen(chatId, userId, { ...aqOpts, screen: 'sub', subBody: view.text, replyMarkup: view.reply_markup });
      await toast(cb.id);
      return;
    }

    if (data.startsWith('aq:st:')) {
      const slotId = data.slice('aq:st:'.length);
      const res = await toggleAquariumSlot(slotId);
      const cfg = res ? res.config : await getAquariumScheduleConfig();
      const view = buildAquariumScheduleListView(cfg);
      await renderChatScreen(chatId, userId, { ...aqOpts, screen: 'sub', subBody: view.text, replyMarkup: view.reply_markup });
      await syncPinnedMessages('aq_sched_change', { skipChatId: chatId, interactive: true });
      await toast(cb.id, res ? (res.slot.enabled ? 'Правило включено' : 'Правило выключено') : 'Слот не найден', !res);
      return;
    }

    if (data.startsWith('aq:ste:')) {
      const slotId = data.slice('aq:ste:'.length);
      const res = await toggleAquariumSlot(slotId);
      if (!res) {
        const cfg = await getAquariumScheduleConfig();
        const view = buildAquariumScheduleListView(cfg);
        await renderChatScreen(chatId, userId, { ...aqOpts, screen: 'sub', subBody: view.text, replyMarkup: view.reply_markup });
        await toast(cb.id, 'Слот не найден', true);
        return;
      }
      const view = buildAquariumSlotEditView(res.slot);
      await renderChatScreen(chatId, userId, { ...aqOpts, screen: 'sub', subBody: view.text, replyMarkup: view.reply_markup });
      await syncPinnedMessages('aq_sched_change', { skipChatId: chatId, interactive: true });
      await toast(cb.id, res.slot.enabled ? 'Включено' : 'Выключено');
      return;
    }

    if (data.startsWith('aq:stm:')) {
      const slotId = data.slice('aq:stm:'.length);
      const cfg = await getAquariumScheduleConfig();
      const slot = cfg.slots.find((s) => s.id === slotId);
      if (!slot) {
        await toast(cb.id, 'Слот не найден', true);
        return;
      }
      await setFsm(userId, 'aq_sched_time', { slotId });
      const view = buildLoginPromptView(`Введите время запуска для «${slot.name}» в формате ЧЧ:ММ (UTC+3, например 07:00):`);
      await renderChatScreen(chatId, userId, {
        ...aqOpts,
        screen: 'fsm',
        text: view.text,
        replyMarkup: view.reply_markup,
      });
      await toast(cb.id);
      return;
    }

    if (data.startsWith('aq:spw:')) {
      const slotId = data.slice('aq:spw:'.length);
      const cfg = await getAquariumScheduleConfig();
      const cur = cfg.slots.find((s) => s.id === slotId);
      if (!cur || cur.type !== 'pump') {
        await toast(cb.id, 'Слот не найден', true);
        return;
      }
      const res = await updateAquariumSlot(slotId, { waterPump: !cur.waterPump });
      if (!res) {
        await toast(cb.id, 'Слот не найден', true);
        return;
      }
      const view = buildAquariumSlotEditView(res.slot);
      await renderChatScreen(chatId, userId, { ...aqOpts, screen: 'sub', subBody: view.text, replyMarkup: view.reply_markup });
      await syncPinnedMessages('aq_sched_change', { skipChatId: chatId, interactive: true });
      await toast(cb.id, res.slot.waterPump ? 'Помпа: вкл' : 'Помпа: выкл');
      return;
    }

    if (data.startsWith('aq:spf:')) {
      const slotId = data.slice('aq:spf:'.length);
      const cfg = await getAquariumScheduleConfig();
      const cur = cfg.slots.find((s) => s.id === slotId);
      if (!cur || cur.type !== 'pump') {
        await toast(cb.id, 'Слот не найден', true);
        return;
      }
      const res = await updateAquariumSlot(slotId, { waterPump: true, pumpFlux: cur.pumpFlux === 1 ? 0 : 1 });
      if (!res) {
        await toast(cb.id, 'Слот не найден', true);
        return;
      }
      const view = buildAquariumSlotEditView(res.slot);
      await renderChatScreen(chatId, userId, { ...aqOpts, screen: 'sub', subBody: view.text, replyMarkup: view.reply_markup });
      await syncPinnedMessages('aq_sched_change', { skipChatId: chatId, interactive: true });
      await toast(cb.id, res.slot.pumpFlux === 1 ? 'Помпа: Ур. 2' : 'Помпа: Ур. 1');
      return;
    }

    if (data.startsWith('aq:slw:')) {
      const slotId = data.slice('aq:slw:'.length);
      const cfg = await getAquariumScheduleConfig();
      const cur = cfg.slots.find((s) => s.id === slotId);
      if (!cur || cur.type !== 'light') {
        await toast(cb.id, 'Слот не найден', true);
        return;
      }
      const res = await updateAquariumSlot(slotId, { lightOn: !cur.lightOn });
      if (!res) {
        await toast(cb.id, 'Слот не найден', true);
        return;
      }
      const view = buildAquariumSlotEditView(res.slot);
      await renderChatScreen(chatId, userId, { ...aqOpts, screen: 'sub', subBody: view.text, replyMarkup: view.reply_markup });
      await syncPinnedMessages('aq_sched_change', { skipChatId: chatId, interactive: true });
      await toast(cb.id, res.slot.lightOn ? 'Свет: вкл' : 'Свет: выкл');
      return;
    }

    if (data.startsWith('aq:slm:')) {
      const slotId = data.slice('aq:slm:'.length);
      const cfg = await getAquariumScheduleConfig();
      const cur = cfg.slots.find((s) => s.id === slotId);
      if (!cur || cur.type !== 'light') {
        await toast(cb.id, 'Слот не найден', true);
        return;
      }
      const idx = LIGHT_MODE_ORDER.indexOf(cur.lightMode);
      const nextMode = LIGHT_MODE_ORDER[(idx + 1) % LIGHT_MODE_ORDER.length];
      const res = await updateAquariumSlot(slotId, { lightOn: true, lightMode: nextMode });
      if (!res) {
        await toast(cb.id, 'Слот не найден', true);
        return;
      }
      const view = buildAquariumSlotEditView(res.slot);
      await renderChatScreen(chatId, userId, { ...aqOpts, screen: 'sub', subBody: view.text, replyMarkup: view.reply_markup });
      await syncPinnedMessages('aq_sched_change', { skipChatId: chatId, interactive: true });
      await toast(cb.id, `Режим: ${LIGHT_MODE_MAP[nextMode] || 'Дневной'}`);
      return;
    }

    if (data.startsWith('aq:slb:')) {
      const parts = data.split(':');
      const slotId = parts[2];
      const br = Number(parts[3]);
      if (!Number.isFinite(br) || br < 1 || br > 100) {
        await toast(cb.id, 'Некорректная яркость', true);
        return;
      }
      const res = await updateAquariumSlot(slotId, { lightOn: true, lightBrightness: Math.round(br) });
      if (!res) {
        await toast(cb.id, 'Слот не найден', true);
        return;
      }
      const view = buildAquariumSlotEditView(res.slot);
      await renderChatScreen(chatId, userId, { ...aqOpts, screen: 'sub', subBody: view.text, replyMarkup: view.reply_markup });
      await syncPinnedMessages('aq_sched_change', { skipChatId: chatId, interactive: true });
      await toast(cb.id, `Яркость: ${res.slot.lightBrightness}%`);
      return;
    }

    if (data.startsWith('aq:sfd:')) {
      const parts = data.split(':');
      const slotId = parts[2];
      const rawMeasure = parts[3];
      if (!/^[123]$/.test(rawMeasure || '')) {
        await toast(cb.id, 'Порция должна быть 1–3', true);
        return;
      }
      const res = await updateAquariumSlot(slotId, { feedMeasure: Number(rawMeasure) });
      if (!res) {
        await toast(cb.id, 'Слот не найден', true);
        return;
      }
      const view = buildAquariumSlotEditView(res.slot);
      await renderChatScreen(chatId, userId, { ...aqOpts, screen: 'sub', subBody: view.text, replyMarkup: view.reply_markup });
      await syncPinnedMessages('aq_sched_change', { skipChatId: chatId, interactive: true });
      await toast(cb.id, `Порция: ×${res.slot.feedMeasure}`);
      return;
    }

    if (data.startsWith('aq:sd:')) {
      const parts = data.split(':');
      const slotId = parts[2];
      const day = Number(parts[3]);
      if (!Number.isInteger(day) || day < 1 || day > 7) {
        await toast(cb.id, 'Некорректный день', true);
        return;
      }
      const res = await toggleAquariumSlotDay(slotId, day);
      if (!res) {
        await toast(cb.id, 'Слот не найден', true);
        return;
      }
      const view = buildAquariumSlotEditView(res.slot);
      await renderChatScreen(chatId, userId, { ...aqOpts, screen: 'sub', subBody: view.text, replyMarkup: view.reply_markup });
      await syncPinnedMessages('aq_sched_change', { skipChatId: chatId, interactive: true });
      await toast(cb.id);
      return;
    }

    if (data.startsWith('aq:sdp:')) {
      const parts = data.split(':');
      const slotId = parts[2];
      const presetKey = parts[3];
      const res = await setAquariumSlotDaysPreset(slotId, presetKey);
      if (!res) {
        await toast(cb.id, 'Слот не найден', true);
        return;
      }
      const view = buildAquariumSlotEditView(res.slot);
      await renderChatScreen(chatId, userId, { ...aqOpts, screen: 'sub', subBody: view.text, replyMarkup: view.reply_markup });
      await syncPinnedMessages('aq_sched_change', { skipChatId: chatId, interactive: true });
      await toast(cb.id, 'Дни обновлены');
      return;
    }

    if (data.startsWith('aq:sa:')) {
      const type = data.slice('aq:sa:'.length);
      const res = await addAquariumSlot(type);
      if (!res.ok) {
        const msg = res.reason === 'LIMIT' ? 'Достигнут лимит правил (12)' : 'Неизвестный тип правила';
        await toast(cb.id, msg, true);
        return;
      }
      const view = buildAquariumSlotEditView(res.slot);
      await renderChatScreen(chatId, userId, { ...aqOpts, screen: 'sub', subBody: view.text, replyMarkup: view.reply_markup });
      await syncPinnedMessages('aq_sched_change', { skipChatId: chatId, interactive: true });
      await toast(cb.id, 'Правило добавлено');
      return;
    }

    if (data.startsWith('aq:sdel:')) {
      const slotId = data.slice('aq:sdel:'.length);
      const res = await deleteAquariumSlot(slotId);
      const cfg = res.ok ? res.config : await getAquariumScheduleConfig();
      const view = buildAquariumScheduleListView(cfg);
      await renderChatScreen(chatId, userId, { ...aqOpts, screen: 'sub', subBody: view.text, replyMarkup: view.reply_markup });
      await syncPinnedMessages('aq_sched_change', { skipChatId: chatId, interactive: true });
      await toast(cb.id, res.ok ? 'Правило удалено' : 'Слот не найден', !res.ok);
      return;
    }

    if (data === 'aq:sreset') {
      const view = {
        text: '↺ Сбросить расписание аквариума к базовому?\n• Помпа: Ур. 2 с 07:00, Ур. 1 с 23:00\n• Свет: Дневной 100% с 07:00, выкл с 21:00\nВсе пользовательские правила будут заменены.',
        reply_markup: {
          inline_keyboard: [
            [
              { text: '✅ Сбросить', callback_data: 'aq:sresetok' },
              { text: '✖️ Отмена', callback_data: 'aq:sch' },
            ],
          ],
        },
      };
      await renderChatScreen(chatId, userId, { ...aqOpts, screen: 'sub', subBody: view.text, replyMarkup: view.reply_markup });
      await toast(cb.id);
      return;
    }

    if (data === 'aq:sresetok') {
      const cfg = await resetAquariumScheduleDefaults();
      const view = buildAquariumScheduleListView(cfg);
      await renderChatScreen(chatId, userId, { ...aqOpts, screen: 'sub', subBody: view.text, replyMarkup: view.reply_markup });
      await syncPinnedMessages('aq_sched_change', { skipChatId: chatId, interactive: true });
      await toast(cb.id, 'Базовое расписание восстановлено');
      return;
    }

    if (data === 'aq:sapply') {
      await withDeviceLock('aquarium', async () => {
        try {
          const cfg = await getAquariumScheduleConfig();
          const active = computeActiveAquariumState(cfg, Date.now());
          if (Object.keys(active.changes).length === 0) {
            await toast(cb.id, 'Нет активных правил света или помпы', true);
            return;
          }
          await applyAquariumBatch(active.changes);
          const view = buildAquariumScheduleListView(cfg);
          await renderChatScreen(chatId, userId, { ...aqOpts, screen: 'sub', subBody: view.text, replyMarkup: view.reply_markup });
          await syncPinnedMessages('aq_apply', { skipChatId: chatId, interactive: true });
          await toast(cb.id, 'Текущий режим расписания применён');
        } catch (err) {
          await toast(cb.id, err.message, true);
        }
      });
      return;
    }

    if (data === 'aq:rstf') {
      const view = buildResetConfirmView('Фильтр аквариума', 'aq:rstfok', 'aq:set');
      await renderChatScreen(chatId, userId, {
        ...aqOpts,
        screen: 'sub',
        subBody: view.text,
        replyMarkup: view.reply_markup,
      });
      await toast(cb.id);
      return;
    }

    await withDeviceLock('aquarium', async () => {
      try {
        if (data === 'aq:light') {
          const cur = (await getCachedDeviceSnapshot('aquarium')) || (await getAquariumStatus({ saveCache: true }));
          const snap = await setAquariumLight(!cur.lightOn);
          await renderDashboardOnPin(chatId, userId, undefined, aqOpts);
          await syncPinnedMessages('aq_light', { skipChatId: chatId, interactive: true });
          await toast(cb.id, snap.lightOn ? 'Свет включён' : 'Свет выключен');
        } else if (data === 'aq:lmode') {
          const snap = await toggleAquariumLightMode();
          await renderDashboardOnPin(chatId, userId, undefined, aqOpts);
          await syncPinnedMessages('aq_lmode', { skipChatId: chatId, interactive: true });
          await toast(cb.id, `Режим: ${snap.lightModeLabel}`);
        } else if (data === 'aq:pump') {
          const cur = (await getCachedDeviceSnapshot('aquarium')) || (await getAquariumStatus({ saveCache: true }));
          const snap = await setAquariumPump(!cur.waterPump);
          await renderDashboardOnPin(chatId, userId, undefined, aqOpts);
          await syncPinnedMessages('aq_pump', { skipChatId: chatId, interactive: true });
          await toast(cb.id, snap.waterPump ? 'Помпа включена' : 'Помпа выключена');
        } else if (data === 'aq:flux') {
          const cur = (await getCachedDeviceSnapshot('aquarium')) || (await getAquariumStatus({ saveCache: true }));
          const snap = await setAquariumPumpFlux(cur.pumpFlux === 1 ? 0 : 1);
          await renderDashboardOnPin(chatId, userId, undefined, aqOpts);
          await syncPinnedMessages('aq_flux', { skipChatId: chatId, interactive: true });
          await toast(cb.id, `Поток: ${snap.pumpFluxLabel}`);
        } else if (data === 'aq:lmtog') {
          const cur = (await getCachedDeviceSnapshot('aquarium')) || (await getAquariumStatus({ saveCache: true }));
          const snap = await setAquariumLight(!cur.lightOn);
          const view = buildAquariumLightView(snap);
          await renderChatScreen(chatId, userId, { ...aqOpts, screen: 'sub', subBody: view.text, replyMarkup: view.reply_markup });
          await syncPinnedMessages('aq_light', { skipChatId: chatId, interactive: true });
          await toast(cb.id, snap.lightOn ? 'Свет включён' : 'Свет выключен');
        } else if (data.startsWith('aq:md:')) {
          const rawMode = data.slice('aq:md:'.length);
          if (!/^\d$/.test(rawMode) || !VALID_LIGHT_MODES.has(Number(rawMode))) {
            await toast(cb.id, 'Неизвестный режим света', true);
            return;
          }
          const modeVal = Number(rawMode);
          const snap = await setAquariumLightMode(modeVal);
          const view = buildAquariumLightView(snap);
          await renderChatScreen(chatId, userId, { ...aqOpts, screen: 'sub', subBody: view.text, replyMarkup: view.reply_markup });
          await syncPinnedMessages('aq_lmode', { skipChatId: chatId, interactive: true });
          await toast(cb.id, `Режим: ${snap.lightModeLabel}`);
        } else if (data.startsWith('aq:fs:')) {
          const rawSpd = data.slice('aq:fs:'.length);
          if (!/^[012]$/.test(rawSpd)) {
            await toast(cb.id, 'Некорректная скорость', true);
            return;
          }
          const snap = await setAquariumFlowSpeed(Number(rawSpd));
          const view = buildAquariumLightView(snap);
          await renderChatScreen(chatId, userId, { ...aqOpts, screen: 'sub', subBody: view.text, replyMarkup: view.reply_markup });
          await toast(cb.id, 'Скорость обновлена');
        } else if (data === 'aq:pwr') {
          const cur = (await getCachedDeviceSnapshot('aquarium')) || (await getAquariumStatus({ saveCache: true }));
          const snap = await setAquariumPower(!cur.on);
          const view = buildAquariumSettingsView(snap);
          await renderChatScreen(chatId, userId, { ...aqOpts, screen: 'sub', subBody: view.text, replyMarkup: view.reply_markup });
          await syncPinnedMessages('aq_pwr', { skipChatId: chatId, interactive: true });
          await toast(cb.id, snap.on ? 'Питание включено' : 'Питание выключено');
        } else if (data.startsWith('aq:tmin:') || data.startsWith('aq:tmax:')) {
          const isMin = data.startsWith('aq:tmin:');
          const deltaRaw = data.split(':')[2];
          if (deltaRaw !== '-1' && deltaRaw !== '+1') {
            await toast(cb.id, 'Некорректный шаг', true);
            return;
          }
          const delta = Number(deltaRaw);
          const cur = (await getCachedDeviceSnapshot('aquarium')) || (await getAquariumStatus({ saveCache: true }));
          const nextMin = isMin ? clamp((cur.tempWarnMin ?? 10) + delta, 0, 40, 10) : clamp(cur.tempWarnMin ?? 10, 0, 40, 10);
          const nextMax = isMin ? clamp(cur.tempWarnMax ?? 30, 0, 40, 30) : clamp((cur.tempWarnMax ?? 30) + delta, 0, 40, 30);
          const snap = await setAquariumTempBounds(nextMin, nextMax);
          const view = buildAquariumSettingsView(snap);
          await renderChatScreen(chatId, userId, { ...aqOpts, screen: 'sub', subBody: view.text, replyMarkup: view.reply_markup });
          await toast(cb.id, `Порог: ${snap.tempWarnMin}–${snap.tempWarnMax} °C`);
        } else if (data.startsWith('aq:br:')) {
          const rawBr = data.slice('aq:br:'.length);
          if (!/^\d{1,3}$/.test(rawBr)) {
            await toast(cb.id, 'Некорректная яркость (1–100)', true);
            return;
          }
          const br = Number(rawBr);
          if (br < 1 || br > 100) {
            await toast(cb.id, 'Яркость должна быть 1–100%', true);
            return;
          }
          const snap = await setAquariumLightBrightness(br);
          const view = buildAquariumLightView(snap);
          await renderChatScreen(chatId, userId, { ...aqOpts, screen: 'sub', subBody: view.text, replyMarkup: view.reply_markup });
          await syncPinnedMessages('aq_bright', { skipChatId: chatId, interactive: true });
          await toast(cb.id, `Яркость ${br}%`);
        } else if (data.startsWith('aq:tog:')) {
          const key = data.split(':')[2];
          if (!isAquariumSettingKey(key)) {
            await toast(cb.id, 'Настройка не поддерживается', true);
            return;
          }
          const cur = (await getCachedDeviceSnapshot('aquarium')) || (await getAquariumStatus({ saveCache: true }));
          const snap = await setAquariumSetting(key, !cur[key]);
          const view = buildAquariumSettingsView(snap);
          await renderChatScreen(chatId, userId, { ...aqOpts, screen: 'sub', subBody: view.text, replyMarkup: view.reply_markup });
          await toast(cb.id, 'Сохранено');
        } else if (data === 'aq:rstfok') {
          const snap = await resetAquariumFilter();
          const view = buildAquariumSettingsView(snap);
          await renderChatScreen(chatId, userId, { ...aqOpts, screen: 'sub', subBody: view.text, replyMarkup: view.reply_markup });
          await toast(cb.id, 'Счётчик фильтра сброшен');
        } else {
          await toast(cb.id, 'Кнопка устарела');
        }
      } catch (err) {
        await toast(cb.id, err.message, true);
      }
    });
    return;
  }

  // Enforce kettle subscription for all kettle control callbacks.
  const isKettleControl =
    data === 'preset:run' ||
    data === 'kettle:reheat' ||
    data === 'kettle:stop' ||
    data === 'basket:toggle' ||
    data.startsWith('tea:') ||
    data.startsWith('delay:') ||
    data.startsWith('sched:') ||
    data.startsWith('set:tog:');
  if (isKettleControl && data !== 'sched:noop' && !(await requireSubscription('kettle'))) {
    return;
  }

  if (data === 'preset:run') {
    await withKettleLock(async () => {
      const preset = await getPreset();
      try {
        const snap = await startBrew({ ...preset, reservationMinutes: 0 });
        await renderDashboardOnPin(chatId, userId, snap, { ...commonPinOpts, preset });
        await syncPinnedMessages('preset_run', { snapshot: snap, preset, skipChatId: chatId, interactive: true });
        await toast(cb.id, `Запущено: ${preset.label}`);
      } catch (err) {
        await toast(cb.id, err.message, true);
      }
    });
    return;
  }

  if (data === 'kettle:reheat') {
    await withKettleLock(async () => {
      const preset = await getPreset();
      const targetTemp = preset.keepWarmTemp || 65;
      const targetTime = preset.keepWarmTime || 120;
      try {
        const snap = await reheatTea({ keepWarmTemp: targetTemp, keepWarmTime: targetTime });
        await renderDashboardOnPin(chatId, userId, snap, { ...commonPinOpts, preset });
        await syncPinnedMessages('reheat', { snapshot: snap, preset, skipChatId: chatId, interactive: true });
        await toast(cb.id, `Подогрев до ${targetTemp} °C`);
      } catch (err) {
        await toast(cb.id, err.message, true);
      }
    });
    return;
  }

  if (data === 'kettle:stop') {
    try {
      await markManualKettleStop();
      const snap = await stopKettle();
      await renderDashboardOnPin(chatId, userId, snap, commonPinOpts);
      await syncPinnedMessages('stop', { snapshot: snap, skipChatId: chatId, interactive: true });
      await toast(cb.id, 'Остановлено');
    } catch (err) {
      await toast(cb.id, err.message, true);
    }
    return;
  }

  // 1-tap tea basket toggle directly from Dashboard Row 2 (action 4/1, prop 2/9).
  if (data === 'basket:toggle') {
    await withKettleLock(async () => {
      try {
        const snap = await switchTeaBasket();
        await renderDashboardOnPin(chatId, userId, snap, commonPinOpts);
        await syncPinnedMessages('basket_toggle', { snapshot: snap, skipChatId: chatId, interactive: true });
        await toast(cb.id, `Заварник: ${snap.teaBasketLabel?.toLowerCase() || 'переключён'}`);
      } catch (err) {
        await toast(cb.id, err.message, true);
      }
    });
    return;
  }

  // Tea & Modes submenu
  if (data === 'tea:menu') {
    const view = buildTeaMenuView();
    await renderChatScreen(chatId, userId, {
      ...commonPinOpts,
      screen: 'sub',
      subBody: view.text,
      replyMarkup: view.reply_markup,
    });
    await toast(cb.id);
    return;
  }

  if (data.startsWith('tea:pick:')) {
    const modeId = clamp(data.split(':')[2], 1, 8, 3);
    const modeDef = COOK_MODES[modeId];
    const draft = {
      cookMode: modeId,
      waterMode: modeDef.waterMode,
      soakingTemp: modeDef.soakingTemp,
      soakingTime: modeDef.soakingTime,
      autoKeepWarm: modeDef.autoKeepWarm,
      keepWarmTime: modeDef.keepWarmTime,
      keepWarmTemp: modeDef.keepWarmTemp,
    };
    await saveDraft(userId, draft);
    const view = buildTeaConfigView(draft);
    await renderChatScreen(chatId, userId, {
      ...commonPinOpts,
      screen: 'sub',
      subBody: view.text,
      replyMarkup: view.reply_markup,
    });
    await toast(cb.id, modeDef.name);
    return;
  }

  if (data === 'tea:water') {
    const draft = await getDraftOrDefault(userId);
    draft.waterMode = draft.waterMode === 1 ? 0 : 1;
    await saveDraft(userId, draft);
    const view = buildTeaConfigView(draft);
    await renderChatScreen(chatId, userId, {
      ...commonPinOpts,
      screen: 'sub',
      subBody: view.text,
      replyMarkup: view.reply_markup,
    });
    await toast(cb.id, draft.waterMode === 1 ? 'С кипячением' : 'Чистая вода');
    return;
  }

  if (data === 'tea:kw:toggle') {
    const draft = await getDraftOrDefault(userId);
    draft.autoKeepWarm = !draft.autoKeepWarm;
    await saveDraft(userId, draft);
    const view = buildTeaConfigView(draft);
    await renderChatScreen(chatId, userId, {
      ...commonPinOpts,
      screen: 'sub',
      subBody: view.text,
      replyMarkup: view.reply_markup,
    });
    await toast(cb.id, draft.autoKeepWarm ? 'Автоподогрев вкл' : 'Автоподогрев выкл');
    return;
  }

  if (data.startsWith('tea:temp:')) {
    const arg = data.split(':')[2];
    if (arg === 'ask') {
      await setFsm(userId, 'tea_temp', {});
      const view = buildLoginPromptView('Введите температуру заваривания (1–100 °C):');
      await renderChatScreen(chatId, userId, {
        ...commonPinOpts,
        screen: 'fsm',
        text: view.text,
        replyMarkup: view.reply_markup,
      });
      await toast(cb.id);
      return;
    }
    const draft = await getDraftOrDefault(userId);
    draft.soakingTemp = clamp(draft.soakingTemp + Number(arg), 1, 100, 95);
    await saveDraft(userId, draft);
    const view = buildTeaConfigView(draft);
    await renderChatScreen(chatId, userId, {
      ...commonPinOpts,
      screen: 'sub',
      subBody: view.text,
      replyMarkup: view.reply_markup,
    });
    await toast(cb.id, `${draft.soakingTemp} °C`);
    return;
  }

  if (data.startsWith('tea:time:')) {
    const arg = data.split(':')[2];
    if (arg === 'ask') {
      await setFsm(userId, 'tea_time', {});
      const view = buildLoginPromptView('Введите время заваривания (1–25 мин):');
      await renderChatScreen(chatId, userId, {
        ...commonPinOpts,
        screen: 'fsm',
        text: view.text,
        replyMarkup: view.reply_markup,
      });
      await toast(cb.id);
      return;
    }
    const draft = await getDraftOrDefault(userId);
    draft.soakingTime = clamp(draft.soakingTime + Number(arg), 1, 25, 3);
    await saveDraft(userId, draft);
    const view = buildTeaConfigView(draft);
    await renderChatScreen(chatId, userId, {
      ...commonPinOpts,
      screen: 'sub',
      subBody: view.text,
      replyMarkup: view.reply_markup,
    });
    await toast(cb.id, `${draft.soakingTime} мин`);
    return;
  }

  if (data.startsWith('tea:kwtemp:')) {
    const arg = data.split(':')[2];
    if (arg === 'ask') {
      await setFsm(userId, 'kw_temp', {});
      const view = buildLoginPromptView('Введите температуру подогрева (40–90 °C):');
      await renderChatScreen(chatId, userId, {
        ...commonPinOpts,
        screen: 'fsm',
        text: view.text,
        replyMarkup: view.reply_markup,
      });
      await toast(cb.id);
      return;
    }
    const draft = await getDraftOrDefault(userId);
    draft.keepWarmTemp = clamp(draft.keepWarmTemp + Number(arg), 40, 90, 65);
    await saveDraft(userId, draft);
    const view = buildTeaConfigView(draft);
    await renderChatScreen(chatId, userId, {
      ...commonPinOpts,
      screen: 'sub',
      subBody: view.text,
      replyMarkup: view.reply_markup,
    });
    await toast(cb.id, `${draft.keepWarmTemp} °C`);
    return;
  }

  if (data.startsWith('tea:kwtime:')) {
    const mins = clamp(data.split(':')[2], 1, 1440, 120);
    const draft = await getDraftOrDefault(userId);
    draft.keepWarmTime = mins;
    await saveDraft(userId, draft);
    const view = buildTeaConfigView(draft);
    await renderChatScreen(chatId, userId, {
      ...commonPinOpts,
      screen: 'sub',
      subBody: view.text,
      replyMarkup: view.reply_markup,
    });
    await toast(cb.id, `Подогрев ${mins} мин`);
    return;
  }

  if (data === 'tea:run') {
    await withKettleLock(async () => {
      const draft = await getDraftOrDefault(userId);
      try {
        const snap = await startBrew({ ...draft, reservationMinutes: 0 });
        await renderDashboardOnPin(chatId, userId, snap, commonPinOpts);
        await syncPinnedMessages('tea_run', { snapshot: snap, skipChatId: chatId, interactive: true });
        await toast(cb.id, `Запущено: ${COOK_MODES[draft.cookMode]?.name || 'Чай'}`);
      } catch (err) {
        await toast(cb.id, err.message, true);
      }
    });
    return;
  }

  if (data === 'tea:savepreset') {
    const draft = await getDraftOrDefault(userId);
    const prevPreset = await getPreset();
    const modeDef = COOK_MODES[draft.cookMode] || COOK_MODES[3];
    const saved = await savePreset({
      ...draft,
      label: modeDef.name,
      time: prevPreset.time,
    });
    const snap = await getCachedSnapshot();
    await syncPinnedMessages('preset_update', { snapshot: snap, preset: saved, skipChatId: chatId, interactive: true });
    await toast(cb.id, `Пресет обновлён: ${saved.label}`);
    return;
  }

  // Delayed start (nested inside Schedule section)
  if (data === 'delay:menu') {
    const [draft, snap] = await Promise.all([getDraftOrDefault(userId), getCachedSnapshot()]);
    const view = buildDelayView(draft, snap);
    await renderChatScreen(chatId, userId, {
      ...commonPinOpts,
      screen: 'sub',
      subBody: view.text,
      replyMarkup: view.reply_markup,
      snapshot: snap,
    });
    await toast(cb.id);
    return;
  }

  if (data === 'delay:ask') {
    await setFsm(userId, 'delay_input', {});
    const view = buildLoginPromptView('Введите задержку в минутах (1–1440) или время старта (ЧЧ:ММ, UTC+3):');
    await renderChatScreen(chatId, userId, {
      ...commonPinOpts,
      screen: 'fsm',
      text: view.text,
      replyMarkup: view.reply_markup,
    });
    await toast(cb.id);
    return;
  }

  if (data.startsWith('delay:run:')) {
    await withKettleLock(async () => {
      const mins = clamp(data.split(':')[2], 1, 1440, 30);
      const draft = await getDraftOrDefault(userId);
      try {
        const snap = await startBrew({ ...draft, reservationMinutes: mins });
        await renderDashboardOnPin(chatId, userId, snap, commonPinOpts);
        await syncPinnedMessages('delay_start', { snapshot: snap, skipChatId: chatId, interactive: true });
        await toast(cb.id, `Старт через ${mins} мин`);
      } catch (err) {
        await toast(cb.id, err.message, true);
      }
    });
    return;
  }

  // Schedule editor
  if (data === 'sched:menu') {
    const [cfg, snap] = await Promise.all([getScheduleConfig(), getCachedSnapshot()]);
    const view = buildScheduleMenuView(cfg);
    await renderChatScreen(chatId, userId, {
      ...commonPinOpts,
      screen: 'sub',
      subBody: view.text,
      replyMarkup: view.reply_markup,
      snapshot: snap,
      schedConfig: cfg,
    });
    await toast(cb.id);
    return;
  }

  if (data === 'sched:add') {
    const preset = await getPreset();
    const res = await addSlot(preset);
    if (!res.ok) {
      await toast(cb.id, 'Достигнут лимит слотов (6)', true);
      return;
    }
    const view = buildScheduleEditView(res.slot, res.config.slots.length > 1);
    await renderChatScreen(chatId, userId, {
      ...commonPinOpts,
      screen: 'sub',
      subBody: view.text,
      replyMarkup: view.reply_markup,
      schedConfig: res.config,
    });
    await toast(cb.id, 'Слот добавлен');
    return;
  }

  if (data.startsWith('sched:edit:')) {
    const slotId = data.split(':')[2];
    const cfg = await getScheduleConfig();
    const slot = cfg.slots.find((s) => s.id === slotId);
    if (!slot) {
      await toast(cb.id, 'Слот не найден', true);
      return;
    }
    const view = buildScheduleEditView(slot, cfg.slots.length > 1);
    await renderChatScreen(chatId, userId, {
      ...commonPinOpts,
      screen: 'sub',
      subBody: view.text,
      replyMarkup: view.reply_markup,
      schedConfig: cfg,
    });
    await toast(cb.id);
    return;
  }

  if (data.startsWith('sched:tog:')) {
    const parts = data.split(':');
    const slotId = parts[2];
    const stayInEdit = parts[3] === 'edit';
    const res = await toggleSlot(slotId);
    if (!res) {
      await toast(cb.id, 'Слот не найден', true);
      return;
    }
    const view = stayInEdit
      ? buildScheduleEditView(res.slot, res.config.slots.length > 1)
      : buildScheduleMenuView(res.config);
    const snap = await getCachedSnapshot();
    await renderChatScreen(chatId, userId, {
      ...commonPinOpts,
      screen: 'sub',
      subBody: view.text,
      replyMarkup: view.reply_markup,
      snapshot: snap,
      schedConfig: res.config,
    });
    await syncPinnedMessages('schedule_change', {
      snapshot: snap,
      schedConfig: res.config,
      skipChatId: chatId,
      interactive: true,
    });
    await toast(cb.id, res.slot.enabled ? 'Слот включён' : 'Слот выключен');
    return;
  }

  if (data.startsWith('sched:time:')) {
    const slotId = data.split(':')[2];
    await setFsm(userId, 'sched_time', { slotId });
    const view = buildLoginPromptView('Введите время запуска в формате ЧЧ:ММ (UTC+3), например 08:50:');
    await renderChatScreen(chatId, userId, {
      ...commonPinOpts,
      screen: 'fsm',
      text: view.text,
      replyMarkup: view.reply_markup,
    });
    await toast(cb.id);
    return;
  }

  if (data.startsWith('sched:day:')) {
    const parts = data.split(':');
    const res = await toggleSlotDay(parts[2], Number(parts[3]));
    if (!res) {
      await toast(cb.id, 'Ошибка обновления', true);
      return;
    }
    const view = buildScheduleEditView(res.slot, res.config.slots.length > 1);
    const snap = await getCachedSnapshot();
    await renderChatScreen(chatId, userId, {
      ...commonPinOpts,
      screen: 'sub',
      subBody: view.text,
      replyMarkup: view.reply_markup,
      snapshot: snap,
      schedConfig: res.config,
    });
    await syncPinnedMessages('schedule_change', {
      snapshot: snap,
      schedConfig: res.config,
      skipChatId: chatId,
      interactive: true,
    });
    await toast(cb.id, 'Дни обновлены');
    return;
  }

  if (data.startsWith('sched:mode:')) {
    const slotId = data.split(':')[2];
    const view = buildScheduleModePickerView(slotId);
    await renderChatScreen(chatId, userId, {
      ...commonPinOpts,
      screen: 'sub',
      subBody: view.text,
      replyMarkup: view.reply_markup,
    });
    await toast(cb.id);
    return;
  }

  if (data.startsWith('sched:setmode:')) {
    const parts = data.split(':');
    const slotId = parts[2];
    const modeId = clamp(parts[3], 1, 8, 3);
    const modeDef = COOK_MODES[modeId];
    const res = await updateSlot(slotId, {
      cookMode: modeId,
      soakingTemp: modeDef.soakingTemp,
      soakingTime: modeDef.soakingTime,
      waterMode: modeDef.waterMode,
    });
    if (!res) {
      await toast(cb.id, 'Слот не найден', true);
      return;
    }
    const view = buildScheduleEditView(res.slot, res.config.slots.length > 1);
    const snap = await getCachedSnapshot();
    await renderChatScreen(chatId, userId, {
      ...commonPinOpts,
      screen: 'sub',
      subBody: view.text,
      replyMarkup: view.reply_markup,
      snapshot: snap,
      schedConfig: res.config,
    });
    await syncPinnedMessages('schedule_change', {
      snapshot: snap,
      schedConfig: res.config,
      skipChatId: chatId,
      interactive: true,
    });
    await toast(cb.id, modeDef.name);
    return;
  }

  if (data.startsWith('sched:kw:')) {
    const slotId = data.split(':')[2];
    const cfg = await getScheduleConfig();
    const slot = cfg.slots.find((s) => s.id === slotId);
    if (!slot) {
      await toast(cb.id, 'Слот не найден', true);
      return;
    }
    const res = await updateSlot(slotId, { autoKeepWarm: !slot.autoKeepWarm });
    if (!res) {
      await toast(cb.id, 'Слот не найден', true);
      return;
    }
    const view = buildScheduleEditView(res.slot, res.config.slots.length > 1);
    await renderChatScreen(chatId, userId, {
      ...commonPinOpts,
      screen: 'sub',
      subBody: view.text,
      replyMarkup: view.reply_markup,
      schedConfig: res.config,
    });
    await syncPinnedMessages('schedule_change', { schedConfig: res.config, skipChatId: chatId, interactive: true });
    await toast(cb.id, res.slot.autoKeepWarm ? 'Автоподогрев вкл' : 'Автоподогрев выкл');
    return;
  }

  if (data.startsWith('sched:temp:') || data.startsWith('sched:soak:') || data.startsWith('sched:kwtime:')) {
    const parts = data.split(':');
    const kind = parts[1];
    const slotId = parts[2];
    const val = Number(parts[3]);
    const cfg = await getScheduleConfig();
    const slot = cfg.slots.find((s) => s.id === slotId);
    if (!slot) {
      await toast(cb.id, 'Слот не найден', true);
      return;
    }
    const patch =
      kind === 'temp'
        ? { soakingTemp: slot.soakingTemp + val }
        : kind === 'soak'
          ? { soakingTime: slot.soakingTime + val }
          : { keepWarmTime: val };
    const res = await updateSlot(slotId, patch);
    if (!res) {
      await toast(cb.id, 'Слот не найден', true);
      return;
    }
    const view = buildScheduleEditView(res.slot, res.config.slots.length > 1);
    await renderChatScreen(chatId, userId, {
      ...commonPinOpts,
      screen: 'sub',
      subBody: view.text,
      replyMarkup: view.reply_markup,
      schedConfig: res.config,
    });
    await syncPinnedMessages('schedule_change', { schedConfig: res.config, skipChatId: chatId, interactive: true });
    await toast(cb.id, 'Сохранено');
    return;
  }

  if (data.startsWith('sched:del:')) {
    const slotId = data.split(':')[2];
    const res = await deleteSlot(slotId);
    if (!res.ok) {
      await toast(cb.id, res.reason === 'MIN_ONE' ? 'Нужен минимум 1 слот' : 'Слот не найден', true);
      return;
    }
    const view = buildScheduleMenuView(res.config);
    const snap = await getCachedSnapshot();
    await renderChatScreen(chatId, userId, {
      ...commonPinOpts,
      screen: 'sub',
      subBody: view.text,
      replyMarkup: view.reply_markup,
      snapshot: snap,
      schedConfig: res.config,
    });
    await syncPinnedMessages('schedule_change', {
      snapshot: snap,
      schedConfig: res.config,
      skipChatId: chatId,
      interactive: true,
    });
    await toast(cb.id, 'Слот удалён');
    return;
  }

  // Settings (rare device params, force repin, access control, logout)
  if (data === 'set:menu') {
    const [snap, ownerFlag] = await Promise.all([getCachedSnapshot(), isOwner(userId)]);
    const view = buildSettingsView(snap, ownerFlag);
    await renderChatScreen(chatId, userId, {
      ...commonPinOpts,
      screen: 'sub',
      subBody: view.text,
      replyMarkup: view.reply_markup,
      snapshot: snap,
    });
    await toast(cb.id);
    return;
  }

  if (data.startsWith('set:tog:')) {
    const key = data.split(':')[2];
    if (!isWritableSetting(key)) {
      await toast(cb.id, 'Настройка не поддерживается', true);
      return;
    }
    try {
      const current = (await getCachedSnapshot()) || (await getKettleStatus({ saveCache: true }));
      const nextVal = !current[key];
      const snap = await setDeviceSetting(key, nextVal);
      const ownerFlag = await isOwner(userId);
      const view = buildSettingsView(snap, ownerFlag);
      await renderChatScreen(chatId, userId, {
        ...commonPinOpts,
        screen: 'sub',
        subBody: view.text,
        replyMarkup: view.reply_markup,
        snapshot: snap,
      });
      await toast(cb.id, nextVal ? 'Включено' : 'Выключено');
    } catch (err) {
      await toast(cb.id, err.message, true);
    }
    return;
  }

  if (data === 'pin:recreate') {
    const snap = await getCachedSnapshot();
    const res = await renderDashboardOnPin(chatId, userId, snap, {
      ...commonPinOpts,
      forceRepin: true,
      ensureKbRemoved: true,
    });
    await syncPinnedMessages('repin', { snapshot: snap, skipChatId: chatId, interactive: true });
    await toast(
      cb.id,
      res.status === 'created' ? 'Главный экран перезакреплён' : 'Не удалось перезакрепить',
      res.status !== 'created',
    );
    return;
  }

  // Owner-only access & invite management
  if (data.startsWith('access:')) {
    if (!(await isOwner(userId))) {
      await toast(cb.id, 'Доступно только владельцу', true);
      return;
    }

    if (data === 'access:menu') {
      const [uRes, iRes, botUsername] = await Promise.all([
        listUsers(userId),
        listInvites(userId),
        getBotUsername(),
      ]);
      const view = buildAccessMenuView(uRes.users, iRes.invites, botUsername);
      await renderChatScreen(chatId, userId, {
        ...commonPinOpts,
        screen: 'sub',
        subBody: view.text,
        replyMarkup: view.reply_markup,
      });
      await toast(cb.id);
      return;
    }

    if (data === 'access:invite:new') {
      const created = await createInvite(userId, { ttlHours: 24 });
      if (!created.ok) {
        const msg = created.reason === 'INVITE_LIMIT'
          ? 'Достигнут лимит активных приглашений (10)'
          : 'Ошибка создания приглашения';
        await toast(cb.id, msg, true);
        return;
      }
      const [uRes, iRes, botUsername] = await Promise.all([
        listUsers(userId),
        listInvites(userId),
        getBotUsername(),
      ]);
      const view = buildAccessMenuView(uRes.users, iRes.invites, botUsername);
      await renderChatScreen(chatId, userId, {
        ...commonPinOpts,
        screen: 'sub',
        subBody: view.text,
        replyMarkup: view.reply_markup,
      });
      await toast(cb.id, `Создан код: ${created.code}`);
      return;
    }

    if (data.startsWith('access:invdel:')) {
      const invId = data.split(':')[2];
      const delRes = await revokeInvite(userId, invId);
      const [uRes, iRes, botUsername] = await Promise.all([
        listUsers(userId),
        listInvites(userId),
        getBotUsername(),
      ]);
      const view = buildAccessMenuView(uRes.users, iRes.invites, botUsername);
      await renderChatScreen(chatId, userId, {
        ...commonPinOpts,
        screen: 'sub',
        subBody: view.text,
        replyMarkup: view.reply_markup,
      });
      await toast(cb.id, delRes.ok ? 'Приглашение удалено' : 'Приглашение не найдено', !delRes.ok);
      return;
    }

    if (data.startsWith('access:revoke:')) {
      const targetId = data.split(':')[2];
      const res = await revokeUser(userId, targetId);
      if (res.ok) {
        await clearFsm(Number(targetId));
        if (res.targetChatId) {
          await closeChatPin(res.targetChatId, Number(targetId));
        }
      }
      const [uRes, iRes, botUsername] = await Promise.all([
        listUsers(userId),
        listInvites(userId),
        getBotUsername(),
      ]);
      const view = buildAccessMenuView(uRes.users, iRes.invites, botUsername);
      await renderChatScreen(chatId, userId, {
        ...commonPinOpts,
        screen: 'sub',
        subBody: view.text,
        replyMarkup: view.reply_markup,
      });
      const msg = res.ok
        ? 'Доступ отозван'
        : res.reason === 'CANNOT_REVOKE_OWNER'
          ? 'Нельзя отозвать владельца'
          : 'Пользователь не найден';
      await toast(cb.id, msg, !res.ok);
      return;
    }
  }

  await toast(cb.id, 'Кнопка устарела');
}
