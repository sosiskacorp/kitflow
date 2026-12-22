import type { AuditEntry, VaultDocument } from '../domain/schema';

function toTimeMs(iso?: string): number {
  if (!iso) return 0;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : 0;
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
 * Keeps the union of entities, preferring the latest `updatedAt` per memo/item.
 */
export function mergeVaultDocuments(
  local: VaultDocument,
  remote: VaultDocument,
): VaultDocument {
  const localMs = toTimeMs(local.updatedAt);
  const remoteMs = toTimeMs(remote.updatedAt);
  const remoteIsNewer = remoteMs > localMs;
  const newer = remoteIsNewer ? remote : local;

  return {
    schemaVersion: 1,
    updatedAt: newer.updatedAt,
    memos: mergeVersionedById(local.memos, remote.memos),
    items: mergeVersionedById(local.items, remote.items),
    suppliers: mergeSimpleById(local.suppliers, remote.suppliers, remoteIsNewer),
    rules: mergeSimpleById(local.rules, remote.rules, remoteIsNewer),
    signature: newer.signature,
    limits: newer.limits,
    security: newer.security,
    auditLog: mergeAuditLogs(local.auditLog, remote.auditLog),
  };
}
