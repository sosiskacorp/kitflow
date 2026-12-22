import { describe, expect, it } from 'vitest';
import { createDemoVault } from '../domain/factory';
import {
  extractInvoiceHeader,
  isLikelyInvoiceText,
  matchInvoiceItemToVault,
  parseInvoiceItemsFromPages,
  parseInvoiceItemsFromText,
} from '../parsers/invoiceParser';

describe('Invoice Parser & Auto-Matcher', () => {
  it('detects Russian payment invoices and does not confuse them with УПД or memos', () => {
    const invoiceSample = `
      Образец заполнения платежного поручения
      БИК 044525225 Сч. № 40702810900000012345
      Счет на оплату № 442 от 10 декабря 2026 г.
      Поставщик: ООО «СпецПоставка-Альфа», ИНН 7700000001
      Всего наименований 2, на сумму 18 450,00 руб.
      Итого к оплате: 18 450,00
    `;
    const updSample = `
      Универсальный передаточный документ
      Счет-фактура № УПД-2026-15 от 15 декабря 2026 г.
      Продавец: ООО «ПромЗащита-Бета»
      Основание передачи Счет № 442 от 03.12.2026
      Всего к оплате 66 696,00
    `;
    expect(isLikelyInvoiceText(invoiceSample)).toBe(true);
    expect(isLikelyInvoiceText(updSample)).toBe(false);
    expect(isLikelyInvoiceText('Служебная записка на выдачу обуви')).toBe(false);
  });

  it('extracts invoice number, date, seller, total sum, and VAT sum', () => {
    const hdr = extractInvoiceHeader(`
      Счет на оплату № Т-1024/26 от 14 декабря 2026 г.
      Поставщик (Исполнитель): ООО «ПромЗащита-Бета», ИНН 7700000002, КПП 770001001
      В том числе НДС 20%: 3 075,00
      Всего к оплате: 18 450,00
    `);
    expect(hdr.invoiceNumber).toBe('Т-1024/26');
    expect(hdr.invoiceDate).toBe('2026-12-14');
    expect(hdr.sellerName).toBe('ООО «ПромЗащита-Бета»');
    expect(hdr.vatSum).toBe(3075);
    expect(hdr.totalSum).toBe(18450);
  });

  it('parses standard 1C invoice rows with and without SKU/article', () => {
    const text = `
      1 ART-101 Перчатки нитриловые (р. 9) 20 пар 225,00 4 500,00
      2 Куртка МОДЕЛЬ (48-50/170-176) 3 шт. 4 650,00 13 950,00
      Итого: 18 450,00
    `;
    const items = parseInvoiceItemsFromText(text);
    expect(items).toHaveLength(2);
    expect(items[0].article).toBe('ART-101');
    expect(items[0].name).toBe('Перчатки нитриловые');
    expect(items[0].size).toBe('9');
    expect(items[0].qty).toBe(20);
    expect(items[0].unit).toBe('пар');
    expect(items[0].unitPrice).toBe(225);
    expect(items[0].totalAmount).toBe(4500);

    expect(items[1].article).toBeUndefined();
    expect(items[1].name).toBe('Куртка МОДЕЛЬ');
    expect(items[1].size).toBe('48-50/170-176');
    expect(items[1].qty).toBe(3);
    expect(items[1].unit).toBe('шт.');
    expect(items[1].totalAmount).toBe(13950);
  });

  it('matches invoice rows to open vault requests via shared matcher', () => {
    const demo = createDemoVault();
    const matches = matchInvoiceItemToVault(
      { name: 'Перчатки нитриловые', size: '9', qty: 20, unit: 'пар', unitPrice: 225, totalAmount: 4500 },
      'ООО «ПромЗащита-Бета»',
      demo,
    );
    expect(matches.length).toBeGreaterThan(0);
    expect(matches[0].item.name).toBe('Перчатки нитриловые');
    expect(matches[0].score).toBeGreaterThan(0.5);
  });

  it('tolerates noisy OCR borders and wrapped size lines in invoices', () => {
    const noisy = `
      Счет на оплату № АВ-88 or 12 декабря 2026
      Поставщик: ООО «СпецПоставка-Альфа», ИНН 7700000001
      [1 | Куртка рабочая МОДЕЛЬ | 3 шт. | 4 650,00 | 13 950,00]
      (р. 48-50у170-176)
      Всего к оплате: 13 950,00
    `;
    const hdr = extractInvoiceHeader(noisy);
    expect(hdr.invoiceNumber).toBe('АВ-88');
    expect(hdr.invoiceDate).toBe('2026-12-12');
    const items = parseInvoiceItemsFromText(noisy);
    expect(items).toHaveLength(1);
    expect(items[0].size).toBe('48-50/170-176');
    expect(items[0].qty).toBe(3);
    expect(items[0].totalAmount).toBe(13950);
  });

  it('parses extended VAT/discount invoices, без НДС invoices, and multi-page invoices', () => {
    const page1 = `
      Счет на оплату № К-501 от 19 декабря 2026 г.
      Поставщик: ИП Тестовый, ИНН 7700000009
      1 Перчатки защитные (р. 10) 10 пар 100,00 1 000,00 22% 220,00 1 220,00
      2 Халат рабочий белый (р. 48-50/170-176) 2 шт. 1 500,00 Без НДС 3 000,00
    `;
    const page2 = `
      3 Ботинки защитные (р. 42) 1 пар 4 125,50 4 125,50
      Итого к оплате: 8 345,50
    `;
    const items = parseInvoiceItemsFromPages([page1, page2]);
    expect(items).toHaveLength(3);
    expect(items[0].lineNo).toBe(1);
    expect(items[0].totalAmount).toBe(1220);
    expect(items[0].unitPrice).toBe(122);
    expect(items[1].lineNo).toBe(2);
    expect(items[1].totalAmount).toBe(3000);
    expect(items[1].unitPrice).toBe(1500);
    expect(items[2].lineNo).toBe(3);
    expect(items[2].totalAmount).toBe(4125.5);
    expect(items[2].unitPrice).toBe(4125.5);
  });
});
