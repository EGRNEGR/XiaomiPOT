// One-time local seeding script for sdk/kv via `npx tgcloud run tasks/admin_seed`.
// Supports per-device Xiaomi sessions without touching other devices or auth:creds.
// Usage:
//   node scripts/seed_kv.mjs --device vacuum
//   node scripts/seed_kv.mjs --device aquarium
//   node scripts/seed_kv.mjs --device kettle --device-only
//   node scripts/seed_kv.mjs --auth-only
//   node scripts/seed_kv.mjs --reset-owner
// Never prints secrets, passwords, or Xiaomi tokens.

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DEFAULT_ITERATIONS = 25000;

const DEVICE_CONFIG = {
  kettle: {
    file: 'xiaomi_secrets.json',
    model: 'xiaomi.health_pot.p1pro',
    fallbackName: 'Mijia Smart Multifunctional Kettle 2 Pro',
  },
  vacuum: {
    file: 'xiaomi_secrets_vacuum.json',
    model: 'xiaomi.vacuum.c102gl',
    fallbackName: 'Xiaomi Robot Vacuum X20+',
  },
  aquarium: {
    file: 'xiaomi_secrets_aquarium.json',
    model: 'xiaomi.fishbowl.m200',
    fallbackName: 'Mijia Smart Desktop Fish Tank',
  },
};

function parseCli(argv) {
  let deviceId = null;
  let resetOwner = false;
  let authOnly = false;
  let deviceOnly = false;

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--reset-owner') resetOwner = true;
    else if (a === '--auth-only') authOnly = true;
    else if (a === '--xiaomi-only' || a === '--device-only') deviceOnly = true;
    else if (a === '--device' && argv[i + 1]) {
      deviceId = String(argv[i + 1]).trim().toLowerCase();
      i += 1;
    } else if (a.startsWith('--device=')) {
      deviceId = a.slice('--device='.length).trim().toLowerCase();
    }
  }
  return { deviceId, resetOwner, authOnly, deviceOnly };
}

function promptHidden(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
      terminal: true,
    });
    let muted = false;
    rl._writeToOutput = (str) => {
      if (!muted) {
        process.stdout.write(str);
      } else if (str.includes('\n') || str.includes('\r')) {
        process.stdout.write('\n');
      }
    };
    rl.question(question, (answer) => {
      muted = false;
      rl.close();
      resolve(answer);
    });
    muted = true;
  });
}

function promptVisible(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer);
    });
  });
}

function loadDevicePayload(deviceId) {
  const cfg = Object.hasOwn(DEVICE_CONFIG, deviceId) ? DEVICE_CONFIG[deviceId] : null;
  if (!cfg) {
    throw new Error(`Неизвестное устройство «${deviceId}». Допустимые: kettle, vacuum, aquarium.`);
  }
  const secretsPath = path.join(ROOT, cfg.file);
  if (!fs.existsSync(secretsPath)) {
    throw new Error(`Файл ${secretsPath} не найден.`);
  }
  const raw = JSON.parse(fs.readFileSync(secretsPath, 'utf8'));
  const session = raw.session || {};
  if (!session.userId || !session.ssecurity || !session.serviceToken) {
    throw new Error(`В ${cfg.file} отсутствуют обязательные поля сессии.`);
  }

  let found = null;
  for (const srv of raw.servers || []) {
    for (const home of srv.homes || []) {
      for (const dev of home.devices || []) {
        if (dev.model === cfg.model) {
          found = { region: srv.server || 'cn', dev };
          break;
        }
      }
      if (found) break;
    }
    if (found) break;
  }

  if (!found || !found.dev.did) {
    throw new Error(`Устройство ${cfg.model} не найдено в ${cfg.file}.`);
  }

  return {
    userId: String(session.userId),
    cUserId: session.cUserId ? String(session.cUserId) : null,
    ssecurity: String(session.ssecurity),
    serviceToken: String(session.serviceToken),
    passToken: session.passToken ? String(session.passToken) : null,
    deviceId: session.deviceId ? String(session.deviceId) : null,
    userAgent: session.userAgent ? String(session.userAgent) : 'APP/com.xiaomi.mihome APPV/10.5.201',
    region: String(found.region || 'cn').toLowerCase(),
    did: String(found.dev.did),
    model: String(found.dev.model),
    name: String(found.dev.name || cfg.fallbackName),
  };
}

function hashAuthCredentials(login, password) {
  const normLogin = String(login).trim().toLowerCase();
  const salt = crypto.randomBytes(16);
  const hash = crypto.pbkdf2Sync(String(password), salt, DEFAULT_ITERATIONS, 32, 'sha256');
  return {
    alg: 'pbkdf2-sha256',
    login: normLogin,
    saltB64: salt.toString('base64'),
    hashB64: hash.toString('base64'),
    iterations: DEFAULT_ITERATIONS,
  };
}

async function main() {
  const cli = parseCli(process.argv.slice(2));
  const payload = {};

  if (cli.resetOwner) {
    payload.resetOwner = true;
  }

  const shouldPromptAuth = !cli.resetOwner && !cli.deviceOnly && !cli.deviceId;
  if (shouldPromptAuth || (cli.authOnly && !cli.resetOwner)) {
    const login = (await promptVisible('Логин для входа в бота: ')).trim();
    if (!login) throw new Error('Логин не может быть пустым.');
    const password = await promptHidden('Пароль для входа в бота (скрыт): ');
    if (password.length < 6) throw new Error('Пароль должен быть не короче 6 символов.');
    const confirm = await promptHidden('Повторите пароль (скрыт): ');
    if (password !== confirm) throw new Error('Пароли не совпадают.');
    payload.authCreds = hashAuthCredentials(login, password);
  }

  if (!cli.authOnly && !cli.resetOwner) {
    const targetDev = cli.deviceId || 'kettle';
    payload.deviceSession = {
      deviceId: targetDev,
      session: loadDevicePayload(targetDev),
    };
  }

  if (Object.keys(payload).length === 0) {
    throw new Error('Не выбрано действие для записи.');
  }

  console.log('Отправка данных в sdk/kv через npx tgcloud run tasks/admin_seed ...');
  const cliBin = path.join(ROOT, 'node_modules', '@tgcloud', 'cli', 'bin', 'tgcloud.js');
  const proc = spawnSync(process.execPath, [cliBin, 'run', 'tasks/admin_seed', JSON.stringify(payload)], {
    cwd: ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  if (proc.status !== 0) {
    console.error(`Ошибка tgcloud run (код ${proc.status}). Секреты не выведены.`);
    if (proc.stderr) {
      const safeErr = proc.stderr
        .split(/\r?\n/)
        .filter((line) => !/token|ssecurity|passToken|serviceToken|hashB64|saltB64/i.test(line))
        .slice(0, 10)
        .join('\n');
      if (safeErr) console.error(safeErr);
    }
    process.exit(1);
  }

  const parts = [];
  if (payload.authCreds) parts.push('auth:creds');
  if (payload.deviceSession) parts.push(`xiaomi:session:${payload.deviceSession.deviceId}`);
  if (payload.resetOwner) parts.push('owner_reset');
  console.log(`Готово. Обновлено в sdk/kv: ${parts.join(', ')}.`);
}

main().catch((err) => {
  console.error(`Ошибка: ${err.message}`);
  process.exit(1);
});
