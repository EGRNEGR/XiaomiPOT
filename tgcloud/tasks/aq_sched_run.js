// Background task for executing Aquarium (xiaomi.fishbowl.m200) schedule transitions
// and manual "apply current period" actions without slowing down tick.js.

import { kv } from 'sdk';
import {
  AQ_SCHED_CONFIG_KEY,
  computeActiveAquariumState,
  defaultAquariumScheduleConfig,
  formatAquariumSlotAction,
  getAquariumScheduleConfig,
  mergeAquariumSlotsToBatch,
} from '../lib/aquarium_scheduler.js';
import {
  AQUARIUM_FEED_COOLDOWN_KEY,
  AQUARIUM_FEED_COOLDOWN_SECONDS,
  applyAquariumBatch,
  feedAquariumFish,
  getAquariumStatus,
} from '../lib/devices/aquarium.js';
import { dispatchNotifications, processDeviceTransition } from '../lib/notify.js';
import { syncPinnedMessages } from '../lib/pinned.js';
import { getDeviceSession, saveDeviceSnapshot } from '../lib/xiaomi.js';

async function notifyAquariumSubscribers(text) {
  await dispatchNotifications('aquarium', [{ kind: 'aq_schedule', text }]);
}

async function applyWithNetworkRetry(changes, session) {
  try {
    return await applyAquariumBatch(changes, { session });
  } catch (err) {
    if (err?.code === 'NETWORK_ERROR') {
      return applyAquariumBatch(changes, { session });
    }
    throw err;
  }
}

function summarizeState(snap) {
  if (!snap || typeof snap !== 'object') return null;
  return {
    online: Boolean(snap.online),
    lightOn: snap.lightOn,
    lightMode: snap.lightMode,
    lightBrightness: snap.lightBrightness,
    waterPump: snap.waterPump,
    pumpFlux: snap.pumpFlux,
    dnd: snap.dnd,
    temperature: snap.temperature,
  };
}

export default async function (input = {}) {
  const nowSec = Number(input?.nowSec) || Math.floor(Date.now() / 1000);
  const nowMs = nowSec * 1000;
  const session = await getDeviceSession('aquarium');
  if (!session || !session.did) {
    return { ok: false, error: 'NOT_CONFIGURED' };
  }

  // Read-only live diagnostic mode (safe for CLI checks).
  if (input?.diagnose === true) {
    const snap = await getAquariumStatus({ saveCache: true, nowMs, session });
    return { ok: true, mode: 'diagnose', state: summarizeState(snap) };
  }

  // Mode A: Apply the currently active period (and optionally initialize defaults in KV).
  if (input?.applyCurrent === true) {
    if (input.initDefaults === true) {
      const existing = await kv.get(AQ_SCHED_CONFIG_KEY, { consistent: true });
      if (!existing || !Array.isArray(existing.slots) || input.forceDefaults === true) {
        await kv.set(AQ_SCHED_CONFIG_KEY, defaultAquariumScheduleConfig());
      }
    }

    const aqSchedConfig = await getAquariumScheduleConfig();
    const active = computeActiveAquariumState(aqSchedConfig, nowMs);
    const desired = { ...active.changes };
    if (input.disableDnd === true) {
      desired.dnd = false;
    }

    if (Object.keys(desired).length === 0) {
      return { ok: true, mode: 'applyCurrent', applied: {}, state: null };
    }

    let liveSnap = null;
    try {
      liveSnap = await getAquariumStatus({ saveCache: false, nowMs, session });
    } catch {
      liveSnap = null;
    }

    const changes = {};
    for (const [k, v] of Object.entries(desired)) {
      if (liveSnap && liveSnap.online && liveSnap[k] === v) {
        continue;
      }
      changes[k] = v;
    }

    if (Object.keys(changes).length === 0) {
      await saveDeviceSnapshot('aquarium', liveSnap);
      await processDeviceTransition('aquarium', liveSnap, { nowMs });
      await syncPinnedMessages('aq_apply', { nowMs });
      return {
        ok: true,
        mode: 'applyCurrent',
        applied: {},
        alreadyMatched: true,
        state: summarizeState(liveSnap),
      };
    }

    const snap = await applyWithNetworkRetry(changes, session);
    await processDeviceTransition('aquarium', snap, { nowMs });
    await syncPinnedMessages('aq_apply', { nowMs });
    return {
      ok: true,
      mode: 'applyCurrent',
      applied: changes,
      state: summarizeState(snap),
    };
  }

  // Mode B: Execute specific edge-triggered schedule slots.
  const slotIds = Array.isArray(input?.slotIds) ? input.slotIds.map(String) : [];
  if (slotIds.length === 0) {
    return { ok: true, mode: 'slots', count: 0 };
  }

  const aqSchedConfig = await getAquariumScheduleConfig();
  const idSet = new Set(slotIds);
  const slots = aqSchedConfig.slots.filter((s) => s && s.enabled && idSet.has(s.id));
  if (slots.length === 0) {
    return { ok: true, mode: 'slots', count: 0 };
  }

  const { changes, feedMeasure } = mergeAquariumSlotsToBatch(slots);
  const slotNames = slots.map((s) => `${s.name} (${s.time})`).join(', ');
  let lastSnap = null;
  let fedNow = 0;

  try {
    if (Object.keys(changes).length > 0) {
      lastSnap = await applyWithNetworkRetry(changes, session);
    }

    if (feedMeasure > 0) {
      const claimed = await kv.add(
        AQUARIUM_FEED_COOLDOWN_KEY,
        { at: nowMs, by: 'schedule' },
        { ttl: AQUARIUM_FEED_COOLDOWN_SECONDS },
      );
      if (claimed) {
        try {
          lastSnap = await feedAquariumFish(feedMeasure, { session });
          fedNow = feedMeasure;
        } catch (feedErr) {
          await kv.delete(AQUARIUM_FEED_COOLDOWN_KEY);
          throw feedErr;
        }
      }
    }

    const runEvents = [];
    if (Object.keys(changes).length > 0) {
      const nonFeedSummary = slots
        .filter((s) => s.type !== 'feed')
        .map((s) => formatAquariumSlotAction(s))
        .filter(Boolean)
        .join(', ');
      if (nonFeedSummary) {
        runEvents.push({
          kind: 'aq_schedule_done',
          text: `🐟 Аквариум: по расписанию (${slots[0].time}) — ${nonFeedSummary}.`,
        });
      }
    }
    if (fedNow > 0) {
      runEvents.push({
        kind: 'aq_schedule_feed',
        text: `🍤 Аквариум: покормлено по расписанию (×${fedNow}).`,
      });
    }
    if (runEvents.length > 0) {
      await dispatchNotifications('aquarium', runEvents);
    }

    if (lastSnap) {
      await processDeviceTransition('aquarium', lastSnap, { nowMs });
    }
    await syncPinnedMessages('aq_schedule', { nowMs });
    return {
      ok: true,
      mode: 'slots',
      applied: changes,
      fed: fedNow,
      state: summarizeState(lastSnap),
    };
  } catch (err) {
    await notifyAquariumSubscribers(`⚠️ Аквариум: сбой расписания (${slotNames}) — ${err.message}`);
    return { ok: false, mode: 'slots', error: err.code || 'ERROR', message: err.message };
  }
}
