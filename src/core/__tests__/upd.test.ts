import { describe, expect, it } from 'vitest';
import { createDemoVault } from '../domain/factory';
import { computeVatBreakdown, formatMoney, formatRub, roundMoney } from '../domain/schema';
import {
  extractUpdHeader,
  isLikelyUpdText,
  matchUpdItemToVault,
  parseUpdItemsFromPages,
  parseUpdItemsFromText,
} from '../parsers/updParser';

describe('УПД Parser & Receipt Auto-Matcher', () => {
  it('detects УПД documents accurately', () => {
    const sample = `
      Универсальный передаточный документ
      Счет-фактура № УПД-2026-15 от 15 декабря 2026 г.
      Продавец: ООО «ПромЗащита-Бета»
      Основание передачи (сдачи) / получения (приемки) Счет № 442 от 03.12.2026
      Всего к оплате 66 696,00
    `;
    expect(isLikelyUpdText(sample)).toBe(true);
    expect(isLikelyUpdText('Служебная записка на выдачу перчаток')).toBe(false);
  });

  it('extracts УПД header fields with Russian month dates', () => {
    const hdr = extractUpdHeader(`
      Счет-фактура № УТ-9001 от 18 декабря 2026 г. (1)
      Продавец: ООО «СпецПоставка-Альфа» (2)
      Основание передачи (сдачи) / получения (приемки) Спецификация № 12 к договору поставки № Д-101/2026
      Всего к оплате (9) 70 969,00
    `);
    expect(hdr.updNumber).toBe('УТ-9001');
    expect(hdr.updDate).toBe('2026-12-18');
    expect(hdr.sellerName).toBe('ООО «СпецПоставка-Альфа»');
    expect(hdr.basis).toContain('Спецификация № 12');
    expect(hdr.totalSum).toBe(70969);
  });

  it('parses УПД rows with decimal comma quantities, sizes, and VAT totals', () => {
    const text = `
      Пер 100 1 Перчатки нитриловые (9) 715 пар 20,000 17,05 341,00 без акциза 22% 75,02 416,02
      ХЛ-200 2 Халат х/б белый (48-50)/170-176 796 шт 5,000 1 002,46 5 012,30 без акциза 22% 1 102,70 6 115,00
    `;
    const items = parseUpdItemsFromText(text);
    expect(items).toHaveLength(2);
    expect(items[0].article).toBe('Пер 100');
    expect(items[0].size).toBe('9');
    expect(items[0].qty).toBe(20);
    expect(items[0].unit).toBe('пар');
    expect(items[0].totalAmount).toBe(416.02);

    expect(items[1].size).toBe('48-50/170-176');
    expect(items[1].qty).toBe(5);
    expect(items[1].unit).toBe('шт.');
    expect(items[1].totalAmount).toBe(6115);
  });

  it('matches УПД rows to open requests in vault', () => {
    const demo = createDemoVault();
    const matches = matchUpdItemToVault(
      { name: 'Перчатки нитриловые', size: '9', qty: 20, unit: 'пар', totalAmount: 4500 },
      'ООО «ПромЗащита-Бета»',
      demo,
    );
    expect(matches.length).toBeGreaterThan(0);
    expect(matches[0].item.name).toBe('Перчатки нитриловые');
    expect(matches[0].score).toBeGreaterThan(0.5);
  });

  it('parses noisy multi-line scanned УПД rows with OCR borders, typos, and wrapped sizes', () => {
    const noisyText = `
      Универсальный передаточный документ
      Счет-фактура № ТЕСТ-99 or 18 декабря 2026
      Продавец: ‚090 «ПромЗащита-Бета»
      Документ об отгрузке: Универсальный передаточный документ, № ТЕСТ-99 — от 18 декабря 2026
      Наименование товара прослеживаемости
      [Пер 100° 1 Перчатки нитриловые (06-043), [715 400,000] 43,27 952,13 5 280,00]
      нитрил, неопудренные
      голубой (9)
      [RE-00001234 [Xanar мужской рабочий 3 1155.74 5779.69 без 7050,00
      тк.диагональ, синий
      (@4-46)170-176)
      Всего к оплате 12 330,00
    `;
    const hdr = extractUpdHeader(noisyText);
    expect(hdr.updNumber).toBe('ТЕСТ-99');
    expect(hdr.updDate).toBe('2026-12-18');
    expect(hdr.sellerName).toBe('ООО «ПромЗащита-Бета»');

    const rows = parseUpdItemsFromText(noisyText);
    expect(rows.length).toBe(2);
    expect(rows[0].qty).toBe(400);
    expect(rows[0].size).toBe('9');
    expect(rows[0].unit).toBe('пар');
    expect(rows[0].totalAmount).toBe(5280);

    expect(rows[1].name).toContain('Халат');
    expect(rows[1].size).toBe('44-46/170-176');
    expect(rows[1].totalAmount).toBe(7050);
  });

  it('matches noisy OCR product typos and basis invoice numbers', () => {
    const demo = createDemoVault();
    const targetItem = demo.items.find((i) => i.name.includes('Перчатки'));
    if (targetItem) targetItem.invoiceNo = 'Счёт № 7741 от 01.12.2026';

    const matches = matchUpdItemToVault(
      { name: 'Перчатки нтриловые (06-043)', size: '9', qty: 20, unit: 'пар', totalAmount: 4500 },
      'ООО «ПромЗащита-Бета»',
      demo,
      'Счет № 7741 от 01.12.2026',
    );
    expect(matches.length).toBeGreaterThan(0);
    expect(matches[0].reason).toContain('№ счёта/спец.');
    expect(matches[0].score).toBeGreaterThan(0.7);
  });

  it('keeps all rows across multi-page УПД scans when page 2 repeats the table header', () => {
    const page1 = `
      Универсальный передаточный документ
      Счет-фактура № ТЕСТ-200 от 18 декабря 2026
      Продавец: ООО «ПромЗащита-Бета»
      Наименование товара прослеживаемости
      [АБ-00001001 1 Халат мужской рабочий 796 5,000 1 155,74 без 22% 7 050,00
      тк.диагональ
      (44-46)/170-176)
      [АБ-00001001 2 Халат мужской рабочий 796 2,000 1 155,74 без 22% 2 820,00
      тк.диагональ
      (48-50)/170-176)
    `;
    const page2 = `
      Универсальный передаточный документ № ТЕСТ-200 от 18 декабря 2026 Лист 2
      Наименование товара прослеживаемости
      [АБ-00001002 3 Ха женский рабочий 796 2,000 1 201,64 без 22% 2 932,00
      тк.диагональ
      (48-50)/170-176)
      Всего к оплате 12 802,00
    `;
    const rows = parseUpdItemsFromPages([page1, page2]);
    expect(rows).toHaveLength(3);
    expect(rows[0].lineNo).toBe(1);
    expect(rows[0].size).toBe('44-46/170-176');
    expect(rows[0].qty).toBe(5);
    expect(rows[0].unitPrice).toBe(1410);
    expect(rows[0].totalAmount).toBe(7050);

    expect(rows[1].lineNo).toBe(2);
    expect(rows[1].size).toBe('48-50/170-176');
    expect(rows[1].qty).toBe(2);
    expect(rows[1].totalAmount).toBe(2820);

    expect(rows[2].lineNo).toBe(3);
    expect(rows[2].name).toContain('Халат женский');
    expect(rows[2].unitPrice).toBe(1466);
    expect(rows[2].totalAmount).toBe(2932);
  });

  it('rounds and formats money strictly to exact kopecks', () => {
    expect(roundMoney(1234.567)).toBe(1234.57);
    expect(roundMoney(100 / 3)).toBe(33.33);
    expect(formatMoney(1234.5)).toMatch(/1[\s\u00a0]234,50/);
    expect(formatRub(7050)).toMatch(/7[\s\u00a0]050,00 ₽/);
    expect(formatRub(undefined)).toBe('—');
  });

  it('detects and extracts ТОРГ-12 delivery notes and без НДС rows', () => {
    const torg12 = `
      Товарная накладная № ТН-305 от 20 декабря 2026 г.
      Форма по ОКУД ТОРГ-12
      Поставщик: ООО «СпецПоставка-Альфа»
      Вид упаковки
      Перчатки х/б (р. 9) 715 пар 100,000 45,50 4 550,00 без НДС 4 550,00
      Всего к оплате 4 550,00
    `;
    expect(isLikelyUpdText(torg12)).toBe(true);
    const hdr = extractUpdHeader(torg12);
    expect(hdr.updNumber).toBe('ТН-305');
    expect(hdr.updDate).toBe('2026-12-20');
    expect(hdr.sellerName).toBe('ООО «СпецПоставка-Альфа»');
    const rows = parseUpdItemsFromText(torg12);
    expect(rows).toHaveLength(1);
    expect(rows[0].qty).toBe(100);
    expect(rows[0].vatRate).toBe(0);
    expect(rows[0].unitPriceExVat).toBe(45.5);
    expect(rows[0].sumExVat).toBe(4550);
    expect(rows[0].vatAmount).toBe(0);
    expect(rows[0].unitPrice).toBe(45.5);
    expect(rows[0].totalAmount).toBe(4550);
  });

  it('computes bidirectional exact-kopeck VAT breakdowns for 22%, 20%, and 0%', () => {
    const b22 = computeVatBreakdown({ qty: 5, vatRate: 22, source: 'totalVat', value: 7050 });
    expect(b22.sumExVat).toBe(5778.69);
    expect(b22.vatAmount).toBe(1271.31);
    expect(b22.unitPriceExVat).toBe(1155.74);
    expect(b22.unitPriceVat).toBe(1410);
    expect(roundMoney(b22.sumExVat + b22.vatAmount)).toBe(b22.totalAmount);

    const b22Ex = computeVatBreakdown({ qty: 400, vatRate: 22, source: 'priceExVat', value: 10.82 });
    expect(b22Ex.sumExVat).toBe(4328);
    expect(roundMoney(b22Ex.sumExVat + b22Ex.vatAmount)).toBe(b22Ex.totalAmount);

    const b22Sum = computeVatBreakdown({ qty: 400, vatRate: 22, source: 'totalVat', value: 5280 });
    expect(b22Sum.sumExVat).toBe(4327.87);
    expect(b22Sum.vatAmount).toBe(952.13);
    expect(b22Sum.unitPriceExVat).toBe(10.82);
    expect(b22Sum.unitPriceVat).toBe(13.2);

    const b20 = computeVatBreakdown({ qty: 2, vatRate: 20, source: 'priceVat', value: 1200 });
    expect(b20.totalAmount).toBe(2400);
    expect(b20.sumExVat).toBe(2000);
    expect(b20.vatAmount).toBe(400);

    const b0 = computeVatBreakdown({ qty: 3, vatRate: 0, source: 'sumExVat', value: 1500 });
    expect(b0.vatAmount).toBe(0);
    expect(b0.totalAmount).toBe(1500);
    expect(b0.unitPriceVat).toBe(500);
  });
});
