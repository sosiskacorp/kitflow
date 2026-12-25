import { describe, expect, it } from 'vitest';
import { createEmptyVault } from '../domain/factory';
import type { LineItem, RequestMemo, VaultDocument } from '../domain/schema';
import { checkTable, TABLE_ISSUE_KINDS, type TableIssueKind } from '../validation/tableCheck';
import {
  importWorkbookXlsx,
  normalizeDeliveryTerm,
  normalizeMemoNumber,
} from '../parsers/xlsxImporter';

const NOW = '2026-12-25T00:00:00.000Z';

function memo(number: string, date?: string, id = 'memo-1'): RequestMemo {
  return { id, number, date, department: 'Цех №1', createdAt: NOW, updatedAt: NOW };
}

function item(patch: Partial<LineItem> & { id?: string } = {}): LineItem {
  return {
    id: 'item-1',
    memoId: 'memo-1',
    status: 'received',
    name: 'Каска защитная',
    qty: 2,
    unit: 'шт.',
    supplierId: 'sup-1',
    totalAmount: 1000,
    requestedDate: '2026-11-02',
    paidDate: '2026-11-05',
    receivedDate: '2026-11-10',
    deliveryTerm: '08.11.2026',
    createdAt: NOW,
    updatedAt: NOW,
    ...patch,
  };
}

function docWith(memos: RequestMemo[], items: LineItem[]): VaultDocument {
  return { ...createEmptyVault(2026), memos, items };
}

function kinds(issues: { kind: TableIssueKind }[]): TableIssueKind[] {
  return issues.map((i) => i.kind);
}

describe('checkTable', () => {
  it('returns no issues for a clean table', () => {
    const { issues, counts } = checkTable(
      docWith([memo('Лф08-04-216', '2026-11-01')], [item()]),
    );
    expect(issues).toEqual([]);
    expect(Object.values(counts).every((n) => n === 0)).toBe(true);
    expect(Object.keys(counts).sort()).toEqual([...TABLE_ISSUE_KINDS].sort());
  });

  it('does not mutate the document', () => {
    const doc = docWith([memo('Лф08-04-216', '2026-11-01')], [item({ totalAmount: undefined })]);
    const before = JSON.stringify(doc);
    checkTable(doc);
    expect(JSON.stringify(doc)).toBe(before);
  });

  it('flags paidDate before memo date as error', () => {
    const { issues, counts } = checkTable(
      docWith(
        [memo('Лф08-04-216', '2026-04-21')],
        [item({ paidDate: '2025-05-06', requestedDate: '2026-04-22' })],
      ),
    );
    expect(counts.paid_before_request).toBe(1);
    const issue = issues.find((i) => i.kind === 'paid_before_request')!;
    expect(issue.severity).toBe('error');
    expect(issue.message).toContain('06.05.2025');
    expect(issue.message).toContain('21.04.2026');
    expect(issue.memoNumber).toBe('Лф08-04-216');
    expect(issue.itemId).toBe('item-1');
  });

  it('flags requestedDate before memo date as warn', () => {
    const { issues, counts } = checkTable(
      docWith(
        [memo('Лф08-04-216', '2026-11-10')],
        [item({ requestedDate: '2026-11-01', paidDate: '2026-11-15', receivedDate: '2026-11-20' })],
      ),
    );
    expect(counts.requested_before_request).toBe(1);
    expect(issues.find((i) => i.kind === 'requested_before_request')!.severity).toBe('warn');
  });

  it('flags receivedDate before memo date as warn', () => {
    const { issues, counts } = checkTable(
      docWith(
        [memo('Лф291-04-40', '2026-11-23')],
        [item({ requestedDate: '2026-11-24', paidDate: '2026-11-25', receivedDate: '2026-01-01' })],
      ),
    );
    expect(counts.received_before_request).toBe(1);
    expect(issues.find((i) => i.kind === 'received_before_request')!.severity).toBe('warn');
  });

  it('flags 01.01 received date as placeholder', () => {
    const { issues, counts } = checkTable(
      docWith([memo('Лф08-04-216', '2025-11-01')], [item({ receivedDate: '2026-01-01' })]),
    );
    expect(counts.received_placeholder).toBe(1);
    const issue = issues.find((i) => i.kind === 'received_placeholder')!;
    expect(issue.severity).toBe('warn');
    expect(issue.message).toContain('01.01.2026');
  });

  it('flags delivery term later than receipt date', () => {
    const { issues, counts } = checkTable(
      docWith([memo('Лф270-04-02', '2026-01-10')], [item({ deliveryTerm: '20.02.2026', receivedDate: '2026-02-06' })]),
    );
    expect(counts.term_after_received).toBe(1);
    const issue = issues.find((i) => i.kind === 'term_after_received')!;
    expect(issue.severity).toBe('warn');
    expect(issue.message).toContain('20.02.2026');
    expect(issue.message).toContain('06.02.2026');
  });

  it('flags delivery term of «до …» form that is not a date as info', () => {
    const { issues, counts } = checkTable(
      docWith([memo('Лф300-04-27', '2026-01-10')], [item({ deliveryTerm: 'до 13.03.2026' })]),
    );
    expect(counts.term_not_date).toBe(1);
    const issue = issues.find((i) => i.kind === 'term_not_date')!;
    expect(issue.severity).toBe('info');
    expect(issue.message).toContain('до 13.03.2026');
    expect(counts.term_after_received).toBe(0);

    const approx = checkTable(
      docWith([memo('Лф300-04-27', '2026-01-10')], [item({ deliveryTerm: 'до конца декабря' })]),
    );
    expect(approx.counts.term_not_date).toBe(1);
  });

  it('does not flag free-text delivery terms like «в наличии» or «18 дней»', () => {
    const terms = ['в наличии', '18 дней', 'конец дек / нач. янв', '20 дней'];
    const flagged = terms.map(
      (deliveryTerm) =>
        checkTable(docWith([memo('Лф300-04-27', '2026-01-10')], [item({ deliveryTerm })]))
          .counts.term_not_date,
    );
    expect(flagged).toEqual([0, 0, 0, 0]);
  });

  it('ignores empty delivery term', () => {
    const { issues } = checkTable(
      docWith([memo('Лф08-04-216', '2026-11-01')], [item({ deliveryTerm: undefined })]),
    );
    expect(kinds(issues)).not.toContain('term_not_date');
  });

  it('flags empty amount when payment or receipt is filled', () => {
    const paid = checkTable(
      docWith([memo('Лф09-04-274', '2026-11-22')], [item({ totalAmount: undefined })]),
    );
    expect(paid.counts.empty_amount).toBe(1);
    expect(paid.issues.find((i) => i.kind === 'empty_amount')!.message).toContain('оплата');

    const received = checkTable(
      docWith(
        [memo('Лф09-04-274', '2026-11-22')],
        [item({ totalAmount: undefined, paidDate: undefined })],
      ),
    );
    expect(received.counts.empty_amount).toBe(1);
    expect(received.issues.find((i) => i.kind === 'empty_amount')!.message).toContain('поступление');

    const noDates = checkTable(
      docWith(
        [memo('Лф09-04-274', '2026-11-22')],
        [
          item({
            totalAmount: undefined,
            paidDate: undefined,
            receivedDate: undefined,
            status: 'to_order',
            requestedDate: undefined,
            deliveryTerm: undefined,
          }),
        ],
      ),
    );
    expect(noDates.counts.empty_amount).toBe(0);
  });

  it('flags empty supplier unless the item is cancelled or already in stock', () => {
    const { counts } = checkTable(
      docWith([memo('Лф08-04-216', '2026-11-01')], [item({ supplierId: undefined })]),
    );
    expect(counts.empty_supplier).toBe(1);

    const cancelled = checkTable(
      docWith(
        [memo('Лф08-04-216', '2026-11-01')],
        [item({ supplierId: undefined, status: 'cancelled' })],
      ),
    );
    expect(cancelled.counts.empty_supplier).toBe(0);

    const inStock = checkTable(
      docWith(
        [memo('Лф08-04-216', '2026-11-01')],
        [item({ supplierId: undefined, status: 'in_stock', note: 'В наличии' })],
      ),
    );
    expect(inStock.counts.empty_supplier).toBe(0);
  });

  it('flags requested status without request date', () => {
    const { issues, counts } = checkTable(
      docWith(
        [memo('Лф08-04-216', '2026-11-01')],
        [item({ status: 'requested', requestedDate: undefined, paidDate: undefined, receivedDate: undefined })],
      ),
    );
    expect(counts.requested_without_date).toBe(1);
    expect(issues.find((i) => i.kind === 'requested_without_date')!.severity).toBe('warn');
  });

  it('does not flag requested status without date when the note mentions a sent request', () => {
    const notes = [
      'Запрос отправлен 02.11.2026',
      'запрос поставщику отправлен',
      'ЗАКАЗАНО',
      'sent to supplier',
    ];
    const flagged = notes.map(
      (note) =>
        checkTable(
          docWith(
            [memo('Лф08-04-216', '2026-11-01')],
            [
              item({
                status: 'requested',
                requestedDate: undefined,
                paidDate: undefined,
                receivedDate: undefined,
                note,
              }),
            ],
          ),
        ).counts.requested_without_date,
    );
    expect(flagged).toEqual([0, 0, 0, 0]);

    const emptyNote = checkTable(
      docWith(
        [memo('Лф08-04-216', '2026-11-01')],
        [
          item({
            status: 'requested',
            requestedDate: undefined,
            paidDate: undefined,
            receivedDate: undefined,
            note: 'ждём счёт',
          }),
        ],
      ),
    );
    expect(emptyNote.counts.requested_without_date).toBe(1);

    const journalNote = checkTable(
      docWith(
        [memo('Лф08-04-216', '2026-11-01')],
        [
          item({
            status: 'requested',
            requestedDate: undefined,
            paidDate: undefined,
            receivedDate: undefined,
            journalComment: 'ЗАКАЗАНО, запрос отправлен 02.11.2026',
          }),
        ],
      ),
    );
    expect(journalNote.counts.requested_without_date).toBe(0);
  });

  it('flags two memo numbers in one cell', () => {
    const { issues, counts } = checkTable(
      docWith([memo('Лф08-04-38, 43', '2026-11-01')], [item()]),
    );
    expect(counts.memo_number_double).toBe(1);
    expect(issues.find((i) => i.kind === 'memo_number_double')!.message).toContain('Лф08-04-38, 43');

    const repeated = checkTable(
      docWith([memo('Лф006-04-359, Лф006-04-359', '2026-11-01')], [item()]),
    );
    expect(repeated.counts.memo_number_double).toBe(1);
  });

  it('flags non-standard memo number as info, allowing «(дозаказ)» and «б/н (HD …)»', () => {
    const bad = checkTable(docWith([memo('008.2-452', '2026-11-01')], [item()]));
    expect(bad.counts.memo_number_format).toBe(1);
    expect(bad.issues.find((i) => i.kind === 'memo_number_format')!.severity).toBe('info');

    const ok = [
      'Лф08-04-216',
      'Лф008.2-04-331',
      'Лф08-04-216 (дозаказ)',
      'б/н (HD 4483)',
    ].map((num) => checkTable(docWith([memo(num, '2026-11-01')], [item()])).counts.memo_number_format);
    expect(ok).toEqual([0, 0, 0, 0]);
  });

  it('flags duplicate rows once per item', () => {
    const dup = item({ id: 'item-2', size: '52-54', recipient: 'Иванов И.И.' });
    const { issues, counts } = checkTable(
      docWith(
        [memo('Лф291-04-40', '2026-11-01')],
        [item({ id: 'item-1', size: '52-54', recipient: 'Иванов И.И.' }), dup],
      ),
    );
    expect(counts.duplicate_row).toBe(2);
    expect(issues.filter((i) => i.kind === 'duplicate_row')).toHaveLength(2);

    const differentRecipient = checkTable(
      docWith(
        [memo('Лф291-04-40', '2026-11-01')],
        [
          item({ id: 'item-1', size: '52-54', recipient: 'Иванов И.И.' }),
          item({ id: 'item-2', size: '52-54', recipient: 'Петров П.П.' }),
        ],
      ),
    );
    expect(differentRecipient.counts.duplicate_row).toBe(0);
  });
});

describe('normalizeMemoNumber / normalizeDeliveryTerm', () => {
  it('normalizes memo numbers to «Лф…» form', () => {
    expect(normalizeMemoNumber('ЛФ08-04-216')).toBe('Лф08-04-216');
    expect(normalizeMemoNumber('Лф-238-04-275')).toBe('Лф238-04-275');
    expect(normalizeMemoNumber('Лф 225-04-557')).toBe('Лф225-04-557');
    expect(normalizeMemoNumber('Лф006-04-359 (дозаказ)')).toBe('Лф006-04-359 (дозаказ)');
  });

  it('leaves «б/н (HD …)», «№ …» and two-number cells untouched', () => {
    expect(normalizeMemoNumber('б/н (HD 4483)')).toBe('б/н (HD 4483)');
    expect(normalizeMemoNumber('№ 238-1362')).toBe('№ 238-1362');
    expect(normalizeMemoNumber('Лф08-04-38, 43')).toBe('Лф08-04-38, 43');
    expect(normalizeMemoNumber('Лф006-04-359, Лф006-04-359')).toBe('Лф006-04-359, Лф006-04-359');
  });

  it('normalizes delivery term dates to dd.mm.yyyy and keeps text as is', () => {
    expect(normalizeDeliveryTerm('2026-02-20 00:00:00')).toBe('20.02.2026');
    expect(normalizeDeliveryTerm('2026-02-20')).toBe('20.02.2026');
    expect(normalizeDeliveryTerm(new Date(2026, 1, 20))).toBe('20.02.2026');
    expect(normalizeDeliveryTerm('до 13.03.2026')).toBe('до 13.03.2026');
    expect(normalizeDeliveryTerm('18 дней')).toBe('18 дней');
    expect(normalizeDeliveryTerm('')).toBeUndefined();
    expect(normalizeDeliveryTerm(null)).toBeUndefined();
  });

  it('applies normalization during workbook import', async () => {
    const XLSX = await import('xlsx');
    const wb = XLSX.utils.book_new();

    const journalHeader = [
      '№ п/п',
      '№ ОВС',
      'Заявка (исх. №)',
      'Дата заявки',
      'Заявитель',
      'Дата приема',
      'Наименование',
      'Общее кол-во',
      'Поставщик',
      'Запрос поставщику',
      'Общая сумма',
      'Счет',
      'Спецификация, договор',
      'Срок поставки',
      'Оплата',
      'Поступление на склад',
      'Примечание',
    ];
    const journalRow = (
      seq: number,
      no: string,
      name: string,
      term: unknown,
    ): unknown[] => [
      seq,
      '101',
      no,
      '01.11.2026',
      'Цех №1',
      '01.11.2026',
      name,
      2,
      'ООО «Ромашка»',
      '02.11.2026',
      1000,
      'СП-1 от 02.11.2026',
      'без договора',
      term,
      '05.11.2026',
      '10.11.2026',
      'Оплачено НЛУЧ-1',
    ];
    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.aoa_to_sheet([
        journalHeader,
        journalRow(1, 'ЛФ08-04-216', 'Каска защитная', '2026-02-20 00:00:00'),
        journalRow(2, 'Лф-238-04-275', 'Перчатки х/б', 'до 13.03.2026'),
        journalRow(3, 'Лф 225-04-557', 'Халат белый', new Date(2026, 1, 20)),
        journalRow(4, 'б/н (HD 4483)', 'Накидка огнестойкая', '2026-01-31 00:00:00'),
        journalRow(5, 'Лф08-04-38, 43', 'Костюм утепленный', '20 дней'),
        journalRow(6, '№ 238-1362', 'Ботинки рабочие', '2026-03-01'),
        journalRow(7, 'Лф006-04-359 (дозаказ)', 'Куртка зимняя', '2026-03-05'),
      ]),
      'Журнал',
    );

    XLSX.utils.book_append_sheet(
      wb,
      XLSX.utils.aoa_to_sheet([
        [
          'Статус',
          'Заявка (исх. №)',
          'Дата заявки',
          'Подразделение',
          'Для кого',
          'Наименование',
          'Размер',
          'Кол-во',
          'Ед.',
          'Примечание',
          '№ заявки (HD)',
          'Поставщик',
        ],
        [
          'К заказу',
          'ЛФ09-04-274',
          '22.11.2026',
          'Цех №9',
          'Иванов И.И.',
          'Респиратор',
          '',
          10,
          'шт.',
          '',
          '5535',
          'ООО «Ромашка»',
        ],
      ]),
      'Ввод заявок',
    );

    const bytes = new Uint8Array(
      XLSX.write(wb, { type: 'array', bookType: 'xlsx', cellDates: true }) as ArrayBuffer,
    );
    const { doc } = await importWorkbookXlsx(bytes, 'aktual.xlsx');

    const numbers = doc.memos.map((m) => m.number);
    expect(numbers).toContain('Лф08-04-216');
    expect(numbers).toContain('Лф238-04-275');
    expect(numbers).toContain('Лф225-04-557');
    expect(numbers).toContain('Лф09-04-274');
    expect(numbers).toContain('б/н (HD 4483)');
    expect(numbers).toContain('Лф08-04-38, 43');
    expect(numbers).toContain('№ 238-1362');
    expect(numbers).toContain('Лф006-04-359 (дозаказ)');
    expect(numbers.some((n) => n.startsWith('ЛФ') || n.startsWith('Лф-') || n.startsWith('Лф '))).toBe(
      false,
    );

    const termOf = (name: string) => doc.items.find((it) => it.name === name)?.deliveryTerm;
    expect(termOf('Каска защитная')).toBe('20.02.2026');
    expect(termOf('Перчатки х/б')).toBe('до 13.03.2026');
    expect(termOf('Халат белый')).toBe('20.02.2026');
    expect(termOf('Костюм утепленный')).toBe('20 дней');
  });
});
