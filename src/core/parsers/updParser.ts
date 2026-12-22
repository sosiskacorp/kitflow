import { normalizeProductName } from '../domain/productCards';
import type { LineItem, VaultDocument } from '../domain/schema';

export interface ParsedUpdItem {
  lineNo?: number;
  article?: string;
  name: string;
  size?: string;
  unit: string;
  qty: number;
  unitPrice?: number;
  totalAmount?: number;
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

function parseRuNumber(raw?: string): number | undefined {
  if (!raw) return undefined;
  const cleaned = raw.replace(/\s+/g, '').replace(/,/g, '.');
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

/** Detects whether OCR/PDF text likely belongs to a Russian УПД (Universal Transfer Document). */
export function isLikelyUpdText(text: string): boolean {
  const lower = text.toLowerCase();
  let score = 0;
  if (lower.includes('универсальный передаточный документ') || lower.includes('передаточный документ')) score += 2;
  if (lower.includes('счет-фактура') || lower.includes('счёт-фактура')) score += 1;
  if (lower.includes('основание передачи')) score += 1;
  if (lower.includes('всего к оплате')) score += 1;
  if (lower.includes('инн/кпп продавца') || lower.includes('продавец:')) score += 1;
  return score >= 2;
}

/** Extracts header metadata (number, date, seller, basis, total sum) from a Russian УПД. */
export function extractUpdHeader(text: string): Omit<ParsedUpdResult, 'items' | 'rawText'> {
  const clean = text.replace(/\r/g, '');

  // УПД / Счет-фактура number + date
  let updNumber = '';
  let updDate: string | undefined;

  const sfMatch = /(?:Счет-фактура|Счёт-фактура|передаточный\s+документ)\s*№\s*([A-Za-zА-ЯЁа-яё0-9\-/]+)\s+от\s+([^\n(]+)/i.exec(clean);
  if (sfMatch) {
    updNumber = sfMatch[1].trim();
    updDate = parseRuDateText(sfMatch[2]);
  }
  if (!updNumber) {
    const altMatch = /№\s*([A-Za-zА-ЯЁа-яё]{0,4}\d[\d\-/]{2,})\s+от\s+(\d{1,2}\s+(?:[а-яё]+|\.\d{1,2}\.)\s*20\d{2})/i.exec(clean);
    if (altMatch) {
      updNumber = altMatch[1].trim();
      updDate = parseRuDateText(altMatch[2]);
    }
  }
  if (!updDate) {
    const anyDate = /(\d{1,2}\s+(?:января|февраля|марта|апреля|мая|июня|июля|августа|сентября|октября|ноября|декабря)\s+20\d{2})/i.exec(clean);
    if (anyDate) updDate = parseRuDateText(anyDate[1]);
  }

  // Seller name
  let sellerName = '';
  const sellerMatch = /Продавец[:\s]+([^\n]+?)(?:\s*\(2\)|\s{2,}|$)/i.exec(clean);
  if (sellerMatch) {
    sellerName = sellerMatch[1].replace(/\s+/g, ' ').trim();
  }

  // Basis (Счет № ... / Спецификация № ...)
  let basis: string | undefined;
  const basisMatch = /Основание\s+передачи[^\n]*?((?:Счет|Счёт|Спецификация|Договор)\s*№\s*[^\n[\]]+)/i.exec(clean);
  if (basisMatch) {
    basis = basisMatch[1].replace(/\s+/g, ' ').trim();
  }

  // Total sum ("Всего к оплате")
  let totalSum: number | undefined;
  const totalMatch = /Всего\s+к\s+оплате[^\n]*?([\d\s]{1,12}[.,]\d{2})\s*$/im.exec(clean);
  if (totalMatch) {
    totalSum = parseRuNumber(totalMatch[1]);
  }

  return {
    updNumber: updNumber || 'б/н',
    updDate,
    sellerName,
    basis,
    totalSum,
  };
}

function extractSizeFromName(rawName: string): { cleanName: string; size?: string } {
  // Matches trailing Russian sizes like "(8)", "(44-46)/170-176", "(48-50)/182-188", "(10)"
  const sizeTail = /\s*\((\d{1,2}(?:-\d{2})?)\)(?:\s*\/\s*(\d{3}-\d{3}))?\s*$/.exec(rawName);
  if (sizeTail) {
    const size = sizeTail[2] ? `${sizeTail[1]}/${sizeTail[2]}` : sizeTail[1];
    return { cleanName: rawName.slice(0, sizeTail.index).trim(), size };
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

/**
 * Parses Russian УПД table lines from OCR / PDF text.
 * Supports lines containing OKEI codes (`715 пар`, `796 шт`, `704 наб`) and comma decimals (`400,000`, `1 600,000`, `5,000`).
 */
export function parseUpdItemsFromText(text: string): ParsedUpdItem[] {
  const lines = text
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.replace(/\s+/g, ' ').trim())
    .filter(Boolean);

  const items: ParsedUpdItem[] = [];
  const rowUnitRe = /\b(715|796|778|704|839|006|166)\s+(пар|пара|шт\.?|уп\.?|компл\.?|наб\.?|л|кг)\s+([\d\s]{1,10}[.,]\d{1,3})\s+([\d\s]{1,12}[.,]\d{2})(?:.*?\s+([\d\s]{1,12}[.,]\d{2}))?/i;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/всего\s+к\s+оплате|налоговая\s+ставка|код\s+вида/i.test(line)) continue;

    const unitMatch = rowUnitRe.exec(line);
    if (!unitMatch) continue;

    const before = line.slice(0, unitMatch.index).trim();
    const rawUnit = unitMatch[2].toLowerCase().replace(/\.$/, '');
    const unit = rawUnit === 'пара' || rawUnit === 'пар' ? 'пар' : rawUnit === 'шт' ? 'шт.' : rawUnit;
    const qty = parseRuNumber(unitMatch[3]) ?? 1;
    const unitPrice = parseRuNumber(unitMatch[4]);

    // Total with VAT is typically the largest monetary amount after the unit price on the line
    const tail = line.slice(unitMatch.index + unitMatch[0].length - (unitMatch[5]?.length ?? 0));
    const moneyMatches = [...tail.matchAll(/([\d\s]{1,12}[.,]\d{2})/g)]
      .map((m) => parseRuNumber(m[1]))
      .filter((v): v is number => v !== undefined && v > 0);
    // Filter out VAT rate 22.00 / 20.00 / 10.00 heuristics only if multiple amounts exist
    let totalAmount: number | undefined;
    if (moneyMatches.length > 0) {
      totalAmount = Math.max(...moneyMatches);
    } else if (unitPrice !== undefined) {
      totalAmount = Math.round(unitPrice * qty * 100) / 100;
    }

    // Parse article + lineNo + name from `before` (may wrap from previous line)
    let rawDesc = before.replace(/^\d+\s+/, '').trim();
    let article: string | undefined;
    const artMatch = /^([A-Za-zА-ЯЁа-яё]{1,4}[\s\-]?\d[\dA-Za-zА-ЯЁа-яё\-.]*)\s+(\d{1,3})\s+(.+)$/.exec(before);
    if (artMatch) {
      article = artMatch[1].trim();
      rawDesc = artMatch[3].trim();
    } else {
      // Fallback: check previous line if name was wrapped
      if ((!rawDesc || rawDesc.length < 4) && i > 0) {
        rawDesc = lines[i - 1].replace(/^\S+\s+\d+\s+/, '').trim();
      }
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
      unitPrice,
      totalAmount,
    });
  }

  return items;
}

function tokenize(text: string): Set<string> {
  return new Set(
    normalizeProductName(text)
      .split(/[\s,.;:()/"'«»-]+/)
      .map((t) => t.trim())
      .filter((t) => t.length >= 2),
  );
}

/**
 * Matches a parsed УПД row against open/ordered requests in the vault.
 * Scores supplier match, article match, size match, and normalized name token overlap.
 */
export function matchUpdItemToVault(
  updItem: ParsedUpdItem,
  sellerName: string,
  doc: VaultDocument,
): UpdMatchCandidate[] {
  const memoMap = new Map(doc.memos.map((m) => [m.id, m]));
  const supMap = new Map(doc.suppliers.map((s) => [s.id, s]));
  const sellerLower = sellerName.toLowerCase().replace(/[«»"']/g, '');
  const updTokens = tokenize(`${updItem.name} ${updItem.article ?? ''}`);
  const updArtLower = updItem.article?.toLowerCase().replace(/\s+/g, '') ?? '';
  const updSizeNorm = updItem.size?.toLowerCase().replace(/\s+/g, '') ?? '';

  const candidates: UpdMatchCandidate[] = [];

  for (const it of doc.items) {
    if (!OPEN_STATUSES.has(it.status)) continue;

    let score = 0;
    const reasons: string[] = [];

    // 1. Name token overlap (up to 0.55)
    const itemTokens = tokenize(`${it.name} ${it.article ?? ''}`);
    let overlap = 0;
    for (const tok of updTokens) {
      if (itemTokens.has(tok)) overlap += 1;
    }
    const unionSize = Math.max(1, new Set([...updTokens, ...itemTokens]).size);
    const jaccard = overlap / unionSize;
    if (jaccard > 0) {
      score += Math.min(0.55, jaccard * 0.85);
      if (jaccard >= 0.35) reasons.push('название');
    }

    // 2. Article / model code match (+0.25)
    if (updArtLower && updArtLower.length >= 3) {
      const hay = `${it.name} ${it.article ?? ''}`.toLowerCase().replace(/\s+/g, '');
      if (hay.includes(updArtLower)) {
        score += 0.25;
        reasons.push('артикул');
      }
    }

    // 3. Size match (+0.15)
    if (updSizeNorm && it.size) {
      const itSizeNorm = it.size.toLowerCase().replace(/\s+/g, '');
      if (itSizeNorm === updSizeNorm || itSizeNorm.includes(updSizeNorm) || updSizeNorm.includes(itSizeNorm)) {
        score += 0.15;
        reasons.push(`р. ${it.size}`);
      } else {
        score -= 0.15;
      }
    }

    // 4. Supplier match (+0.12)
    const supName = it.supplierId ? supMap.get(it.supplierId)?.name.toLowerCase().replace(/[«»"']/g, '') ?? '' : '';
    if (sellerLower && supName && (sellerLower.includes(supName) || supName.includes(sellerLower))) {
      score += 0.12;
      reasons.push('поставщик');
    }

    // 5. Exact remaining quantity bonus (+0.08)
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
        reason: reasons.join(', '),
      });
    }
  }

  return candidates.sort((a, b) => b.score - a.score).slice(0, 8);
}
