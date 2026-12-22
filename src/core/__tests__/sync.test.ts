import { describe, expect, it } from 'vitest';
import { createDemoVault, createEmptyVault } from '../domain/factory';
import { normalizeProductName, parseClippedProduct } from '../domain/productCards';
import { exportVaultToXlsx } from '../exporters/xlsxExporter';
import { importWorkbookXlsx } from '../parsers/xlsxImporter';
import {
  normalizeLoginToEmail,
  parseFirebaseConfigInput,
} from '../sync/firebaseSync';
import { mergeVaultDocuments } from '../sync/mergeVault';

describe('Cloud Sync & Merge Core', () => {
  it('merges memos, items, suppliers, rules, and deduplicates audit logs', () => {
    const base = createDemoVault();
    const local = {
      ...base,
      updatedAt: '2026-12-20T10:00:00.000Z',
      items: [
        ...base.items.slice(0, 1).map((it) => ({
          ...it,
          note: 'local-older',
          updatedAt: '2026-12-20T09:00:00.000Z',
        })),
        {
          ...base.items[0],
          id: 'item-local-only',
          name: 'Локальная позиция',
          updatedAt: '2026-12-20T10:00:00.000Z',
        },
      ],
      auditLog: [
        {
          seq: 1,
          ts: '2026-12-20T09:00:00.000Z',
          action: 'A',
          entityType: 'vault',
          entityId: '1',
          summary: 'shared',
          prevHash: '0',
          hash: 'h-shared',
        },
      ],
    };
    const remote = {
      ...base,
      updatedAt: '2026-12-21T12:00:00.000Z',
      items: [
        ...base.items.slice(0, 1).map((it) => ({
          ...it,
          note: 'remote-newer',
          updatedAt: '2026-12-21T11:00:00.000Z',
        })),
        {
          ...base.items[0],
          id: 'item-remote-only',
          name: 'Облачная позиция',
          updatedAt: '2026-12-21T12:00:00.000Z',
        },
      ],
      auditLog: [
        {
          seq: 1,
          ts: '2026-12-20T09:00:00.000Z',
          action: 'A',
          entityType: 'vault',
          entityId: '1',
          summary: 'shared',
          prevHash: '0',
          hash: 'h-shared',
        },
        {
          seq: 2,
          ts: '2026-12-21T12:00:00.000Z',
          action: 'B',
          entityType: 'vault',
          entityId: '2',
          summary: 'remote-only',
          prevHash: 'h-shared',
          hash: 'h-remote',
        },
      ],
    };

    const merged = mergeVaultDocuments(local, remote);
    expect(merged.updatedAt).toBe('2026-12-21T12:00:00.000Z');
    expect(merged.items.length).toBe(3);
    expect(merged.items.find((i) => i.id === base.items[0].id)?.note).toBe('remote-newer');
    expect(merged.items.some((i) => i.id === 'item-local-only')).toBe(true);
    expect(merged.items.some((i) => i.id === 'item-remote-only')).toBe(true);
    expect(merged.auditLog.length).toBe(2);
  });

  it('keeps local newer settings when local doc updatedAt is greater', () => {
    const empty = createEmptyVault();
    const local = {
      ...empty,
      updatedAt: '2026-12-22T12:00:00.000Z',
      limits: { ...empty.limits, monthlyLimitRub: 350_000 },
    };
    const remote = {
      ...empty,
      updatedAt: '2026-12-21T12:00:00.000Z',
      limits: { ...empty.limits, monthlyLimitRub: 150_000 },
    };
    expect(mergeVaultDocuments(local, remote).limits.monthlyLimitRub).toBe(350_000);
  });

  it('parses Firebase config from both JSON and pasted JS snippet', () => {
    const jsonCfg = parseFirebaseConfigInput(
      JSON.stringify({
        apiKey: 'AIzaTestKey',
        authDomain: 'demo.firebaseapp.com',
        projectId: 'demo-proj',
        appId: '1:123:web:abc',
      }),
    );
    expect(jsonCfg?.projectId).toBe('demo-proj');

    const jsCfg = parseFirebaseConfigInput(`
      const firebaseConfig = {
        apiKey: "AIzaJsKey",
        authDomain: "js-demo.firebaseapp.com",
        projectId: "js-demo",
        storageBucket: "js-demo.appspot.com",
        messagingSenderId: "999",
        appId: "1:999:web:xyz"
      };
    `);
    expect(jsCfg?.apiKey).toBe('AIzaJsKey');
    expect(jsCfg?.storageBucket).toBe('js-demo.appspot.com');
    expect(parseFirebaseConfigInput('{ invalid }')).toBeNull();
  });

  it('normalizes login strings to email format', () => {
    expect(normalizeLoginToEmail('MyAdmin')).toBe('myadmin@kitflow.local');
    expect(normalizeLoginToEmail('User@Example.COM ')).toBe('user@example.com');
    expect(normalizeLoginToEmail('   ')).toBe('');
  });

  it('normalizes product names across sizes and parses bookmarklet JSON', () => {
    expect(normalizeProductName('Куртка зимняя (р. 52-54/170-176)')).toBe('куртка зимняя');
    expect(normalizeProductName('Перчатки нитриловые р. 9')).toBe('перчатки нитриловые');

    const clipped = parseClippedProduct(
      JSON.stringify({
        title: 'Перчатки Pro',
        article: 'ART-99',
        description: 'Защита от истирания',
        image: 'https://example.com/img.webp',
        url: 'https://example.com/product/99',
      }),
    );
    expect(clipped?.article).toBe('ART-99');
    expect(clipped?.sourceUrl).toBe('https://example.com/product/99');
    expect(clipped?.imageDataUrl).toBe('https://example.com/img.webp');
    expect(parseClippedProduct('https://example.com/item')?.sourceUrl).toBe('https://example.com/item');
  });

  it('round-trips helpdesk ticketNo through XLSX export/import', async () => {
    const demo = createDemoVault();
    demo.items[0] = { ...demo.items[0], ticketNo: 'HD-77441' };
    const xlsxBytes = await exportVaultToXlsx(demo);
    const { doc: imported } = await importWorkbookXlsx(xlsxBytes, 'roundtrip.xlsx');
    expect(imported.items.some((it) => it.ticketNo === 'HD-77441')).toBe(true);
  });
});
