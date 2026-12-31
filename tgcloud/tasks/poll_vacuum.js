// Isolated background poll task for Vacuum (xiaomi.vacuum.c102gl, ru).
// Runs independently so slow regions never stall kettle/aquarium polling.

import { cache } from 'sdk';
import { getVacuumStatus } from '../lib/devices/vacuum.js';
import { processDeviceTransition } from '../lib/notify.js';
import { syncPinnedMessages } from '../lib/pinned.js';
import { getCachedDeviceSnapshot, getDeviceSession, isRefreshBlocked } from '../lib/xiaomi.js';

export default async function (input) {
  try {
    const nowMs = (Number(input?.nowSec) || Math.floor(Date.now() / 1000)) * 1000;
    const session = await getDeviceSession('vacuum');
    if (!session || !session.did) return;

    let snapshot = await getCachedDeviceSnapshot('vacuum');
    if (snapshot?.errorCode === 'SESSION_EXPIRED' && (await isRefreshBlocked('vacuum'))) {
      return;
    }

    try {
      snapshot = await getVacuumStatus({ saveCache: true, nowMs, session });
    } catch (err) {
      if (err?.code === 'SESSION_EXPIRED') {
        await processDeviceTransition('vacuum', { online: false, errorCode: 'SESSION_EXPIRED', errorText: err.message }, { nowMs });
      }
      await syncPinnedMessages('poll_vacuum_err', { nowMs });
      return;
    }

    await processDeviceTransition('vacuum', snapshot, { nowMs });
    await syncPinnedMessages('poll_vacuum', { nowMs });
  } finally {
    await cache.delete('poll:inflight:vacuum');
  }
}
