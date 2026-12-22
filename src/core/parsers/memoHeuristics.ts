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

/**
 * Fallback line-by-line parser for OCR / digital PDF text lines when table borders are missing.
 */
export function parseFreeformOcrLines(lines: string[], baseConfidence = 72): ParsedMemoItem[] {
  const items: ParsedMemoItem[] = [];
  for (const rawLine of lines) {
    const line = normalizeLatinLookalikes(rawLine);
    if (line.length < 6) continue;
    if (/^(автор|дата|служебная|начальнику|директору|согласовано|таблица|итого|приложение)/i.test(line)) {
      continue;
    }
    const m = /^(.+?)\s+(?:р\.?\s*)?((?:\d{2}-\d{2}\/\d{3}-\d{3}|\d{2}\/\d{2}\s+\d{3}\/\d{3}|[23]?XL|[SML]|\d{2}))?\s*(\d+(?:[.,]\d+)?)\s*(шт\.?|пар[ыа]?|компл\.?|уп\.?|мл)\.?$/i.exec(
      line,
    );
    if (m) {
      const cleanName = m[1].replace(/^\d+[.)]\s*/, '').trim();
      if (cleanName.length >= 3 && !/^\d+$/.test(cleanName)) {
        items.push({
          name: cleanName,
          size: m[2]?.trim() || undefined,
          qty: Number(m[3].replace(',', '.')),
          unit: normalizeUnit(m[4]),
          confidence: baseConfidence,
        });
      }
    }
  }
  return items;
}
