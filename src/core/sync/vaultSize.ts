import type { VaultDocument } from '../domain/schema';
import { CLOUD_VAULT_LIMIT_BYTES } from './firebaseSync';

export interface VaultSizeBreakdown {
  items: number;
  memos: number;
  auditLog: number;
  tombstones: number;
  rest: number;
}

export type VaultLimitLevel = 'ok' | 'warning' | 'critical';

/** Доля лимита, с которой показываем предупреждение. */
export const CLOUD_VAULT_WARNING_RATIO = 0.75;
/** Доля лимита, с которой показываем критическое предупреждение. */
export const CLOUD_VAULT_CRITICAL_RATIO = 0.9;

const encoder = new TextEncoder();

function jsonBytes(value: unknown): number {
  return encoder.encode(JSON.stringify(value ?? null)).length;
}

/**
 * Приблизительный «сырой» размер документа по частям (UTF-8 JSON в байтах).
 * Перед отправкой в облако JSON сжимается (gzip) и шифруется (AES-256-GCM, base64),
 * поэтому процент заполнения считается по фактической длине ciphertext, а не по этим числам.
 */
export function measureVaultSize(doc: VaultDocument): VaultSizeBreakdown {
  const { items, memos, auditLog, tombstones, ...rest } = doc;
  return {
    items: jsonBytes(items ?? []),
    memos: jsonBytes(memos ?? []),
    auditLog: jsonBytes(auditLog ?? []),
    tombstones: jsonBytes(tombstones ?? []),
    rest: jsonBytes(rest),
  };
}

/** Уровень заполнения облачного документа по длине шифротекста. */
export function vaultLimitLevel(ciphertextBytes: number): VaultLimitLevel {
  if (ciphertextBytes >= CLOUD_VAULT_LIMIT_BYTES * CLOUD_VAULT_CRITICAL_RATIO) return 'critical';
  if (ciphertextBytes >= CLOUD_VAULT_LIMIT_BYTES * CLOUD_VAULT_WARNING_RATIO) return 'warning';
  return 'ok';
}
