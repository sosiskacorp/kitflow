import { describe, expect, it } from 'vitest';
import { createDemoVault, createEmptyVault } from '../domain/factory';
import { normalizeProductName, parseClippedProduct } from '../domain/productCards';
import { exportVaultToXlsx } from '../exporters/xlsxExporter';
import { importWorkbookXlsx } from '../parsers/xlsxImporter';
import {
  normalizeLoginToEmail,
  parseFirebaseConfigInput,
} from '../sync/firebaseSync';
import {
  findMemoByNumber,
  mergeVaultDocuments,
  normalizeVaultDocument,
} from '../sync/mergeVault';
import type { LineItem, RequestMemo, VaultDocument } from '../domain/schema';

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

  it('склеивает три копии одной заявки с разных устройств в одну', () => {
    const makeDeviceDoc = (
      device: string,
      number: string,
      updatedAt: string,
      memoExtra: Partial<RequestMemo>,
      extraItemName?: string,
    ): VaultDocument => {
      const memoId = `memo-${device}`;
      const memo: RequestMemo = {
        id: memoId,
        number,
        department: '',
        createdAt: '2026-12-20T09:00:00.000Z',
        updatedAt,
        ...memoExtra,
      };
      const items: LineItem[] = [
        {
          id: `item-${device}-1`,
          memoId,
          status: 'to_order',
          name: 'Бумага А4',
          qty: 5,
          unit: 'шт.',
          createdAt: '2026-12-20T09:00:00.000Z',
          updatedAt,
        },
      ];
      if (extraItemName) {
        items.push({
          id: `item-${device}-2`,
          memoId,
          status: 'to_order',
          name: extraItemName,
          qty: 1,
          unit: 'шт.',
          createdAt: '2026-12-20T09:00:00.000Z',
          updatedAt,
        });
      }
      return { ...createEmptyVault(), updatedAt, memos: [memo], items };
    };

    const deviceA = makeDeviceDoc('A', 'СЗ-101', '2026-12-20T09:00:00.000Z', {});
    const deviceB = makeDeviceDoc('B', ' сз-101 ', '2026-12-21T09:00:00.000Z', {
      department: 'Снабжение',
      author: 'Иванов',
    });
    const deviceC = makeDeviceDoc(
      'C',
      'с з-101',
      '2026-12-22T09:00:00.000Z',
      { note: 'срочно' },
      'Ручка синяя',
    );

    const merged = mergeVaultDocuments(mergeVaultDocuments(deviceA, deviceB), deviceC);
    expect(merged.memos).toHaveLength(1);
    // Каноническая — самая полная копия (B), недостающее добирается из C.
    expect(merged.memos[0].id).toBe('memo-B');
    expect(merged.memos[0].author).toBe('Иванов');
    expect(merged.memos[0].department).toBe('Снабжение');
    expect(merged.memos[0].note).toBe('срочно');
    expect(merged.memos[0].updatedAt).toBe('2026-12-22T09:00:00.000Z');
    // Одинаковые позиции схлопнулись, все ссылаются на каноническую заявку.
    expect(merged.items).toHaveLength(2);
    expect(merged.items.every((it) => it.memoId === 'memo-B')).toBe(true);
    expect(merged.items.filter((it) => it.name === 'Бумага А4')).toHaveLength(1);
    expect(merged.items.some((it) => it.name === 'Ручка синяя')).toBe(true);
  });

  it('нормализация идемпотентна и лечит уже существующие дубли в облаке', () => {
    const memoCopy = (id: string, number: string, extra: Partial<RequestMemo> = {}): RequestMemo => ({
      id,
      number,
      department: '',
      createdAt: '2026-12-20T09:00:00.000Z',
      updatedAt: '2026-12-20T09:00:00.000Z',
      ...extra,
    });
    const itemCopy = (id: string, memoId: string): LineItem => ({
      id,
      memoId,
      status: 'to_order',
      name: 'Бумага А4',
      qty: 5,
      unit: 'шт.',
      createdAt: '2026-12-20T09:00:00.000Z',
      updatedAt: '2026-12-20T09:00:00.000Z',
    });
    const duplicated: VaultDocument = {
      ...createEmptyVault(),
      updatedAt: '2026-12-22T09:00:00.000Z',
      memos: [
        memoCopy('m1', 'СЗ-101'),
        memoCopy('m2', 'сз-101', { author: 'Иванов' }),
        memoCopy('m3', ' СЗ-101 '),
      ],
      items: [itemCopy('i1', 'm1'), itemCopy('i2', 'm2'), itemCopy('i3', 'm3')],
    };

    // Лечение облачного документа без локальной копии.
    const healed = normalizeVaultDocument(duplicated);
    expect(healed.memos).toHaveLength(1);
    expect(healed.memos[0].id).toBe('m2');
    expect(healed.memos[0].author).toBe('Иванов');
    expect(healed.items).toHaveLength(1);
    expect(healed.items[0].memoId).toBe('m2');

    // Повторная нормализация и повторный merge не меняют результат.
    expect(normalizeVaultDocument(healed)).toEqual(healed);
    expect(mergeVaultDocuments(healed, healed)).toEqual(healed);
  });

  it('не склеивает разные заявки с номером-заглушкой «б/н»', () => {
    const makeMemo = (id: string, number: string): RequestMemo => ({
      id,
      number,
      department: '',
      createdAt: '2026-12-20T09:00:00.000Z',
      updatedAt: '2026-12-20T09:00:00.000Z',
    });
    const makeItem = (id: string, memoId: string, name: string): LineItem => ({
      id,
      memoId,
      status: 'to_order',
      name,
      qty: 1,
      unit: 'шт.',
      createdAt: '2026-12-20T09:00:00.000Z',
      updatedAt: '2026-12-20T09:00:00.000Z',
    });
    const doc: VaultDocument = {
      ...createEmptyVault(),
      updatedAt: '2026-12-22T09:00:00.000Z',
      memos: [makeMemo('m1', 'б/н'), makeMemo('m2', 'б/н'), makeMemo('m3', '—')],
      items: [
        makeItem('i1', 'm1', 'Бумага А4'),
        makeItem('i2', 'm2', 'Картридж HP'),
        makeItem('i3', 'm3', 'Степлер'),
      ],
    };

    const normalized = normalizeVaultDocument(doc);
    expect(normalized.memos).toHaveLength(3);
    expect(normalized.items).toHaveLength(3);
    expect(normalized.items.filter((it) => it.memoId === 'm1')).toHaveLength(1);
    expect(normalized.items.filter((it) => it.memoId === 'm2')).toHaveLength(1);

    // Повторная нормализация не меняет результат.
    expect(normalizeVaultDocument(normalized)).toEqual(normalized);
    // Ищем по заглушке — не находим существующую заявку.
    expect(findMemoByNumber(normalized.memos, 'б/н')).toBeUndefined();
  });

  it('удалённая на устройстве A позиция не возвращается после слияния с копией устройства B', () => {
    const memo: RequestMemo = {
      id: 'memo-1',
      number: 'СЗ-500',
      department: '',
      createdAt: '2026-12-20T09:00:00.000Z',
      updatedAt: '2026-12-20T09:00:00.000Z',
    };
    const makeItem = (id: string, name: string): LineItem => ({
      id,
      memoId: memo.id,
      status: 'to_order',
      name,
      qty: 1,
      unit: 'шт.',
      createdAt: '2026-12-20T09:00:00.000Z',
      updatedAt: '2026-12-20T09:00:00.000Z',
    });
    const deletedItem = makeItem('item-deleted', 'Бумага А4');
    const keptItem = makeItem('item-kept', 'Картридж HP');

    const deviceB: VaultDocument = {
      ...createEmptyVault(),
      updatedAt: '2026-12-22T10:00:00.000Z',
      memos: [memo],
      items: [deletedItem, keptItem],
    };
    const deviceA: VaultDocument = {
      ...createEmptyVault(),
      updatedAt: '2026-12-22T11:00:00.000Z',
      memos: [memo],
      items: [keptItem],
      tombstones: [{ id: deletedItem.id, kind: 'item', deletedAt: '2026-12-22T11:00:00.000Z' }],
    };

    const merged = mergeVaultDocuments(deviceA, deviceB);
    expect(merged.items.map((it) => it.id)).toEqual([keptItem.id]);
    expect(merged.tombstones).toEqual([
      { id: deletedItem.id, kind: 'item', deletedAt: '2026-12-22T11:00:00.000Z' },
    ]);

    // И в обратном порядке слияния удалённая позиция тоже не возвращается.
    const mergedReverse = mergeVaultDocuments(deviceB, deviceA);
    expect(mergedReverse.items.map((it) => it.id)).toEqual([keptItem.id]);
  });

  it('удалённая заявка и её позиции не возвращаются после слияния с копией другого устройства', () => {
    const memo: RequestMemo = {
      id: 'memo-del',
      number: 'СЗ-700',
      department: '',
      createdAt: '2026-12-20T09:00:00.000Z',
      updatedAt: '2026-12-20T09:00:00.000Z',
    };
    const otherMemo: RequestMemo = {
      id: 'memo-keep',
      number: 'СЗ-701',
      department: '',
      createdAt: '2026-12-20T09:00:00.000Z',
      updatedAt: '2026-12-20T09:00:00.000Z',
    };
    const makeItem = (id: string, memoId: string, name: string): LineItem => ({
      id,
      memoId,
      status: 'to_order',
      name,
      qty: 1,
      unit: 'шт.',
      createdAt: '2026-12-20T09:00:00.000Z',
      updatedAt: '2026-12-20T09:00:00.000Z',
    });
    const itemA = makeItem('item-a', memo.id, 'Бумага А4');
    const itemB = makeItem('item-b', memo.id, 'Картридж HP');
    const otherItem = makeItem('item-other', otherMemo.id, 'Степлер');

    const deviceB: VaultDocument = {
      ...createEmptyVault(),
      updatedAt: '2026-12-22T10:00:00.000Z',
      memos: [memo, otherMemo],
      items: [itemA, itemB, otherItem],
    };
    const deviceA: VaultDocument = {
      ...createEmptyVault(),
      updatedAt: '2026-12-22T11:00:00.000Z',
      memos: [otherMemo],
      items: [otherItem],
      tombstones: [
        { id: memo.id, kind: 'memo', deletedAt: '2026-12-22T11:00:00.000Z' },
        { id: itemA.id, kind: 'item', deletedAt: '2026-12-22T11:00:00.000Z' },
        { id: itemB.id, kind: 'item', deletedAt: '2026-12-22T11:00:00.000Z' },
      ],
    };

    for (const merged of [
      mergeVaultDocuments(deviceA, deviceB),
      mergeVaultDocuments(deviceB, deviceA),
    ]) {
      expect(merged.memos.map((m) => m.id)).toEqual([otherMemo.id]);
      expect(merged.items.map((it) => it.id)).toEqual([otherItem.id]);
      expect(merged.tombstones).toHaveLength(3);
    }
  });

  it('позиция, добавленная на другом устройстве в удалённую заявку, отбрасывается при слиянии', () => {
    const memo: RequestMemo = {
      id: 'memo-gone',
      number: 'СЗ-710',
      department: '',
      createdAt: '2026-12-20T09:00:00.000Z',
      updatedAt: '2026-12-20T09:00:00.000Z',
    };
    const lateItem: LineItem = {
      id: 'item-late',
      memoId: memo.id,
      status: 'to_order',
      name: 'Клей-карандаш',
      qty: 2,
      unit: 'шт.',
      createdAt: '2026-12-23T09:00:00.000Z',
      updatedAt: '2026-12-23T09:00:00.000Z',
    };

    // Устройство A удалило заявку целиком (надгробие только на саму заявку).
    const deviceA: VaultDocument = {
      ...createEmptyVault(),
      updatedAt: '2026-12-22T11:00:00.000Z',
      memos: [],
      items: [],
      tombstones: [{ id: memo.id, kind: 'memo', deletedAt: '2026-12-22T11:00:00.000Z' }],
    };
    // Устройство B позже добавило позицию в эту же заявку.
    const deviceB: VaultDocument = {
      ...createEmptyVault(),
      updatedAt: '2026-12-23T10:00:00.000Z',
      memos: [memo],
      items: [lateItem],
    };

    for (const merged of [
      mergeVaultDocuments(deviceA, deviceB),
      mergeVaultDocuments(deviceB, deviceA),
    ]) {
      expect(merged.memos).toHaveLength(0);
      expect(merged.items).toHaveLength(0);
    }
  });

  it('удалённые правила и поставщики не возвращаются, старые надгробия чистятся', () => {
    const base = createDemoVault();
    const supplierId = base.suppliers[0].id;
    const ruleId = base.rules[0].id;

    const deviceB: VaultDocument = { ...base, updatedAt: '2026-12-21T11:00:00.000Z' };
    const deviceA: VaultDocument = {
      ...base,
      updatedAt: '2026-12-22T11:00:00.000Z',
      suppliers: base.suppliers.filter((s) => s.id !== supplierId),
      rules: base.rules.filter((r) => r.id !== ruleId),
      tombstones: [
        { id: supplierId, kind: 'supplier', deletedAt: '2026-12-22T11:00:00.000Z' },
        { id: ruleId, kind: 'rule', deletedAt: '2026-12-22T11:00:00.000Z' },
      ],
    };

    const merged = mergeVaultDocuments(deviceA, deviceB);
    expect(merged.suppliers.some((s) => s.id === supplierId)).toBe(false);
    expect(merged.rules.some((r) => r.id === ruleId)).toBe(false);
    expect(merged.tombstones).toHaveLength(2);

    // Надгробия старше 180 дней отбрасываются.
    const stale: VaultDocument = {
      ...deviceB,
      updatedAt: '2026-12-22T11:00:00.000Z',
      tombstones: [{ id: 'old-item', kind: 'item', deletedAt: '2020-01-01T00:00:00.000Z' }],
    };
    expect(mergeVaultDocuments(stale, deviceB).tombstones).toHaveLength(0);
  });

  it('старый документ без списка надгробий загружается и сливается без ошибок', () => {
    const legacy = { ...createEmptyVault(), updatedAt: '2026-12-21T11:00:00.000Z' } as Partial<
      VaultDocument
    >;
    delete legacy.tombstones;
    const merged = mergeVaultDocuments(legacy as VaultDocument, createEmptyVault());
    expect(merged.tombstones).toEqual([]);
  });

  it('round-trips helpdesk ticketNo through XLSX export/import', async () => {
    const demo = createDemoVault();
    demo.items[0] = { ...demo.items[0], ticketNo: 'HD-77441' };
    const xlsxBytes = await exportVaultToXlsx(demo);
    const { doc: imported } = await importWorkbookXlsx(xlsxBytes, 'roundtrip.xlsx');
    expect(imported.items.some((it) => it.ticketNo === 'HD-77441')).toBe(true);
  });
});
