// Isolated background poll task for Kettle (cn).
// Evaluates transitions, sends subscription-routed alerts, and updates pinned dashboards.

import { cache } from 'sdk';
import { processDeviceTransition } from '../lib/notify.js';
import { syncPinnedMessages } from '../lib/pinned.js';
import { getScheduleConfig } from '../lib/scheduler.js';
import { getCachedSnapshot, getKettleStatus, isRefreshBlocked } from '../lib/xiaomi.js';

export default async function (input) {
  try {
    const nowMs = (Number(input?.nowSec) || Math.floor(Date.now() / 1000)) * 1000;
    let snapshot = await getCachedSnapshot();

    if (snapshot?.errorCode === 'SESSION_EXPIRED' && (await isRefreshBlocked('kettle'))) {
      return;
    }

    try {
      snapshot = await getKettleStatus({ saveCache: true, nowMs });
    } catch (err) {
      if (err?.code === 'SESSION_EXPIRED') {
        await processDeviceTransition('kettle', { online: false, errorCode: 'SESSION_EXPIRED', errorText: err.message }, { nowMs });
      }
      snapshot = await getCachedSnapshot();
      const schedConfig = await getScheduleConfig();
      await syncPinnedMessages('poll_kettle_err', { schedConfig, nowMs });
      return;
    }

    await processDeviceTransition('kettle', snapshot, { nowMs });
    const schedConfig = await getScheduleConfig();
    await syncPinnedMessages('poll_kettle', { schedConfig, nowMs });
  } finally {
    await cache.delete('poll:inflight:kettle');
  }
}
