// Continuation task for multi-user pinned status fan-out beyond one batch.

import { syncPinnedMessages } from '../lib/pinned.js';

export default async function (input) {
  const reason = String(input?.reason || 'continuation');
  const offset = Math.max(0, Number(input?.offset) || 0);
  await syncPinnedMessages(reason, { offset });
}
