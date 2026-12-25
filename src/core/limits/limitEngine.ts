import { formatMoney, roundMoney, type LimitSettings, type LineItem, type Supplier } from '../domain/schema';

export type InvoiceFormType = 'without_contract' | 'contract_spec' | 'unspecified';

/** Extracts DD.MM.YYYY / YYYY-MM-DD date from invoice strings like "Счёт № 123 от 15.12.2026". */
export function parseInvoiceDateIso(invoiceNo?: string, fallbackDateIso?: string): string | null {
  if (invoiceNo) {
    const ruMatch = /(?:от\s+)?(\d{1,2})\.(\d{1,2})\.(\d{2,4})/i.exec(invoiceNo);
    if (ruMatch) {
      const day = Number(ruMatch[1]);
      const month = Number(ruMatch[2]);
      let year = Number(ruMatch[3]);
      if (year < 100) year += 2000;
      if (year >= 2020 && year <= 2100 && month >= 1 && month <= 12 && day >= 1 && day <= 31) {
        return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
      }
    }
  }
  if (fallbackDateIso && /^\d{4}-\d{2}-\d{2}/.test(fallbackDateIso)) {
    const y = Number(fallbackDateIso.slice(0, 4));
    if (y >= 2020 && y <= 2100) return fallbackDateIso.slice(0, 10);
  }
  return null;
}

export function classifyInvoiceForm(contractSpec?: string): InvoiceFormType {
  const s = (contractSpec ?? '').trim().toLowerCase();
  if (!s) return 'unspecified';
  if (s.includes('без договора')) return 'without_contract';
  return 'contract_spec';
}

export interface MonthlyLimitMatrixRow {
  supplierId: string;
  supplierName: string;
  months: number[]; // length 12, Jan..Dec, without_contract only
  yearTotal: number;
}

export interface LimitExceedance {
  supplierId: string;
  supplierName: string;
  monthIdx: number; // 0..11
  amount: number; // сумма без договора за месяц
  share: number; // amount / monthlyLimitRub
}

export const LIMIT_MONTH_NAMES = [
  'январь',
  'февраль',
  'март',
  'апрель',
  'май',
  'июнь',
  'июль',
  'август',
  'сентябрь',
  'октябрь',
  'ноябрь',
  'декабрь',
];

export interface LimitReport {
  year: number;
  rows: MonthlyLimitMatrixRow[];
  totalWithoutContractByMonth: number[];
  totalContractByMonth: number[];
  missingDateCount: number;
  unspecifiedFormCount: number;
  exceedances: LimitExceedance[];
}

export function buildLimitReport(
  items: readonly LineItem[],
  suppliers: readonly Supplier[],
  year: number,
  monthlyLimitRub = 200_000,
): LimitReport {
  const supMap = new Map(suppliers.map((s) => [s.id, s]));
  const rowMap = new Map<string, MonthlyLimitMatrixRow>();
  const totalWithoutContractByMonth = new Array<number>(12).fill(0);
  const totalContractByMonth = new Array<number>(12).fill(0);
  let missingDateCount = 0;
  let unspecifiedFormCount = 0;

  for (const s of suppliers) {
    rowMap.set(s.id, {
      supplierId: s.id,
      supplierName: s.name,
      months: new Array<number>(12).fill(0),
      yearTotal: 0,
    });
  }

  for (const it of items) {
    const amount = it.totalAmount ?? 0;
    if (amount <= 0) continue;

    const form = classifyInvoiceForm(it.contractSpec);
    if (form === 'unspecified') unspecifiedFormCount += 1;

    const iso = parseInvoiceDateIso(it.invoiceNo, it.requestedDate || it.paidDate || it.receivedDate);
    if (!iso) {
      missingDateCount += 1;
      continue;
    }
    const y = Number(iso.slice(0, 4));
    const mIdx = Number(iso.slice(5, 7)) - 1;
    if (y !== year || mIdx < 0 || mIdx > 11) continue;

    if (form === 'without_contract') {
      totalWithoutContractByMonth[mIdx] = roundMoney(totalWithoutContractByMonth[mIdx] + amount);
      const supId = it.supplierId || 'unknown';
      const existing =
        rowMap.get(supId) ??
        ({
          supplierId: supId,
          supplierName: supMap.get(supId)?.name ?? 'Не указан',
          months: new Array<number>(12).fill(0),
          yearTotal: 0,
        } satisfies MonthlyLimitMatrixRow);
      existing.months[mIdx] = roundMoney(existing.months[mIdx] + amount);
      existing.yearTotal = roundMoney(existing.yearTotal + amount);
      rowMap.set(supId, existing);
    } else if (form === 'contract_spec') {
      totalContractByMonth[mIdx] = roundMoney(totalContractByMonth[mIdx] + amount);
    }
  }

  const rows = Array.from(rowMap.values()).filter((r) => r.yearTotal > 0 || supMap.has(r.supplierId));

  const exceedances: LimitExceedance[] = [];
  if (monthlyLimitRub > 0) {
    for (const r of rows) {
      r.months.forEach((amount, monthIdx) => {
        if (amount > monthlyLimitRub) {
          exceedances.push({
            supplierId: r.supplierId,
            supplierName: r.supplierName,
            monthIdx,
            amount,
            share: amount / monthlyLimitRub,
          });
        }
      });
    }
    exceedances.sort((a, b) => b.amount - a.amount);
  }

  return {
    year,
    rows,
    totalWithoutContractByMonth,
    totalContractByMonth,
    missingDateCount,
    unspecifiedFormCount,
    exceedances,
  };
}

export interface InvoiceDecision {
  usedInMonthRub: number;
  remainingBeforeRub: number;
  remainingAfterRub: number;
  shareAfter: number;
  verdict: 'without_contract' | 'specification' | 'limit_exceeded_no_contract' | 'enter_amount';
  message: string;
}

export function evaluateInvoiceLimit(params: {
  supplier?: Supplier;
  invoiceDateIso: string; // YYYY-MM-DD
  amountRub: number;
  items: readonly LineItem[];
  settings: LimitSettings;
}): InvoiceDecision {
  const { supplier, invoiceDateIso, amountRub, items, settings } = params;
  const targetYear = Number(invoiceDateIso.slice(0, 4));
  const targetMonth = Number(invoiceDateIso.slice(5, 7)) - 1;

  let usedInMonthRub = 0;
  for (const it of items) {
    if (!it.totalAmount || it.totalAmount <= 0) continue;
    if (classifyInvoiceForm(it.contractSpec) !== 'without_contract') continue;
    if (settings.mode === 'per_supplier' && supplier && it.supplierId !== supplier.id) continue;
    const iso = parseInvoiceDateIso(it.invoiceNo, it.requestedDate || it.paidDate || it.receivedDate);
    if (!iso) continue;
    if (Number(iso.slice(0, 4)) === targetYear && Number(iso.slice(5, 7)) - 1 === targetMonth) {
      usedInMonthRub = roundMoney(usedInMonthRub + it.totalAmount);
    }
  }

  const remainingBeforeRub = roundMoney(settings.monthlyLimitRub - usedInMonthRub);
  const remainingAfterRub = roundMoney(remainingBeforeRub - Math.max(amountRub, 0));
  const shareAfter = (usedInMonthRub + Math.max(amountRub, 0)) / settings.monthlyLimitRub;

  if (!amountRub || amountRub <= 0) {
    return {
      usedInMonthRub,
      remainingBeforeRub,
      remainingAfterRub,
      shareAfter,
      verdict: 'enter_amount',
      message: 'Укажите сумму счёта — решение рассчитается автоматически.',
    };
  }

  if (remainingAfterRub >= 0) {
    return {
      usedInMonthRub,
      remainingBeforeRub,
      remainingAfterRub,
      shareAfter,
      verdict: 'without_contract',
      message: `СЧЁТ БЕЗ ДОГОВОРА — укладывается в лимит (после счёта останется ${formatMoney(remainingAfterRub)} ₽).`,
    };
  }

  const over = formatMoney(-remainingAfterRub);
  if (supplier?.hasContract) {
    const cName = supplier.contractNo || 'действующему договору';
    return {
      usedInMonthRub,
      remainingBeforeRub,
      remainingAfterRub,
      shareAfter,
      verdict: 'specification',
      message: `СПЕЦИФИКАЦИЯ к ${cName} — лимит без договора превышен на ${over} ₽.`,
    };
  }

  return {
    usedInMonthRub,
    remainingBeforeRub,
    remainingAfterRub,
    shareAfter,
    verdict: 'limit_exceeded_no_contract',
    message: `ЛИМИТ ПРЕВЫШЕН на ${over} ₽, договора с поставщиком нет — нужен договор или другой поставщик.`,
  };
}
