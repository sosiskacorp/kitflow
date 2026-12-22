import { describe, expect, it } from 'vitest';
import { parseFreeformOcrLines, parseMemoItemsFromPages } from '../parsers/memoHeuristics';

describe('Multi-Format СЗ (Memo) Parsers', () => {
  it('parses Page 1 inline prose, bullets, em-dashes, and semicolon lists', () => {
    const lines = [
      'Служебная записка № СЗ-01-101 от 15.12.2026',
      'Прошу приобрести: Кепка рабочая — 17 шт.; Жилет утеплённый (р. 48-50/170-176) — 2 шт.',
      '- Перчатки нитриловые, р. 9, 20 пар',
      'Ботинки зимние в количестве 3 пар',
      'Куртка рабочая',
      '(р. 52-54/182-188) — 1 шт.',
      'Итого: 43 ед.',
      'Начальник отдела Иванов И.И.',
    ];
    const items = parseFreeformOcrLines(lines, 80);
    expect(items).toHaveLength(5);

    expect(items[0]).toMatchObject({ name: 'Кепка рабочая', qty: 17, unit: 'шт.' });
    expect(items[1]).toMatchObject({ name: 'Жилет утеплённый', size: '48-50/170-176', qty: 2, unit: 'шт.' });
    expect(items[2]).toMatchObject({ name: 'Перчатки нитриловые', size: '9', qty: 20, unit: 'пар' });
    expect(items[3]).toMatchObject({ name: 'Ботинки зимние', qty: 3, unit: 'пар' });
    expect(items[4]).toMatchObject({ name: 'Куртка рабочая', size: '52-54/182-188', qty: 1, unit: 'шт.' });
  });

  it('prefers consolidated summary table on page 2+ to prevent double-counting page 1 rows', () => {
    const page1 = `
      Служебная записка № СЗ-01-202 от 16.12.2026
      Перечень сотрудников для выдачи:
      Перчатки утеплённые (р. 9) — 2 пар
      Перчатки утеплённые (р. 9) — 2 пар
    `;
    const page2 = `
      Сводная таблица потребности
      Перчатки утеплённые (р. 9) — 4 пар
      Халат белый (р. 48-50/170-176) — 3 шт.
    `;
    const res = parseMemoItemsFromPages([page1, page2], 82);
    expect(res.items).toHaveLength(2);
    expect(res.items[0]).toMatchObject({ name: 'Перчатки утеплённые', size: '9', qty: 4, unit: 'пар' });
    expect(res.items[1]).toMatchObject({ name: 'Халат белый', size: '48-50/170-176', qty: 3, unit: 'шт.' });
    expect(res.formatNote).toContain('стр. 2');
    expect(res.formatNote).toContain('не задвоить');
  });

  it('expands OCR size-matrix summary tables into individual sized items', () => {
    const page1 = `
      Сводная потребность по размерам
      Наименование 44-46 48-50 52-54 Всего
      Куртка зимняя 2 5 3 10
      Ботинки утеплённые 1 0 2 3
    `;
    const res = parseMemoItemsFromPages([page1], 75);
    expect(res.items).toHaveLength(5);
    expect(res.items[0]).toMatchObject({ name: 'Куртка зимняя', size: '44-46', qty: 2, unit: 'шт.' });
    expect(res.items[1]).toMatchObject({ name: 'Куртка зимняя', size: '48-50', qty: 5, unit: 'шт.' });
    expect(res.items[2]).toMatchObject({ name: 'Куртка зимняя', size: '52-54', qty: 3, unit: 'шт.' });
    expect(res.items[3]).toMatchObject({ name: 'Ботинки утеплённые', size: '44-46', qty: 1, unit: 'пар' });
    expect(res.items[4]).toMatchObject({ name: 'Ботинки утеплённые', size: '52-54', qty: 2, unit: 'пар' });
  });
});
