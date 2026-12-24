import { useMemo, useState } from 'react';
import { Package, Search } from 'lucide-react';
import { ItemCommentBlock } from '../components/ItemCommentBlock';
import { ProductCardDrawer } from '../components/ProductCardDrawer';
import { findBestProductCard } from '../core/domain/productCards';
import {
  computeVatBreakdown,
  formatMoney,
  formatRuDate,
  formatVatLabel,
  roundMoney,
  STATUS_META,
  VAT_RATE_OPTIONS,
  type LineItem,
  type ProductCard,
  type VaultDocument,
} from '../core/domain/schema';

interface JournalViewProps {
  doc: VaultDocument;
  cards?: Record<string, ProductCard>;
  onUpdateDoc: (
    updater: (prev: VaultDocument) => VaultDocument,
    audit?: { action: string; entityType: string; entityId: string; summary: string },
  ) => Promise<void>;
  onSaveCard?: (card: ProductCard) => Promise<void>;
  onDeleteCard?: (cardId: string) => Promise<void>;
  onNotify?: (msg: string) => void;
}

export function JournalView({
  doc,
  cards = {},
  onUpdateDoc,
  onSaveCard,
  onDeleteCard,
  onNotify,
}: JournalViewProps) {
  const [query, setQuery] = useState('');
  const [onlyUnclosed, setOnlyUnclosed] = useState(false);
  const [drawerState, setDrawerState] = useState<{
    itemId: string;
    focus: 'notes' | 'card';
  } | null>(null);

  const memoMap = useMemo(() => new Map(doc.memos.map((m) => [m.id, m])), [doc.memos]);
  const supMap = useMemo(() => new Map(doc.suppliers.map((s) => [s.id, s])), [doc.suppliers]);
  const cardsByNormalizedName = useMemo(() => {
    const m = new Map<string, ProductCard>();
    for (const c of Object.values(cards)) {
      m.set(c.normalizedName, c);
    }
    return m;
  }, [cards]);

  const rows = useMemo(() => {
    const q = query.trim().toLowerCase();
    return doc.items
      .filter((it) => {
        if (onlyUnclosed && (it.status === 'received' || it.status === 'in_stock' || it.status === 'cancelled')) {
          return false;
        }
        if (!q) return true;
        const m = memoMap.get(it.memoId);
        const s = it.supplierId ? supMap.get(it.supplierId) : undefined;
        return [m?.number, m?.department, m?.ovsNo, it.ticketNo, it.name, it.invoiceNo, it.contractSpec, it.updNo, s?.name, it.note, it.journalComment]
          .filter(Boolean)
          .join(' ')
          .toLowerCase()
          .includes(q);
      })
      .slice(0, 300);
  }, [doc.items, query, onlyUnclosed, memoMap, supMap]);

  const patchItem = async (
    id: string,
    patch: Partial<LineItem>,
    audit?: { action: string; entityType: string; entityId: string; summary: string },
  ) => {
    await onUpdateDoc(
      (prev) => ({
        ...prev,
        items: prev.items.map((it) => {
          if (it.id !== id) return it;
          const next = { ...it, ...patch, updatedAt: new Date().toISOString() };
          if (patch.receivedQty !== undefined) {
            if (patch.receivedQty >= next.qty) next.status = 'received';
            else if (patch.receivedQty > 0) next.status = 'partial_received';
          }
          return next;
        }),
      }),
      audit,
    );
  };

  const handleUpdateNotes = async (
    itemId: string,
    patch: { note?: string; journalComment?: string },
  ) => {
    await patchItem(itemId, patch, {
      action: 'ITEM_NOTE_UPDATE',
      entityType: 'line_item',
      entityId: itemId,
      summary: 'Обновлён комментарий к позиции',
    });
    onNotify?.('Комментарий сохранён');
  };

  const handleUpdateTicketNo = async (itemId: string, ticketNo: string) => {
    const val = ticketNo.trim() || undefined;
    await patchItem(
      itemId,
      { ticketNo: val },
      {
        action: 'ITEM_TICKET_CHANGE',
        entityType: 'line_item',
        entityId: itemId,
        summary: val ? `Указан № HD «${val}»` : '№ HD очищен',
      },
    );
  };

  return (
    <div className="card" style={{ padding: 0 }}>
      <div className="toolbar" style={{ padding: 12, borderBottom: '1px solid var(--border)' }}>
        <div style={{ position: 'relative', flex: 1, maxWidth: 380 }}>
          <Search
            size={14}
            style={{ position: 'absolute', left: 10, top: 9, color: 'var(--text-muted)' }}
          />
          <input
            className="input"
            style={{ paddingLeft: 30 }}
            placeholder="Поиск по журналу: СЗ, счёт, УПД, спецификация, товар..."
            value={query}
            onChange={(e) => setQuery(e.target.value)}
          />
        </div>
        <label className="row-inline" style={{ fontSize: 12.5 }}>
          <input
            type="checkbox"
            checked={onlyUnclosed}
            onChange={(e) => setOnlyUnclosed(e.target.checked)}
          />
          <span>Только незакрытые</span>
        </label>
        <span className="muted" style={{ fontSize: 12, marginLeft: 'auto' }}>
          Показано {rows.length} из {doc.items.length}
        </span>
      </div>

      <div className="table-wrap" style={{ border: 0 }}>
        <table className="table">
          <thead>
            <tr>
              <th>СЗ / Дата</th>
              <th>Позиция</th>
              <th style={{ textAlign: 'right' }}>План</th>
              <th style={{ width: 78 }}>Принято</th>
              <th>Поставщик</th>
              <th style={{ width: 96 }}>Цена без НДС</th>
              <th style={{ width: 100 }}>Сумма без НДС</th>
              <th style={{ width: 88 }}>НДС</th>
              <th style={{ width: 92 }}>Сумма НДС</th>
              <th style={{ width: 96 }}>Цена с НДС</th>
              <th style={{ width: 104 }}>Сумма с НДС</th>
              <th style={{ width: 165 }}>Счёт</th>
              <th style={{ width: 150 }}>Договор / спец.</th>
              <th>Статус</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((it) => {
              const m = memoMap.get(it.memoId);
              const meta = STATUS_META[it.status];
              return (
                <tr key={it.id} className={it.status === 'partial_received' ? 'row-warn' : ''}>
                  <td style={{ whiteSpace: 'nowrap' }}>
                    <div className="row-inline" style={{ gap: 5 }}>
                      <span style={{ fontWeight: 600 }}>{m?.number ?? 'б/н'}</span>
                      {(it.ticketNo || m?.ovsNo) && (
                        <span className="hd-chip" style={{ cursor: 'default' }}>
                          HD {it.ticketNo || m?.ovsNo}
                        </span>
                      )}
                    </div>
                    <div className="muted" style={{ fontSize: 11 }}>
                      {formatRuDate(m?.date)} {m?.department ? `· ${m.department}` : ''}
                    </div>
                  </td>
                  <td style={{ minWidth: 230 }}>
                    {(() => {
                      const card = findBestProductCard(it.name, cardsByNormalizedName);
                      return (
                        <>
                          <button
                            type="button"
                            className="item-title-btn"
                            title="Открыть позицию и комментарии"
                            onClick={() => setDrawerState({ itemId: it.id, focus: 'card' })}
                          >
                            {card && (
                              <Package size={15} style={{ color: 'var(--accent)', flexShrink: 0 }} />
                            )}
                            <span>{it.name}</span>
                          </button>
                          {it.size && (
                            <div className="muted" style={{ fontSize: 11, marginTop: 2 }}>
                              р. {it.size}
                            </div>
                          )}
                          <ItemCommentBlock
                            item={it}
                            showEmptyAction
                            onEdit={() => setDrawerState({ itemId: it.id, focus: 'notes' })}
                          />
                        </>
                      );
                    })()}
                  </td>
                  <td className="num" style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                    {it.qty} {it.unit}
                  </td>
                  <td>
                    <input
                      className="input num"
                      type="number"
                      min="0"
                      step="any"
                      style={{ padding: '4px 6px', fontSize: 12 }}
                      value={it.receivedQty ?? ''}
                      onChange={(e) =>
                        void patchItem(it.id, {
                          receivedQty: e.target.value === '' ? undefined : Number(e.target.value),
                        })
                      }
                    />
                  </td>
                  <td className="pii" style={{ minWidth: 160, fontSize: 12 }}>
                    {it.supplierId ? supMap.get(it.supplierId)?.name ?? '—' : '—'}
                  </td>
                  <td>
                    <input
                      className="input num pii"
                      type="number"
                      min="0"
                      step="0.01"
                      placeholder="0.00"
                      style={{ padding: '4px 6px', fontSize: 12 }}
                      value={it.unitPriceExVat ?? ''}
                      onChange={(e) => {
                        if (e.target.value === '') {
                          void patchItem(it.id, { unitPriceExVat: undefined });
                          return;
                        }
                        const vat = computeVatBreakdown({
                          qty: it.qty,
                          vatRate: it.vatRate ?? 22,
                          source: 'priceExVat',
                          value: Number(e.target.value),
                        });
                        void patchItem(it.id, vat);
                      }}
                    />
                  </td>
                  <td>
                    <input
                      className="input num pii"
                      type="number"
                      min="0"
                      step="0.01"
                      placeholder="0.00"
                      style={{ padding: '4px 6px', fontSize: 12 }}
                      value={it.sumExVat ?? ''}
                      onChange={(e) => {
                        if (e.target.value === '') {
                          void patchItem(it.id, { sumExVat: undefined });
                          return;
                        }
                        const vat = computeVatBreakdown({
                          qty: it.qty,
                          vatRate: it.vatRate ?? 22,
                          source: 'sumExVat',
                          value: Number(e.target.value),
                        });
                        void patchItem(it.id, vat);
                      }}
                    />
                  </td>
                  <td>
                    <select
                      className="select"
                      style={{ padding: '4px 4px', fontSize: 11.5 }}
                      value={it.vatRate ?? 22}
                      onChange={(e) => {
                        const rate = Number(e.target.value);
                        if (it.totalAmount !== undefined && it.totalAmount > 0) {
                          void patchItem(
                            it.id,
                            computeVatBreakdown({
                              qty: it.qty,
                              vatRate: rate,
                              source: 'totalVat',
                              value: it.totalAmount,
                            }),
                          );
                        } else if (it.sumExVat !== undefined && it.sumExVat > 0) {
                          void patchItem(
                            it.id,
                            computeVatBreakdown({
                              qty: it.qty,
                              vatRate: rate,
                              source: 'sumExVat',
                              value: it.sumExVat,
                            }),
                          );
                        } else {
                          void patchItem(it.id, { vatRate: rate });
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
                  <td className="num pii" style={{ fontSize: 12, textAlign: 'right', whiteSpace: 'nowrap' }}>
                    {it.vatAmount !== undefined ? formatMoney(it.vatAmount) : '—'}
                  </td>
                  <td>
                    <input
                      className="input num pii"
                      type="number"
                      min="0"
                      step="0.01"
                      placeholder="0.00"
                      style={{ padding: '4px 6px', fontSize: 12 }}
                      value={it.unitPriceVat ?? ''}
                      onChange={(e) => {
                        if (e.target.value === '') {
                          void patchItem(it.id, { unitPriceVat: undefined });
                          return;
                        }
                        const vat = computeVatBreakdown({
                          qty: it.qty,
                          vatRate: it.vatRate ?? 22,
                          source: 'priceVat',
                          value: Number(e.target.value),
                        });
                        void patchItem(it.id, vat);
                      }}
                    />
                  </td>
                  <td>
                    <input
                      className="input num pii"
                      type="number"
                      min="0"
                      step="0.01"
                      placeholder="0.00"
                      style={{ padding: '4px 6px', fontSize: 12, fontWeight: 600 }}
                      value={it.totalAmount ?? ''}
                      onChange={(e) => {
                        if (e.target.value === '') {
                          void patchItem(it.id, { totalAmount: undefined });
                          return;
                        }
                        const vat = computeVatBreakdown({
                          qty: it.qty,
                          vatRate: it.vatRate ?? 22,
                          source: 'totalVat',
                          value: roundMoney(Number(e.target.value)),
                        });
                        void patchItem(it.id, vat);
                      }}
                    />
                  </td>
                  <td>
                    <input
                      className="input"
                      style={{ padding: '4px 6px', fontSize: 12 }}
                      value={it.invoiceNo ?? ''}
                      onChange={(e) => void patchItem(it.id, { invoiceNo: e.target.value })}
                    />
                  </td>
                  <td>
                    <input
                      className="input"
                      style={{ padding: '4px 6px', fontSize: 12 }}
                      value={it.contractSpec ?? ''}
                      onChange={(e) => void patchItem(it.id, { contractSpec: e.target.value })}
                    />
                  </td>
                  <td>
                    <span className={`badge badge-${meta.tone}`}>{meta.shortLabel}</span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      {(() => {
        const drawerItem = drawerState
          ? doc.items.find((x) => x.id === drawerState.itemId) ?? null
          : null;
        if (!drawerItem || !drawerState) return null;
        return (
          <ProductCardDrawer
            item={drawerItem}
            memo={memoMap.get(drawerItem.memoId)}
            supplierName={drawerItem.supplierId ? supMap.get(drawerItem.supplierId)?.name : undefined}
            existingCard={findBestProductCard(drawerItem.name, cardsByNormalizedName)}
            initialFocus={drawerState.focus}
            onClose={() => setDrawerState(null)}
            onSaveCard={onSaveCard}
            onDeleteCard={onDeleteCard}
            onUpdateTicketNo={handleUpdateTicketNo}
            onUpdateNotes={handleUpdateNotes}
            onNotify={onNotify ?? (() => {})}
          />
        );
      })()}
    </div>
  );
}
