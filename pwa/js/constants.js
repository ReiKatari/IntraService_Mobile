export const FIXED_BASE_URL = 'https://intra.lantaservice.com';
export const SERVER_HOST_DISPLAY = 'intra.lantaservice.com';
export const SERVER_GATEWAY_BASE_URL = '';
export const APP_VERSION = '2.9.4';
export const APP_BUILD = 38;

export function resolveIntraBaseUrl() {
  const configured = String(SERVER_GATEWAY_BASE_URL || '').trim().replace(/\/+$/, '');
  if (configured) return `${configured}/intra-api`;
  if (typeof window !== 'undefined' && window.location) {
    const host = String(window.location.hostname || '').toLowerCase();
    if (host && host !== 'localhost' && host !== '127.0.0.1' && !host.endsWith('.github.io')) {
      return `${window.location.origin}/intra-api`;
    }
  }
  return FIXED_BASE_URL;
}

export function resolveTelemetryBaseUrl() {
  const configured = String(SERVER_GATEWAY_BASE_URL || '').trim().replace(/\/+$/, '');
  if (configured) return configured;
  if (typeof window !== 'undefined' && window.location) {
    const host = String(window.location.hostname || '').toLowerCase();
    if (host && host !== 'localhost' && host !== '127.0.0.1' && !host.endsWith('.github.io')) {
      return window.location.origin;
    }
  }
  return '';
}

export const ALLOWED_LIST_STATUS_NAMES = [
  'доведена до сп',
  'направлен си',
  'в работе',
  'эскалация исполнителю'
];

export const DIRECT_REPAIRED_ELIGIBLE_STATUS_NAMES = [
  'доведена до сп',
  'направлен си',
  'в работе',
  'эскалация исполнителю',
  'требуется документ',
  'требуются документы'
];

export const REPAIRED_STATUS_NAME = 'Починил';
export const REPAIRED_STATUS_KEYWORD = 'починил';
export const LOCK_DURATION_MS = 5 * 60 * 1000;
export const AUTO_REFRESH_INTERVAL_MS = 60 * 1000;
export const MAX_APP_COMPLETED_REPAIRED = 300;
export const MAX_GEO_CACHE_ENTRIES = 80;

export const PHOTO_DOC_TYPES = {
  AVR: {
    key: 'AVR',
    shortTitle: 'АВР',
    fullTitle: 'Акт выполненных работ',
    description: 'Обязательно. Счётчик копий на бланке определяется автоматически',
    filePrefix: 'AVR',
    isRequired: true,
    captureButtonLabel: 'Снять АВР'
  },
  TEST_LIST: {
    key: 'TEST_LIST',
    shortTitle: 'Тест-лист',
    fullTitle: 'Тест-лист печати',
    description: 'Обязательно. Подтверждение качества печати после работ',
    filePrefix: 'TestList',
    isRequired: true,
    captureButtonLabel: 'Снять ТЛ'
  },
  CONFIG_LIST: {
    key: 'CONFIG_LIST',
    shortTitle: 'Лист конфигурации',
    fullTitle: 'Лист конфигурации',
    description: 'При необходимости. Сетевые и системные параметры устройства',
    filePrefix: 'ConfigList',
    isRequired: false,
    captureButtonLabel: 'Снять ЛК'
  }
};
