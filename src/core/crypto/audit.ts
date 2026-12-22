import type { AuditEntry } from '../domain/schema';
import { sha256Hex } from './encoding';

const GENESIS_HASH = '0'.repeat(64);

function canonicalPayload(entry: Omit<AuditEntry, 'hash'>): string {
  return JSON.stringify({
    seq: entry.seq,
    ts: entry.ts,
    action: entry.action,
    entityType: entry.entityType,
    entityId: entry.entityId,
    summary: entry.summary,
    prevHash: entry.prevHash,
  });
}

export async function appendAuditEntry(
  log: readonly AuditEntry[],
  action: string,
  entityType: string,
  entityId: string,
  summary: string,
  maxEntries = 1000,
): Promise<AuditEntry[]> {
  const prev = log[log.length - 1];
  const base: Omit<AuditEntry, 'hash'> = {
    seq: prev ? prev.seq + 1 : 1,
    ts: new Date().toISOString(),
    action,
    entityType,
    entityId,
    summary,
    prevHash: prev ? prev.hash : GENESIS_HASH,
  };
  const hash = await sha256Hex(canonicalPayload(base));
  const next = [...log, { ...base, hash }];
  return next.length > maxEntries ? next.slice(next.length - maxEntries) : next;
}

export interface AuditVerificationResult {
  valid: boolean;
  checkedCount: number;
  brokenAtSeq?: number;
  reason?: string;
}

export async function verifyAuditChain(log: readonly AuditEntry[]): Promise<AuditVerificationResult> {
  if (log.length === 0) {
    return { valid: true, checkedCount: 0 };
  }
  for (let i = 0; i < log.length; i++) {
    const entry = log[i];
    if (i > 0) {
      const prev = log[i - 1];
      if (entry.prevHash !== prev.hash) {
        return {
          valid: false,
          checkedCount: i + 1,
          brokenAtSeq: entry.seq,
          reason: `Нарушена ссылка prevHash на записи #${entry.seq}`,
        };
      }
      if (entry.seq !== prev.seq + 1) {
        return {
          valid: false,
          checkedCount: i + 1,
          brokenAtSeq: entry.seq,
          reason: `Пропуск нумерации перед записью #${entry.seq}`,
        };
      }
    }
    const { hash, ...rest } = entry;
    const expected = await sha256Hex(canonicalPayload(rest));
    if (expected !== hash) {
      return {
        valid: false,
        checkedCount: i + 1,
        brokenAtSeq: entry.seq,
        reason: `Несовпадение SHA-256 хэша на записи #${entry.seq}`,
      };
    }
  }
  return { valid: true, checkedCount: log.length };
}
