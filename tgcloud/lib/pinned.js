// Unified single pinned dashboard message engine & multi-chat fan-out sync.
// Updates strictly in place via editMessageText to avoid pin clutter.

import { api, kv, tasks, BotApiError, TaskError } from 'sdk';
import { getAquariumScheduleConfig } from './aquarium_scheduler.js';
import { getActiveUsers, getUserProfile } from './auth.js';
import { sha256Hex } from './crypto.js';
import {
  DEFAULT_TZ_OFFSET_MIN,
  computeNextRun,
  defaultPreset,
  getPreset,
  getScheduleConfig,
} from './scheduler.js';
import {
  FSM_TTL_SECONDS,
  buildAquariumDashboardView,
  buildClosedView,
  buildDashboardView,
  buildMultiStatusLine,
  buildStatusLine,
  buildVacuumDashboardView,
  composeSubmenuText,
  prependDeviceTabs,
  removeReplyKeyboard,
  safeDeleteMessage,
} from './ui.js';
import { getCachedDeviceSnapshot, getCachedSnapshot } from './xiaomi.js';

const COMMANDS_VERSION = 3;
export const REPLY_KB_REMOVED_VERSION = 2;

export function pinKey(chatId) {
  return `pin:chat:${chatId}`;
}

function legacyMenuKey(chatId) {
  return `ui:menu:${chatId}`;
}

export function buildClosedStatus() {
  return '🔒 Сессия закрыта';
}

export function buildPinnedStatus(snapshot, nextRun, nowMs = Date.now(), tzOffsetMin = DEFAULT_TZ_OFFSET_MIN) {
  return buildStatusLine(snapshot, nextRun, nowMs, tzOffsetMin);
}

function contentHash(text, replyMarkup) {
  return sha256Hex(`${text}\n${JSON.stringify(replyMarkup || null)}`);
}

function isNotModifiedError(err) {
  return err instanceof BotApiError && String(err.description || '').toLowerCase().includes('message is not modified');
}

function isMissingEditableMessage(err) {
  if (!(err instanceof BotApiError)) return false;
  const d = String(err.description || '').toLowerCase();
  return (
    d.includes('message to edit not found') ||
    d.includes('message to pin not found') ||
    d.includes('message not found') ||
    d.includes('message_id_invalid') ||
    d.includes('message can\'t be edited') ||
    d.includes('message cannot be edited')
  );
}

function isForbiddenChatError(err) {
  if (!(err instanceof BotApiError)) return false;
  if (err.code === 403) return true;
  const d = String(err.description || '').toLowerCase();
  return d.includes('chat not found') || d.includes('bot was blocked') || d.includes('user is deactivated');
}

export async function cleanupPendingKbNotice(chatId, existingRec = null) {
  const key = pinKey(chatId);
  const rec = existingRec || (await kv.get(key, { consistent: true }));
  if (!rec || !rec.kbNoticeMessageId) return rec;
  await safeDeleteMessage(chatId, rec.kbNoticeMessageId);
  const updated = { ...rec, kbNoticeMessageId: null };
  await kv.set(key, updated);
  return updated;
}

export async function ensureReplyKeyboardRemoved(chatId, existingRec = null) {
  const legacy = await kv.get(legacyMenuKey(chatId));
  if (legacy && legacy.messageId && legacy.messageId !== existingRec?.pinnedMessageId) {
    await safeDeleteMessage(chatId, legacy.messageId);
  }
  if (legacy) {
    await kv.delete(legacyMenuKey(chatId));
  }
  const curVersion = Number(existingRec?.replyKbRemovedVersion) || 0;
  if (curVersion >= REPLY_KB_REMOVED_VERSION) {
    return {
      removed: true,
      version: curVersion,
      noticeMsgId: existingRec?.kbNoticeMessageId ?? null,
    };
  }
  const noticeMsgId = await removeReplyKeyboard(chatId);
  return {
    removed: Boolean(noticeMsgId),
    version: noticeMsgId ? REPLY_KB_REMOVED_VERSION : curVersion,
    noticeMsgId,
  };
}

export function resolveActiveTab(subscriptions, preferredTab) {
  const subs = Array.isArray(subscriptions) && subscriptions.length > 0 ? subscriptions : ['kettle'];
  if (preferredTab && subs.includes(preferredTab)) return preferredTab;
  return subs[0];
}

export function buildDeviceDashboardForChat(snapshots, preset, schedConfig, subscriptions, preferredTab, nowMs = Date.now(), aqSchedConfig = null) {
  const subs = Array.isArray(subscriptions) && subscriptions.length > 0 ? subscriptions : ['kettle'];
  const activeTab = resolveActiveTab(subs, preferredTab);
  const tzOffsetMin = Number.isFinite(schedConfig?.tzOffsetMin) ? schedConfig.tzOffsetMin : DEFAULT_TZ_OFFSET_MIN;
  const nextRun = computeNextRun(schedConfig, nowMs);

  let baseView;
  if (activeTab === 'vacuum') {
    baseView = buildVacuumDashboardView(snapshots?.vacuum);
  } else if (activeTab === 'aquarium') {
    baseView = buildAquariumDashboardView(snapshots?.aquarium, aqSchedConfig, nowMs);
  } else {
    baseView = buildDashboardView(snapshots?.kettle, preset, schedConfig, nowMs);
  }

  // Keep Message 1 as the compact 1-line pinned bar, Message 2 as the detailed dashboard card.
  const line1 = buildMultiStatusLine(snapshots, subs, activeTab, nextRun, nowMs, tzOffsetMin);
  const inlineKeyboard = prependDeviceTabs(baseView.reply_markup.inline_keyboard, subs, activeTab);
  return {
    activeTab,
    statusLine: line1,
    text: baseView.text,
    reply_markup: { inline_keyboard: inlineKeyboard },
  };
}

async function loadAllDeviceSnapshots(overrideKettle) {
  const [kettle, vacuum, aquarium] = await Promise.all([
    overrideKettle !== undefined ? overrideKettle : getCachedSnapshot(),
    getCachedDeviceSnapshot('vacuum'),
    getCachedDeviceSnapshot('aquarium'),
  ]);
  return { kettle, vacuum, aquarium };
}

function buildRecord(chatId, userId, meta, state) {
  return {
    chatId,
    userId,
    active: state.active,
    pinned: state.pinned,
    replyKbRemoved: Boolean(meta.replyKbRemoved),
    replyKbRemovedVersion: meta.replyKbRemovedVersion ?? 0,
    kbNoticeMessageId: meta.kbNoticeMessageId ?? null,
    commandsSynced: Boolean(meta.commandsSynced),
    commandsVersion: meta.commandsVersion ?? 0,
    pinnedMessageId: state.pinnedMessageId ?? null,
    lastPinHash: state.lastPinHash ?? '',
    panelMessageId: state.panelMessageId ?? null,
    lastHash: state.lastHash ?? '',
    screen: meta.screen || 'dash',
    activeTab: meta.activeTab || 'kettle',
    subBody: meta.subBody ?? null,
    subMarkup: meta.subMarkup ?? null,
    updatedAt: state.nowMs,
  };
}

async function createAndPinBar(chatId, pinText, oldPinnedId, clearAllPins) {
  if (clearAllPins) {
    try {
      await api.unpinAllChatMessages({ chat_id: chatId });
    } catch (unpinErr) {
      if (isForbiddenChatError(unpinErr)) return { status: 'forbidden' };
    }
    if (oldPinnedId) {
      await safeDeleteMessage(chatId, oldPinnedId);
    }
  } else if (oldPinnedId) {
    await safeDeleteMessage(chatId, oldPinnedId);
  }

  const sent = await api.sendMessage({
    chat_id: chatId,
    text: pinText,
    disable_notification: true,
  });

  let pinned = true;
  try {
    await api.pinChatMessage({
      chat_id: chatId,
      message_id: sent.message_id,
      disable_notification: true,
    });
  } catch (pinErr) {
    if (isForbiddenChatError(pinErr)) return { status: 'forbidden' };
    pinned = false;
    console.warn('pinChatMessage failed:', pinErr?.message || pinErr);
  }

  return { status: 'created', messageId: sent.message_id, pinned };
}

async function syncPinnedBar(chatId, rec, pinText, opts = {}) {
  const pinHash = contentHash(pinText, null);
  const forceRepin = Boolean(opts.forceRepin);
  const verifyPin = Boolean(opts.verifyPin);

  let needsRestorePin = Boolean(rec && rec.pinned === false);
  if (!forceRepin && verifyPin && rec && rec.pinnedMessageId) {
    try {
      const chat = await api.getChat({ chat_id: chatId });
      if (chat?.pinned_message?.message_id !== rec.pinnedMessageId) {
        needsRestorePin = true;
      }
    } catch (chatErr) {
      if (isForbiddenChatError(chatErr)) return { status: 'forbidden', pinHash };
    }
  }

  if (!forceRepin && rec && rec.pinnedMessageId) {
    const needEdit = rec.lastPinHash !== pinHash || Boolean(!rec.panelMessageId);
    let editedStatus = 'unchanged';
    if (needEdit) {
      try {
        await api.editMessageText({
          chat_id: chatId,
          message_id: rec.pinnedMessageId,
          text: pinText,
          reply_markup: { inline_keyboard: [] },
        });
        editedStatus = 'edited';
      } catch (err) {
        if (isNotModifiedError(err)) {
          editedStatus = 'not_modified';
        } else if (isForbiddenChatError(err)) {
          return { status: 'forbidden', pinHash };
        } else if (err instanceof BotApiError && err.code === 429) {
          return { status: 'rate_limited', retryAfter: err.parameters?.retry_after || 5, pinHash };
        } else if (isMissingEditableMessage(err)) {
          editedStatus = null;
        } else {
          return { status: 'error', message: err.message, pinHash };
        }
      }
    }

    if (editedStatus !== null) {
      let pinned = rec.pinned !== false;
      if (needsRestorePin) {
        try {
          await api.pinChatMessage({
            chat_id: chatId,
            message_id: rec.pinnedMessageId,
            disable_notification: true,
          });
          pinned = true;
        } catch (pinErr) {
          if (isMissingEditableMessage(pinErr)) {
            const recreated = await createAndPinBar(chatId, pinText, rec.pinnedMessageId, false);
            return { ...recreated, pinHash };
          }
          if (isForbiddenChatError(pinErr)) return { status: 'forbidden', pinHash };
          pinned = false;
          console.warn('pinChatMessage restore failed:', pinErr?.message || pinErr);
        }
      }
      return { status: editedStatus, messageId: rec.pinnedMessageId, pinned, pinHash };
    }
  }

  const created = await createAndPinBar(chatId, pinText, rec?.pinnedMessageId || null, forceRepin);
  return { ...created, pinHash };
}

async function syncPanelMessage(chatId, rec, text, replyMarkup, opts = {}) {
  const panelHash = contentHash(text, replyMarkup);
  const forceRecreate = Boolean(opts.forceRecreate);
  const forceEdit = Boolean(opts.forceEdit);
  const existingPanelId = rec?.panelMessageId || (opts.allowLegacyPinAsPanel ? rec?.pinnedMessageId : null);

  if (!forceRecreate && existingPanelId) {
    if (!forceEdit && rec?.lastHash === panelHash && rec?.screen === opts.screen) {
      return { status: 'unchanged', messageId: existingPanelId, panelHash };
    }
    try {
      await api.editMessageText({
        chat_id: chatId,
        message_id: existingPanelId,
        text,
        reply_markup: replyMarkup,
      });
      return { status: 'edited', messageId: existingPanelId, panelHash };
    } catch (err) {
      if (isNotModifiedError(err)) {
        return { status: 'not_modified', messageId: existingPanelId, panelHash };
      }
      if (isForbiddenChatError(err)) return { status: 'forbidden', panelHash };
      if (err instanceof BotApiError && err.code === 429) {
        return { status: 'rate_limited', retryAfter: err.parameters?.retry_after || 5, panelHash };
      }
      if (!isMissingEditableMessage(err)) {
        return { status: 'error', message: err.message, panelHash };
      }
    }
  }

  if (forceRecreate && rec?.panelMessageId) {
    await safeDeleteMessage(chatId, rec.panelMessageId);
  }

  const sent = await api.sendMessage({
    chat_id: chatId,
    text,
    reply_markup: replyMarkup,
    disable_notification: true,
  });
  return { status: 'created', messageId: sent.message_id, panelHash };
}

async function upsertChatMessages(chatId, userId, pinText, panelText, panelMarkup, opts = {}) {
  const nowMs = opts.nowMs || Date.now();
  const key = pinKey(chatId);
  const rec = opts.existingRecord === undefined ? await kv.get(key, { consistent: true }) : opts.existingRecord;
  const forceRepin = Boolean(opts.forceRepin);
  const forceEdit = Boolean(opts.forceEdit);
  const verifyPin = Boolean(opts.verifyPin);
  const skipPanelUpdate = Boolean(opts.skipPanelUpdate);
  const screen = opts.screen || rec?.screen || 'dash';
  const activeTab = opts.activeTab || rec?.activeTab || 'kettle';
  const subBody = opts.subBody !== undefined ? opts.subBody : (screen === 'sub' ? rec?.subBody ?? null : null);
  const subMarkup = opts.subMarkup !== undefined ? opts.subMarkup : (screen === 'sub' ? rec?.subMarkup ?? null : null);
  const activeFlag = opts.active !== undefined ? Boolean(opts.active) : true;
  const replyKbRemoved = opts.replyKbRemoved !== undefined ? Boolean(opts.replyKbRemoved) : Boolean(rec?.replyKbRemoved);
  const replyKbRemovedVersion = opts.replyKbRemovedVersion !== undefined ? Number(opts.replyKbRemovedVersion) : (Number(rec?.replyKbRemovedVersion) || 0);
  const kbNoticeMessageId = opts.kbNoticeMessageId !== undefined ? opts.kbNoticeMessageId : (rec?.kbNoticeMessageId ?? null);
  const commandsSynced = opts.commandsSynced !== undefined ? Boolean(opts.commandsSynced) : Boolean(rec?.commandsSynced);
  const commandsVersion = opts.commandsVersion !== undefined ? opts.commandsVersion : (rec?.commandsVersion ?? 0);

  const meta = { screen, activeTab, subBody, subMarkup, replyKbRemoved, replyKbRemovedVersion, kbNoticeMessageId, commandsSynced, commandsVersion };

  if (!forceRepin && !forceEdit && opts.expectedUpdatedAt !== undefined) {
    const latest = await kv.get(key, { consistent: true });
    if (latest && ((latest.updatedAt || 0) > opts.expectedUpdatedAt || latest.screen !== rec?.screen)) {
      return { status: 'unchanged', messageId: latest.panelMessageId || latest.pinnedMessageId };
    }
  }

  try {
    // Unauthorized / login prompt screens only update the interactive panel (never pin).
    if (!activeFlag) {
      const panelRes = await syncPanelMessage(chatId, rec, panelText, panelMarkup, {
        forceRecreate: false,
        forceEdit,
        screen,
        allowLegacyPinAsPanel: true,
      });
      if (panelRes.status === 'forbidden') {
        await kv.set(key, buildRecord(chatId, userId, meta, {
          active: false,
          pinned: false,
          pinnedMessageId: null,
          lastPinHash: '',
          panelMessageId: null,
          lastHash: '',
          nowMs,
        }));
        return { status: 'forbidden' };
      }
      if (panelRes.status === 'rate_limited') {
        return { status: 'rate_limited', retryAfter: panelRes.retryAfter };
      }
      if (panelRes.status === 'error') {
        return { status: 'error', message: panelRes.message };
      }
      const nextPinnedId = rec?.pinnedMessageId && rec.pinnedMessageId !== panelRes.messageId
        ? rec.pinnedMessageId
        : null;
      await kv.set(key, buildRecord(chatId, userId, meta, {
        active: false,
        pinned: Boolean(nextPinnedId && rec?.pinned),
        pinnedMessageId: nextPinnedId,
        lastPinHash: nextPinnedId ? (rec?.lastPinHash || '') : '',
        panelMessageId: panelRes.messageId,
        lastHash: panelRes.panelHash,
        nowMs,
      }));
      return { status: panelRes.status, messageId: panelRes.messageId, pinned: false };
    }

    // Active chat: Message 1 = compact pinned status bar (no buttons).
    const barRes = await syncPinnedBar(chatId, rec, pinText, { forceRepin, verifyPin });
    if (barRes.status === 'forbidden') {
      await kv.set(key, buildRecord(chatId, userId, meta, {
        active: false,
        pinned: false,
        pinnedMessageId: null,
        lastPinHash: '',
        panelMessageId: null,
        lastHash: '',
        nowMs,
      }));
      return { status: 'forbidden' };
    }
    if (barRes.status === 'rate_limited') {
      return { status: 'rate_limited', retryAfter: barRes.retryAfter };
    }
    if (barRes.status === 'error') {
      return { status: 'error', message: barRes.message };
    }

    // Message 2 = detailed dashboard or submenu with all inline buttons (unpinned).
    let panelRes = {
      status: 'unchanged',
      messageId: rec?.panelMessageId ?? null,
      panelHash: rec?.lastHash ?? '',
    };
    if (!skipPanelUpdate) {
      panelRes = await syncPanelMessage(chatId, rec, panelText, panelMarkup, {
        forceRecreate: forceRepin,
        forceEdit,
        screen,
      });
      if (panelRes.status === 'forbidden') {
        await kv.set(key, buildRecord(chatId, userId, meta, {
          active: false,
          pinned: false,
          pinnedMessageId: null,
          lastPinHash: '',
          panelMessageId: null,
          lastHash: '',
          nowMs,
        }));
        return { status: 'forbidden' };
      }
      if (panelRes.status === 'rate_limited') {
        return { status: 'rate_limited', retryAfter: panelRes.retryAfter };
      }
      if (panelRes.status === 'error') {
        return { status: 'error', message: panelRes.message };
      }
    }

    const nextRec = buildRecord(chatId, userId, meta, {
      active: true,
      pinned: barRes.pinned,
      pinnedMessageId: barRes.messageId,
      lastPinHash: barRes.pinHash,
      panelMessageId: panelRes.messageId,
      lastHash: panelRes.panelHash,
      nowMs,
    });
    if (!forceRepin && !forceEdit && opts.expectedUpdatedAt !== undefined) {
      await kv.compareAndSwap(key, rec, nextRec);
    } else {
      await kv.set(key, nextRec);
    }

    const overallStatus =
      barRes.status === 'created' || panelRes.status === 'created'
        ? 'created'
        : barRes.status === 'edited' || panelRes.status === 'edited'
          ? 'edited'
          : barRes.status === 'not_modified' || panelRes.status === 'not_modified'
            ? 'not_modified'
            : 'unchanged';

    return {
      status: overallStatus,
      messageId: panelRes.messageId || barRes.messageId,
      pinnedMessageId: barRes.messageId,
      panelMessageId: panelRes.messageId,
      pinned: barRes.pinned,
    };
  } catch (err) {
    if (isForbiddenChatError(err)) {
      await kv.set(key, buildRecord(chatId, userId, meta, {
        active: false,
        pinned: false,
        pinnedMessageId: null,
        lastPinHash: '',
        panelMessageId: null,
        lastHash: '',
        nowMs,
      }));
      return { status: 'forbidden' };
    }
    if (err instanceof BotApiError && err.code === 429) {
      return { status: 'rate_limited', retryAfter: err.parameters?.retry_after || 5 };
    }
    return { status: 'error', message: err.message };
  }
}

export async function renderChatScreen(chatId, userId, opts = {}) {
  const nowMs = opts.nowMs || Date.now();
  const existing = opts.existingRecord !== undefined
    ? opts.existingRecord
    : await kv.get(pinKey(chatId), { consistent: true });

  let replyKbRemoved = Boolean(existing?.replyKbRemoved);
  let replyKbRemovedVersion = Number(existing?.replyKbRemovedVersion) || 0;
  let kbNoticeMessageId = existing?.kbNoticeMessageId ?? null;
  if (opts.ensureKbRemoved && replyKbRemovedVersion < REPLY_KB_REMOVED_VERSION) {
    const kbRes = await ensureReplyKeyboardRemoved(chatId, existing);
    replyKbRemoved = kbRes.removed;
    replyKbRemovedVersion = kbRes.version;
    kbNoticeMessageId = kbRes.noticeMsgId ?? null;
  }

  let commandsSynced = Boolean(existing?.commandsSynced);
  let commandsVersion = existing?.commandsVersion ?? 0;
  if (opts.syncCommands && commandsVersion !== COMMANDS_VERSION) {
    try {
      await api.setMyCommands({
        commands: [
          { command: 'start', description: 'Главный экран' },
          { command: 'stop', description: 'Остановить чайник' },
          { command: 'logout', description: 'Выйти' },
        ],
      });
      commandsSynced = true;
      commandsVersion = COMMANDS_VERSION;
    } catch {
      // Non-fatal.
    }
  }

  const screen = opts.screen || 'dash';
  let finalText = opts.text || '';
  let pinText = opts.pinText || '';
  let subBody = null;
  let subMarkup = null;

  const activeFlag = opts.active !== undefined ? Boolean(opts.active) : true;
  let activeTab = opts.activeTab || existing?.activeTab || 'kettle';
  if (screen === 'sub' && opts.subBody !== undefined) {
    const profile = opts.userProfile || (await getUserProfile(userId));
    const subs = profile?.subscriptions || ['kettle'];
    activeTab = resolveActiveTab(subs, activeTab);
    const snapshots = opts.snapshots || (await loadAllDeviceSnapshots(opts.snapshot));
    const sched = opts.schedConfig || (await getScheduleConfig());
    const nextRun = computeNextRun(sched, nowMs);
    pinText = buildMultiStatusLine(snapshots, subs, activeTab, nextRun, nowMs, sched.tzOffsetMin);
    subBody = opts.subBody;
    subMarkup = opts.replyMarkup || null;
    finalText = composeSubmenuText(pinText, subBody);
  } else if (activeFlag && !pinText) {
    const profile = opts.userProfile || (await getUserProfile(userId));
    const subs = profile?.subscriptions || ['kettle'];
    activeTab = resolveActiveTab(subs, activeTab);
    const snapshots = opts.snapshots || (await loadAllDeviceSnapshots(opts.snapshot));
    const sched = opts.schedConfig || (await getScheduleConfig());
    const nextRun = computeNextRun(sched, nowMs);
    pinText = buildMultiStatusLine(snapshots, subs, activeTab, nextRun, nowMs, sched.tzOffsetMin);
  }

  return upsertChatMessages(chatId, userId, pinText, finalText, opts.replyMarkup, {
    existingRecord: existing,
    forceRepin: Boolean(opts.forceRepin),
    forceEdit: Boolean(opts.forceEdit),
    verifyPin: Boolean(opts.verifyPin),
    screen,
    activeTab,
    subBody,
    subMarkup,
    active: activeFlag,
    replyKbRemoved,
    replyKbRemovedVersion,
    kbNoticeMessageId,
    commandsSynced,
    commandsVersion,
    nowMs,
  });
}

export async function renderDashboardOnPin(chatId, userId, snapshot, opts = {}) {
  const nowMs = opts.nowMs || Date.now();
  const existing = opts.existingRecord !== undefined
    ? opts.existingRecord
    : await kv.get(pinKey(chatId), { consistent: true });
  const [preset, schedConfig, aqSchedConfig, profile, snapshots] = await Promise.all([
    opts.preset || getPreset(),
    opts.schedConfig || getScheduleConfig(),
    opts.aqSchedConfig || getAquariumScheduleConfig(),
    opts.userProfile || getUserProfile(userId),
    opts.snapshots || loadAllDeviceSnapshots(snapshot),
  ]);
  const subs = profile?.subscriptions || ['kettle'];
  const activeTab = resolveActiveTab(subs, opts.activeTab || existing?.activeTab);
  const view = buildDeviceDashboardForChat(snapshots, preset, schedConfig, subs, activeTab, nowMs, aqSchedConfig);
  return renderChatScreen(chatId, userId, {
    ...opts,
    existingRecord: existing,
    screen: 'dash',
    activeTab: view.activeTab,
    pinText: view.statusLine,
    text: opts.banner ? `${opts.banner}\n${view.text}` : view.text,
    replyMarkup: view.reply_markup,
    snapshots,
    schedConfig,
    userProfile: profile,
    nowMs,
  });
}

export async function syncSingleChatPin(chatId, userId, text, _textHash, opts = {}) {
  const replyMarkup = opts.replyMarkup || undefined;
  return upsertChatMessages(chatId, userId, opts.pinText || text.split('\n')[0], text, replyMarkup, {
    existingRecord: opts.existingRecord,
    forceRepin: opts.forceRepin,
    forceEdit: opts.forceEdit,
    verifyPin: opts.verifyPin,
    screen: opts.screen || 'dash',
    subBody: opts.subBody ?? null,
    subMarkup: opts.subMarkup ?? null,
    nowMs: opts.nowMs || Date.now(),
  });
}

export async function syncPinnedMessages(reason = 'manual', opts = {}) {
  const nowMs = opts.nowMs || Date.now();
  const offset = Math.max(0, Number(opts.offset) || 0);
  const batchSize = Math.max(1, Math.min(25, Number(opts.batchSize) || 10));
  const interactive = Boolean(opts.interactive);

  const activeUsers = [...(await getActiveUsers({ consistent: interactive }))];
  if (
    opts.ensureUser &&
    opts.ensureUser.chatId !== undefined &&
    opts.ensureUser.chatId !== null &&
    !activeUsers.some((u) => String(u.chatId) === String(opts.ensureUser.chatId))
  ) {
    activeUsers.push({
      userId: opts.ensureUser.userId,
      chatId: opts.ensureUser.chatId,
      active: true,
      revoked: false,
    });
  }

  const summary = {
    reason,
    total: activeUsers.length,
    edited: 0,
    created: 0,
    unchanged: 0,
    forbidden: 0,
    errors: 0,
    continued: false,
  };
  if (activeUsers.length === 0 || offset >= activeUsers.length) {
    return summary;
  }

  const [snapshots, preset, schedConfig, aqSchedConfig] = await Promise.all([
    opts.snapshots || loadAllDeviceSnapshots(opts.snapshot),
    opts.preset || getPreset(),
    opts.schedConfig || getScheduleConfig(),
    opts.aqSchedConfig || getAquariumScheduleConfig(),
  ]);
  const nextRun = computeNextRun(schedConfig, nowMs);

  const slice = activeUsers.slice(offset, offset + batchSize);
  const pinKeys = slice.map((u) => pinKey(u.chatId));
  const records = interactive
    ? await kv.getMany(pinKeys, { consistent: true })
    : await kv.getMany(pinKeys);

  const results = await Promise.all(
    slice.map((user, i) => {
      if (opts.skipChatId !== undefined && opts.skipChatId !== null && String(opts.skipChatId) === String(user.chatId)) {
        return Promise.resolve({ status: 'unchanged' });
      }
      const rec = records[i] || null;
      const forceRepin = Boolean(opts.forceChatId && String(opts.forceChatId) === String(user.chatId));
      if (!forceRepin && rec && rec.active === false) {
        return Promise.resolve({ status: 'unchanged' });
      }
      const verifyPin = Boolean(opts.verifyChatId && String(opts.verifyChatId) === String(user.chatId));

      const subs = Array.isArray(user.subscriptions) && user.subscriptions.length > 0
        ? user.subscriptions
        : ['kettle'];
      const activeTab = resolveActiveTab(subs, rec?.activeTab);
      const userStatusLine = buildMultiStatusLine(snapshots, subs, activeTab, nextRun, nowMs, schedConfig.tzOffsetMin);

      // Preserve open submenu or active FSM prompt: update ONLY the pinned top bar (Message 1)!
      const fsmFresh = Boolean(rec?.updatedAt && nowMs - rec.updatedAt < FSM_TTL_SECONDS * 1000);
      if (!forceRepin && rec && rec.screen === 'fsm' && fsmFresh) {
        return upsertChatMessages(user.chatId, user.userId, userStatusLine, '', null, {
          existingRecord: rec,
          expectedUpdatedAt: interactive ? undefined : (rec?.updatedAt || 0),
          verifyPin,
          skipPanelUpdate: true,
          screen: 'fsm',
          activeTab,
          nowMs,
        });
      }

      if (!forceRepin && rec && rec.screen === 'sub' && rec.subBody && rec.subMarkup) {
        return upsertChatMessages(user.chatId, user.userId, userStatusLine, rec.subBody, rec.subMarkup, {
          existingRecord: rec,
          expectedUpdatedAt: interactive ? undefined : (rec?.updatedAt || 0),
          verifyPin,
          skipPanelUpdate: true,
          screen: 'sub',
          activeTab,
          subBody: rec.subBody,
          subMarkup: rec.subMarkup,
          nowMs,
        });
      }

      const userDash = buildDeviceDashboardForChat(snapshots, preset, schedConfig, subs, activeTab, nowMs, aqSchedConfig);
      return upsertChatMessages(user.chatId, user.userId, userDash.statusLine, userDash.text, userDash.reply_markup, {
        existingRecord: rec,
        expectedUpdatedAt: interactive ? undefined : (rec?.updatedAt || 0),
        forceRepin,
        verifyPin,
        forceEdit: interactive,
        screen: 'dash',
        activeTab: userDash.activeTab,
        subBody: null,
        subMarkup: null,
        nowMs,
      });
    }),
  );

  let rateLimited = 0;
  let maxRetryAfter = 0;
  for (const res of results) {
    if (res.status === 'edited' || res.status === 'not_modified') summary.edited += 1;
    else if (res.status === 'created') summary.created += 1;
    else if (res.status === 'unchanged') summary.unchanged += 1;
    else if (res.status === 'forbidden') summary.forbidden += 1;
    else if (res.status === 'rate_limited') {
      rateLimited += 1;
      maxRetryAfter = Math.max(maxRetryAfter, Number(res.retryAfter) || 5);
      summary.errors += 1;
    } else summary.errors += 1;
  }

  if (rateLimited > 0) {
    try {
      await tasks.enqueue('sync_pins', { reason, offset }, { delay: Math.max(1, Math.min(60, maxRetryAfter)) });
      summary.continued = true;
    } catch (err) {
      if (!(err instanceof TaskError)) {
        console.warn('sync_pins rate_limit retry failed:', err.message);
      }
    }
  } else if (offset + batchSize < activeUsers.length) {
    try {
      await tasks.enqueue('sync_pins', { reason, offset: offset + batchSize }, { delay: 1 });
      summary.continued = true;
    } catch (err) {
      if (!(err instanceof TaskError)) {
        console.warn('sync_pins continuation failed:', err.message);
      }
    }
  }

  return summary;
}

export async function closeChatPin(chatId, userId = null, nowMs = Date.now(), opts = {}) {
  const key = pinKey(chatId);
  const rec = await kv.get(key, { consistent: true });
  const closed = buildClosedView();
  const hash = contentHash(closed.text, closed.reply_markup);

  if (rec && rec.panelMessageId && rec.panelMessageId !== rec.pinnedMessageId) {
    await safeDeleteMessage(chatId, rec.panelMessageId);
  }

  if (rec && rec.pinnedMessageId) {
    try {
      await api.editMessageText({
        chat_id: chatId,
        message_id: rec.pinnedMessageId,
        text: closed.text,
        reply_markup: closed.reply_markup,
      });
    } catch (err) {
      if (!isNotModifiedError(err) && !isMissingEditableMessage(err) && !isForbiddenChatError(err)) {
        console.warn('closeChatPin edit failed:', err.message);
      }
    }
  }

  const kbNoticeMessageId = opts.kbNoticeMessageId !== undefined
    ? opts.kbNoticeMessageId
    : (rec?.kbNoticeMessageId ?? null);

  await kv.set(key, {
    chatId,
    userId: userId ?? rec?.userId ?? null,
    active: false,
    pinned: Boolean(rec?.pinned),
    replyKbRemoved: true,
    replyKbRemovedVersion: REPLY_KB_REMOVED_VERSION,
    kbNoticeMessageId,
    commandsSynced: Boolean(rec?.commandsSynced),
    commandsVersion: rec?.commandsVersion ?? 0,
    pinnedMessageId: rec?.pinnedMessageId ?? null,
    lastPinHash: '',
    panelMessageId: null,
    screen: 'dash',
    activeTab: rec?.activeTab || 'kettle',
    subBody: null,
    subMarkup: null,
    lastHash: hash,
    updatedAt: nowMs,
  });
}
