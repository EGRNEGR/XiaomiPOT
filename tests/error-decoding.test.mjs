import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AQUARIUM_EXCEPTION_BITS,
  decodeAquariumExceptions,
  extractActiveBits,
  formatAquariumExceptionLines,
} from '../tgcloud/lib/devices/aquarium.js';
import {
  VACUUM_FAULT_LABELS,
  decodeVacuumFault,
  extractVacuumFaultCodes,
  formatVacuumFaultSummary,
} from '../tgcloud/lib/devices/vacuum.js';
import { diffAquariumEvents, diffVacuumEvents } from '../tgcloud/lib/notify.js';
import {
  buildAquariumDashboardView,
  buildDeviceTabRow,
  buildVacuumDashboardView,
  buildVacuumStatusLine,
} from '../tgcloud/lib/ui.js';

test('Aquarium bitmask extraction and confirmed bits 1 & 16 decoding (0, 8, 16, 17, 25, 32-bit)', () => {
  assert.deepEqual(AQUARIUM_EXCEPTION_BITS[1], {
    title: 'Свет горит слишком долго',
    hint: 'рекомендуется выключить, чтобы не росли водоросли',
  });
  assert.deepEqual(AQUARIUM_EXCEPTION_BITS[16], {
    title: 'Фильтр просрочен',
    hint: 'замените фильтрующий элемент',
  });

  assert.deepEqual(extractActiveBits(0), []);
  assert.deepEqual(extractActiveBits(16), [16]);
  assert.deepEqual(extractActiveBits(17), [1, 16]);
  assert.deepEqual(extractActiveBits(1 | 16 | 128 | 2147483648), [1, 16, 128, 2147483648]);
  assert.deepEqual(formatAquariumExceptionLines(0), []);

  // Bit 16 alone renders exact confirmed message without redundant filter hint.
  const only16 = formatAquariumExceptionLines(16, { filterPct: 0 });
  assert.deepEqual(only16, ['⚠️ Фильтр просрочен — замените фильтрующий элемент']);

  // Mask 17 = 1 + 16: both confirmed warnings, ZERO unknown/fallback lines.
  const pair17 = formatAquariumExceptionLines(17, { filterPct: 0 });
  assert.deepEqual(pair17, [
    '⚠️ Свет горит слишком долго — рекомендуется выключить, чтобы не росли водоросли',
    '⚠️ Фильтр просрочен — замените фильтрующий элемент',
  ]);

  // Mixed known + unknown (17 | 8 = 25): known warnings first, supplementary unknown bit last.
  const mixed25 = formatAquariumExceptionLines(25, { filterPct: 0 });
  assert.deepEqual(mixed25, [
    '⚠️ Свет горит слишком долго — рекомендуется выключить, чтобы не росли водоросли',
    '⚠️ Фильтр просрочен — замените фильтрующий элемент',
    'ℹ️ Доп. предупреждение (бит 8)',
  ]);

  // Purely unknown bit 8 with filterPct=0 gets contextual filter hint.
  const unknown8Zero = formatAquariumExceptionLines(8, { filterPct: 0 });
  assert.deepEqual(unknown8Zero, [
    '⚠️ Предупреждение Mi Home (бит 8)',
    '💡 Возможно связано с истёкшим фильтром (0%).',
  ]);

  const unknown8Ok = formatAquariumExceptionLines(8, { filterPct: 50 });
  assert.deepEqual(unknown8Ok, ['⚠️ Предупреждение Mi Home (бит 8)']);

  // Multiple purely unknown bits.
  const unknownMulti = formatAquariumExceptionLines(2 | 8, { filterPct: 50 });
  assert.deepEqual(unknownMulti, ['⚠️ Предупреждения Mi Home (биты 2, 8)']);
});

test('Extensible aquarium dictionary override works without global mutation', () => {
  const customDict = {
    1: { title: 'Низкий уровень воды', hint: 'долейте воду' },
    16: { title: 'Фильтр просрочен', hint: 'замените фильтрующий элемент' },
  };
  const decoded = decodeAquariumExceptions(17, { dictionary: customDict, filterPct: 0 });
  assert.equal(decoded.hasUnknown, false);
  assert.equal(decoded.filterHint, null);
  const lines = formatAquariumExceptionLines(17, { dictionary: customDict, filterPct: 0 });
  assert.deepEqual(lines, [
    '⚠️ Низкий уровень воды — долейте воду',
    '⚠️ Фильтр просрочен — замените фильтрующий элемент',
  ]);
});

test('Vacuum Dreame/X20+ fault table decodes 68, common codes, 4/18, and rare fallback', () => {
  assert.equal(decodeVacuumFault(0), null);
  assert.equal(VACUUM_FAULT_LABELS[68].title, 'Уборка завершена — снимите и промойте тряпки');
  assert.equal(VACUUM_FAULT_LABELS[12].title, 'Запуталась основная щётка');
  assert.equal(VACUUM_FAULT_LABELS[106].title, 'Бак грязной воды полон или не установлен');
  assert.equal(VACUUM_FAULT_LABELS[107].title, 'Закончилась чистая вода');

  const snap = {
    online: true,
    status: 13,
    statusLabel: 'На базе (100%)',
    fault: 68,
    faultsRaw: '68, 249',
    battery: 100,
    modeLabel: 'Обычный',
    mopModeLabel: 'Средняя',
    waterboxInstalled: true,
    cleanArea: 45,
    cleanTime: 56,
    consumables: {
      main: { pct: 50, hours: 100 },
      side: { pct: 50, hours: 100 },
      filter: { pct: 50, hours: 100 },
      mop: { pct: 50, hours: 100 },
    },
  };
  assert.deepEqual(extractVacuumFaultCodes(snap), [68, 249]);

  const summary = formatVacuumFaultSummary(snap);
  assert.equal(summary.items.length, 2);
  assert.equal(summary.items[0].known, true);
  assert.equal(summary.items[0].text, 'Уборка завершена — снимите и промойте тряпки');
  assert.equal(summary.items[1].known, false);
  assert.equal(summary.items[1].text, 'Код состояния 249 (проверьте Mi Home)');

  const vacView = buildVacuumDashboardView(snap);
  assert.ok(vacView.text.includes('⚠️ Уборка завершена — снимите и промойте тряпки'));
  assert.ok(!vacView.text.includes('Неизвестный код 68'));

  const statusLine = buildVacuumStatusLine({ ...snap, status: 4 });
  assert.equal(statusLine, '⚠️ Пылесос | Уборка завершена — снимите и промойте тряпки | 100%');

  // Vacuum notification uses identical decoded text and suppresses duplicate fault 68.
  const baseState = {
    initialized: true,
    lastFaultCode: 0,
    lowConsumables: {},
    lowBatteryNotified: false,
    sessionExpiredNotified: false,
  };
  const r1 = diffVacuumEvents({ online: true, status: 13, fault: 0 }, { ...snap, faultsRaw: '' }, baseState, 1000);
  assert.equal(r1.events.length, 1);
  assert.equal(r1.events[0].kind, 'vac_fault');
  assert.equal(r1.events[0].text, '⚠️ Пылесос: Уборка завершена — снимите и промойте тряпки.');

  const r2 = diffVacuumEvents(r1.nextState.lastSnapshot, { ...snap, faultsRaw: '' }, r1.nextState, 2000);
  assert.equal(r2.events.length, 0);
});

test('Aquarium per-bit anti-spam deduplication tracks individual bits accurately', () => {
  const baseSnap = (mask, filterPct = 0) => ({
    online: true,
    waterPumpStatus: 2,
    tempStatus: 1,
    temperature: 24,
    tempWarnSwitch: false,
    filterPct,
    exceptionTrigger: mask,
  });

  const empty = {
    initialized: false,
    lastSnapshot: null,
    lowConsumables: {},
    lastExceptionMask: 0,
    tempAlertSide: null,
    sessionExpiredNotified: false,
  };

  // Baseline with mask 17 -> 0 alerts (filterPct=0 recorded as already notified).
  const s0 = diffAquariumEvents(null, baseSnap(17, 0), empty, 1000);
  assert.equal(s0.events.length, 0);
  assert.equal(s0.nextState.lastExceptionMask, 17);

  // 17 -> 17 -> 0 alerts.
  const s1 = diffAquariumEvents(s0.nextState.lastSnapshot, baseSnap(17, 0), s0.nextState, 2000);
  assert.equal(s1.events.length, 0);

  // 17 -> 16 (bit 1 cleared) -> 0 alerts, mask drops to 16.
  const s2 = diffAquariumEvents(s1.nextState.lastSnapshot, baseSnap(16, 0), s1.nextState, 3000);
  assert.equal(s2.events.length, 0);
  assert.equal(s2.nextState.lastExceptionMask, 16);

  // 16 -> 17 (ONLY bit 1 re-appeared) -> alerts ONLY about prolonged lighting (NOT filter expired, NO filter hint).
  const s3 = diffAquariumEvents(s2.nextState.lastSnapshot, baseSnap(17, 0), s2.nextState, 4000);
  assert.equal(s3.events.length, 1);
  assert.equal(s3.events[0].kind, 'aq_exception');
  assert.ok(s3.events[0].text.includes('Свет горит слишком долго'));
  assert.ok(!s3.events[0].text.includes('Фильтр просрочен'));
  assert.ok(!s3.events[0].text.includes('истёкшим фильтром'));

  // 17 -> 25 (17 | 8) -> alerts ONLY bit 8.
  const s4 = diffAquariumEvents(s3.nextState.lastSnapshot, baseSnap(25, 0), s3.nextState, 5000);
  assert.equal(s4.events.length, 1);
  assert.ok(s4.events[0].text.includes('бит 8'));
  assert.ok(!s4.events[0].text.includes('Фильтр просрочен'));
  assert.ok(!s4.events[0].text.includes('Свет горит слишком долго'));

  // 25 -> 0 -> 17 -> alerts both confirmed warnings (light + filter).
  const s5 = diffAquariumEvents(s4.nextState.lastSnapshot, baseSnap(0, 50), s4.nextState, 6000);
  assert.equal(s5.events.length, 0);
  const s6 = diffAquariumEvents(s5.nextState.lastSnapshot, baseSnap(17, 50), s5.nextState, 7000);
  assert.equal(s6.events.length, 1);
  assert.ok(s6.events[0].text.includes('Свет горит слишком долго'));
  assert.ok(s6.events[0].text.includes('Фильтр просрочен'));
  assert.ok(!s6.events[0].text.includes('истёкшим фильтром'));
});

test('Mobile tab and aquarium dashboard buttons are compact and free of middle dots', () => {
  const tabs = buildDeviceTabRow(['kettle', 'vacuum', 'aquarium'], 'aquarium');
  assert.deepEqual(
    tabs.map((b) => b.text),
    ['🫖 Чайник', '🤖 Пылесос', '✅ Аквариум'],
  );

  const aqView = buildAquariumDashboardView({
    online: true,
    on: true,
    waterPump: true,
    pumpFlux: 1,
    pumpFluxLabel: 'Уровень 2',
    waterPumpStatus: 2,
    waterPumpStatusLabel: 'Работает',
    temperature: 24,
    lightOn: true,
    lightMode: 0,
    lightModeLabel: 'Дневной',
    lightBrightness: 100,
    filterPct: 0,
    filterHours: 0,
    todayFeededNum: 0,
    exceptionTrigger: 17,
  });

  assert.ok(!aqView.text.includes('\u00b7'));
  assert.ok(aqView.text.includes('⚠️ Свет горит слишком долго — рекомендуется выключить, чтобы не росли водоросли'));
  assert.ok(aqView.text.includes('⚠️ Фильтр просрочен — замените фильтрующий элемент'));
  assert.ok(!aqView.text.includes('Предупреждение Mi Home (код 17)'));
  assert.ok(!aqView.text.includes('бит 1'));

  const row1 = aqView.reply_markup.inline_keyboard[0].map((b) => b.text);
  const row4 = aqView.reply_markup.inline_keyboard[3].map((b) => b.text);
  assert.deepEqual(row1, ['🍤 Корм ×1', '🍤 ×2', '🍤 ×3']);
  assert.deepEqual(row4, ['⏰ График', '⚙️ Опции', '🔄']);

  const enc = new TextEncoder();
  for (const row of aqView.reply_markup.inline_keyboard) {
    for (const btn of row) {
      assert.ok(!btn.text.includes('\u00b7'));
      assert.ok(enc.encode(btn.callback_data).length <= 64);
    }
  }
});
