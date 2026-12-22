import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  FileCheck2,
  FileSpreadsheet,
  FileUp,
  Plus,
  Receipt,
  RefreshCw,
  Trash2,
} from 'lucide-react';
import { ScanViewer } from '../components/ScanViewer';
import { sha256Hex } from '../core/crypto/encoding';
import {
  formatRuDate,
  makeId,
  todayIsoDate,
  UNIT_OPTIONS,
  type AttachmentRef,
  type LineItem,
  type VaultDocument,
} from '../core/domain/schema';
import { detectDuplicates, matchSupplierForItem } from '../core/matching/matcher';
import { parseDocxMemo } from '../core/parsers/docxParser';
import {
  extractInvoiceHeader,
  isLikelyInvoiceText,
  matchInvoiceItemToVault,
  parseInvoiceItemsFromText,
  type ParsedInvoiceItem,
} from '../core/parsers/invoiceParser';
import { type ParsedMemoItem, type ParsedMemoResult } from '../core/parsers/memoHeuristics';
import { parsePdfMemo } from '../core/parsers/pdfParser';
import {
  extractUpdHeader,
  isLikelyUpdText,
  matchUpdItemToVault,
  parseUpdItemsFromText,
  type ParsedUpdItem,
  type UpdMatchCandidate,
} from '../core/parsers/updParser';
import { importWorkbookXlsx } from '../core/parsers/xlsxImporter';

interface ImportViewProps {
  doc: VaultDocument;
  onUpdateDoc: (
    updater: (prev: VaultDocument) => VaultDocument,
    audit?: { action: string; entityType: string; entityId: string; summary: string },
    options?: { immediate?: boolean },
  ) => Promise<void>;
  onPutAttachment: (id: string, bytes: Uint8Array) => Promise<void>;
  onNotify: (msg: string) => void;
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

export function ImportView({
  doc,
  onUpdateDoc,
  onPutAttachment,
  onNotify,
}: ImportViewProps) {
  const [mode, setMode] = useState<ImportMode>('memo');
  const [dragOver, setDragOver] = useState(false);
  const [progress, setProgress] = useState<{ label: string; percent: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rawFileBytes, setRawFileBytes] = useState<Uint8Array | null>(null);
  const [rawFileMime, setRawFileMime] = useState<string>('');
  const [parsed, setParsed] = useState<ParsedMemoResult | null>(null);
  const [activePageIdx, setActivePageIdx] = useState(0);
  const [visualRotation, setVisualRotation] = useState(0);
  const [attachScan, setAttachScan] = useState(true);

  // УПД Receipt state
  const [updNumber, setUpdNumber] = useState('');
  const [updDate, setUpdDate] = useState('');
  const [updSeller, setUpdSeller] = useState('');
  const [updBasis, setUpdBasis] = useState('');
  const [updRows, setUpdRows] = useState<UpdRowState[]>([]);

  // Invoice (Счёт на оплату) state
  const [invNumber, setInvNumber] = useState('');
  const [invDate, setInvDate] = useState('');
  const [invSeller, setInvSeller] = useState('');
  const [invTotal, setInvTotal] = useState<string>('');
  const [invMarkPaid, setInvMarkPaid] = useState(false);
  const [invRows, setInvRows] = useState<InvoiceRowState[]>([]);

  const memoMap = useMemo(() => new Map(doc.memos.map((m) => [m.id, m])), [doc.memos]);
  const openItems = useMemo(
    () =>
      doc.items.filter(
        (it) => it.status !== 'received' && it.status !== 'in_stock' && it.status !== 'cancelled',
      ),
    [doc.items],
  );

  const hydrateUpdFromParsed = (res: ParsedMemoResult) => {
    const combinedText = res.pages.map((p) => p.rawText).join('\n');
    const hdr = extractUpdHeader(combinedText);
    const items = parseUpdItemsFromText(combinedText);
    setUpdNumber(hdr.updNumber);
    setUpdDate(hdr.updDate ?? todayIsoDate());
    setUpdSeller(hdr.sellerName);
    setUpdBasis(hdr.basis ?? '');
    setUpdRows(
      items.map((it) => {
        const candidates = matchUpdItemToVault(it, hdr.sellerName, doc, hdr.basis);
        const best = candidates[0];
        return {
          ...it,
          candidates,
          matchedItemId: best && best.score >= 0.28 ? best.item.id : '',
        };
      }),
    );
  };

  const hydrateInvoiceFromParsed = (res: ParsedMemoResult) => {
    const combinedText = res.pages.map((p) => p.rawText).join('\n');
    const hdr = extractInvoiceHeader(combinedText);
    const items = parseInvoiceItemsFromText(combinedText);
    setInvNumber(hdr.invoiceNumber);
    setInvDate(hdr.invoiceDate ?? todayIsoDate());
    setInvSeller(hdr.sellerName);
    const computedSum = items.reduce((acc, it) => acc + (it.totalAmount ?? 0), 0);
    const total = hdr.totalSum ?? (computedSum > 0 ? Math.round(computedSum * 100) / 100 : undefined);
    setInvTotal(total !== undefined ? String(total) : '');
    setInvRows(
      items.map((it) => {
        const candidates = matchInvoiceItemToVault(it, hdr.sellerName, doc, hdr.invoiceNumber);
        const best = candidates[0];
        return {
          ...it,
          candidates,
          matchedItemId: best && best.score >= 0.28 ? best.item.id : '',
        };
      }),
    );
  };

  const rematchUpdRows = () => {
    setUpdRows((prev) =>
      prev.map((row) => {
        const candidates = matchUpdItemToVault(row, updSeller, doc, updBasis);
        const best = candidates[0];
        return {
          ...row,
          candidates,
          matchedItemId: best && best.score >= 0.28 ? best.item.id : row.matchedItemId,
        };
      }),
    );
  };

  const rematchInvoiceRows = () => {
    setInvRows((prev) =>
      prev.map((row) => {
        const candidates = matchInvoiceItemToVault(row, invSeller, doc, invNumber);
        const best = candidates[0];
        return {
          ...row,
          candidates,
          matchedItemId: best && best.score >= 0.28 ? best.item.id : row.matchedItemId,
        };
      }),
    );
  };

  const handleFile = async (file: File) => {
    setError(null);
    setParsed(null);
    const bytes = new Uint8Array(await file.arrayBuffer());
    const lower = file.name.toLowerCase();

    try {
      if (lower.endsWith('.xlsx') || lower.endsWith('.xls')) {
        setProgress({ label: 'Чтение книги Excel локально...', percent: 40 });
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
          { immediate: true },
        );
        setProgress(null);
        onNotify(
          `Импорт завершён: ${stats.memosCount} СЗ, ${stats.activeItemsCount} к заказу, ${stats.orderedItemsCount} заказано, ${stats.journalOnlyCount} из Журнала`,
        );
        return;
      }

      setRawFileBytes(bytes);
      setRawFileMime(
        file.type ||
          (lower.endsWith('.pdf')
            ? 'application/pdf'
            : 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'),
      );

      if (lower.endsWith('.docx')) {
        setProgress({ label: 'Локальный разбор DOCX...', percent: 50 });
        const result = await parseDocxMemo(bytes, file.name);
        setParsed(result);
        setMode('memo');
        setActivePageIdx(0);
        setVisualRotation(0);
        setProgress(null);
        return;
      }

      if (lower.endsWith('.pdf')) {
        const result = await parsePdfMemo(bytes, file.name, {
          enableOcr: true,
          onProgress: (label, percent) => setProgress({ label, percent }),
        });
        setParsed(result);
        setActivePageIdx(0);
        setVisualRotation(0);
        setProgress(null);

        const combinedText = result.pages.map((p) => p.rawText).join('\n');
        if (mode === 'upd' || isLikelyUpdText(combinedText)) {
          setMode('upd');
          hydrateUpdFromParsed(result);
        } else if (mode === 'invoice' || isLikelyInvoiceText(combinedText)) {
          setMode('invoice');
          hydrateInvoiceFromParsed(result);
        }
        return;
      }

      throw new Error('Поддерживаются форматы .pdf, .docx и .xlsx.');
    } catch (err) {
      setProgress(null);
      setError(err instanceof Error ? err.message : 'Ошибка разбора файла.');
    }
  };

  const onDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setDragOver(false);
    const f = e.dataTransfer.files?.[0];
    if (f) void handleFile(f);
  };

  const reRunPdfOcrRotated = async (deltaDeg: number) => {
    if (!rawFileBytes || !parsed || !parsed.fileName.toLowerCase().endsWith('.pdf')) return;
    const nextRot = (visualRotation + deltaDeg) % 360;
    setVisualRotation(nextRot);
    try {
      const res = await parsePdfMemo(rawFileBytes, parsed.fileName, {
        enableOcr: true,
        forceRotation: nextRot,
        onProgress: (label, percent) => setProgress({ label, percent }),
      });
      setParsed(res);
      if (mode === 'upd') {
        hydrateUpdFromParsed(res);
      } else if (mode === 'invoice') {
        hydrateInvoiceFromParsed(res);
      }
      setProgress(null);
    } catch (err) {
      setProgress(null);
      setError(err instanceof Error ? err.message : 'Ошибка повторного OCR');
    }
  };

  const switchMode = (next: ImportMode) => {
    setMode(next);
    if (next === 'upd' && parsed && updRows.length === 0) {
      hydrateUpdFromParsed(parsed);
    } else if (next === 'invoice' && parsed && invRows.length === 0) {
      hydrateInvoiceFromParsed(parsed);
    }
  };

  const updateItem = (idx: number, patch: Partial<ParsedMemoItem>) => {
    setParsed((prev) => {
      if (!prev) return prev;
      const items = prev.items.map((it, i) => (i === idx ? { ...it, ...patch } : it));
      return { ...prev, items };
    });
  };

  const updateUpdRow = (idx: number, patch: Partial<UpdRowState>) => {
    setUpdRows((prev) => prev.map((r, i) => (i === idx ? { ...r, ...patch } : r)));
  };

  const updateInvRow = (idx: number, patch: Partial<InvoiceRowState>) => {
    setInvRows((prev) => prev.map((r, i) => (i === idx ? { ...r, ...patch } : r)));
  };

  const saveParsedMemo = async () => {
    if (!parsed) return;
    if (parsed.items.length === 0) {
      setError('Добавьте хотя бы одну позицию перед сохранением.');
      return;
    }
    const now = new Date().toISOString();
    const memoId = makeId('memo');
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
        const memo = {
          id: memoId,
          number: parsed.memoNumber.trim() || 'б/н',
          date: parsed.memoDate || todayIsoDate(),
          incomingNo: parsed.incomingNo,
          department: parsed.department.trim(),
          author: parsed.author,
          attachment: attachmentRef,
          createdAt: now,
          updatedAt: now,
        };
        const newItems: LineItem[] = parsed.items.map((pi) => {
          const match = matchSupplierForItem(pi.name, prev.rules);
          return {
            id: makeId('item'),
            memoId,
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
        });
        return {
          ...prev,
          memos: [...prev.memos, memo],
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
    setParsed(null);
    setRawFileBytes(null);
  };

  const applyUpdReceipt = async () => {
    const linked = updRows.filter((r) => r.matchedItemId);
    if (linked.length === 0) {
      setError('Привяжите хотя бы одну строку УПД к заявке из базы.');
      return;
    }

    const ruDate = formatRuDate(updDate || todayIsoDate());
    const updLabel = `УПД № ${updNumber.trim() || 'б/н'} от ${ruDate}`;
    const byItemId = new Map<string, { qty: number; amount: number; count: number }>();
    for (const row of linked) {
      const cur = byItemId.get(row.matchedItemId) ?? { qty: 0, amount: 0, count: 0 };
      cur.qty += row.qty > 0 ? row.qty : 0;
      cur.amount += row.totalAmount ?? 0;
      cur.count += 1;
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
          const nextReceived = (it.receivedQty ?? 0) + rec.qty;
          const isFull = nextReceived >= it.qty;
          if (isFull) closedCount += 1;
          else partialCount += 1;

          const existingUpd = it.updNo ? `${it.updNo}; ${updLabel}` : updLabel;
          const basisIsSpec = /спецификация/i.test(updBasis);
          const basisIsInvoice = /сч[её]т/i.test(updBasis);
          return {
            ...it,
            receivedQty: Math.round(nextReceived * 1000) / 1000,
            status: isFull ? 'received' : 'partial_received',
            receivedDate: updDate || todayIsoDate(),
            updNo: existingUpd,
            totalAmount: rec.amount > 0 ? Math.round(((it.totalAmount ?? 0) + rec.amount) * 100) / 100 : it.totalAmount,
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
    setParsed(null);
    setRawFileBytes(null);
    setUpdRows([]);
  };

  const applyInvoice = async () => {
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

    const byItemId = new Map<string, { unitPrice?: number; totalAmount: number; qty: number }>();
    for (const row of linked) {
      const cur = byItemId.get(row.matchedItemId) ?? { totalAmount: 0, qty: 0 };
      const rowTotal =
        row.totalAmount !== undefined
          ? row.totalAmount
          : row.unitPrice !== undefined
            ? Math.round(row.unitPrice * row.qty * 100) / 100
            : 0;
      cur.totalAmount += rowTotal;
      cur.qty += row.qty > 0 ? row.qty : 0;
      if (row.unitPrice !== undefined) cur.unitPrice = row.unitPrice;
      byItemId.set(row.matchedItemId, cur);
    }

    const now = new Date().toISOString();
    await onUpdateDoc(
      (prev) => ({
        ...prev,
        items: prev.items.map((it) => {
          const rec = byItemId.get(it.id);
          if (!rec) return it;
          const totalAmount =
            rec.totalAmount > 0 ? Math.round(rec.totalAmount * 100) / 100 : it.totalAmount;
          const unitPriceVat =
            rec.unitPrice !== undefined
              ? rec.unitPrice
              : rec.qty > 0 && rec.totalAmount > 0
                ? Math.round((rec.totalAmount / rec.qty) * 100) / 100
                : it.unitPriceVat;
          return {
            ...it,
            status: invMarkPaid ? 'paid' : 'invoiced',
            invoiceNo: invLabel,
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
    setParsed(null);
    setRawFileBytes(null);
    setInvRows([]);
    setInvMarkPaid(false);
  };

  const parsedInvSum = invRows.reduce((acc, r) => acc + (r.totalAmount ?? 0), 0);
  const invSumNum = Number(invTotal.replace(/\s+/g, '').replace(',', '.')) || parsedInvSum;
  const invExceedsLimit =
    mode === 'invoice' && invSumNum > 0 && invSumNum > doc.limits.monthlyLimitRub;

  const duplicates = parsed && mode === 'memo'
    ? detectDuplicates(parsed.memoNumber, parsed.items, doc.memos, doc.items)
    : [];

  return (
    <>
      <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div className="row-inline" style={{ justifyContent: 'space-between', flexWrap: 'wrap', gap: 10 }}>
          <div className="pill-tabs" role="tablist" aria-label="Режим импорта">
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'memo'}
              className={`pill-tab ${mode === 'memo' ? 'active' : ''}`}
              onClick={() => switchMode('memo')}
            >
              <FileUp size={14} /> Служебная записка (СЗ)
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'invoice'}
              className={`pill-tab ${mode === 'invoice' ? 'active' : ''}`}
              onClick={() => switchMode('invoice')}
            >
              <Receipt size={14} /> Счёт на оплату
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={mode === 'upd'}
              className={`pill-tab ${mode === 'upd' ? 'active' : ''}`}
              onClick={() => switchMode('upd')}
            >
              <FileCheck2 size={14} /> Приход по УПД
            </button>
          </div>
          <span className="muted" style={{ fontSize: 12 }}>
            {mode === 'upd'
              ? 'Загрузите скан или PDF УПД — позиции сами сопоставятся с открытыми заявками'
              : mode === 'invoice'
                ? 'Загрузите PDF или скан счёта — цены, суммы и статус подтянутся к заявкам'
                : 'Загрузите СЗ (PDF/DOCX) или книгу Excel (.xlsx)'}
          </span>
        </div>

        <div
          className={`dropzone ${dragOver ? 'over' : ''}`}
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={onDrop}
        >
          {mode === 'upd' ? (
            <FileCheck2 size={32} color="var(--success)" />
          ) : mode === 'invoice' ? (
            <Receipt size={32} color="var(--warn)" />
          ) : (
            <FileUp size={32} color="var(--accent)" />
          )}
          <div style={{ fontWeight: 700, fontSize: 15 }}>
            {mode === 'upd'
              ? 'Перетащите PDF или скан УПД для автоматического проведения прихода'
              : mode === 'invoice'
                ? 'Перетащите PDF или скан счёта на оплату для разбора и привязки к заявкам'
                : 'Перетащите PDF-заявку (цифровую или скан), DOCX или книгу Excel (.xlsx)'}
          </div>
          <div className="muted" style={{ fontSize: 12.5, maxWidth: 620 }}>
            100% локальная обработка в браузере (pdfjs-dist + оффлайн OCR rus+eng).
            Ни один байт файлов не отправляется в интернет.
          </div>
          <div className="toolbar" style={{ marginTop: 6 }}>
            <label className="btn btn-primary" style={{ cursor: 'pointer' }}>
              <FileUp size={15} />{' '}
              {mode === 'upd'
                ? 'Выбрать PDF УПД'
                : mode === 'invoice'
                  ? 'Выбрать PDF счёта'
                  : 'Выбрать PDF / DOCX'}
              <input
                type="file"
                accept={mode === 'upd' || mode === 'invoice' ? '.pdf' : '.pdf,.docx'}
                style={{ display: 'none' }}
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void handleFile(f);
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
                  const f = e.target.files?.[0];
                  if (f) void handleFile(f);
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

      {parsed && (
        <div className="split-view">
          <ScanViewer
            imageDataUrl={parsed.pages[activePageIdx]?.imageDataUrl}
            rawText={parsed.pages[activePageIdx]?.rawText}
            sourceType={parsed.sourceType}
            pageCount={parsed.pages.length}
            activePageIdx={activePageIdx}
            canRotate={parsed.fileName.toLowerCase().endsWith('.pdf')}
            onSelectPage={setActivePageIdx}
            onRotate={(delta) => void reRunPdfOcrRotated(delta)}
          />

          {mode === 'upd' ? (
            <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div className="card-title">
                <span>Приход по УПД</span>
                <button className="btn btn-primary btn-sm" onClick={() => void applyUpdReceipt()}>
                  <CheckCircle2 size={14} /> Провести приход
                </button>
              </div>

              <div className="grid-2" style={{ gridTemplateColumns: '1fr 1fr' }}>
                <div className="field">
                  <label className="field-label">№ УПД</label>
                  <input
                    className="input"
                    value={updNumber}
                    onChange={(e) => setUpdNumber(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label className="field-label">Дата УПД</label>
                  <input
                    className="input"
                    type="date"
                    value={updDate}
                    onChange={(e) => setUpdDate(e.target.value)}
                  />
                </div>
              </div>

              <div className="grid-2" style={{ gridTemplateColumns: '1fr 1fr' }}>
                <div className="field">
                  <label className="field-label">Продавец</label>
                  <input
                    className="input"
                    value={updSeller}
                    onChange={(e) => setUpdSeller(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label className="field-label">Основание (Счёт / Спец.)</label>
                  <input
                    className="input"
                    value={updBasis}
                    onChange={(e) => setUpdBasis(e.target.value)}
                  />
                </div>
              </div>

              {updRows.length > 0 && (() => {
                const linkedCount = updRows.filter((r) => r.matchedItemId).length;
                const matchedMemos = [
                  ...new Set(
                    updRows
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
                      <strong>Автосопоставление:</strong> привязано {linkedCount} из {updRows.length}
                      {matchedMemos.length > 0 ? ` · СЗ: ${matchedMemos.slice(0, 4).join(', ')}${matchedMemos.length > 4 ? '…' : ''}` : ''}
                    </span>
                    <button type="button" className="btn btn-sm" onClick={rematchUpdRows}>
                      <RefreshCw size={12} /> Пересопоставить
                    </button>
                  </div>
                );
              })()}

              {updRows.length === 0 && (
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
                      <th>Товар в УПД</th>
                      <th style={{ width: 68 }}>Кол-во</th>
                      <th style={{ width: 92 }}>Сумма, ₽</th>
                      <th style={{ width: 230 }}>Связать с заявкой</th>
                      <th style={{ width: 32 }} />
                    </tr>
                  </thead>
                  <tbody>
                    {updRows.map((row, idx) => (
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
                            onChange={(e) => updateUpdRow(idx, { qty: Number(e.target.value) || 0 })}
                          />
                        </td>
                        <td>
                          <input
                            className="input num"
                            type="number"
                            min="0"
                            step="any"
                            style={{ padding: '4px 6px', fontSize: 12 }}
                            value={row.totalAmount ?? ''}
                            onChange={(e) =>
                              updateUpdRow(idx, {
                                totalAmount: e.target.value === '' ? undefined : Number(e.target.value),
                              })
                            }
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
                                          ★ {Math.round(c.score * 100)}% · {c.memoNumber} · {c.item.name.slice(0, 24)}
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
                                            {m?.number ?? 'б/н'} · {it.name.slice(0, 28)}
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
                            onClick={() => setUpdRows((prev) => prev.filter((_, i) => i !== idx))}
                          >
                            <Trash2 size={13} />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <button
                className="btn btn-sm"
                style={{ alignSelf: 'flex-start' }}
                onClick={() =>
                  setUpdRows((prev) => [
                    ...prev,
                    { name: '', size: '', unit: 'шт.', qty: 1, matchedItemId: '', candidates: [] },
                  ])
                }
              >
                <Plus size={14} /> Добавить строку УПД
              </button>
            </div>
          ) : mode === 'invoice' ? (
            <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div className="card-title">
                <span>Счёт на оплату</span>
                <button className="btn btn-primary btn-sm" onClick={() => void applyInvoice()}>
                  <CheckCircle2 size={14} /> Провести счёт
                </button>
              </div>

              <div className="grid-2" style={{ gridTemplateColumns: '1fr 1fr' }}>
                <div className="field">
                  <label className="field-label">№ счёта</label>
                  <input
                    className="input"
                    value={invNumber}
                    onChange={(e) => setInvNumber(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label className="field-label">Дата счёта</label>
                  <input
                    className="input"
                    type="date"
                    value={invDate}
                    onChange={(e) => setInvDate(e.target.value)}
                  />
                </div>
              </div>

              <div className="grid-2" style={{ gridTemplateColumns: '1fr 1fr' }}>
                <div className="field">
                  <label className="field-label">Поставщик</label>
                  <input
                    className="input"
                    value={invSeller}
                    onChange={(e) => setInvSeller(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label className="field-label">Итого по счёту, ₽</label>
                  <input
                    className="input num"
                    type="number"
                    min="0"
                    step="any"
                    value={invTotal}
                    onChange={(e) => setInvTotal(e.target.value)}
                  />
                </div>
              </div>

              {invExceedsLimit && (
                <div className="alert alert-warn" style={{ fontSize: 12.2 }}>
                  <AlertTriangle size={15} style={{ flexShrink: 0 }} />
                  <span>
                    Сумма счёта ({invSumNum.toLocaleString('ru-RU')} ₽) превышает месячный лимит (
                    {doc.limits.monthlyLimitRub.toLocaleString('ru-RU')} ₽). Проверьте в разделе
                    «Лимит и спец.».
                  </span>
                </div>
              )}

              <label className="row-inline" style={{ fontSize: 12.5 }}>
                <input
                  type="checkbox"
                  checked={invMarkPaid}
                  onChange={(e) => setInvMarkPaid(e.target.checked)}
                />
                <span>Сразу отметить оплаченным</span>
              </label>

              {invRows.length > 0 && (() => {
                const linkedCount = invRows.filter((r) => r.matchedItemId).length;
                const matchedMemos = [
                  ...new Set(
                    invRows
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
                      <strong>Автосопоставление:</strong> привязано {linkedCount} из {invRows.length}
                      {matchedMemos.length > 0 ? ` · СЗ: ${matchedMemos.slice(0, 4).join(', ')}${matchedMemos.length > 4 ? '…' : ''}` : ''}
                    </span>
                    <button type="button" className="btn btn-sm" onClick={rematchInvoiceRows}>
                      <RefreshCw size={12} /> Пересопоставить
                    </button>
                  </div>
                );
              })()}

              {invRows.length === 0 && (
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
                      <th>Товар в счёте</th>
                      <th style={{ width: 64 }}>Кол-во</th>
                      <th style={{ width: 82 }}>Цена, ₽</th>
                      <th style={{ width: 88 }}>Сумма, ₽</th>
                      <th style={{ width: 220 }}>Связать с заявкой</th>
                      <th style={{ width: 32 }} />
                    </tr>
                  </thead>
                  <tbody>
                    {invRows.map((row, idx) => (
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
                              updateInvRow(idx, {
                                qty: nextQty,
                                totalAmount:
                                  row.unitPrice !== undefined
                                    ? Math.round(row.unitPrice * nextQty * 100) / 100
                                    : row.totalAmount,
                              });
                            }}
                          />
                        </td>
                        <td>
                          <input
                            className="input num"
                            type="number"
                            min="0"
                            step="any"
                            style={{ padding: '4px 6px', fontSize: 12 }}
                            value={row.unitPrice ?? ''}
                            onChange={(e) => {
                              const nextPrice =
                                e.target.value === '' ? undefined : Number(e.target.value);
                              updateInvRow(idx, {
                                unitPrice: nextPrice,
                                totalAmount:
                                  nextPrice !== undefined
                                    ? Math.round(nextPrice * row.qty * 100) / 100
                                    : row.totalAmount,
                              });
                            }}
                          />
                        </td>
                        <td>
                          <input
                            className="input num"
                            type="number"
                            min="0"
                            step="any"
                            style={{ padding: '4px 6px', fontSize: 12 }}
                            value={row.totalAmount ?? ''}
                            onChange={(e) =>
                              updateInvRow(idx, {
                                totalAmount:
                                  e.target.value === '' ? undefined : Number(e.target.value),
                              })
                            }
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
                                          ★ {Math.round(c.score * 100)}% · {c.memoNumber} · {c.item.name.slice(0, 24)}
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
                                            {m?.number ?? 'б/н'} · {it.name.slice(0, 28)}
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
                            onClick={() => setInvRows((prev) => prev.filter((_, i) => i !== idx))}
                          >
                            <Trash2 size={13} />
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <button
                className="btn btn-sm"
                style={{ alignSelf: 'flex-start' }}
                onClick={() =>
                  setInvRows((prev) => [
                    ...prev,
                    { name: '', size: '', unit: 'шт.', qty: 1, matchedItemId: '', candidates: [] },
                  ])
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

              {parsed.anomalies.map((a, i) => (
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

              <div className="grid-2" style={{ gridTemplateColumns: '1fr 1fr 1fr' }}>
                <div className="field">
                  <label className="field-label">Номер СЗ</label>
                  <input
                    className="input"
                    value={parsed.memoNumber}
                    onChange={(e) => setParsed({ ...parsed, memoNumber: e.target.value })}
                  />
                </div>
                <div className="field">
                  <label className="field-label">Дата</label>
                  <input
                    className="input"
                    type="date"
                    value={parsed.memoDate ?? ''}
                    onChange={(e) => setParsed({ ...parsed, memoDate: e.target.value })}
                  />
                </div>
                <div className="field">
                  <label className="field-label">Подразделение</label>
                  <input
                    className="input"
                    value={parsed.department}
                    onChange={(e) => setParsed({ ...parsed, department: e.target.value })}
                  />
                </div>
              </div>

              <label className="row-inline" style={{ fontSize: 12.5 }}>
                <input
                  type="checkbox"
                  checked={attachScan}
                  onChange={(e) => setAttachScan(e.target.checked)}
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
                    {parsed.items.map((it, idx) => {
                      const match = matchSupplierForItem(it.name, doc.rules);
                      const supName = match.autoSupplierId
                        ? doc.suppliers.find((s) => s.id === match.autoSupplierId)?.name ?? ''
                        : '? не найдено';
                      return (
                        <tr key={idx}>
                          <td>
                            <input
                              className="input"
                              style={{ padding: '4px 6px' }}
                              value={it.name}
                              onChange={(e) => updateItem(idx, { name: e.target.value })}
                            />
                          </td>
                          <td>
                            <input
                              className="input"
                              style={{ padding: '4px 6px' }}
                              value={it.size ?? ''}
                              onChange={(e) => updateItem(idx, { size: e.target.value })}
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
                              onChange={(e) => updateItem(idx, { qty: Number(e.target.value) || 1 })}
                            />
                          </td>
                          <td>
                            <select
                              className="select"
                              style={{ padding: '4px 6px' }}
                              value={it.unit}
                              onChange={(e) => updateItem(idx, { unit: e.target.value })}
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
                                setParsed({
                                  ...parsed,
                                  items: parsed.items.filter((_, i) => i !== idx),
                                })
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
                  setParsed({
                    ...parsed,
                    items: [
                      ...parsed.items,
                      { name: '', size: '', qty: 1, unit: 'шт.', confidence: 100 },
                    ],
                  })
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
