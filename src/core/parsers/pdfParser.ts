import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { assertValidFileSize, isPdfBytes } from './guards';
import {
  extractMemoHeader,
  parseFreeformOcrLines,
  type ParsedMemoResult,
  type ParsedPagePreview,
} from './memoHeuristics';

interface PdfTextItemLike {
  str: string;
  transform: number[];
}

function groupTokensIntoLines(items: readonly PdfTextItemLike[]): string[] {
  const tokens = items
    .map((it) => ({
      x: it.transform?.[4] ?? 0,
      y: it.transform?.[5] ?? 0,
      text: it.str.replace(/[\u00A0\u202F]/g, ' ').trim(),
    }))
    .filter((t) => t.text.length > 0);

  tokens.sort((a, b) => (Math.abs(b.y - a.y) > 2.5 ? b.y - a.y : a.x - b.x));
  const rows: { y: number; items: typeof tokens }[] = [];
  for (const tok of tokens) {
    const cur = rows[rows.length - 1];
    if (cur && Math.abs(cur.y - tok.y) <= 2.5) {
      cur.items.push(tok);
    } else {
      rows.push({ y: tok.y, items: [tok] });
    }
  }
  return rows.map((r) =>
    r.items
      .sort((a, b) => a.x - b.x)
      .map((t) => t.text)
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim(),
  );
}

function cyrillicScore(text: string): number {
  const m = text.match(/[А-Яа-яЁё]/g);
  return m ? m.length : 0;
}

export interface PdfParseOptions {
  enableOcr?: boolean;
  onProgress?: (label: string, percent: number) => void;
  forceRotation?: number; // manual override 0/90/180/270
}

/**
 * Local-only PDF parser:
 * 1) Extracts text layer via pdfjs-dist (0 network calls).
 * 2) If scanned (text_len === 0) and enableOcr=true, runs local Tesseract.js WASM
 *    using local assets in `./ocr/` (NO external CDN!).
 */
export async function parsePdfMemo(
  bytes: Uint8Array,
  fileName: string,
  options: PdfParseOptions = {},
): Promise<ParsedMemoResult> {
  assertValidFileSize(bytes, fileName);
  if (!isPdfBytes(bytes)) {
    throw new Error('Файл не является корректным PDF (неверная сигнатура %PDF-).');
  }

  const { enableOcr = true, onProgress, forceRotation } = options;
  onProgress?.('Открытие PDF локально...', 5);

  const pdfjs = await import('pdfjs-dist');
  if (typeof window !== 'undefined' && pdfjs.GlobalWorkerOptions) {
    pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
  }

  const loadingTask = pdfjs.getDocument({ data: bytes.slice() });
  const pdf = await loadingTask.promise;
  const maxPages = Math.min(pdf.numPages, 20);

  const previews: ParsedPagePreview[] = [];
  let hasDigitalText = false;

  try {
    // Pass 1: try digital text + render preview images
    for (let p = 1; p <= maxPages; p++) {
      onProgress?.(`Чтение страницы ${p} из ${maxPages}...`, Math.round(5 + (p / maxPages) * 35));
      const page = await pdf.getPage(p);
      const content = await page.getTextContent();
      const textItems: PdfTextItemLike[] = [];
      for (const item of content.items) {
        if ('str' in item && 'transform' in item) {
          textItems.push({ str: item.str, transform: item.transform });
        }
      }
      const lines = groupTokensIntoLines(textItems);
      const rawText = lines.join('\n');
      if (rawText.trim().length > 40) hasDigitalText = true;

      let imageDataUrl: string | undefined;
      if (typeof document !== 'undefined') {
        const rot = forceRotation ?? 0;
        const viewport = page.getViewport({ scale: 1.8, rotation: rot });
        const canvas = document.createElement('canvas');
        canvas.width = Math.round(viewport.width);
        canvas.height = Math.round(viewport.height);
        const ctx = canvas.getContext('2d');
        if (ctx) {
          await page.render({ canvasContext: ctx, canvas, viewport }).promise;
          imageDataUrl = canvas.toDataURL('image/png');
        }
      }

      previews.push({
        pageNumber: p,
        rotation: forceRotation ?? 0,
        imageDataUrl,
        rawText,
        mode: rawText.trim().length > 40 ? 'digital' : 'ocr',
      });
    }

    // Pass 2: if scanned and OCR allowed, run strictly offline Tesseract.js WASM
    if (!hasDigitalText && enableOcr && typeof window !== 'undefined') {
      onProgress?.('Запуск локального OCR (rus+eng, без интернета)...', 45);
      const { createWorker } = await import('tesseract.js');
      const baseHref = new URL('./ocr/', window.location.href).href;
      const worker = await createWorker('rus+eng', 1, {
        workerPath: `${baseHref}worker.min.js`,
        corePath: `${baseHref}core/`,
        langPath: `${baseHref}lang/`,
        workerBlobURL: false,
      });

      try {
        for (let i = 0; i < previews.length; i++) {
          const pv = previews[i];
          if (!pv.imageDataUrl) continue;
          onProgress?.(
            `Локальное распознавание стр. ${pv.pageNumber} из ${previews.length}...`,
            Math.round(45 + ((i + 1) / previews.length) * 50),
          );
          const { data } = await worker.recognize(pv.imageDataUrl);
          let bestText = data.text;
          let bestRot = pv.rotation;

          // Auto-check 90 deg rotation for landscape-scanned tables if Russian text density is low
          if (forceRotation === undefined && cyrillicScore(bestText) < 40) {
            const page = await pdf.getPage(pv.pageNumber);
            for (const testRot of [90, 270]) {
              const vp = page.getViewport({ scale: 1.5, rotation: testRot });
              const c = document.createElement('canvas');
              c.width = Math.round(vp.width);
              c.height = Math.round(vp.height);
              const ctx = c.getContext('2d');
              if (!ctx) continue;
              await page.render({ canvasContext: ctx, canvas: c, viewport: vp }).promise;
              const imgUrl = c.toDataURL('image/png');
              const res = await worker.recognize(imgUrl);
              if (cyrillicScore(res.data.text) > cyrillicScore(bestText) * 1.4) {
                bestText = res.data.text;
                bestRot = testRot;
                pv.imageDataUrl = imgUrl;
              }
            }
          }

          pv.rawText = bestText;
          pv.rotation = bestRot;
          pv.mode = 'ocr';
        }
      } finally {
        await worker.terminate();
      }
    }
  } finally {
    await pdf.cleanup();
    await loadingTask.destroy();
  }

  onProgress?.('Анализ позиций...', 98);
  const fullText = previews.map((p) => p.rawText).join('\n');
  const header = extractMemoHeader(fullText);
  const items = parseFreeformOcrLines(
    fullText.split(/\r?\n/),
    hasDigitalText ? 88 : 68,
  );

  const anomalies = [...header.anomalies];
  if (!hasDigitalText && enableOcr) {
    anomalies.push(
      'Документ является сканом (распознано локальным OCR). Обязательно сверьте размеры и количества со сканом слева.',
    );
  }
  if (items.length === 0) {
    anomalies.push('Автоматически не удалось вычленить строки таблицы — внесите позиции вручную по скану слева.');
  }

  onProgress?.('Готово', 100);
  return {
    fileName,
    sourceType: hasDigitalText ? 'pdf_digital' : 'pdf_scan',
    memoNumber: header.memoNumber,
    memoDate: header.memoDate,
    incomingNo: header.incomingNo,
    department: header.department,
    author: header.author,
    items,
    anomalies,
    pages: previews,
  };
}
