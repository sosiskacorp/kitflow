import { describe, expect, it } from 'vitest';
import { createDemoVault } from '../domain/factory';
import { findBestProductCard, normalizeProductName } from '../domain/productCards';
import type { LineItem, ProductCard, Supplier } from '../domain/schema';
import { buildLimitReport, evaluateInvoiceLimit, parseInvoiceDateIso } from '../limits/limitEngine';
import { buildEmlContent, buildOrderBaskets, generateSupplierLetter } from '../letters/letterGenerator';
import { detectDuplicates, matchSupplierForItem } from '../matching/matcher';
import { sanitizeSpreadsheetCell } from '../exporters/formulaGuard';
import { extractMemoHeader, parseRowsTemplateTable1 } from '../parsers/memoHeuristics';
import { exportVaultToXlsx } from '../exporters/xlsxExporter';
import { exportSpecificationToDocx } from '../exporters/docxSpecExporter';
import { importWorkbookXlsx } from '../parsers/xlsxImporter';

describe('Matching Engine, Limits, Letters, Parsers & Exporters', () => {
  it('uses longest-keyword rule matching', () => {
    const rules = [
      { id: '1', keyword: 'перчатк', group: 'g', primarySupplierId: 's1', hint: '' },
      { id: '2', keyword: 'перчатки нитриловые', group: 'g', primarySupplierId: 's2', hint: '' },
    ];
    expect(matchSupplierForItem('Перчатки х/б', rules).autoSupplierId).toBe('s1');
    expect(matchSupplierForItem('Перчатки нитриловые синие', rules).autoSupplierId).toBe('s2');
  });

  it('detects duplicate memos and overlapping items across requests', () => {
    const demo = createDemoVault();
    const warnings = detectDuplicates(
      'СЗ-01-999',
      [{ name: 'Костюм утепленный зимний', size: '52-54/170-176', qty: 3 }],
      demo.memos,
      demo.items,
    );
    expect(warnings.some((w) => w.type === 'overlapping_item')).toBe(true);
  });

  it('parses invoice dates and computes 200 000 ₽ monthly limit verdicts', () => {
    expect(parseInvoiceDateIso('Счёт № 123 от 15.12.2026')).toBe('2026-12-15');
    const demo = createDemoVault();
    const beta = demo.suppliers.find((s) => s.id === 'sup-demo-2')!;
    const alpha = demo.suppliers.find((s) => s.id === 'sup-demo-1')!;

    // Beta already has 168 500 ₽ without contract in Dec 2026
    const ok = evaluateInvoiceLimit({
      supplier: beta,
      invoiceDateIso: '2026-12-22',
      amountRub: 20_000,
      items: demo.items,
      settings: demo.limits,
    });
    expect(ok.verdict).toBe('without_contract');

    const overNoContract = evaluateInvoiceLimit({
      supplier: beta,
      invoiceDateIso: '2026-12-22',
      amountRub: 50_000,
      items: demo.items,
      settings: demo.limits,
    });
    expect(overNoContract.verdict).toBe('limit_exceeded_no_contract');

    const overWithContract = evaluateInvoiceLimit({
      supplier: alpha,
      invoiceDateIso: '2026-12-22',
      amountRub: 250_000,
      items: demo.items,
      settings: demo.limits,
    });
    expect(overWithContract.verdict).toBe('specification');

    const report = buildLimitReport(demo.items, demo.suppliers, 2026);
    expect(report.totalWithoutContractByMonth[11]).toBe(183_300);
  });

  it('lists limit exceedances strictly above 200 000 ₽ per supplier-month', () => {
    const suppliers = [
      { id: 's1', name: 'Спецобъединение-Н' },
      { id: 's2', name: 'НВС' },
      { id: 's3', name: 'ТД ТРАКТ' },
    ] as Supplier[];
    const mkItem = (
      id: string,
      supplierId: string,
      totalAmount: number,
      invoiceNo: string,
    ): LineItem => ({
      id,
      memoId: 'm1',
      status: 'paid',
      name: 'Товар',
      qty: 1,
      unit: 'шт.',
      supplierId,
      totalAmount,
      invoiceNo,
      contractSpec: 'без договора',
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const items = [
      mkItem('i1', 's1', 200_000, 'Счёт № 1 от 10.04.2026'), // ровно 200 000 — не превышение
      mkItem('i2', 's1', 200_000.01, 'Счёт № 2 от 10.07.2026'), // превышение
      mkItem('i3', 's2', 320_053, 'Счёт № 3 от 05.09.2026'),
      mkItem('i4', 's2', 100_000, 'Счёт № 4 от 05.02.2026'),
    ];

    const report = buildLimitReport(items, suppliers, 2026, 200_000);
    expect(report.exceedances).toHaveLength(2);
    expect(report.exceedances[0]).toMatchObject({
      supplierName: 'НВС',
      monthIdx: 8,
      amount: 320_053,
    });
    expect(report.exceedances[0].share).toBeCloseTo(320_053 / 200_000, 6);
    expect(report.exceedances[1]).toMatchObject({
      supplierName: 'Спецобъединение-Н',
      monthIdx: 6,
      amount: 200_000.01,
    });
  });

  it('excludes ordered items from letters and generates RFC-5322 .eml', () => {
    const demo = createDemoVault();
    const baskets = buildOrderBaskets({
      items: demo.items,
      suppliers: demo.suppliers,
      rules: demo.rules,
    });
    const betaGroup = baskets.find((g) => g.supplier.id === 'sup-demo-2');
    // item-demo-3 is already requested & item-demo-6 is received -> beta has 0 active items!
    expect(betaGroup).toBeUndefined();

    const alphaGroup = baskets.find((g) => g.supplier.id === 'sup-demo-1')!;
    const letter = generateSupplierLetter({
      group: alphaGroup,
      memos: demo.memos,
      signature: demo.signature,
    });
    expect(letter.body).toContain('Костюм утепленный зимний');
    expect(letter.body).toContain('допоставки');
    const eml = buildEmlContent(letter);
    expect(eml).toContain('X-Unsent: 1');
    expect(eml).toContain('Content-Transfer-Encoding: base64');
  });

  it('parses memo headers, anomalies and Template 1 tables', () => {
    const hdr = extractMemoHeader('16.12.2026 № СЗ100- для I полугодия 22027 года\nЦех № 1');
    expect(hdr.memoNumber).toBe('СЗ100-б/н');
    expect(hdr.memoDate).toBe('2026-12-16');
    expect(hdr.anomalies.length).toBeGreaterThanOrEqual(2);

    const parsedRows = parseRowsTemplateTable1([
      ['№ п/п', 'Наименование', 'Размер', 'Количество'],
      ['1.', 'Футболка ТЕСТ', 'L ХL 2ХL 3ХL', '20шт. 20шт. 15шт. 10шт.'],
      ['2.', 'Куртка МОДЕЛЬ', '52-54/170-176', '50 шт.'],
    ]);
    expect(parsedRows).toHaveLength(5);
    expect(parsedRows[1].size).toBe('XL');
    expect(parsedRows[4].qty).toBe(50);
  });

  it('neutralizes spreadsheet formula injection (CWE-1236)', () => {
    expect(sanitizeSpreadsheetCell('=CMD|\' /C calc\'!A0')).toBe("'=CMD|' /C calc'!A0");
    expect(sanitizeSpreadsheetCell('+1+1')).toBe("'+1+1");
    expect(sanitizeSpreadsheetCell('@SUM(A1)')).toBe("'@SUM(A1)");
    expect(sanitizeSpreadsheetCell(42)).toBe(42);
  });

  it('round-trips XLSX export/import and generates DOCX specification', async () => {
    const demo = createDemoVault();
    const xlsxBytes = await exportVaultToXlsx(demo);
    expect(xlsxBytes.byteLength).toBeGreaterThan(2000);
    const { doc: imported } = await importWorkbookXlsx(xlsxBytes, 'test.xlsx');
    expect(imported.suppliers.length).toBe(demo.suppliers.length);
    expect(imported.rules.length).toBe(demo.rules.length);

    const docxBytes = await exportSpecificationToDocx({
      specNumber: '7',
      specDateIso: '2026-12-22',
      deliveryTerm: '21 календарный день',
      buyerOrg: 'Демо-организация',
      supplier: demo.suppliers[0],
      lines: [
        {
          index: 1,
          name: 'Костюм утепленный',
          size: '52-54/170-176',
          unit: 'компл.',
          qty: 2,
          unitPriceVat: 9500,
        },
      ],
    });
    // DOCX is a valid ZIP starting with PK\x03\x04
    expect(docxBytes[0]).toBe(0x50);
    expect(docxBytes[1]).toBe(0x4b);
    expect(docxBytes.byteLength).toBeGreaterThan(2000);
  });

  it('finds product cards by exact or fuzzy swapped-word match', () => {
    const sampleCard: ProductCard = {
      id: 'card_1',
      normalizedName: normalizeProductName('Перчатки нитриловые защитные'),
      displayName: 'Перчатки нитриловые защитные',
      updatedAt: '2026-12-22T00:00:00.000Z',
    };
    const map = new Map([[sampleCard.normalizedName, sampleCard]]);
    // Exact match ignoring size suffix
    expect(findBestProductCard('Перчатки нитриловые защитные (р. 9)', map)?.id).toBe('card_1');
    // Swapped word order fuzzy match
    expect(findBestProductCard('Защитные перчатки нитриловые', map)?.id).toBe('card_1');
    // Unrelated product should not match
    expect(findBestProductCard('Каска строительная белая', map)).toBeUndefined();
  });
});
