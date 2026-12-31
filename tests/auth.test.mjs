import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import handleMessage from '../tgcloud/handlers/message.js';
import {
  AUTH_CREDS_KEY,
  createInvite,
  hashCredentials,
  isAuthorized,
  isOwner,
  loginUser,
  logoutUser,
  resetOwnerBinding,
  revokeUser,
} from '../tgcloud/lib/auth.js';
import { bytesToHex, constantTimeEqual, pbkdf2Sha256, utf8Encode } from '../tgcloud/lib/crypto.js';
import { BotApiError, getApiCalls, kv, resetMocks, setApiHandler } from './mock-sdk.mjs';

beforeEach(() => {
  resetMocks();
});

test('PBKDF2-SHA256 native and pure-JS fallback match identically and run fast', async () => {
  const salt = utf8Encode('0123456789abcdef');
  const nativeOut = await pbkdf2Sha256('MySecretPass!', salt, 25000, 32, { forceJs: false });
  const t0 = Date.now();
  const jsOut = await pbkdf2Sha256('MySecretPass!', salt, 25000, 32, { forceJs: true });
  const elapsedMs = Date.now() - t0;

  assert.equal(bytesToHex(nativeOut), bytesToHex(jsOut));
  assert.equal(constantTimeEqual(nativeOut, jsOut), true);
  assert.equal(constantTimeEqual('abc', 'abd'), false);
  assert.ok(elapsedMs < 1500, `Pure-JS PBKDF2 too slow: ${elapsedMs}ms`);
});

test('owner binding, lockout (5 -> 15 min), single-use invite, equal member rights, revoke, logout', async () => {
  const creds = await hashCredentials('Admin', 'Secret123!', 1000);
  await kv.set(AUTH_CREDS_KEY, creds);

  // First login fails 5 times -> lockout.
  for (let i = 0; i < 4; i += 1) {
    const fail = await loginUser({ userId: 100, chatId: 100, login: 'admin', password: 'wrong' });
    assert.equal(fail.ok, false);
    assert.equal(fail.reason, 'BAD_CREDENTIALS');
    assert.equal(fail.locked, false);
  }
  const fifth = await loginUser({ userId: 100, chatId: 100, login: 'admin', password: 'wrong' });
  assert.equal(fifth.locked, true);
  assert.equal(fifth.retryMinutes, 15);

  const blocked = await loginUser({ userId: 100, chatId: 100, login: 'admin', password: 'Secret123!' });
  assert.equal(blocked.reason, 'LOCKED');

  // After lockout expires (16 min later), first user binds as owner.
  const later = Date.now() + 16 * 60 * 1000;
  const ownerLogin = await loginUser({
    userId: 100,
    chatId: 100,
    firstName: 'Owner',
    login: 'admin',
    password: 'Secret123!',
    nowMs: later,
  });
  assert.equal(ownerLogin.ok, true);
  assert.equal(ownerLogin.isNewOwner, true);
  assert.equal(await isOwner(100), true);
  assert.equal(await isAuthorized(100), true);

  // Second user without invite is rejected.
  const noInv = await loginUser({
    userId: 200,
    chatId: 200,
    login: 'admin',
    password: 'Secret123!',
    nowMs: later,
  });
  assert.equal(noInv.ok, false);
  assert.equal(noInv.reason, 'INVITE_REQUIRED');

  // Owner creates single-use invite; member redeems it.
  const inv = await createInvite(100, { nowMs: later });
  assert.equal(inv.ok, true);
  const memberLogin = await loginUser({
    userId: 200,
    chatId: 200,
    login: 'admin',
    password: 'Secret123!',
    inviteCode: inv.code,
    nowMs: later,
  });
  assert.equal(memberLogin.ok, true);
  assert.equal(memberLogin.user.role, 'member');
  assert.equal(await isAuthorized(200), true);
  assert.equal(await isOwner(200), false);

  // Member CANNOT create invites or revoke users.
  assert.equal((await createInvite(200, { nowMs: later })).reason, 'FORBIDDEN');
  assert.equal((await revokeUser(200, 100, later)).reason, 'FORBIDDEN');

  // Reusing same invite fails for third user.
  const reused = await loginUser({
    userId: 300,
    chatId: 300,
    login: 'admin',
    password: 'Secret123!',
    inviteCode: inv.code,
    nowMs: later,
  });
  assert.equal(reused.ok, false);
  assert.equal(reused.reason, 'INVALID_INVITE');

  // Member logs out -> can re-login without a new invite.
  await logoutUser(200, later);
  assert.equal(await isAuthorized(200), false);
  const relogin = await loginUser({
    userId: 200,
    chatId: 200,
    login: 'admin',
    password: 'Secret123!',
    nowMs: later,
  });
  assert.equal(relogin.ok, true);

  // Owner revokes member -> member cannot re-login without a fresh invite.
  const rev = await revokeUser(100, 200, later);
  assert.equal(rev.ok, true);
  assert.equal(await isAuthorized(200), false);
  const afterRevoke = await loginUser({
    userId: 200,
    chatId: 200,
    login: 'admin',
    password: 'Secret123!',
    nowMs: later,
  });
  assert.equal(afterRevoke.ok, false);
  assert.equal(afterRevoke.reason, 'INVITE_REQUIRED');

  // Reset owner binding allows re-binding.
  const reset = await resetOwnerBinding();
  assert.equal(reset.ok, true);
  assert.equal(await isOwner(100), false);
});

test('password message deletion warns user when deleteMessage fails', async () => {
  const creds = await hashCredentials('owner', 'Pass1234', 1000);
  await kv.set(AUTH_CREDS_KEY, creds);
  await kv.set('fsm:777', { step: 'auth_password', data: { login: 'owner' }, updatedAt: Date.now() });

  setApiHandler(async (method) => {
    if (method === 'deleteMessage') {
      throw new BotApiError(400, "Bad Request: message can't be deleted", 'deleteMessage');
    }
    return undefined;
  });

  await handleMessage({
    message_id: 55,
    chat: { id: 777 },
    from: { id: 777, first_name: 'Test' },
    text: 'Pass1234',
  });

  const delCalls = getApiCalls('deleteMessage');
  assert.ok(delCalls.some((c) => c.params.message_id === 55), 'Password message must be deleted');
  const sends = getApiCalls('sendMessage');
  assert.ok(sends.some((s) => s.params.text.includes('Не удалось удалить сообщение с паролем')));
});
