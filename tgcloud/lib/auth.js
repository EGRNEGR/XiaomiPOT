// Salted PBKDF2-SHA256 auth, lockout, owner binding, and invite-only multi-user registry.

import { kv } from 'sdk';
import {
  base64Decode,
  base64Encode,
  constantTimeEqual,
  pbkdf2Sha256,
  randomBytes,
  randomCode,
} from './crypto.js';

export const AUTH_CREDS_KEY = 'auth:creds';
export const AUTH_REGISTRY_KEY = 'auth:registry';
export const AUTH_INVITES_KEY = 'auth:invites';
export const GLOBAL_LOCK_KEY = 'auth:lock:global';
export const DEFAULT_ITERATIONS = 25000;
export const MAX_FAILED_ATTEMPTS = 5;
export const MAX_GLOBAL_FAILED_ATTEMPTS = 25;
export const LOCKOUT_SECONDS = 900;
export const DEFAULT_MAX_USERS = 20;
export const MAX_ACTIVE_INVITES = 10;
export const ALL_DEVICE_IDS = ['kettle', 'vacuum', 'aquarium'];
export const DEFAULT_SUBSCRIPTIONS = ['kettle'];

export function normalizeUserSubscriptions(subs) {
  if (!Array.isArray(subs)) return [...DEFAULT_SUBSCRIPTIONS];
  const valid = [...new Set(subs.map(String).filter((id) => ALL_DEVICE_IDS.includes(id)))];
  return valid.length > 0 ? valid : [...DEFAULT_SUBSCRIPTIONS];
}

function hydrateUserRecord(u) {
  if (!u || typeof u !== 'object') return u;
  return {
    ...u,
    subscriptions: Array.isArray(u.subscriptions)
      ? normalizeUserSubscriptions(u.subscriptions)
      : [...DEFAULT_SUBSCRIPTIONS],
    notificationsEnabled: u.notificationsEnabled !== false,
  };
}

function lockKey(userId) {
  return `auth:lock:${userId}`;
}

export function normalizeLogin(login) {
  return String(login || '').trim().toLowerCase();
}

export async function hashCredentials(login, password, iterations = DEFAULT_ITERATIONS, opts = {}) {
  const normLogin = normalizeLogin(login);
  const salt = randomBytes(16);
  const derived = await pbkdf2Sha256(String(password), salt, iterations, 32, opts);
  return {
    alg: 'pbkdf2-sha256',
    login: normLogin,
    saltB64: base64Encode(salt),
    hashB64: base64Encode(derived),
    iterations,
    updatedAt: Date.now(),
  };
}

export async function verifyCredentials(login, password, opts = {}) {
  const creds = opts.creds || (await kv.get(AUTH_CREDS_KEY, { consistent: true }));
  if (!creds || !creds.saltB64 || !creds.hashB64 || !creds.login) {
    return { ok: false, reason: 'NOT_CONFIGURED' };
  }
  const salt = base64Decode(creds.saltB64);
  const expected = base64Decode(creds.hashB64);
  const iterations = Number(creds.iterations) || DEFAULT_ITERATIONS;
  const actual = await pbkdf2Sha256(String(password || ''), salt, iterations, expected.length, opts);
  const loginOk = constantTimeEqual(normalizeLogin(login), normalizeLogin(creds.login));
  const hashOk = constantTimeEqual(actual, expected);
  return loginOk && hashOk ? { ok: true } : { ok: false, reason: 'BAD_CREDENTIALS' };
}

export async function checkLockout(userId, nowMs = Date.now()) {
  const [userRec, globalRec] = await kv.getMany([lockKey(userId), GLOBAL_LOCK_KEY], { consistent: true });
  const userLocked = Boolean(userRec && userRec.lockedUntil && userRec.lockedUntil > nowMs);
  const globalLocked = Boolean(globalRec && globalRec.lockedUntil && globalRec.lockedUntil > nowMs);
  if (userLocked || globalLocked) {
    const until = Math.max(userLocked ? userRec.lockedUntil : 0, globalLocked ? globalRec.lockedUntil : 0);
    const retryMinutes = Math.max(1, Math.ceil((until - nowMs) / 60000));
    const attempts = userLocked
      ? (Number(userRec.attempts) || MAX_FAILED_ATTEMPTS)
      : (Number(globalRec.attempts) || MAX_GLOBAL_FAILED_ATTEMPTS);
    return { locked: true, retryMinutes, attempts };
  }
  return { locked: false, retryMinutes: 0, attempts: userRec?.attempts || 0 };
}

async function recordLockKeyFailure(key, maxAttempts, nowMs) {
  for (let i = 0; i < 5; i += 1) {
    const current = await kv.get(key, { consistent: true });
    if (current && current.lockedUntil && current.lockedUntil > nowMs) {
      const retryMinutes = Math.max(1, Math.ceil((current.lockedUntil - nowMs) / 60000));
      return {
        attempts: Number(current.attempts) || maxAttempts,
        locked: true,
        remainingAttempts: 0,
        retryMinutes,
      };
    }
    const prevAttempts = current && !current.lockedUntil
      ? Number(current.attempts) || 0
      : 0;
    const attempts = prevAttempts + 1;
    const locked = attempts >= maxAttempts;
    const next = {
      attempts,
      lockedUntil: locked ? nowMs + LOCKOUT_SECONDS * 1000 : null,
      updatedAt: nowMs,
    };
    const res = await kv.compareAndSwap(key, current, next, { ttl: LOCKOUT_SECONDS });
    if (res.ok) {
      return {
        attempts,
        locked,
        remainingAttempts: Math.max(0, maxAttempts - attempts),
        retryMinutes: locked ? Math.ceil(LOCKOUT_SECONDS / 60) : 0,
      };
    }
  }
  return {
    attempts: maxAttempts,
    locked: true,
    remainingAttempts: 0,
    retryMinutes: Math.ceil(LOCKOUT_SECONDS / 60),
  };
}

export async function recordFailedAttempt(userId, nowMs = Date.now()) {
  const [userRes, globalRes] = await Promise.all([
    recordLockKeyFailure(lockKey(userId), MAX_FAILED_ATTEMPTS, nowMs),
    recordLockKeyFailure(GLOBAL_LOCK_KEY, MAX_GLOBAL_FAILED_ATTEMPTS, nowMs),
  ]);
  if (globalRes.locked) {
    const retryMinutes = Math.max(userRes.retryMinutes || 0, globalRes.retryMinutes);
    return {
      attempts: userRes.attempts,
      locked: true,
      remainingAttempts: 0,
      retryMinutes,
    };
  }
  return userRes;
}

export async function clearLockout(userId) {
  await kv.delete(lockKey(userId));
}

function emptyRegistry() {
  return {
    mode: 'invite',
    ownerId: null,
    maxUsers: DEFAULT_MAX_USERS,
    users: {},
  };
}

export async function getRegistry({ consistent = false } = {}) {
  const reg = consistent
    ? await kv.get(AUTH_REGISTRY_KEY, { consistent: true })
    : await kv.get(AUTH_REGISTRY_KEY);
  return reg && typeof reg === 'object'
    ? { ...emptyRegistry(), ...reg, users: { ...(reg.users || {}) } }
    : emptyRegistry();
}

async function mutateRegistry(mutator) {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const raw = await kv.get(AUTH_REGISTRY_KEY, { consistent: true });
    const current = raw && typeof raw === 'object'
      ? { ...emptyRegistry(), ...raw, users: { ...(raw.users || {}) } }
      : emptyRegistry();
    const outcome = mutator(current);
    if (outcome.abort) return outcome.result;
    const cas = await kv.compareAndSwap(AUTH_REGISTRY_KEY, raw, outcome.next);
    if (cas.ok) return outcome.result;
  }
  throw new Error('Failed to update auth registry due to contention');
}

export async function isAuthorized(userId) {
  if (userId === undefined || userId === null) return false;
  const uid = String(userId);
  const reg = await getRegistry({ consistent: true });
  const user = Object.hasOwn(reg.users, uid) ? reg.users[uid] : null;
  return Boolean(user && user.active && !user.revoked);
}

export async function isOwner(userId) {
  if (userId === undefined || userId === null) return false;
  const uid = String(userId);
  const reg = await getRegistry({ consistent: true });
  const user = Object.hasOwn(reg.users, uid) ? reg.users[uid] : null;
  return reg.ownerId !== null && String(reg.ownerId) === uid && Boolean(user?.active);
}

export async function getActiveUsers({ consistent = false } = {}) {
  const reg = await getRegistry({ consistent });
  return Object.values(reg.users)
    .filter((u) => u && u.active && !u.revoked)
    .map(hydrateUserRecord);
}

export async function getUserProfile(userId, { consistent = false } = {}) {
  if (userId === undefined || userId === null) return null;
  const uid = String(userId);
  const reg = await getRegistry({ consistent });
  const raw = Object.hasOwn(reg.users, uid) ? reg.users[uid] : null;
  return raw ? hydrateUserRecord(raw) : null;
}

export async function getSubscribedUsers(deviceId, { consistent = false } = {}) {
  const users = await getActiveUsers({ consistent });
  return users.filter(
    (u) => u.notificationsEnabled !== false && u.subscriptions.includes(String(deviceId)),
  );
}

export async function toggleUserSubscription(userId, deviceId) {
  const dev = String(deviceId);
  if (!ALL_DEVICE_IDS.includes(dev)) {
    return { ok: false, reason: 'INVALID_DEVICE' };
  }
  const uid = String(userId);
  return mutateRegistry((current) => {
    const raw = Object.hasOwn(current.users, uid) ? current.users[uid] : null;
    if (!raw || !raw.active || raw.revoked) {
      return { abort: true, result: { ok: false, reason: 'FORBIDDEN' } };
    }
    const hydrated = hydrateUserRecord(raw);
    const set = new Set(hydrated.subscriptions);
    let enabled;
    if (set.has(dev)) {
      if (set.size <= 1) {
        return { abort: true, result: { ok: false, reason: 'MIN_ONE', subscriptions: [...set] } };
      }
      set.delete(dev);
      enabled = false;
    } else {
      set.add(dev);
      enabled = true;
    }
    const nextSubs = ALL_DEVICE_IDS.filter((id) => set.has(id));
    current.users[uid] = { ...hydrated, subscriptions: nextSubs };
    return { abort: false, next: current, result: { ok: true, enabled, subscriptions: nextSubs } };
  });
}

export async function toggleUserNotifications(userId) {
  const uid = String(userId);
  return mutateRegistry((current) => {
    const raw = Object.hasOwn(current.users, uid) ? current.users[uid] : null;
    if (!raw || !raw.active || raw.revoked) {
      return { abort: true, result: { ok: false, reason: 'FORBIDDEN' } };
    }
    const hydrated = hydrateUserRecord(raw);
    const nextVal = !hydrated.notificationsEnabled;
    current.users[uid] = { ...hydrated, notificationsEnabled: nextVal };
    return { abort: false, next: current, result: { ok: true, notificationsEnabled: nextVal } };
  });
}

async function getInvitesRaw({ consistent = false } = {}) {
  const data = consistent
    ? await kv.get(AUTH_INVITES_KEY, { consistent: true })
    : await kv.get(AUTH_INVITES_KEY);
  return data && typeof data === 'object' ? { ...data } : {};
}

async function mutateInvites(mutator) {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const raw = await kv.get(AUTH_INVITES_KEY, { consistent: true });
    const current = raw && typeof raw === 'object' ? { ...raw } : {};
    const outcome = mutator(current);
    if (outcome.abort) return outcome.result;
    const cas = await kv.compareAndSwap(AUTH_INVITES_KEY, raw, outcome.next);
    if (cas.ok) return outcome.result;
  }
  throw new Error('Failed to update invites due to contention');
}

function normalizeInviteCode(code) {
  return String(code || '').trim().toUpperCase().replace(/[^A-Z0-9]/g, '');
}

async function checkInviteValid(code, nowMs) {
  const norm = normalizeInviteCode(code);
  if (!norm) return { ok: false, reason: 'INVITE_REQUIRED' };
  const invites = await getInvitesRaw({ consistent: true });
  const entry = Object.hasOwn(invites, norm) ? invites[norm] : null;
  if (!entry || entry.usedBy || entry.expiresAt <= nowMs) {
    return { ok: false, reason: 'INVALID_INVITE' };
  }
  return { ok: true, code: norm };
}

async function consumeInvite(code, userId, nowMs) {
  const norm = normalizeInviteCode(code);
  return mutateInvites((current) => {
    const entry = Object.hasOwn(current, norm) ? current[norm] : null;
    if (!entry || entry.usedBy || entry.expiresAt <= nowMs) {
      return { abort: true, result: { ok: false } };
    }
    const next = { ...current };
    next[norm] = { ...entry, usedBy: String(userId), usedAt: nowMs };
    return { abort: false, next, result: { ok: true, code: norm } };
  });
}

export async function loginUser({
  userId,
  chatId,
  username = '',
  firstName = '',
  login,
  password,
  inviteCode = '',
  nowMs = Date.now(),
}) {
  const uid = String(userId);
  const lock = await checkLockout(uid, nowMs);
  if (lock.locked) {
    return { ok: false, reason: 'LOCKED', retryMinutes: lock.retryMinutes };
  }

  const reg = await getRegistry({ consistent: true });
  const existing = Object.hasOwn(reg.users, uid) ? reg.users[uid] : null;
  const isFirstOwner = reg.ownerId === null;
  const needsInvite = !isFirstOwner && (!existing || existing.revoked);

  if (needsInvite) {
    const nonRevokedCount = Object.values(reg.users).filter((u) => u && !u.revoked).length;
    if (nonRevokedCount >= (reg.maxUsers || DEFAULT_MAX_USERS)) {
      return { ok: false, reason: 'MAX_USERS_REACHED' };
    }
    const invCheck = await checkInviteValid(inviteCode, nowMs);
    if (!invCheck.ok) {
      const fail = await recordFailedAttempt(uid, nowMs);
      return {
        ok: false,
        reason: invCheck.reason,
        remainingAttempts: fail.remainingAttempts,
        locked: fail.locked,
        retryMinutes: fail.retryMinutes,
      };
    }
  }

  const credRes = await verifyCredentials(login, password);
  if (!credRes.ok) {
    if (credRes.reason === 'NOT_CONFIGURED') {
      return { ok: false, reason: 'NOT_CONFIGURED' };
    }
    const fail = await recordFailedAttempt(uid, nowMs);
    return {
      ok: false,
      reason: 'BAD_CREDENTIALS',
      remainingAttempts: fail.remainingAttempts,
      locked: fail.locked,
      retryMinutes: fail.retryMinutes,
    };
  }

  let inviteConsumed = false;
  if (needsInvite) {
    const consumed = await consumeInvite(inviteCode, uid, nowMs);
    if (!consumed.ok) {
      return { ok: false, reason: 'INVALID_INVITE' };
    }
    inviteConsumed = true;
  }

  await clearLockout(uid);

  const safeUsername = String(username || '').replace(/[\r\n]+/g, '').trim().slice(0, 40);
  const safeFirstName = String(firstName || '').replace(/[\r\n]+/g, ' ').trim().slice(0, 40);

  return mutateRegistry((current) => {
    const prev = Object.hasOwn(current.users, uid) ? current.users[uid] : null;
    const becomesOwner = current.ownerId === null;
    const stillNeedsInvite = !becomesOwner && (!prev || prev.revoked);
    if (stillNeedsInvite && !inviteConsumed) {
      return { abort: true, result: { ok: false, reason: 'INVITE_REQUIRED' } };
    }
    const nonRevokedCount = Object.values(current.users).filter((u) => u && !u.revoked).length;
    if (stillNeedsInvite && nonRevokedCount >= (current.maxUsers || DEFAULT_MAX_USERS)) {
      return { abort: true, result: { ok: false, reason: 'MAX_USERS_REACHED' } };
    }
    const role = becomesOwner
      ? 'owner'
      : String(current.ownerId) === uid
        ? 'owner'
        : 'member';
    const nextUser = {
      userId: Number(userId),
      chatId: Number(chatId),
      role,
      active: true,
      revoked: false,
      subscriptions: Array.isArray(prev?.subscriptions)
        ? normalizeUserSubscriptions(prev.subscriptions)
        : [...DEFAULT_SUBSCRIPTIONS],
      notificationsEnabled: prev?.notificationsEnabled !== false,
      username: safeUsername || prev?.username || '',
      firstName: safeFirstName || prev?.firstName || '',
      createdAt: prev?.createdAt || nowMs,
      lastLoginAt: nowMs,
    };
    current.users[uid] = nextUser;
    if (becomesOwner) {
      current.ownerId = uid;
    }
    return {
      abort: false,
      next: current,
      result: { ok: true, user: nextUser, isNewOwner: becomesOwner },
    };
  });
}

export async function logoutUser(userId, nowMs = Date.now()) {
  const uid = String(userId);
  return mutateRegistry((current) => {
    const user = Object.hasOwn(current.users, uid) ? current.users[uid] : null;
    if (!user) return { abort: true, result: { ok: false, chatId: null } };
    current.users[uid] = { ...user, active: false, lastLogoutAt: nowMs };
    return { abort: false, next: current, result: { ok: true, chatId: user.chatId } };
  });
}

export async function createInvite(actorUserId, { ttlHours = 24, label = '', nowMs = Date.now() } = {}) {
  if (!(await isOwner(actorUserId))) {
    return { ok: false, reason: 'FORBIDDEN' };
  }
  const code = randomCode(12);
  const expiresAt = nowMs + Math.max(1, ttlHours) * 3600 * 1000;
  let capped = false;
  await mutateInvites((current) => {
    const next = {};
    for (const [k, v] of Object.entries(current)) {
      if (v && !v.usedBy && v.expiresAt > nowMs) next[k] = v;
    }
    if (Object.keys(next).length >= MAX_ACTIVE_INVITES) {
      capped = true;
      return { abort: true, result: false };
    }
    next[code] = {
      code,
      id: code.slice(0, 8),
      label: String(label || '').trim().slice(0, 40),
      createdBy: String(actorUserId),
      createdAt: nowMs,
      expiresAt,
      usedBy: null,
    };
    return { abort: false, next, result: true };
  });
  if (capped) return { ok: false, reason: 'INVITE_LIMIT' };
  return { ok: true, code, expiresAt };
}

export async function listInvites(actorUserId, nowMs = Date.now()) {
  if (!(await isOwner(actorUserId))) {
    return { ok: false, reason: 'FORBIDDEN', invites: [] };
  }
  const all = await getInvitesRaw();
  const invites = Object.values(all)
    .filter((v) => v && !v.usedBy && v.expiresAt > nowMs)
    .sort((a, b) => b.createdAt - a.createdAt);
  return { ok: true, invites };
}

export async function revokeInvite(actorUserId, codeOrId) {
  if (!(await isOwner(actorUserId))) {
    return { ok: false, reason: 'FORBIDDEN' };
  }
  const needle = normalizeInviteCode(codeOrId);
  return mutateInvites((current) => {
    const next = { ...current };
    let removed = false;
    for (const [k, v] of Object.entries(current)) {
      if (k === needle || v?.id === needle) {
        delete next[k];
        removed = true;
      }
    }
    if (!removed) return { abort: true, result: { ok: false, reason: 'NOT_FOUND' } };
    return { abort: false, next, result: { ok: true } };
  });
}

export async function listUsers(actorUserId) {
  if (!(await isOwner(actorUserId))) {
    return { ok: false, reason: 'FORBIDDEN', users: [] };
  }
  const reg = await getRegistry();
  const users = Object.values(reg.users)
    .filter((u) => u && !u.revoked)
    .sort((a, b) => (a.role === 'owner' ? -1 : b.role === 'owner' ? 1 : (a.createdAt || 0) - (b.createdAt || 0)));
  return { ok: true, users };
}

export async function revokeUser(actorUserId, targetUserId, nowMs = Date.now()) {
  if (!(await isOwner(actorUserId))) {
    return { ok: false, reason: 'FORBIDDEN' };
  }
  const tid = String(targetUserId);
  if (!/^\d{1,20}$/.test(tid)) {
    return { ok: false, reason: 'INVALID_USER_ID' };
  }
  return mutateRegistry((current) => {
    if (current.ownerId !== null && String(current.ownerId) === tid) {
      return { abort: true, result: { ok: false, reason: 'CANNOT_REVOKE_OWNER' } };
    }
    const target = Object.hasOwn(current.users, tid) ? current.users[tid] : null;
    if (!target || target.revoked) {
      return { abort: true, result: { ok: false, reason: 'NOT_FOUND' } };
    }
    current.users[tid] = {
      ...target,
      active: false,
      revoked: true,
      revokedAt: nowMs,
    };
    return { abort: false, next: current, result: { ok: true, targetChatId: target.chatId } };
  });
}

export async function resetOwnerBinding() {
  return mutateRegistry((current) => {
    const prevOwner = current.ownerId;
    if (prevOwner && current.users[String(prevOwner)]) {
      current.users[String(prevOwner)] = {
        ...current.users[String(prevOwner)],
        active: false,
        role: 'member',
      };
    }
    current.ownerId = null;
    return { abort: false, next: current, result: { ok: true, previousOwnerId: prevOwner } };
  });
}
