import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  DeadlineUrgencyDetector,
  PhotoDocumentTypeLock,
  TaskSaveValidator,
  WarehouseSelectorLogic,
  buildCustomFieldsUpdatePayload,
  buildSubmissionComment,
  compareSerialWithTicket,
  encodeBasicAuth,
  enrichToStatuses,
  extractCustomFieldValues,
  extractFileTokensFromRaw,
  extractTicketAddress,
  findBestRepairedTarget,
  findClosedStatusIds,
  findDocumentRequiredStatusIds,
  findRejectedStatusIds,
  formatDetailedApiError,
  hasIncompletePartRows,
  isAllowedListStatusName,
  isDirectRepairedEligibleStatus,
  isPartRowBlank,
  isPartRowComplete,
  isPartRowIncomplete,
  isRejectedStatusName,
  isVpnBlockedHttpStatus,
  isWithinLast30Days,
  computeUnifiedTicketBucketsAndSearch,
  mergeActiveWithAppCompletedRepaired,
  mergeStatusMaps,
  parsePaginator,
  parsePartRowsFromFields,
  parseTaskStatusesFlexible,
  parseTaskTypeFields,
  prioritizeStatusTransitions,
  resolveCustomFieldsMeta,
  resolveTabForFilter,
  statusPillVariant,
  thirtyDaysAgoIsoDate
} from '../js/formatters.js';
import {
  clusterBoxesIntoRows,
  extractCounterFromLines,
  extractSerialFromLines,
  isNonSerialLabelCode,
  normalizePrinterSerial
} from '../js/ocrParsers.js';
import { IntraRepository } from '../js/api.js';
import {
  resolveIntraBaseUrl,
  resolveTelemetryBaseUrl
} from '../js/constants.js';
import {
  TelemetryClient,
  formatDateTimeDdMmYyyyHhMm,
  sanitizeTelemetryDetails
} from '../js/telemetry.js';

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
  assert.ok(indexHtml.includes('?v=2.9.4'));
  assert.ok(swJs.includes("'intra-pwa-2.9.4"));
  assert.ok(swJs.includes('./js/telemetry.js'));
  assert.ok(swJs.includes("cache: 'no-cache'"));
  assert.ok(swJs.includes('notificationclick'));
});

test('2.8.0 default required test-list/counter for cartridges and noAccess override', () => {
  assert.equal(TaskSaveValidator.isCartridgeCategory('Картриджи'), true);
  assert.equal(TaskSaveValidator.isCartridgeCategory('Замена картриджей', 'ТО', ''), true);
  assert.equal(TaskSaveValidator.isCartridgeCategory('Ремонт МФУ', 'Печать', 'Инцидент'), false);

  const avrOnly = [{ documentType: 'AVR' }];
  // Default behavior (even for Картриджи when noAccess is false): test-list + counter required
  const blocked = TaskSaveValidator.evaluate({
    pendingPhotos: avrOnly,
    existingAttachments: [],
    counterValue: '',
    hasChanges: true,
    skipTestListAndCounter: false
  });
  assert.equal(blocked.isReadyToSave, false);
  assert.deepEqual(blocked.missingItems(), ['Тест-лист', 'Счётчик копий']);

  // Only "Нет доступа" (skipTestListAndCounter: true) skips test-list + counter
  const skippedOk = TaskSaveValidator.evaluate({
    pendingPhotos: avrOnly,
    existingAttachments: [],
    counterValue: '',
    hasChanges: true,
    skipTestListAndCounter: true
  });
  assert.equal(skippedOk.isReadyToSave, true);
  assert.deepEqual(skippedOk.missingItems(), []);

  // Mandatory Repaired selection blocks Save until selected
  const missingRepaired = TaskSaveValidator.evaluate({
    pendingPhotos: avrOnly,
    existingAttachments: [],
    counterValue: '',
    hasChanges: true,
    skipTestListAndCounter: true,
    requireRepaired: true,
    isRepairedSelected: false
  });
  assert.equal(missingRepaired.isReadyToSave, false);
  assert.deepEqual(missingRepaired.missingItems(), ['Починил']);

  const withRepaired = TaskSaveValidator.evaluate({
    pendingPhotos: avrOnly,
    existingAttachments: [],
    counterValue: '',
    hasChanges: true,
    skipTestListAndCounter: true,
    requireRepaired: true,
    isRepairedSelected: true
  });
  assert.equal(withRepaired.isReadyToSave, true);
  assert.deepEqual(withRepaired.missingItems(), []);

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

test('2.6.0 warehouse auto-filtering, parts rows, 30-day retention, and smart filter tabs', () => {
  const names = [
    'Даулеткалиев Ерлан Сагидулаевич (Оренбург) УТ0000114',
    'Самара СЦ оборудование для сдачи в аренду УТ0000151',
    'Согаз (СЦ МСК, Москва, Академика Сахарова, д. 10) УТ0000086',
    'Склад УСИ РусГидро Власова 51 УТ0000250',
    'Согаз Мед (СЦ МСК, Москва, 2й Южнопортовый проезд УТ0000087',
    'Промсвязьбанк (Москва ,Балчуг 3/2 /Садовническая) УТ0000228',
    'Согаз (г.Москва,Доброслободская 19) УТ0000243',
    'Промсвязьбанк (Москва, Нижегородская, д. 70) УТ0000326',
    'Р-Климат (СЦ МСК, Киржач, ул. Первомайская, д.1) УТ0000092',
    'Промсвязьбанк (СЦ МСК, Славянская пл 2/5) УТ0000213',
    'Коденко Сергей Евгеньевич - Ростов-на-Дону (УСИ) УТ0000321',
    'Шарапов Павел Алексеевич (УСИ) УТ0000288',
    'Качалов Иван (ОТС Сыктывкар) УТ0000245',
    'Хакасия ОТС УТ0000170',
    'Аврамович Эдуард Валерьевич (ОТС) УТ0000229',
    'Заблоцкий Андрей Николаевич (УСИ) УТ0000301',
    'Белоусов Анатолий Алексеевич (ОТС) УТ0000227',
    'Мельников Анатолий Викторович (Екатеринбург) УТ0000100',
    'Краснодар оборудование для сдачи в аренду УТ0000056',
    'Низамутдинов Ренат Сагетдинович (СЦ Краснодар ) УТ0000255',
    'Максименко Владислав Иванович (УСИ) УТ0000265',
    'Р-Климат (СЦ МСК, Москва, ул.Нарвская, д.21) УТ0000091'
  ];
  const wField = {
    id: 105,
    name: 'Инженер ОТС',
    fieldTypeId: 5,
    options: names.map((n, idx) => ({ id: 100 + idx, name: n }))
  };

  const single = WarehouseSelectorLogic.resolveSelection({
    warehouseField: wField,
    engineerDisplayName: 'Даулеткалиев Ерлан',
    otherWarehouse: false
  });
  assert.equal(single.autoSelected, true);
  assert.equal(single.visibleOptions.length, 1);
  assert.ok(single.selectedOption.name.startsWith('Даулеткалиев'));

  const multiField = {
    ...wField,
    options: [...wField.options, { id: 999, name: 'Даулеткалиев Ерлан (Резерв) УТ0000999' }]
  };
  const multi = WarehouseSelectorLogic.resolveSelection({
    warehouseField: multiField,
    engineerDisplayName: 'Даулеткалиев Ерлан Сагидулаевич',
    otherWarehouse: false
  });
  assert.equal(multi.autoSelected, false);
  assert.equal(multi.selectedOption, null);
  assert.equal(multi.visibleOptions.length, 2);

  const generalOnly = WarehouseSelectorLogic.resolveSelection({
    warehouseField: wField,
    engineerDisplayName: 'Воробьёва Ксения',
    otherWarehouse: false
  });
  assert.equal(generalOnly.usingGeneralFallback, true);
  assert.equal(generalOnly.visibleOptions.length, 12);

  const unlocked = WarehouseSelectorLogic.resolveSelection({
    warehouseField: wField,
    engineerDisplayName: 'Воробьёва Ксения',
    otherWarehouse: true
  });
  assert.equal(unlocked.visibleOptions.length, 22);

  const rawJson = {
    Task: {
      Id: 723028,
      Field101: 'CF217A; RM1-0001',
      Field102: 'УТ01; УТ02',
      Field103: '2; 1',
      Data: '<Data><field id="105">100</field></Data>'
    },
    TaskType: {
      Id: 12,
      TaskTypeFields: [
        { Id: 100, Name: 'ОТС', FieldTypeId: 5, TaskTypeComboBoxes: [] },
        { Id: 101, Name: 'Парт-номер (артикул)', FieldTypeId: 1 },
        { Id: 102, Name: 'УТ', FieldTypeId: 1 },
        { Id: 103, Name: 'Количество', FieldTypeId: 7 },
        { Id: 105, Name: 'Инженер ОТС', FieldTypeId: 5, TaskTypeComboBoxes: wField.options.map((o) => ({ Id: o.id, Name: o.name })) }
      ]
    }
  };
  const meta = resolveCustomFieldsMeta({
    typeId: 12,
    serviceId: 3,
    fieldDefs: parseTaskTypeFields(rawJson),
    fieldValues: extractCustomFieldValues(rawJson)
  });
  assert.equal(meta.warehouseField.id, 105);
  const parsedRows = parsePartRowsFromFields(meta);
  assert.equal(parsedRows.length, 2);
  assert.equal(parsedRows[1].partNumber, 'RM1-0001');

  const payload = buildCustomFieldsUpdatePayload({
    meta,
    partRows: parsedRows,
    warehouseOption: wField.options[0],
    includeWarehouse: true
  });
  assert.equal(payload.fieldValues.Field101, 'CF217A; RM1-0001');
  assert.equal(payload.fieldValues.Field103, '2\n1');
  assert.equal(payload.fieldValues.Field105, '100');

  const nowMs = new Date(2026, 11, 3, 12, 0, 0).getTime();
  assert.equal(isWithinLast30Days('2026-11-25T10:00:00', '', nowMs), true);
  assert.equal(isWithinLast30Days('2026-10-01T10:00:00', '', nowMs), false);
  assert.equal(thirtyDaysAgoIsoDate(nowMs).split('-').length, 3);

  assert.equal(resolveTabForFilter('CLOSED', 'WITHOUT_REPAIRED'), 'HAD_REPAIRED');
  assert.equal(resolveTabForFilter('REQUIRES_DOCUMENT', 'HAD_REPAIRED'), 'WITHOUT_REPAIRED');
  assert.equal(resolveTabForFilter('OBSERVER', 'WITHOUT_REPAIRED', 0, 3), 'HAD_REPAIRED');
});

test('2.7.0 rejected status separation, 6 switcher counts, and global search across all tabs', () => {
  assert.equal(isRejectedStatusName('Отклонена'), true);
  assert.equal(isRejectedStatusName('Отменена'), true);
  assert.equal(isRejectedStatusName('Закрыта'), false);

  const catalog = [
    { Id: 1, Name: 'В работе', IsFinal: false },
    { Id: 2, Name: 'Закрыта', IsFinal: true },
    { Id: 3, Name: 'Отклонена', IsFinal: true },
    { Id: 4, Name: 'Отменена', IsFinal: false }
  ];
  assert.deepEqual(findClosedStatusIds(catalog), [2]);
  assert.deepEqual(findRejectedStatusIds(catalog), [3, 4]);

  const buckets = {
    IN_WORK: [{ id: 10, name: 'Замена термопленки', statusName: 'В работе', serviceName: 'Ремонт', categories: '', creatorName: 'Иванов', descriptionPreview: '' }],
    COMPLETED: [{ id: 20, name: 'Принтер HP', statusName: 'Починил', serviceName: 'ТО', categories: '', creatorName: 'Петров', descriptionPreview: '' }],
    REQUIRES_DOCUMENT: [{ id: 30, name: 'Заявка Русклимат #511', statusName: 'Требуется документ', serviceName: 'МФУ', categories: '', creatorName: 'Сидоров', descriptionPreview: '' }],
    OBSERVER: [{ id: 40, name: 'Наблюдение МФУ', statusName: 'Доведена до СП', serviceName: 'МФУ', categories: '', creatorName: 'Козлов', descriptionPreview: '' }],
    CLOSED: [{ id: 50, name: 'Закрытый инцидент', statusName: 'Закрыта', serviceName: 'ТО', categories: '', creatorName: 'Орлов', descriptionPreview: '' }],
    REJECTED: [{ id: 60, name: 'Отклонённая заявка Русклимат', statusName: 'Отклонена', serviceName: 'МФУ', categories: '', creatorName: 'Никитин', descriptionPreview: '' }]
  };

  const idleRes = computeUnifiedTicketBucketsAndSearch({ buckets, selectedTab: 'IN_WORK', searchQuery: '' });
  assert.equal(idleRes.tabCounts.IN_WORK, 1);
  assert.equal(idleRes.tabCounts.REQUIRES_DOCUMENT, 1);
  assert.equal(idleRes.tabCounts.REJECTED, 1);
  assert.deepEqual(idleRes.visibleTickets.map((t) => t.id), [10]);

  const globalSearch = computeUnifiedTicketBucketsAndSearch({
    buckets,
    selectedTab: 'IN_WORK',
    searchQuery: 'русклимат',
    searchScopedToTab: false
  });
  assert.equal(globalSearch.totalSearchMatches, 2);
  assert.equal(globalSearch.tabCounts.REQUIRES_DOCUMENT, 1);
  assert.equal(globalSearch.tabCounts.REJECTED, 1);
  assert.equal(globalSearch.tabCounts.IN_WORK, 0);
  assert.deepEqual(globalSearch.visibleTickets.map((t) => t.id), [30, 60]);

  const scopedSearch = computeUnifiedTicketBucketsAndSearch({
    buckets,
    selectedTab: 'REJECTED',
    searchQuery: 'русклимат',
    searchScopedToTab: true
  });
  assert.deepEqual(scopedSearch.visibleTickets.map((t) => t.id), [60]);
});

test('2.9.0 detailed API error formatting and dual B/W + color counters', () => {
  const errText = formatDetailedApiError(
    500,
    JSON.stringify({
      Message: 'Произошла одна или несколько ошибок.',
      InnerException: { ExceptionMessage: 'Не заполнен обязательный параметр Инженер ОТС' },
      ModelState: { Field105: ['Ожидалось целое число'] }
    }),
    { stage: 'основное сохранение', sentKeys: ['StatusId', 'Field105'] }
  );
  assert.ok(errText.includes('HTTP 500'));
  assert.ok(errText.includes('Не заполнен обязательный параметр Инженер ОТС'));
  assert.ok(errText.includes('Field105: Ожидалось целое число'));
  assert.ok(!errText.includes('Произошла одна или несколько ошибок.'));

  const singleComment = buildSubmissionComment({ userComment: 'Готово', counterValue: '358' });
  assert.ok(singleComment.includes('Счётчик копий (АВР): 358'));

  const dualComment = buildSubmissionComment({
    userComment: 'Цветное МФУ',
    counterValue: '14250',
    colorCounterValue: '6300'
  });
  assert.ok(dualComment.includes('Счётчик копий (чёрно-белый): 14 250'));
  assert.ok(dualComment.includes('Счётчик копий (цветной): 6 300'));

  const meta = resolveCustomFieldsMeta({
    typeId: 12,
    serviceId: 3,
    fieldDefs: parseTaskTypeFields({
      TaskType: {
        TaskTypeFields: [
          { Id: 201, Name: 'Счётчик ч/б', FieldTypeId: 2 },
          { Id: 202, Name: 'Цветной счётчик', FieldTypeId: 2 },
          { Id: 105, Name: 'Инженер ОТС', FieldTypeId: 5, TaskTypeComboBoxes: [{ Id: 100, Name: 'Склад 1' }] }
        ]
      }
    }),
    fieldValues: {}
  });
  assert.equal(meta.bwCounterField?.id, 201);
  assert.equal(meta.colorCounterField?.id, 202);

  const payload = buildCustomFieldsUpdatePayload({
    meta,
    warehouseOption: { id: 100, name: 'Склад 1' },
    includeWarehouse: true,
    counterValue: '14 250',
    colorCounterValue: '6300'
  });
  assert.equal(payload.fieldValues.Field201, '14250');
  assert.equal(payload.fieldValues.Field202, '6300');
  assert.ok(payload.numericFieldKeys.includes('Field201'));
  assert.ok(payload.numericFieldKeys.includes('Field202'));
  assert.ok(payload.numericFieldKeys.includes('Field105'));
  assert.ok(payload.humanFallbackLines.some((l) => l.includes('Склад (Инженер ОТС): Склад 1')));
});

test('2.9.2 incomplete part rows require all 3 fields and block save', () => {
  const complete = { partNumber: 'Тестовый товар 1', ut: 'УТ111111', quantity: '17' };
  const missingQty = { partNumber: 'Тестовый товар 2', ut: 'УТ222222', quantity: '' };
  const zeroQty = { partNumber: 'Тестовый товар 3', ut: 'УТ333333', quantity: '0' };
  const blank = { partNumber: '', ut: '', quantity: '' };

  assert.equal(isPartRowComplete(complete), true);
  assert.equal(isPartRowIncomplete(complete), false);
  assert.equal(isPartRowComplete(missingQty), false);
  assert.equal(isPartRowIncomplete(missingQty), true);
  assert.equal(isPartRowComplete(zeroQty), false);
  assert.equal(isPartRowIncomplete(zeroQty), true);
  assert.equal(isPartRowBlank(blank), true);
  assert.equal(isPartRowIncomplete(blank), false);
  assert.equal(hasIncompletePartRows([complete, missingQty]), true);
  assert.equal(hasIncompletePartRows([complete, blank]), false);

  const blocked = TaskSaveValidator.evaluate({
    pendingPhotos: [{ documentType: 'AVR' }],
    existingAttachments: [],
    counterValue: '',
    hasChanges: true,
    skipTestListAndCounter: true,
    requireRepaired: true,
    isRepairedSelected: true,
    hasIncompletePartRows: true
  });
  assert.equal(blocked.isReadyToSave, false);
  assert.deepEqual(blocked.missingItems(), ['Товары (Парт-номер, УТ, Количество)']);

  const meta = resolveCustomFieldsMeta({
    typeId: 12,
    serviceId: 3,
    fieldDefs: parseTaskTypeFields({
      TaskType: {
        TaskTypeFields: [
          { Id: 101, Name: 'Парт-номер (артикул)', FieldTypeId: 1 },
          { Id: 102, Name: 'УТ', FieldTypeId: 1 },
          { Id: 103, Name: 'Количество', FieldTypeId: 7 }
        ]
      }
    }),
    fieldValues: {}
  });
  const payload = buildCustomFieldsUpdatePayload({
    meta,
    partRows: [complete, missingQty, zeroQty, blank],
    warehouseOption: null,
    includeWarehouse: false
  });
  assert.equal(payload.fieldValues.Field101, 'Тестовый товар 1');
  assert.equal(payload.fieldValues.Field102, 'УТ111111');
  assert.equal(payload.fieldValues.Field103, '17');
});

test('2.9.3 _buildItemsFromTasks handles active status without opts/statusName ReferenceError', () => {
  const prevStorage = globalThis.localStorage;
  const store = new Map([
    [
      'intra_pwa_repaired_history_user_42',
      JSON.stringify({ '664289|2026-12-04T10:00:00': true })
    ]
  ]);
  globalThis.localStorage = {
    getItem(k) {
      return store.has(k) ? store.get(k) : null;
    },
    setItem(k, v) {
      store.set(k, String(v));
    },
    removeItem(k) {
      store.delete(k);
    }
  };
  try {
    const repo = new IntraRepository();
    repo.session = { userId: 42 };
    repo.statusesById = new Map([
      [26, { Id: 26, Name: 'Доведена до СП' }],
      [17, { Id: 17, Name: 'Починил' }]
    ]);
    const items = repo._buildItemsFromTasks(
      [
        {
          Id: 664289,
          Name: 'Test',
          StatusId: 26,
          StatusName: 'Доведена до СП',
          Changed: '2026-12-04T10:00:00'
        }
      ],
      { applyAllowedStatusFilter: true, includeClosed: false }
    );
    assert.equal(items.length, 1);
    assert.equal(items[0].id, 664289);
    assert.equal(items[0].statusName, 'Доведена до СП');
    assert.equal(items[0].hasHadRepairedStatus, false);
  } finally {
    if (prevStorage === undefined) {
      delete globalThis.localStorage;
    } else {
      globalThis.localStorage = prevStorage;
    }
  }
});

test('2.9.4 _headers omits extra CORS headers and _request distinguishes timeout / CORS / TLS diagnostics', async () => {
  const repo = new IntraRepository();
  const hdrs = repo._headers('Basic dGVzdDp0ZXN0');
  assert.equal('Device-Name' in hdrs, false);
  assert.equal('Device-Version' in hdrs, false);
  assert.equal(hdrs.Accept, 'application/json');
  assert.equal(hdrs.Authorization, 'Basic dGVzdDp0ZXN0');

  assert.equal(resolveIntraBaseUrl(), 'https://intra.lantaservice.com');
  assert.equal(resolveTelemetryBaseUrl(), '');

  const prevFetch = globalThis.fetch;
  try {
    // 1. Timeout -> TIMEOUT_..., isVpnSuspected === false
    globalThis.fetch = async () => {
      const err = new Error('The operation was aborted due to timeout');
      err.name = 'AbortError';
      throw err;
    };
    await assert.rejects(
      () => repo._request('api/user?getcurrentuserinfo=true', { explicitAuth: 'Basic dGVzdDp0ZXN0', timeoutMs: 2000 }),
      (err) => {
        assert.match(err.diagnostic, /^TIMEOUT_26s \| api\/user/);
        assert.equal(err.isVpnSuspected, false);
        return true;
      }
    );

    // 2. Network TypeError on CORS API + no-cors probe succeeds -> CORS_BLOCKED, isVpnSuspected === false
    globalThis.fetch = async (url, opts) => {
      if (opts && opts.mode === 'no-cors') return { type: 'opaque', ok: false, status: 0 };
      throw new TypeError('Failed to fetch');
    };
    await assert.rejects(
      () => repo._request('api/user?getcurrentuserinfo=true', { explicitAuth: 'Basic dGVzdDp0ZXN0', timeoutMs: 1000 }),
      (err) => {
        assert.match(err.diagnostic, /^CORS_BLOCKED \|/);
        assert.equal(err.isVpnSuspected, false);
        return true;
      }
    );

    // 3. Network TypeError on CORS API + no-cors probe fails -> TLS_OR_NETWORK_BLOCKED, isVpnSuspected === true
    globalThis.fetch = async () => {
      throw new TypeError('Load failed');
    };
    await assert.rejects(
      () => repo._request('api/user?getcurrentuserinfo=true', { explicitAuth: 'Basic dGVzdDp0ZXN0', timeoutMs: 1000 }),
      (err) => {
        assert.match(err.diagnostic, /^TLS_OR_NETWORK_BLOCKED \|/);
        assert.equal(err.isVpnSuspected, true);
        return true;
      }
    );

    // 4. Dormant TelemetryClient on GitHub Pages does not invoke fetch
    let telemetryFetchCalls = 0;
    globalThis.fetch = async () => {
      telemetryFetchCalls += 1;
      return { ok: true };
    };
    const sent = await TelemetryClient.logEvent({
      eventType: 'LOGIN_ERROR',
      login: 'm.petukhov',
      message: 'test',
      details: { password: 'secret', authorization: 'Basic xxx', reason: 'timeout' }
    });
    assert.equal(sent, false);
    assert.equal(telemetryFetchCalls, 0);
  } finally {
    globalThis.fetch = prevFetch;
  }

  assert.equal(formatDateTimeDdMmYyyyHhMm(new Date(2026, 11, 8, 9, 5)), '08.12.2026 09:05');
  const sanitized = sanitizeTelemetryDetails({ password: '123', token: 'abc', authorization: 'Basic x', okField: 'ok' });
  assert.deepEqual(sanitized, { okField: 'ok' });
});

test('all PWA JS modules and service worker pass node --check syntax validation', () => {
  const pwaDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const jsFiles = fs.readdirSync(path.join(pwaDir, 'js'))
    .filter((f) => f.endsWith('.js'))
    .map((f) => path.join(pwaDir, 'js', f));
  jsFiles.push(path.join(pwaDir, 'sw.js'));
  for (const file of jsFiles) {
    execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  }
  assert.ok(jsFiles.length >= 10);
});
