import { normalizeProductName } from '../domain/productCards';
import { computeVatBreakdown, roundMoney, type LineItem, type VaultDocument } from '../domain/schema';

export interface ParsedUpdItem {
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

export interface UpdMatchCandidate {
  item: LineItem;
  memoNumber: string;
  score: number;
  reason: string;
}

export interface ParsedUpdResult {
  updNumber: string;
  updDate?: string; // YYYY-MM-DD
  sellerName: string;
  basis?: string; // Счет № ... / Спецификация № ...
  totalSum?: number;
  items: ParsedUpdItem[];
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

const OPEN_STATUSES = new Set([
  'to_order',
  'requested',
  'invoiced',
  'paid',
  'partial_received',
  'draft',
]);

const ITEM_NOUNS_RE =
  /\b(перчатки|перчаток|халат|ха\s+(?:женск|мужск|рабоч)|костюм|куртка|ботинки|полуботинки|жилет|комбинезон|футболка|кепка|сапоги|очки|каска|крем|паста|мыло|респиратор|беруши|наушники|средство)\b/i;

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

function cleanSellerName(raw: string): string {
  let s = raw.replace(/\s+/g, ' ').trim();
  s = s.replace(/^[\u201a\u201e,.\s'"`]+/, '');
  s = s.replace(/^(?:090|000|ооо|o0o|0о0|oоo)\b/i, 'ООО');
  s = s.replace(/\s*\(\d[а-я]?\)\s*$/i, '').trim();
  s = s.replace(/\s+(?:Покупатель|Адрес)\b.*$/i, '').trim();
  return s;
}

/** Detects whether OCR/PDF text likely belongs to a Russian УПД or ТОРГ-12 document. */
export function isLikelyUpdText(text: string): boolean {
  const lower = text.toLowerCase();
  let score = 0;
  if (lower.includes('универсальный передаточный документ') || lower.includes('передаточный документ')) score += 2;
  if (lower.includes('товарная накладная') || lower.includes('торг-12') || lower.includes('вид упаковки')) score += 2;
  if (lower.includes('счет-фактура') || lower.includes('счёт-фактура')) score += 1;
  if (lower.includes('основание передачи') || lower.includes('документ об отгрузке')) score += 1;
  if (lower.includes('всего к оплате')) score += 1;
  if (lower.includes('инн/кпп продавца') || lower.includes('продавец:') || lower.includes('поставщик:')) score += 1;
  return score >= 2;
}

/** Extracts header metadata (number, date, seller, basis, total sum) from a Russian УПД or ТОРГ-12. */
export function extractUpdHeader(text: string): Omit<ParsedUpdResult, 'items' | 'rawText'> {
  const clean = text.replace(/\r/g, '');

  let updNumber = '';
  let updDate: string | undefined;

  const sfMatch =
    /(?:Счет-фактура|Счёт-фактура|передаточный\s+документ|Товарная\s+накладная)\s*№\s*([A-Za-zА-ЯЁа-яё0-9\-/]+)\s*(?:—|-)?\s*(?:от|or|ст)\s+([^\n(]+)/i.exec(
      clean,
    );
  if (sfMatch && /\d/.test(sfMatch[1])) {
    updNumber = sfMatch[1].trim();
    updDate = parseRuDateText(sfMatch[2]);
  }

  if (!updNumber) {
    const docShipMatch =
      /Документ\s+об\s+отгрузке[:\s]+Универсальный\s+передаточный\s+документ,?\s*№\s*([A-Za-zА-ЯЁа-яё0-9\-/]+)\s*(?:—|-)?\s*(?:от|or|ст)\s+([^\n(]+)/i.exec(
        clean,
      );
    if (docShipMatch) {
      updNumber = docShipMatch[1].trim();
      updDate = parseRuDateText(docShipMatch[2]);
    }
  }

  if (!updNumber) {
    const altMatch =
      /№\s*([A-Za-zА-ЯЁа-яё]{0,4}\d[\d\-/]{2,})\s*(?:от|or|ст)\s+(\d{1,2}\s+(?:[а-яё]+|\.\d{1,2}\.)\s*20\d{2})/i.exec(
        clean,
      );
    if (altMatch) {
      updNumber = altMatch[1].trim();
      updDate = parseRuDateText(altMatch[2]);
    }
  }

  if (!updDate) {
    const anyDate =
      /(\d{1,2}\s+(?:января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря)\s+20\d{2})/i.exec(
        clean,
      );
    if (anyDate) updDate = parseRuDateText(anyDate[1]);
  }

  let sellerName = '';
  const sellerMatch = /(?:Продавец|Поставщик)[:\s]+([^\n]+?)(?:\s*\(2\)|\s+@\s*|\s+Покупатель|\s{2,}|$)/i.exec(clean);
  if (sellerMatch) {
    sellerName = cleanSellerName(sellerMatch[1]);
  }

  let basis: string | undefined;
  const basisMatch = /Основание\s+передачи[^\n]*?((?:Счет|Счёт|Спецификация|Договор)\s*№\s*[^\n[\]]+)/i.exec(clean);
  if (basisMatch) {
    basis = basisMatch[1].replace(/\s+/g, ' ').trim();
  }

  let totalSum: number | undefined;
  const totalMatch = /Всего\s+к\s+оплате[^\n]*?([\d\s]{1,12}[.,]\d{2})\s*$/im.exec(clean);
  if (totalMatch) {
    const parsed = parseRuNumber(totalMatch[1]);
    if (parsed !== undefined) totalSum = roundMoney(parsed);
  }

  return {
    updNumber: updNumber || 'б/н',
    updDate,
    sellerName,
    basis,
    totalSum,
  };
}

function fixOcrSizeNoise(raw: string): string {
  return raw
    .replace(/[«»"'`]/g, '')
    .replace(/@4-46/g, '44-46')
    .replace(/6062/g, '60-62')
    .replace(/пто-?176/gi, '170-176')
    .replace(/152-?188/g, '182-188')
    .replace(/12-?188/g, '182-188')
    .replace(/(\d{2}-\d{2})\s*[)\]]?\s*[/уy)\]]\s*(\d{3}-\d{3})/gi, '$1/$2')
    .replace(/(\d{2}-\d{2})\s*[)\]]?\s*[/уy)\]]\s*(\d{2}-\d{3})/gi, '$1/$2')
    .replace(/(\d{2}-\d{2})\s*[)\]]?\s*(170-176|182-188|158-164|194-200)/g, '$1/$2')
    .replace(/\s+/g, '')
    .replace(/^[(\[]+/, '')
    .replace(/[)\]]+$/, '');
}

function extractSizeFromName(rawName: string): { cleanName: string; size?: string } {
  const garmentRe =
    /\(?\s*[@\d]{1,2}\s*-?\s*\d{2}\s*\)?\s*[/уy)\]]?\s*(?:170|182|158|194|пто|152|12)\s*-?\s*(?:164|176|188|200)\s*\)?/i;
  const gMatch = garmentRe.exec(rawName);
  if (gMatch) {
    const fixed = fixOcrSizeNoise(gMatch[0]);
    const norm = /^(\d{2}-\d{2})\/?(\d{3}-\d{3})$/.exec(fixed);
    const size = norm ? `${norm[1]}/${norm[2]}` : fixed;
    return {
      cleanName: rawName.replace(gMatch[0], ' ').replace(/\s+/g, ' ').replace(/[,;\s]+$/, '').trim(),
      size,
    };
  }

  const sizeTail = /\s*\((\d{1,2}(?:-\d{2})?)\)(?:\s*\/\s*(\d{3}-\d{3}))?\s*$/.exec(rawName);
  if (sizeTail) {
    const size = sizeTail[2] ? `${sizeTail[1]}/${sizeTail[2]}` : sizeTail[1];
    return { cleanName: rawName.slice(0, sizeTail.index).trim(), size };
  }

  const gloveSize = /\(\s*(7|8|9|10|11|12)\s*\)/.exec(rawName);
  if (gloveSize) {
    return {
      cleanName: rawName.replace(gloveSize[0], ' ').replace(/\s+/g, ' ').replace(/[,;\s]+$/, '').trim(),
      size: gloveSize[1],
    };
  }

  const parenSize = /\(\s*(\d{2}-\d{2}\s*\/\s*\d{3}-\d{3})\s*\)/.exec(rawName);
  if (parenSize) {
    return {
      cleanName: rawName.replace(parenSize[0], '').replace(/\s+/g, ' ').trim(),
      size: parenSize[1].replace(/\s+/g, ''),
    };
  }
  return { cleanName: rawName.trim() };
}

function normalizeOcrModelCode(raw?: string): string {
  if (!raw) return '';
  return raw
    .toLowerCase()
    .replace(/\s+/g, '')
    .replace(/[оo]6-/g, 'dg-')
    .replace(/06-/g, 'dg-')
    .replace(/сg-/g, 'cg-')
    .replace(/^[rR][eE]-/i, 'аб-')
    .replace(/^[аА][еЕ]-/i, 'аб-')
    .replace(/^[аА][bB]-/i, 'аб-')
    .replace(/^[aA]5-/i, 'аб-');
}

function normalizeOcrWords(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/xanar|хаnar|xanat|\bxana\b|\bха(?=\s+(?:женск|мужск|рабоч))/g, 'халат')
    .replace(/диггональ|диаггональ|waronians/g, 'диагональ')
    .replace(/нтрил/g, 'нитрил')
    .replace(/[оo]6-(\d{3})/g, 'dg-$1')
    .replace(/06-(\d{3})/g, 'dg-$1')
    .replace(/сg-(\d{3})/g, 'cg-$1')
    .replace(/re-(\d{5,})/g, 'аб-$1')
    .replace(/ае-(\d{5,})/g, 'аб-$1')
    .replace(/ab-(\d{5,})/g, 'аб-$1')
    .replace(/a5-(\d{5,})/g, 'аб-$1');
}

function inferDefaultUnit(name: string): string {
  return /перчат/i.test(name) ? 'пар' : 'шт.';
}

/** Extracts monetary values (strictly 2 decimals), ignoring tiny thickness specs like 0.08/0.12. */
function extractMoneyValues(line: string): number[] {
  const out: number[] = [];
  for (const m of line.matchAll(/(?<!\d)(\d{1,3}(?:[\s\u00a0]\d{3})*[.,]\d{2}|\d{1,6}[.,]\d{2})(?!\d)/g)) {
    const val = parseRuNumber(m[1]);
    if (val !== undefined && val >= 1 && val < 10_000_000) {
      out.push(roundMoney(val));
    }
  }
  return out;
}

/** Detects 6-digit OCR totals where the decimal separator vanished (e.g. "705000" -> 7050.00). */
function extractCollapsedTotal(line: string): number | undefined {
  const m = /(?:без|акциза|22%|20%|10%|\d[.,]\d{2})\s+(?:[^\d]{0,12}\s+)?(\d{4,6})00\b/i.exec(line);
  if (!m) return undefined;
  const val = Number(m[1]);
  if (Number.isFinite(val) && val >= 100 && val < 1_000_000) {
    return roundMoney(val);
  }
  return undefined;
}

function detectVatRate(line: string, docDefaultRate: number): number {
  if (/без\s+(?:налога\s*)?\(?ндс\)?/i.test(line)) return 0;
  const m = /\b(22|20|10|7|5)\s*%/.exec(line);
  if (m) return Number(m[1]);
  return docDefaultRate;
}

function detectDocDefaultVatRate(fullText: string): number {
  const lower = fullText.toLowerCase();
  if (/\b22\s*%/.test(lower)) return 22;
  if (/\b20\s*%/.test(lower)) return 20;
  if (/\b10\s*%/.test(lower)) return 10;
  if (/\b7\s*%/.test(lower)) return 7;
  if (/\b5\s*%/.test(lower)) return 5;
  if (/без\s+(?:налога\s*)?\(?ндс\)?/.test(lower)) return 0;
  return 22;
}

function parseTier1CleanOkei(lines: string[], docDefaultVatRate: number): ParsedUpdItem[] {
  const items: ParsedUpdItem[] = [];
  const rowUnitRe =
    /\b(715|796|778|704|839|006|166)\s+(пар|пара|шт\.?|уп\.?|компл\.?|наб\.?|л|кг)\s+([\d\s]{1,10}[.,]\d{1,3})\s+([\d\s]{1,12}[.,]\d{2})(?:.*?\s+([\d\s]{1,12}[.,]\d{2}))?/i;

  for (let i = 0; i < lines.length; i++) {
    const line = cleanOcrLine(lines[i]);
    if (/всего\s+к\s+оплате|налоговая\s+ставка|код\s+вида/i.test(line)) continue;

    const unitMatch = rowUnitRe.exec(line);
    if (!unitMatch) continue;

    const before = line.slice(0, unitMatch.index).trim();
    const rawUnit = unitMatch[2].toLowerCase().replace(/\.$/, '');
    const unit = rawUnit === 'пара' || rawUnit === 'пар' ? 'пар' : rawUnit === 'шт' ? 'шт.' : rawUnit;
    const qty = parseRuNumber(unitMatch[3]) ?? 1;
    const rawPriceEx = parseRuNumber(unitMatch[4]);
    const vatRate = detectVatRate(line, docDefaultVatRate);

    const tail = line.slice(unitMatch.index + unitMatch[0].length - (unitMatch[5]?.length ?? 0));
    const moneyMatches = [...tail.matchAll(/([\d\s]{1,12}[.,]\d{2})/g)]
      .map((m) => parseRuNumber(m[1]))
      .filter((v): v is number => v !== undefined && v > 0);
    const totalRaw = moneyMatches.length > 0 ? roundMoney(Math.max(...moneyMatches)) : undefined;

    const vat =
      totalRaw !== undefined
        ? computeVatBreakdown({ qty, vatRate, source: 'totalVat', value: totalRaw })
        : rawPriceEx !== undefined
          ? computeVatBreakdown({ qty, vatRate, source: 'priceExVat', value: rawPriceEx })
          : undefined;

    let rawDesc = before.replace(/^\d+\s+/, '').trim();
    let article: string | undefined;
    const artMatch = /^([A-Za-zА-ЯЁа-яё]{1,4}[\s\-]?\d[\dA-Za-zА-ЯЁа-яё\-.]*)\s+(\d{1,3})\s+(.+)$/.exec(before);
    if (artMatch) {
      article = artMatch[1].trim();
      rawDesc = artMatch[3].trim();
    } else if ((!rawDesc || rawDesc.length < 4) && i > 0) {
      rawDesc = cleanOcrLine(lines[i - 1]).replace(/^\S+\s+\d+\s+/, '').trim();
    }
    rawDesc = rawDesc.replace(/\s*[—–\-|]\s*$/, '').trim();
    if (!rawDesc || rawDesc.length < 3) continue;

    const { cleanName, size } = extractSizeFromName(rawDesc);
    items.push({
      lineNo: items.length + 1,
      article,
      name: cleanName,
      size,
      unit,
      qty,
      vatRate: vat?.vatRate ?? vatRate,
      unitPriceExVat: vat?.unitPriceExVat,
      sumExVat: vat?.sumExVat,
      vatAmount: vat?.vatAmount,
      unitPrice: vat?.unitPriceVat,
      totalAmount: vat?.totalAmount,
    });
  }

  return items;
}

function isHeaderNoiseLine(line: string): boolean {
  return /прослеживаемости|наименование\s+товара|код\s+вида\s+товара|е\s*д\s*и\s*н\s*и\s*ц\s*а|регистрационный\s+номер\s+декларации|выполненных\s+работ|имущественного\s+права|счет-фактура|универсальный\s+передаточный|покупатель|продавец|грузоотправитель|грузополучатель|налоговая\s+ставка|документ\s+об\s+отгрузке/i.test(
    line,
  );
}

function isBlockStartLine(line: string): boolean {
  if (isHeaderNoiseLine(line)) return false;

  const hasNumbers =
    /\b\d+[.,]\d{2,3}\b/.test(line) ||
    /\b(?:715|775|796|756|758|79%|76)\b/.test(line) ||
    /\b\d{1,4}\s*000\b/.test(line);
  if (!hasNumbers) return false;

  const startsWithSku =
    /^(?:[A-Za-zА-ЯЁа-яё][A-Za-zА-ЯЁа-яё0-9]{1,4}[-\s]?\d{3,}[A-Za-zА-ЯЁа-яё0-9\-°]*)\s+/.test(line);
  const startsWithItemNoun = ITEM_NOUNS_RE.test(line.slice(0, 70));
  return startsWithSku || startsWithItemNoun;
}

function isTableEndLine(line: string): boolean {
  return /^(?:всего\s+к\s+оплате|документ\s+составлен|руководитель\s+организации|главный\s+бухгалтер|товар\s*\(груз\)\s*передал|основание\s+передачи)/i.test(
    line,
  );
}

/**
 * Tier 2 multi-line OCR block parser for noisy scanned Russian УПД tables.
 * NEVER discards earlier rows when a repeated table header appears on page 2+.
 */
function parseTier2MultiLineBlocks(rawLines: string[], docDefaultVatRate: number): ParsedUpdItem[] {
  const lines = rawLines.map(cleanOcrLine).filter(Boolean);

  // Start after the FIRST table header row only (do NOT overwrite on page 2+!)
  let startIdx = 0;
  for (let i = 0; i < lines.length; i++) {
    if (/прослеживаемости|наименование\s+товара/i.test(lines[i])) {
      startIdx = i + 1;
      // Advance past the short column-numbering line right below this header
      for (let j = i + 1; j < Math.min(i + 8, lines.length); j++) {
        if (isBlockStartLine(lines[j])) {
          startIdx = j;
          break;
        }
      }
      break;
    }
  }

  const blocks: string[][] = [];
  let current: string[] | null = null;

  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i];
    if (isTableEndLine(line)) {
      if (current && current.length > 0) {
        blocks.push(current);
        current = null;
      }
      continue;
    }
    if (isHeaderNoiseLine(line)) {
      if (current && current.length > 0) {
        blocks.push(current);
        current = null;
      }
      continue;
    }
    if (/^[=_\-~.,\s\\/+*]+$/.test(line) || line.length < 2) continue;

    if (isBlockStartLine(line)) {
      if (current && current.length > 0) blocks.push(current);
      current = [line];
    } else if (current && current.length < 5) {
      current.push(line);
    }
  }
  if (current && current.length > 0) blocks.push(current);

  const items: ParsedUpdItem[] = [];
  for (const block of blocks) {
    const head = block[0];
    const contText = block.slice(1).join(' ');
    const fullText = `${head} ${contText}`;

    if (isHeaderNoiseLine(head)) continue;

    // Extract optional SKU/article at the beginning of the head line
    let article: string | undefined;
    let descPart = head;
    const skuMatch =
      /^([A-Za-zА-ЯЁа-яё][A-Za-zА-ЯЁа-яё0-9]{1,4}[-\s]?\d{3,}[A-Za-zА-ЯЁа-яё0-9\-]*)[°®*]?\s+(?:\d{1,3}\s+|[Ч7]\s+)?(.+)$/.exec(
        head,
      );
    if (skuMatch) {
      article = normalizeOcrModelCode(skuMatch[1]).toUpperCase();
      descPart = skuMatch[2];
    }

    // Truncate description on head line before OKEI / qty / price / VAT noise columns
    descPart = descPart
      .replace(/\s+(?:715|775|796|756|758|79%|76|778|704|839|006|166)\b.*$/i, '')
      .replace(/\s+\d{1,4}[.,](?:000|00\d)\b.*$/, '')
      .replace(/\s+\d{1,3}(?:[\s\u00a0]\d{3})*[.,]\d{2}\b.*$/, '')
      .replace(/\s+[23Ч£7]\s+\d[\d.,\s]*$/, '')
      .replace(/\s+(?:без\s+ндс|без|гез|сез|акциза|22%|20%|10%).*$/i, '')
      .replace(/\s+\d{2,}\b.*$/, (m) => (/[()]/.test(m) ? m : ''))
      .replace(/\s+[Ч£]\d?\s*$/, '')
      .replace(/\s+[3]\s*$/, '')
      .replace(/^[Гг](?=[А-ЯЁ])/, '')
      .replace(/[,;\s\-—.]+$/, '')
      .trim();

    if (/^(?:xanar|xana)\b/i.test(descPart)) {
      descPart = descPart.replace(/^(?:xanar|xana)\b/i, 'Халат');
    } else if (/^ха\s+(?=(?:женск|мужск|рабоч))/i.test(descPart)) {
      descPart = descPart.replace(/^ха\s+/i, 'Халат ');
    }

    // Append continuation lines cleaned of country / customs codes for size parsing
    const cleanCont = contText
      .replace(/\b(?:акциза|без|налога|ндс|тайланд|таиланд|шри-ланка|россия|китай|lw[pk\-a-z]+)\b/gi, ' ')
      .replace(/\b\d{6,}[/\d]*\b/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    const { size: headSize, cleanName: headClean } = extractSizeFromName(descPart);
    const { size: contSize } = extractSizeFromName(cleanCont);
    const size = contSize || headSize;

    // Extract qty from `1 600,000` / `400,000` / `400.009` / `796 ... 5000`
    let qty: number | undefined;
    const qtySpacedMatch = /\b(\d\s+\d{3})[.,](?:000|00\d|0\d0)\b/.exec(head);
    const qtyDecMatch = /\b(\d{1,4})[.,](?:000|00\d|0\d0)\b/.exec(head);
    if (qtySpacedMatch) {
      qty = Number(qtySpacedMatch[1].replace(/\s+/g, ''));
    } else if (qtyDecMatch) {
      qty = Number(qtyDecMatch[1]);
    } else {
      const qtyIntKMatch = /\b(?:715|775|796|756|758|79%|76)\s+(?:[a-zа-яё]{1,4}\s+)?(\d{1,2})000\b/i.exec(head);
      if (qtyIntKMatch) {
        qty = Number(qtyIntKMatch[1]);
      }
    }

    // Extract totalAmount (exact kopecks!)
    const monies = extractMoneyValues(head);
    const collapsed = extractCollapsedTotal(head);
    let totalAmount: number | undefined;
    if (monies.length > 0) {
      totalAmount = Math.max(...monies);
    }
    if (collapsed !== undefined && (totalAmount === undefined || collapsed > totalAmount)) {
      totalAmount = collapsed;
    }
    if (totalAmount === undefined) {
      const fallbackSum = extractMoneyValues(fullText);
      if (fallbackSum.length > 0) totalAmount = Math.max(...fallbackSum);
    }

    // Derive qty from earlier monetary value if OCR dropped qty
    if (!qty && totalAmount !== undefined && totalAmount > 0 && monies.length >= 2) {
      const candidates = monies.filter((v) => v < totalAmount! && v >= 5);
      for (const v of candidates) {
        for (const vatFactor of [1, 1.22, 1.2]) {
          const est = totalAmount / (v * vatFactor);
          const near = Math.round(est);
          if (near >= 1 && near <= 2000 && Math.abs(est - near) <= 0.025) {
            qty = near;
            break;
          }
        }
        if (qty) break;
      }
    }
    if (!qty || qty <= 0) qty = 1;

    // Full official УПД VAT breakdown guaranteed to exact kopecks
    const vatRate = detectVatRate(fullText, docDefaultVatRate);
    const vat =
      totalAmount !== undefined
        ? computeVatBreakdown({ qty, vatRate, source: 'totalVat', value: totalAmount })
        : monies.length > 0
          ? computeVatBreakdown({ qty, vatRate, source: 'priceExVat', value: monies[0] })
          : undefined;

    const name = headClean.replace(/[,;\s]+$/, '').trim();
    if (name.length < 4 || !/[А-Яа-яЁёA-Za-z]{4,}/.test(name)) continue;

    const unit = /\b(?:пар|пара)\b/i.test(head) ? 'пар' : /\b(?:шт)\b/i.test(head) ? 'шт.' : inferDefaultUnit(name);

    items.push({
      lineNo: items.length + 1,
      article,
      name,
      size,
      unit,
      qty,
      vatRate: vat?.vatRate ?? vatRate,
      unitPriceExVat: vat?.unitPriceExVat,
      sumExVat: vat?.sumExVat,
      vatAmount: vat?.vatAmount,
      unitPrice: vat?.unitPriceVat,
      totalAmount: vat?.totalAmount,
    });
  }

  return items;
}

/**
 * Parses Russian УПД table lines from OCR / PDF text.
 * Runs both Tier 1 (clean OKEI) and Tier 2 (multi-line noisy scan blocks)
 * and returns whichever extracts MORE rows.
 */
export function parseUpdItemsFromText(text: string): ParsedUpdItem[] {
  const docDefaultVatRate = detectDocDefaultVatRate(text);
  const lines = text.replace(/\r/g, '').split('\n');
  const tier1 = parseTier1CleanOkei(
    lines.map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean),
    docDefaultVatRate,
  );
  const tier2 = parseTier2MultiLineBlocks(lines, docDefaultVatRate);
  return tier2.length > tier1.length ? tier2 : tier1;
}

/**
 * Parses a multi-page УПД by extracting each page independently and merging
 * all rows with sequential line numbers (1..N).
 */
export function parseUpdItemsFromPages(pageTexts: string[]): ParsedUpdItem[] {
  const merged: ParsedUpdItem[] = [];
  for (const pageText of pageTexts) {
    const pageRows = parseUpdItemsFromText(pageText);
    for (const row of pageRows) {
      merged.push({ ...row, lineNo: merged.length + 1 });
    }
  }
  return merged;
}

function tokenize(text: string): string[] {
  return normalizeOcrWords(normalizeProductName(text))
    .split(/[\s,.;:()/"'«»-]+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
}

function bigrams(s: string): Set<string> {
  const out = new Set<string>();
  if (s.length < 2) return out;
  for (let i = 0; i < s.length - 1; i++) {
    out.add(s.slice(i, i + 2));
  }
  return out;
}

function diceSimilarity(a: string, b: string): number {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (a.length >= 4 && b.length >= 4 && a.slice(0, 4) === b.slice(0, 4)) return 0.85;
  const bgA = bigrams(a);
  const bgB = bigrams(b);
  if (bgA.size === 0 || bgB.size === 0) return 0;
  let inter = 0;
  for (const g of bgA) {
    if (bgB.has(g)) inter += 1;
  }
  return (2 * inter) / (bgA.size + bgB.size);
}

function extractNumbers(s?: string): string[] {
  if (!s) return [];
  return [...s.matchAll(/\d{2,}/g)].map((m) => m[0]);
}

/**
 * Matches a parsed УПД or invoice row against open/ordered requests in the vault.
 */
export function matchUpdItemToVault(
  updItem: ParsedUpdItem,
  sellerName: string,
  doc: VaultDocument,
  basis?: string,
): UpdMatchCandidate[] {
  const memoMap = new Map(doc.memos.map((m) => [m.id, m]));
  const supMap = new Map(doc.suppliers.map((s) => [s.id, s]));
  const sellerLower = sellerName.toLowerCase().replace(/[«»"']/g, '');
  const updTokens = tokenize(`${updItem.name} ${updItem.article ?? ''}`);
  const updArtNorm = normalizeOcrModelCode(updItem.article);
  const updSizeNorm = updItem.size?.toLowerCase().replace(/\s+/g, '') ?? '';
  const basisNums = extractNumbers(basis);

  const candidates: UpdMatchCandidate[] = [];

  for (const it of doc.items) {
    if (!OPEN_STATUSES.has(it.status)) continue;

    let score = 0;
    const reasons: string[] = [];

    const itemTokens = tokenize(`${it.name} ${it.article ?? ''}`);
    if (updTokens.length > 0 && itemTokens.length > 0) {
      let bestSum = 0;
      let strongMatches = 0;
      for (const ut of updTokens) {
        let best = 0;
        for (const mt of itemTokens) {
          const sim = diceSimilarity(ut, mt);
          if (sim > best) best = sim;
        }
        bestSum += best;
        if (best >= 0.7) strongMatches += 1;
      }
      const avgSim = bestSum / updTokens.length;
      score += Math.min(0.55, avgSim * 0.62);
      if (strongMatches >= 1 && avgSim >= 0.38) reasons.push('название');
    }

    const hayArt = normalizeOcrWords(`${it.name} ${it.article ?? ''}`).replace(/\s+/g, '');
    if (updArtNorm && updArtNorm.length >= 3 && hayArt.includes(updArtNorm)) {
      score += 0.28;
      reasons.push('артикул');
    } else if (updItem.name) {
      const modelInName = /\b([a-zа-яё]{2}-\d{3,4})\b/i.exec(normalizeOcrWords(updItem.name));
      if (modelInName && hayArt.includes(modelInName[1].toLowerCase())) {
        score += 0.25;
        reasons.push('модель');
      }
    }

    if (updSizeNorm && it.size) {
      const itSizeNorm = it.size.toLowerCase().replace(/\s+/g, '');
      if (itSizeNorm === updSizeNorm || itSizeNorm.includes(updSizeNorm) || updSizeNorm.includes(itSizeNorm)) {
        score += 0.15;
        reasons.push(`р. ${it.size}`);
      } else {
        score -= 0.12;
      }
    }

    const supName = it.supplierId ? supMap.get(it.supplierId)?.name.toLowerCase().replace(/[«»"']/g, '') ?? '' : '';
    if (sellerLower && supName && (sellerLower.includes(supName) || supName.includes(sellerLower))) {
      score += 0.14;
      reasons.push('поставщик');
    }

    if (basisNums.length > 0 && (it.invoiceNo || it.contractSpec)) {
      const refHay = `${it.invoiceNo ?? ''} ${it.contractSpec ?? ''}`;
      if (basisNums.some((num) => refHay.includes(num))) {
        score += 0.3;
        reasons.push('№ счёта/спец.');
      }
    }

    const remaining = Math.max(0, it.qty - (it.receivedQty ?? 0));
    if (Math.abs(remaining - updItem.qty) < 0.001) {
      score += 0.08;
      reasons.push('кол-во');
    }

    if (score >= 0.22) {
      candidates.push({
        item: it,
        memoNumber: memoMap.get(it.memoId)?.number ?? 'б/н',
        score: Math.min(1, score),
        reason: reasons.join(', ') || 'сходство',
      });
    }
  }

  return candidates.sort((a, b) => b.score - a.score).slice(0, 8);
}
