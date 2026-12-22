import type { LineItem, MatchingRule, RequestMemo, Supplier } from '../domain/schema';

export interface MatchResult {
  rule?: MatchingRule;
  autoSupplierId?: string;
  effectiveSupplierId?: string;
  alternativeSupplierId?: string;
  hint: string;
  isUnmatched: boolean;
  isOverridden: boolean;
}

/**
 * Exact equivalent of the Excel «Подбор» longest-keyword matcher:
 * score = keyword.length * 1000 + ruleIndex (case-insensitive substring match).
 */
export function matchSupplierForItem(
  itemName: string,
  rules: readonly MatchingRule[],
  overrideSupplierId?: string,
  storedSupplierId?: string,
): MatchResult {
  const lower = itemName.toLowerCase();
  let bestScore = -1;
  let bestRule: MatchingRule | undefined;

  for (let i = 0; i < rules.length; i++) {
    const rule = rules[i];
    const kw = rule.keyword.trim().toLowerCase();
    if (!kw) continue;
    if (lower.includes(kw)) {
      const score = kw.length * 1000 + i;
      if (score > bestScore) {
        bestScore = score;
        bestRule = rule;
      }
    }
  }

  const autoSupplierId = bestRule?.primarySupplierId;
  const effectiveSupplierId = overrideSupplierId || storedSupplierId || autoSupplierId;
  return {
    rule: bestRule,
    autoSupplierId,
    effectiveSupplierId,
    alternativeSupplierId: bestRule?.alternativeSupplierId,
    hint: bestRule?.hint ?? '',
    isUnmatched: !effectiveSupplierId,
    isOverridden: Boolean(overrideSupplierId && overrideSupplierId !== autoSupplierId),
  };
}

export interface PriceHint {
  unitPriceRub: number;
  totalAmountRub: number;
  qty: number;
  invoiceNo?: string;
  supplierName?: string;
  date?: string;
  itemName: string;
}

export function findLastPriceHint(
  itemName: string,
  items: readonly LineItem[],
  suppliers: readonly Supplier[],
): PriceHint | null {
  const words = itemName
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s-]/gu, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 4);
  if (words.length === 0) return null;

  const supMap = new Map(suppliers.map((s) => [s.id, s.name]));
  let best: { score: number; date: string; hint: PriceHint } | null = null;

  for (const it of items) {
    if (!it.totalAmount || it.totalAmount <= 0 || !it.qty || it.qty <= 0) continue;
    const cand = it.name.toLowerCase();
    let score = 0;
    for (const w of words) {
      if (cand.includes(w)) score += w.length;
    }
    if (score < 4) continue;
    const dateKey = it.receivedDate || it.paidDate || it.requestedDate || it.updatedAt || '';
    if (!best || score > best.score || (score === best.score && dateKey > best.date)) {
      best = {
        score,
        date: dateKey,
        hint: {
          unitPriceRub: Math.round((it.totalAmount / it.qty) * 100) / 100,
          totalAmountRub: it.totalAmount,
          qty: it.qty,
          invoiceNo: it.invoiceNo,
          supplierName: it.supplierId ? supMap.get(it.supplierId) : undefined,
          date: dateKey.slice(0, 10),
          itemName: it.name,
        },
      };
    }
  }
  return best?.hint ?? null;
}

export interface DuplicateWarning {
  type: 'duplicate_memo' | 'overlapping_item';
  message: string;
  relatedMemoNumber: string;
}

function normalizeMemoNo(num: string): string {
  return num.toLowerCase().replace(/\s+/g, '').replace(/[—–]/g, '-');
}

export function detectDuplicates(
  memoNumber: string,
  draftItems: readonly { name: string; size?: string; qty: number }[],
  existingMemos: readonly RequestMemo[],
  existingItems: readonly LineItem[],
): DuplicateWarning[] {
  const warnings: DuplicateWarning[] = [];
  const normNum = normalizeMemoNo(memoNumber);

  if (normNum && !normNum.endsWith('б/н') && !normNum.endsWith('-')) {
    const dupMemo = existingMemos.find((m) => normalizeMemoNo(m.number) === normNum);
    if (dupMemo) {
      warnings.push({
        type: 'duplicate_memo',
        relatedMemoNumber: dupMemo.number,
        message: `Заявка с номером «${dupMemo.number}» уже есть в базе.`,
      });
    }
  }

  const memoById = new Map(existingMemos.map((m) => [m.id, m]));
  const seenKeys = new Set<string>();
  for (const di of draftItems) {
    const key = `${di.name.trim().toLowerCase()}|${(di.size ?? '').trim().toLowerCase()}|${di.qty}`;
    if (!di.name.trim() || seenKeys.has(key)) continue;
    const hit = existingItems.find(
      (ei) =>
        ei.status !== 'cancelled' &&
        ei.name.trim().toLowerCase() === di.name.trim().toLowerCase() &&
        (ei.size ?? '').trim().toLowerCase() === (di.size ?? '').trim().toLowerCase() &&
        ei.qty === di.qty,
    );
    if (hit) {
      const m = memoById.get(hit.memoId);
      if (m && normalizeMemoNo(m.number) !== normNum) {
        seenKeys.add(key);
        warnings.push({
          type: 'overlapping_item',
          relatedMemoNumber: m.number,
          message: `Совпадает с позицией в СЗ ${m.number}: «${di.name}»${di.size ? ` (р. ${di.size})` : ''} — ${di.qty} шт. Проверьте, не дубль ли.`,
        });
      }
    }
  }

  return warnings;
}
