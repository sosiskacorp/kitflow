import { describe, expect, it } from 'vitest';
import { appendAuditEntry, verifyAuditChain } from '../crypto/audit';
import { createDemoVault, createEmptyVault } from '../domain/factory';
import { normalizeProductName, parseClippedProduct } from '../domain/productCards';
import {
  countSupplierReferences,
  removeSupplierWithReferences,
} from '../domain/supplierCleanup';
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
  recordTombstone,
  removeTombstones,
} from '../sync/mergeVault';
import { mergeBeforeCloudPush } from '../sync/pushMerge';
import type {
  LineItem,
  MatchingRule,
  RequestMemo,
  Supplier,
  VaultDocument,
} from '../domain/schema';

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

  it('сохраняет одинаковые строки внутри одной заявки и склеивает их только между копиями', () => {
    const memo = (id: string, number: string, extra: Partial<RequestMemo> = {}): RequestMemo => ({
      id,
      number,
      department: '',
      createdAt: '2026-12-23T09:00:00.000Z',
      updatedAt: '2026-12-23T09:00:00.000Z',
      ...extra,
    });
    const cream = (id: string, memoId: string, extra: Partial<LineItem> = {}): LineItem => ({
      id,
      memoId,
      status: 'to_order',
      name: 'Регенерирующий крем (100 мл.)',
      qty: 12,
      unit: 'шт.',
      size: '',
      createdAt: '2026-12-23T09:00:00.000Z',
      updatedAt: '2026-12-23T09:00:00.000Z',
      ...extra,
    });

    // Одна заявка с двумя намеренно одинаковыми строками не должна терять одну из них.
    const single: VaultDocument = {
      ...createEmptyVault(),
      updatedAt: '2026-12-23T09:00:00.000Z',
      memos: [memo('m1', 'Лф291-04-40')],
      items: [cream('i1', 'm1', { note: 'первая' }), cream('i2', 'm1', { note: 'вторая' })],
    };
    const normalizedSingle = normalizeVaultDocument(single);
    expect(normalizedSingle.items.map((it) => it.id)).toEqual(['i1', 'i2']);
    expect(normalizedSingle.items.map((it) => it.note)).toEqual(['первая', 'вторая']);
    expect(normalizeVaultDocument(normalizedSingle)).toEqual(normalizedSingle);
    expect(mergeVaultDocuments(single, single).items).toHaveLength(2);

    // Две копии одной заявки с одинаковыми строками склеиваются попарно, сохраняя обе строки.
    const copies: VaultDocument = {
      ...single,
      memos: [memo('m1', 'Лф291-04-40'), memo('m2', ' лф291-04-40 ', { author: 'Иванов' })],
      items: [
        cream('i1', 'm1'),
        cream('i2', 'm1'),
        cream('i3', 'm2', { note: 'копия 1' }),
        cream('i4', 'm2', { note: 'копия 2' }),
      ],
    };
    const mergedCopies = normalizeVaultDocument(copies);
    expect(mergedCopies.memos).toHaveLength(1);
    expect(mergedCopies.memos[0].id).toBe('m2');
    expect(mergedCopies.items.map((it) => it.id)).toEqual(['i1', 'i2']);
    expect(mergedCopies.items.map((it) => it.note)).toEqual(['копия 1', 'копия 2']);
    expect(mergedCopies.items.every((it) => it.memoId === 'm2')).toBe(true);
    expect(normalizeVaultDocument(mergedCopies)).toEqual(mergedCopies);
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

  it('поставщики с одинаковым названием с разных устройств склеиваются, ссылки перенаправляются', () => {
    const supplier = (id: string, name: string, extra: Partial<Supplier> = {}): Supplier => ({
      id,
      name,
      workForm: 'Без договора, по счёту',
      assortment: '',
      email: '',
      letterPhrase: 'Просим выставить счёт на оплату:',
      hasContract: false,
      contractNo: '',
      sortOrder: 100,
      ...extra,
    });
    const rule = (
      id: string,
      keyword: string,
      primarySupplierId: string,
      extra: Partial<MatchingRule> = {},
    ): MatchingRule => ({
      id,
      keyword,
      group: 'Прочее',
      primarySupplierId,
      hint: '',
      ...extra,
    });
    const memo: RequestMemo = {
      id: 'memo-1',
      number: 'СЗ-101',
      department: '',
      createdAt: '2026-12-20T09:00:00.000Z',
      updatedAt: '2026-12-20T09:00:00.000Z',
    };
    const item = (
      id: string,
      name: string,
      extra: Partial<LineItem> = {},
    ): LineItem => ({
      id,
      memoId: memo.id,
      status: 'to_order',
      name,
      qty: 1,
      unit: 'шт.',
      createdAt: '2026-12-20T09:00:00.000Z',
      updatedAt: '2026-12-20T09:00:00.000Z',
      ...extra,
    });

    // Устройство A завело поставщика «ООО «Берёзка»» (id sup-a), устройство B — того же
    // поставщика другим id (sup-b) и с другим регистром/пробелами/«е» вместо «ё».
    const deviceA: VaultDocument = {
      ...createEmptyVault(),
      updatedAt: '2026-12-21T09:00:00.000Z',
      memos: [memo],
      suppliers: [supplier('sup-a', 'ООО «Берёзка»', { email: 'zakaz@berezka.ru' })],
      rules: [
        rule('rule-a', 'Бумага', 'sup-a', { hint: 'офисная' }),
        rule('rule-cart-a', 'Картридж', 'sup-a'),
      ],
      items: [
        item('i-a', 'Бумага А4', {
          supplierId: 'sup-a',
          overrideSupplierId: 'sup-a',
        }),
      ],
    };
    const deviceB: VaultDocument = {
      ...createEmptyVault(),
      updatedAt: '2026-12-22T09:00:00.000Z',
      memos: [memo],
      suppliers: [
        supplier('sup-b', '  ооо   «березка» ', {
          assortment: 'Бумага, картриджи',
          hasContract: true,
          contractNo: 'Д-15/2026',
        }),
        supplier('sup-other', 'ООО «Ромашка»'),
      ],
      rules: [
        rule('rule-b', '  бумага ', 'sup-b'),
        rule('rule-cart-b', 'картридж', 'sup-other'),
      ],
      items: [item('i-b', 'Картридж HP', { supplierId: 'sup-b' })],
    };

    for (const merged of [
      mergeVaultDocuments(deviceA, deviceB),
      mergeVaultDocuments(deviceB, deviceA),
    ]) {
      // Дубль схлопнулся в одну запись; каноническая — более полная (sup-b).
      expect(merged.suppliers.map((s) => s.id)).toEqual(['sup-b', 'sup-other']);
      const canonical = merged.suppliers.find((s) => s.id === 'sup-b');
      expect(canonical?.email).toBe('zakaz@berezka.ru');
      expect(canonical?.contractNo).toBe('Д-15/2026');
      expect(canonical?.assortment).toBe('Бумага, картриджи');

      // Правила и позиции ссылаются только на канонического поставщика.
      expect(merged.rules.map((r) => r.id)).toEqual(['rule-a', 'rule-cart-a', 'rule-cart-b']);
      const paperRule = merged.rules.find((r) => r.id === 'rule-a');
      expect(paperRule?.primarySupplierId).toBe('sup-b');
      expect(paperRule?.hint).toBe('офисная');
      expect(merged.rules.find((r) => r.id === 'rule-cart-a')?.primarySupplierId).toBe('sup-b');
      // Правило с тем же словом, но другим основным поставщиком, не склеилось.
      expect(merged.rules.find((r) => r.id === 'rule-cart-b')?.primarySupplierId).toBe('sup-other');

      expect(merged.items).toHaveLength(2);
      const itemA = merged.items.find((it) => it.id === 'i-a');
      expect(itemA?.supplierId).toBe('sup-b');
      expect(itemA?.overrideSupplierId).toBe('sup-b');
      expect(merged.items.find((it) => it.id === 'i-b')?.supplierId).toBe('sup-b');

      // Повторная нормализация и повторный merge не меняют результат.
      expect(normalizeVaultDocument(merged)).toEqual(merged);
      expect(mergeVaultDocuments(merged, merged)).toEqual(merged);
    }
  });

  it('нормализация лечит уже существующие дубли поставщиков и правил в облаке', () => {
    const supplier = (id: string, name: string, extra: Partial<Supplier> = {}): Supplier => ({
      id,
      name,
      workForm: 'Без договора, по счёту',
      assortment: '',
      email: '',
      letterPhrase: 'Просим выставить счёт на оплату:',
      hasContract: false,
      contractNo: '',
      sortOrder: 100,
      ...extra,
    });
    const rule = (id: string, keyword: string, primarySupplierId: string): MatchingRule => ({
      id,
      keyword,
      group: 'Прочее',
      primarySupplierId,
      hint: '',
    });
    const duplicated: VaultDocument = {
      ...createEmptyVault(),
      updatedAt: '2026-12-22T09:00:00.000Z',
      suppliers: [
        supplier('s1', 'ООО «Берёзка»'),
        supplier('s2', 'ООО  «БЕРЕЗКА»', { email: 'zakaz@berezka.ru' }),
        supplier('s3', ' ООО «Берёзка» ', { contractNo: 'Д-1/2026' }),
      ],
      rules: [
        rule('r1', 'Бумага', 's1'),
        rule('r2', 'БУМАГА', 's2'),
        rule('r3', 'Бумага', 's3'),
      ],
    };

    const healed = normalizeVaultDocument(duplicated);
    expect(healed.suppliers).toHaveLength(1);
    expect(healed.suppliers[0].id).toBe('s2');
    expect(healed.suppliers[0].contractNo).toBe('Д-1/2026');
    expect(healed.rules).toHaveLength(1);
    expect(healed.rules[0].id).toBe('r1');
    expect(healed.rules[0].primarySupplierId).toBe('s2');

    // Идемпотентность.
    expect(normalizeVaultDocument(healed)).toEqual(healed);
    expect(mergeVaultDocuments(healed, healed)).toEqual(healed);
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

  it('перед пушем сливает с облаком: удаление на A и правка на B сохраняются оба', async () => {
    const memo: RequestMemo = {
      id: 'memo-1',
      number: 'СЗ-900',
      department: '',
      createdAt: '2026-12-20T09:00:00.000Z',
      updatedAt: '2026-12-20T09:00:00.000Z',
    };
    const item: LineItem = {
      id: 'item-1',
      memoId: memo.id,
      status: 'to_order',
      name: 'Бумага А4',
      qty: 5,
      unit: 'шт.',
      createdAt: '2026-12-20T09:00:00.000Z',
      updatedAt: '2026-12-20T09:00:00.000Z',
    };
    // Устройство A удалило заявку целиком и успело запушить — это облачная копия.
    const cloudDoc: VaultDocument = {
      ...createEmptyVault(),
      updatedAt: '2026-12-22T11:00:00.000Z',
      memos: [],
      items: [],
      tombstones: [{ id: memo.id, kind: 'memo', deletedAt: '2026-12-22T11:00:00.000Z' }],
    };
    // Устройство B до синхронизации отредактировало позицию (локальная копия).
    const localDoc: VaultDocument = {
      ...createEmptyVault(),
      updatedAt: '2026-12-22T10:00:00.000Z',
      memos: [memo],
      items: [{ ...item, note: 'правка B', qty: 7, updatedAt: '2026-12-22T10:00:00.000Z' }],
    };

    let saved: VaultDocument | null = null;
    let pushed: VaultDocument | null = null;
    const result = await mergeBeforeCloudPush({
      pull: async () => ({ envelope: 'cloud' }),
      decrypt: async () => cloudDoc,
      currentDoc: localDoc,
      onMerged: async (merged) => {
        saved = merged;
      },
      push: async () => {
        pushed = saved;
      },
    });

    expect(result.merged).toBe(true);
    expect(pushed).not.toBeNull();
    // Надгробие заявки осталось в облаке, заявка не вернулась.
    expect(pushed!.memos).toHaveLength(0);
    expect(pushed!.items).toHaveLength(0);
    expect(pushed!.tombstones).toEqual(cloudDoc.tombstones);
    expect(saved).toEqual(pushed);
  });

  it('если облака нет или расшифровка не удалась — отправляет локальную копию без слияния', async () => {
    const localDoc: VaultDocument = {
      ...createDemoVault(),
      updatedAt: '2026-12-22T10:00:00.000Z',
    };
    let onMergedCalls = 0;
    let pushes = 0;

    const noCloud = await mergeBeforeCloudPush({
      pull: async () => null,
      decrypt: async () => {
        throw new Error('не должен вызываться');
      },
      currentDoc: localDoc,
      onMerged: async () => {
        onMergedCalls += 1;
      },
      push: async () => {
        pushes += 1;
      },
    });
    expect(noCloud.merged).toBe(false);
    expect(noCloud.doc).toEqual(localDoc);
    expect(onMergedCalls).toBe(0);
    expect(pushes).toBe(1);

    const badDecrypt = await mergeBeforeCloudPush({
      pull: async () => ({ envelope: 'broken' }),
      decrypt: async () => {
        throw new Error('чужой ключ');
      },
      currentDoc: localDoc,
      onMerged: async () => {
        onMergedCalls += 1;
      },
      push: async () => {
        pushes += 1;
      },
    });
    expect(badDecrypt.merged).toBe(false);
    expect(onMergedCalls).toBe(0);
    expect(pushes).toBe(2);

    // Сеть упала на чтении облака — тоже просто отправляем локальную копию.
    const pullFailed = await mergeBeforeCloudPush({
      pull: async () => {
        throw new Error('офлайн');
      },
      decrypt: async () => localDoc,
      currentDoc: localDoc,
      onMerged: async () => {
        onMergedCalls += 1;
      },
      push: async () => {
        pushes += 1;
      },
    });
    expect(pullFailed.merged).toBe(false);
    expect(onMergedCalls).toBe(0);
    expect(pushes).toBe(3);
  });

  it('удалённый поставщик: правила и ссылки в позициях не возвращаются после слияния', () => {
    const base = createDemoVault();
    const supplierId = 'sup-demo-2';
    const counts = countSupplierReferences(base, supplierId);
    expect(counts.rules).toBeGreaterThan(0);
    expect(counts.items).toBeGreaterThan(0);

    // Демо-данные создаются «сейчас», поэтому удаление ставим на минуту позже.
    const removedAt = new Date(Date.now() + 60_000).toISOString();
    const removed = removeSupplierWithReferences(
      { ...base, updatedAt: removedAt },
      supplierId,
      removedAt,
    );
    expect(removed.counts).toEqual(counts);
    expect(removed.doc.suppliers.some((s) => s.id === supplierId)).toBe(false);
    expect(
      removed.doc.rules.some(
        (r) => r.primarySupplierId === supplierId || r.alternativeSupplierId === supplierId,
      ),
    ).toBe(false);
    expect(removed.doc.tombstones).toContainEqual({
      id: supplierId,
      kind: 'supplier',
      deletedAt: removedAt,
    });
    expect(removed.doc.tombstones.filter((t) => t.kind === 'rule')).toHaveLength(counts.rules);
    expect(
      removed.doc.items.some(
        (it) => it.supplierId === supplierId || it.overrideSupplierId === supplierId,
      ),
    ).toBe(false);
    // Очищенные позиции получили новый updatedAt, остальные не тронуты.
    const cleared = removed.doc.items.filter((it) =>
      base.items.some((b) => b.id === it.id && b.supplierId === supplierId),
    );
    expect(cleared).toHaveLength(counts.items);
    expect(cleared.every((it) => it.updatedAt === removedAt)).toBe(true);

    // Копия другого устройства, где поставщик и правила ещё живы (снимок до удаления).
    const deviceB: VaultDocument = { ...base, updatedAt: new Date(Date.now() - 60_000).toISOString() };
    for (const merged of [
      mergeVaultDocuments(removed.doc, deviceB),
      mergeVaultDocuments(deviceB, removed.doc),
    ]) {
      expect(merged.suppliers.some((s) => s.id === supplierId)).toBe(false);
      expect(
        merged.rules.some(
          (r) => r.primarySupplierId === supplierId || r.alternativeSupplierId === supplierId,
        ),
      ).toBe(false);
      expect(
        merged.items.some(
          (it) => it.supplierId === supplierId || it.overrideSupplierId === supplierId,
        ),
      ).toBe(false);
    }
  });

  it('отмена удаления возвращает запись, снимает надгробие и переживает слияние', () => {
    const base = createDemoVault();
    const deletedAt = new Date().toISOString();
    const restoredAt = new Date(Date.now() + 1000).toISOString();

    // Позиция
    const item = base.items[0];
    const deletedItemDoc: VaultDocument = {
      ...base,
      updatedAt: deletedAt,
      items: base.items.filter((x) => x.id !== item.id),
      tombstones: recordTombstone(base.tombstones, 'item', item.id, deletedAt),
    };
    expect(deletedItemDoc.tombstones.some((t) => t.kind === 'item' && t.id === item.id)).toBe(
      true,
    );
    const restoredItemDoc: VaultDocument = {
      ...deletedItemDoc,
      updatedAt: restoredAt,
      items: [...deletedItemDoc.items, { ...item, updatedAt: restoredAt }],
      tombstones: removeTombstones(deletedItemDoc.tombstones, 'item', [item.id]),
    };
    expect(
      restoredItemDoc.tombstones.some((t) => t.kind === 'item' && t.id === item.id),
    ).toBe(false);
    for (const merged of [
      mergeVaultDocuments(restoredItemDoc, deletedItemDoc),
      mergeVaultDocuments(deletedItemDoc, restoredItemDoc),
    ]) {
      expect(merged.items.some((x) => x.id === item.id)).toBe(true);
      expect(merged.tombstones.some((t) => t.kind === 'item' && t.id === item.id)).toBe(false);
    }

    // Заявка со всеми её позициями
    const memo = base.memos.find((m) => base.items.some((it) => it.memoId === m.id))!;
    const memoItems = base.items.filter((it) => it.memoId === memo.id);
    const deletedMemoDoc: VaultDocument = {
      ...base,
      updatedAt: deletedAt,
      memos: base.memos.filter((m) => m.id !== memo.id),
      items: base.items.filter((it) => it.memoId !== memo.id),
      tombstones: memoItems.reduce(
        (tombstones, it) => recordTombstone(tombstones, 'item', it.id, deletedAt),
        recordTombstone(base.tombstones, 'memo', memo.id, deletedAt),
      ),
    };
    const restoredMemoDoc: VaultDocument = {
      ...deletedMemoDoc,
      updatedAt: restoredAt,
      memos: [...deletedMemoDoc.memos, { ...memo, updatedAt: restoredAt }],
      items: [
        ...deletedMemoDoc.items,
        ...memoItems.map((it) => ({ ...it, updatedAt: restoredAt })),
      ],
      tombstones: removeTombstones(
        removeTombstones(deletedMemoDoc.tombstones, 'memo', [memo.id]),
        'item',
        memoItems.map((it) => it.id),
      ),
    };
    for (const merged of [
      mergeVaultDocuments(restoredMemoDoc, deletedMemoDoc),
      mergeVaultDocuments(deletedMemoDoc, restoredMemoDoc),
    ]) {
      expect(merged.memos.some((m) => m.id === memo.id)).toBe(true);
      expect(merged.items.some((it) => it.memoId === memo.id)).toBe(true);
      expect(
        merged.tombstones.some(
          (t) => t.id === memo.id || memoItems.some((it) => it.id === t.id),
        ),
      ).toBe(false);
    }

    // Правило подбора
    const rule = base.rules[0];
    const deletedRuleDoc: VaultDocument = {
      ...base,
      updatedAt: deletedAt,
      rules: base.rules.filter((r) => r.id !== rule.id),
      tombstones: recordTombstone(base.tombstones, 'rule', rule.id, deletedAt),
    };
    const restoredRuleDoc: VaultDocument = {
      ...deletedRuleDoc,
      updatedAt: restoredAt,
      rules: [...deletedRuleDoc.rules, { ...rule, updatedAt: restoredAt }],
      tombstones: removeTombstones(deletedRuleDoc.tombstones, 'rule', [rule.id]),
    };
    for (const merged of [
      mergeVaultDocuments(restoredRuleDoc, deletedRuleDoc),
      mergeVaultDocuments(deletedRuleDoc, restoredRuleDoc),
    ]) {
      expect(merged.rules.some((r) => r.id === rule.id)).toBe(true);
      expect(merged.tombstones.some((t) => t.kind === 'rule' && t.id === rule.id)).toBe(false);
    }

    // Поставщик с правилами и ссылками в позициях
    const supplier =
      base.suppliers.find((s) => countSupplierReferences(base, s.id).rules > 0) ??
      base.suppliers[0];
    const removed = removeSupplierWithReferences(base, supplier.id, deletedAt);
    const removedRuleIds = base.rules
      .filter((r) => r.primarySupplierId === supplier.id || r.alternativeSupplierId === supplier.id)
      .map((r) => r.id);
    const removedItemRefs = base.items
      .filter((it) => it.supplierId === supplier.id || it.overrideSupplierId === supplier.id)
      .map((it) => ({
        id: it.id,
        supplierId: it.supplierId,
        overrideSupplierId: it.overrideSupplierId,
      }));
    const restoredSupplierDoc: VaultDocument = {
      ...removed.doc,
      updatedAt: restoredAt,
      suppliers: [...removed.doc.suppliers, { ...supplier, updatedAt: restoredAt }],
      rules: [
        ...removed.doc.rules,
        ...base.rules
          .filter((r) => removedRuleIds.includes(r.id))
          .map((r) => ({ ...r, updatedAt: restoredAt })),
      ],
      items: removed.doc.items.map((it) => {
        const ref = removedItemRefs.find((x) => x.id === it.id);
        if (!ref) return it;
        return {
          ...it,
          supplierId: ref.supplierId,
          overrideSupplierId: ref.overrideSupplierId,
          updatedAt: restoredAt,
        };
      }),
      tombstones: removeTombstones(
        removeTombstones(removed.doc.tombstones, 'supplier', [supplier.id]),
        'rule',
        removedRuleIds,
      ),
    };
    for (const merged of [
      mergeVaultDocuments(restoredSupplierDoc, removed.doc),
      mergeVaultDocuments(removed.doc, restoredSupplierDoc),
    ]) {
      expect(merged.suppliers.some((s) => s.id === supplier.id)).toBe(true);
      expect(merged.rules.some((r) => removedRuleIds.includes(r.id))).toBe(true);
      if (removedItemRefs.length > 0) {
        expect(
          merged.items.some(
            (it) => it.supplierId === supplier.id || it.overrideSupplierId === supplier.id,
          ),
        ).toBe(true);
      }
      expect(merged.tombstones.some((t) => t.kind === 'supplier' && t.id === supplier.id)).toBe(
        false,
      );
    }
  });

  it('mergeBeforeCloudPush учитывает локальные правки, сделанные во время сетевого pull', async () => {
    const base = createEmptyVault();
    const initialLocal: VaultDocument = {
      ...base,
      updatedAt: '2026-12-24T10:00:00.000Z',
      memos: [
        {
          id: 'm1',
          number: 'СЗ-1',
          department: 'Цех 1',
          createdAt: '2026-12-24T10:00:00.000Z',
          updatedAt: '2026-12-24T10:00:00.000Z',
        },
      ],
    };
    const editedWhilePulling: VaultDocument = {
      ...initialLocal,
      updatedAt: '2026-12-24T10:02:00.000Z',
      memos: [
        ...initialLocal.memos,
        {
          id: 'm-local-new',
          number: 'СЗ-2',
          department: 'Цех 2',
          createdAt: '2026-12-24T10:02:00.000Z',
          updatedAt: '2026-12-24T10:02:00.000Z',
        },
      ],
    };
    const remoteDoc: VaultDocument = {
      ...initialLocal,
      updatedAt: '2026-12-24T10:01:00.000Z',
      memos: [
        ...initialLocal.memos,
        {
          id: 'm-remote-new',
          number: 'СЗ-3',
          department: 'Цех 3',
          createdAt: '2026-12-24T10:01:00.000Z',
          updatedAt: '2026-12-24T10:01:00.000Z',
        },
      ],
    };

    let current = initialLocal;
    let saved: VaultDocument | null = null;
    const result = await mergeBeforeCloudPush({
      pull: async () => {
        // Симулируем правку пользователя, пока шёл сетевой запрос pull()
        current = editedWhilePulling;
        return { envelope: 'cloud' };
      },
      decrypt: async () => remoteDoc,
      currentDoc: initialLocal,
      getCurrentDoc: () => current,
      onMerged: async (merged) => {
        saved = merged;
      },
      push: async () => {},
    });

    expect(result.merged).toBe(true);
    const numbers = (saved ?? result.doc).memos.map((m) => m.number).sort();
    expect(numbers).toEqual(['СЗ-1', 'СЗ-2', 'СЗ-3']);
  });

  it('сокращение журнала аудита до 200 последних записей сохраняет целостность хэш-цепи', async () => {
    let log = createEmptyVault().auditLog;
    for (let i = 0; i < 235; i++) {
      log = await appendAuditEntry(log, 'TEST_ACTION', 'vault', `id-${i}`, `Запись ${i}`);
    }
    const trimmed = log.slice(-200);
    expect(trimmed).toHaveLength(200);
    const res = await verifyAuditChain(trimmed);
    expect(res.valid).toBe(true);
    expect(res.checkedCount).toBe(200);
  });

  it('round-trips helpdesk ticketNo through XLSX export/import', async () => {
    const demo = createDemoVault();
    demo.items[0] = { ...demo.items[0], ticketNo: 'HD-77441' };
    const xlsxBytes = await exportVaultToXlsx(demo);
    const { doc: imported } = await importWorkbookXlsx(xlsxBytes, 'roundtrip.xlsx');
    expect(imported.items.some((it) => it.ticketNo === 'HD-77441')).toBe(true);
  });

  it('skips cloud pull/merge and pushes local document directly when replaceCloud is true', async () => {
    const localDoc = createEmptyVault();
    localDoc.memos = [
      {
        id: 'm-fresh',
        number: 'СЗ-100',
        department: 'Цех 1',
        createdAt: '2026-12-24T12:00:00.000Z',
        updatedAt: '2026-12-24T12:00:00.000Z',
      },
    ];
    let pullCalls = 0;
    let decryptCalls = 0;
    let mergeCalls = 0;
    let pushCalls = 0;

    const result = await mergeBeforeCloudPush({
      replaceCloud: true,
      pull: async () => {
        pullCalls += 1;
        return { envelope: 'old-cloud' };
      },
      decrypt: async () => {
        decryptCalls += 1;
        return createDemoVault();
      },
      currentDoc: localDoc,
      getCurrentDoc: () => localDoc,
      onMerged: async () => {
        mergeCalls += 1;
      },
      push: async () => {
        pushCalls += 1;
      },
    });

    expect(pullCalls).toBe(0);
    expect(decryptCalls).toBe(0);
    expect(mergeCalls).toBe(0);
    expect(pushCalls).toBe(1);
    expect(result.merged).toBe(false);
    expect(result.doc).toBe(localDoc);
  });
});
