// Pure ES-module port of Android AvrCounterRecognizer & EquipmentScanner parsers.
// Zero DOM dependencies so node --test can validate directly.

export function normalizePrinterSerial(raw) {
  return String(raw || '')
    .trim()
    .replace(/\s+/g, '')
    .toUpperCase()
    .replace(/[OО]/g, '0');
}

export function toHomoglyphSkeleton(raw) {
  const map = {
    a: 'а', b: 'в', c: 'с', e: 'е', h: 'н', k: 'к', m: 'м', o: 'о', p: 'р',
    t: 'т', x: 'х', y: 'у', n: 'п', r: 'г', u: 'и', w: 'ш', l: 'л', d: 'д',
    '0': 'о', '1': 'и', '3': 'з', '4': 'ч', '6': 'б'
  };
  return String(raw || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/й/g, 'и')
    .split('')
    .map((ch) => map[ch] || ch)
    .join('');
}

export function toCyrillicLookalike(raw) {
  const map = {
    a: 'а', b: 'в', c: 'с', e: 'е', h: 'н', k: 'к', m: 'м', o: 'о', p: 'р',
    t: 'т', x: 'х', y: 'у', n: 'п', r: 'г', u: 'и', l: 'л', '0': 'о'
  };
  return String(raw || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .split('')
    .map((ch) => map[ch] || ch)
    .join('');
}

const PRIORITY_TOTAL_KEYWORD_REGEXES = [
  /всего\s+напечатано\s+страниц/,
  /всего\s+отпечатано/,
  /(?:всего|итого|обще[ем]?)\s+(?:количеств[оа]|числ[оа])?\s*(?:страниц|стр\.?|копий|отпечатков)/,
  /общ(?:ий|ее)\s+(?:счетчик|пробег)/,
  /счетчик\s+(?:всего|итого|общ)/,
  /total\s+pages\s+printed/,
  /total\s+impressions/,
  /total\s+billing\s+impressions/,
  /total\s+(?:prints|printed|pages|copies|count|usage)/,
  /life\s+count/,
  /engine\s+page\s+count/,
  /page\s+count(?:er)?/,
  /billing\s+meter/,
  /meter\s*1\b/,
  /total\s*1\b/
];

const STRICT_COUNTER_KEYWORD_REGEXES = [
  /счетчик/,
  /пробег/,
  /количество\s+копий/,
  /показани[яе]\s+счетчика/,
  /отпечатков/,
  /напечатано\s+страниц/,
  /meter\s+reading/,
  /print\s+count/,
  /copy\s+count/,
  /\bcounter\b/
];

const EXCLUDED_LINE_MARKERS = [
  'отсканир', 'сканер', 'апд', 'факс', 'замяти', 'ошибок', 'ошибка', 'duplex', 'двусторон',
  'dpi', 'мбайт', 'гбайт', 'кбайт', 'mb', 'gb', 'kb', 'версия', 'микропрог', 'тайм-аут',
  'резкость', 'контраст', 'лоток', 'формат бумаги', 'сеть', 'usb', 'ip', 'mac', 'инн', 'огрн',
  'бик', 'кпп', 'телефон', 'тел.', 'дата', 'договор', 'артикул', 'инв.', 'инвентар'
];

const SUBCOUNTER_EXCLUDE_MARKERS = [
  'сканер', 'отсканир', 'апд', 'факс', 'замяти', 'ошибок', 'дуплекс', 'duplex', 'scan', 'fax', 'adf', 'jam'
];

function stripNonCounterTokens(raw) {
  return String(raw || '')
    .replace(/\b\d{1,2}[./-]\d{1,2}[./-]\d{2,4}\b/g, ' ')
    .replace(/\b\d{1,2}:\d{2}(?::\d{2})?\b/g, ' ')
    .replace(/\b\d+\.\d+\b/g, ' ')
    .replace(/(?:№|#)\s*\d+/g, ' ')
    .replace(/\b[A-ZА-Я]{2,}[A-ZА-Я0-9-]*\d+[A-ZА-Я0-9-]*\b/gi, ' ');
}

function isValueOnlyLine(raw) {
  const s = String(raw || '').trim();
  if (!s) return false;
  const digits = (s.match(/\d/g) || []).length;
  const letters = (s.match(/[a-zа-яё]/gi) || []).length;
  return digits >= 1 && letters <= 3;
}

function extractTailIntegerAfterKeyword(line, keywordEndIdx) {
  const tail = stripNonCounterTokens(line.slice(Math.max(0, keywordEndIdx)));
  const matches = [...tail.matchAll(/(?:^|[^\d])(\d{1,3}(?:[\s.'\u00A0]\d{3})+|\d{1,8})(?!\d)/g)];
  for (const m of matches) {
    const clean = m[1].replace(/\D+/g, '');
    if (clean.length >= 1 && clean.length <= 8) return clean;
  }
  return null;
}

function matchRegexList(text, regexes) {
  for (const rx of regexes) {
    const m = rx.exec(text);
    if (m) return m;
  }
  return null;
}

function isTotalOrPrintedLine(text) {
  const skel = toHomoglyphSkeleton(text);
  return (
    skel.includes('всего') ||
    skel.includes('итого') ||
    skel.includes('напечатан') ||
    skel.includes('total') ||
    skel.includes('printed')
  );
}

function clusterSingleGroupRows(items) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const sorted = [...items].sort((a, b) => {
    const cyA = (a.top + a.bottom) / 2;
    const cyB = (b.top + b.bottom) / 2;
    return cyA - cyB || a.left - b.left;
  });

  const rows = [];
  for (const item of sorted) {
    const itemCy = (item.top + item.bottom) / 2;
    const itemH = Math.max(8, item.bottom - item.top);
    let placed = false;
    for (const row of rows) {
      const refH = Math.max(8, row.avgH);
      if (Math.abs(itemCy - row.centerY) <= Math.max(4, refH * 0.42)) {
        row.items.push(item);
        row.centerY = row.items.reduce((s, it) => s + (it.top + it.bottom) / 2, 0) / row.items.length;
        row.avgH = row.items.reduce((s, it) => s + Math.max(8, it.bottom - it.top), 0) / row.items.length;
        placed = true;
        break;
      }
    }
    if (!placed) {
      rows.push({
        items: [item],
        centerY: itemCy,
        avgH: itemH
      });
    }
  }

  return rows
    .map((row) => {
      row.items.sort((a, b) => a.left - b.left);
      const top = Math.min(...row.items.map((it) => it.top));
      const bottom = Math.max(...row.items.map((it) => it.bottom));
      return {
        text: row.items.map((it) => it.text.trim()).join(' ').replace(/\s+/g, ' ').trim(),
        top,
        bottom
      };
    })
    .filter((r) => r.text.length > 0);
}

const PURE_TABULAR_VALUE_REGEX = /^=?\s*(?:\d{1,3}(?:[\s.,']\d{3})+|\d{1,8})\s*$/;

function alignTabularColumnRows(colItems) {
  const baseRows = clusterSingleGroupRows(colItems).map((r) => r.text);
  if (!Array.isArray(colItems) || colItems.length < 6) return baseRows;

  const colMinX = Math.min(...colItems.map((b) => b.left));
  const colMaxX = Math.max(...colItems.map((b) => b.right));
  const colW = Math.max(1, colMaxX - colMinX);
  if (colW < 80) return baseRows;

  const splitX = colMinX + colW * 0.52;
  const valueBoxes = colItems
    .filter((b) => b.left >= splitX && PURE_TABULAR_VALUE_REGEX.test(String(b.text || '').trim()))
    .sort((a, b) => ((a.top + a.bottom) - (b.top + b.bottom)));
  if (valueBoxes.length < 3) return baseRows;

  const valueSet = new Set(valueBoxes);
  const labelItems = colItems.filter((b) => !valueSet.has(b));
  const labelRows = clusterSingleGroupRows(labelItems).filter(
    (r) => !PURE_TABULAR_VALUE_REGEX.test(r.text.trim())
  );
  if (labelRows.length < 3) return baseRows;

  const ys = valueBoxes.map((b) => (b.top + b.bottom) / 2);
  const diffs = [];
  for (let i = 1; i < ys.length; i += 1) {
    const dy = ys[i] - ys[i - 1];
    if (dy >= 6 && dy <= 60) diffs.push(dy);
  }
  diffs.sort((a, b) => a - b);
  const pitchY = diffs.length > 0 ? diffs[Math.floor(diffs.length / 2)] : 22;

  const buildPairs = (shiftY) => {
    const pairs = [];
    let vStart = 0;
    let score = 0;
    const maxDist = pitchY * 0.45;

    for (const lRow of labelRows) {
      const lCy = (lRow.top + lRow.bottom) / 2;
      let bestJ = -1;
      let bestErr = Infinity;
      for (let j = vStart; j < valueBoxes.length; j += 1) {
        const vCy = (valueBoxes[j].top + valueBoxes[j].bottom) / 2 + shiftY;
        const err = Math.abs(lCy - vCy);
        if (err <= maxDist && err < bestErr) {
          bestErr = err;
          bestJ = j;
        } else if (vCy > lCy + maxDist) {
          break;
        }
      }
      if (bestJ >= 0) {
        pairs.push([lRow, valueBoxes[bestJ]]);
        score += 10 - (bestErr / Math.max(1, pitchY)) * 4;
        vStart = bestJ + 1;
      }
    }

    if (pairs.length >= 3) {
      const firstIdx = labelRows.indexOf(pairs[0][0]);
      const lastIdx = labelRows.indexOf(pairs[pairs.length - 1][0]);
      const expected = Math.max(1, lastIdx - firstIdx + 1);
      score -= (expected - pairs.length) * 5;
      score -= Math.max(0, valueBoxes.length - pairs.length) * 6;
      const syntheticLines = pairs.map(([l, v]) => `${l.text} ${v.text.trim()}`);
      const res = extractCounterFromLines(syntheticLines);
      if (res && res.confidence === 'HIGH') {
        score += 6;
      } else if (pairs.some(([l]) => isTotalOrPrintedLine(l.text))) {
        score -= 25;
      }
    }
    return { score, pairs };
  };

  const maxShift = Math.min(24, pitchY * 0.9);
  let bestScore = -Infinity;
  let bestPairs = [];
  let bestShift = 0;
  for (let s = -maxShift; s <= maxShift + 0.1; s += 2) {
    const { score, pairs } = buildPairs(s);
    if (score > bestScore) {
      bestScore = score;
      bestPairs = pairs;
      bestShift = s;
    }
  }

  const zero = buildPairs(0);
  if (Math.abs(bestShift) < 2 && zero.pairs.length >= bestPairs.length) return baseRows;
  if (bestPairs.length < 3 || bestScore <= zero.score + 1.5) return baseRows;

  const pairedMap = new Map(bestPairs.map(([l, v]) => [l, v]));
  return labelRows.map((lRow) => {
    const vBox = pairedMap.get(lRow);
    return vBox ? `${lRow.text} ${vBox.text.trim()}` : lRow.text;
  });
}

export function clusterBoxesIntoRows(boxes) {
  if (!Array.isArray(boxes) || boxes.length === 0) return [];
  const valid = boxes.filter((b) => b && String(b.text || '').trim().length > 0);
  if (valid.length === 0) return [];

  const minX = Math.min(...valid.map((b) => b.left));
  const maxX = Math.max(...valid.map((b) => b.right));
  const spanW = maxX - minX;
  const avgW = valid.reduce((acc, b) => acc + Math.max(1, b.right - b.left), 0) / valid.length;

  let columnLines = [];
  if (spanW >= 180 && avgW <= spanW * 0.54) {
    const gutterStart = minX + spanW * 0.34;
    const gutterEnd = minX + spanW * 0.66;
    let bestSplit = null;
    let bestScore = -1;
    for (let x = gutterStart; x <= gutterEnd; x += 4) {
      const crossing = valid.filter((b) => b.left < x && b.right > x).length;
      if (crossing === 0) {
        const leftItems = valid.filter((b) => b.right <= x);
        const rightItems = valid.filter((b) => b.left >= x);
        // Only treat as 2-column report if BOTH sides contain multi-word text labels (not just '= N' values)
        const leftHasText = leftItems.some((b) => /[a-zа-яё]{3,}/i.test(b.text));
        const rightHasText = rightItems.some((b) => /[a-zа-яё]{3,}/i.test(b.text));
        if (leftHasText && rightHasText) {
          const score = Math.min(leftItems.length, rightItems.length);
          if (score > bestScore) {
            bestScore = score;
            bestSplit = x;
          }
        }
      }
    }
    if (bestSplit != null && bestScore >= 2) {
      columnLines = [
        ...alignTabularColumnRows(valid.filter((b) => b.right <= bestSplit)),
        ...alignTabularColumnRows(valid.filter((b) => b.left >= bestSplit))
      ];
    }
  }

  const alignedFull = alignTabularColumnRows(valid);
  if (columnLines.length > 0) {
    const colCounter = extractCounterFromLines(columnLines);
    if (colCounter && colCounter.confidence === 'HIGH') {
      return columnLines;
    }
  }
  return alignedFull;
}

function findAdjacentPrintedSubCounterMax(lines, targetIndex) {
  let maxSub = 0;
  const from = Math.max(0, targetIndex - 3);
  const to = Math.min(lines.length - 1, targetIndex + 3);
  for (let i = from; i <= to; i += 1) {
    if (i === targetIndex) continue;
    const line = lines[i];
    const skel = toHomoglyphSkeleton(line);
    if (SUBCOUNTER_EXCLUDE_MARKERS.some((mk) => skel.includes(mk))) continue;
    if (
      skel.includes('отпечатано') ||
      skel.includes('напечатано') ||
      skel.includes('с копии') ||
      skel.includes('printed') ||
      skel.includes('copy print') ||
      skel.includes('print count')
    ) {
      const m = line.match(/(\d{1,3}(?:[\s.'\u00A0]\d{3})+|\d{1,8})\s*$/);
      if (m) {
        const n = Number(m[1].replace(/\D+/g, ''));
        if (Number.isFinite(n) && n > maxSub) maxSub = n;
      }
    }
  }
  return maxSub;
}

export function extractCounterFromLines(lines) {
  if (!Array.isArray(lines) || lines.length === 0) return null;

  const evaluatePass = (regexes, checkExcluded) => {
    for (let i = 0; i < lines.length; i += 1) {
      const line = String(lines[i] || '').trim();
      if (!line) continue;
      const skel = toHomoglyphSkeleton(line);
      if (checkExcluded && EXCLUDED_LINE_MARKERS.some((m) => skel.includes(m))) continue;

      const match = matchRegexList(skel, regexes);
      if (!match) continue;

      let candidate = extractTailIntegerAfterKeyword(line, match.index + match[0].length);
      if (!candidate && i + 1 < lines.length && isValueOnlyLine(lines[i + 1])) {
        candidate = extractTailIntegerAfterKeyword(lines[i + 1], 0);
      }
      if (!candidate) continue;

      if (isTotalOrPrintedLine(line)) {
        const maxSub = findAdjacentPrintedSubCounterMax(lines, i);
        if (maxSub > 0 && Number(candidate) < maxSub) {
          continue;
        }
      }
      return {
        value: candidate,
        matchedLine: line,
        confidence: checkExcluded ? 'MEDIUM' : 'HIGH'
      };
    }
    return null;
  };

  return (
    evaluatePass(PRIORITY_TOTAL_KEYWORD_REGEXES, false) ||
    evaluatePass(STRICT_COUNTER_KEYWORD_REGEXES, true)
  );
}

// ---------- Equipment / Serial Number Parser ----------

const SERIAL_LABEL_REGEX = /(?:serial\s*(?:no\.?|number|#)?|engine\s*serial|machine\s*serial|device\s*serial|printer\s*serial|product\s*serial|ser\.?\s*no\.?|\bs\/n\b|\bsn\b|серийн[а-яa-z]*\s*номер(?:\s*(?:продукта|изделия|аппарата|принтера|устройства|мфу|машины))?|сер\.?\s*№|заводск[а-яa-z]*\s*номер|зав\.?\s*№|номер\s*(?:аппарата|устройства))\s*[:=#-]?\s*([A-Z0-9-]{5,24})/i;
const CYR_SERIAL_LABEL_REGEX = /се[рг][а-яa-z0-9]{2,9}\s*н[а-яa-z]{2,5}(?:\s+[а-яa-z]{4,10})?\s*[:=#-]?\s*([a-z0-9-]{5,24})/i;
const KNOWN_PRINTER_SERIAL_REGEX = /^(?:CN|JP|VN|PH|MX|BR|US|SG|TH|MY|CZ|HU|TW|VR|L5|Q7|Z9|E7)[A-Z0-9]{8,13}$/;
const STANDALONE_SERIAL_REGEX = /^(?:(?=.*[A-Z])(?=.*\d)[A-Z0-9-]{8,24}|\d{10,18})$/;

export function isNonSerialLabelCode(rawToken, fullLine = '') {
  const token = normalizePrinterSerial(rawToken);
  const lineLower = String(fullLine || '').toLowerCase();
  if (!token || token.length < 5) return true;
  if (/^https?:|^www\.|\.com$|\.ru$/i.test(token)) return true;
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(rawToken.trim())) return true;
  if (/^[0-9A-F]{2}(?::[0-9A-F]{2}){5}$/i.test(rawToken.trim())) return true;
  if (/^\d{2}[A-Z]\d{4}-\d{3}$/.test(token)) return true; // OEM revision code e.g. 36S2890-004
  if (/^[A-Z0-9]+-0\d{2}$/.test(token)) return true;
  if (/^(?:DA|BOISB|RMN|REV|FRU|PN|P\/N)\d*/i.test(token) && token.length <= 12) return true;
  if (/^\d{3}-\d{3}V$/i.test(token) || /\b(?:220-240V|100-127V|50\/60HZ)\b/i.test(fullLine)) return true;
  if (/(?:\bp\/n\b|\bfru\b|\brev\b|\brmn\b|imda|regulatory|voltage|rating|артикул|версия|микропрог)/i.test(lineLower)) {
    return true;
  }
  return false;
}

export function extractSerialFromLines(lines, barcodes = []) {
  const isReasonableSerial = (s) => {
    if (!s || s.length < 6 || s.length > 24) return false;
    if (/^\d{8}$/.test(s) && Number(s) >= 19900101 && Number(s) <= 20991231) return false; // YYYYMMDD
    return /[A-Z]/.test(s) && /\d/.test(s) || s.length >= 10;
  };

  // 1. Explicit labeled serial in single line or 2-line pair
  for (let i = 0; i < lines.length; i += 1) {
    const line = String(lines[i] || '').trim();
    if (!line) continue;
    let m = SERIAL_LABEL_REGEX.exec(line);
    if (!m) {
      const cyr = toCyrillicLookalike(line);
      m = CYR_SERIAL_LABEL_REGEX.exec(cyr);
    }
    if (m && m[1]) {
      const normalized = normalizePrinterSerial(m[1]);
      if (isReasonableSerial(normalized) && !isNonSerialLabelCode(normalized, line)) {
        return { serialNumber: normalized, source: 'OCR_LABELED', matchedLine: line };
      }
    }
    if (/(?:s\/n|серийн[а-яa-z]*\s*номер(?:\s*продукта)?|serial\s*number)\s*[:=#-]?\s*$/i.test(line) && i + 1 < lines.length) {
      const nextToken = normalizePrinterSerial(lines[i + 1]);
      if (isReasonableSerial(nextToken) && !isNonSerialLabelCode(nextToken, lines[i + 1])) {
        return { serialNumber: nextToken, source: 'OCR_NEXT_LINE', matchedLine: `${line} ${lines[i + 1]}` };
      }
    }
  }

  // 2. Barcode candidates
  for (const bc of barcodes) {
    const norm = normalizePrinterSerial(bc);
    if (STANDALONE_SERIAL_REGEX.test(norm) && !isNonSerialLabelCode(norm, String(bc))) {
      return { serialNumber: norm, source: 'BARCODE', matchedLine: String(bc) };
    }
  }

  // 3. Config-sheet fallback: known vendor S/N prefix (e.g., CNG9D4V0G3)
  const isConfigDoc = lines.some((l) => /конфигурац|самопроверк|configuration|status\s+page|серийный\s+номер/i.test(String(l)));
  if (isConfigDoc) {
    for (const line of lines) {
      if (/(?:форматер|formatter|версия|firmware|дата|date|ip|mac)/i.test(line)) continue;
      const tokens = String(line).split(/[\s,;=()]+/);
      for (const t of tokens) {
        const norm = normalizePrinterSerial(t);
        const letters = (norm.match(/[A-Z]/g) || []).length;
        const digits = (norm.match(/\d/g) || []).length;
        if (KNOWN_PRINTER_SERIAL_REGEX.test(norm) && letters >= 3 && digits >= 3) {
          return { serialNumber: norm, source: 'CONFIG_PREFIX', matchedLine: line };
        }
      }
    }
  }

  return null;
}
