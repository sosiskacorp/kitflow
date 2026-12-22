import workerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import { assertValidFileSize, isPdfBytes } from './guards';
import {
  extractMemoHeader,
  parseMemoItemsFromPages,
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

const DOC_KEYWORDS = [
  'универсальный',
  'передаточный',
  'счет',
  'счёт',
  'фактура',
  'продавец',
  'поставщик',
  'покупатель',
  'наименование',
  'итого',
  'всего',
  'служебная',
  'записка',
  'прошу',
  'размер',
  'количество',
  'дата',
];

function countRussianWords(text: string): number {
  const m = text.match(/[А-Яа-яЁё]{3,}/g);
  return m ? m.length : 0;
}

function countDocKeywords(text: string): number {
  const lower = text.toLowerCase();
  let hits = 0;
  for (const kw of DOC_KEYWORDS) {
    if (lower.includes(kw)) hits += 1;
  }
  return hits;
}

/**
 * Scores an OCR pass for orientation selection by combining Russian word density,
 * Tesseract confidence, and Russian procurement/accounting document keywords.
 */
function scoreOcrOrientation(text: string, confidence: number): {
  score: number;
  ruWords: number;
  keywordHits: number;
  confidence: number;
} {
  const ruWords = countRussianWords(text);
  const keywordHits = countDocKeywords(text);
  const safeConf = Math.max(1, confidence || 0);
  const score = ruWords * (safeConf / 100) + keywordHits * 18;
  return { score, ruWords, keywordHits, confidence: safeConf };
}

/**
 * Creates a subtly contrast-enhanced grayscale scratch canvas for sharper OCR
 * without altering the clean color preview displayed to the user.
 */
function enhanceCanvasForOcr(src: HTMLCanvasElement): HTMLCanvasElement {
  const out = document.createElement('canvas');
  out.width = src.width;
  out.height = src.height;
  const ctx = out.getContext('2d');
  if (!ctx) return src;
  ctx.drawImage(src, 0, 0);
  try {
    const imgData = ctx.getImageData(0, 0, out.width, out.height);
    const d = imgData.data;
    // Compute light grayscale with gentle contrast stretch
    for (let i = 0; i < d.length; i += 4) {
      const lum = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2];
      // Boost whites and darken mid-dark text slightly to separate from faint borders
      const enhanced = lum > 225 ? 255 : Math.max(0, Math.min(255, Math.round((lum - 140) * 1.38 + 140)));
      d[i] = enhanced;
      d[i + 1] = enhanced;
      d[i + 2] = enhanced;
    }
    ctx.putImageData(imgData, 0, 0);
  } catch {
    return src;
  }
  return out;
}

async function renderPdfPageCanvas(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  page: any,
  scale: number,
  absRotation: number,
): Promise<HTMLCanvasElement | null> {
  const viewport = page.getViewport({ scale, rotation: ((absRotation % 360) + 360) % 360 });
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(viewport.width);
  canvas.height = Math.round(viewport.height);
  const ctx = canvas.getContext('2d');
  if (!ctx) return null;
  await page.render({ canvasContext: ctx, canvas, viewport }).promise;
  return canvas;
}

export interface PdfParseOptions {
  enableOcr?: boolean;
  onProgress?: (label: string, percent: number) => void;
  forceRotation?: number; // relative manual override 0/90/180/270 added to page.rotate
}

/**
 * Local-only PDF parser:
 * 1) Extracts text layer via pdfjs-dist (0 network calls).
 * 2) If scanned (text_len === 0) and enableOcr=true, runs local Tesseract.js WASM
 *    using local assets in `./ocr/` (NO external CDN!) with automatic orientation
 *    detection respecting `page.rotate` and subtle grayscale contrast enhancement.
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
  const baseRotations: number[] = [];
  let hasDigitalText = false;

  try {
    // Pass 1: try digital text + render preview images respecting page.rotate
    for (let p = 1; p <= maxPages; p++) {
      onProgress?.(`Чтение страницы ${p} из ${maxPages}...`, Math.round(5 + (p / maxPages) * 30));
      const page = await pdf.getPage(p);
      const baseRot = ((page.rotate || 0) % 360 + 360) % 360;
      baseRotations.push(baseRot);
      const relRot = forceRotation !== undefined ? ((forceRotation % 360) + 360) % 360 : 0;
      const absRot = (baseRot + relRot) % 360;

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
        const canvas = await renderPdfPageCanvas(page, 2.0, absRot);
        if (canvas) {
          imageDataUrl = canvas.toDataURL('image/png');
        }
      }

      previews.push({
        pageNumber: p,
        rotation: relRot,
        imageDataUrl,
        rawText,
        mode: rawText.trim().length > 40 ? 'digital' : 'ocr',
      });
    }

    // Pass 2: if scanned and OCR allowed, run strictly offline Tesseract.js WASM
    if (!hasDigitalText && enableOcr && typeof window !== 'undefined') {
      onProgress?.('Запуск локального OCR (rus+eng, без интернета)...', 38);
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
          const baseRot = baseRotations[i] ?? 0;
          const page = await pdf.getPage(pv.pageNumber);
          const pctBase = 38 + (i / previews.length) * 56;
          onProgress?.(
            `Распознавание стр. ${pv.pageNumber} из ${previews.length}...`,
            Math.round(pctBase),
          );

          const initialRel = forceRotation !== undefined ? ((forceRotation % 360) + 360) % 360 : 0;
          const initialAbs = (baseRot + initialRel) % 360;
          const initialCanvas = await renderPdfPageCanvas(page, 2.0, initialAbs);
          if (!initialCanvas) continue;

          pv.imageDataUrl = initialCanvas.toDataURL('image/png');
          const ocrCanvas = enhanceCanvasForOcr(initialCanvas);
          const initRes = await worker.recognize(ocrCanvas.toDataURL('image/png'));

          let bestText = initRes.data.text;
          let bestRelRot = initialRel;
          const initStats = scoreOcrOrientation(initRes.data.text, initRes.data.confidence);
          let bestScore = initStats.score;

          const goodFastPath =
            initStats.confidence >= 52 && initStats.ruWords >= 45 && initStats.keywordHits >= 2;

          // Auto-orient each page independently across 90/180/270 if initial angle is weak
          if (forceRotation === undefined && !goodFastPath) {
            for (const testRel of [90, 180, 270]) {
              onProgress?.(
                `Подбор ориентации стр. ${pv.pageNumber} (+${testRel}°)...`,
                Math.round(pctBase + (testRel / 360) * 18),
              );
              const probeCanvas = await renderPdfPageCanvas(page, 1.4, (baseRot + testRel) % 360);
              if (!probeCanvas) continue;
              const probeOcr = enhanceCanvasForOcr(probeCanvas);
              const probeRes = await worker.recognize(probeOcr.toDataURL('image/png'));
              const probeStats = scoreOcrOrientation(probeRes.data.text, probeRes.data.confidence);
              if (probeStats.score > bestScore * 1.1) {
                bestScore = probeStats.score;
                bestRelRot = testRel;
                bestText = probeRes.data.text;
              }
            }

            // Re-render winning rotated orientation at crisp scale 2.2 for preview + final OCR
            if (bestRelRot !== initialRel) {
              onProgress?.(
                `Финальное распознавание стр. ${pv.pageNumber} (+${bestRelRot}°)...`,
                Math.round(pctBase + 22),
              );
              const crispCanvas = await renderPdfPageCanvas(page, 2.2, (baseRot + bestRelRot) % 360);
              if (crispCanvas) {
                pv.imageDataUrl = crispCanvas.toDataURL('image/png');
                const crispOcr = enhanceCanvasForOcr(crispCanvas);
                const crispRes = await worker.recognize(crispOcr.toDataURL('image/png'));
                bestText = crispRes.data.text;
              }
            }
          }

          pv.rawText = bestText;
          pv.rotation = bestRelRot;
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
  const pageTexts = previews.map((p) => p.rawText);
  const fullText = pageTexts.join('\n');
  const header = extractMemoHeader(fullText);
  const { items, formatNote } = parseMemoItemsFromPages(pageTexts, hasDigitalText ? 88 : 68);

  const anomalies = [...header.anomalies];
  if (formatNote) {
    anomalies.push(formatNote);
  }
  if (!hasDigitalText && enableOcr) {
    anomalies.push(
      'Документ является сканом (распознано локальным OCR с автоповоротом). Сверьте размеры и количества со сканом слева (можно использовать лупу).',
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
