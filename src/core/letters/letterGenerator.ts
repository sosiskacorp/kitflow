import {
  formatRuDate,
  isActiveForOrder,
  type LineItem,
  type RequestMemo,
  type SignatureSettings,
  type Supplier,
} from '../domain/schema';
import { matchSupplierForItem } from '../matching/matcher';
import type { MatchingRule } from '../domain/schema';

export interface OrderBasketGroup {
  supplier: Supplier;
  items: LineItem[];
  partialDeliveries: LineItem[];
  totalQty: number;
}

export function buildOrderBaskets(params: {
  items: readonly LineItem[];
  suppliers: readonly Supplier[];
  rules: readonly MatchingRule[];
}): OrderBasketGroup[] {
  const { items, suppliers, rules } = params;
  const supMap = new Map(suppliers.map((s) => [s.id, s]));
  const bucket = new Map<string, { items: LineItem[]; partial: LineItem[] }>();

  for (const it of items) {
    const m = matchSupplierForItem(it.name, rules, it.overrideSupplierId, it.supplierId);
    if (!m.effectiveSupplierId) continue;
    const entry = bucket.get(m.effectiveSupplierId) ?? { items: [], partial: [] };
    if (isActiveForOrder(it.status)) {
      entry.items.push(it);
      bucket.set(m.effectiveSupplierId, entry);
    } else if (it.status === 'partial_received') {
      entry.partial.push(it);
      bucket.set(m.effectiveSupplierId, entry);
    }
  }

  const groups: OrderBasketGroup[] = [];
  for (const [supId, { items: groupItems, partial }] of bucket.entries()) {
    const sup = supMap.get(supId);
    if (!sup) continue;
    if (groupItems.length === 0 && partial.length === 0) continue;
    groups.push({
      supplier: sup,
      items: groupItems,
      partialDeliveries: partial,
      totalQty: groupItems.reduce((acc, it) => acc + it.qty, 0),
    });
  }

  return groups.sort((a, b) => a.supplier.sortOrder - b.supplier.sortOrder);
}

export function formatMemoLabel(memo?: RequestMemo): string {
  if (!memo) return 'заявка без номера';
  const parts = [memo.number];
  if (memo.date) parts.push(`от ${formatRuDate(memo.date)}`);
  const base = parts.join(' ');
  return memo.department ? `${base} (${memo.department})` : base;
}

export interface GeneratedLetter {
  to: string;
  subject: string;
  body: string;
  itemIds: string[];
}

export function generateSupplierLetter(params: {
  group: OrderBasketGroup;
  memos: readonly RequestMemo[];
  signature: SignatureSettings;
  includePartialReminder?: boolean;
}): GeneratedLetter {
  const { group, memos, signature, includePartialReminder = true } = params;
  const memoMap = new Map(memos.map((m) => [m.id, m]));

  const lines: string[] = ['Добрый день!', group.supplier.letterPhrase];

  // Sort items by memo date/number for deterministic output
  const sortedItems = [...group.items].sort((a, b) => {
    const ma = memoMap.get(a.memoId);
    const mb = memoMap.get(b.memoId);
    const keyA = `${ma?.date ?? ''}|${ma?.number ?? ''}`;
    const keyB = `${mb?.date ?? ''}|${mb?.number ?? ''}`;
    return keyA.localeCompare(keyB, 'ru');
  });

  let currentLabel = '';
  let idx = 0;
  for (const it of sortedItems) {
    const lbl = formatMemoLabel(memoMap.get(it.memoId));
    if (lbl !== currentLabel) {
      lines.push('');
      lines.push(`По СЗ ${lbl}:`);
      currentLabel = lbl;
    }
    idx += 1;
    const sizePart = it.size ? ` (р. ${it.size})` : '';
    lines.push(`${idx}. ${it.name}${sizePart} — ${it.qty} ${it.unit}`);
  }

  if (includePartialReminder && group.partialDeliveries.length > 0) {
    lines.push('');
    lines.push('Дополнительно просим уточнить сроки допоставки по ранее недопоставленным позициям:');
    for (const p of group.partialDeliveries) {
      const m = memoMap.get(p.memoId);
      const debt = Math.max(0, p.qty - (p.receivedQty ?? 0));
      const spec = p.contractSpec ? ` (${p.contractSpec})` : '';
      const sz = p.size ? ` р. ${p.size}` : '';
      lines.push(
        `- ${p.name}${sz} — осталось ${debt} из ${p.qty} ${p.unit}${spec}${m ? `, СЗ ${m.number}` : ''}`,
      );
    }
  }

  lines.push('');
  lines.push('Заранее благодарим за оперативный ответ.');
  lines.push('С уважением,');
  if (signature.fullName) lines.push(signature.fullName);
  const posOrg = [signature.position, signature.organization].filter(Boolean).join(', ');
  if (posOrg) lines.push(posOrg);
  const contact = [signature.phone, signature.email].filter(Boolean).join(', ');
  if (contact) lines.push(contact);

  const subject = signature.organization
    ? `Заявка на поставку спецодежды / СИЗ — ${signature.organization}`
    : 'Заявка на поставку спецодежды / СИЗ';

  return {
    to: group.supplier.email,
    subject,
    body: lines.join('\n'),
    itemIds: sortedItems.map((it) => it.id),
  };
}

export function buildMailtoHref(letter: GeneratedLetter): string {
  const to = encodeURIComponent(letter.to.trim());
  const subject = encodeURIComponent(letter.subject);
  // Keep mailto body concise so mail clients don't truncate on Windows
  const shortBody = letter.body.length > 1600 ? `${letter.body.slice(0, 1600)}\n...` : letter.body;
  return `mailto:${to}?subject=${subject}&body=${encodeURIComponent(shortBody)}`;
}

function encodeMimeHeaderUtf8(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = '';
  for (const b of bytes) binary += String.fromCharCode(b);
  return `=?UTF-8?B?${btoa(binary)}?=`;
}

/** Generates a standards-compliant RFC-5322 `.eml` draft that opens cleanly in Outlook/Thunderbird. */
export function buildEmlContent(letter: GeneratedLetter): string {
  const bodyBytes = new TextEncoder().encode(letter.body.replace(/\r?\n/g, '\r\n'));
  let binary = '';
  for (const b of bodyBytes) binary += String.fromCharCode(b);
  const b64 = btoa(binary).replace(/(.{76})/g, '$1\r\n');

  const headers = [
    `To: ${letter.to || ''}`,
    `Subject: ${encodeMimeHeaderUtf8(letter.subject)}`,
    'X-Unsent: 1',
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    b64,
  ];
  return headers.join('\r\n');
}
