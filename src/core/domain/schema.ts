import { z } from 'zod';

export const ITEM_STATUSES = [
  'draft',
  'to_order',
  'requested',
  'invoiced',
  'paid',
  'partial_received',
  'received',
  'in_stock',
  'cancelled',
] as const;

export const ItemStatusSchema = z.enum(ITEM_STATUSES);
export type ItemStatus = z.infer<typeof ItemStatusSchema>;

export const STATUS_META: Record<
  ItemStatus,
  { label: string; shortLabel: string; tone: 'neutral' | 'info' | 'warn' | 'success' | 'danger' }
> = {
  draft: { label: 'Черновик', shortLabel: 'Черновик', tone: 'neutral' },
  to_order: { label: 'К заказу', shortLabel: 'К заказу', tone: 'info' },
  requested: { label: 'Запрос отправлен (заказано)', shortLabel: 'Заказано', tone: 'warn' },
  invoiced: { label: 'Счёт получен', shortLabel: 'Счёт', tone: 'warn' },
  paid: { label: 'Оплачено', shortLabel: 'Оплачено', tone: 'info' },
  partial_received: { label: 'Частично на складе', shortLabel: 'Частично', tone: 'danger' },
  received: { label: 'Закрыто / На складе', shortLabel: 'Принято', tone: 'success' },
  in_stock: { label: 'В наличии на складе', shortLabel: 'Склад', tone: 'success' },
  cancelled: { label: 'Отменено', shortLabel: 'Отмена', tone: 'neutral' },
};

/** Only `to_order` items go into active supplier order baskets and generated request letters. */
export function isActiveForOrder(status: ItemStatus): boolean {
  return status === 'to_order';
}

export function isOrderedOrClosed(status: ItemStatus): boolean {
  return (
    status === 'requested' ||
    status === 'invoiced' ||
    status === 'paid' ||
    status === 'partial_received' ||
    status === 'received' ||
    status === 'in_stock' ||
    status === 'cancelled'
  );
}

export const AttachmentRefSchema = z.object({
  id: z.string(),
  fileName: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number().nonnegative(),
  sha256: z.string(),
  uploadedAt: z.string(),
});
export type AttachmentRef = z.infer<typeof AttachmentRefSchema>;

export const RequestMemoSchema = z.object({
  id: z.string(),
  seqNo: z.number().int().positive().optional(),
  ovsNo: z.string().optional(),
  number: z.string().min(1),
  date: z.string().optional(), // YYYY-MM-DD
  incomingNo: z.string().optional(),
  department: z.string().default(''),
  author: z.string().optional(),
  note: z.string().optional(),
  attachment: AttachmentRefSchema.optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type RequestMemo = z.infer<typeof RequestMemoSchema>;

export const LineItemSchema = z.object({
  id: z.string(),
  memoId: z.string(),
  status: ItemStatusSchema,
  recipient: z.string().optional(), // Для кого (ФИО)
  name: z.string().min(1),
  size: z.string().optional(),
  qty: z.number().positive(),
  unit: z.string().default('шт.'),
  article: z.string().optional(),
  note: z.string().optional(),
  checkStock: z.boolean().optional(),
  overrideSupplierId: z.string().optional(),
  ticketNo: z.string().optional(), // Номер заявки с хелпдеска (HD)
  // Procurement / Journal fields (full УПД VAT breakdown, exact kopecks)
  supplierId: z.string().optional(),
  requestedDate: z.string().optional(), // YYYY-MM-DD
  vatRate: z.number().min(0).max(100).optional(), // 22, 20, 10, 7, 5, or 0 ("Без НДС")
  unitPriceExVat: z.number().nonnegative().optional(), // Цена без НДС, ₽
  sumExVat: z.number().nonnegative().optional(), // Сумма без НДС, ₽
  vatAmount: z.number().nonnegative().optional(), // Сумма НДС, ₽
  unitPriceVat: z.number().nonnegative().optional(), // Цена с НДС, ₽
  totalAmount: z.number().nonnegative().optional(), // Сумма с НДС, ₽
  invoiceNo: z.string().optional(), // "Счёт № 123 от 15.12.2026"
  contractSpec: z.string().optional(), // "без договора" / "Спецификация № 5"
  deliveryTerm: z.string().optional(),
  paidDate: z.string().optional(),
  receivedQty: z.number().nonnegative().optional(),
  receivedDate: z.string().optional(),
  updNo: z.string().optional(),
  journalComment: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type LineItem = z.infer<typeof LineItemSchema>;

export const SupplierSchema = z.object({
  id: z.string(),
  name: z.string().min(1),
  workForm: z.string().default('Без договора, по счёту'),
  assortment: z.string().default(''),
  email: z.string().default(''),
  letterPhrase: z
    .string()
    .default('Просим выставить счёт на оплату и сообщить срок поставки и наличие в нужных размерах:'),
  hasContract: z.boolean().default(false),
  contractNo: z.string().default(''),
  contractDate: z.string().optional(), // YYYY-MM-DD
  sortOrder: z.number().int().default(100),
  updatedAt: z.string().optional(), // выставляется при восстановлении после удаления
});
export type Supplier = z.infer<typeof SupplierSchema>;

export const MatchingRuleSchema = z.object({
  id: z.string(),
  keyword: z.string().min(1),
  group: z.string().default('Прочее'),
  primarySupplierId: z.string(),
  alternativeSupplierId: z.string().optional(),
  hint: z.string().default(''),
  updatedAt: z.string().optional(), // выставляется при восстановлении после удаления
});
export type MatchingRule = z.infer<typeof MatchingRuleSchema>;

export const SignatureSettingsSchema = z.object({
  organization: z.string().default('Организация'),
  fullName: z.string().default(''),
  position: z.string().default('специалист по закупкам'),
  phone: z.string().default(''),
  email: z.string().default(''),
});
export type SignatureSettings = z.infer<typeof SignatureSettingsSchema>;

export const LimitSettingsSchema = z.object({
  monthlyLimitRub: z.number().positive().default(200_000),
  mode: z.enum(['per_supplier', 'global']).default('per_supplier'),
  warningThreshold: z.number().min(0.1).max(1).default(0.8),
  activeYear: z.number().int().min(2020).max(2100).default(2026),
});
export type LimitSettings = z.infer<typeof LimitSettingsSchema>;

export const SecuritySettingsSchema = z.object({
  autoLockMinutes: z.number().int().min(0).max(43_200).default(0),
  lockOnHidden: z.boolean().default(false),
  privacyModeDefault: z.boolean().default(false),
  sessionPolicyVersion: z.number().int().min(1).optional(),
});
export type SecuritySettings = z.infer<typeof SecuritySettingsSchema>;

export const ProductCardSchema = z.object({
  id: z.string(),
  normalizedName: z.string().min(1),
  displayName: z.string().min(1),
  article: z.string().optional(),
  description: z.string().optional(),
  specs: z.string().optional(),
  sourceUrl: z.string().optional(),
  imageDataUrl: z.string().optional(), // Compressed WebP/JPEG data URL (~15-30 KB)
  updatedAt: z.string(),
});
export type ProductCard = z.infer<typeof ProductCardSchema>;

export const AuditEntrySchema = z.object({
  seq: z.number().int().positive(),
  ts: z.string(),
  action: z.string(),
  entityType: z.string(),
  entityId: z.string(),
  summary: z.string(),
  prevHash: z.string(),
  hash: z.string(),
});
export type AuditEntry = z.infer<typeof AuditEntrySchema>;

export const TombstoneKindSchema = z.enum(['memo', 'item', 'rule', 'supplier']);
export type TombstoneKind = z.infer<typeof TombstoneKindSchema>;

/** Надгробие удалённой записи: не даёт ей вернуться при синхронизации с другим устройством. */
export const TombstoneSchema = z.object({
  id: z.string(),
  kind: TombstoneKindSchema,
  deletedAt: z.string(),
});
export type Tombstone = z.infer<typeof TombstoneSchema>;

export const VaultDocumentSchema = z.object({
  schemaVersion: z.literal(1),
  updatedAt: z.string(),
  memos: z.array(RequestMemoSchema),
  items: z.array(LineItemSchema),
  suppliers: z.array(SupplierSchema),
  rules: z.array(MatchingRuleSchema),
  tombstones: z.array(TombstoneSchema).default([]),
  signature: SignatureSettingsSchema,
  limits: LimitSettingsSchema,
  security: SecuritySettingsSchema,
  auditLog: z.array(AuditEntrySchema),
});
export type VaultDocument = z.infer<typeof VaultDocumentSchema>;

export const EncryptedEnvelopeSchema = z.object({
  v: z.literal(1),
  alg: z.literal('AES-256-GCM'),
  iv: z.string(),
  ciphertext: z.string(),
  aad: z.string(),
});
export type EncryptedEnvelope = z.infer<typeof EncryptedEnvelopeSchema>;

export const VaultHeaderSchema = z.object({
  v: z.literal(1),
  kdf: z.literal('PBKDF2-SHA256'),
  iterations: z.number().int().min(10_000),
  salt: z.string(),
  wrappedDekIv: z.string(),
  wrappedDekCiphertext: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type VaultHeader = z.infer<typeof VaultHeaderSchema>;

export const PortableVaultFileSchema = z.object({
  format: z.literal('SIZVAULT'),
  version: z.literal(1),
  header: VaultHeaderSchema,
  payload: EncryptedEnvelopeSchema,
  exportedAt: z.string(),
});
export type PortableVaultFile = z.infer<typeof PortableVaultFileSchema>;

export const UNIT_OPTIONS = ['шт.', 'пар', 'пара', 'компл.', 'уп.', 'мл'] as const;
export const VAT_RATE_OPTIONS = [22, 20, 10, 7, 5, 0] as const;

export function formatVatLabel(rate?: number): string {
  if (rate === 0) return 'Без НДС';
  if (rate === undefined || !Number.isFinite(rate)) return '22%';
  return `${rate}%`;
}

export interface VatBreakdown {
  vatRate: number;
  unitPriceExVat: number;
  sumExVat: number;
  vatAmount: number;
  unitPriceVat: number;
  totalAmount: number;
}

/**
 * Bidirectional exact-kopeck VAT calculator matching the official Russian УПД form.
 * Guarantees `roundMoney(sumExVat + vatAmount) === totalAmount`.
 */
export function computeVatBreakdown(params: {
  qty: number;
  vatRate: number;
  source: 'priceExVat' | 'sumExVat' | 'priceVat' | 'totalVat';
  value: number;
}): VatBreakdown {
  const safeQty = Number.isFinite(params.qty) && params.qty > 0 ? params.qty : 0;
  const vatRate = Number.isFinite(params.vatRate) && params.vatRate >= 0 ? params.vatRate : 0;
  const v = Number.isFinite(params.value) && params.value >= 0 ? params.value : 0;
  const factor = 1 + vatRate / 100;

  if (params.source === 'priceExVat') {
    const unitPriceExVat = roundMoney(v);
    const sumExVat = roundMoney(unitPriceExVat * safeQty);
    const vatAmount = vatRate > 0 ? roundMoney(sumExVat * (vatRate / 100)) : 0;
    const totalAmount = roundMoney(sumExVat + vatAmount);
    const unitPriceVat = safeQty > 0 ? roundMoney(totalAmount / safeQty) : roundMoney(unitPriceExVat * factor);
    return { vatRate, unitPriceExVat, sumExVat, vatAmount, unitPriceVat, totalAmount };
  }

  if (params.source === 'sumExVat') {
    const sumExVat = roundMoney(v);
    const vatAmount = vatRate > 0 ? roundMoney(sumExVat * (vatRate / 100)) : 0;
    const totalAmount = roundMoney(sumExVat + vatAmount);
    const unitPriceExVat = safeQty > 0 ? roundMoney(sumExVat / safeQty) : 0;
    const unitPriceVat = safeQty > 0 ? roundMoney(totalAmount / safeQty) : 0;
    return { vatRate, unitPriceExVat, sumExVat, vatAmount, unitPriceVat, totalAmount };
  }

  const totalAmount =
    params.source === 'priceVat' ? roundMoney(roundMoney(v) * safeQty) : roundMoney(v);
  const sumExVat = vatRate > 0 ? roundMoney(totalAmount / factor) : totalAmount;
  const vatAmount = roundMoney(totalAmount - sumExVat);
  const unitPriceExVat = safeQty > 0 ? roundMoney(sumExVat / safeQty) : 0;
  const unitPriceVat = safeQty > 0 ? roundMoney(totalAmount / safeQty) : roundMoney(v);
  return { vatRate, unitPriceExVat, sumExVat, vatAmount, unitPriceVat, totalAmount };
}

export function makeId(prefix = 'id'): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}-${crypto.randomUUID()}`;
  }
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
}

export function todayIsoDate(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function formatRuDate(iso?: string): string {
  if (!iso) return '';
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(iso);
  if (!m) return iso;
  return `${m[3]}.${m[2]}.${m[1]}`;
}

/** Rounds a monetary value cleanly to 2 decimal places (exact kopecks). */
export function roundMoney(val: number): number {
  if (!Number.isFinite(val)) return 0;
  return Math.round((val + Number.EPSILON) * 100) / 100;
}

/** Formats a monetary value in Russian locale strictly to 2 decimal places (e.g. "12 345,67"). */
export function formatMoney(val?: number): string {
  if (val === undefined || val === null || !Number.isFinite(val)) return '';
  return roundMoney(val).toLocaleString('ru-RU', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
}

/** Formats a monetary value with ruble sign strictly to kopecks (e.g. "12 345,67 ₽"). */
export function formatRub(val?: number): string {
  const f = formatMoney(val);
  return f ? `${f} ₽` : '—';
}
