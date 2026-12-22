import { isLikelyUpdText, matchUpdItemToVault, type ParsedUpdItem, type UpdMatchCandidate } from './updParser';
import { computeVatBreakdown, roundMoney, type VaultDocument } from '../domain/schema';

export interface ParsedInvoiceItem {
  lineNo?: number;
  article?: string;
  name: string;
  size?: string;
  unit: string;
  qty: number;
  vatRate?: number; // 22, 20, 10, 7, 5, or 0 (Без НДС)
  unitPriceExVat?: number;
  sumExVat?: number;
  vatAmount?: number;
  unitPrice?: number; // Цена с НДС, ₽
  totalAmount?: number; // Сумма с НДС, ₽
}

export interface ParsedInvoiceResult {
  invoiceNumber: string;
  invoiceDate?: string; // YYYY-MM-DD
  sellerName: string;
  totalSum?: number;
  vatSum?: number;
  items: ParsedInvoiceItem[];
  rawText: string;
}

const RU_MONTHS: Record<string, string> = {
  января: '01',
  февраля: '02',
  марта: '03',
  апреля: '04',
  мая: '05',
  июня: '06',
  июля: '07',
  августа: '08',
  сентября: '09',
  октября: '10',
  ноября: '11',
  декабря: '12',
};

function parseRuNumber(raw?: string): number | undefined {
  if (!raw) return undefined;
  const cleaned = raw.replace(/[\s\u00a0\u202f]+/g, '').replace(/,/g, '.');
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : undefined;
}

function parseRuDateText(raw?: string): string | undefined {
  if (!raw) return undefined;
  const s = raw.trim();
  const numMatch = /(\d{1,2})\s*\.\s*(\d{1,2})\s*\.\s*(20\d{2})/.exec(s);
  if (numMatch) {
    const d = numMatch[1].padStart(2, '0');
    const m = numMatch[2].padStart(2, '0');
    return `${numMatch[3]}-${m}-${d}`;
  }
  const wordMatch = /(\d{1,2})\s+([а-яё]+)\s+(20\d{2})/i.exec(s);
  if (wordMatch) {
    const m = RU_MONTHS[wordMatch[2].toLowerCase()];
    if (m) {
      return `${wordMatch[3]}-${m}-${wordMatch[1].padStart(2, '0')}`;
    }
  }
  return undefined;
}

function cleanOcrLine(raw: string): string {
  return raw
    .replace(/[\[\]|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeUnit(raw: string): string {
  const u = raw.toLowerCase().replace(/\.$/, '').trim();
  if (u === 'пара' || u === 'пар' || u === 'пар.') return 'пар';
  if (u === 'шт') return 'шт.';
  if (u === 'уп' || u === 'упак') return 'уп.';
  if (u === 'компл' || u === 'комп') return 'компл.';
  if (u === 'наб') return 'наб.';
  return u;
}

function extractSizeFromName(rawName: string): { cleanName: string; size?: string } {
  const рMatch =
    /(?:^|\s|\()(?:р\.?|разм\.?|размер)\s*([0-9]{1,2}(?:\s*-\s*[0-9]{1,2})?(?:\s*[/уy]\s*[0-9]{3}\s*-\s*[0-9]{3})?|[XSML]{1,4})\s*\)?/i.exec(
      rawName,
    );
  if (рMatch) {
    const clean = (rawName.slice(0, рMatch.index) + ' ' + rawName.slice(рMatch.index + рMatch[0].length))
      .replace(/\(\s*\)/g, '')
      .replace(/[,;\s]+$/, '')
      .replace(/\s+/g, ' ')
      .trim();
    return { cleanName: clean, size: рMatch[1].replace(/[уy]/gi, '/').replace(/\s+/g, '').toUpperCase() };
  }
  const sizeTail = /\s*\((\d{1,2}(?:-\d{2})?)(?:\s*[/уy]\s*(\d{3}-\d{3}))?\)\s*$/i.exec(rawName);
  if (sizeTail) {
    const size = sizeTail[2] ? `${sizeTail[1]}/${sizeTail[2]}` : sizeTail[1];
    return { cleanName: rawName.slice(0, sizeTail.index).trim(), size };
  }
  const parenSize = /\(\s*(\d{2}-\d{2}\s*[/уy]\s*\d{3}-\d{3})\s*\)/i.exec(rawName);
  if (parenSize) {
    return {
      cleanName: rawName.replace(parenSize[0], '').replace(/\s+/g, ' ').trim(),
      size: parenSize[1].replace(/[уy]/gi, '/').replace(/\s+/g, ''),
    };
  }
  return { cleanName: rawName.trim() };
}

/**
 * Detects whether OCR/PDF text likely belongs to a Russian payment invoice (Счёт на оплату).
 * Returns false if the document looks like a УПД / ТОРГ-12 to avoid misclassification.
 */
export function isLikelyInvoiceText(text: string): boolean {
  if (isLikelyUpdText(text)) return false;
  const lower = text.toLowerCase();
  let score = 0;
  if (/сч[её]т\s+на\s+оплату/.test(lower)) score += 3;
  else if (/сч[её]т\s*№/.test(lower)) score += 2;
  if (/итого\s+к\s+оплате|всего\s+к\s+оплате|всего\s+наименований/.test(lower)) score += 2;
  if (/образец\s+заполнения\s+плат[её]жного\s+поручения/.test(lower)) score += 2;
  if (/поставщик\s*:|получатель\s*:/.test(lower)) score += 1;
  if (/бик|р\/сч|к\/сч|сч\.\s*№/.test(lower)) score += 1;
  if (/в\s+том\s+числе\s+ндс|без\s+налога\s*\(ндс\)|без\s+ндс|ндс\s*\d+%/.test(lower)) score += 1;
  return score >= 3;
}

/** Extracts header metadata (number, date, seller, total sum, VAT sum) from a Russian invoice. */
export function extractInvoiceHeader(text: string): Omit<ParsedInvoiceResult, 'items' | 'rawText'> {
  const clean = text.replace(/\r/g, '');

  let invoiceNumber = '';
  let invoiceDate: string | undefined;

  const titleMatch =
    /Сч[её]т(?:\s+на\s+оплату)?\s*№\s*([A-Za-zА-ЯЁа-яё0-9\-/]+)\s*(?:от|or|ст)\s+(\d{1,2}\s*(?:[а-яё]+|\.\s*\d{1,2}\s*\.)\s*20\d{2})/i.exec(
      clean,
    );
  if (titleMatch) {
    invoiceNumber = titleMatch[1].trim();
    invoiceDate = parseRuDateText(titleMatch[2]);
  }
  if (!invoiceNumber) {
    const numOnly = /Сч[её]т(?:\s+на\s+оплату)?\s*№\s*([A-Za-zА-ЯЁа-яё0-9\-/]+)/i.exec(clean);
    if (numOnly) invoiceNumber = numOnly[1].trim();
  }
  if (!invoiceDate) {
    const anyDate =
      /(\d{1,2}\s+(?:января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря)\s+20\d{2})/i.exec(
        clean,
      ) || /(\d{1,2}\.\d{1,2}\.20\d{2})/.exec(clean);
    if (anyDate) invoiceDate = parseRuDateText(anyDate[1]);
  }

  let sellerName = '';
  const sellerMatch =
    /(?:Поставщик|Продавец)(?:\s*\(Исполнитель\))?\s*:?\s*([^\n]+?)(?:,\s*ИНН|\s+ИНН|\n|$)/i.exec(clean);
  if (sellerMatch) {
    sellerName = sellerMatch[1].replace(/\s+/g, ' ').trim().replace(/[,;]+$/, '');
  }
  if (!sellerName) {
    const recMatch = /Получатель\s*:?\s*([^\n]+?)(?:,\s*ИНН|\s+ИНН|\n|$)/i.exec(clean);
    if (recMatch) {
      sellerName = recMatch[1].replace(/\s+/g, ' ').trim().replace(/[,;]+$/, '');
    }
  }

  let totalSum: number | undefined;
  const totalPatterns = [
    /(?:Всего|Итого)\s+к\s+оплате\s*:?\s*([\d\s]{1,12}[.,]\d{2})/i,
    /Всего\s+наименований\s+\d+\s*,?\s*на\s+сумму\s+([\d\s]{1,12}[.,]\d{2})/i,
    /^Итого(?:\s+без\s+НДС)?\s*:?\s*([\d\s]{1,12}[.,]\d{2})\s*$/im,
  ];
  for (const pat of totalPatterns) {
    const m = pat.exec(clean);
    if (m) {
      const val = parseRuNumber(m[1]);
      if (val !== undefined && val > 0) {
        totalSum = roundMoney(val);
        break;
      }
    }
  }

  let vatSum: number | undefined;
  const vatMatch = /(?:В\s+том\s+числе\s+НДС|Сумма\s+НДС)(?:\s*\d+%)?\s*:?\s*([\d\s]{1,12}[.,]\d{2})/i.exec(clean);
  if (vatMatch) {
    const val = parseRuNumber(vatMatch[1]);
    if (val !== undefined) vatSum = roundMoney(val);
  }

  return {
    invoiceNumber: invoiceNumber || 'б/н',
    invoiceDate,
    sellerName,
    totalSum,
    vatSum,
  };
}

function extractMoneyList(tail: string): number[] {
  const out: number[] = [];
  // Remove VAT rate percentages ("20%", "22%", "10%") so they don't look like amounts
  const cleaned = tail
    .replace(/\b(?:без\s+(?:налога\s*)?\(?ндс\)?|в\s+том\s+числе\s+ндс|ндс)\b/gi, ' ')
    .replace(/\b\d{1,2}(?:[.,]00)?\s*%/g, ' ');
  for (const m of cleaned.matchAll(/(?<!\d)(\d{1,3}(?:[\s\u00a0]\d{3})*[.,]\d{2}|\d{1,6}[.,]\d{2})(?!\d)/g)) {
    const v = parseRuNumber(m[1]);
    if (v !== undefined && v > 0 && v < 100_000_000) {
      out.push(roundMoney(v));
    }
  }
  return out;
}

/**
 * Parses Russian invoice table rows across ALL common layouts:
 * 1) Standard 1C (`Кол-во | Ед. | Цена | Сумма`)
 * 2) Swapped (`Ед. | Кол-во | Цена | Сумма`)
 * 3) Extended VAT / discount (`Кол-во | Ед. | Цена без НДС | [Скидка] | Сумма без НДС | [20%/22%/Без НДС] | [Сумма НДС] | Всего с НДС`)
 * 4) «Без НДС» (ИП / УСН) invoices
 * 5) Wrapped continuation lines for size/description & OCR borders (`[`, `]`, `|`)
 */
function detectInvoiceVatRate(line: string, docDefaultRate: number): number {
  if (/без\s+(?:налога\s*)?\(?ндс\)?/i.test(line)) return 0;
  const m = /\b(22|20|10|7|5)\s*%/.exec(line);
  if (m) return Number(m[1]);
  return docDefaultRate;
}

function detectDocDefaultInvoiceVatRate(fullText: string): number {
  const lower = fullText.toLowerCase();
  if (/\b22\s*%/.test(lower)) return 22;
  if (/\b20\s*%/.test(lower)) return 20;
  if (/\b10\s*%/.test(lower)) return 10;
  if (/\b7\s*%/.test(lower)) return 7;
  if (/\b5\s*%/.test(lower)) return 5;
  if (/без\s+(?:налога\s*)?\(?ндс\)?/.test(lower)) return 0;
  return 22;
}

export function parseInvoiceItemsFromText(text: string): ParsedInvoiceItem[] {
  const docDefaultVatRate = detectDocDefaultInvoiceVatRate(text);
  const lines = text
    .replace(/\r/g, '')
    .split('\n')
    .map(cleanOcrLine)
    .filter(Boolean);

  const items: ParsedInvoiceItem[] = [];
  const skipRe =
    /^(?:итого|всего\s+к\s+оплате|всего\s+наименований|в\s+том\s+числе\s+ндс|без\s+налога|оплата\s+данного\s+сч[её]та|внимание|руководитель|бухгалтер)/i;

  const qtyUnitStartRe =
    /\s+(\d+(?:[\s\u00a0]\d{3})*(?:[.,]\d{1,3})?)\s+(пар\.?|пара|шт\.?|уп\.?|упак\.?|компл\.?|комп\.?|наб\.?|мл|кг|л)\s+(.+)$/i;
  const unitQtyStartRe =
    /\s+(пар\.?|пара|шт\.?|уп\.?|упак\.?|компл\.?|комп\.?|наб\.?|мл|кг|л)\s+(\d+(?:[\s\u00a0]\d{3})*(?:[.,]\d{1,3})?)\s+(.+)$/i;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (skipRe.test(line)) continue;
    if (/товары\s*\(работы,\s*услуги\)/i.test(line)) continue;

    let before = '';
    let qty: number | undefined;
    let unit = 'шт.';
    let tail = '';

    const m1 = qtyUnitStartRe.exec(line);
    const m2 = !m1 ? unitQtyStartRe.exec(line) : null;

    if (m1) {
      before = line.slice(0, m1.index).trim();
      qty = parseRuNumber(m1[1]);
      unit = normalizeUnit(m1[2]);
      tail = m1[3];
    } else if (m2) {
      before = line.slice(0, m2.index).trim();
      unit = normalizeUnit(m2[1]);
      qty = parseRuNumber(m2[2]);
      tail = m2[3];
    }

    const monies = tail ? extractMoneyList(tail) : [];
    if (!qty || qty <= 0 || monies.length < 2) {
      // Attach short continuation line containing size to previous item
      if (items.length > 0 && !items[items.length - 1].size && line.length <= 45) {
        const contSize = extractSizeFromName(line).size;
        if (contSize) {
          items[items.length - 1].size = contSize;
        }
      }
      continue;
    }

    // Rightmost monetary value is ALWAYS the line total; compute full official УПД VAT breakdown
    const totalRaw = roundMoney(monies[monies.length - 1]);
    const vatRate = detectInvoiceVatRate(line, docDefaultVatRate);
    const vat = computeVatBreakdown({ qty, vatRate, source: 'totalVat', value: totalRaw });

    let lineNo: number | undefined;
    const noMatch = /^(\d{1,3})[.)]?\s+(.+)$/.exec(before);
    let rawDesc = before;
    if (noMatch) {
      lineNo = Number(noMatch[1]);
      rawDesc = noMatch[2].trim();
    } else if ((!rawDesc || rawDesc.length < 4) && i > 0) {
      rawDesc = lines[i - 1].replace(/^\d{1,3}[.)]?\s+/, '').trim();
    }

    let article: string | undefined;
    const artMatch = /^([A-Za-zА-ЯЁа-яё]{1,5}[\-_]?[0-9][0-9A-Za-zА-ЯЁа-яё\-./]{1,18})\s+(.+)$/.exec(rawDesc);
    if (artMatch && artMatch[2].length >= 4) {
      article = artMatch[1].trim();
      rawDesc = artMatch[2].trim();
    }

    rawDesc = rawDesc.replace(/\s*[—–\-|]\s*$/, '').trim();
    if (!rawDesc || rawDesc.length < 3) continue;

    const { cleanName, size } = extractSizeFromName(rawDesc);
    items.push({
      lineNo: lineNo ?? items.length + 1,
      article,
      name: cleanName,
      size,
      unit,
      qty,
      vatRate: vat.vatRate,
      unitPriceExVat: vat.unitPriceExVat,
      sumExVat: vat.sumExVat,
      vatAmount: vat.vatAmount,
      unitPrice: vat.unitPriceVat,
      totalAmount: vat.totalAmount,
    });
  }

  return items;
}

/** Parses multi-page invoices independently per page and merges rows with sequential lineNo. */
export function parseInvoiceItemsFromPages(pageTexts: string[]): ParsedInvoiceItem[] {
  const merged: ParsedInvoiceItem[] = [];
  for (const pt of pageTexts) {
    const pageRows = parseInvoiceItemsFromText(pt);
    for (const r of pageRows) {
      merged.push({ ...r, lineNo: merged.length + 1 });
    }
  }
  return merged;
}

/** Reuses the fuzzy УПД matcher to link invoice rows to open vault requests, with optional invoice number boost. */
export function matchInvoiceItemToVault(
  invoiceItem: ParsedInvoiceItem,
  sellerName: string,
  doc: VaultDocument,
  invoiceNumber?: string,
): UpdMatchCandidate[] {
  const asUpd: ParsedUpdItem = { ...invoiceItem };
  return matchUpdItemToVault(asUpd, sellerName, doc, invoiceNumber);
}
