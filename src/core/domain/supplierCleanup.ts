import { recordTombstone } from '../sync/mergeVault';
import type { VaultDocument } from './schema';

/** Сколько правил и позиций ссылаются на поставщика. */
export interface SupplierReferenceCounts {
  rules: number;
  items: number;
}

export interface SupplierRemovalResult {
  doc: VaultDocument;
  counts: SupplierReferenceCounts;
}

/** Правила подбора, ссылающиеся на поставщика (основной или альтернативный). */
export function rulesReferencingSupplier(doc: VaultDocument, supplierId: string) {
  return doc.rules.filter(
    (r) => r.primarySupplierId === supplierId || r.alternativeSupplierId === supplierId,
  );
}

/** Позиции, у которых поставщик выбран или переопределён вручную. */
export function itemsReferencingSupplier(doc: VaultDocument, supplierId: string) {
  return doc.items.filter(
    (it) => it.supplierId === supplierId || it.overrideSupplierId === supplierId,
  );
}

/** Числа для подтверждения удаления поставщика. */
export function countSupplierReferences(
  doc: VaultDocument,
  supplierId: string,
): SupplierReferenceCounts {
  return {
    rules: rulesReferencingSupplier(doc, supplierId).length,
    items: itemsReferencingSupplier(doc, supplierId).length,
  };
}

/**
 * Удаляет поставщика вместе со ссылками на него: правила подбора удаляются
 * (с надгробиями `rule`), у позиций очищаются supplierId/overrideSupplierId
 * и поднимается updatedAt, чтобы очистка разошлась при слиянии.
 */
export function removeSupplierWithReferences(
  doc: VaultDocument,
  supplierId: string,
  now = new Date().toISOString(),
): SupplierRemovalResult {
  const rules = rulesReferencingSupplier(doc, supplierId);
  const removedRuleIds = new Set(rules.map((r) => r.id));

  let tombstones = recordTombstone(doc.tombstones, 'supplier', supplierId, now);
  for (const id of removedRuleIds) {
    tombstones = recordTombstone(tombstones, 'rule', id, now);
  }

  let clearedItems = 0;
  const items = doc.items.map((item) => {
    if (item.supplierId !== supplierId && item.overrideSupplierId !== supplierId) return item;
    clearedItems += 1;
    const next = { ...item, updatedAt: now };
    if (next.supplierId === supplierId) delete next.supplierId;
    if (next.overrideSupplierId === supplierId) delete next.overrideSupplierId;
    return next;
  });

  return {
    doc: {
      ...doc,
      suppliers: doc.suppliers.filter((s) => s.id !== supplierId),
      rules: doc.rules.filter((r) => !removedRuleIds.has(r.id)),
      items,
      tombstones,
    },
    counts: { rules: rules.length, items: clearedItems },
  };
}
