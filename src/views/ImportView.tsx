import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  FileCheck2,
  FileSpreadsheet,
  FileUp,
  FolderPlus,
  Plus,
  Receipt,
  RefreshCw,
  Trash2,
  X,
} from 'lucide-react';
import { AutocompleteInput, type AutocompleteSuggestion } from '../components/AutocompleteInput';
import { ScanViewer } from '../components/ScanViewer';
import { sha256Hex } from '../core/crypto/encoding';
import {
  computeVatBreakdown,
  formatMoney,
  formatRub,
  formatRuDate,
  formatVatLabel,
  makeId,
  roundMoney,
  todayIsoDate,
  UNIT_OPTIONS,
  VAT_RATE_OPTIONS,
  type AttachmentRef,
  type LineItem,
  type ProductCard,
  type VaultDocument,
} from '../core/domain/schema';
import { detectDuplicates, matchSupplierForItem } from '../core/matching/matcher';
import { findMemoByNumber, itemIdentityKey } from '../core/sync/mergeVault';
import { parseDocxMemo } from '../core/parsers/docxParser';
import {
  extractInvoiceHeader,
  isLikelyInvoiceText,
  matchInvoiceItemToVault,
  parseInvoiceItemsFromPages,
  type ParsedInvoiceItem,
} from '../core/parsers/invoiceParser';
import { type ParsedMemoItem, type ParsedMemoResult } from '../core/parsers/memoHeuristics';
import { parsePdfMemo } from '../core/parsers/pdfParser';
import {
  extractUpdHeader,
  isLikelyUpdText,
  matchUpdItemToVault,
  parseUpdItemsFromPages,
  type ParsedUpdItem,
  type UpdMatchCandidate,
} from '../core/parsers/updParser';
import { importWorkbookXlsx } from '../core/parsers/xlsxImporter';

interface ImportViewProps {
  doc: VaultDocument;
  onUpdateDoc: (
    updater: (prev: VaultDocument) => VaultDocument,
    audit?: { action: string; entityType: string; entityId: string; summary: string },
    options?: { immediate?: boolean; replaceCloud?: boolean },
  ) => Promise<void>;
  onPutAttachment: (id: string, bytes: Uint8Array) => Promise<void>;
  onNotify: (msg: string) => void;
  /** Карточки товаров (для подсказок наименований при ручном добавлении). */
  productCards?: Record<string, ProductCard>;
}

type ImportMode = 'memo' | 'invoice' | 'upd';

interface UpdRowState extends ParsedUpdItem {
  matchedItemId: string;
  candidates: UpdMatchCandidate[];
}

interface InvoiceRowState extends ParsedInvoiceItem {
  matchedItemId: string;
  candidates: UpdMatchCandidate[];
}

interface QueuedImportDoc {
  id: string;
  fileName: string;
  mode: ImportMode;
  status: 'pending' | 'done';
  parsed: ParsedMemoResult;
  rawFileBytes: Uint8Array;
  rawFileMime: string;
  activePageIdx: number;
  visualRotation: number;
  attachScan: boolean;
  // УПД fields
  updNumber: string;
  updDate: string;
  updSeller: string;
  updBasis: string;
  updRows: UpdRowState[];
  // Invoice fields
  invNumber: string;
  invDate: string;
  invSeller: string;
  invTotal: string;
  invMarkPaid: boolean;
  invRows: InvoiceRowState[];
}

function buildUpdState(parsed: ParsedMemoResult, doc: VaultDocument) {
  const pageTexts = parsed.pages.map((p) => p.rawText);
  const combinedText = pageTexts.join('\n');
  const hdr = extractUpdHeader(combinedText);
  const items = parseUpdItemsFromPages(pageTexts);
  const rows: UpdRowState[] = items.map((it) => {
    const candidates = matchUpdItemToVault(it, hdr.sellerName, doc, hdr.basis);
    const best = candidates[0];
    return {
      ...it,
      candidates,
      matchedItemId: best && best.score >= 0.28 ? best.item.id : '',
    };
  });
  return {
    updNumber: hdr.updNumber,
    updDate: hdr.updDate ?? todayIsoDate(),
    updSeller: hdr.sellerName,
    updBasis: hdr.basis ?? '',
    updRows: rows,
  };
}

function buildInvoiceState(parsed: ParsedMemoResult, doc: VaultDocument) {
  const pageTexts = parsed.pages.map((p) => p.rawText);
  const combinedText = pageTexts.join('\n');
  const hdr = extractInvoiceHeader(combinedText);
  const items = parseInvoiceItemsFromPages(pageTexts);
  const computedSum = roundMoney(items.reduce((acc, it) => acc + (it.totalAmount ?? 0), 0));
  const total = hdr.totalSum ?? (computedSum > 0 ? roundMoney(computedSum) : undefined);
  const rows: InvoiceRowState[] = items.map((it) => {
    const candidates = matchInvoiceItemToVault(it, hdr.sellerName, doc, hdr.invoiceNumber);
    const best = candidates[0];
    return {
      ...it,
      candidates,
      matchedItemId: best && best.score >= 0.28 ? best.item.id : '',
    };
  });
  return {
    invNumber: hdr.invoiceNumber,
    invDate: hdr.invoiceDate ?? todayIsoDate(),
    invSeller: hdr.sellerName,
    invTotal: total !== undefined ? total.toFixed(2) : '',
    invMarkPaid: false,
    invRows: rows,
  };
}

function detectModeFromText(combinedText: string, fileName: string): ImportMode {
  if (fileName.toLowerCase().endsWith('.docx')) return 'memo';
  if (isLikelyUpdText(combinedText)) return 'upd';
  if (isLikelyInvoiceText(combinedText)) return 'invoice';
  return 'memo';
}

function formatQueuePillLabel(qd: QueuedImportDoc, index: number): string {
  const n = index + 1;
  if (qd.mode === 'upd') return `${n}. УПД № ${qd.updNumber || 'б/н'} · ${qd.updRows.length} поз.`;
  if (qd.mode === 'invoice') return `${n}. Счёт № ${qd.invNumber || 'б/н'} · ${qd.invRows.length} поз.`;
  return `${n}. СЗ ${qd.parsed.memoNumber || 'б/н'} · ${qd.parsed.items.length} поз.`;
}

function ruPlural(n: number, one: string, few: string, many: string): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

function compareSizeLabels(a: string, b: string): number {
  return a.localeCompare(b, 'ru', { numeric: true, sensitivity: 'base' });
}

export function ImportView({
  doc,
  onUpdateDoc,
  onPutAttachment,
  onNotify,
  productCards,
}: ImportViewProps) {
  const [defaultMode, setDefaultMode] = useState<ImportMode>('memo');
  const [dragOver, setDragOver] = useState(false);
  const [progress, setProgress] = useState<{ label: string; percent: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [queue, setQueue] = useState<QueuedImportDoc[]>([]);
  const [activeDocId, setActiveDocId] = useState<string | null>(null);

  const memoMap = useMemo(() => new Map(doc.memos.map((m) => [m.id, m])), [doc.memos]);
  const openItems = useMemo(
    () =>
      doc.items.filter(
        (it) => it.status !== 'received' && it.status !== 'in_stock' && it.status !== 'cancelled',
      ),
    [doc.items],
  );

  const nameSuggestions = useMemo<AutocompleteSuggestion[]>(() => {
    const map = new Map<string, { name: string; sizes: Set<string>; units: Set<string> }>();
    const ensure = (raw: string) => {
      const name = raw.trim();
      if (!name) return undefined;
      const key = name.toLowerCase();
      let entry = map.get(key);
      if (!entry) {
        entry = { name, sizes: new Set(), units: new Set() };
        map.set(key, entry);
      }
      return entry;
    };
    for (const it of doc.items) {
      const entry = ensure(it.name);
      if (!entry) continue;
      if (it.size?.trim()) entry.sizes.add(it.size.trim());
      if (it.unit?.trim()) entry.units.add(it.unit.trim());
    }
    for (const card of Object.values(productCards ?? {})) {
      ensure(card.displayName);
    }
    return Array.from(map.values())
      .map((entry) => {
        const parts: string[] = [];
        if (entry.sizes.size > 0) {
          parts.push(`размеры: ${Array.from(entry.sizes).sort(compareSizeLabels).join(', ')}`);
        }
        if (entry.units.size > 0) {
          parts.push(
            Array.from(entry.units)
              .sort((a, b) => a.localeCompare(b, 'ru'))
              .join(', '),
          );
        }
        return { value: entry.name, hint: parts.join(' · ') || undefined };
      })
      .sort((a, b) => a.value.localeCompare(b.value, 'ru'));
  }, [doc.items, productCards]);

  const sizeSuggestionsFor = (name: string): AutocompleteSuggestion[] => {
    const key = name.trim().toLowerCase();
    const scoped = new Map<string, number>();
    const all = new Map<string, number>();
    for (const it of doc.items) {
      const size = it.size?.trim();
      if (!size) continue;
      all.set(size, (all.get(size) ?? 0) + 1);
      if (key && it.name.trim().toLowerCase() === key) {
        scoped.set(size, (scoped.get(size) ?? 0) + 1);
      }
    }
    const source = scoped.size > 0 ? scoped : all;
    return Array.from(source.entries())
      .sort((a, b) => compareSizeLabels(a[0], b[0]))
      .map(([value, count]) => ({
        value,
        hint: `встречался ${count} ${ruPlural(count, 'раз', 'раза', 'раз')}`,
      }));
  };

  const applyNameSelection = (idx: number, name: string) => {
    const key = name.trim().toLowerCase();
    const sizes = new Set<string>();
    const units = new Set<string>();
    for (const it of doc.items) {
      if (it.name.trim().toLowerCase() !== key) continue;
      if (it.size?.trim()) sizes.add(it.size.trim());
      if (it.unit?.trim()) units.add(it.unit.trim());
    }
    const patch: Partial<ParsedMemoItem> = {};
    if (sizes.size === 1) patch.size = Array.from(sizes)[0];
    if (units.size === 1) patch.unit = Array.from(units)[0];
    if (Object.keys(patch).length > 0) updateMemoItem(idx, patch);
  };

  const activeDoc = useMemo(
    () => queue.find((q) => q.id === activeDocId) ?? queue[0] ?? null,
    [queue, activeDocId],
  );

  const currentMode: ImportMode = activeDoc ? activeDoc.mode : defaultMode;

  const patchActive = (updater: (prev: QueuedImportDoc) => QueuedImportDoc) => {
    if (!activeDoc) return;
    setQueue((prev) => prev.map((q) => (q.id === activeDoc.id ? updater(q) : q)));
  };

  const selectNextPending = (nextQueue: QueuedImportDoc[], excludeId?: string) => {
    const nextPending = nextQueue.find((q) => q.id !== excludeId && q.status === 'pending');
    if (nextPending) {
      setActiveDocId(nextPending.id);
    } else if (nextQueue.length > 0) {
      const stillActive = nextQueue.find((q) => q.id === excludeId);
      setActiveDocId(stillActive ? stillActive.id : nextQueue[0].id);
    } else {
      setActiveDocId(null);
    }
  };

  const handleFiles = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (files.length === 0) return;
    setError(null);

    const addedDocs: QueuedImportDoc[] = [];

    try {
      for (let idx = 0; idx < files.length; idx++) {
        const file = files[idx];
        const prefix = files.length > 1 ? `Файл ${idx + 1} из ${files.length} (${file.name}): ` : '';
        const bytes = new Uint8Array(await file.arrayBuffer());
        const lower = file.name.toLowerCase();

        if (lower.endsWith('.xlsx') || lower.endsWith('.xls')) {
          setProgress({ label: `${prefix}Чтение книги Excel локально...`, percent: 40 });
          const { doc: imported, stats } = await importWorkbookXlsx(bytes, file.name);
          await onUpdateDoc(
            (prev) => ({
              ...imported,
              security: prev.security,
              auditLog: prev.auditLog,
            }),
            {
              action: 'XLSX_IMPORTED',
              entityType: 'vault',
              entityId: file.name,
              summary: `Импортирована книга ${file.name}: поставщиков ${stats.suppliersCount}, правил ${stats.rulesCount}, СЗ ${stats.memosCount}, активных ${stats.activeItemsCount}`,
            },
            { immediate: true, replaceCloud: true },
          );
          onNotify(
            `Импорт Excel завершён: ${stats.memosCount} СЗ, ${stats.activeItemsCount} к заказу, ${stats.orderedItemsCount} заказано`,
          );
          continue;
        }

        const mime =
          file.type ||
          (lower.endsWith('.pdf')
            ? 'application/pdf'
            : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');

        let parsed: ParsedMemoResult;
        if (lower.endsWith('.docx')) {
          setProgress({ label: `${prefix}Локальный разбор DOCX...`, percent: 50 });
          parsed = await parseDocxMemo(bytes, file.name);
        } else if (lower.endsWith('.pdf')) {
          parsed = await parsePdfMemo(bytes, file.name, {
            enableOcr: true,
            onProgress: (label, percent) => setProgress({ label: `${prefix}${label}`, percent }),
          });
        } else {
          setError(`Неподдерживаемый формат файла: ${file.name}`);
          continue;
        }

        const combinedText = parsed.pages.map((p) => p.rawText).join('\n');
        // Strictly auto-detect by document CONTENT so switching СЗ -> Счёт -> УПД always works seamlessly
        const detectedMode = detectModeFromText(combinedText, file.name);
        const updState = detectedMode === 'upd' ? buildUpdState(parsed, doc) : {
          updNumber: '', updDate: todayIsoDate(), updSeller: '', updBasis: '', updRows: [],
        };
        const invState = detectedMode === 'invoice' ? buildInvoiceState(parsed, doc) : {
          invNumber: '', invDate: todayIsoDate(), invSeller: '', invTotal: '', invMarkPaid: false, invRows: [],
        };

        addedDocs.push({
          id: makeId('imp'),
          fileName: file.name,
          mode: detectedMode,
          status: 'pending',
          parsed,
          rawFileBytes: bytes,
          rawFileMime: mime,
          activePageIdx: 0,
          visualRotation: 0,
          attachScan: true,
          ...updState,
          ...invState,
        });
      }

      if (addedDocs.length > 0) {
        setQueue((prev) => [...prev, ...addedDocs]);
        setActiveDocId(addedDocs[0].id);
        setDefaultMode(addedDocs[0].mode);
        if (addedDocs.length > 1) {
          onNotify(`Распознано и добавлено в очередь: ${addedDocs.length} док.`);
        }
      }
      setProgress(null);
    } catch (err) {
      setProgress(null);
      setError(err instanceof Error ? err.message : 'Ошибка разбора файла.');
    }
  };

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    if (e.dataTransfer.files?.length) {
      void handleFiles(e.dataTransfer.files);
    }
  };

  const reRunPdfOcrRotated = async (deltaDeg: number) => {
    if (!activeDoc || !activeDoc.fileName.toLowerCase().endsWith('.pdf')) return;
    const nextRot = (activeDoc.visualRotation + deltaDeg) % 360;
    try {
      const res = await parsePdfMemo(activeDoc.rawFileBytes, activeDoc.fileName, {
        enableOcr: true,
        forceRotation: nextRot,
        onProgress: (label, percent) => setProgress({ label, percent }),
      });
      patchActive((prev) => ({
        ...prev,
        parsed: res,
        visualRotation: nextRot,
        ...(prev.mode === 'upd' ? buildUpdState(res, doc) : {}),
        ...(prev.mode === 'invoice' ? buildInvoiceState(res, doc) : {}),
      }));
      setProgress(null);
    } catch (err) {
      setProgress(null);
      setError(err instanceof Error ? err.message : 'Ошибка повторного OCR');
    }
  };

  const switchMode = (next: ImportMode) => {
    setDefaultMode(next);
    if (!activeDoc) return;
    patchActive((prev) => {
      const updated: QueuedImportDoc = { ...prev, mode: next };
      if (next === 'upd' && prev.updRows.length === 0) {
        Object.assign(updated, buildUpdState(prev.parsed, doc));
      } else if (next === 'invoice' && prev.invRows.length === 0) {
        Object.assign(updated, buildInvoiceState(prev.parsed, doc));
      }
      return updated;
    });
  };

  const removeFromQueue = (id: string) => {
    setQueue((prev) => {
      const next = prev.filter((q) => q.id !== id);
      if (activeDocId === id) {
        selectNextPending(next);
      }
      return next;
    });
  };

  const updateMemoItem = (idx: number, patch: Partial<ParsedMemoItem>) => {
    patchActive((prev) => ({
      ...prev,
      parsed: {
        ...prev.parsed,
        items: prev.parsed.items.map((it, i) => (i === idx ? { ...it, ...patch } : it)),
      },
    }));
  };

  const updateUpdRow = (idx: number, patch: Partial<UpdRowState>) => {
    patchActive((prev) => ({
      ...prev,
      updRows: prev.updRows.map((r, i) => (i === idx ? { ...r, ...patch } : r)),
    }));
  };

  const updateInvRow = (idx: number, patch: Partial<InvoiceRowState>) => {
    patchActive((prev) => ({
      ...prev,
      invRows: prev.invRows.map((r, i) => (i === idx ? { ...r, ...patch } : r)),
    }));
  };

  const rematchUpdRows = () => {
    patchActive((prev) => ({
      ...prev,
      updRows: prev.updRows.map((row) => {
        const candidates = matchUpdItemToVault(row, prev.updSeller, doc, prev.updBasis);
        const best = candidates[0];
        return {
          ...row,
          candidates,
          matchedItemId: best && best.score >= 0.28 ? best.item.id : row.matchedItemId,
        };
      }),
    }));
  };

  const rematchInvoiceRows = () => {
    patchActive((prev) => ({
      ...prev,
      invRows: prev.invRows.map((row) => {
        const candidates = matchInvoiceItemToVault(row, prev.invSeller, doc, prev.invNumber);
        const best = candidates[0];
        return {
          ...row,
          candidates,
          matchedItemId: best && best.score >= 0.28 ? best.item.id : row.matchedItemId,
        };
      }),
    }));
  };

  const markActiveDone = () => {
    if (!activeDoc) return;
    setQueue((prev) => {
      const next = prev.map((q) => (q.id === activeDoc.id ? { ...q, status: 'done' as const } : q));
      selectNextPending(next, activeDoc.id);
      return next;
    });
  };

  const saveParsedMemo = async () => {
    if (!activeDoc) return;
    const { parsed, attachScan, rawFileBytes, rawFileMime } = activeDoc;
    if (parsed.items.length === 0) {
      setError('Добавьте хотя бы одну позицию перед сохранением.');
      return;
    }
    const now = new Date().toISOString();
    const memoNumber = parsed.memoNumber.trim() || 'б/н';
    // Если заявка с таким номером уже есть — переиспользуем её, а не создаём дубль.
    const existingMemo = findMemoByNumber(doc.memos, memoNumber);
    const memoId = existingMemo ? existingMemo.id : makeId('memo');
    let attachmentRef: AttachmentRef | undefined;
    if (attachScan && rawFileBytes) {
      const attId = makeId('att');
      await onPutAttachment(attId, rawFileBytes);
      attachmentRef = {
        id: attId,
        fileName: parsed.fileName,
        mimeType: rawFileMime,
        sizeBytes: rawFileBytes.byteLength,
        sha256: await sha256Hex(rawFileBytes),
        uploadedAt: now,
      };
    }

    await onUpdateDoc(
      (prev) => {
        const prevMemo = findMemoByNumber(prev.memos, memoNumber);
        const targetMemoId = prevMemo ? prevMemo.id : memoId;
        const memo: VaultDocument['memos'][number] = prevMemo
          ? {
              ...prevMemo,
              date: prevMemo.date || parsed.memoDate || todayIsoDate(),
              incomingNo: prevMemo.incomingNo || parsed.incomingNo,
              department: prevMemo.department || parsed.department.trim(),
              author: prevMemo.author || parsed.author,
              attachment: prevMemo.attachment ?? attachmentRef,
              updatedAt: now,
            }
          : {
              id: targetMemoId,
              number: memoNumber,
              date: parsed.memoDate || todayIsoDate(),
              incomingNo: parsed.incomingNo,
              department: parsed.department.trim(),
              author: parsed.author,
              attachment: attachmentRef,
              createdAt: now,
              updatedAt: now,
            };
        const existingKeys = new Set(
          prev.items.filter((it) => it.memoId === targetMemoId).map(itemIdentityKey),
        );
        const newItems: LineItem[] = [];
        for (const pi of parsed.items) {
          const match = matchSupplierForItem(pi.name, prev.rules);
          const candidate: LineItem = {
            id: makeId('item'),
            memoId: targetMemoId,
            status: 'to_order',
            recipient: pi.recipient,
            name: pi.name.trim(),
            size: pi.size?.trim() || undefined,
            qty: pi.qty > 0 ? pi.qty : 1,
            unit: pi.unit || 'шт.',
            article: pi.article,
            note: pi.note,
            supplierId: match.autoSupplierId,
            createdAt: now,
            updatedAt: now,
          };
          const key = itemIdentityKey(candidate);
          if (existingKeys.has(key)) continue;
          existingKeys.add(key);
          newItems.push(candidate);
        }
        return {
          ...prev,
          memos: prevMemo
            ? prev.memos.map((m) => (m.id === prevMemo.id ? memo : m))
            : [...prev.memos, memo],
          items: [...newItems, ...prev.items],
        };
      },
      {
        action: 'MEMO_IMPORTED',
        entityType: 'memo',
        entityId: memoId,
        summary: `Импортирована СЗ ${parsed.memoNumber} (${parsed.items.length} поз., ${parsed.sourceType})`,
      },
    );

    onNotify(`СЗ ${parsed.memoNumber} (${parsed.items.length} поз.) сохранена`);
    markActiveDone();
  };

  const applyUpdReceipt = async () => {
    if (!activeDoc) return;
    const { updRows, updDate, updNumber, updBasis } = activeDoc;
    const linked = updRows.filter((r) => r.matchedItemId);
    if (linked.length === 0) {
      setError('Привяжите хотя бы одну строку УПД к заявке из базы.');
      return;
    }

    const ruDate = formatRuDate(updDate || todayIsoDate());
    const updLabel = `УПД № ${updNumber.trim() || 'б/н'} от ${ruDate}`;
    const byItemId = new Map<
      string,
      {
        qty: number;
        vatRate?: number;
        unitPriceExVat?: number;
        sumExVat: number;
        vatAmount: number;
        unitPrice?: number;
        amount: number;
      }
    >();
    for (const row of linked) {
      const cur = byItemId.get(row.matchedItemId) ?? { qty: 0, sumExVat: 0, vatAmount: 0, amount: 0 };
      const rowQty = row.qty > 0 ? row.qty : 0;
      const rowVatRate = row.vatRate ?? 22;
      const rowAmount =
        row.totalAmount !== undefined
          ? roundMoney(row.totalAmount)
          : row.unitPrice !== undefined
            ? roundMoney(row.unitPrice * rowQty)
            : 0;
      const breakdown = computeVatBreakdown({
        qty: rowQty,
        vatRate: rowVatRate,
        source: 'totalVat',
        value: rowAmount,
      });
      cur.qty += rowQty;
      cur.vatRate = rowVatRate;
      cur.sumExVat = roundMoney(cur.sumExVat + (row.sumExVat ?? breakdown.sumExVat));
      cur.vatAmount = roundMoney(cur.vatAmount + (row.vatAmount ?? breakdown.vatAmount));
      cur.amount = roundMoney(cur.amount + rowAmount);
      if (row.unitPriceExVat !== undefined) cur.unitPriceExVat = roundMoney(row.unitPriceExVat);
      else if (rowAmount > 0) cur.unitPriceExVat = breakdown.unitPriceExVat;
      if (row.unitPrice !== undefined) cur.unitPrice = roundMoney(row.unitPrice);
      else if (rowAmount > 0) cur.unitPrice = breakdown.unitPriceVat;
      byItemId.set(row.matchedItemId, cur);
    }

    let closedCount = 0;
    let partialCount = 0;

    await onUpdateDoc(
      (prev) => ({
        ...prev,
        items: prev.items.map((it) => {
          const rec = byItemId.get(it.id);
          if (!rec) return it;
          const nextReceived = Math.round(((it.receivedQty ?? 0) + rec.qty) * 1000) / 1000;
          const isFull = nextReceived >= it.qty;
          if (isFull) closedCount += 1;
          else partialCount += 1;

          const existingUpd = it.updNo ? `${it.updNo}; ${updLabel}` : updLabel;
          const basisIsSpec = /спецификация/i.test(updBasis);
          const basisIsInvoice = /сч[её]т/i.test(updBasis);
          const totalAmount =
            rec.amount > 0 ? roundMoney((it.totalAmount ?? 0) + rec.amount) : it.totalAmount;
          const sumExVat =
            rec.sumExVat > 0 ? roundMoney((it.sumExVat ?? 0) + rec.sumExVat) : it.sumExVat;
          const vatAmount =
            rec.vatAmount > 0 || rec.vatRate === 0
              ? roundMoney((it.vatAmount ?? 0) + rec.vatAmount)
              : it.vatAmount;
          const unitPriceVat =
            rec.unitPrice !== undefined
              ? roundMoney(rec.unitPrice)
              : rec.qty > 0 && rec.amount > 0
                ? roundMoney(rec.amount / rec.qty)
                : it.unitPriceVat;
          const unitPriceExVat =
            rec.unitPriceExVat !== undefined
              ? roundMoney(rec.unitPriceExVat)
              : rec.qty > 0 && rec.sumExVat > 0
                ? roundMoney(rec.sumExVat / rec.qty)
                : it.unitPriceExVat;
          return {
            ...it,
            receivedQty: nextReceived,
            status: isFull ? 'received' : 'partial_received',
            receivedDate: updDate || todayIsoDate(),
            updNo: existingUpd,
            vatRate: rec.vatRate ?? it.vatRate,
            unitPriceExVat,
            sumExVat,
            vatAmount,
            unitPriceVat,
            totalAmount,
            invoiceNo: !it.invoiceNo && basisIsInvoice ? updBasis : it.invoiceNo,
            contractSpec: !it.contractSpec && basisIsSpec ? updBasis : it.contractSpec,
            updatedAt: new Date().toISOString(),
          };
        }),
      }),
      {
        action: 'UPD_RECEIVED',
        entityType: 'upd',
        entityId: updNumber.trim() || 'upd',
        summary: `Приход по ${updLabel}: закрыто ${closedCount}, частичных ${partialCount}`,
      },
      { immediate: true },
    );

    onNotify(`Приход проведён (${updLabel}): закрыто ${closedCount}, частичных ${partialCount}`);
    markActiveDone();
  };

  const applyInvoice = async () => {
    if (!activeDoc) return;
    const { invRows, invDate, invNumber, invSeller, invMarkPaid } = activeDoc;
    const linked = invRows.filter((r) => r.matchedItemId);
    if (linked.length === 0) {
      setError('Привяжите хотя бы одну строку счёта к заявке из базы.');
      return;
    }

    const effDate = invDate || todayIsoDate();
    const ruDate = formatRuDate(effDate);
    const invLabel = `Счёт № ${invNumber.trim() || 'б/н'} от ${ruDate}`;
    const sellerLower = invSeller.toLowerCase().replace(/[«»"']/g, '').trim();
    const matchedSup = sellerLower
      ? doc.suppliers.find((s) => {
          const sn = s.name.toLowerCase().replace(/[«»"']/g, '').trim();
          return sn && (sellerLower.includes(sn) || sn.includes(sellerLower));
        })
      : undefined;

    const byItemId = new Map<
      string,
      {
        vatRate?: number;
        unitPriceExVat?: number;
        sumExVat: number;
        vatAmount: number;
        unitPrice?: number;
        totalAmount: number;
        qty: number;
      }
    >();
    for (const row of linked) {
      const cur = byItemId.get(row.matchedItemId) ?? { sumExVat: 0, vatAmount: 0, totalAmount: 0, qty: 0 };
      const rowVatRate = row.vatRate ?? 22;
      const rowTotal =
        row.totalAmount !== undefined
          ? roundMoney(row.totalAmount)
          : row.unitPrice !== undefined
            ? roundMoney(row.unitPrice * row.qty)
            : 0;
      const breakdown = computeVatBreakdown({
        qty: row.qty,
        vatRate: rowVatRate,
        source: 'totalVat',
        value: rowTotal,
      });
      cur.vatRate = rowVatRate;
      cur.sumExVat = roundMoney(cur.sumExVat + (row.sumExVat ?? breakdown.sumExVat));
      cur.vatAmount = roundMoney(cur.vatAmount + (row.vatAmount ?? breakdown.vatAmount));
      cur.totalAmount = roundMoney(cur.totalAmount + rowTotal);
      cur.qty += row.qty > 0 ? row.qty : 0;
      if (row.unitPriceExVat !== undefined) cur.unitPriceExVat = roundMoney(row.unitPriceExVat);
      else if (rowTotal > 0) cur.unitPriceExVat = breakdown.unitPriceExVat;
      if (row.unitPrice !== undefined) cur.unitPrice = roundMoney(row.unitPrice);
      else if (rowTotal > 0) cur.unitPrice = breakdown.unitPriceVat;
      byItemId.set(row.matchedItemId, cur);
    }

    const now = new Date().toISOString();
    await onUpdateDoc(
      (prev) => ({
        ...prev,
        items: prev.items.map((it) => {
          const rec = byItemId.get(it.id);
          if (!rec) return it;
          const totalAmount = rec.totalAmount > 0 ? roundMoney(rec.totalAmount) : it.totalAmount;
          const sumExVat = rec.sumExVat > 0 ? roundMoney(rec.sumExVat) : it.sumExVat;
          const vatAmount = rec.vatAmount > 0 || rec.vatRate === 0 ? roundMoney(rec.vatAmount) : it.vatAmount;
          const unitPriceVat =
            rec.unitPrice !== undefined
              ? roundMoney(rec.unitPrice)
              : rec.qty > 0 && rec.totalAmount > 0
                ? roundMoney(rec.totalAmount / rec.qty)
                : it.unitPriceVat;
          const unitPriceExVat =
            rec.unitPriceExVat !== undefined
              ? roundMoney(rec.unitPriceExVat)
              : rec.qty > 0 && rec.sumExVat > 0
                ? roundMoney(rec.sumExVat / rec.qty)
                : it.unitPriceExVat;
          return {
            ...it,
            status: invMarkPaid ? 'paid' : 'invoiced',
            invoiceNo: invLabel,
            vatRate: rec.vatRate ?? it.vatRate,
            unitPriceExVat,
            sumExVat,
            vatAmount,
            unitPriceVat,
            totalAmount,
            supplierId: it.supplierId || matchedSup?.id,
            paidDate: invMarkPaid ? effDate : it.paidDate,
            updatedAt: now,
          };
        }),
      }),
      {
        action: 'INVOICE_IMPORTED',
        entityType: 'invoice',
        entityId: invNumber.trim() || 'invoice',
        summary: `Проведён ${invLabel}: позиций ${byItemId.size}${invMarkPaid ? ' (оплачен)' : ''}`,
      },
      { immediate: true },
    );

    onNotify(
      `Счёт проведён (${invLabel}): ${byItemId.size} поз. → ${invMarkPaid ? 'Оплачено' : 'Счёт получен'}`,
    );
    markActiveDone();
  };

  const updDocExVat = activeDoc
    ? roundMoney(activeDoc.updRows.reduce((acc, r) => acc + (r.sumExVat ?? 0), 0))
    : 0;
  const updDocVat = activeDoc
    ? roundMoney(activeDoc.updRows.reduce((acc, r) => acc + (r.vatAmount ?? 0), 0))
    : 0;
  const updDocTotal = activeDoc
    ? roundMoney(activeDoc.updRows.reduce((acc, r) => acc + (r.totalAmount ?? 0), 0))
    : 0;
  const invDocExVat = activeDoc
    ? roundMoney(activeDoc.invRows.reduce((acc, r) => acc + (r.sumExVat ?? 0), 0))
    : 0;
  const invDocVat = activeDoc
    ? roundMoney(activeDoc.invRows.reduce((acc, r) => acc + (r.vatAmount ?? 0), 0))
    : 0;
  const invDocTotal = activeDoc
    ? roundMoney(activeDoc.invRows.reduce((acc, r) => acc + (r.totalAmount ?? 0), 0))
    : 0;
  const invSumNum = activeDoc
    ? roundMoney(Number(activeDoc.invTotal.replace(/\s+/g, '').replace(',', '.')) || invDocTotal)
    : 0;
  const invExceedsLimit =
    activeDoc?.mode === 'invoice' && invSumNum > 0 && invSumNum > doc.limits.monthlyLimitRub;

  const duplicates =
    activeDoc && activeDoc.mode === 'memo'
      ? detectDuplicates(activeDoc.parsed.memoNumber, activeDoc.parsed.items, doc.memos, doc.items)
      : [];

  return (
    <>
      <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div className="row-inline" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
          <div className="pill-tabs" role="tablist" aria-label="Тип документа">
            <button
              type="button"
              role="tab"
              aria-selected={currentMode === 'memo'}
              className={`pill-tab ${currentMode === 'memo' ? 'active' : ''}`}
              onClick={() => switchMode('memo')}
            >
              <FileUp size={14} /> Служебная записка (СЗ)
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={currentMode === 'invoice'}
              className={`pill-tab ${currentMode === 'invoice' ? 'active' : ''}`}
              onClick={() => switchMode('invoice')}
            >
              <Receipt size={14} /> Счёт на оплату
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={currentMode === 'upd'}
              className={`pill-tab ${currentMode === 'upd' ? 'active' : ''}`}
              onClick={() => switchMode('upd')}
            >
              <FileCheck2 size={14} /> Приход по УПД
            </button>
          </div>
          <span className="muted" style={{ fontSize: 12 }}>
            Тип документа определяется автоматически — можно кидать СЗ, счета и УПД сразу пачкой
          </span>
        </div>

        <div
          className={`dropzone ${dragOver ? 'over' : ''}`}
          style={{ padding: activeDoc ? '18px 16px' : undefined }}
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={onDrop}
        >
          {!activeDoc && (
            <>
              {currentMode === 'upd' ? (
                <FileCheck2 size={32} color="var(--success)" />
              ) : currentMode === 'invoice' ? (
                <Receipt size={32} color="var(--warn)" />
              ) : (
                <FileUp size={32} color="var(--accent)" />
              )}
              <div style={{ fontWeight: 700, fontSize: 15 }}>
                Перетащите один или несколько файлов (PDF, DOCX, Excel)
              </div>
              <div className="muted" style={{ fontSize: 12.5, maxWidth: 640 }}>
                100% локальная обработка в браузере (автоповорот сканов + оффлайн OCR rus+eng).
                СЗ, счета и УПД автоматически определяются и добавляются в очередь.
              </div>
            </>
          )}
          <div className="toolbar" style={{ marginTop: activeDoc ? 0 : 6 }}>
            <label className="btn btn-primary" style={{ cursor: 'pointer' }}>
              <FolderPlus size={15} /> {activeDoc ? 'Добавить ещё файлы' : 'Выбрать файлы (PDF / DOCX)'}
              <input
                type="file"
                accept=".pdf,.docx,.xlsx,.xls"
                multiple
                style={{ display: 'none' }}
                onChange={(e) => {
                  if (e.target.files?.length) void handleFiles(e.target.files);
                  e.target.value = '';
                }}
              />
            </label>
            <label className="btn" style={{ cursor: 'pointer' }}>
              <FileSpreadsheet size={15} /> Импортировать Excel (.xlsx)
              <input
                type="file"
                accept=".xlsx,.xls"
                style={{ display: 'none' }}
                onChange={(e) => {
                  if (e.target.files?.length) void handleFiles(e.target.files);
                  e.target.value = '';
                }}
              />
            </label>
          </div>
        </div>

        {progress && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div className="row-inline" style={{ justifyContent: 'space-between', fontSize: 12.5 }}>
              <span>{progress.label}</span>
              <span className="num">{progress.percent}%</span>
            </div>
            <div className="progress">
              <span style={{ width: `${progress.percent}%` }} />
            </div>
          </div>
        )}

        {error && (
          <div className="alert alert-danger">
            <AlertTriangle size={16} style={{ flexShrink: 0 }} />
            <span>{error}</span>
          </div>
        )}
      </div>

      {queue.length > 0 && (
        <div className="queue-bar" role="list" aria-label="Очередь документов">
          <span className="muted" style={{ fontSize: 11.5, fontWeight: 600, marginRight: 4 }}>
            Очередь ({queue.filter((q) => q.status === 'done').length}/{queue.length}):
          </span>
          {queue.map((qd, idx) => (
            <div
              key={qd.id}
              role="listitem"
              className={`queue-pill ${activeDoc?.id === qd.id ? 'active' : ''} ${qd.status === 'done' ? 'done' : ''}`}
              onClick={() => {
                setActiveDocId(qd.id);
                setDefaultMode(qd.mode);
              }}
              title={qd.fileName}
            >
              {qd.status === 'done' && <CheckCircle2 size={12} />}
              <span>{formatQueuePillLabel(qd, idx)}</span>
              <button
                type="button"
                className="queue-pill-close"
                title="Убрать из очереди"
                onClick={(e) => {
                  e.stopPropagation();
                  removeFromQueue(qd.id);
                }}
              >
                <X size={12} />
              </button>
            </div>
          ))}
        </div>
      )}

      {activeDoc && (
        <div className="split-view">
          <ScanViewer
            imageDataUrl={activeDoc.parsed.pages[activeDoc.activePageIdx]?.imageDataUrl}
            rawText={activeDoc.parsed.pages[activeDoc.activePageIdx]?.rawText}
            sourceType={activeDoc.parsed.sourceType}
            pageCount={activeDoc.parsed.pages.length}
            activePageIdx={activeDoc.activePageIdx}
            canRotate={activeDoc.fileName.toLowerCase().endsWith('.pdf')}
            onSelectPage={(idx) => patchActive((prev) => ({ ...prev, activePageIdx: idx }))}
            onRotate={(delta) => void reRunPdfOcrRotated(delta)}
          />

          {activeDoc.mode === 'upd' ? (
            <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div className="card-title">
                <span>Приход по УПД</span>
                <button className="btn btn-primary btn-sm" onClick={() => void applyUpdReceipt()}>
                  <CheckCircle2 size={14} /> Провести приход
                </button>
              </div>

              <div className="form-grid-2">
                <div className="field">
                  <label className="field-label">№ УПД</label>
                  <input
                    className="input"
                    value={activeDoc.updNumber}
                    onChange={(e) => patchActive((p) => ({ ...p, updNumber: e.target.value }))}
                  />
                </div>
                <div className="field">
                  <label className="field-label">Дата УПД</label>
                  <input
                    className="input"
                    type="date"
                    value={activeDoc.updDate}
                    onChange={(e) => patchActive((p) => ({ ...p, updDate: e.target.value }))}
                  />
                </div>
              </div>

              <div className="form-grid-2">
                <div className="field">
                  <label className="field-label">Продавец</label>
                  <input
                    className="input"
                    value={activeDoc.updSeller}
                    onChange={(e) => patchActive((p) => ({ ...p, updSeller: e.target.value }))}
                  />
                </div>
                <div className="field">
                  <label className="field-label">Основание (Счёт / Спец.)</label>
                  <input
                    className="input"
                    value={activeDoc.updBasis}
                    onChange={(e) => patchActive((p) => ({ ...p, updBasis: e.target.value }))}
                  />
                </div>
              </div>

              {activeDoc.updRows.length > 0 && (() => {
                const linkedCount = activeDoc.updRows.filter((r) => r.matchedItemId).length;
                const matchedMemos = [
                  ...new Set(
                    activeDoc.updRows
                      .map((r) => {
                        const it = openItems.find((x) => x.id === r.matchedItemId);
                        return it ? memoMap.get(it.memoId)?.number : undefined;
                      })
                      .filter((x): x is string => Boolean(x)),
                  ),
                ];
                return (
                  <div
                    className={`alert ${linkedCount > 0 ? 'alert-info' : 'alert-warn'}`}
                    style={{ fontSize: 12.2, alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}
                  >
                    <span>
                      <strong>Автосопоставление:</strong> привязано {linkedCount} из {activeDoc.updRows.length}
                      {matchedMemos.length > 0 ? ` · СЗ: ${matchedMemos.slice(0, 4).join(', ')}${matchedMemos.length > 4 ? '…' : ''}` : ''}
                    </span>
                    <button type="button" className="btn btn-sm" onClick={rematchUpdRows}>
                      <RefreshCw size={12} /> Пересопоставить
                    </button>
                  </div>
                );
              })()}

              {activeDoc.updRows.length === 0 && (
                <div className="alert alert-warn" style={{ fontSize: 12.2 }}>
                  <AlertTriangle size={15} style={{ flexShrink: 0 }} />
                  <span>
                    Строки не распознались автоматически — попробуйте повернуть скан (
                    <strong>+90°</strong> / <strong>180°</strong>) или включите <strong>Лупу</strong>{' '}
                    слева и добавьте строки вручную ниже.
                  </span>
                </div>
              )}

              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th style={{ minWidth: 160 }}>Товар в УПД</th>
                      <th style={{ width: 62 }}>Кол-во</th>
                      <th style={{ width: 84 }}>Цена без НДС</th>
                      <th style={{ width: 92 }}>Сумма без НДС</th>
                      <th style={{ width: 84 }}>НДС</th>
                      <th style={{ width: 86 }}>Сумма НДС</th>
                      <th style={{ width: 84 }}>Цена с НДС</th>
                      <th style={{ width: 94 }}>Сумма с НДС</th>
                      <th style={{ width: 205 }}>Связать с заявкой</th>
                      <th style={{ width: 32 }} />
                    </tr>
                  </thead>
                  <tbody>
                    {activeDoc.updRows.map((row, idx) => (
                      <tr key={idx}>
                        <td>
                          <input
                            className="input"
                            style={{ padding: '4px 6px', fontSize: 12 }}
                            value={row.name}
                            onChange={(e) => updateUpdRow(idx, { name: e.target.value })}
                          />
                          <input
                            className="input"
                            style={{ padding: '2px 6px', fontSize: 11, marginTop: 3 }}
                            placeholder="Размер"
                            value={row.size ?? ''}
                            onChange={(e) => updateUpdRow(idx, { size: e.target.value })}
                          />
                        </td>
                        <td>
                          <input
                            className="input num"
                            type="number"
                            min="0.01"
                            step="any"
                            style={{ padding: '4px 6px', fontSize: 12 }}
                            value={row.qty}
                            onChange={(e) => {
                              const nextQty = Number(e.target.value) || 0;
                              if (row.unitPriceExVat !== undefined) {
                                const b = computeVatBreakdown({
                                  qty: nextQty,
                                  vatRate: row.vatRate ?? 22,
                                  source: 'priceExVat',
                                  value: row.unitPriceExVat,
                                });
                                updateUpdRow(idx, { qty: nextQty, ...b, unitPrice: b.unitPriceVat });
                              } else if (row.unitPrice !== undefined) {
                                const b = computeVatBreakdown({
                                  qty: nextQty,
                                  vatRate: row.vatRate ?? 22,
                                  source: 'priceVat',
                                  value: row.unitPrice,
                                });
                                updateUpdRow(idx, { qty: nextQty, ...b, unitPrice: b.unitPriceVat });
                              } else {
                                updateUpdRow(idx, { qty: nextQty });
                              }
                            }}
                          />
                        </td>
                        <td>
                          <input
                            className="input num"
                            type="number"
                            min="0"
                            step="0.01"
                            placeholder="0.00"
                            style={{ padding: '4px 6px', fontSize: 12 }}
                            value={row.unitPriceExVat ?? ''}
                            onChange={(e) => {
                              if (e.target.value === '') {
                                updateUpdRow(idx, { unitPriceExVat: undefined });
                                return;
                              }
                              const b = computeVatBreakdown({
                                qty: row.qty,
                                vatRate: row.vatRate ?? 22,
                                source: 'priceExVat',
                                value: Number(e.target.value),
                              });
                              updateUpdRow(idx, { ...b, unitPrice: b.unitPriceVat });
                            }}
                          />
                        </td>
                        <td>
                          <input
                            className="input num"
                            type="number"
                            min="0"
                            step="0.01"
                            placeholder="0.00"
                            style={{ padding: '4px 6px', fontSize: 12 }}
                            value={row.sumExVat ?? ''}
                            onChange={(e) => {
                              if (e.target.value === '') {
                                updateUpdRow(idx, { sumExVat: undefined });
                                return;
                              }
                              const b = computeVatBreakdown({
                                qty: row.qty,
                                vatRate: row.vatRate ?? 22,
                                source: 'sumExVat',
                                value: Number(e.target.value),
                              });
                              updateUpdRow(idx, { ...b, unitPrice: b.unitPriceVat });
                            }}
                          />
                        </td>
                        <td>
                          <select
                            className="select"
                            style={{ padding: '4px 4px', fontSize: 11.5 }}
                            value={row.vatRate ?? 22}
                            onChange={(e) => {
                              const rate = Number(e.target.value);
                              if (row.totalAmount !== undefined && row.totalAmount > 0) {
                                const b = computeVatBreakdown({
                                  qty: row.qty,
                                  vatRate: rate,
                                  source: 'totalVat',
                                  value: row.totalAmount,
                                });
                                updateUpdRow(idx, { ...b, unitPrice: b.unitPriceVat });
                              } else if (row.sumExVat !== undefined && row.sumExVat > 0) {
                                const b = computeVatBreakdown({
                                  qty: row.qty,
                                  vatRate: rate,
                                  source: 'sumExVat',
                                  value: row.sumExVat,
                                });
                                updateUpdRow(idx, { ...b, unitPrice: b.unitPriceVat });
                              } else {
                                updateUpdRow(idx, { vatRate: rate });
                              }
                            }}
                          >
                            {VAT_RATE_OPTIONS.map((rate) => (
                              <option key={rate} value={rate}>
                                {formatVatLabel(rate)}
                              </option>
                            ))}
                          </select>
                        </td>
                        <td className="num" style={{ fontSize: 12, textAlign: 'right', whiteSpace: 'nowrap' }}>
                          {row.vatAmount !== undefined ? formatMoney(row.vatAmount) : '—'}
                        </td>
                        <td>
                          <input
                            className="input num"
                            type="number"
                            min="0"
                            step="0.01"
                            placeholder="0.00"
                            style={{ padding: '4px 6px', fontSize: 12 }}
                            value={row.unitPrice ?? ''}
                            onChange={(e) => {
                              if (e.target.value === '') {
                                updateUpdRow(idx, { unitPrice: undefined });
                                return;
                              }
                              const b = computeVatBreakdown({
                                qty: row.qty,
                                vatRate: row.vatRate ?? 22,
                                source: 'priceVat',
                                value: Number(e.target.value),
                              });
                              updateUpdRow(idx, { ...b, unitPrice: b.unitPriceVat });
                            }}
                          />
                        </td>
                        <td>
                          <input
                            className="input num"
                            type="number"
                            min="0"
                            step="0.01"
                            placeholder="0.00"
                            style={{ padding: '4px 6px', fontSize: 12, fontWeight: 600 }}
                            value={row.totalAmount ?? ''}
                            onChange={(e) => {
                              if (e.target.value === '') {
                                updateUpdRow(idx, { totalAmount: undefined });
                                return;
                              }
                              const b = computeVatBreakdown({
                                qty: row.qty,
                                vatRate: row.vatRate ?? 22,
                                source: 'totalVat',
                                value: Number(e.target.value),
                              });
                              updateUpdRow(idx, { ...b, unitPrice: b.unitPriceVat });
                            }}
                          />
                        </td>
                        <td>
                          {(() => {
                            const selectedCand = row.candidates.find((c) => c.item.id === row.matchedItemId);
                            const recommendedIds = new Set(row.candidates.map((c) => c.item.id));
                            return (
                              <>
                                <select
                                  className="select"
                                  style={{ padding: '4px 6px', fontSize: 11.5 }}
                                  value={row.matchedItemId}
                                  onChange={(e) => updateUpdRow(idx, { matchedItemId: e.target.value })}
                                >
                                  <option value="">— Пропустить —</option>
                                  {row.candidates.length > 0 && (
                                    <optgroup label="Рекомендуемые совпадения">
                                      {row.candidates.map((c) => (
                                        <option key={c.item.id} value={c.item.id}>
                                          ★ {Math.round(c.score * 100)}% · {c.memoNumber} · {c.item.name.slice(0, 22)}
                                          {c.item.size ? ` (р.${c.item.size})` : ''} ({c.reason})
                                        </option>
                                      ))}
                                    </optgroup>
                                  )}
                                  <optgroup label="Все открытые заявки">
                                    {openItems
                                      .filter((it) => !recommendedIds.has(it.id))
                                      .map((it) => {
                                        const m = memoMap.get(it.memoId);
                                        return (
                                          <option key={it.id} value={it.id}>
                                            {m?.number ?? 'б/н'} · {it.name.slice(0, 26)}
                                            {it.size ? ` (р.${it.size})` : ''} · {it.receivedQty ?? 0}/{it.qty}
                                          </option>
                                        );
                                      })}
                                  </optgroup>
                                </select>
                                {selectedCand && (
                                  <span className={`match-chip ${selectedCand.score < 0.5 ? 'warn' : ''}`}>
                                    {Math.round(selectedCand.score * 100)}% · {selectedCand.reason}
                                  </span>
                                )}
                              </>
                            );
                          })()}
                        </td>
                        <td>
                          <button
                            className="btn btn-sm"
                            style={{ padding: '3px 5px', color: 'var(--danger)' }}
                            onClick={() =>
                              patchActive((p) => ({
                                ...p,
                                updRows: p.updRows.filter((_, i) => i !== idx),
                              }))
                            }
                          >
                            <Trash2 size={13} />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr>
                      <td colSpan={3} style={{ textAlign: 'right', fontWeight: 700 }}>
                        Итого:
                      </td>
                      <td className="num" style={{ fontWeight: 700, whiteSpace: 'nowrap', textAlign: 'right' }}>
                        {formatRub(updDocExVat)}
                      </td>
                      <td style={{ textAlign: 'right', fontSize: 11.5 }} className="muted">
                        НДС:
                      </td>
                      <td className="num" style={{ fontWeight: 700, whiteSpace: 'nowrap', textAlign: 'right' }}>
                        {formatRub(updDocVat)}
                      </td>
                      <td style={{ textAlign: 'right', fontSize: 11.5 }} className="muted">
                        Всего:
                      </td>
                      <td className="num" style={{ fontWeight: 700, whiteSpace: 'nowrap', textAlign: 'right' }}>
                        {formatRub(updDocTotal)}
                      </td>
                      <td colSpan={2} />
                    </tr>
                  </tfoot>
                </table>
              </div>

              <button
                className="btn btn-sm"
                style={{ alignSelf: 'flex-start' }}
                onClick={() =>
                  patchActive((p) => ({
                    ...p,
                    updRows: [
                      ...p.updRows,
                      { name: '', size: '', unit: 'шт.', qty: 1, matchedItemId: '', candidates: [] },
                    ],
                  }))
                }
              >
                <Plus size={14} /> Добавить строку УПД
              </button>
            </div>
          ) : activeDoc.mode === 'invoice' ? (
            <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div className="card-title">
                <span>Счёт на оплату</span>
                <button className="btn btn-primary btn-sm" onClick={() => void applyInvoice()}>
                  <CheckCircle2 size={14} /> Провести счёт
                </button>
              </div>

              <div className="form-grid-2">
                <div className="field">
                  <label className="field-label">№ счёта</label>
                  <input
                    className="input"
                    value={activeDoc.invNumber}
                    onChange={(e) => patchActive((p) => ({ ...p, invNumber: e.target.value }))}
                  />
                </div>
                <div className="field">
                  <label className="field-label">Дата счёта</label>
                  <input
                    className="input"
                    type="date"
                    value={activeDoc.invDate}
                    onChange={(e) => patchActive((p) => ({ ...p, invDate: e.target.value }))}
                  />
                </div>
              </div>

              <div className="form-grid-2">
                <div className="field">
                  <label className="field-label">Поставщик</label>
                  <input
                    className="input"
                    value={activeDoc.invSeller}
                    onChange={(e) => patchActive((p) => ({ ...p, invSeller: e.target.value }))}
                  />
                </div>
                <div className="field">
                  <label className="field-label">Итого по счёту, ₽</label>
                  <input
                    className="input num"
                    type="number"
                    min="0"
                    step="0.01"
                    placeholder="0.00"
                    value={activeDoc.invTotal}
                    onChange={(e) => patchActive((p) => ({ ...p, invTotal: e.target.value }))}
                  />
                </div>
              </div>

              {invExceedsLimit && (
                <div className="alert alert-warn" style={{ fontSize: 12.2 }}>
                  <AlertTriangle size={15} style={{ flexShrink: 0 }} />
                  <span>
                    Сумма счёта ({formatRub(invSumNum)}) превышает месячный лимит (
                    {formatRub(doc.limits.monthlyLimitRub)}). Проверьте в разделе «Лимит и спец.».
                  </span>
                </div>
              )}

              <label className="row-inline" style={{ fontSize: 12.5 }}>
                <input
                  type="checkbox"
                  checked={activeDoc.invMarkPaid}
                  onChange={(e) => patchActive((p) => ({ ...p, invMarkPaid: e.target.checked }))}
                />
                <span>Сразу отметить оплаченным</span>
              </label>

              {activeDoc.invRows.length > 0 && (() => {
                const linkedCount = activeDoc.invRows.filter((r) => r.matchedItemId).length;
                const matchedMemos = [
                  ...new Set(
                    activeDoc.invRows
                      .map((r) => {
                        const it = openItems.find((x) => x.id === r.matchedItemId);
                        return it ? memoMap.get(it.memoId)?.number : undefined;
                      })
                      .filter((x): x is string => Boolean(x)),
                  ),
                ];
                return (
                  <div
                    className={`alert ${linkedCount > 0 ? 'alert-info' : 'alert-warn'}`}
                    style={{ fontSize: 12.2, alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}
                  >
                    <span>
                      <strong>Автосопоставление:</strong> привязано {linkedCount} из {activeDoc.invRows.length}
                      {matchedMemos.length > 0 ? ` · СЗ: ${matchedMemos.slice(0, 4).join(', ')}${matchedMemos.length > 4 ? '…' : ''}` : ''}
                    </span>
                    <button type="button" className="btn btn-sm" onClick={rematchInvoiceRows}>
                      <RefreshCw size={12} /> Пересопоставить
                    </button>
                  </div>
                );
              })()}

              {activeDoc.invRows.length === 0 && (
                <div className="alert alert-warn" style={{ fontSize: 12.2 }}>
                  <AlertTriangle size={15} style={{ flexShrink: 0 }} />
                  <span>
                    Строки счёта не распознались автоматически — попробуйте повернуть скан (
                    <strong>+90°</strong> / <strong>180°</strong>) или включите <strong>Лупу</strong>{' '}
                    слева и добавьте позиции вручную ниже.
                  </span>
                </div>
              )}

              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th style={{ minWidth: 160 }}>Товар в счёте</th>
                      <th style={{ width: 62 }}>Кол-во</th>
                      <th style={{ width: 84 }}>Цена без НДС</th>
                      <th style={{ width: 92 }}>Сумма без НДС</th>
                      <th style={{ width: 84 }}>НДС</th>
                      <th style={{ width: 86 }}>Сумма НДС</th>
                      <th style={{ width: 84 }}>Цена с НДС</th>
                      <th style={{ width: 94 }}>Сумма с НДС</th>
                      <th style={{ width: 205 }}>Связать с заявкой</th>
                      <th style={{ width: 32 }} />
                    </tr>
                  </thead>
                  <tbody>
                    {activeDoc.invRows.map((row, idx) => (
                      <tr key={idx}>
                        <td>
                          <input
                            className="input"
                            style={{ padding: '4px 6px', fontSize: 12 }}
                            value={row.name}
                            onChange={(e) => updateInvRow(idx, { name: e.target.value })}
                          />
                          <input
                            className="input"
                            style={{ padding: '2px 6px', fontSize: 11, marginTop: 3 }}
                            placeholder="Размер"
                            value={row.size ?? ''}
                            onChange={(e) => updateInvRow(idx, { size: e.target.value })}
                          />
                        </td>
                        <td>
                          <input
                            className="input num"
                            type="number"
                            min="0.01"
                            step="any"
                            style={{ padding: '4px 6px', fontSize: 12 }}
                            value={row.qty}
                            onChange={(e) => {
                              const nextQty = Number(e.target.value) || 0;
                              if (row.unitPriceExVat !== undefined) {
                                const b = computeVatBreakdown({
                                  qty: nextQty,
                                  vatRate: row.vatRate ?? 22,
                                  source: 'priceExVat',
                                  value: row.unitPriceExVat,
                                });
                                updateInvRow(idx, { qty: nextQty, ...b, unitPrice: b.unitPriceVat });
                              } else if (row.unitPrice !== undefined) {
                                const b = computeVatBreakdown({
                                  qty: nextQty,
                                  vatRate: row.vatRate ?? 22,
                                  source: 'priceVat',
                                  value: row.unitPrice,
                                });
                                updateInvRow(idx, { qty: nextQty, ...b, unitPrice: b.unitPriceVat });
                              } else {
                                updateInvRow(idx, { qty: nextQty });
                              }
                            }}
                          />
                        </td>
                        <td>
                          <input
                            className="input num"
                            type="number"
                            min="0"
                            step="0.01"
                            placeholder="0.00"
                            style={{ padding: '4px 6px', fontSize: 12 }}
                            value={row.unitPriceExVat ?? ''}
                            onChange={(e) => {
                              if (e.target.value === '') {
                                updateInvRow(idx, { unitPriceExVat: undefined });
                                return;
                              }
                              const b = computeVatBreakdown({
                                qty: row.qty,
                                vatRate: row.vatRate ?? 22,
                                source: 'priceExVat',
                                value: Number(e.target.value),
                              });
                              updateInvRow(idx, { ...b, unitPrice: b.unitPriceVat });
                            }}
                          />
                        </td>
                        <td>
                          <input
                            className="input num"
                            type="number"
                            min="0"
                            step="0.01"
                            placeholder="0.00"
                            style={{ padding: '4px 6px', fontSize: 12 }}
                            value={row.sumExVat ?? ''}
                            onChange={(e) => {
                              if (e.target.value === '') {
                                updateInvRow(idx, { sumExVat: undefined });
                                return;
                              }
                              const b = computeVatBreakdown({
                                qty: row.qty,
                                vatRate: row.vatRate ?? 22,
                                source: 'sumExVat',
                                value: Number(e.target.value),
                              });
                              updateInvRow(idx, { ...b, unitPrice: b.unitPriceVat });
                            }}
                          />
                        </td>
                        <td>
                          <select
                            className="select"
                            style={{ padding: '4px 4px', fontSize: 11.5 }}
                            value={row.vatRate ?? 22}
                            onChange={(e) => {
                              const rate = Number(e.target.value);
                              if (row.totalAmount !== undefined && row.totalAmount > 0) {
                                const b = computeVatBreakdown({
                                  qty: row.qty,
                                  vatRate: rate,
                                  source: 'totalVat',
                                  value: row.totalAmount,
                                });
                                updateInvRow(idx, { ...b, unitPrice: b.unitPriceVat });
                              } else if (row.sumExVat !== undefined && row.sumExVat > 0) {
                                const b = computeVatBreakdown({
                                  qty: row.qty,
                                  vatRate: rate,
                                  source: 'sumExVat',
                                  value: row.sumExVat,
                                });
                                updateInvRow(idx, { ...b, unitPrice: b.unitPriceVat });
                              } else {
                                updateInvRow(idx, { vatRate: rate });
                              }
                            }}
                          >
                            {VAT_RATE_OPTIONS.map((rate) => (
                              <option key={rate} value={rate}>
                                {formatVatLabel(rate)}
                              </option>
                            ))}
                          </select>
                        </td>
                        <td className="num" style={{ fontSize: 12, textAlign: 'right', whiteSpace: 'nowrap' }}>
                          {row.vatAmount !== undefined ? formatMoney(row.vatAmount) : '—'}
                        </td>
                        <td>
                          <input
                            className="input num"
                            type="number"
                            min="0"
                            step="0.01"
                            placeholder="0.00"
                            style={{ padding: '4px 6px', fontSize: 12 }}
                            value={row.unitPrice ?? ''}
                            onChange={(e) => {
                              if (e.target.value === '') {
                                updateInvRow(idx, { unitPrice: undefined });
                                return;
                              }
                              const b = computeVatBreakdown({
                                qty: row.qty,
                                vatRate: row.vatRate ?? 22,
                                source: 'priceVat',
                                value: Number(e.target.value),
                              });
                              updateInvRow(idx, { ...b, unitPrice: b.unitPriceVat });
                            }}
                          />
                        </td>
                        <td>
                          <input
                            className="input num"
                            type="number"
                            min="0"
                            step="0.01"
                            placeholder="0.00"
                            style={{ padding: '4px 6px', fontSize: 12, fontWeight: 600 }}
                            value={row.totalAmount ?? ''}
                            onChange={(e) => {
                              if (e.target.value === '') {
                                updateInvRow(idx, { totalAmount: undefined });
                                return;
                              }
                              const b = computeVatBreakdown({
                                qty: row.qty,
                                vatRate: row.vatRate ?? 22,
                                source: 'totalVat',
                                value: Number(e.target.value),
                              });
                              updateInvRow(idx, { ...b, unitPrice: b.unitPriceVat });
                            }}
                          />
                        </td>
                        <td>
                          {(() => {
                            const selectedCand = row.candidates.find((c) => c.item.id === row.matchedItemId);
                            const recommendedIds = new Set(row.candidates.map((c) => c.item.id));
                            return (
                              <>
                                <select
                                  className="select"
                                  style={{ padding: '4px 6px', fontSize: 11.5 }}
                                  value={row.matchedItemId}
                                  onChange={(e) => updateInvRow(idx, { matchedItemId: e.target.value })}
                                >
                                  <option value="">— Пропустить —</option>
                                  {row.candidates.length > 0 && (
                                    <optgroup label="Рекомендуемые совпадения">
                                      {row.candidates.map((c) => (
                                        <option key={c.item.id} value={c.item.id}>
                                          ★ {Math.round(c.score * 100)}% · {c.memoNumber} · {c.item.name.slice(0, 22)}
                                          {c.item.size ? ` (р.${c.item.size})` : ''} ({c.reason})
                                        </option>
                                      ))}
                                    </optgroup>
                                  )}
                                  <optgroup label="Все открытые заявки">
                                    {openItems
                                      .filter((it) => !recommendedIds.has(it.id))
                                      .map((it) => {
                                        const m = memoMap.get(it.memoId);
                                        return (
                                          <option key={it.id} value={it.id}>
                                            {m?.number ?? 'б/н'} · {it.name.slice(0, 26)}
                                            {it.size ? ` (р.${it.size})` : ''} · {it.qty} {it.unit}
                                          </option>
                                        );
                                      })}
                                  </optgroup>
                                </select>
                                {selectedCand && (
                                  <span className={`match-chip ${selectedCand.score < 0.5 ? 'warn' : ''}`}>
                                    {Math.round(selectedCand.score * 100)}% · {selectedCand.reason}
                                  </span>
                                )}
                              </>
                            );
                          })()}
                        </td>
                        <td>
                          <button
                            className="btn btn-sm"
                            style={{ padding: '3px 5px', color: 'var(--danger)' }}
                            onClick={() =>
                              patchActive((p) => ({
                                ...p,
                                invRows: p.invRows.filter((_, i) => i !== idx),
                              }))
                            }
                          >
                            <Trash2 size={13} />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr>
                      <td colSpan={3} style={{ textAlign: 'right', fontWeight: 700 }}>
                        Итого:
                      </td>
                      <td className="num" style={{ fontWeight: 700, whiteSpace: 'nowrap', textAlign: 'right' }}>
                        {formatRub(invDocExVat)}
                      </td>
                      <td style={{ textAlign: 'right', fontSize: 11.5 }} className="muted">
                        НДС:
                      </td>
                      <td className="num" style={{ fontWeight: 700, whiteSpace: 'nowrap', textAlign: 'right' }}>
                        {formatRub(invDocVat)}
                      </td>
                      <td style={{ textAlign: 'right', fontSize: 11.5 }} className="muted">
                        Всего:
                      </td>
                      <td className="num" style={{ fontWeight: 700, whiteSpace: 'nowrap', textAlign: 'right' }}>
                        {formatRub(invDocTotal)}
                      </td>
                      <td colSpan={2} />
                    </tr>
                  </tfoot>
                </table>
              </div>

              <button
                className="btn btn-sm"
                style={{ alignSelf: 'flex-start' }}
                onClick={() =>
                  patchActive((p) => ({
                    ...p,
                    invRows: [
                      ...p.invRows,
                      { name: '', size: '', unit: 'шт.', qty: 1, matchedItemId: '', candidates: [] },
                    ],
                  }))
                }
              >
                <Plus size={14} /> Добавить строку счёта
              </button>
            </div>
          ) : (
            <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div className="card-title">
                <span>Проверка распознанных данных</span>
                <button className="btn btn-primary btn-sm" onClick={() => void saveParsedMemo()}>
                  <CheckCircle2 size={14} /> Добавить в заявки
                </button>
              </div>

              {activeDoc.parsed.anomalies.map((a, i) => (
                <div key={i} className="alert alert-warn" style={{ fontSize: 12.2 }}>
                  <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
                  <span>{a}</span>
                </div>
              ))}

              {duplicates.map((d, i) => (
                <div key={i} className="alert alert-danger" style={{ fontSize: 12.2 }}>
                  <AlertTriangle size={15} style={{ flexShrink: 0, marginTop: 1 }} />
                  <span>{d.message}</span>
                </div>
              ))}

              <div className="form-grid-3">
                <div className="field">
                  <label className="field-label">Номер СЗ</label>
                  <input
                    className="input"
                    value={activeDoc.parsed.memoNumber}
                    onChange={(e) =>
                      patchActive((p) => ({
                        ...p,
                        parsed: { ...p.parsed, memoNumber: e.target.value },
                      }))
                    }
                  />
                </div>
                <div className="field">
                  <label className="field-label">Дата</label>
                  <input
                    className="input"
                    type="date"
                    value={activeDoc.parsed.memoDate ?? ''}
                    onChange={(e) =>
                      patchActive((p) => ({
                        ...p,
                        parsed: { ...p.parsed, memoDate: e.target.value },
                      }))
                    }
                  />
                </div>
                <div className="field">
                  <label className="field-label">Подразделение</label>
                  <input
                    className="input"
                    value={activeDoc.parsed.department}
                    onChange={(e) =>
                      patchActive((p) => ({
                        ...p,
                        parsed: { ...p.parsed, department: e.target.value },
                      }))
                    }
                  />
                </div>
              </div>

              <label className="row-inline" style={{ fontSize: 12.5 }}>
                <input
                  type="checkbox"
                  checked={activeDoc.attachScan}
                  onChange={(e) => patchActive((p) => ({ ...p, attachScan: e.target.checked }))}
                />
                <span>Прикрепить исходный файл к заявке (хранится локально в зашифрованном виде)</span>
              </label>

              <div className="table-wrap">
                <table className="table">
                  <thead>
                    <tr>
                      <th>Наименование</th>
                      <th style={{ width: 115 }}>Размер</th>
                      <th style={{ width: 70 }}>Кол-во</th>
                      <th style={{ width: 80 }}>Ед.</th>
                      <th style={{ width: 140 }}>Автоподбор</th>
                      <th style={{ width: 34 }} />
                    </tr>
                  </thead>
                  <tbody>
                    {activeDoc.parsed.items.map((it, idx) => {
                      const match = matchSupplierForItem(it.name, doc.rules);
                      const supName = match.autoSupplierId
                        ? doc.suppliers.find((s) => s.id === match.autoSupplierId)?.name ?? ''
                        : '? не найдено';
                      return (
                        <tr key={idx}>
                          <td>
                            <AutocompleteInput
                              className="input"
                              style={{ padding: '4px 6px' }}
                              value={it.name}
                              onChange={(v) => updateMemoItem(idx, { name: v })}
                              onSelect={(v) => applyNameSelection(idx, v)}
                              suggestions={nameSuggestions}
                              maxItems={8}
                            />
                          </td>
                          <td>
                            <AutocompleteInput
                              className="input"
                              style={{ padding: '4px 6px' }}
                              value={it.size ?? ''}
                              onChange={(v) => updateMemoItem(idx, { size: v })}
                              suggestions={sizeSuggestionsFor(it.name)}
                              placeholder="размер"
                              openOnFocus
                              maxItems={8}
                              maxMenuWidth={220}
                            />
                          </td>
                          <td>
                            <input
                              className="input"
                              type="number"
                              min="0.01"
                              step="any"
                              style={{ padding: '4px 6px' }}
                              value={it.qty}
                              onChange={(e) => updateMemoItem(idx, { qty: Number(e.target.value) || 1 })}
                            />
                          </td>
                          <td>
                            <select
                              className="select"
                              style={{ padding: '4px 6px' }}
                              value={it.unit}
                              onChange={(e) => updateMemoItem(idx, { unit: e.target.value })}
                            >
                              {UNIT_OPTIONS.map((u) => (
                                <option key={u} value={u}>
                                  {u}
                                </option>
                              ))}
                            </select>
                          </td>
                          <td style={{ fontSize: 11.5 }}>
                            <span className={`badge ${match.autoSupplierId ? 'badge-info' : 'badge-danger'}`}>
                              {supName}
                            </span>
                          </td>
                          <td>
                            <button
                              className="btn btn-sm"
                              style={{ padding: '3px 5px', color: 'var(--danger)' }}
                              onClick={() =>
                                patchActive((p) => ({
                                  ...p,
                                  parsed: {
                                    ...p.parsed,
                                    items: p.parsed.items.filter((_, i) => i !== idx),
                                  },
                                }))
                              }
                            >
                              <Trash2 size={13} />
                            </button>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <button
                className="btn btn-sm"
                style={{ alignSelf: 'flex-start' }}
                onClick={() =>
                  patchActive((p) => ({
                    ...p,
                    parsed: {
                      ...p.parsed,
                      items: [
                        ...p.parsed.items,
                        { name: '', size: '', qty: 1, unit: 'шт.', confidence: 100 },
                      ],
                    },
                  }))
                }
              >
                <Plus size={14} /> Добавить строку вручную
              </button>
            </div>
          )}
        </div>
      )}
    </>
  );
}
