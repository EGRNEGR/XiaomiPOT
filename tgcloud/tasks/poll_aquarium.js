// Isolated background poll task for Aquarium (xiaomi.fishbowl.m200, cn).
// Runs on a calm interval independent of kettle/vacuum polling.

import { cache } from 'sdk';
import { getAquariumStatus } from '../lib/devices/aquarium.js';
import { processDeviceTransition } from '../lib/notify.js';
import { syncPinnedMessages } from '../lib/pinned.js';
import { getCachedDeviceSnapshot, getDeviceSession, isRefreshBlocked } from '../lib/xiaomi.js';

export default async function (input) {
  try {
    const nowMs = (Number(input?.nowSec) || Math.floor(Date.now() / 1000)) * 1000;
    const session = await getDeviceSession('aquarium');
    if (!session || !session.did) return;

    let snapshot = await getCachedDeviceSnapshot('aquarium');
    if (snapshot?.errorCode === 'SESSION_EXPIRED' && (await isRefreshBlocked('aquarium'))) {
      return;
    }

    try {
      snapshot = await getAquariumStatus({ saveCache: true, nowMs, session });
    } catch (err) {
      if (err?.code === 'SESSION_EXPIRED') {
        await processDeviceTransition('aquarium', { online: false, errorCode: 'SESSION_EXPIRED', errorText: err.message }, { nowMs });
      }
      await syncPinnedMessages('poll_aquarium_err', { nowMs });
      return;
    }

    await processDeviceTransition('aquarium', snapshot, { nowMs });
    await syncPinnedMessages('poll_aquarium', { nowMs });
  } finally {
    await cache.delete('poll:inflight:aquarium');
  }
}
