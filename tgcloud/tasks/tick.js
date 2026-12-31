// Periodic UTC cron task (every minute): fires due kettle schedule slots with idempotency,
// fans out staggered per-device polls via tasks.enqueue so slow regions stay isolated,
// and refreshes kettle countdowns inside pinned dashboards.

import { api, cache, tasks, TaskError } from 'sdk';
import {
  claimAquariumSlotRun,
  findDueAquariumSlots,
  getAquariumScheduleConfig,
  releaseAquariumSlotClaim,
} from '../lib/aquarium_scheduler.js';
import { getSubscribedUsers } from '../lib/auth.js';
import { isVacuumActive } from '../lib/devices/vacuum.js';
import { syncPinnedMessages } from '../lib/pinned.js';
import {
  claimSlotRun,
  computeNextRun,
  findDueSlots,
  getScheduleConfig,
  toLocalParts,
} from '../lib/scheduler.js';
import {
  COOK_MODES,
  getCachedDeviceSnapshot,
  getCachedSnapshot,
  getConnectedDeviceIds,
  isRefreshBlocked,
  startBrew,
} from '../lib/xiaomi.js';

async function notifyKettleSubscribers(text) {
  const users = await getSubscribedUsers('kettle');
  for (const user of users) {
    try {
      await api.sendMessage({
        chat_id: user.chatId,
        text,
        disable_notification: false,
      });
    } catch {
      // Isolate delivery errors (e.g. 403) so other subscribers still receive alerts.
    }
  }
}

async function enqueuePollOnce(deviceId, taskName, input) {
  const guardKey = `poll:inflight:${deviceId}`;
  const acquired = await cache.add(guardKey, 1, { ttl: 55 });
  if (!acquired) return false;
  try {
    await tasks.enqueue(taskName, input);
    return true;
  } catch (err) {
    await cache.delete(guardKey);
    if (!(err instanceof TaskError)) {
      console.warn(`enqueue ${taskName} failed:`, err?.message || err);
    }
    return false;
  }
}

export default async function (_input, ctx) {
  const nowSec = ctx?.task?.schedule?.time || Math.floor(Date.now() / 1000);
  const nowMs = nowSec * 1000;
  const schedConfig = await getScheduleConfig();
  const local = toLocalParts(nowMs, schedConfig.tzOffsetMin);

  const [kettleSnap, vacuumSnap, aquariumSnap, connected, aqSchedConfig] = await Promise.all([
    getCachedSnapshot(),
    getCachedDeviceSnapshot('vacuum'),
    getCachedDeviceSnapshot('aquarium'),
    getConnectedDeviceIds(),
    getAquariumScheduleConfig(),
  ]);
  const prevKettleStatus = kettleSnap?.online ? kettleSnap.status : null;
  let startedAny = false;

  // 1. Check and fire due kettle schedule slots (strictly once per date + slotId).
  const dueSlots = findDueSlots(schedConfig, nowMs);
  for (const slot of dueSlots) {
    const claimed = await claimSlotRun(local.dateStr, slot.id, nowSec);
    if (!claimed) continue;

    const modeName = COOK_MODES[slot.cookMode]?.name || slot.name || 'Чай';
    try {
      const updated = await startBrew({ ...slot, requireIdle: true });
      startedAny = true;
      await notifyKettleSubscribers(`⏰ Запущено по расписанию: ${modeName} (${slot.time})`);
      await syncPinnedMessages('schedule_start', { snapshot: updated, schedConfig, nowMs });
      break;
    } catch (err) {
      await notifyKettleSubscribers(`⚠️ Не удалось запустить «${modeName}» (${slot.time}): ${err.message}`);
    }
  }

  // 2. Staggered background polling via isolated tasks.enqueue (within 10 enqueue/run budget).
  let enqueuedAny = false;

  const kettleActive = prevKettleStatus === 2 || prevKettleStatus === 3 || prevKettleStatus === 4;
  const shouldPollKettle =
    connected.includes('kettle') &&
    !startedAny &&
    (!kettleSnap || kettleActive || local.minute % 5 === 0) &&
    !(kettleSnap?.errorCode === 'SESSION_EXPIRED' && (await isRefreshBlocked('kettle')));
  if (shouldPollKettle) {
    enqueuedAny = (await enqueuePollOnce('kettle', 'poll_kettle', { nowSec })) || enqueuedAny;
  }

  const vacActive = isVacuumActive(vacuumSnap);
  const shouldPollVacuum =
    connected.includes('vacuum') &&
    (!vacuumSnap || (vacActive ? local.minute % 2 === 0 : local.minute % 15 === 0)) &&
    !(vacuumSnap?.errorCode === 'SESSION_EXPIRED' && (await isRefreshBlocked('vacuum')));
  if (shouldPollVacuum) {
    enqueuedAny = (await enqueuePollOnce('vacuum', 'poll_vacuum', { nowSec })) || enqueuedAny;
  }

  const aquariumSessionBlocked =
    aquariumSnap?.errorCode === 'SESSION_EXPIRED' && (await isRefreshBlocked('aquarium'));
  let aqScheduledNow = false;
  if (connected.includes('aquarium') && !aquariumSessionBlocked) {
    const dueAqSlots = findDueAquariumSlots(aqSchedConfig, nowMs);
    if (dueAqSlots.length > 0) {
      const claimedAqSlots = [];
      for (const slot of dueAqSlots) {
        const claimed = await claimAquariumSlotRun(local.dateStr, slot.id, nowSec);
        if (claimed) claimedAqSlots.push(slot);
      }
      if (claimedAqSlots.length > 0) {
        try {
          await tasks.enqueue('aq_sched_run', {
            nowSec,
            dateStr: local.dateStr,
            slotIds: claimedAqSlots.map((s) => s.id),
          });
          aqScheduledNow = true;
          enqueuedAny = true;
        } catch (err) {
          for (const slot of claimedAqSlots) {
            await releaseAquariumSlotClaim(local.dateStr, slot.id);
          }
          if (!(err instanceof TaskError)) {
            console.warn('enqueue aq_sched_run failed:', err?.message || err);
          }
        }
      }
    }
  }

  const shouldPollAquarium =
    connected.includes('aquarium') &&
    !aqScheduledNow &&
    (!aquariumSnap || local.minute % 10 === 0) &&
    !aquariumSessionBlocked;
  if (shouldPollAquarium) {
    enqueuedAny = (await enqueuePollOnce('aquarium', 'poll_aquarium', { nowSec })) || enqueuedAny;
  }

  // 3. When idle and next kettle run is within 60 min, refresh countdown without extra cloud poll.
  if (!startedAny && !enqueuedAny) {
    const nextRun = computeNextRun(schedConfig, nowMs);
    if (nextRun && nextRun.diffMin <= 60) {
      await syncPinnedMessages('tick_countdown', { schedConfig, nowMs });
    }
  }
}
