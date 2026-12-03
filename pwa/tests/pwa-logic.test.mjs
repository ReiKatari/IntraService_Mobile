import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DeadlineUrgencyDetector,
  PhotoDocumentTypeLock,
  TaskSaveValidator,
  buildSubmissionComment,
  compareSerialWithTicket,
  encodeBasicAuth,
  enrichToStatuses,
  extractFileTokensFromRaw,
  extractTicketAddress,
  findBestRepairedTarget,
  findClosedStatusIds,
  findDocumentRequiredStatusIds,
  isAllowedListStatusName,
  isDirectRepairedEligibleStatus,
  isVpnBlockedHttpStatus,
  mergeActiveWithAppCompletedRepaired,
  mergeStatusMaps,
  parsePaginator,
  parseTaskStatusesFlexible,
  prioritizeStatusTransitions,
  statusPillVariant
} from '../js/formatters.js';
import {
  clusterBoxesIntoRows,
  extractCounterFromLines,
  extractSerialFromLines,
  isNonSerialLabelCode,
  normalizePrinterSerial
} from '../js/ocrParsers.js';

test('UTF-8 Basic Auth encodes Cyrillic passwords safely', () => {
  const hdr = encodeBasicAuth('инженер', 'Пароль123');
  assert.ok(hdr.startsWith('Basic '));
  const decoded = Buffer.from(hdr.slice(6), 'base64').toString('utf8');
  assert.equal(decoded, 'инженер:Пароль123');
});

test('Status whitelist keeps 4 allowed statuses including В работе', () => {
  assert.equal(isAllowedListStatusName('Доведена до СП'), true);
  assert.equal(isAllowedListStatusName('Направлен СИ'), true);
  assert.equal(isAllowedListStatusName('В работе'), true);
  assert.equal(isAllowedListStatusName('Эскалация Исполнителю'), true);
  assert.equal(isAllowedListStatusName('Починил'), false);
  assert.equal(isAllowedListStatusName('Закрыта'), false);
});

test('findBestRepairedTarget prefers exact Починил', () => {
  const target = findBestRepairedTarget([
    { Id: 10, Name: 'Закрыта' },
    { Id: 22, Name: 'Починил (тест)' },
    { Id: 21, Name: 'Починил' }
  ]);
  assert.equal(target?.Id, 21);
});

test('TaskSaveValidator requires AVR, TestList, and valid 1-9 digit counter', () => {
  const missingAll = TaskSaveValidator.evaluate({
    pendingPhotos: [],
    existingAttachments: [],
    counterValue: '',
    hasChanges: true
  });
  assert.equal(missingAll.isReadyToSave, false);
  assert.deepEqual(missingAll.missingItems(), ['АВР', 'Тест-лист', 'Счётчик копий']);

  const ready = TaskSaveValidator.evaluate({
    pendingPhotos: [
      { documentType: 'AVR' },
      { documentType: 'TEST_LIST' }
    ],
    existingAttachments: [],
    counterValue: '2320',
    hasChanges: true
  });
  assert.equal(ready.isReadyToSave, true);
  assert.equal(TaskSaveValidator.normalizeCounterDigits('2 320 стр'), '2320');
});

test('PhotoDocumentTypeLock enforces 5-minute countdown and prefix rename', () => {
  const t0 = 1_000_000;
  assert.equal(PhotoDocumentTypeLock.canChangeType(t0, t0 + 299_000), true);
  assert.equal(PhotoDocumentTypeLock.canChangeType(t0, t0 + 300_000), false);
  assert.equal(PhotoDocumentTypeLock.renamePrefix('AVR_task1_01', 'TEST_LIST'), 'TestList_task1_01');
});

test('AvrCounterParser resolves HP M1212nf shifted 2320 over 12 and enforces monotonicity', () => {
  // Simulate bowed column where '= 2320' and '= 12' are shifted down by 14px
  const boxes = [
    { text: 'Отпечатано ч/б стр. с копии', left: 20, right: 240, top: 100, bottom: 114 },
    { text: '= 155', left: 320, right: 370, top: 114, bottom: 128 },
    { text: 'Всего напечатано страниц', left: 20, right: 240, top: 122, bottom: 136 },
    { text: '= 2320', left: 320, right: 378, top: 136, bottom: 150 },
    { text: 'Отсканир. стр. АПД на хост', left: 20, right: 240, top: 144, bottom: 158 },
    { text: '= 12', left: 320, right: 365, top: 158, bottom: 172 }
  ];
  const lines = clusterBoxesIntoRows(boxes);
  const res = extractCounterFromLines(lines);
  assert.equal(res?.value, '2320');
});

test('AvrCounterParser rejects total < adjacent sub-counter in Pass 1 & Pass 2', () => {
  const lines = [
    'Отпечатано ч/б стр. с копии = 155',
    'Всего напечатано страниц = 12',
    'Количество копий = 12'
  ];
  const res = extractCounterFromLines(lines);
  assert.equal(res, null);
});

test('EquipmentScanner normalizes O to 0 and skips non-serial label codes', () => {
  assert.equal(normalizePrinterSerial('cng9d4vOg3'), 'CNG9D4V0G3');
  assert.equal(isNonSerialLabelCode('36S2890-004', 'P/N 36S2890-004'), true);
  assert.equal(isNonSerialLabelCode('220-240V', '220-240V 50/60Hz'), true);

  const res = extractSerialFromLines([
    'Сведения о продукте',
    'Серийный номер продукта: CNG9D4VOG3'
  ]);
  assert.equal(res?.serialNumber, 'CNG9D4V0G3');
});

test('extractFileTokensFromRaw handles JSON object, array, and XML', () => {
  assert.equal(extractFileTokensFromRaw('{"FileTokens":"tok1,tok2"}'), 'tok1,tok2');
  assert.equal(extractFileTokensFromRaw('["a","b"]'), 'a,b');
  assert.equal(extractFileTokensFromRaw('<Root><FileTokens>xmlTok</FileTokens></Root>'), 'xmlTok');
  assert.equal(parsePaginator([{ PageCount: 3 }])?.PageCount, 3);
  assert.equal(parsePaginator({ PageCount: 2 })?.PageCount, 2);
});

test('buildSubmissionComment formats Android-compatible sections and merges repaired tab', () => {
  const comment = buildSubmissionComment({
    userComment: 'Заменил термоплёнку',
    counterValue: '2320',
    serialNumber: 'CNG9D4V0G3',
    photoCounts: { AVR: 1, TEST_LIST: 1, CONFIG_LIST: 0 },
    geo: {
      fullAddress: 'г. Химки, 2-й Дачный пер., д. 5',
      entrance: '2',
      latitude: 55.946363,
      longitude: 37.289728,
      accuracyMeters: 25,
      sourceLabel: 'GPS / Комплексная геолокация',
      capturedAtText: '02.12.2026 10:00'
    },
    deferredRecordedAtText: '02.12.2026 10:01'
  });
  assert.ok(comment.includes('Заменил термоплёнку'));
  assert.ok(comment.includes('Счётчик копий (АВР): 2 320'));
  assert.ok(comment.includes('Серийный номер (АВР): CNG9D4V0G3'));
  assert.ok(comment.includes('Документы: АВР (1), Тест-лист (1)'));
  assert.ok(comment.includes('подъезд 2'));
  assert.ok(comment.includes('[Отложенная отправка: попытка от 02.12.2026 10:01]'));

  const merged = mergeActiveWithAppCompletedRepaired(
    [{ id: 100, hasHadRepairedStatus: false }],
    [{ id: 200, hasHadRepairedStatus: true }]
  );
  assert.deepEqual(merged.map((t) => t.id), [100, 200]);

  assert.equal(
    extractTicketAddress('', 'Адрес объекта: г. Москва, ул. Тверская, д. 1', ''),
    'г. Москва, ул. Тверская, д. 1'
  );
});

test('enrichToStatuses resolves blank names and isVpnBlockedHttpStatus detects WAF HTML blocks', () => {
  const catalog = new Map([
    [21, { Id: 21, Name: 'Починил' }],
    [22, { Id: 22, Name: 'В работе' }]
  ]);
  const enriched = enrichToStatuses([{ Id: 22, Name: '' }, { Id: 21, Name: '' }], catalog);
  assert.equal(enriched[0].Name, 'В работе');
  assert.equal(enriched[1].Name, 'Починил');
  assert.equal(findBestRepairedTarget(enriched)?.Id, 21);

  assert.equal(isVpnBlockedHttpStatus(403, 'text/html; charset=utf-8'), true);
  assert.equal(isVpnBlockedHttpStatus(503, 'text/html'), true);
  assert.equal(isVpnBlockedHttpStatus(403, 'application/json; charset=utf-8'), false);
  assert.equal(isVpnBlockedHttpStatus(401, 'application/json'), false);
});

test('2.4.1 workflow eligibility for all 4 statuses, status map merging, and SW cache busting', () => {
  assert.equal(isDirectRepairedEligibleStatus('Доведена до СП'), true);
  assert.equal(isDirectRepairedEligibleStatus('Направлен СИ'), true);
  assert.equal(isDirectRepairedEligibleStatus('В работе'), true);
  assert.equal(isDirectRepairedEligibleStatus('Эскалация Исполнителю'), true);
  assert.equal(isDirectRepairedEligibleStatus('Закрыта'), false);

  const parsedWrapped = parseTaskStatusesFlexible({ TaskStatuses: [{ Id: 11, Name: 'Доведена до СП' }, { Id: 25, Name: 'Починил' }] });
  assert.equal(parsedWrapped.length, 2);
  let statusMap = mergeStatusMaps(new Map(), parsedWrapped);
  // Single-element TaskForm.Statuses must NEVER erase Починил
  statusMap = mergeStatusMaps(statusMap, [{ Id: 11, Name: 'Доведена до СП' }]);
  assert.equal(findBestRepairedTarget(Array.from(statusMap.values()))?.Id, 25);

  const ordered = prioritizeStatusTransitions([
    { Id: 30, Name: 'Приостановлена' },
    { Id: 12, Name: 'Направлен СИ' },
    { Id: 22, Name: 'В работе' }
  ]);
  assert.deepEqual(ordered.map((x) => x.Name), ['В работе', 'Направлен СИ', 'Приостановлена']);

  assert.equal(statusPillVariant('Починил', true), 'emerald');
  assert.equal(statusPillVariant('В работе', true), 'red');
  assert.equal(statusPillVariant('Ожидание запчасти', false), 'amber');
  assert.equal(statusPillVariant('Направлен СИ', false), 'sky');

  const snMatch = compareSerialWithTicket('E75411G1N65997O', 'МФУ Brother', 'S/N: E75411G1N659970');
  assert.equal(snMatch.matchesTicket, true);
  const snMismatch = compareSerialWithTicket('CNG9D4V0G3', 'МФУ Brother', 'S/N: E75411G1N659970');
  assert.equal(snMismatch.matchesTicket, false);
  assert.equal(snMismatch.expectedSerial, 'E75411G1N659970');

  const pwaDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const indexHtml = fs.readFileSync(path.join(pwaDir, 'index.html'), 'utf8');
  const swJs = fs.readFileSync(path.join(pwaDir, 'sw.js'), 'utf8');
  assert.ok(indexHtml.includes('content="light only"'));
  assert.ok(indexHtml.includes('?v=2.5.0'));
  assert.ok(swJs.includes("'intra-pwa-2.5.0'"));
  assert.ok(swJs.includes("cache: 'no-cache'"));
  assert.ok(swJs.includes('notificationclick'));
});

test('2.5.0 cartridge/noAccess validator, comment, deadline alerts, and filters', () => {
  assert.equal(TaskSaveValidator.isCartridgeCategory('Картриджи'), true);
  assert.equal(TaskSaveValidator.isCartridgeCategory('Замена картриджей', 'ТО', ''), true);
  assert.equal(TaskSaveValidator.isCartridgeCategory('Ремонт МФУ', 'Печать', 'Инцидент'), false);

  const avrOnly = [{ documentType: 'AVR' }];
  const blocked = TaskSaveValidator.evaluate({
    pendingPhotos: avrOnly,
    existingAttachments: [],
    counterValue: '',
    hasChanges: true,
    skipTestListAndCounter: false
  });
  assert.equal(blocked.isReadyToSave, false);
  assert.deepEqual(blocked.missingItems(), ['Тест-лист', 'Счётчик копий']);

  const skippedOk = TaskSaveValidator.evaluate({
    pendingPhotos: avrOnly,
    existingAttachments: [],
    counterValue: '',
    hasChanges: true,
    skipTestListAndCounter: true
  });
  assert.equal(skippedOk.isReadyToSave, true);
  assert.deepEqual(skippedOk.missingItems(), []);

  const skippedMissingAvr = TaskSaveValidator.evaluate({
    pendingPhotos: [],
    existingAttachments: [],
    counterValue: '',
    hasChanges: true,
    skipTestListAndCounter: true
  });
  assert.equal(skippedMissingAvr.isReadyToSave, false);
  assert.deepEqual(skippedMissingAvr.missingItems(), ['АВР']);

  const noAccessComment = buildSubmissionComment({
    userComment: 'Нет ключей у охраны',
    noAccess: true
  });
  assert.ok(noAccessComment.includes('Примечание: Нет доступа к оборудованию (тест-лист и счётчик не приложены)'));

  const nowMs = new Date(2026, 11, 3, 15, 0, 0).getTime();
  const tickets = [
    { id: 10, name: 'T10', deadlineRaw: '2026-12-03T15:40:00', deadlineText: '03.12.2026 15:40' },
    { id: 11, name: 'T11', deadlineRaw: '2026-12-03T15:00:30', deadlineText: '03.12.2026 15:00' },
    { id: 12, name: 'T12', deadlineRaw: '2026-12-03T16:45:00', deadlineText: '03.12.2026 16:45' },
    { id: 13, name: 'T13', deadlineRaw: '2026-12-03T15:25:00', deadlineText: '03.12.2026 15:25', isClosed: true },
    { id: 14, name: 'T14', deadlineRaw: '2026-12-03T15:25:00', deadlineText: '03.12.2026 15:25', isObserverTicket: true }
  ];
  const urgent = DeadlineUrgencyDetector.findUrgentDeadlines(tickets, nowMs, new Set(), 60);
  assert.deepEqual(urgent.map((u) => u.ticket.id), [10, 11]);
  const added = DeadlineUrgencyDetector.findNewTickets(new Set([10, 11]), tickets);
  assert.deepEqual(added.map((t) => t.id), [12]);

  const statuses = [
    { Id: 11, Name: 'Доведена до СП' },
    { Id: 18, Name: 'Требуется документ' },
    { Id: 40, Name: 'Закрыта', IsFinal: true }
  ];
  assert.deepEqual(findDocumentRequiredStatusIds(statuses), [18]);
  assert.deepEqual(findClosedStatusIds(statuses), [40]);
  assert.equal(isDirectRepairedEligibleStatus('Требуется документ'), true);
});
