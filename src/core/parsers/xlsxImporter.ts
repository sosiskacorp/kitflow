import {
  makeId,
  type ItemStatus,
  type LineItem,
  type MatchingRule,
  type RequestMemo,
  type Supplier,
  type VaultDocument,
} from '../domain/schema';
import { createEmptyVault } from '../domain/factory';
import { assertValidFileSize, isZipOfficeBytes } from './guards';

function cellToString(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    const y = v.getFullYear();
    const m = String(v.getMonth() + 1).padStart(2, '0');
    const d = String(v.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  return String(v).trim();
}

function cellToIsoDate(v: unknown): string | undefined {
  if (v === null || v === undefined || v === '') return undefined;
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    const y = v.getFullYear();
    const m = String(v.getMonth() + 1).padStart(2, '0');
    const d = String(v.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
  }
  if (typeof v === 'number' && v > 30000 && v < 80000) {
    // Excel serial date
    const utcMs = (v - 25569) * 86400 * 1000;
    const d = new Date(utcMs);
    if (!Number.isNaN(d.getTime())) {
      return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
    }
  }
  const s = String(v).trim();
  const ru = /^(\d{1,2})\.(\d{1,2})\.(\d{2,4})/.exec(s);
  if (ru) {
    const y = Number(ru[3]) < 100 ? Number(ru[3]) + 2000 : Number(ru[3]);
    return `${y}-${String(Number(ru[2])).padStart(2, '0')}-${String(Number(ru[1])).padStart(2, '0')}`;
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  return undefined;
}

/**
 * Приводит номер заявки к виду «Лф…»: «ЛФ08-04-216» → «Лф08-04-216»,
 * «Лф-238-04-275» → «Лф238-04-275», «Лф 225-04-557» → «Лф225-04-557».
 * «б/н (HD …)», «№ …» и ячейки с двумя номерами не трогаем.
 */
export function normalizeMemoNumber(raw: string): string {
  const s = raw.trim().replace(/\u00A0/g, ' ');
  if (!s) return '';
  if (s.includes(',')) return s; // два номера в ячейке — ловит проверка таблицы
  if (/^(б\/н|№)/i.test(s)) return s;
  return s.replace(/^[Лл]\s*[Фф]\s*-?\s*/u, 'Лф');
}

/**
 * «Срок поставки» из Журнала: Excel-дата «2026-02-20 00:00:00» (текстом или как Date)
 * сохраняется как «20.02.2026»; текст вроде «до 13.03.2026» остаётся как есть.
 */
export function normalizeDeliveryTerm(v: unknown): string | undefined {
  if (v === null || v === undefined || v === '') return undefined;
  if (v instanceof Date && !Number.isNaN(v.getTime())) {
    const d = String(v.getDate()).padStart(2, '0');
    const m = String(v.getMonth() + 1).padStart(2, '0');
    return `${d}.${m}.${v.getFullYear()}`;
  }
  const s = String(v).trim();
  if (!s) return undefined;
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[ T].*)?$/.exec(s);
  if (iso) return `${iso[3]}.${iso[2]}.${iso[1]}`;
  return s;
}

function cellToNumber(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string') {
    const cleaned = v.replace(/\s+/g, '').replace(',', '.');
    const n = Number(cleaned);
    if (cleaned && Number.isFinite(n)) return n;
  }
  return undefined;
}

function mapStatus(raw: string): ItemStatus {
  const s = raw.trim().toLowerCase();
  if (s.includes('заказано') || s.includes('запрос отправлен')) return 'requested';
  if (s.includes('счёт получен')) return 'invoiced';
  if (s.includes('оплачено')) return 'paid';
  if (s.includes('частично')) return 'partial_received';
  if (s.includes('принято') || s.includes('закрыто')) return 'received';
  if (s.includes('в наличии') || s.includes('на складе')) return 'in_stock';
  if (s.includes('отмен')) return 'cancelled';
  if (s.includes('черновик')) return 'draft';
  return 'to_order';
}

export interface XlsxImportStats {
  suppliersCount: number;
  rulesCount: number;
  memosCount: number;
  activeItemsCount: number;
  orderedItemsCount: number;
  journalOnlyCount: number;
}

/**
 * Imports either our exported SIZ Vault workbook or the full 12-sheet Excel workbook
 * («Поставщики», «Справочник», «Ввод заявок», «Журнал», «Лимит», «Старт»).
 */
export async function importWorkbookXlsx(
  bytes: Uint8Array,
  fileName: string,
): Promise<{ doc: VaultDocument; stats: XlsxImportStats }> {
  assertValidFileSize(bytes, fileName);
  if (!isZipOfficeBytes(bytes)) {
    throw new Error('Файл не является корректным документом .xlsx.');
  }

  const XLSX = await import('xlsx');
  const wb = XLSX.read(bytes, { type: 'array', cellDates: true });
  const now = new Date().toISOString();
  const doc = createEmptyVault();

  const sheetRows = (name: string): unknown[][] => {
    const ws = wb.Sheets[name];
    if (!ws) return [];
    return XLSX.utils.sheet_to_json(ws, { header: 1, raw: true, defval: null }) as unknown[][];
  };

  // 1. Signature from «Старт»
  const startRows = sheetRows('Старт');
  for (const r of startRows) {
    const label = cellToString(r[1]).toLowerCase();
    const val = cellToString(r[2]);
    if (!val) continue;
    if (label.includes('организац')) doc.signature.organization = val;
    else if (label === 'фио') doc.signature.fullName = val;
    else if (label.includes('должност')) doc.signature.position = val;
    else if (label.includes('телефон')) doc.signature.phone = val;
    else if (label.includes('e-mail') || label.includes('email')) doc.signature.email = val;
  }

  // 2. Limits from «Лимит»
  const limitRows = sheetRows('Лимит');
  for (const r of limitRows) {
    const label = cellToString(r[1]).toLowerCase();
    if (label.includes('лимит без договора')) {
      const n = cellToNumber(r[2]);
      if (n && n > 0) doc.limits.monthlyLimitRub = n;
    } else if (label.includes('как считать лимит')) {
      doc.limits.mode = cellToString(r[2]).toLowerCase().includes('кажд') ? 'per_supplier' : 'global';
    } else if (label.includes('год для таблицы')) {
      const y = cellToNumber(r[2]);
      if (y && y >= 2020 && y <= 2100) doc.limits.activeYear = Math.round(y);
    } else if (label.includes('предупреждать')) {
      const t = cellToNumber(r[2]);
      if (t && t > 0 && t <= 1) doc.limits.warningThreshold = t;
    }
  }

  // 3. Suppliers from «Поставщики»
  const supByName = new Map<string, Supplier>();
  const ensureSupplier = (rawName: string): Supplier => {
    const name = rawName.trim();
    const key = name.toLowerCase();
    const existing = supByName.get(key);
    if (existing) return existing;
    const created: Supplier = {
      id: makeId('sup'),
      name,
      workForm: 'Без договора, по счёту',
      assortment: '',
      email: '',
      letterPhrase: 'Просим выставить счёт на оплату и сообщить срок поставки и наличие в нужных размерах:',
      hasContract: false,
      contractNo: '',
      sortOrder: doc.suppliers.length + 1,
    };
    doc.suppliers.push(created);
    supByName.set(key, created);
    return created;
  };

  const supRows = sheetRows('Поставщики');
  for (let i = 1; i < supRows.length; i++) {
    const r = supRows[i];
    const name = cellToString(r[0]);
    if (!name || name.toLowerCase() === 'поставщик') continue;
    const sup = ensureSupplier(name);
    sup.workForm = cellToString(r[1]) || sup.workForm;
    sup.assortment = cellToString(r[2]) || '';
    sup.email = cellToString(r[3]) || '';
    sup.letterPhrase = cellToString(r[4]) || sup.letterPhrase;
    // Original 12-col workbook has hasContract at idx 9, contractNo at 10, contractDate at 11;
    // Exported 8-col workbook has hasContract at idx 5, contractNo at 6, contractDate at 7.
    if (r.length >= 10) {
      sup.hasContract = cellToString(r[9]).toLowerCase() === 'да';
      sup.contractNo = cellToString(r[10]) || '';
      sup.contractDate = cellToIsoDate(r[11]);
    } else {
      sup.hasContract = cellToString(r[5]).toLowerCase() === 'да';
      sup.contractNo = cellToString(r[6]) || '';
      sup.contractDate = cellToIsoDate(r[7]);
    }
  }

  // 4. Matching rules from «Справочник»
  const ruleRows = sheetRows('Справочник');
  for (let i = 1; i < ruleRows.length; i++) {
    const r = ruleRows[i];
    const kw = cellToString(r[0]);
    const primaryName = cellToString(r[2]);
    if (!kw || !primaryName || kw.toLowerCase().includes('ключевое слово')) continue;
    const primary = ensureSupplier(primaryName);
    const altName = cellToString(r[3]);
    const alt = altName ? ensureSupplier(altName) : undefined;
    const rule: MatchingRule = {
      id: makeId('rule'),
      keyword: kw,
      group: cellToString(r[1]) || 'Прочее',
      primarySupplierId: primary.id,
      alternativeSupplierId: alt?.id,
      hint: cellToString(r[4]) || '',
    };
    doc.rules.push(rule);
  }

  // 5. Active / recent requests from «Ввод заявок»
  const memoMapByNum = new Map<string, RequestMemo>();
  const getOrCreateMemo = (rawNumber: string, date?: string, dept?: string, seqNo?: number, ovsNo?: string): RequestMemo => {
    const number = normalizeMemoNumber(rawNumber);
    const key = number.toLowerCase().replace(/\s+/g, '');
    const existing = memoMapByNum.get(key);
    if (existing) {
      if (!existing.date && date) existing.date = date;
      if (!existing.department && dept) existing.department = dept;
      if (!existing.seqNo && seqNo) existing.seqNo = seqNo;
      if (!existing.ovsNo && ovsNo) existing.ovsNo = ovsNo;
      return existing;
    }
    const created: RequestMemo = {
      id: makeId('memo'),
      seqNo,
      ovsNo,
      number: number.trim() || 'б/н',
      date,
      department: dept ?? '',
      createdAt: now,
      updatedAt: now,
    };
    doc.memos.push(created);
    memoMapByNum.set(key, created);
    return created;
  };

  let activeItemsCount = 0;
  let orderedItemsCount = 0;
  const vvodRows = sheetRows('Ввод заявок');
  let curMemo: RequestMemo | null = null;
  let headerRowIdx = -1;
  for (let i = 0; i < Math.min(vvodRows.length, 10); i++) {
    if (cellToString(vvodRows[i][0]).toLowerCase().includes('статус')) {
      headerRowIdx = i;
      break;
    }
  }
  const startVvod = headerRowIdx >= 0 ? headerRowIdx + 1 : 4;
  let hdColIdx = -1;
  if (headerRowIdx >= 0) {
    const hdr = vvodRows[headerRowIdx];
    for (let c = 0; c < hdr.length; c++) {
      const label = cellToString(hdr[c]).toLowerCase();
      if (label.includes('hd') || label.includes('хелпдеск') || label.includes('овс')) {
        hdColIdx = c;
        break;
      }
    }
  }
  for (let i = startVvod; i < vvodRows.length; i++) {
    const r = vvodRows[i];
    const no = normalizeMemoNumber(cellToString(r[1]));
    if (no) {
      curMemo = getOrCreateMemo(no, cellToIsoDate(r[2]), cellToString(r[3]));
    }
    const itemName = cellToString(r[5]);
    if (!itemName) continue;
    const qty = cellToNumber(r[7]) ?? 1;
    const statusRaw = cellToString(r[0]);
    const status = mapStatus(statusRaw);
    const note = cellToString(r[9]) || undefined;
    const ticketNo = hdColIdx >= 0 ? cellToString(r[hdColIdx]) || undefined : undefined;
    const overrideSupName = cellToString(r[11]);
    const overrideSup = overrideSupName ? ensureSupplier(overrideSupName) : undefined;
    const memo = curMemo ?? getOrCreateMemo('б/н');

    const item: LineItem = {
      id: makeId('item'),
      memoId: memo.id,
      status,
      recipient: cellToString(r[4]) || undefined,
      name: itemName,
      size: cellToString(r[6]) || undefined,
      qty: qty > 0 ? qty : 1,
      unit: cellToString(r[8]) || 'шт.',
      note,
      ticketNo,
      checkStock: Boolean(note && note.toLowerCase().includes('проверить склад')),
      overrideSupplierId: overrideSup?.id,
      supplierId: overrideSup?.id,
      createdAt: now,
      updatedAt: now,
    };
    doc.items.push(item);
    if (status === 'to_order') activeItemsCount += 1;
    else orderedItemsCount += 1;
  }

  // 6. Historical records from «Журнал» (avoid duplicating memos already loaded from Ввод заявок!)
  let journalOnlyCount = 0;
  const importedMemoKeys = new Set(doc.memos.map((m) => m.number.trim().toLowerCase().replace(/\s+/g, '')));
  const jRows = sheetRows('Журнал');
  if (jRows.length > 1) {
    let jMemoNo = '';
    let jMemoDt: string | undefined;
    let jMemoDept = '';
    let jSeq: number | undefined;
    let jOvs: string | undefined;
    for (let i = 1; i < jRows.length; i++) {
      const r = jRows[i];
      const seqCell = cellToNumber(r[0]);
      const ovsCell = cellToString(r[1]);
      const noCell = normalizeMemoNumber(cellToString(r[2]));
      if (noCell) {
        jMemoNo = noCell;
        jMemoDt = cellToIsoDate(r[3]);
        jMemoDept = cellToString(r[4]);
        jSeq = seqCell ? Math.round(seqCell) : undefined;
        jOvs = ovsCell || undefined;
      }
      const itemName = cellToString(r[6]);
      if (!itemName) continue;
      const key = jMemoNo.trim().toLowerCase().replace(/\s+/g, '');
      // Skip memos already imported from Ввод заявок so active items are never double-counted
      if (key && importedMemoKeys.has(key)) continue;

      const memo = getOrCreateMemo(jMemoNo || `Журнал-${i}`, jMemoDt, jMemoDept, jSeq, jOvs);
      const qty = cellToNumber(r[7]) ?? 1;
      const supName = cellToString(r[8]);
      const sup =
        supName && !['в наличии', 'есть на складе'].includes(supName.toLowerCase())
          ? ensureSupplier(supName)
          : undefined;
      const zaprDate = cellToIsoDate(r[9]);
      const totalAmount = cellToNumber(r[10]);
      const invoiceNo = cellToString(r[11]) || undefined;
      const contractSpec = cellToString(r[12]) || undefined;
      const deliveryTerm = normalizeDeliveryTerm(r[13]);
      const paidDate = cellToIsoDate(r[14]);
      const receivedRaw = cellToString(r[15]);
      const receivedDate = cellToIsoDate(r[15]);
      const prim = cellToString(r[16]) || undefined;

      let status: ItemStatus = 'requested';
      if (supName.toLowerCase().includes('в наличии') || supName.toLowerCase().includes('склад')) {
        status = 'in_stock';
      } else if (prim && prim.toLowerCase().includes('отменили')) {
        status = 'cancelled';
      } else if (receivedRaw && /из\s+\d+/i.test(receivedRaw)) {
        status = 'partial_received';
      } else if (receivedDate || receivedRaw) {
        status = 'received';
      } else if (paidDate) {
        status = 'paid';
      } else if (invoiceNo) {
        status = 'invoiced';
      } else if (zaprDate) {
        status = 'requested';
      } else {
        status = 'draft';
      }

      doc.items.push({
        id: makeId('item'),
        memoId: memo.id,
        status,
        name: itemName,
        qty: qty > 0 ? qty : 1,
        unit: 'шт.',
        ticketNo: jOvs,
        supplierId: sup?.id,
        requestedDate: zaprDate,
        totalAmount: totalAmount && totalAmount > 0 ? totalAmount : undefined,
        invoiceNo,
        contractSpec,
        deliveryTerm,
        paidDate,
        receivedDate,
        receivedQty: status === 'received' ? qty : undefined,
        updNo: !receivedDate && receivedRaw ? receivedRaw : undefined,
        journalComment: prim,
        createdAt: now,
        updatedAt: now,
      });
      journalOnlyCount += 1;
    }
  }

  return {
    doc,
    stats: {
      suppliersCount: doc.suppliers.length,
      rulesCount: doc.rules.length,
      memosCount: doc.memos.length,
      activeItemsCount,
      orderedItemsCount,
      journalOnlyCount,
    },
  };
}
