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

const ITEM_NOUNS_RE =
  /\b(перчатки|перчаток|халат|костюм|куртка|ботинки|полуботинки|жилет|комбинезон|футболка|кепка|сапоги|очки|каска|крем|паста|мыло|респиратор|беруши|наушники|средство)\b/i;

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
  // Fix common OCR garbage prefixes (including low-9 quote U+201A) before company type
  s = s.replace(/^[\u201a\u201e,.\s'"`]+/, '');
  s = s.replace(/^(?:090|000|ооо|o0o|0о0|oоo)\b/i, 'ООО');
  s = s.replace(/\s*\(\d[а-я]?\)\s*$/i, '').trim();
  s = s.replace(/\s+(?:Покупатель|Адрес)\b.*$/i, '').trim();
  return s;
}

/** Detects whether OCR/PDF text likely belongs to a Russian УПД (Universal Transfer Document). */
export function isLikelyUpdText(text: string): boolean {
  const lower = text.toLowerCase();
  let score = 0;
  if (lower.includes('универсальный передаточный документ') || lower.includes('передаточный документ')) score += 2;
  if (lower.includes('счет-фактура') || lower.includes('счёт-фактура')) score += 1;
  if (lower.includes('основание передачи') || lower.includes('документ об отгрузке')) score += 1;
  if (lower.includes('всего к оплате')) score += 1;
  if (lower.includes('инн/кпп продавца') || lower.includes('продавец:')) score += 1;
  return score >= 2;
}

/** Extracts header metadata (number, date, seller, basis, total sum) from a Russian УПД. */
export function extractUpdHeader(text: string): Omit<ParsedUpdResult, 'items' | 'rawText'> {
  const clean = text.replace(/\r/g, '');

  let updNumber = '';
  let updDate: string | undefined;

  // Accept OCR variants of "от" -> "or" / "ст"
  const sfMatch =
    /(?:Счет-фактура|Счёт-фактура|передаточный\s+документ)\s*№\s*([A-Za-zА-ЯЁа-яё0-9\-/]+)\s*(?:—|-)?\s*(?:от|or|ст)\s+([^\n(]+)/i.exec(
      clean,
    );
  if (sfMatch && /\d/.test(sfMatch[1])) {
    updNumber = sfMatch[1].trim();
    updDate = parseRuDateText(sfMatch[2]);
  }

  // Fallback: "Документ об отгрузке: Универсальный передаточный документ, № ... от ..."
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
  const sellerMatch = /Продавец[:\s]+([^\n]+?)(?:\s*\(2\)|\s+@\s*|\s+Покупатель|\s{2,}|$)/i.exec(clean);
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

function fixOcrSizeNoise(raw: string): string {
  return raw
    .replace(/[«»"'`]/g, '')
    .replace(/@4-46/g, '44-46')
    .replace(/пто-?176/gi, '170-176')
    .replace(/152-?188/g, '182-188')
    .replace(/12-?188/g, '182-188')
    .replace(/(\d{2}-\d{2})\s*[)\]]?\s*[/уy)\]]\s*(\d{3}-\d{3})/gi, '$1/$2')
    .replace(/(\d{2}-\d{2})\s*[)\]]?\s*[/уy)\]]\s*(\d{2}-\d{3})/gi, '$1/$2')
    .replace(/\s+/g, '')
    .replace(/^[(\[]+/, '')
    .replace(/[)\]]+$/, '');
}

function extractSizeFromName(rawName: string): { cleanName: string; size?: string } {
    // Garment double size: e.g. "(44-46)/170-176", "(44-46у170-176)", "(@4-46)170-176)", "48-50/пто-176"
  const garmentRe =
    /\(?\s*[@\d]{1,2}\s*-\s*\d{2}\s*\)?\s*[/уy)\]]?\s*(?:170|182|158|194|пто|152|12)\s*-?\s*(?:164|176|188|200)\s*\)?/i;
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

  // Trailing single/range size in parens: "(8)", "(9)", "(10)", "(48-50)/170-176"
  const sizeTail = /\s*\((\d{1,2}(?:-\d{2})?)\)(?:\s*\/\s*(\d{3}-\d{3}))?\s*$/.exec(rawName);
  if (sizeTail) {
    const size = sizeTail[2] ? `${sizeTail[1]}/${sizeTail[2]}` : sizeTail[1];
    return { cleanName: rawName.slice(0, sizeTail.index).trim(), size };
  }

  // Any explicit glove size "(8)" / "(9)" / "(10)" / "(11)" anywhere in continuation text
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
    .replace(/^[аА][bB]-/i, 'аб-');
}

function normalizeOcrWords(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/xanar|хаnar|xanat|\bxana\b/g, 'халат')
    .replace(/диггональ|диаггональ|waronians/g, 'диагональ')
    .replace(/нтрил/g, 'нитрил')
    .replace(/[оo]6-(\d{3})/g, 'dg-$1')
    .replace(/06-(\d{3})/g, 'dg-$1')
    .replace(/сg-(\d{3})/g, 'cg-$1')
    .replace(/re-(\d{5,})/g, 'аб-$1')
    .replace(/ае-(\d{5,})/g, 'аб-$1');
}

function inferDefaultUnit(name: string): string {
  return /перчат/i.test(name) ? 'пар' : 'шт.';
}

function extractMoneyValues(line: string): number[] {
  const out: number[] = [];
  for (const m of line.matchAll(/\b(\d{1,3}(?:[\s\u00a0]\d{3})*[.,]\d{2}|\d{1,6}[.,]\d{2})\b/g)) {
    const val = parseRuNumber(m[1]);
    if (val !== undefined && val > 0 && val < 10_000_000) {
      // Skip common OCR VAT rates / tiny thicknesses when mixed with totals
      out.push(val);
    }
  }
  return out;
}

function parseTier1CleanOkei(lines: string[]): ParsedUpdItem[] {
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
    const unitPrice = parseRuNumber(unitMatch[4]);

    const tail = line.slice(unitMatch.index + unitMatch[0].length - (unitMatch[5]?.length ?? 0));
    const moneyMatches = [...tail.matchAll(/([\d\s]{1,12}[.,]\d{2})/g)]
      .map((m) => parseRuNumber(m[1]))
      .filter((v): v is number => v !== undefined && v > 0);
    let totalAmount: number | undefined;
    if (moneyMatches.length > 0) {
      totalAmount = Math.max(...moneyMatches);
    } else if (unitPrice !== undefined) {
      totalAmount = Math.round(unitPrice * qty * 100) / 100;
    }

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
      unitPrice,
      totalAmount,
    });
  }

  return items;
}

function isBlockStartLine(line: string): boolean {
  const hasNumbers =
    /\b\d+[.,]\d{2,3}\b/.test(line) || /\b(?:715|775|796|758|79%|76)\b/.test(line) || /\b\d{1,4}\s*000\b/.test(line);
  if (!hasNumbers) return false;

  const startsWithSku =
    /^(?:[A-Za-zА-ЯЁа-яё]{2,5}[-\s]?\d{3,}[A-Za-zА-ЯЁа-яё0-9\-°]*)\s+/.test(line);
  const startsWithItemNoun = ITEM_NOUNS_RE.test(line.slice(0, 65));
  return startsWithSku || startsWithItemNoun;
}

function isTableEndLine(line: string): boolean {
  return /^(?:всего\s+к\s+оплате|документ\s+составлен|руководитель|главный\s+бухгалтер|товар\s*\(груз\)\s*передал)/i.test(
    line,
  );
}

/**
 * Tier 2 multi-line OCR block parser for noisy scanned Russian УПД tables
 * where borders turn into `[`/`]`/`|`, OKEI codes mutate (`715`->`775`, `796`->`758`),
 * and descriptions + sizes wrap across 2–4 continuation lines.
 */
function parseTier2MultiLineBlocks(rawLines: string[]): ParsedUpdItem[] {
  const lines = rawLines.map(cleanOcrLine).filter(Boolean);
  // Find start of table body after column numbering / header line
  let startIdx = 0;
  for (let i = 0; i < lines.length; i++) {
    if (/прослеживаемости|наименование\s+товара|е\s*д\s*и\s*н\s*и\s*ц\s*а/i.test(lines[i])) {
      startIdx = i + 1;
    }
    if (i >= startIdx && startIdx > 0 && /1\s+2|=[ ]*5|lx\s+fel/i.test(lines[i].toLowerCase())) {
      startIdx = i + 1;
      break;
    }
  }

  const blocks: string[][] = [];
  let current: string[] | null = null;

  for (let i = startIdx; i < lines.length; i++) {
    const line = lines[i];
    if (isTableEndLine(line)) break;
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

    // Skip noise/header lines accidentally caught
    if (/счет-фактура|покупатель|продавец|налоговая\s+ставка|грузоотправитель/i.test(head)) continue;

    // Extract optional SKU/article at the beginning of the head line
    let article: string | undefined;
    let descPart = head;
    const skuMatch = /^([A-Za-zА-ЯЁа-яё]{2,5}[-\s]?\d{3,}[A-Za-zА-ЯЁа-яё0-9\-]*)[°®*]?\s+(?:[\dЧ7]\s+)?(.+)$/.exec(
      head,
    );
    if (skuMatch) {
      article = normalizeOcrModelCode(skuMatch[1]).toUpperCase();
      descPart = skuMatch[2];
    }

    // Truncate description on head line before OKEI / qty / price / OCR noise columns
    descPart = descPart
      .replace(/\s+(?:715|775|796|758|79%|76|778|704|839|006|166)\b.*$/i, '')
      .replace(/\s+\d{1,4}[.,](?:000|00\d)\b.*$/, '')
      .replace(/\s+\d{1,3}(?:[\s\u00a0]\d{3})*[.,]\d{2}\b.*$/, '')
      .replace(/\s+[23Ч£7]\s+\d[\d.,\s]*$/, '')
      .replace(/\s+(?:без|акциза|22%|20%|10%).*$/i, '')
      .replace(/\s+\d{2,}\b.*$/, (m) => (/[()]/.test(m) ? m : ''))
      .replace(/\s+[Ч£]\d?\s*$/, '')
      .replace(/\s+[3]\s*$/, '')
      .replace(/^[Гг](?=[А-ЯЁ])/, '')
      .replace(/[,;\s\-—]+$/, '')
      .trim();

    // Normalize common OCR item noun typos
    if (/^(?:xanar|xana)\b/i.test(descPart)) descPart = descPart.replace(/^(?:xanar|xana)\b/i, 'Халат');

    // Append fabric/color details from continuation line before any numbers/codes
    const cleanCont = contText
      .replace(/\b(?:акциза|без|налога|ндс|тайланд|шри-ланка|россия|китай|lw[pk\-a-z]+)\b/gi, ' ')
      .replace(/\b\d{6,}[/\d]*\b/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    const { size: headSize, cleanName: headClean } = extractSizeFromName(descPart);
    const { size: contSize } = extractSizeFromName(cleanCont);
    const size = contSize || headSize;

    // Extract qty from `NNN,000` / `NNN.009` or `796 ... 5000` / `2000`
    let qty: number | undefined;
    const qtyDecMatch = /\b(\d{1,4})[.,](?:000|00\d|0\d0)\b/.exec(head);
    if (qtyDecMatch) {
      qty = Number(qtyDecMatch[1]);
    } else {
      const qtyIntKMatch = /\b(?:715|775|796|758|79%|76)\s+(?:[a-zа-яё]{1,4}\s+)?(\d{1,2})000\b/i.exec(head);
      if (qtyIntKMatch) {
        qty = Number(qtyIntKMatch[1]);
      }
    }

    // Extract unitPrice and totalAmount (ignore tiny decimal thicknesses like 0.08 / 0.12)
    const monies = extractMoneyValues(head).filter((v) => v >= 1);
    let unitPrice: number | undefined;
    let totalAmount: number | undefined;
    if (monies.length >= 2) {
      totalAmount = Math.max(...monies);
      unitPrice = Math.min(...monies.filter((m) => m !== totalAmount));
    } else if (monies.length === 1) {
      totalAmount = monies[0];
    }

    // Also detect trailing space-separated total like "7050 00" or "5 280,00" already handled
    if (totalAmount === undefined) {
      const fallbackSum = /\b(\d{3,6})[.,](\d{2})\b/.exec(fullText);
      if (fallbackSum) totalAmount = parseRuNumber(`${fallbackSum[1]}.${fallbackSum[2]}`);
    }

    // Derive qty from netSum / unitPrice only when ratio is close to a clean integer
    if (!qty && unitPrice && totalAmount && unitPrice > 0) {
      const ratio = totalAmount / unitPrice;
      const netEst = ratio / 1.22;
      const nearestNet = Math.round(netEst);
      const nearestRaw = Math.round(ratio);
      if (nearestNet >= 1 && nearestNet <= 2000 && Math.abs(netEst - nearestNet) <= 0.08) {
        qty = nearestNet;
      } else if (nearestRaw >= 1 && nearestRaw <= 2000 && Math.abs(ratio - nearestRaw) <= 0.08) {
        qty = nearestRaw;
      }
    }
    if (!qty || qty <= 0) qty = 1;

    // Require a meaningful description containing at least a noun or 4+ letters
    const name = headClean.replace(/[,;\s]+$/, '').trim();
    if (name.length < 4 || !/[А-Яа-яЁёA-Za-z]{4,}/.test(name)) continue;

    // Unit detection
    const unit = /\b(?:пар|пара)\b/i.test(head) ? 'пар' : /\b(?:шт)\b/i.test(head) ? 'шт.' : inferDefaultUnit(name);

    items.push({
      lineNo: items.length + 1,
      article,
      name,
      size,
      unit,
      qty,
      unitPrice,
      totalAmount,
    });
  }

  return items;
}

/**
 * Parses Russian УПД table lines from OCR / PDF text.
 * Tier 1 handles clean digital/OCR lines with OKEI codes; Tier 2 falls back to
 * multi-line block extraction for noisy scanned УПД tables.
 */
export function parseUpdItemsFromText(text: string): ParsedUpdItem[] {
  const lines = text.replace(/\r/g, '').split('\n');
  const tier1 = parseTier1CleanOkei(lines.map((l) => l.replace(/\s+/g, ' ').trim()).filter(Boolean));
  if (tier1.length > 0) return tier1;
  return parseTier2MultiLineBlocks(lines);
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
 * Includes OCR typo normalization, fuzzy Russian stem/bigram similarity, and optional
 * basis/invoice number boost.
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

    // 1. Fuzzy token / stem / bigram name similarity (up to 0.55)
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

    // 2. Article / model code match with OCR normalization (+0.28)
    const hayArt = normalizeOcrWords(`${it.name} ${it.article ?? ''}`).replace(/\s+/g, '');
    if (updArtNorm && updArtNorm.length >= 3 && hayArt.includes(updArtNorm)) {
      score += 0.28;
      reasons.push('артикул');
    } else if (updItem.name) {
      // Also catch model codes embedded inside item name, e.g. "(DG-043)" vs "(06-043)"
      const modelInName = /\b([a-zа-яё]{2}-\d{3,4})\b/i.exec(normalizeOcrWords(updItem.name));
      if (modelInName && hayArt.includes(modelInName[1].toLowerCase())) {
        score += 0.25;
        reasons.push('модель');
      }
    }

    // 3. Size match (+0.15 / mismatch -0.12)
    if (updSizeNorm && it.size) {
      const itSizeNorm = it.size.toLowerCase().replace(/\s+/g, '');
      if (itSizeNorm === updSizeNorm || itSizeNorm.includes(updSizeNorm) || updSizeNorm.includes(itSizeNorm)) {
        score += 0.15;
        reasons.push(`р. ${it.size}`);
      } else {
        score -= 0.12;
      }
    }

    // 4. Supplier match (+0.14)
    const supName = it.supplierId ? supMap.get(it.supplierId)?.name.toLowerCase().replace(/[«»"']/g, '') ?? '' : '';
    if (sellerLower && supName && (sellerLower.includes(supName) || supName.includes(sellerLower))) {
      score += 0.14;
      reasons.push('поставщик');
    }

    // 5. Basis / invoice number match (+0.30)
    if (basisNums.length > 0 && (it.invoiceNo || it.contractSpec)) {
      const refHay = `${it.invoiceNo ?? ''} ${it.contractSpec ?? ''}`;
      if (basisNums.some((num) => refHay.includes(num))) {
        score += 0.3;
        reasons.push('№ счёта/спец.');
      }
    }

    // 6. Exact remaining quantity bonus (+0.08)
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
