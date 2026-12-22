import React, { useMemo, useState } from 'react';
import { BookPlus, CheckSquare, FileSpreadsheet, FileText, FileUp, Plus, Search, Trash2 } from 'lucide-react';
import {
  formatRuDate,
  ITEM_STATUSES,
  makeId,
  STATUS_META,
  todayIsoDate,
  UNIT_OPTIONS,
  type ItemStatus,
  type LineItem,
  type RequestMemo,
  type VaultDocument,
} from '../core/domain/schema';
import { matchSupplierForItem } from '../core/matching/matcher';
import { importWorkbookXlsx } from '../core/parsers/xlsxImporter';

interface RequestsViewProps {
  doc: VaultDocument;
  onUpdateDoc: (
    updater: (prev: VaultDocument) => VaultDocument,
    audit?: { action: string; entityType: string; entityId: string; summary: string },
  ) => Promise<void>;
  onNotify: (msg: string) => void;
  onGetAttachment: (id: string) => Promise<Uint8Array | null>;
  onNavigate?: (tab: string) => void;
}

export function RequestsView({
  doc,
  onUpdateDoc,
  onNotify,
  onGetAttachment,
  onNavigate,
}: RequestsViewProps) {
  const [search, setSearch] = useState('');
  const [statusFilter, setStatusFilter] = useState<string>('active_all');
  const [supplierFilter, setSupplierFilter] = useState<string>('all');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkStatus, setBulkStatus] = useState<ItemStatus>('requested');
  const [showAdd, setShowAdd] = useState(false);
  const [importingXlsx, setImportingXlsx] = useState(false);

  const handleQuickXlsxImport = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    setImportingXlsx(true);
    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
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
      );
      onNotify(
        `База загружена: ${stats.memosCount} СЗ, ${stats.activeItemsCount} к заказу, ${stats.orderedItemsCount} заказано`,
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Не удалось импортировать Excel.');
    } finally {
      setImportingXlsx(false);
    }
  };

  // New memo / item modal state
  const [newMemoNo, setNewMemoNo] = useState('');
  const [newMemoDate, setNewMemoDate] = useState(todayIsoDate());
  const [newDept, setNewDept] = useState('');
  const [newRecipient, setNewRecipient] = useState('');
  const [newName, setNewName] = useState('');
  const [newSize, setNewSize] = useState('');
  const [newQty, setNewQty] = useState('1');
  const [newUnit, setNewUnit] = useState<string>('шт.');
  const [newNote, setNewNote] = useState('');
  const [newCheckStock, setNewCheckStock] = useState(false);

  const memoMap = useMemo(() => new Map(doc.memos.map((m) => [m.id, m])), [doc.memos]);
  const supMap = useMemo(() => new Map(doc.suppliers.map((s) => [s.id, s])), [doc.suppliers]);

  const enriched = useMemo(() => {
    return doc.items.map((it) => {
      const memo = memoMap.get(it.memoId);
      const match = matchSupplierForItem(it.name, doc.rules, it.overrideSupplierId, it.supplierId);
      const supplier = match.effectiveSupplierId ? supMap.get(match.effectiveSupplierId) : undefined;
      return { it, memo, match, supplier };
    });
  }, [doc.items, doc.rules, memoMap, supMap]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return enriched.filter(({ it, memo, match, supplier }) => {
      if (statusFilter === 'active_all') {
        if (it.status === 'received' || it.status === 'in_stock' || it.status === 'cancelled') return false;
      } else if (statusFilter === 'unmatched') {
        if (!match.isUnmatched) return false;
      } else if (statusFilter !== 'all' && it.status !== statusFilter) {
        return false;
      }
      if (supplierFilter !== 'all') {
        if (supplierFilter === '__none__' && match.effectiveSupplierId) return false;
        if (supplierFilter !== '__none__' && match.effectiveSupplierId !== supplierFilter) return false;
      }
      if (q) {
        const hay = [
          memo?.number,
          memo?.department,
          it.name,
          it.size,
          it.recipient,
          supplier?.name,
          it.note,
          it.invoiceNo,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [enriched, search, statusFilter, supplierFilter]);

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (selectedIds.size === filtered.length) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(filtered.map((f) => f.it.id)));
    }
  };

  const applyBulkStatus = async () => {
    if (selectedIds.size === 0) return;
    const count = selectedIds.size;
    await onUpdateDoc(
      (prev) => ({
        ...prev,
        items: prev.items.map((it) =>
          selectedIds.has(it.id)
            ? {
                ...it,
                status: bulkStatus,
                requestedDate: bulkStatus === 'requested' && !it.requestedDate ? todayIsoDate() : it.requestedDate,
                updatedAt: new Date().toISOString(),
              }
            : it,
        ),
      }),
      {
        action: 'BULK_STATUS_UPDATE',
        entityType: 'line_item',
        entityId: `batch:${count}`,
        summary: `Статус «${STATUS_META[bulkStatus].label}» применён к ${count} поз.`,
      },
    );
    setSelectedIds(new Set());
    onNotify(`Обновлён статус для ${count} поз.`);
  };

  const handleRowStatus = async (itemId: string, nextStatus: ItemStatus) => {
    await onUpdateDoc(
      (prev) => ({
        ...prev,
        items: prev.items.map((it) =>
          it.id === itemId
            ? {
                ...it,
                status: nextStatus,
                requestedDate: nextStatus === 'requested' && !it.requestedDate ? todayIsoDate() : it.requestedDate,
                updatedAt: new Date().toISOString(),
              }
            : it,
        ),
      }),
      {
        action: 'ITEM_STATUS_CHANGE',
        entityType: 'line_item',
        entityId: itemId,
        summary: `Статус изменён на «${STATUS_META[nextStatus].label}»`,
      },
    );
  };

  const handleOverrideSupplier = async (itemId: string, supplierId: string) => {
    await onUpdateDoc(
      (prev) => ({
        ...prev,
        items: prev.items.map((it) =>
          it.id === itemId
            ? {
                ...it,
                overrideSupplierId: supplierId || undefined,
                supplierId: supplierId || undefined,
                updatedAt: new Date().toISOString(),
              }
            : it,
        ),
      }),
      {
        action: 'ITEM_SUPPLIER_OVERRIDE',
        entityType: 'line_item',
        entityId: itemId,
        summary: `Поставщик назначен вручную (${supMap.get(supplierId)?.name ?? 'авто'})`,
      },
    );
  };

  const handleSaveRuleFromItem = async (itemName: string, supplierId?: string) => {
    if (!supplierId) return;
    const suggested = itemName.toLowerCase().trim().slice(0, 32);
    await onUpdateDoc(
      (prev) => ({
        ...prev,
        rules: [
          ...prev.rules,
          {
            id: makeId('rule'),
            keyword: suggested,
            group: 'Авто-правило',
            primarySupplierId: supplierId,
            hint: 'Добавлено из реестра заявок',
          },
        ],
      }),
      {
        action: 'RULE_CREATED',
        entityType: 'rule',
        entityId: suggested,
        summary: `Добавлено правило «${suggested}» → ${supMap.get(supplierId)?.name ?? ''}`,
      },
    );
    onNotify(`Правило «${suggested}» сохранено в Справочник`);
  };

  const handleDeleteItem = async (it: LineItem) => {
    await onUpdateDoc(
      (prev) => ({
        ...prev,
        items: prev.items.filter((x) => x.id !== it.id),
      }),
      {
        action: 'ITEM_DELETED',
        entityType: 'line_item',
        entityId: it.id,
        summary: `Удалена позиция «${it.name}» (${it.qty} ${it.unit})`,
      },
    );
    onNotify('Позиция удалена');
  };

  const handleOpenAttachment = async (memo: RequestMemo) => {
    if (!memo.attachment) return;
    const bytes = await onGetAttachment(memo.attachment.id);
    if (!bytes) {
      onNotify('Вложение не найдено в локальном хранилище.');
      return;
    }
    const blob = new Blob([bytes as unknown as BlobPart], { type: memo.attachment.mimeType });
    const url = URL.createObjectURL(blob);
    window.open(url, '_blank', 'noopener,noreferrer');
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  };

  const handleAddItem = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newName.trim() || !newMemoNo.trim()) return;
    const now = new Date().toISOString();
    const qtyNum = Number(newQty.replace(',', '.')) || 1;
    await onUpdateDoc(
      (prev) => {
        let memo = prev.memos.find(
          (m) => m.number.trim().toLowerCase() === newMemoNo.trim().toLowerCase(),
        );
        const memos = [...prev.memos];
        if (!memo) {
          memo = {
            id: makeId('memo'),
            number: newMemoNo.trim(),
            date: newMemoDate || undefined,
            department: newDept.trim(),
            createdAt: now,
            updatedAt: now,
          };
          memos.push(memo);
        }
        const item: LineItem = {
          id: makeId('item'),
          memoId: memo.id,
          status: 'to_order',
          recipient: newRecipient.trim() || undefined,
          name: newName.trim(),
          size: newSize.trim() || undefined,
          qty: qtyNum,
          unit: newUnit,
          note: newNote.trim() || undefined,
          checkStock: newCheckStock,
          createdAt: now,
          updatedAt: now,
        };
        return { ...prev, memos, items: [item, ...prev.items] };
      },
      {
        action: 'ITEM_CREATED',
        entityType: 'line_item',
        entityId: newMemoNo.trim(),
        summary: `Добавлена позиция «${newName.trim()}» (${qtyNum} ${newUnit}) в СЗ ${newMemoNo.trim()}`,
      },
    );
    setNewName('');
    setNewSize('');
    setNewQty('1');
    setNewRecipient('');
    setNewNote('');
    setNewCheckStock(false);
    setShowAdd(false);
    onNotify('Позиция добавлена и зашифрована');
  };

  return (
    <>
      {doc.items.length === 0 && (
        <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <h3 className="card-title">Пока нет заявок</h3>
          <p className="muted" style={{ margin: 0 }}>
            Загрузите таблицу Excel (<code>.xlsx</code>) или первую служебную записку PDF / DOCX,
            либо добавьте заявку вручную.
          </p>
          <div className="toolbar">
            <label className="btn btn-primary" style={{ cursor: 'pointer' }}>
              <FileSpreadsheet size={15} />
              {importingXlsx ? 'Импорт Excel...' : 'Загрузить таблицу Excel (.xlsx)'}
              <input
                type="file"
                accept=".xlsx,.xls"
                disabled={importingXlsx}
                onChange={(e) => void handleQuickXlsxImport(e)}
                style={{ display: 'none' }}
              />
            </label>
            {onNavigate && (
              <button className="btn" onClick={() => onNavigate('import')}>
                <FileUp size={15} /> Импорт PDF / DOCX
              </button>
            )}
            <button className="btn" onClick={() => setShowAdd(true)}>
              <Plus size={15} /> Добавить вручную
            </button>
          </div>
        </div>
      )}

      <div className="card">
        <div className="toolbar" style={{ justifyContent: 'space-between' }}>
          <div className="toolbar" style={{ flex: 1, minWidth: 260 }}>
            <div style={{ position: 'relative', flex: 1, minWidth: 220, maxWidth: 360 }}>
              <Search
                size={15}
                style={{ position: 'absolute', left: 10, top: 9, color: 'var(--text-muted)' }}
              />
              <input
                className="input"
                style={{ paddingLeft: 32 }}
                placeholder="Поиск: № СЗ, позиция, ФИО, цех, поставщик..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
            <select
              className="select"
              style={{ width: 200 }}
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value)}
            >
              <option value="active_all">Активные (кроме закрытых)</option>
              <option value="all">Все статусы</option>
              <option value="unmatched">? Без поставщика</option>
              {ITEM_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {STATUS_META[s].label}
                </option>
              ))}
            </select>
            <select
              className="select"
              style={{ width: 210 }}
              value={supplierFilter}
              onChange={(e) => setSupplierFilter(e.target.value)}
            >
              <option value="all">Все поставщики</option>
              <option value="__none__">? Не определён</option>
              {doc.suppliers.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </div>
          <button className="btn btn-primary" onClick={() => setShowAdd(true)}>
            <Plus size={15} /> Новая позиция
          </button>
        </div>

        {selectedIds.size > 0 && (
          <div className="alert alert-info" style={{ marginTop: 10, alignItems: 'center' }}>
            <CheckSquare size={16} />
            <span>Выбрано: {selectedIds.size}</span>
            <select
              className="select"
              style={{ width: 220, marginLeft: 'auto' }}
              value={bulkStatus}
              onChange={(e) => setBulkStatus(e.target.value as ItemStatus)}
            >
              {ITEM_STATUSES.map((s) => (
                <option key={s} value={s}>
                  {STATUS_META[s].label}
                </option>
              ))}
            </select>
            <button className="btn btn-sm btn-primary" onClick={() => void applyBulkStatus()}>
              Применить статус
            </button>
          </div>
        )}
      </div>

      <div className="card" style={{ padding: 0 }}>
        <div className="table-wrap" style={{ border: 0 }}>
          <table className="table">
            <thead>
              <tr>
                <th style={{ width: 32 }}>
                  <input
                    type="checkbox"
                    checked={filtered.length > 0 && selectedIds.size === filtered.length}
                    onChange={toggleSelectAll}
                  />
                </th>
                <th>Статус</th>
                <th>СЗ / Подразделение</th>
                <th>Наименование / Для кого</th>
                <th>Размер</th>
                <th style={{ textAlign: 'right' }}>Кол-во</th>
                <th>Поставщик</th>
                <th>Примечание</th>
                <th style={{ width: 70 }} />
              </tr>
            </thead>
            <tbody>
              {filtered.length === 0 ? (
                <tr>
                  <td colSpan={9} className="muted" style={{ textAlign: 'center', padding: 28 }}>
                    По текущему фильтру позиций не найдено.
                  </td>
                </tr>
              ) : (
                filtered.map(({ it, memo, match }) => {
                  const isOrdered = it.status === 'requested' || it.status === 'invoiced' || it.status === 'paid';
                  const rowCls = match.isUnmatched ? 'row-warn' : isOrdered ? 'row-ordered' : '';
                  return (
                    <tr key={it.id} className={rowCls}>
                      <td>
                        <input
                          type="checkbox"
                          checked={selectedIds.has(it.id)}
                          onChange={() => toggleSelect(it.id)}
                        />
                      </td>
                      <td style={{ minWidth: 165 }}>
                        <select
                          className="select"
                          style={{ padding: '4px 6px', fontSize: 12 }}
                          value={it.status}
                          onChange={(e) => void handleRowStatus(it.id, e.target.value as ItemStatus)}
                        >
                          {ITEM_STATUSES.map((s) => (
                            <option key={s} value={s}>
                              {STATUS_META[s].label}
                            </option>
                          ))}
                        </select>
                      </td>
                      <td style={{ minWidth: 150 }}>
                        <div className="row-inline" style={{ gap: 4 }}>
                          <strong>{memo?.number ?? 'б/н'}</strong>
                          {memo?.attachment && (
                            <button
                              className="btn btn-sm"
                              title="Открыть прикреплённый зашифрованный скан"
                              style={{ padding: '1px 5px' }}
                              onClick={() => void handleOpenAttachment(memo)}
                            >
                              <FileText size={12} />
                            </button>
                          )}
                        </div>
                        <div className="muted" style={{ fontSize: 11.5 }}>
                          {formatRuDate(memo?.date)} {memo?.department ? `· ${memo.department}` : ''}
                        </div>
                      </td>
                      <td style={{ minWidth: 220 }}>
                        <div>{it.name}</div>
                        {it.recipient && (
                          <div className="muted pii" style={{ fontSize: 11.5 }}>
                            Для: {it.recipient}
                          </div>
                        )}
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>{it.size || '—'}</td>
                      <td className="num" style={{ textAlign: 'right', whiteSpace: 'nowrap', fontWeight: 600 }}>
                        {it.qty} {it.unit}
                      </td>
                      <td style={{ minWidth: 210 }}>
                        <select
                          className="select pii"
                          style={{ padding: '4px 6px', fontSize: 12 }}
                          value={match.effectiveSupplierId ?? ''}
                          onChange={(e) => void handleOverrideSupplier(it.id, e.target.value)}
                        >
                          <option value="">? не найдено — выберите</option>
                          {doc.suppliers.map((s) => (
                            <option key={s.id} value={s.id}>
                              {s.name}
                            </option>
                          ))}
                        </select>
                        {match.hint && (
                          <div className="muted" style={{ fontSize: 11, marginTop: 2 }}>
                            {match.hint}
                          </div>
                        )}
                      </td>
                      <td style={{ minWidth: 140, fontSize: 12 }}>
                        {it.checkStock && (
                          <span className="badge badge-warn" style={{ marginBottom: 3 }}>
                            Проверить склад
                          </span>
                        )}
                        <div className="muted">{it.note || ''}</div>
                      </td>
                      <td>
                        <div className="row-inline" style={{ gap: 4 }}>
                          {match.isOverridden && match.effectiveSupplierId && (
                            <button
                              className="btn btn-sm"
                              title="Запомнить правило в Справочник"
                              style={{ padding: '3px 6px' }}
                              onClick={() => void handleSaveRuleFromItem(it.name, match.effectiveSupplierId)}
                            >
                              <BookPlus size={13} />
                            </button>
                          )}
                          <button
                            className="btn btn-sm"
                            title="Удалить позицию"
                            style={{ padding: '3px 6px', color: 'var(--danger)' }}
                            onClick={() => void handleDeleteItem(it)}
                          >
                            <Trash2 size={13} />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {showAdd && (
        <div className="modal-backdrop" onClick={() => setShowAdd(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <h3 className="card-title">Добавить позицию / новую СЗ</h3>
            <form onSubmit={handleAddItem} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div className="grid-2" style={{ gridTemplateColumns: '1fr 1fr 1fr' }}>
                <div className="field">
                  <label className="field-label">Номер СЗ *</label>
                  <input
                    className="input"
                    required
                    value={newMemoNo}
                    onChange={(e) => setNewMemoNo(e.target.value)}
                    placeholder="Напр., СЗ-01-125"
                  />
                </div>
                <div className="field">
                  <label className="field-label">Дата СЗ</label>
                  <input
                    className="input"
                    type="date"
                    value={newMemoDate}
                    onChange={(e) => setNewMemoDate(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label className="field-label">Подразделение</label>
                  <input
                    className="input"
                    value={newDept}
                    onChange={(e) => setNewDept(e.target.value)}
                    placeholder="Цех / отдел"
                  />
                </div>
              </div>

              <div className="field">
                <label className="field-label">Наименование СИЗ *</label>
                <input
                  className="input"
                  required
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="Напр., Костюм утепленный"
                />
              </div>

              <div className="grid-2" style={{ gridTemplateColumns: '1fr 1fr 1fr 1fr' }}>
                <div className="field">
                  <label className="field-label">Размер</label>
                  <input
                    className="input"
                    value={newSize}
                    onChange={(e) => setNewSize(e.target.value)}
                    placeholder="52-54/170-176"
                  />
                </div>
                <div className="field">
                  <label className="field-label">Кол-во *</label>
                  <input
                    className="input"
                    type="number"
                    min="0.01"
                    step="any"
                    required
                    value={newQty}
                    onChange={(e) => setNewQty(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label className="field-label">Ед.</label>
                  <select className="select" value={newUnit} onChange={(e) => setNewUnit(e.target.value)}>
                    {UNIT_OPTIONS.map((u) => (
                      <option key={u} value={u}>
                        {u}
                      </option>
                    ))}
                  </select>
                </div>
                <div className="field">
                  <label className="field-label">Для кого (ФИО)</label>
                  <input
                    className="input"
                    value={newRecipient}
                    onChange={(e) => setNewRecipient(e.target.value)}
                    placeholder="Опционально"
                  />
                </div>
              </div>

              <div className="field">
                <label className="field-label">Примечание</label>
                <input
                  className="input"
                  value={newNote}
                  onChange={(e) => setNewNote(e.target.value)}
                />
              </div>

              <label className="row-inline" style={{ fontSize: 13 }}>
                <input
                  type="checkbox"
                  checked={newCheckStock}
                  onChange={(e) => setNewCheckStock(e.target.checked)}
                />
                <span>Сначала проверить наличие на складе</span>
              </label>

              <div className="toolbar" style={{ justifyContent: 'flex-end', marginTop: 8 }}>
                <button type="button" className="btn" onClick={() => setShowAdd(false)}>
                  Отмена
                </button>
                <button type="submit" className="btn btn-primary">
                  Сохранить заявку
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </>
  );
}
