import { describe, expect, it } from 'vitest';
import { createEmptyVault } from '../domain/factory';
import { CLOUD_VAULT_LIMIT_BYTES } from '../sync/firebaseSync';
import { measureVaultSize, vaultLimitLevel } from '../sync/vaultSize';

describe('measureVaultSize', () => {
  it('раскладывает размер пустой базы по частям', () => {
    const size = measureVaultSize(createEmptyVault());
    expect(size.items).toBe(2); // []
    expect(size.memos).toBe(2);
    expect(size.auditLog).toBe(2);
    expect(size.tombstones).toBe(2);
    expect(size.rest).toBeGreaterThan(0);
  });

  it('сумма частей близка к размеру всего документа в UTF-8 JSON', () => {
    const doc = createEmptyVault();
    doc.memos = [
      {
        id: 'm1',
        number: 'З-001',
        title: 'Спецодежда',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        status: 'in_progress',
        items: [],
        supplierIds: [],
      } as never,
    ];
    doc.auditLog = [
      {
        seq: 1,
        ts: '2026-01-01T00:00:00.000Z',
        action: 'TEST',
        entityType: 'vault',
        entityId: 'root',
        summary: 'Проверка размера',
        prevHash: '0'.repeat(64),
        hash: '1'.repeat(64),
      } as never,
    ];
    doc.tombstones = [
      {
        entityType: 'item',
        entityId: 'i1',
        deletedAt: '2026-01-02T00:00:00.000Z',
      } as never,
    ];
    const size = measureVaultSize(doc);
    expect(size.memos).toBeGreaterThan(2);
    expect(size.auditLog).toBeGreaterThan(2);
    expect(size.tombstones).toBeGreaterThan(2);
    const total = new TextEncoder().encode(JSON.stringify(doc)).length;
    const sum = size.items + size.memos + size.auditLog + size.tombstones + size.rest;
    // Сумма частей не учитывает имена четырёх ключей и запятые между ними — это и есть «приблизительность».
    expect(sum).toBeLessThanOrEqual(total);
    expect(total - sum).toBeLessThan(80);
  });

  it('учитывает многобайтные символы (UTF-8)', () => {
    const doc = createEmptyVault();
    const empty = measureVaultSize(doc).rest;
    doc.signature = { ...doc.signature, organization: 'ООО «Ромашка и партнёры»' };
    expect(measureVaultSize(doc).rest).toBeGreaterThan(empty);
  });
});

describe('vaultLimitLevel', () => {
  it('лимит равен 880 000 байт', () => {
    expect(CLOUD_VAULT_LIMIT_BYTES).toBe(880_000);
  });

  it('ниже 75% — ok', () => {
    expect(vaultLimitLevel(0)).toBe('ok');
    expect(vaultLimitLevel(CLOUD_VAULT_LIMIT_BYTES * 0.749)).toBe('ok');
    expect(vaultLimitLevel(659_999)).toBe('ok');
  });

  it('граница 75% — warning', () => {
    expect(vaultLimitLevel(660_000)).toBe('warning');
    expect(vaultLimitLevel(CLOUD_VAULT_LIMIT_BYTES * 0.75)).toBe('warning');
    expect(vaultLimitLevel(791_999)).toBe('warning');
  });

  it('граница 90% — critical', () => {
    expect(vaultLimitLevel(792_000)).toBe('critical');
    expect(vaultLimitLevel(CLOUD_VAULT_LIMIT_BYTES * 0.9)).toBe('critical');
  });

  it('100% и выше — critical', () => {
    expect(vaultLimitLevel(CLOUD_VAULT_LIMIT_BYTES)).toBe('critical');
    expect(vaultLimitLevel(CLOUD_VAULT_LIMIT_BYTES * 1.2)).toBe('critical');
  });
});
