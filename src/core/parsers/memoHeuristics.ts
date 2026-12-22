export interface ParsedMemoItem {
  name: string;
  size?: string;
  qty: number;
  unit: string;
  recipient?: string;
  article?: string;
  confidence: number; // 0..100
  note?: string;
}

export interface ParsedPagePreview {
  pageNumber: number;
  rotation: number;
  imageDataUrl?: string;
  rawText: string;
  mode: 'digital' | 'ocr' | 'docx';
}

export interface ParsedMemoResult {
  fileName: string;
  sourceType: 'pdf_digital' | 'pdf_scan' | 'docx';
  memoNumber: string;
  memoDate?: string; // YYYY-MM-DD
  incomingNo?: string;
  department: string;
  author?: string;
  items: ParsedMemoItem[];
  anomalies: string[];
  pages: ParsedPagePreview[];
}

function ruDateToIso(dayStr: string, monthStr: string, yearStr: string): string | undefined {
  const day = Number(dayStr);
  const month = Number(monthStr);
  let year = Number(yearStr);
  if (year < 100) year += 2000;
  if (year >= 2020 && year <= 2100 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
    return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  }
  return undefined;
}

export function normalizeLatinLookalikes(text: string): string {
  // Fix common DOCX/OCR mixups in sizes like Cyrillic "ХL" -> "XL"
  return text
    .replace(/(\d*)ХL/g, '$1XL')
    .replace(/(\d*)хL/g, '$1XL')
    .replace(/\u00A0/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export function normalizeUnit(raw: string): string {
  const s = raw.toLowerCase().replace(/\./g, '').trim();
  if (s.startsWith('пар')) return 'пар';
  if (s.startsWith('компл')) return 'компл.';
  if (s.startsWith('уп')) return 'уп.';
  if (s === 'мл' || s.startsWith('мл')) return 'мл';
  return 'шт.';
}

export function extractMemoHeader(fullText: string): {
  memoNumber: string;
  memoDate?: string;
  incomingNo?: string;
  department: string;
  author?: string;
  anomalies: string[];
} {
  const clean = fullText.replace(/\u00A0/g, ' ');
  const anomalies: string[] = [];

  // Detect suspicious 5-digit years like "22027"
  const badYear = /\b(2\d{4})\b/.exec(clean);
  if (badYear) {
    anomalies.push(`В тексте обнаружена возможная опечатка года: «${badYear[1]}».`);
  }

  // Memo number (e.g. СЗ100-01-462, СЗ008.2-01-331, СЗ100-)
  let memoNumber = '';
  const numMatches = [...clean.matchAll(/№\s*([А-ЯЁA-Z][А-ЯЁа-яёA-Za-z]{0,3}[\d.\s-]+(?:\d|(?=\s|$)))/g)];
  if (numMatches.length > 0) {
    const rawNum = numMatches[0][1].replace(/\s+/g, '').replace(/[—–]/g, '-');
    memoNumber = rawNum.replace(/-(?!\d).*$/, '-');
    if (memoNumber.endsWith('-')) {
      anomalies.push(`В документе не дописан номер после «${memoNumber}» — присвоено «${memoNumber}б/н».`);
      memoNumber = `${memoNumber}б/н`;
    }
  }
  if (!memoNumber) {
    const fallbackNum = /([А-ЯЁA-Z][А-ЯЁа-яёA-Za-z]{0,3}\d+(?:\.\d+)?-\d+-\d+)/.exec(clean);
    if (fallbackNum) memoNumber = fallbackNum[1];
  }
  if (!memoNumber) {
    memoNumber = 'б/н';
    anomalies.push('Не удалось автоматически распознать номер СЗ — проверьте вручную.');
  }

  // Check discrepancy if footer/header has two different memo numbers
  const allNums = new Set(
    [...clean.matchAll(/[А-ЯЁA-Z][А-ЯЁа-яёA-Za-z]{0,3}\d+(?:\.\d+)?-\d{2}-\d+/g)].map((m) => m[0].toLowerCase()),
  );
  if (allNums.size > 1) {
    anomalies.push(`В документе найдены разные номера СЗ: ${[...allNums].join(', ')} — проверьте правильный.`);
  }

  // Memo date
  let memoDate: string | undefined;
  const dateMatch = /(\d{1,2})\s*\.\s*(\d{1,2})\s*\.\s*(20\d{2})/.exec(clean);
  if (dateMatch) {
    memoDate = ruDateToIso(dateMatch[1], dateMatch[2], dateMatch[3]);
  }

  // Incoming registration stamp
  let incomingNo: string | undefined;
  const incMatch = /Вх\.?\s*№?\s*([А-ЯЁA-Z][А-ЯЁа-яёA-Za-z]{0,3}[\d.-]+)\s*(?:от\s*(\d{1,2}\.\d{1,2}\.20\d{2}))?/i.exec(clean);
  if (incMatch) {
    incomingNo = incMatch[2] ? `${incMatch[1]} от ${incMatch[2]}` : incMatch[1];
  }

  // Department
  let department = '';
  const deptAuthor = /Автор:[^,\n]*,\s*[^,\n]*,\s*([^\n]+?\(\d+(?:\.\d+)?\))/i.exec(clean);
  const cehMatch = /(Цех\s*№\s*\d+|Бухгалтерия|[А-ЯЁ]{2,6}\s*\(\d+(?:\.\d+)?\)|отдел\s+производственной\s+безопасности)/i.exec(clean);
  if (cehMatch) {
    department = cehMatch[1].replace(/\s+/g, ' ').trim();
    if (/отдел производственной безопасности/i.test(department)) department = 'ОПБ';
  } else if (deptAuthor) {
    department = deptAuthor[1].replace(/\s+/g, ' ').trim();
  }

  // Author
  const authorMatch = /Автор:\s*([^\n,]+)/i.exec(clean);
  const author = authorMatch ? authorMatch[1].trim() : undefined;

  return { memoNumber, memoDate, incomingNo, department, author, anomalies };
}

/**
 * Parses Template A («Таблица 1 — Перечень спецодежды»):
 * columns = [№, Наименование, Размер, Количество]
 */
export function parseRowsTemplateTable1(rows: string[][], confidence = 96): ParsedMemoItem[] {
  const items: ParsedMemoItem[] = [];
  let lastName = '';

  for (const rawRow of rows) {
    const cells = rawRow.map((c) => normalizeLatinLookalikes(c));
    if (cells.length < 3) continue;
    // Skip header / column numbering rows
    if (/наименование/i.test(cells.join(' ')) || (cells[0] === '1' && cells[1] === '2')) continue;

    // Handle 4-col [no, name, size, qty] or 3-col [name, size, qty]
    let name = '';
    let size = '';
    let qtyCell = '';
    if (cells.length >= 4) {
      name = cells[1];
      size = cells[2];
      qtyCell = cells[3];
    } else {
      name = cells[0];
      size = cells[1];
      qtyCell = cells[2];
    }

    if (name && name.length >= 2) lastName = name;
    const effectiveName = name || lastName;
    if (!effectiveName) continue;

    // Split multi-line size/qty cells (like DOCX merged table cells: "L XL 2XL 3XL" / "20шт. 20шт. 15шт. 10шт.")
    const qtyPairs = [...qtyCell.matchAll(/(\d+(?:[.,]\d+)?)\s*(шт\.?|пар[ыа]?|компл\.?|уп\.?|мл)?/gi)];
    if (qtyPairs.length > 1) {
      const sizeTokens = size.split(/\s+/).filter(Boolean);
      qtyPairs.forEach((m, idx) => {
        items.push({
          name: effectiveName,
          size: sizeTokens[idx] || undefined,
          qty: Number(m[1].replace(',', '.')),
          unit: normalizeUnit(m[2] || 'шт.'),
          confidence,
        });
      });
    } else if (qtyPairs.length === 1) {
      const m = qtyPairs[0];
      items.push({
        name: effectiveName,
        size: size || undefined,
        qty: Number(m[1].replace(',', '.')),
        unit: normalizeUnit(m[2] || 'шт.'),
        confidence,
      });
    }
  }

  return items;
}

/**
 * Parses Template B («Именная заявка», 8-9 cols) and Template C («Сводная размерная матрица», 13 cols).
 */
export function parseMatrixOrNamedRows(rows: string[][], confidence = 90): ParsedMemoItem[] {
  const items: ParsedMemoItem[] = [];
  if (rows.length === 0) return items;

  const joinedHeader = rows.slice(0, 4).map((r) => r.join(' ')).join(' ').toLowerCase();

  // Template C: Swodnaya matrix with sizes across columns 3..12
  if (joinedHeader.includes('размеры специальной') || joinedHeader.includes('всего')) {
    let sizeHeaders: string[] = [];
    let currentCategory = '';
    for (const r of rows) {
      const cells = r.map(normalizeLatinLookalikes);
      const line = cells.join(' ');
      if (cells.length >= 8 && /\d{2,3}\s*\/\s*\d{2,3}|\b3[6-9]\b/.test(line)) {
        sizeHeaders = cells;
        if (/мужск|женск|обувь/i.test(cells[1] || '')) currentCategory = cells[1];
        continue;
      }
      if (!sizeHeaders.length || /итого/i.test(line)) continue;
      const name = cells[1];
      if (!name || name.length < 3) continue;
      for (let c = 2; c < Math.min(cells.length - 1, sizeHeaders.length); c++) {
        const num = Number((cells[c] || '').replace(',', '.'));
        if (Number.isFinite(num) && num > 0) {
          const isShoe = /обувь|ботинк|сапог|сабо|полуботинк/i.test(`${currentCategory} ${name}`);
          items.push({
            name,
            size: sizeHeaders[c] || undefined,
            qty: num,
            unit: isShoe ? 'пар' : 'шт.',
            confidence,
          });
        }
      }
    }
    return items;
  }

  // Template B: Named employee request (8-9 cols)
  let lastRecipient = '';
  for (const r of rows) {
    const cells = r.map(normalizeLatinLookalikes);
    if (cells.length < 6) continue;
    if (/наименование/i.test(cells.join(' '))) continue;
    const recipient = cells[2] && cells[2] !== '-' ? cells[2] : lastRecipient;
    if (cells[2] && cells[2] !== '-') lastRecipient = cells[2];
    const name = cells[3];
    const article = cells[4] || undefined;
    const size = cells[5] || undefined;
    const qtyRaw = cells[6] || '';
    const m = /(\d+(?:[.,]\d+)?)\s*(шт\.?|пар[ыа]?|компл\.?|уп\.?|мл)?/i.exec(qtyRaw);
    if (name && m) {
      items.push({
        name,
        recipient: recipient || undefined,
        article,
        size,
        qty: Number(m[1].replace(',', '.')),
        unit: normalizeUnit(m[2] || 'шт.'),
        confidence,
      });
    }
  }
  return items;
}

const SUMMARY_MARKER_RE =
  /сводн(?:ая|ый|ое|ую)\s+(?:таблиц|перечен|ведомост|потребност|заявк)|итогов(?:ая|ый)\s+(?:таблиц|перечен|потребност)|итого\s+к\s+закупке|размеры\s+специальной/i;

const PROSE_SKIP_RE =
  /^(?:автор|дата|служебная|начальнику|директору|согласовано|утверждаю|таблица|итого\b|всего\b|приложение|тел\.|вх\.?\s*№|сз\s*№|уважаем|с\s+уважением|исполнитель|подпись)/i;

const PROSE_PREFIX_RE =
  /^(?:прошу\s+(?:приобрести|закупить|выделить|заказать|согласовать\s+закупку)|необходимо\s+(?:приобрести|закупить)|требуется\s+(?:приобрести|закупить)|потребность)\s*[:—-]?\s*/i;

const UNIT_PATTERN = '(шт\\.?|пар[ыа]?|компл\\.?|уп\\.?|упак\\.?|мл|наб\\.?|комп\\.?)';

function cleanBorderNoise(raw: string): string {
  return normalizeLatinLookalikes(raw.replace(/[\[\]|•▪●–—]+/g, (m) => (m === '–' || m === '—' ? ' — ' : ' ')));
}

function parseSingleFreeformClause(clause: string, baseConfidence: number): ParsedMemoItem | null {
  let line = clause
    .replace(/^[-*•▪●]+\s*/, '')
    .replace(/^\d{1,3}[.)]\s*/, '')
    .replace(PROSE_PREFIX_RE, '')
    .replace(/[:;,.]+$/, '')
    .trim();

  if (line.length < 5 || PROSE_SKIP_RE.test(line)) return null;

  // Pattern 1: "... в количестве 20 пар"
  const qtyKwMatch = new RegExp(
    `^(.+?)\\s+(?:в\\s+количестве|кол-во\\.?|количество)\\s*[:—-]?\\s*(\\d+(?:[.,]\\d+)?)\\s*${UNIT_PATTERN}?\\.?$`,
    'i',
  ).exec(line);
  if (qtyKwMatch) {
    let namePart = qtyKwMatch[1].replace(/[—–\-,\s]+$/, '').trim();
    let size: string | undefined;
    const sizeExtract = /\(?\s*(?:р\.?|разм\.?|размер)\s*([^)]+?)\s*\)?$/i.exec(namePart);
    if (sizeExtract) {
      size = sizeExtract[1].replace(/\s+/g, '');
      namePart = namePart.slice(0, sizeExtract.index).replace(/[,\s]+$/, '').trim();
    }
    if (namePart.length >= 3 && !/^\d+$/.test(namePart)) {
      return {
        name: namePart,
        size,
        qty: Number(qtyKwMatch[2].replace(',', '.')),
        unit: normalizeUnit(qtyKwMatch[3] || 'шт.'),
        confidence: baseConfidence,
      };
    }
  }

  // Pattern 2: "Наименование (р. 48-50/170-176) — 17 шт." or "Наименование, р. 9, 20 пар"
  const dashOrCommaMatch = new RegExp(
    `^(.+?)(?:\\s+[—–-]\\s+|,\\s+|\\s+)(\\d+(?:[.,]\\d+)?)\\s*${UNIT_PATTERN}\\.?$`,
    'i',
  ).exec(line);
  if (dashOrCommaMatch) {
    let namePart = dashOrCommaMatch[1].replace(/[—–\-,\s]+$/, '').trim();
    let size: string | undefined;

    // Parenthesized size anywhere near end: "(р. 48-50/170-176)", "(р. XL)", "(9)"
    const parenSize = /\(\s*(?:р\.?|разм\.?|размер)?\s*(\d{1,2}(?:-\d{2})?(?:\s*[/]\s*\d{3}-\d{3})?|[23]?XS|[23]?XL|[SML])\s*\)\s*$/i.exec(
      namePart,
    );
    if (parenSize) {
      size = parenSize[1].replace(/\s+/g, '').toUpperCase();
      namePart = namePart.slice(0, parenSize.index).replace(/[,\s]+$/, '').trim();
    } else {
      const inlineSize = /(?:,|\s)+(?:р\.?|разм\.?|размер)\s*(\d{1,2}(?:-\d{2})?(?:\/\d{3}-\d{3})?|[23]?XS|[23]?XL|[SML])$/i.exec(
        namePart,
      );
      if (inlineSize) {
        size = inlineSize[1].replace(/\s+/g, '').toUpperCase();
        namePart = namePart.slice(0, inlineSize.index).replace(/[,\s]+$/, '').trim();
      } else {
        const bareTailSize = /\s+(\d{2}-\d{2}\/\d{3}-\d{3}|[23]?XL|[SML])$/i.exec(namePart);
        if (bareTailSize) {
          size = bareTailSize[1].replace(/\s+/g, '').toUpperCase();
          namePart = namePart.slice(0, bareTailSize.index).replace(/[,\s]+$/, '').trim();
        }
      }
    }

    if (namePart.length >= 3 && !/^\d+$/.test(namePart) && !PROSE_SKIP_RE.test(namePart)) {
      return {
        name: namePart,
        size,
        qty: Number(dashOrCommaMatch[2].replace(',', '.')),
        unit: normalizeUnit(dashOrCommaMatch[3]),
        confidence: baseConfidence,
      };
    }
  }

  return null;
}

/**
 * Detects OCR size-matrix summary tables (header line with 3+ size tokens like
 * `44-46 48-50 52-54 Всего` or `38 39 40 41 42 Итого`) and expands subsequent
 * item rows (`Название 2 5 3 1 11`) into individual sized items.
 */
function parseOcrSizeMatrix(lines: string[], baseConfidence: number): ParsedMemoItem[] {
  const items: ParsedMemoItem[] = [];
  const sizeTokRe = /^(?:\d{2}-\d{2}(?:\/\d{3}-\d{3})?|\d{2}\/\d{3}-\d{3}|3[5-9]|4[0-8]|[23]?XL|[SML])$/i;
  let sizeHeaders: string[] = [];

  for (const raw of lines) {
    const line = cleanBorderNoise(raw);
    if (!line || line.length < 4) continue;
    const tokens = line.split(/\s+/).filter(Boolean);

    // Check if this line is a size header row (>= 3 size tokens)
    const sizeHits = tokens.filter((t) => sizeTokRe.test(t));
    if (sizeHits.length >= 3 && !/^\d+\s+[А-ЯЁа-яё]{4,}/.test(line)) {
      sizeHeaders = sizeHits.map((t) => t.toUpperCase());
      continue;
    }

    if (sizeHeaders.length < 3) continue;
    if (/^(?:итого|всего|подпись|согласовано)/i.test(line)) continue;

    // Extract leading item name and trailing integer counts
    const rowMatch = /^(.+?)\s+((?:\d+\s+){2,}\d+)$/.exec(line.replace(/^\d{1,3}[.)]?\s+/, ''));
    if (!rowMatch) continue;
    const name = rowMatch[1].replace(/[—–\-,\s]+$/, '').trim();
    if (name.length < 3 || !/[А-Яа-яЁё]{3,}/.test(name)) continue;

    const nums = rowMatch[2].trim().split(/\s+/).map(Number);
    // If there is a trailing total column equal to the sum of the first N columns, exclude it
    const hasTotalCol = nums.length === sizeHeaders.length + 1;
    const usableCount = hasTotalCol ? sizeHeaders.length : Math.min(nums.length, sizeHeaders.length);
    const isShoe = /обув|ботин|сапог|сабо|полуботин/i.test(name);
    const isGlove = /перчат|краг|рукавиц/i.test(name);
    const unit = isShoe || isGlove ? 'пар' : 'шт.';

    for (let i = 0; i < usableCount; i++) {
      const qty = nums[i];
      if (Number.isFinite(qty) && qty > 0 && qty <= 5000) {
        items.push({
          name,
          size: sizeHeaders[i],
          qty,
          unit,
          confidence: baseConfidence,
        });
      }
    }
  }

  return items;
}

/**
 * Fallback line-by-line parser for OCR / digital PDF text lines when table borders are missing.
 * Supports Page 1 inline prose, bullets, semicolon-separated lists, em-dashes, "в количестве N",
 * and wrapped 2-line entries (`Название` on line 1, `(р. ...) — N шт.` on line 2).
 */
export function parseFreeformOcrLines(lines: string[], baseConfidence = 72): ParsedMemoItem[] {
  const items: ParsedMemoItem[] = [];
  let pendingName = '';

  for (const rawLine of lines) {
    const cleaned = cleanBorderNoise(rawLine);
    if (cleaned.length < 3) continue;

    // Split semicolon-separated items on one line ("Товар А — 5 шт.; Товар Б — 10 шт.")
    const clauses = cleaned.includes(';') ? cleaned.split(/\s*;\s*/) : [cleaned];

    for (const clause of clauses) {
      const trimmed = clause.trim();
      if (!trimmed) continue;

      const parsed = parseSingleFreeformClause(trimmed, baseConfidence);
      if (parsed) {
        items.push(parsed);
        pendingName = '';
        continue;
      }

      // Check if this is a wrapped continuation line with only size + qty (e.g. "(р. 48-50/170-176) — 2 шт.")
      if (pendingName && clauses.length === 1) {
        const contMatch = new RegExp(
          `^(?:\\(\\s*(?:р\\.?|разм\\.?|размер)?\\s*([^)]+?)\\s*\\)|(?:р\\.?|разм\\.?|размер)\\s+([^\\s—–-]+))?\\s*(?:[—–-]|в\\s+количестве)?\\s*(\\d+(?:[.,]\\d+)?)\\s*${UNIT_PATTERN}\\.?$`,
          'i',
        ).exec(trimmed);
        if (contMatch && !PROSE_SKIP_RE.test(pendingName)) {
          const rawSize = (contMatch[1] || contMatch[2] || '').replace(/\s+/g, '').trim();
          const validSize =
            rawSize && /^(?:\d{1,2}(?:-\d{2})?(?:\/\d{3}-\d{3})?|[23]?XS|[23]?XL|[SML])$/i.test(rawSize)
              ? rawSize.toUpperCase()
              : undefined;
          items.push({
            name: pendingName,
            size: validSize,
            qty: Number(contMatch[3].replace(',', '.')),
            unit: normalizeUnit(contMatch[4]),
            confidence: Math.max(55, baseConfidence - 6),
          });
          pendingName = '';
          continue;
        }
      }

      // Store short descriptive line as potential wrapped item name for next line
      const candidateName = trimmed
        .replace(/^[-*•▪●]+\s*/, '')
        .replace(/^\d{1,3}[.)]\s*/, '')
        .replace(PROSE_PREFIX_RE, '')
        .trim();
      if (
        candidateName.length >= 4 &&
        candidateName.length <= 90 &&
        !PROSE_SKIP_RE.test(candidateName) &&
        /[А-Яа-яЁё]{3,}/.test(candidateName) &&
        !/[.!?]$/.test(candidateName)
      ) {
        pendingName = candidateName;
      } else {
        pendingName = '';
      }
    }
  }

  return items;
}

/**
 * Multi-page СЗ parser that handles ALL real-world memo layouts:
 * - Page 1 inline prose / bullets / semicolon lists
 * - Multi-page memos with a consolidated/summary table on page 2+ (takes ONLY the
 *   summary section to avoid double-counting per-employee rows on page 1!)
 * - OCR size-matrix summary tables (`44-46 48-50 52-54 Всего`)
 */
export function parseMemoItemsFromPages(
  pageTexts: string[],
  baseConfidence = 72,
): { items: ParsedMemoItem[]; formatNote?: string } {
  // 1. Check for a consolidated/summary table marker on any page
  for (let pIdx = 0; pIdx < pageTexts.length; pIdx++) {
    const lines = pageTexts[pIdx].split(/\r?\n/);
    const markerIdx = lines.findIndex((l) => SUMMARY_MARKER_RE.test(l));
    if (markerIdx < 0) continue;

    // Collect lines from the summary marker across the rest of the document
    const tailLines = [
      ...lines.slice(markerIdx),
      ...pageTexts.slice(pIdx + 1).flatMap((t) => t.split(/\r?\n/)),
    ];
    const matrixItems = parseOcrSizeMatrix(tailLines, baseConfidence);
    const freeItems = parseFreeformOcrLines(tailLines, baseConfidence);
    const bestSummary = matrixItems.length >= freeItems.length ? matrixItems : freeItems;

    if (bestSummary.length > 0) {
      return {
        items: bestSummary,
        formatNote: `Обнаружена сводная таблица (стр. ${pIdx + 1}) — позиции взяты из неё, чтобы не задвоить количество.`,
      };
    }
  }

  // 2. Otherwise parse all pages (check size-matrix across full doc vs freeform lines)
  const allLines = pageTexts.flatMap((t) => t.split(/\r?\n/));
  const matrixItems = parseOcrSizeMatrix(allLines, baseConfidence);
  const freeItems = parseFreeformOcrLines(allLines, baseConfidence);

  if (matrixItems.length > freeItems.length && matrixItems.length > 0) {
    return {
      items: matrixItems,
      formatNote: 'Распознана размерная матрица — позиции развернуты по размерам.',
    };
  }
  return { items: freeItems };
}
