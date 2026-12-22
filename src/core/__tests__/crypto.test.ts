import { describe, expect, it } from 'vitest';
import { appendAuditEntry, verifyAuditChain } from '../crypto/audit';
import {
  createVaultHeader,
  decryptJson,
  decryptVaultFile,
  encryptBytes,
  encryptJson,
  encryptVaultFile,
  rewrapDek,
  unlockDek,
} from '../crypto/envelope';
import { createDemoVault } from '../domain/factory';
import { createMemoryVaultStore } from '../../storage/vaultStorage';

const FAST_ITERS = 10_000;

describe('Envelope Encryption & Security Core', () => {
  it('creates a non-extractable DEK and encrypts/decrypts JSON with strict AAD', async () => {
    const { header, dek } = await createVaultHeader('StrongPass!2026', FAST_ITERS);
    expect(dek.extractable).toBe(false);

    const payload = { secret: 'confidential-item', qty: 42 };
    const env = await encryptJson(dek, payload, 'records:vault-doc-v1:v1');

    // Ciphertext must not contain plaintext strings
    expect(env.ciphertext).not.toContain('confidential-item');

    const unlocked = await unlockDek(header, 'StrongPass!2026');
    expect(unlocked.extractable).toBe(false);
    const decrypted = await decryptJson<typeof payload>(unlocked, env, 'records:vault-doc-v1:v1');
    expect(decrypted).toEqual(payload);

    // Wrong AAD must fail
    await expect(decryptJson(unlocked, env, 'records:other:v1')).rejects.toThrow();

    // Tampered ciphertext must fail
    const tampered = { ...env, ciphertext: env.ciphertext.slice(0, -4) + 'AAAA' };
    await expect(decryptJson(unlocked, tampered, 'records:vault-doc-v1:v1')).rejects.toThrow();

    // Wrong password must fail
    await expect(unlockDek(header, 'WrongPass!9999')).rejects.toThrow();
  });

  it('supports instant passphrase rotation (re-wrapping DEK without re-encrypting records)', async () => {
    const { header, dek } = await createVaultHeader('OldPass!1234', FAST_ITERS);
    const store = createMemoryVaultStore();
    await store.setHeader(header);
    const demo = createDemoVault();
    await store.saveDocument(dek, demo);

    const nextHeader = await rewrapDek(header, 'OldPass!1234', 'NewPass!5678', FAST_ITERS);
    await store.setHeader(nextHeader);

    await expect(unlockDek(nextHeader, 'OldPass!1234')).rejects.toThrow();
    const newDek = await unlockDek(nextHeader, 'NewPass!5678');
    const loaded = await store.loadDocument(newDek);
    expect(loaded?.items.length).toBe(demo.items.length);
  });

  it('round-trips portable .sizvault encrypted container', async () => {
    const demo = createDemoVault();
    const raw = await encryptVaultFile(demo, 'BackupPass!2026', FAST_ITERS);
    expect(raw).not.toContain('Иванов И.И.');
    expect(raw).not.toContain('СпецПоставка-Альфа');

    const restored = await decryptVaultFile(raw, 'BackupPass!2026');
    expect(restored.doc.items.length).toBe(demo.items.length);
    await expect(decryptVaultFile(raw, 'WrongPass!2026')).rejects.toThrow();
  });

  it('detects tampering in SHA-256 hash-chained audit log', async () => {
    let log = await appendAuditEntry([], 'VAULT_CREATED', 'vault', 'root', 'Created');
    log = await appendAuditEntry(log, 'ITEM_CREATED', 'line_item', '1', 'Added item 1');
    log = await appendAuditEntry(log, 'ORDER_REQUESTED', 'supplier', 's1', 'Sent request');

    expect((await verifyAuditChain(log)).valid).toBe(true);

    const tampered = log.map((e, idx) => (idx === 1 ? { ...e, summary: 'TAMPERED' } : e));
    const res = await verifyAuditChain(tampered);
    expect(res.valid).toBe(false);
    expect(res.brokenAtSeq).toBe(2);
  });

  it('compresses large JSON vaults and remains backwards-compatible with uncompressed envelopes', async () => {
    const { dek } = await createVaultHeader('Compress!2026', FAST_ITERS);
    const largeDoc = {
      items: Array.from({ length: 1500 }, (_, i) => ({
        id: `item-${i}`,
        name: 'Костюм утеплённый рабочий стандартный комплект зимний',
        department: 'Цех № 1',
        status: 'received',
        note: 'Поставка по спецификации без замечаний, закрыто полностью',
        qty: (i % 20) + 1,
      })),
    };
    const rawBytes = new TextEncoder().encode(JSON.stringify(largeDoc)).length;
    expect(rawBytes).toBeGreaterThan(400_000);

    const compressedEnv = await encryptJson(dek, largeDoc, 'records:vault-doc-v1:v1');
    expect(compressedEnv.ciphertext.length).toBeLessThan(120_000);
    const decoded = await decryptJson<typeof largeDoc>(dek, compressedEnv, 'records:vault-doc-v1:v1');
    expect(decoded.items.length).toBe(1500);
    expect(decoded.items[1499].id).toBe('item-1499');

    // Legacy uncompressed envelope compatibility
    const legacyPayload = { ok: true, msg: 'legacy-utf8' };
    const legacyEnv = await encryptBytes(
      dek,
      new TextEncoder().encode(JSON.stringify(legacyPayload)),
      'records:vault-doc-v1:v1',
    );
    expect(await decryptJson<typeof legacyPayload>(dek, legacyEnv, 'records:vault-doc-v1:v1')).toEqual(
      legacyPayload,
    );
  });
});
