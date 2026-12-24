import type {
  AuditEntry,
  LineItem,
  MatchingRule,
  RequestMemo,
  Supplier,
  Tombstone,
  TombstoneKind,
  VaultDocument,
} from '../domain/schema';

/** Сколько дней храним надгробия удалённых записей. */
export const TOMBSTONE_RETENTION_DAYS = 180;
const TOMBSTONE_RETENTION_MS = TOMBSTONE_RETENTION_DAYS * 24 * 60 * 60 * 1000;

/** Добавляет надгробие удалённой записи, заменяя прежнее для той же записи. */
export function recordTombstone(
  tombstones: Tombstone[] | undefined,
  kind: TombstoneKind,
  id: string,
  deletedAt = new Date().toISOString(),
): Tombstone[] {
  const rest = (tombstones ?? []).filter((t) => !(t.kind === kind && t.id === id));
  return [...rest, { id, kind, deletedAt }];
}

/** Снимает надгробия указанных записей (например, при отмене удаления). */
export function removeTombstones(
  tombstones: Tombstone[] | undefined,
  kind: TombstoneKind,
  ids: Iterable<string>,
): Tombstone[] {
  const idSet = new Set(ids);
  return (tombstones ?? []).filter((t) => !(t.kind === kind && idSet.has(t.id)));
}

function tombstoneKey(kind: TombstoneKind, id: string): string {
  return `${kind}:${id}`;
}

/** Объединяет надгробия двух устройств и удаляет устаревшие (старше 180 дней). */
function mergeTombstones(
  local: Tombstone[] | undefined,
  remote: Tombstone[] | undefined,
  nowMs = Date.now(),
): Tombstone[] {
  const map = new Map<string, Tombstone>();
  for (const t of [...(local ?? []), ...(remote ?? [])]) {
    const key = tombstoneKey(t.kind, t.id);
    const existing = map.get(key);
    if (!existing || toTimeMs(t.deletedAt) > toTimeMs(existing.deletedAt)) {
      map.set(key, t);
    }
  }
  const cutoff = nowMs - TOMBSTONE_RETENTION_MS;
  return [...map.values()].filter((t) => toTimeMs(t.deletedAt) >= cutoff);
}

function toTimeMs(iso?: string): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
}

/** Нормализованный номер заявки: обрезка, нижний регистр, без пробелов. */
export function normalizeMemoNumber(value?: string): string {
  return (value ?? '').trim().toLowerCase().replace(/\s+/g, '');
}

/** Номера-заглушки, означающие «номера нет»: не склеиваем по ним разные заявки. */
const PLACEHOLDER_MEMO_NUMBERS = new Set([
  'б/н',
  'бн',
  'б.н.',
  'б.н',
  'безномера',
  'без-номера',
  'безн',
  'нет',
  'н/д',
  'n/a',
  'na',
  '-',
  '--',
  '—',
  '–',
]);

/** true, если номер пустой или заглушка («б/н», «без номера», «—» и т. п.). */
export function isPlaceholderMemoNumber(value?: string): boolean {
  const normalized = normalizeMemoNumber(value);
  return normalized.length === 0 || PLACEHOLDER_MEMO_NUMBERS.has(normalized);
}

/** Нормализованный текстовый ключ: обрезка, схлопывание пробелов, нижний регистр, ё→е. */
export function normalizeTextKey(value?: string): string {
  return (value ?? '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase()
    .replace(/ё/g, 'е');
}

/** Нормализованное название поставщика — ключ для склейки дублей. */
export function normalizeSupplierName(value?: string): string {
  return normalizeTextKey(value);
}

function hasValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  return true;
}

const META_FIELDS = new Set(['id', 'createdAt', 'updatedAt']);

/** Число заполненных полей записи (без id/дат) — «полнота» для выбора канонической копии. */
function completenessOf(record: object): number {
  let score = 0;
  for (const [key, value] of Object.entries(record)) {
    if (META_FIELDS.has(key)) continue;
    if (hasValue(value)) score += 1;
  }
  return score;
}

/** Заполняет пустые поля target значениями из source (кроме id). */
function fillMissingFields<T extends object>(target: T, source: T): T {
  const result = { ...target } as Record<string, unknown>;
  for (const [key, value] of Object.entries(source)) {
    if (key === 'id') continue;
    if (!hasValue(result[key]) && hasValue(value)) {
      result[key] = value;
    }
  }
  return result as T;
}

/** Каноническая запись группы: самая полная, при равенстве — самая ранняя, затем по id. */
function pickCanonical<T extends { id: string; createdAt: string }>(group: T[]): T {
  return [...group].sort((a, b) => {
    const byCompleteness = completenessOf(b) - completenessOf(a);
    if (byCompleteness !== 0) return byCompleteness;
    const byCreated = toTimeMs(a.createdAt) - toTimeMs(b.createdAt);
    if (byCreated !== 0) return byCreated;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  })[0];
}

/** Каноническая запись группы без дат (поставщики, правила): самая полная, затем по id. */
function pickCanonicalByCompleteness<T extends { id: string }>(group: T[]): T {
  return [...group].sort((a, b) => {
    const byCompleteness = completenessOf(b) - completenessOf(a);
    if (byCompleteness !== 0) return byCompleteness;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  })[0];
}

/** Ключ «одинаковой» позиции внутри заявки. */
export function itemIdentityKey(
  item: Pick<LineItem, 'name' | 'size' | 'qty' | 'unit' | 'article'>,
): string {
  return [
    normalizeMemoNumber(item.name),
    normalizeMemoNumber(item.size),
    String(item.qty),
    normalizeMemoNumber(item.unit),
    normalizeMemoNumber(item.article),
  ].join('|');
}

/**
 * Склейка дублей: заявки с одинаковым нормализованным номером схлопываются в одну
 * каноническую (id канонической сохраняется, позиции перенаправляются на неё,
 * недостающие поля добираются из дублей). Одинаковые позиции склеиваются только
 * между копиями заявки (разные исходные memoId), поэтому несколько одинаковых строк
 * внутри одной исходной заявки сохраняются.
 * Поставщики склеиваются по нормализованному названию (ссылки из правил и позиций
 * перенаправляются на канонический id), правила — по нормализованному ключевому слову
 * и тому же основному поставщику.
 * Функция идемпотентна: повторный вызов не меняет результат.
 */
export function normalizeVaultDocument(doc: VaultDocument): VaultDocument {
  // Поставщики: дубли с одинаковым нормализованным названием (созданные на разных
  // устройствах с разными id) схлопываются в одну каноническую запись.
  const supplierGroups = new Map<string, Supplier[]>();
  const supplierGroupOrder: string[] = [];
  for (const supplier of doc.suppliers) {
    const normalized = normalizeSupplierName(supplier.name);
    const key = normalized ? `name:${normalized}` : `id:${supplier.id}`;
    const group = supplierGroups.get(key);
    if (group) {
      group.push(supplier);
    } else {
      supplierGroups.set(key, [supplier]);
      supplierGroupOrder.push(key);
    }
  }

  const supplierIdRemap = new Map<string, string>();
  const suppliers: Supplier[] = [];
  for (const key of supplierGroupOrder) {
    const group = supplierGroups.get(key) ?? [];
    if (group.length === 0) continue;
    const canonical = pickCanonicalByCompleteness(group);
    let merged: Supplier = canonical;
    for (const other of group) {
      if (other.id === canonical.id) continue;
      merged = fillMissingFields(merged, other);
      supplierIdRemap.set(other.id, canonical.id);
    }
    suppliers.push(merged);
  }

  const remapSupplierId = (id: string): string => supplierIdRemap.get(id) ?? id;

  const memoGroups = new Map<string, RequestMemo[]>();
  const groupOrder: string[] = [];
  for (const memo of doc.memos) {
    const normalized = normalizeMemoNumber(memo.number);
    const key = isPlaceholderMemoNumber(memo.number) ? `id:${memo.id}` : `no:${normalized}`;
    const group = memoGroups.get(key);
    if (group) {
      group.push(memo);
    } else {
      memoGroups.set(key, [memo]);
      groupOrder.push(key);
    }
  }

  const memoIdRemap = new Map<string, string>();
  const memos: RequestMemo[] = [];
  for (const key of groupOrder) {
    const group = memoGroups.get(key) ?? [];
    if (group.length === 0) continue;
    const canonical = pickCanonical(group);
    let merged: RequestMemo = canonical;
    for (const other of group) {
      if (other.id === canonical.id) continue;
      merged = fillMissingFields(merged, other);
      memoIdRemap.set(other.id, canonical.id);
    }
    for (const member of group) {
      if (toTimeMs(member.updatedAt) > toTimeMs(merged.updatedAt)) {
        merged = { ...merged, updatedAt: member.updatedAt };
      }
      if (toTimeMs(member.createdAt) < toTimeMs(merged.createdAt)) {
        merged = { ...merged, createdAt: member.createdAt };
      }
    }
    memos.push(merged);
  }

  // Позиции: одинаковые строки из разных исходных копий одной заявки склеиваются
  // попарно (по порядку), сохраняя максимальное число таких строк в одной копии.
  // Дубликаты внутри одной исходной заявки (один и тот же memoId) — это разные
  // позиции, их не удаляем.
  interface ItemSourceGroup {
    firstPosition: number;
    items: LineItem[];
  }
  const itemBuckets = new Map<string, Map<string, ItemSourceGroup>>();
  const itemBucketOrder: string[] = [];
  let itemPosition = 0;
  for (const item of doc.items) {
    const memoId = memoIdRemap.get(item.memoId) ?? item.memoId;
    const remappedItem: LineItem = { ...item, memoId };
    if (item.supplierId !== undefined) {
      remappedItem.supplierId = remapSupplierId(item.supplierId);
    }
    if (item.overrideSupplierId !== undefined) {
      remappedItem.overrideSupplierId = remapSupplierId(item.overrideSupplierId);
    }
    const key = `${memoId}::${itemIdentityKey(remappedItem)}`;
    let sources = itemBuckets.get(key);
    if (!sources) {
      sources = new Map();
      itemBuckets.set(key, sources);
      itemBucketOrder.push(key);
    }
    let source = sources.get(item.memoId);
    if (!source) {
      source = { firstPosition: itemPosition, items: [] };
      sources.set(item.memoId, source);
    }
    source.items.push(remappedItem);
    itemPosition += 1;
  }

  const resolvedItemBuckets: { firstPosition: number; items: LineItem[] }[] = [];
  for (const key of itemBucketOrder) {
    const sources = itemBuckets.get(key);
    if (!sources) continue;
    let base: ItemSourceGroup | null = null;
    for (const source of sources.values()) {
      if (
        !base ||
        source.items.length > base.items.length ||
        (source.items.length === base.items.length &&
          source.firstPosition < base.firstPosition)
      ) {
        base = source;
      }
    }
    if (!base) continue;
    const mergedItems = base.items.map((item) => ({ ...item }));
    for (const source of sources.values()) {
      if (source === base) continue;
      for (let i = 0; i < source.items.length; i += 1) {
        const incoming = source.items[i];
        const existing = mergedItems[i];
        if (!existing) {
          mergedItems.push({ ...incoming });
          continue;
        }
        let merged = fillMissingFields(existing, incoming);
        if (toTimeMs(incoming.updatedAt) > toTimeMs(merged.updatedAt)) {
          merged = { ...merged, updatedAt: incoming.updatedAt };
        }
        if (toTimeMs(incoming.createdAt) < toTimeMs(merged.createdAt)) {
          merged = { ...merged, createdAt: incoming.createdAt };
        }
        mergedItems[i] = merged;
      }
    }
    resolvedItemBuckets.push({ firstPosition: base.firstPosition, items: mergedItems });
  }
  resolvedItemBuckets.sort((a, b) => a.firstPosition - b.firstPosition);
  const items: LineItem[] = resolvedItemBuckets.flatMap((bucket) => bucket.items);

  // Правила: перенаправляем ссылки на канонических поставщиков и склеиваем дубли
  // с одинаковым нормализованным ключевым словом и тем же основным поставщиком.
  const ruleGroups = new Map<string, MatchingRule[]>();
  const ruleGroupOrder: string[] = [];
  for (const rule of doc.rules) {
    const remappedRule: MatchingRule = {
      ...rule,
      primarySupplierId: remapSupplierId(rule.primarySupplierId),
    };
    if (rule.alternativeSupplierId !== undefined) {
      remappedRule.alternativeSupplierId = remapSupplierId(rule.alternativeSupplierId);
    }
    const keyword = normalizeTextKey(remappedRule.keyword);
    const key = keyword
      ? `kw:${keyword}|${remappedRule.primarySupplierId}`
      : `id:${remappedRule.id}`;
    const group = ruleGroups.get(key);
    if (group) {
      group.push(remappedRule);
    } else {
      ruleGroups.set(key, [remappedRule]);
      ruleGroupOrder.push(key);
    }
  }

  const rules: MatchingRule[] = [];
  for (const key of ruleGroupOrder) {
    const group = ruleGroups.get(key) ?? [];
    if (group.length === 0) continue;
    const canonical = pickCanonicalByCompleteness(group);
    let merged: MatchingRule = canonical;
    for (const other of group) {
      if (other.id === canonical.id) continue;
      merged = fillMissingFields(merged, other);
    }
    rules.push(merged);
  }

  return { ...doc, tombstones: doc.tombstones ?? [], memos, items, suppliers, rules };
}

/** Ищет существующую заявку с тем же нормализованным номером. */
export function findMemoByNumber(memos: RequestMemo[], number: string): RequestMemo | undefined {
  if (isPlaceholderMemoNumber(number)) return undefined;
  const target = normalizeMemoNumber(number);
  return memos.find((memo) => normalizeMemoNumber(memo.number) === target);
}

function mergeVersionedById<T extends { id: string; updatedAt: string }>(
  localList: T[],
  remoteList: T[],
): T[] {
  const map = new Map<string, T>();
  for (const item of localList) {
    map.set(item.id, item);
  }
  for (const remoteItem of remoteList) {
    const existing = map.get(remoteItem.id);
    if (!existing || toTimeMs(remoteItem.updatedAt) > toTimeMs(existing.updatedAt)) {
      map.set(remoteItem.id, remoteItem);
    }
  }
  return [...map.values()];
}

function mergeSimpleById<T extends { id: string }>(
  localList: T[],
  remoteList: T[],
  remoteIsNewer: boolean,
): T[] {
  const map = new Map<string, T>();
  const primary = remoteIsNewer ? localList : remoteList;
  const secondary = remoteIsNewer ? remoteList : localList;
  for (const item of primary) map.set(item.id, item);
  for (const item of secondary) map.set(item.id, item);
  return [...map.values()];
}

function mergeAuditLogs(localLog: AuditEntry[], remoteLog: AuditEntry[]): AuditEntry[] {
  const seen = new Set<string>();
  const combined: AuditEntry[] = [];
  for (const entry of [...localLog, ...remoteLog]) {
    const key = entry.hash || `${entry.seq}:${entry.ts}:${entry.action}:${entry.entityId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    combined.push(entry);
  }
  combined.sort((a, b) => {
    const diff = toTimeMs(a.ts) - toTimeMs(b.ts);
    return diff !== 0 ? diff : a.seq - b.seq;
  });
  return combined;
}

/**
 * Deterministic merge of two decrypted VaultDocument snapshots.
 * Keeps the union of entities, preferring the latest `updatedAt` per memo/item,
 * then collapses duplicate memos (same memo number) and identical items.
 */
export function mergeVaultDocuments(
  local: VaultDocument,
  remote: VaultDocument,
): VaultDocument {
  const localMs = toTimeMs(local.updatedAt);
  const remoteMs = toTimeMs(remote.updatedAt);
  const remoteIsNewer = remoteMs > localMs;
  const newer = remoteIsNewer ? remote : local;

  const mergedMemos = mergeVersionedById(local.memos, remote.memos);
  const mergedItems = mergeVersionedById(local.items, remote.items);
  const mergedSuppliers = mergeSimpleById(local.suppliers, remote.suppliers, remoteIsNewer);
  const mergedRules = mergeSimpleById(local.rules, remote.rules, remoteIsNewer);

  // Восстановленная запись (отмена удаления) новее своего надгробия — надгробие снимаем,
  // чтобы после слияния с устройством, где удаление ещё помнят, запись не пропала снова.
  const entityUpdatedAtMs = (kind: TombstoneKind, id: string): number | null => {
    if (kind === 'memo') {
      const found = mergedMemos.find((m) => m.id === id);
      return found ? toTimeMs(found.updatedAt) : null;
    }
    if (kind === 'item') {
      const found = mergedItems.find((it) => it.id === id);
      return found ? toTimeMs(found.updatedAt) : null;
    }
    if (kind === 'supplier') {
      const found = mergedSuppliers.find((s) => s.id === id);
      return found ? toTimeMs(found.updatedAt) : null;
    }
    const found = mergedRules.find((r) => r.id === id);
    return found ? toTimeMs(found.updatedAt) : null;
  };
  const tombstones = mergeTombstones(local.tombstones, remote.tombstones).filter((t) => {
    const entityMs = entityUpdatedAtMs(t.kind, t.id);
    if (entityMs === null) return true;
    return entityMs <= toTimeMs(t.deletedAt);
  });

  const deletedKeys = new Set(tombstones.map((t) => tombstoneKey(t.kind, t.id)));
  const alive = <T extends { id: string }>(list: T[], kind: TombstoneKind): T[] =>
    list.filter((entity) => !deletedKeys.has(tombstoneKey(kind, entity.id)));
  // Удалённая заявка уносит с собой и все свои позиции, даже добавленные на другом устройстве.
  const deletedMemoIds = new Set(
    tombstones.filter((t) => t.kind === 'memo').map((t) => t.id),
  );

  return normalizeVaultDocument({
    schemaVersion: 1,
    updatedAt: newer.updatedAt,
    memos: alive(mergedMemos, 'memo'),
    items: alive(mergedItems, 'item').filter((item) => !deletedMemoIds.has(item.memoId)),
    suppliers: alive(mergedSuppliers, 'supplier'),
    rules: alive(mergedRules, 'rule'),
    tombstones,
    signature: newer.signature,
    limits: newer.limits,
    security: newer.security,
    auditLog: mergeAuditLogs(local.auditLog, remote.auditLog),
  });
}
