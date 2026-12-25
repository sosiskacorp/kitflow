import {
  formatRuDate,
  formatVatLabel,
  roundMoney,
  STATUS_META,
  type VaultDocument,
} from '../domain/schema';
import { buildLimitReport } from '../limits/limitEngine';
import { buildOrderBaskets, formatMemoLabel } from '../letters/letterGenerator';
import { matchSupplierForItem } from '../matching/matcher';
import { sanitizeSpreadsheetCell } from './formulaGuard';

export async function exportVaultToXlsx(doc: VaultDocument): Promise<Uint8Array> {
  const XLSX = await import('xlsx');
  const wb = XLSX.utils.book_new();
  const memoMap = new Map(doc.memos.map((m) => [m.id, m]));
  const supMap = new Map(doc.suppliers.map((s) => [s.id, s]));

  // 1. Ввод заявок
  const vvodHeader = [
    'Статус',
    'Заявка (исх. №)',
    'Дата заявки',
    'Подразделение',
    'Для кого',
    'Наименование',
    'Размер',
    'Кол-во',
    'Ед.',
    'Поставщик',
    'Примечание',
    '№ заявки (HD)',
  ];
  const vvodRows = doc.items.map((it) => {
    const m = memoMap.get(it.memoId);
    const match = matchSupplierForItem(it.name, doc.rules, it.overrideSupplierId, it.supplierId);
    const supName = match.effectiveSupplierId ? supMap.get(match.effectiveSupplierId)?.name ?? '' : '? не найдено';
    return [
      sanitizeSpreadsheetCell(STATUS_META[it.status].label),
      sanitizeSpreadsheetCell(m?.number ?? ''),
      sanitizeSpreadsheetCell(formatRuDate(m?.date)),
      sanitizeSpreadsheetCell(m?.department ?? ''),
      sanitizeSpreadsheetCell(it.recipient ?? ''),
      sanitizeSpreadsheetCell(it.name),
      sanitizeSpreadsheetCell(it.size ?? ''),
      it.qty,
      sanitizeSpreadsheetCell(it.unit),
      sanitizeSpreadsheetCell(supName),
      sanitizeSpreadsheetCell(it.note ?? ''),
      sanitizeSpreadsheetCell(it.ticketNo ?? m?.ovsNo ?? ''),
    ];
  });
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([vvodHeader, ...vvodRows]), 'Ввод заявок');

  // 2. Заказ по поставщикам (только активные к заказу)
  const baskets = buildOrderBaskets({
    items: doc.items,
    suppliers: doc.suppliers,
    rules: doc.rules,
  });
  const orderHeader = ['№', 'Поставщик', 'Заявка', 'Наименование', 'Размер', 'Кол-во', 'Ед.', 'Для кого'];
  const orderRows: (string | number | boolean)[][] = [];
  for (const g of baskets) {
    let idx = 0;
    for (const it of g.items) {
      idx += 1;
      orderRows.push([
        idx,
        sanitizeSpreadsheetCell(g.supplier.name),
        sanitizeSpreadsheetCell(formatMemoLabel(memoMap.get(it.memoId))),
        sanitizeSpreadsheetCell(it.name),
        sanitizeSpreadsheetCell(it.size ?? ''),
        it.qty,
        sanitizeSpreadsheetCell(it.unit),
        sanitizeSpreadsheetCell(it.recipient ?? ''),
      ]);
    }
  }
  XLSX.utils.book_append_sheet(
    wb,
    XLSX.utils.aoa_to_sheet([orderHeader, ...orderRows]),
    'Заказ по поставщикам',
  );

  // 3. Журнал
  const jHeader = [
    '№ п/п',
    '№ ОВС',
    'Заявка (исх. №)',
    'Дата заявки',
    'Заявитель',
    'Наименование',
    'Размер',
    'Кол-во',
    'Принято',
    'Поставщик',
    'Запрос поставщику',
    'Цена без НДС, ₽',
    'Сумма без НДС, ₽',
    'НДС, %',
    'Сумма НДС, ₽',
    'Цена с НДС, ₽',
    'Сумма с НДС, ₽',
    'Счёт',
    'Спецификация, договор',
    'Срок поставки',
    'Оплата',
    'Поступление / УПД',
    'Примечание',
  ];
  const jRows = doc.items.map((it, i) => {
    const m = memoMap.get(it.memoId);
    const match = matchSupplierForItem(it.name, doc.rules, it.overrideSupplierId, it.supplierId);
    const supName = match.effectiveSupplierId ? supMap.get(match.effectiveSupplierId)?.name ?? '' : '';
    return [
      m?.seqNo ?? i + 1,
      sanitizeSpreadsheetCell(it.ticketNo ?? m?.ovsNo ?? ''),
      sanitizeSpreadsheetCell(m?.number ?? ''),
      sanitizeSpreadsheetCell(formatRuDate(m?.date)),
      sanitizeSpreadsheetCell(m?.department ?? ''),
      sanitizeSpreadsheetCell(it.name),
      sanitizeSpreadsheetCell(it.size ?? ''),
      it.qty,
      it.receivedQty ?? '',
      sanitizeSpreadsheetCell(supName),
      sanitizeSpreadsheetCell(formatRuDate(it.requestedDate)),
      it.unitPriceExVat !== undefined ? roundMoney(it.unitPriceExVat) : '',
      it.sumExVat !== undefined ? roundMoney(it.sumExVat) : '',
      it.vatRate !== undefined ? formatVatLabel(it.vatRate) : '',
      it.vatAmount !== undefined ? roundMoney(it.vatAmount) : '',
      it.unitPriceVat !== undefined ? roundMoney(it.unitPriceVat) : '',
      it.totalAmount !== undefined ? roundMoney(it.totalAmount) : '',
      sanitizeSpreadsheetCell(it.invoiceNo ?? ''),
      sanitizeSpreadsheetCell(it.contractSpec ?? ''),
      sanitizeSpreadsheetCell(it.deliveryTerm ?? ''),
      sanitizeSpreadsheetCell(formatRuDate(it.paidDate)),
      sanitizeSpreadsheetCell([formatRuDate(it.receivedDate), it.updNo].filter(Boolean).join(' ')),
      sanitizeSpreadsheetCell(it.journalComment || it.note || ''),
    ];
  });
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([jHeader, ...jRows]), 'Журнал');

  // 4. Справочник
  const rHeader = ['Ключевое слово', 'Группа', 'Основной поставщик', 'Альтернатива', 'Подсказка'];
  const rRows = doc.rules.map((r) => [
    sanitizeSpreadsheetCell(r.keyword),
    sanitizeSpreadsheetCell(r.group),
    sanitizeSpreadsheetCell(supMap.get(r.primarySupplierId)?.name ?? ''),
    sanitizeSpreadsheetCell(r.alternativeSupplierId ? supMap.get(r.alternativeSupplierId)?.name ?? '' : ''),
    sanitizeSpreadsheetCell(r.hint),
  ]);
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([rHeader, ...rRows]), 'Справочник');

  // 5. Поставщики
  const sHeader = ['Поставщик', 'Форма работы', 'Что берём', 'E-mail', 'Фраза в письме', 'Договор', '№ договора', 'Дата договора'];
  const sRows = doc.suppliers.map((s) => [
    sanitizeSpreadsheetCell(s.name),
    sanitizeSpreadsheetCell(s.workForm),
    sanitizeSpreadsheetCell(s.assortment),
    sanitizeSpreadsheetCell(s.email),
    sanitizeSpreadsheetCell(s.letterPhrase),
    s.hasContract ? 'Да' : 'Нет',
    sanitizeSpreadsheetCell(s.contractNo),
    sanitizeSpreadsheetCell(formatRuDate(s.contractDate)),
  ]);
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([sHeader, ...sRows]), 'Поставщики');

  // 6. Лимит
  const limitReport = buildLimitReport(
    doc.items,
    doc.suppliers,
    doc.limits.activeYear,
    doc.limits.monthlyLimitRub,
  );
  const lHeader = ['Поставщик', 'Янв', 'Фев', 'Мар', 'Апр', 'Май', 'Июн', 'Июл', 'Авг', 'Сен', 'Окт', 'Ноя', 'Дек', 'За год'];
  const lRows = limitReport.rows.map((r) => [
    sanitizeSpreadsheetCell(r.supplierName),
    ...r.months.map((v) => Math.round(v * 100) / 100),
    Math.round(r.yearTotal * 100) / 100,
  ]);
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet([lHeader, ...lRows]), 'Лимит');

  const out = XLSX.write(wb, { bookType: 'xlsx', type: 'array' }) as ArrayBuffer;
  return new Uint8Array(out);
}
