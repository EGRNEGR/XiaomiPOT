import assert from 'node:assert/strict';
import test, { beforeEach } from 'node:test';
import {
  XIAOMI_SESSION_KEY,
  XiaomiError,
  decryptRc4,
  encryptRc4,
  generateEncParams,
  getKettleStatus,
  reheatTea,
  setDeviceSetting,
  signedNonce,
  startBrew,
  stopKettle,
  switchTeaBasket,
} from '../tgcloud/lib/xiaomi.js';
import { kv, resetMocks, setFetchHandler } from './mock-sdk.mjs';

beforeEach(() => {
  resetMocks();
});

const PY_VECTOR = {
  ssecurity: 'MDEyMzQ1Njc4OWFiY2RlZg==',
  nonce: 'QUJDREVGR0gBAgME',
  signed_nonce: 'kweKcMIkoPAPY/sfs07DRoRZhctTThX2Sg7n/ygQu2g=',
  data: '{"params":[{"did":"123","siid":2,"piid":1}]}',
  enc_data: 'hJsLbnpVT71w8iB7uPFPMMgMK0Bqvn7fY2LUmuf87XC8r9KdOda0NQzAjk0=',
  enc_hash: 'jMw+bEFdY7ZqigJy6/RTF9oZQzgQ6CmdOHuJzg==',
  signature: '7+6IDY/O5Bb501gGq1Fwb00ok1s=',
};

test('RC4-drop1024, signed_nonce, and enc params match Python ARC4 byte-for-byte', () => {
  assert.equal(signedNonce(PY_VECTOR.ssecurity, PY_VECTOR.nonce), PY_VECTOR.signed_nonce);
  const fields = generateEncParams('/miotspec/prop/get', 'POST', PY_VECTOR.ssecurity, PY_VECTOR.nonce, PY_VECTOR.data);
  assert.equal(fields.data, PY_VECTOR.enc_data);
  assert.equal(fields.rc4_hash__, PY_VECTOR.enc_hash);
  assert.equal(fields.signature, PY_VECTOR.signature);
  assert.equal(decryptRc4(PY_VECTOR.signed_nonce, fields.data), PY_VECTOR.data);
});

function buildFullPropsResponse(overrides = {}) {
  const defaults = {
    '2/1': 1, // Idle
    '2/2': 0, // No faults
    '2/3': 3, // Black Tea
    '2/4': 0,
    '2/5': true,
    '2/6': 120,
    '2/7': 65,
    '2/8': 1,
    '2/9': 0, // Top
    '2/12': 0,
    '2/13': 24,
    '2/14': true,
    '3/1': true,
    '4/1': 3,
    '4/2': 95,
    '4/3': false,
    '4/8': false,
    '5/1': true,
    ...overrides,
  };
  return {
    code: 0,
    result: Object.entries(defaults).map(([k, value]) => {
      const [siid, piid] = k.split('/').map(Number);
      return { did: '123456', siid, piid, code: 0, value };
    }),
  };
}

function makeSession(extra = {}) {
  return {
    userId: '10001',
    ssecurity: PY_VECTOR.ssecurity,
    serviceToken: 'tok_initial',
    passToken: 'pass_ok',
    region: 'cn',
    did: '123456',
    model: 'xiaomi.health_pot.p1pro',
    userAgent: 'TEST-UA',
    ...extra,
  };
}

function encryptReply(ssecurity, nonce, obj) {
  const sn = signedNonce(ssecurity, nonce);
  return encryptRc4(sn, JSON.stringify(obj));
}

test('getKettleStatus maps all verified properties and handles passToken refresh on 401', async () => {
  const sess = makeSession();
  await kv.set(XIAOMI_SESSION_KEY, sess);

  const newSsecurity = 'ZmVkY2JhOTg3NjU0MzIxMA==';
  let propCallCount = 0;

  setFetchHandler(async (url, init) => {
    if (url.includes('account.xiaomi.com/pass/serviceLogin')) {
      return {
        status: 200,
        body: '&&&START&&&' + JSON.stringify({
          ssecurity: newSsecurity,
          location: 'https://sts.api.io.mi.com/sts?ticket=abc',
          passToken: 'pass_new',
          cUserId: 'c100',
        }),
      };
    }
    if (url.includes('sts.api.io.mi.com/sts')) {
      return {
        status: 200,
        headers: { 'set-cookie': 'serviceToken=tok_refreshed; Path=/; HttpOnly' },
        body: 'ok',
      };
    }
    if (url.includes('/miotspec/prop/get')) {
      propCallCount += 1;
      if (propCallCount === 1) {
        return { status: 401, body: 'unauthorized' };
      }
      const nonce = init.body.data._nonce;
      return {
        status: 200,
        body: encryptReply(newSsecurity, nonce, buildFullPropsResponse({ '2/13': 78, '2/9': 1 })),
      };
    }
    throw new Error(`Unexpected URL ${url}`);
  });

  const snap = await getKettleStatus();
  assert.equal(snap.online, true);
  assert.equal(snap.temperature, 78);
  assert.equal(snap.teaBasketStatus, 1);
  assert.equal(snap.teaBasketLabel, 'Опущен');
  assert.equal(snap.cookModeLabel, 'Чёрный чай');

  const stored = await kv.get(XIAOMI_SESSION_KEY);
  assert.equal(stored.serviceToken, 'tok_refreshed');
  assert.equal(stored.ssecurity, newSsecurity);
  assert.equal(stored.passToken, 'pass_new');
});

test('startBrew, stopKettle, switchTeaBasket, and setDeviceSetting send exact SIID/PIID/AIID', async () => {
  const sess = makeSession();
  await kv.set(XIAOMI_SESSION_KEY, sess);
  const calls = [];

  setFetchHandler(async (url, init) => {
    const fields = init.body.data;
    const sn = signedNonce(sess.ssecurity, fields._nonce);
    const bodyObj = JSON.parse(decryptRc4(sn, fields.data));
    calls.push({ url, bodyObj });

    if (url.includes('/miotspec/prop/get')) {
      return { status: 200, body: encryptReply(sess.ssecurity, fields._nonce, buildFullPropsResponse()) };
    }
    if (url.includes('/miotspec/prop/set')) {
      return {
        status: 200,
        body: encryptReply(sess.ssecurity, fields._nonce, {
          code: 0,
          result: bodyObj.params.map((p) => ({ did: p.did, siid: p.siid, piid: p.piid, code: 0 })),
        }),
      };
    }
    if (url.includes('/miotspec/action')) {
      return {
        status: 200,
        body: encryptReply(sess.ssecurity, fields._nonce, {
          code: 0,
          result: { did: '123456', siid: bodyObj.params.siid, aiid: bodyObj.params.aiid, code: 0 },
        }),
      };
    }
    throw new Error(`Unexpected URL ${url}`);
  });

  await startBrew({ cookMode: 3, soakingTemp: 95, soakingTime: 3, waterMode: 1, autoKeepWarm: true, keepWarmTime: 120, keepWarmTemp: 65 });
  const actionStart = calls.find((c) => c.url.includes('/miotspec/action'));
  assert.deepEqual(actionStart.bodyObj.params, { did: '123456', siid: 2, aiid: 1, in: [] });

  // Switch tea basket flips optimistically even if cloud prop/get momentarily lags.
  await kv.set('kettle:snapshot', { online: true, status: 1, teaBasketStatus: 0, teaBasketLabel: 'Поднят' });
  const basketSnap = await switchTeaBasket();
  assert.equal(basketSnap.teaBasketStatus, 1);
  assert.equal(basketSnap.teaBasketLabel, 'Опущен');
  const actionBasket = calls.filter((c) => c.url.includes('/miotspec/action'))[1];
  assert.deepEqual(actionBasket.bodyObj.params, { did: '123456', siid: 4, aiid: 1, in: [] });

  await stopKettle();
  const actionStop = calls.filter((c) => c.url.includes('/miotspec/action'))[2];
  assert.deepEqual(actionStop.bodyObj.params, { did: '123456', siid: 2, aiid: 2, in: [] });

  await setDeviceSetting('alarm', false);
  const alarmSet = calls.filter((c) => c.url.includes('/miotspec/prop/set')).pop();
  assert.deepEqual(alarmSet.bodyObj.params, [{ did: '123456', siid: 3, piid: 1, value: false }]);

  // Reheat mode sends cook-mode=7, waterMode=0, autoKeepWarm=true and compensates cloud lag.
  const reheatSnap = await reheatTea({ keepWarmTemp: 70, keepWarmTime: 90 });
  assert.equal(reheatSnap.status, 4);
  assert.equal(reheatSnap.cookMode, 7);
  assert.equal(reheatSnap.keepWarmTemp, 70);
  const reheatSet = calls.filter((c) => c.url.includes('/miotspec/prop/set')).pop();
  assert.ok(reheatSet.bodyObj.params.some((p) => p.siid === 2 && p.piid === 8 && p.value === 0));
  assert.ok(reheatSet.bodyObj.params.some((p) => p.siid === 2 && p.piid === 7 && p.value === 70));
  assert.ok(reheatSet.bodyObj.params.some((p) => p.siid === 2 && p.piid === 6 && p.value === 90));
});

test('startBrew rejects offline, fault, and remote-locked states with Russian errors', async () => {
  const sess = makeSession();
  await kv.set(XIAOMI_SESSION_KEY, sess);

  setFetchHandler(async (_url, init) => {
    const nonce = init.body.data._nonce;
    return { status: 200, body: encryptReply(sess.ssecurity, nonce, buildFullPropsResponse({ '2/2': 2 })) };
  });
  await assert.rejects(
    () => startBrew({ cookMode: 3 }),
    (err) => err instanceof XiaomiError && err.code === 'DEVICE_FAULT' && err.message.includes('Нет воды'),
  );

  setFetchHandler(async (_url, init) => {
    const nonce = init.body.data._nonce;
    return { status: 200, body: encryptReply(sess.ssecurity, nonce, buildFullPropsResponse({ '5/1': false })) };
  });
  await assert.rejects(
    () => startBrew({ cookMode: 3 }),
    (err) => err instanceof XiaomiError && err.code === 'REMOTE_LOCKED',
  );

  setFetchHandler(async (_url, init) => {
    const nonce = init.body.data._nonce;
    return {
      status: 200,
      body: encryptReply(sess.ssecurity, nonce, {
        code: 0,
        result: [{ did: '123456', siid: 2, piid: 1, code: -704042011 }],
      }),
    };
  });
  const offline = await getKettleStatus();
  assert.equal(offline.online, false);
  assert.equal(offline.errorText, 'Чайник не в сети');
});
