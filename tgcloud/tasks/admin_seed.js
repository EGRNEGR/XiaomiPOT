// One-time seeding task executed locally via `npx tgcloud run tasks/admin_seed`.
// Supports per-device Xiaomi sessions (kettle, vacuum, aquarium) without touching other devices or auth:creds.
// Never logs inputs or secrets.

import { kv } from 'sdk';
import { AUTH_CREDS_KEY, resetOwnerBinding } from '../lib/auth.js';
import {
  DEVICE_IDS,
  XIAOMI_SESSION_KEY,
  clearRefreshCooldown,
  sessionKeyFor,
} from '../lib/xiaomi.js';

function normalizeDeviceSession(s, deviceId) {
  if (!s || typeof s !== 'object' || !s.userId || !s.ssecurity || !s.serviceToken || !s.did) {
    throw new Error(`Invalid Xiaomi session payload for ${deviceId}`);
  }
  const defaultModel =
    deviceId === 'vacuum'
      ? 'xiaomi.vacuum.c102gl'
      : deviceId === 'aquarium'
        ? 'xiaomi.fishbowl.m200'
        : 'xiaomi.health_pot.p1pro';
  const defaultName =
    deviceId === 'vacuum'
      ? 'Xiaomi Robot Vacuum X20+'
      : deviceId === 'aquarium'
        ? 'Mijia Smart Desktop Fish Tank'
        : 'Mijia Smart Multifunctional Kettle 2 Pro';
  return {
    deviceIdKey: deviceId,
    userId: String(s.userId),
    cUserId: s.cUserId ? String(s.cUserId) : null,
    ssecurity: String(s.ssecurity),
    serviceToken: String(s.serviceToken),
    passToken: s.passToken ? String(s.passToken) : null,
    deviceId: s.deviceId ? String(s.deviceId) : null,
    userAgent: s.userAgent ? String(s.userAgent) : 'APP/com.xiaomi.mihome APPV/10.5.201',
    region: String(s.region || 'cn').toLowerCase(),
    did: String(s.did),
    model: String(s.model || defaultModel),
    name: String(s.name || defaultName),
    updatedAt: Date.now(),
  };
}

export default async function (input) {
  const result = { ok: true, updated: [] };

  if (input?.resetOwner) {
    const resetRes = await resetOwnerBinding();
    result.ownerReset = Boolean(resetRes?.ok);
    result.updated.push('owner_reset');
  }

  if (input?.authCreds && typeof input.authCreds === 'object') {
    const { alg, login, saltB64, hashB64, iterations } = input.authCreds;
    if (!login || !saltB64 || !hashB64 || !iterations) {
      throw new Error('Invalid authCreds payload');
    }
    const iterNum = Number(iterations);
    if (!Number.isInteger(iterNum) || iterNum < 10000 || iterNum > 200000) {
      throw new Error('Invalid iterations (must be 10000..200000)');
    }
    await kv.set(AUTH_CREDS_KEY, {
      alg: alg || 'pbkdf2-sha256',
      login: String(login).trim().toLowerCase(),
      saltB64: String(saltB64),
      hashB64: String(hashB64),
      iterations: iterNum,
      updatedAt: Date.now(),
    });
    result.updated.push('auth_creds');
  }

  // Legacy single-device field maps to kettle session.
  if (input?.xiaomiSession && typeof input.xiaomiSession === 'object') {
    const normalized = normalizeDeviceSession(input.xiaomiSession, 'kettle');
    await kv.set(sessionKeyFor('kettle'), normalized);
    await kv.set(XIAOMI_SESSION_KEY, normalized);
    await clearRefreshCooldown('kettle');
    result.updated.push('xiaomi_session:kettle');
  }

  // New per-device field: { deviceId: 'kettle' | 'vacuum' | 'aquarium', session: {...} }.
  if (input?.deviceSession && typeof input.deviceSession === 'object') {
    const devId = String(input.deviceSession.deviceId || '').toLowerCase();
    if (!DEVICE_IDS.includes(devId)) {
      throw new Error(`Unsupported deviceId: ${devId}`);
    }
    const normalized = normalizeDeviceSession(input.deviceSession.session, devId);
    await kv.set(sessionKeyFor(devId), normalized);
    if (devId === 'kettle') {
      await kv.set(XIAOMI_SESSION_KEY, normalized);
    }
    await clearRefreshCooldown(devId);
    result.updated.push(`xiaomi_session:${devId}`);
  }

  return result;
}
