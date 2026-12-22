import { unzipSync, strFromU8 } from 'fflate';
import { assertValidFileSize, isZipOfficeBytes } from './guards';
import {
  extractMemoHeader,
  normalizeLatinLookalikes,
  parseMatrixOrNamedRows,
  parseMemoItemsFromPages,
  parseRowsTemplateTable1,
  type ParsedMemoItem,
  type ParsedMemoResult,
} from './memoHeuristics';

function extractTablesFromWordXml(xmlString: string): { text: string; tables: string[][][] } {
  const parser = new DOMParser();
  const doc = parser.parseFromString(xmlString, 'application/xml');
  const ns = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';

  // Extract all paragraph text for header metadata
  const allParas = Array.from(doc.getElementsByTagNameNS(ns, 'p'));
  const textLines = allParas.map((p) => {
    const runs = Array.from(p.getElementsByTagNameNS(ns, 't'));
    return normalizeLatinLookalikes(runs.map((t) => t.textContent ?? '').join(''));
  });

  // Extract tables handling vMerge / gridSpan
  const tblNodes = Array.from(doc.getElementsByTagNameNS(ns, 'tbl'));
  const tables: string[][][] = [];

  for (const tbl of tblNodes) {
    const trNodes = Array.from(tbl.getElementsByTagNameNS(ns, 'tr')).filter(
      (tr) => tr.parentNode === tbl,
    );
    const matrix: string[][] = [];
    for (const tr of trNodes) {
      const tcNodes = Array.from(tr.getElementsByTagNameNS(ns, 'tc')).filter(
        (tc) => tc.parentNode === tr,
      );
      const rowCells: string[] = [];
      for (const tc of tcNodes) {
        const paras = Array.from(tc.getElementsByTagNameNS(ns, 'p'));
        const cellText = paras
          .map((p) =>
            Array.from(p.getElementsByTagNameNS(ns, 't'))
              .map((t) => t.textContent ?? '')
              .join(''),
          )
          .join(' ')
          .trim();
        rowCells.push(normalizeLatinLookalikes(cellText));
      }
      matrix.push(rowCells);
    }
    tables.push(matrix);
  }

  return { text: textLines.join('\n'), tables };
}

export async function parseDocxMemo(bytes: Uint8Array, fileName: string): Promise<ParsedMemoResult> {
  assertValidFileSize(bytes, fileName);
  if (!isZipOfficeBytes(bytes)) {
    throw new Error('Файл не является корректным документом .docx (неверная сигнатура).');
  }

  const files = unzipSync(bytes);
  const docXml = files['word/document.xml'];
  if (!docXml) {
    throw new Error('Внутри .docx отсутствует word/document.xml.');
  }

  const { text, tables } = extractTablesFromWordXml(strFromU8(docXml));
  const header = extractMemoHeader(text);

  let items: ParsedMemoItem[] = [];
  const anomalies = [...header.anomalies];

  // If multiple tables exist and one is a consolidated/summary matrix, prefer ONLY that table (no double-counting!)
  const summaryTables = tables.filter((t) =>
    /размеры\s+специальной|сводн|итогов|всего/i.test(
      t
        .slice(0, 4)
        .map((r) => r.join(' '))
        .join(' '),
    ),
  );
  if (tables.length > 1 && summaryTables.length > 0) {
    items = summaryTables.flatMap((t) => parseMatrixOrNamedRows(t, 94));
    if (items.length > 0) {
      anomalies.push('Обнаружена сводная таблица — позиции взяты из неё, чтобы не задвоить количество.');
    }
  }

  if (items.length === 0) {
    items = tables.flatMap((t) => parseRowsTemplateTable1(t, 98));
  }
  if (items.length === 0) {
    items = tables.flatMap((t) => parseMatrixOrNamedRows(t, 92));
  }
  if (items.length === 0) {
    // Fallback for Page 1 inline prose / bulleted DOCX memos without tables
    const proseRes = parseMemoItemsFromPages([text], 90);
    items = proseRes.items;
    if (proseRes.formatNote) anomalies.push(proseRes.formatNote);
  }

  if (items.length === 0) {
    anomalies.push('Табличные строки не распознаны — добавьте позиции вручную на панели справа.');
  }

  return {
    fileName,
    sourceType: 'docx',
    memoNumber: header.memoNumber,
    memoDate: header.memoDate,
    incomingNo: header.incomingNo,
    department: header.department,
    author: header.author,
    items,
    anomalies,
    pages: [
      {
        pageNumber: 1,
        rotation: 0,
        rawText: text,
        mode: 'docx',
      },
    ],
  };
}
