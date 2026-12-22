import React, { useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  FileSpreadsheet,
  FileUp,
  Plus,
  RotateCw,
  Trash2,
} from 'lucide-react';
import { sha256Hex } from '../core/crypto/encoding';
import {
  makeId,
  todayIsoDate,
  UNIT_OPTIONS,
  type AttachmentRef,
  type LineItem,
  type VaultDocument,
} from '../core/domain/schema';
import { detectDuplicates, matchSupplierForItem } from '../core/matching/matcher';
import { parseDocxMemo } from '../core/parsers/docxParser';
import { type ParsedMemoItem, type ParsedMemoResult } from '../core/parsers/memoHeuristics';
import { parsePdfMemo } from '../core/parsers/pdfParser';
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

export function ImportView({
  doc,
  onUpdateDoc,
  onPutAttachment,
  onNotify,
}: ImportViewProps) {
  const [dragOver, setDragOver] = useState(false);
  const [progress, setProgress] = useState<{ label: string; percent: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [rawFileBytes, setRawFileBytes] = useState<Uint8Array | null>(null);
  const [rawFileMime, setRawFileMime] = useState<string>('');
  const [parsed, setParsed] = useState<ParsedMemoResult | null>(null);
  const [activePageIdx, setActivePageIdx] = useState(0);
  const [visualRotation, setVisualRotation] = useState(0);
  const [attachScan, setAttachScan] = useState(true);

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

  const reRunPdfOcrRotated = async () => {
    if (!rawFileBytes || !parsed || !parsed.fileName.toLowerCase().endsWith('.pdf')) return;
    const nextRot = (visualRotation + 90) % 360;
    setVisualRotation(nextRot);
    try {
      const res = await parsePdfMemo(rawFileBytes, parsed.fileName, {
        enableOcr: true,
        forceRotation: nextRot,
        onProgress: (label, percent) => setProgress({ label, percent }),
      });
      setParsed(res);
      setProgress(null);
    } catch (err) {
      setProgress(null);
      setError(err instanceof Error ? err.message : 'Ошибка повторного OCR');
    }
  };

  const updateItem = (idx: number, patch: Partial<ParsedMemoItem>) => {
    setParsed((prev) => {
      if (!prev) return prev;
      const items = prev.items.map((it, i) => (i === idx ? { ...it, ...patch } : it));
      return { ...prev, items };
    });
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

    onNotify(`СЗ ${parsed.memoNumber} (${parsed.items.length} поз.) сохранена и зашифрована`);
    setParsed(null);
    setRawFileBytes(null);
  };

  const duplicates = parsed
    ? detectDuplicates(parsed.memoNumber, parsed.items, doc.memos, doc.items)
    : [];

  return (
    <>
      <div className="card">
        <div
          className={`dropzone ${dragOver ? 'over' : ''}`}
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={onDrop}
        >
          <FileUp size={32} color="var(--accent)" />
          <div style={{ fontWeight: 700, fontSize: 15 }}>
            Перетащите PDF-заявку (цифровую или скан), DOCX или книгу Excel (.xlsx)
          </div>
          <div className="muted" style={{ fontSize: 12.5, maxWidth: 620 }}>
            100% локальная обработка в браузере (pdfjs-dist + локальный WASM OCR rus+eng + fflate).
            Ни один байт файлов не отправляется в интернет.
          </div>
          <div className="toolbar" style={{ marginTop: 6 }}>
            <label className="btn btn-primary" style={{ cursor: 'pointer' }}>
              <FileUp size={15} /> Выбрать PDF / DOCX
              <input
                type="file"
                accept=".pdf,.docx"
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
          <div style={{ marginTop: 14, display: 'flex', flexDirection: 'column', gap: 6 }}>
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
          <div className="alert alert-danger" style={{ marginTop: 12 }}>
            <AlertTriangle size={16} style={{ flexShrink: 0 }} />
            <span>{error}</span>
          </div>
        )}
      </div>

      {parsed && (
        <div className="split-view">
          <div className="scan-pane">
            <div className="toolbar" style={{ justifyContent: 'space-between', marginBottom: 10 }}>
              <div className="row-inline">
                <span className="badge badge-info">{parsed.sourceType}</span>
                {parsed.pages.length > 1 &&
                  parsed.pages.map((p, idx) => (
                    <button
                      key={p.pageNumber}
                      className={`btn btn-sm ${idx === activePageIdx ? 'btn-primary' : ''}`}
                      onClick={() => setActivePageIdx(idx)}
                    >
                      Стр. {p.pageNumber}
                    </button>
                  ))}
              </div>
              {parsed.fileName.toLowerCase().endsWith('.pdf') && (
                <button className="btn btn-sm" onClick={() => void reRunPdfOcrRotated()}>
                  <RotateCw size={13} /> Повернуть +90° и OCR
                </button>
              )}
            </div>

            {parsed.pages[activePageIdx]?.imageDataUrl ? (
              <img
                src={parsed.pages[activePageIdx].imageDataUrl}
                alt={`Страница ${activePageIdx + 1}`}
              />
            ) : (
              <pre
                className="mono"
                style={{
                  textAlign: 'left',
                  whiteSpace: 'pre-wrap',
                  background: 'var(--bg-surface)',
                  padding: 12,
                  borderRadius: 6,
                }}
              >
                {parsed.pages[activePageIdx]?.rawText || 'Нет предпросмотра'}
              </pre>
            )}
          </div>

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
        </div>
      )}
    </>
  );
}
