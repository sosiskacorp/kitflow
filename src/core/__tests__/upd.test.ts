import { describe, expect, it } from 'vitest';
import { createDemoVault } from '../domain/factory';
import {
  extractUpdHeader,
  isLikelyUpdText,
  matchUpdItemToVault,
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
});
