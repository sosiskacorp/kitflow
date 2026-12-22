import {
  AlignmentType,
  BorderStyle,
  Document,
  Packer,
  Paragraph,
  Table,
  TableCell,
  TableRow,
  TextRun,
  WidthType,
} from 'docx';
import { base64ToBytes } from '../crypto/encoding';
import { computeVatBreakdown, formatRuDate, roundMoney, type Supplier } from '../domain/schema';

export interface SpecificationLineInput {
  index: number;
  name: string;
  size?: string;
  article?: string;
  unit: string;
  qty: number;
  vatRate?: number;
  unitPriceVat: number;
  department?: string;
  memoNumber?: string;
}

export interface SpecificationDocInput {
  specNumber: string;
  specDateIso: string;
  deliveryTerm: string;
  invoiceRef?: string;
  buyerOrg: string;
  supplier: Supplier;
  lines: SpecificationLineInput[];
}

function cell(text: string, opts?: { bold?: boolean; align?: (typeof AlignmentType)[keyof typeof AlignmentType]; widthPct?: number }): TableCell {
  return new TableCell({
    width: opts?.widthPct ? { size: opts.widthPct, type: WidthType.PERCENTAGE } : undefined,
    borders: {
      top: { style: BorderStyle.SINGLE, size: 4, color: '444444' },
      bottom: { style: BorderStyle.SINGLE, size: 4, color: '444444' },
      left: { style: BorderStyle.SINGLE, size: 4, color: '444444' },
      right: { style: BorderStyle.SINGLE, size: 4, color: '444444' },
    },
    children: [
      new Paragraph({
        alignment: opts?.align ?? AlignmentType.LEFT,
        spacing: { before: 40, after: 40 },
        children: [new TextRun({ text, bold: opts?.bold, size: 18, font: 'Times New Roman' })],
      }),
    ],
  });
}

/**
 * Generates a clean Word (.docx) Specification document purely in the browser (NO VBA macros!).
 */
export async function exportSpecificationToDocx(input: SpecificationDocInput): Promise<Uint8Array> {
  const lineBreakdowns = input.lines.map((l) =>
    computeVatBreakdown({
      qty: l.qty,
      vatRate: l.vatRate ?? 22,
      source: 'priceVat',
      value: l.unitPriceVat,
    }),
  );
  const totalExVat = roundMoney(lineBreakdowns.reduce((acc, b) => acc + b.sumExVat, 0));
  const totalVat = roundMoney(lineBreakdowns.reduce((acc, b) => acc + b.vatAmount, 0));
  const total = roundMoney(lineBreakdowns.reduce((acc, b) => acc + b.totalAmount, 0));
  const fmtMoney = (v: number) =>
    roundMoney(v).toLocaleString('ru-RU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  const headerRow = new TableRow({
    tableHeader: true,
    children: [
      cell('№', { bold: true, align: AlignmentType.CENTER, widthPct: 5 }),
      cell('Артикул', { bold: true, align: AlignmentType.CENTER, widthPct: 12 }),
      cell('Наименование товара', { bold: true, align: AlignmentType.CENTER, widthPct: 33 }),
      cell('Размер', { bold: true, align: AlignmentType.CENTER, widthPct: 12 }),
      cell('Ед.', { bold: true, align: AlignmentType.CENTER, widthPct: 7 }),
      cell('Кол-во', { bold: true, align: AlignmentType.CENTER, widthPct: 7 }),
      cell('Цена с НДС, ₽', { bold: true, align: AlignmentType.CENTER, widthPct: 12 }),
      cell('Сумма с НДС, ₽', { bold: true, align: AlignmentType.CENTER, widthPct: 12 }),
    ],
  });

  const dataRows = input.lines.map(
    (l) =>
      new TableRow({
        children: [
          cell(String(l.index), { align: AlignmentType.CENTER }),
          cell(l.article || '—', { align: AlignmentType.CENTER }),
          cell(
            [l.name, l.memoNumber ? `(осн.: СЗ ${l.memoNumber}${l.department ? `, ${l.department}` : ''})` : '']
              .filter(Boolean)
              .join(' '),
          ),
          cell(l.size || '—', { align: AlignmentType.CENTER }),
          cell(l.unit, { align: AlignmentType.CENTER }),
          cell(String(l.qty), { align: AlignmentType.RIGHT }),
          cell(fmtMoney(l.unitPriceVat), { align: AlignmentType.RIGHT }),
          cell(fmtMoney(l.qty * l.unitPriceVat), { align: AlignmentType.RIGHT }),
        ],
      }),
  );

  const totalExVatRow = new TableRow({
    children: [
      cell('', { bold: true }),
      cell('', { bold: true }),
      cell('ИТОГО без НДС:', { bold: true, align: AlignmentType.RIGHT }),
      cell('', { bold: true }),
      cell('', { bold: true }),
      cell('', { bold: true }),
      cell('', { bold: true }),
      cell(fmtMoney(totalExVat), { bold: true, align: AlignmentType.RIGHT }),
    ],
  });

  const totalVatRow = new TableRow({
    children: [
      cell('', { bold: true }),
      cell('', { bold: true }),
      cell('В том числе НДС:', { bold: true, align: AlignmentType.RIGHT }),
      cell('', { bold: true }),
      cell('', { bold: true }),
      cell('', { bold: true }),
      cell('', { bold: true }),
      cell(fmtMoney(totalVat), { bold: true, align: AlignmentType.RIGHT }),
    ],
  });

  const totalRow = new TableRow({
    children: [
      cell('', { bold: true }),
      cell('', { bold: true }),
      cell('ИТОГО с НДС:', { bold: true, align: AlignmentType.RIGHT }),
      cell('', { bold: true }),
      cell('', { bold: true }),
      cell('', { bold: true }),
      cell('', { bold: true }),
      cell(fmtMoney(total), { bold: true, align: AlignmentType.RIGHT }),
    ],
  });

  const contractText = input.supplier.contractNo
    ? `к Договору ${input.supplier.contractNo}${input.supplier.contractDate ? ` от ${formatRuDate(input.supplier.contractDate)}` : ''}`
    : '(к договору поставки)';

  const docxDoc = new Document({
    sections: [
      {
        children: [
          new Paragraph({
            alignment: AlignmentType.CENTER,
            spacing: { after: 100 },
            children: [
              new TextRun({
                text: `СПЕЦИФИКАЦИЯ № ${input.specNumber || '___'}`,
                bold: true,
                size: 28,
                font: 'Times New Roman',
              }),
            ],
          }),
          new Paragraph({
            alignment: AlignmentType.CENTER,
            spacing: { after: 200 },
            children: [
              new TextRun({
                text: `${contractText} от ${formatRuDate(input.specDateIso)}`,
                size: 22,
                font: 'Times New Roman',
              }),
            ],
          }),
          new Paragraph({
            spacing: { after: 120 },
            children: [
              new TextRun({
                text: `Покупатель: ${input.buyerOrg || '_______________________'}`,
                size: 22,
                font: 'Times New Roman',
              }),
            ],
          }),
          new Paragraph({
            spacing: { after: 160 },
            children: [
              new TextRun({
                text: `Поставщик: ${input.supplier.name}`,
                size: 22,
                font: 'Times New Roman',
              }),
            ],
          }),
          new Table({
            width: { size: 100, type: WidthType.PERCENTAGE },
            rows: [headerRow, ...dataRows, totalExVatRow, totalVatRow, totalRow],
          }),
          new Paragraph({
            spacing: { before: 200, after: 100 },
            children: [
              new TextRun({
                text: `Общая сумма Спецификации составляет: ${fmtMoney(total)} руб. (без НДС: ${fmtMoney(totalExVat)} руб., НДС: ${fmtMoney(totalVat)} руб.).`,
                bold: true,
                size: 22,
                font: 'Times New Roman',
              }),
            ],
          }),
          new Paragraph({
            spacing: { after: 100 },
            children: [
              new TextRun({
                text: `Срок поставки: ${input.deliveryTerm || '21 календарный день с момента согласования Спецификации.'}`,
                size: 22,
                font: 'Times New Roman',
              }),
            ],
          }),
          ...(input.invoiceRef
            ? [
                new Paragraph({
                  spacing: { after: 200 },
                  children: [
                    new TextRun({
                      text: `Основание цены: ${input.invoiceRef}`,
                      size: 20,
                      italics: true,
                      font: 'Times New Roman',
                    }),
                  ],
                }),
              ]
            : []),
          new Paragraph({
            spacing: { before: 320, after: 80 },
            children: [
              new TextRun({
                text: 'От Покупателя: ___________________ / ___________________ /',
                size: 22,
                font: 'Times New Roman',
              }),
            ],
          }),
          new Paragraph({
            spacing: { before: 160 },
            children: [
              new TextRun({
                text: 'От Поставщика: ___________________ / ___________________ /',
                size: 22,
                font: 'Times New Roman',
              }),
            ],
          }),
        ],
      },
    ],
  });

  const b64 = await Packer.toBase64String(docxDoc);
  return base64ToBytes(b64);
}
