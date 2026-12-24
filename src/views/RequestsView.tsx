import React, { useMemo, useRef, useState } from 'react';
import {
  BookPlus,
  Building2,
  CheckSquare,
  ChevronRight,
  ExternalLink,
  FileSpreadsheet,
  FileText,
  FileUp,
  Layers,
  List,
  Mail,
  Package,
  Plus,
  Search,
  Trash2,
} from 'lucide-react';
import { ItemCommentBlock } from '../components/ItemCommentBlock';
import { ProductCardDrawer } from '../components/ProductCardDrawer';
import { findBestProductCard } from '../core/domain/productCards';
import {
  formatRuDate,
  ITEM_STATUSES,
  makeId,
  STATUS_META,
  todayIsoDate,
  UNIT_OPTIONS,
  type ItemStatus,
  type LineItem,
  type ProductCard,
  type RequestMemo,
  type Supplier,
  type VaultDocument,
} from '../core/domain/schema';
import { matchSupplierForItem, type MatchResult } from '../core/matching/matcher';
import { importWorkbookXlsx } from '../core/parsers/xlsxImporter';
import { findMemoByNumber, recordTombstone, removeTombstones } from '../core/sync/mergeVault';

/** Окно, в течение которого можно отменить удаление (как и жизнь тоста с действием). */
const UNDO_WINDOW_MS = 8000;

interface RequestsViewProps {
  doc: VaultDocument;
  cards: Record<string, ProductCard>;
  onUpdateDoc: (
    updater: (prev: VaultDocument) => VaultDocument,
    audit?: { action: string; entityType: string; entityId: string; summary: string },
    options?: { immediate?: boolean; replaceCloud?: boolean },
  ) => Promise<void>;
  onSaveCard: (card: ProductCard) => Promise<void>;
  onDeleteCard: (cardId: string) => Promise<void>;
  onImportCards?: (incoming: Partial<ProductCard>[]) => Promise<number>;
  onNotify: (msg: string, action?: { label: string; onClick: () => void }) => void;
  onGetAttachment: (id: string) => Promise<Uint8Array | null>;
  onDeleteAttachment?: (id: string) => Promise<void>;
  onNavigate?: (tab: string) => void;
}

type QuickFilter = 'to_order' | 'in_progress' | 'unmatched' | 'all';
type ViewMode = 'by_memo' | 'by_supplier' | 'list';

interface EnrichedItem {
  it: LineItem;
  memo?: RequestMemo;
  match: MatchResult;
  supplier?: Supplier;
}

const IN_PROGRESS_STATUSES = new Set<ItemStatus>([
  'requested',
  'invoiced',
  'paid',
  'partial_received',
]);

const TO_ORDER_STATUSES = new Set<ItemStatus>(['to_order', 'draft']);

const STATUS_BADGE_CLASS: Record<ItemStatus, string> = {
  draft: 'badge-neutral',
  to_order: 'badge-info',
  requested: 'badge-success',
  invoiced: 'badge-success',
  paid: 'badge-success',
  partial_received: 'badge-warn',
  received: 'badge-neutral',
  in_stock: 'badge-neutral',
  cancelled: 'badge-danger',
};

const PAGE_STEP = 30;

export function RequestsView({
  doc,
  cards,
  onUpdateDoc,
  onSaveCard,
  onDeleteCard,
  onImportCards,
  onNotify,
  onGetAttachment,
  onDeleteAttachment,
  onNavigate,
}: RequestsViewProps) {
  // Отложенное удаление байтов вложений: таймеры по id вложения, чтобы успеть отменить.
  const attachmentTimersRef = useRef<Record<string, number>>({});
  const [search, setSearch] = useState('');
  const [quickFilter, setQuickFilter] = useState<QuickFilter>(() => {
    const hasToOrder = doc.items.some((it) => TO_ORDER_STATUSES.has(it.status));
    return hasToOrder ? 'to_order' : 'all';
  });
  const [supplierFilter, setSupplierFilter] = useState<string>('all');
  const [viewMode, setViewMode] = useState<ViewMode>('by_memo');
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  const [listLimit, setListLimit] = useState<number>(PAGE_STEP);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkStatus, setBulkStatus] = useState<ItemStatus>('requested');
  const [bulkTicketNo, setBulkTicketNo] = useState('');
  const [editingCell, setEditingCell] = useState<{ itemId: string; field: 'status' | 'supplier' | 'ticket' } | null>(null);
  const [ticketDraft, setTicketDraft] = useState('');
  const [drawerState, setDrawerState] = useState<{
    itemId: string;
    focus: 'notes' | 'card';
  } | null>(null);
  const [showAdd, setShowAdd] = useState(false);
  const [importingXlsx, setImportingXlsx] = useState(false);

  const cardsByNormalizedName = useMemo(() => {
    const m = new Map<string, ProductCard>();
    for (const c of Object.values(cards)) {
      m.set(c.normalizedName, c);
    }
    return m;
  }, [cards]);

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

  const enriched: EnrichedItem[] = useMemo(() => {
    return doc.items.map((it) => {
      const memo = memoMap.get(it.memoId);
      const match = matchSupplierForItem(it.name, doc.rules, it.overrideSupplierId, it.supplierId);
      const supplier = match.effectiveSupplierId ? supMap.get(match.effectiveSupplierId) : undefined;
      return { it, memo, match, supplier };
    });
  }, [doc.items, doc.rules, memoMap, supMap]);

  const counts = useMemo(() => {
    let toOrder = 0;
    let inProgress = 0;
    let unmatched = 0;
    for (const row of enriched) {
      if (TO_ORDER_STATUSES.has(row.it.status)) toOrder += 1;
      if (IN_PROGRESS_STATUSES.has(row.it.status)) inProgress += 1;
      if (row.match.isUnmatched && row.it.status !== 'received' && row.it.status !== 'in_stock' && row.it.status !== 'cancelled') {
        unmatched += 1;
      }
    }
    return { toOrder, inProgress, unmatched, all: enriched.length };
  }, [enriched]);

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return enriched.filter(({ it, memo, match, supplier }) => {
      if (quickFilter === 'to_order' && !TO_ORDER_STATUSES.has(it.status)) return false;
      if (quickFilter === 'in_progress' && !IN_PROGRESS_STATUSES.has(it.status)) return false;
      if (quickFilter === 'unmatched') {
        if (!match.isUnmatched || it.status === 'received' || it.status === 'in_stock' || it.status === 'cancelled') {
          return false;
        }
      }
      if (supplierFilter !== 'all') {
        if (supplierFilter === '__none__' && match.effectiveSupplierId) return false;
        if (supplierFilter !== '__none__' && match.effectiveSupplierId !== supplierFilter) return false;
      }
      if (q) {
        const hay = [
          memo?.number,
          memo?.department,
          memo?.ovsNo,
          it.ticketNo,
          it.name,
          it.size,
          it.recipient,
          supplier?.name,
          it.note,
          it.journalComment,
          it.invoiceNo,
          it.updNo,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [enriched, quickFilter, supplierFilter, search]);

  // Group rows by Memo or Supplier
  const grouped = useMemo(() => {
    if (viewMode === 'list') return [];
    const map = new Map<
      string,
      {
        key: string;
        title: string;
        subtitle: string;
        memo?: RequestMemo;
        supplierId?: string;
        hasUnmatched: boolean;
        rows: EnrichedItem[];
        totalQty: number;
      }
    >();

    for (const row of filtered) {
      if (viewMode === 'by_memo') {
        const key = row.memo?.id ?? '__no_memo__';
        const existing = map.get(key) ?? {
          key,
          title: row.memo?.number ?? 'Без номера СЗ',
          subtitle: [formatRuDate(row.memo?.date), row.memo?.department].filter(Boolean).join(' · '),
          memo: row.memo,
          hasUnmatched: false,
          rows: [],
          totalQty: 0,
        };
        existing.rows.push(row);
        existing.totalQty += row.it.qty;
        if (row.match.isUnmatched) existing.hasUnmatched = true;
        map.set(key, existing);
      } else {
        const key = row.match.effectiveSupplierId ?? '__unmatched__';
        const existing = map.get(key) ?? {
          key,
          title: row.supplier?.name ?? 'Без поставщика',
          subtitle: row.match.effectiveSupplierId ? 'Готово к формированию письма' : 'Требует выбора поставщика',
          supplierId: row.match.effectiveSupplierId,
          hasUnmatched: !row.match.effectiveSupplierId,
          rows: [],
          totalQty: 0,
        };
        existing.rows.push(row);
        existing.totalQty += row.it.qty;
        map.set(key, existing);
      }
    }

    const list = [...map.values()];
    if (viewMode === 'by_memo') {
      list.sort((a, b) => (b.memo?.date ?? '').localeCompare(a.memo?.date ?? '') || b.rows.length - a.rows.length);
    } else {
      list.sort((a, b) => {
        if (a.key === '__unmatched__') return -1;
        if (b.key === '__unmatched__') return 1;
        return b.rows.length - a.rows.length;
      });
    }
    return list;
  }, [filtered, viewMode]);

  const isGroupExpanded = (key: string, idx: number): boolean => {
    if (key in expandedGroups) return expandedGroups[key];
    return grouped.length <= 5 || idx < 3;
  };

  const toggleGroup = (key: string, idx: number) => {
    const currentlyOpen = isGroupExpanded(key, idx);
    setExpandedGroups((prev) => ({ ...prev, [key]: !currentlyOpen }));
  };

  const allExpanded = grouped.length > 0 && grouped.every((g, idx) => isGroupExpanded(g.key, idx));
  const toggleAllGroups = () => {
    const nextState = !allExpanded;
    const next: Record<string, boolean> = {};
    for (const g of grouped) next[g.key] = nextState;
    setExpandedGroups(next);
  };

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectMany = (ids: string[]) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      const everySelected = ids.length > 0 && ids.every((id) => next.has(id));
      for (const id of ids) {
        if (everySelected) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  };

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
        { immediate: true, replaceCloud: true },
      );
      setQuickFilter(stats.activeItemsCount > 0 ? 'to_order' : 'all');
      setExpandedGroups({});
      onNotify(
        `База загружена: ${stats.memosCount} СЗ, ${stats.activeItemsCount} к заказу, ${stats.orderedItemsCount} заказано`,
      );
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Не удалось импортировать Excel.');
    } finally {
      setImportingXlsx(false);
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

  const applyBulkTicketNo = async () => {
    const val = bulkTicketNo.trim();
    if (selectedIds.size === 0 || !val) return;
    const count = selectedIds.size;
    await onUpdateDoc(
      (prev) => ({
        ...prev,
        items: prev.items.map((it) =>
          selectedIds.has(it.id)
            ? { ...it, ticketNo: val, updatedAt: new Date().toISOString() }
            : it,
        ),
      }),
      {
        action: 'BULK_TICKET_UPDATE',
        entityType: 'line_item',
        entityId: `batch:${count}`,
        summary: `Проставлен № HD «${val}» для ${count} поз.`,
      },
    );
    setBulkTicketNo('');
    setSelectedIds(new Set());
    onNotify(`№ HD «${val}» проставлен для ${count} поз.`);
  };

  const handleUpdateTicketNo = async (itemId: string, ticketNo: string) => {
    setEditingCell(null);
    const val = ticketNo.trim() || undefined;
    await onUpdateDoc(
      (prev) => ({
        ...prev,
        items: prev.items.map((it) =>
          it.id === itemId ? { ...it, ticketNo: val, updatedAt: new Date().toISOString() } : it,
        ),
      }),
      {
        action: 'ITEM_TICKET_CHANGE',
        entityType: 'line_item',
        entityId: itemId,
        summary: val ? `Указан № HD «${val}»` : '№ HD очищен',
      },
    );
  };

  const handleUpdateNotes = async (
    itemId: string,
    patch: { note?: string; journalComment?: string },
  ) => {
    await onUpdateDoc(
      (prev) => ({
        ...prev,
        items: prev.items.map((it) =>
          it.id === itemId
            ? {
                ...it,
                note: patch.note,
                journalComment: patch.journalComment,
                updatedAt: new Date().toISOString(),
              }
            : it,
        ),
      }),
      {
        action: 'ITEM_NOTE_UPDATE',
        entityType: 'line_item',
        entityId: itemId,
        summary: 'Обновлён комментарий к позиции',
      },
    );
    onNotify('Комментарий сохранён');
  };

  const handleRowStatus = async (itemId: string, nextStatus: ItemStatus) => {
    setEditingCell(null);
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
    setEditingCell(null);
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
    const snapshot: LineItem = { ...it };
    await onUpdateDoc(
      (prev) => ({
        ...prev,
        items: prev.items.filter((x) => x.id !== it.id),
        tombstones: recordTombstone(prev.tombstones, 'item', it.id),
      }),
      {
        action: 'ITEM_DELETED',
        entityType: 'line_item',
        entityId: it.id,
        summary: `Удалена позиция «${it.name}»`,
      },
    );
    onNotify('Позиция удалена', {
      label: 'Отменить',
      onClick: () => {
        void onUpdateDoc(
          (prev) => {
            const now = new Date().toISOString();
            const items = prev.items.some((x) => x.id === snapshot.id)
              ? prev.items
              : [...prev.items, { ...snapshot, updatedAt: now }];
            return {
              ...prev,
              items,
              tombstones: removeTombstones(prev.tombstones, 'item', [snapshot.id]),
            };
          },
          {
            action: 'ITEM_RESTORED',
            entityType: 'line_item',
            entityId: snapshot.id,
            summary: `Возвращена позиция «${snapshot.name}»`,
          },
        ).then(() => onNotify('Позиция восстановлена'));
      },
    });
  };

  const handleDeleteMemo = async (memo: RequestMemo) => {
    const memoItems = doc.items.filter((it) => it.memoId === memo.id);
    const title = memo.number?.trim() || 'без номера';
    const confirmed = window.confirm(
      `Удалить заявку ${title} и все её позиции (${memoItems.length} шт.)? Удалённое можно вернуть кнопкой «Отменить» в течение 8 секунд.`,
    );
    if (!confirmed) return;
    const memoSnapshot: RequestMemo = { ...memo };
    const itemsSnapshot: LineItem[] = memoItems.map((it) => ({ ...it }));
    await onUpdateDoc(
      (prev) => {
        const removedIds = prev.items.filter((x) => x.memoId === memo.id).map((x) => x.id);
        let tombstones = recordTombstone(prev.tombstones, 'memo', memo.id);
        for (const id of removedIds) tombstones = recordTombstone(tombstones, 'item', id);
        return {
          ...prev,
          memos: prev.memos.filter((m) => m.id !== memo.id),
          items: prev.items.filter((x) => x.memoId !== memo.id),
          tombstones,
        };
      },
      {
        action: 'MEMO_DELETED',
        entityType: 'memo',
        entityId: memo.id,
        summary: `Удалена заявка ${title} (${memoItems.length} поз.)`,
      },
    );
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const it of memoItems) next.delete(it.id);
      return next;
    });
    // Скан заявки удаляем только после окна отмены, чтобы восстановленная заявка не осталась без вложения.
    const attachmentId = memo.attachment?.id;
    if (attachmentId && onDeleteAttachment) {
      const timer = window.setTimeout(() => {
        delete attachmentTimersRef.current[attachmentId];
        void onDeleteAttachment(attachmentId).catch(() => {
          // Заявка уже удалена; вложение могло остаться — не считаем это ошибкой
        });
      }, UNDO_WINDOW_MS);
      attachmentTimersRef.current[attachmentId] = timer;
    }
    onNotify('Заявка удалена', {
      label: 'Отменить',
      onClick: () => {
        if (attachmentId) {
          const timer = attachmentTimersRef.current[attachmentId];
          if (timer !== undefined) {
            window.clearTimeout(timer);
            delete attachmentTimersRef.current[attachmentId];
          }
        }
        void onUpdateDoc(
          (prev) => {
            const now = new Date().toISOString();
            const memos = prev.memos.some((m) => m.id === memoSnapshot.id)
              ? prev.memos
              : [...prev.memos, { ...memoSnapshot, updatedAt: now }];
            const existingItemIds = new Set(prev.items.map((x) => x.id));
            const restoredItems = itemsSnapshot
              .filter((x) => !existingItemIds.has(x.id))
              .map((x) => ({ ...x, updatedAt: now }));
            let tombstones = removeTombstones(prev.tombstones, 'memo', [memoSnapshot.id]);
            tombstones = removeTombstones(
              tombstones,
              'item',
              itemsSnapshot.map((x) => x.id),
            );
            return {
              ...prev,
              memos,
              items: [...prev.items, ...restoredItems],
              tombstones,
            };
          },
          {
            action: 'MEMO_RESTORED',
            entityType: 'memo',
            entityId: memoSnapshot.id,
            summary: `Возвращена заявка ${title} (${itemsSnapshot.length} поз.)`,
          },
        ).then(() => onNotify('Заявка восстановлена'));
      },
    });
  };

  const handleOpenAttachment = async (memo?: RequestMemo) => {
    if (!memo?.attachment) return;
    const bytes = await onGetAttachment(memo.attachment.id);
    if (!bytes) {
      onNotify('Вложение не найдено локально.');
      return;
    }
    const blob = new Blob([new Uint8Array(bytes)], { type: memo.attachment.mimeType });
    const url = URL.createObjectURL(blob);
    window.open(url, '_blank', 'noopener');
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
  };

  const handleAddItem = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newMemoNo.trim() || !newName.trim()) return;
    const now = new Date().toISOString();
    const qtyNum = Number(newQty.replace(',', '.')) || 1;
    await onUpdateDoc(
      (prev) => {
        let memo = findMemoByNumber(prev.memos, newMemoNo);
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
    onNotify('Позиция добавлена');
  };

  const renderRowsTable = (
    rows: EnrichedItem[],
    options: { showMemoCol: boolean; showSupplierCol: boolean },
  ) => {
    const ids = rows.map((r) => r.it.id);
    const allChecked = ids.length > 0 && ids.every((id) => selectedIds.has(id));
    return (
      <div className="table-wrap" style={{ border: 0, borderRadius: 0 }}>
        <table className="table-clean">
          <thead>
            <tr>
              <th style={{ width: 38 }}>
                <input
                  type="checkbox"
                  checked={allChecked}
                  onChange={() => toggleSelectMany(ids)}
                  aria-label="Выбрать все в таблице"
                />
              </th>
              {options.showMemoCol && <th style={{ width: 150 }}>СЗ</th>}
              <th>Позиция</th>
              <th style={{ width: 96, textAlign: 'right' }}>Кол-во</th>
              {options.showSupplierCol && <th style={{ width: 210 }}>Поставщик</th>}
              <th style={{ width: 155 }}>Статус</th>
              <th style={{ width: 68 }} />
            </tr>
          </thead>
          <tbody>
            {rows.map(({ it, memo, match, supplier }) => {
              const isEditingStatus = editingCell?.itemId === it.id && editingCell.field === 'status';
              const isEditingSupplier = editingCell?.itemId === it.id && editingCell.field === 'supplier';

              return (
                <tr key={it.id} className={match.isUnmatched ? 'row-warn' : ''}>
                  <td>
                    <input
                      type="checkbox"
                      checked={selectedIds.has(it.id)}
                      onChange={() => toggleSelect(it.id)}
                    />
                  </td>

                  {options.showMemoCol && (
                    <td>
                      <div className="row-inline" style={{ gap: 4 }}>
                        <strong style={{ fontSize: 12.5 }}>{memo?.number ?? 'б/н'}</strong>
                        {memo?.attachment && (
                          <button
                            className="btn btn-sm"
                            title="Открыть скан"
                            style={{ padding: '1px 4px' }}
                            onClick={() => void handleOpenAttachment(memo)}
                          >
                            <FileText size={11} />
                          </button>
                        )}
                      </div>
                      {(memo?.date || memo?.department) && (
                        <div className="muted" style={{ fontSize: 11.2 }}>
                          {[formatRuDate(memo?.date), memo?.department].filter(Boolean).join(' · ')}
                        </div>
                      )}
                    </td>
                  )}

                  <td>
                    {(() => {
                      const card = findBestProductCard(it.name, cardsByNormalizedName);
                      const displayTicket = it.ticketNo || memo?.ovsNo || '';
                      const isEditingTicket = editingCell?.itemId === it.id && editingCell.field === 'ticket';
                      return (
                        <>
                          <div className="row-inline" style={{ gap: 6 }}>
                            <button
                              type="button"
                              className="item-title-btn"
                              title="Открыть карточку товара (описание, ГОСТ, ссылка, № HD)"
                              onClick={() => setDrawerState({ itemId: it.id, focus: 'card' })}
                            >
                              {card && <Package size={15} style={{ color: 'var(--accent)', flexShrink: 0 }} />}
                              <span>{it.name}</span>
                            </button>
                            {card?.sourceUrl && /^https?:\/\//i.test(card.sourceUrl) && (
                              <a
                                href={card.sourceUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="ext-mini"
                                title="Открыть страницу товара у поставщика"
                                onClick={(e) => e.stopPropagation()}
                              >
                                <ExternalLink size={12} />
                              </a>
                            )}
                          </div>
                          <div className="item-meta">
                            {isEditingTicket ? (
                              <input
                                autoFocus
                                className="input"
                                style={{ width: 120, padding: '1px 6px', fontSize: 11.5 }}
                                value={ticketDraft}
                                placeholder="№ HD"
                                onChange={(e) => setTicketDraft(e.target.value)}
                                onBlur={() => void handleUpdateTicketNo(it.id, ticketDraft)}
                                onKeyDown={(e) => {
                                  if (e.key === 'Enter') void handleUpdateTicketNo(it.id, ticketDraft);
                                  if (e.key === 'Escape') setEditingCell(null);
                                }}
                              />
                            ) : (
                              <button
                                type="button"
                                className={`hd-chip ${displayTicket ? '' : 'empty'}`}
                                title="Нажмите, чтобы указать № заявки с хелпдеска (ОВС)"
                                onClick={() => {
                                  setTicketDraft(displayTicket);
                                  setEditingCell({ itemId: it.id, field: 'ticket' });
                                }}
                              >
                                {displayTicket ? `HD ${displayTicket}` : '+ № HD'}
                              </button>
                            )}
                            {it.size && <span className="meta-chip">р. {it.size}</span>}
                            {it.checkStock && <span className="meta-chip warn">Проверить склад</span>}
                            {it.recipient && <span className="pii">{it.recipient}</span>}
                          </div>
                          <ItemCommentBlock
                            item={it}
                            showEmptyAction
                            onEdit={() => setDrawerState({ itemId: it.id, focus: 'notes' })}
                          />
                        </>
                      );
                    })()}
                  </td>

                  <td className="num" style={{ textAlign: 'right', whiteSpace: 'nowrap', fontWeight: 650 }}>
                    {it.qty} <span className="muted" style={{ fontWeight: 400, fontSize: 12 }}>{it.unit}</span>
                  </td>

                  {options.showSupplierCol && (
                    <td>
                      {isEditingSupplier ? (
                        <select
                          autoFocus
                          className="select pii"
                          style={{ padding: '4px 6px', fontSize: 12 }}
                          value={match.effectiveSupplierId ?? ''}
                          onBlur={() => setEditingCell(null)}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') setEditingCell(null);
                          }}
                          onChange={(e) => void handleOverrideSupplier(it.id, e.target.value)}
                        >
                          <option value="">— Выбрать поставщика —</option>
                          {doc.suppliers.map((s) => (
                            <option key={s.id} value={s.id}>
                              {s.name}
                            </option>
                          ))}
                        </select>
                      ) : (
                        <button
                          type="button"
                          className={`supplier-chip pii ${match.isUnmatched ? 'unmatched' : ''}`}
                          title={match.hint || supplier?.name || 'Нажмите, чтобы выбрать поставщика'}
                          onClick={() => setEditingCell({ itemId: it.id, field: 'supplier' })}
                        >
                          <span className="supplier-chip-text">
                            {supplier?.name ?? '? Выбрать поставщика'}
                          </span>
                        </button>
                      )}
                    </td>
                  )}

                  <td>
                    {isEditingStatus ? (
                      <select
                        autoFocus
                        className="select"
                        style={{ padding: '4px 6px', fontSize: 12 }}
                        value={it.status}
                        onBlur={() => setEditingCell(null)}
                        onKeyDown={(e) => {
                          if (e.key === 'Escape') setEditingCell(null);
                        }}
                        onChange={(e) => void handleRowStatus(it.id, e.target.value as ItemStatus)}
                      >
                        {ITEM_STATUSES.map((s) => (
                          <option key={s} value={s}>
                            {STATUS_META[s].label}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <button
                        type="button"
                        className={`status-pill ${STATUS_BADGE_CLASS[it.status]}`}
                        title="Нажмите, чтобы изменить статус"
                        onClick={() => setEditingCell({ itemId: it.id, field: 'status' })}
                      >
                        {STATUS_META[it.status].label}
                      </button>
                    )}
                  </td>

                  <td style={{ textAlign: 'right' }}>
                    <div className="row-actions">
                      {match.isOverridden && match.effectiveSupplierId && (
                        <button
                          className="btn btn-sm"
                          title="Запомнить правило в Справочник"
                          style={{ padding: '4px 6px' }}
                          onClick={() => void handleSaveRuleFromItem(it.name, match.effectiveSupplierId)}
                        >
                          <BookPlus size={13} />
                        </button>
                      )}
                      <button
                        className="btn btn-sm"
                        title="Удалить позицию"
                        style={{ padding: '4px 6px', color: 'var(--danger)' }}
                        onClick={() => void handleDeleteItem(it)}
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    );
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

      {/* Calm, airy control bar */}
      <div className="card req-toolbar">
        <div className="req-toolbar-top">
          <div className="pill-tabs" role="tablist" aria-label="Быстрый фильтр по статусу">
            <button
              type="button"
              role="tab"
              aria-selected={quickFilter === 'to_order'}
              className={`pill-tab ${quickFilter === 'to_order' ? 'active' : ''}`}
              onClick={() => {
                setQuickFilter('to_order');
                setListLimit(PAGE_STEP);
              }}
            >
              К заказу <span className="pill-count">{counts.toOrder}</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={quickFilter === 'in_progress'}
              className={`pill-tab ${quickFilter === 'in_progress' ? 'active' : ''}`}
              onClick={() => {
                setQuickFilter('in_progress');
                setListLimit(PAGE_STEP);
              }}
            >
              В работе <span className="pill-count">{counts.inProgress}</span>
            </button>
            {counts.unmatched > 0 && (
              <button
                type="button"
                role="tab"
                aria-selected={quickFilter === 'unmatched'}
                className={`pill-tab ${quickFilter === 'unmatched' ? 'active' : ''}`}
                onClick={() => {
                  setQuickFilter('unmatched');
                  setListLimit(PAGE_STEP);
                }}
              >
                Без поставщика <span className="pill-count danger">{counts.unmatched}</span>
              </button>
            )}
            <button
              type="button"
              role="tab"
              aria-selected={quickFilter === 'all'}
              className={`pill-tab ${quickFilter === 'all' ? 'active' : ''}`}
              onClick={() => {
                setQuickFilter('all');
                setListLimit(PAGE_STEP);
              }}
            >
              Все <span className="pill-count">{counts.all}</span>
            </button>
          </div>

          <div className="row-inline" style={{ gap: 8 }}>
            {doc.items.length > 0 && onImportCards && (
              <label
                className="btn"
                style={{ cursor: 'pointer' }}
                title="Загрузить или обновить каталог карточек товаров с фото (.json)"
              >
                <Package size={15} />{' '}
                {Object.keys(cards).length === 0
                  ? 'Загрузить карточки'
                  : `Карточки (${Object.keys(cards).length})`}
                <input
                  type="file"
                  accept=".json"
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    e.target.value = '';
                    if (!f) return;
                    void f.text().then(async (txt) => {
                      try {
                        const parsed = JSON.parse(txt) as unknown;
                        if (!Array.isArray(parsed)) {
                          onNotify('Ожидается JSON-массив карточек товаров.');
                          return;
                        }
                        await onImportCards(parsed as Partial<ProductCard>[]);
                      } catch {
                        onNotify('Не удалось прочитать JSON-файл карточек.');
                      }
                    });
                  }}
                />
              </label>
            )}
            <button className="btn btn-primary" onClick={() => setShowAdd(true)}>
              <Plus size={15} /> Новая позиция
            </button>
          </div>
        </div>

        <div className="req-toolbar-bottom">
          <div className="req-search" style={{ position: 'relative' }}>
            <Search
              size={15}
              style={{ position: 'absolute', left: 10, top: 9, color: 'var(--text-muted)' }}
            />
            <input
              className="input"
              style={{ paddingLeft: 32 }}
              placeholder="Поиск по названию, СЗ, ФИО или поставщику..."
              value={search}
              onChange={(e) => {
                setSearch(e.target.value);
                setListLimit(PAGE_STEP);
              }}
            />
          </div>

          {viewMode !== 'by_supplier' && (
            <select
              className="select ctrl-responsive"
              style={{ width: 205 }}
              value={supplierFilter}
              onChange={(e) => {
                setSupplierFilter(e.target.value);
                setListLimit(PAGE_STEP);
              }}
            >
              <option value="all">Все поставщики</option>
              <option value="__none__">Без поставщика</option>
              {doc.suppliers.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          )}

          <div className="spacer" />

          <div className="view-switch" role="group" aria-label="Режим отображения">
            <button
              type="button"
              className={`view-switch-btn ${viewMode === 'by_memo' ? 'active' : ''}`}
              onClick={() => setViewMode('by_memo')}
            >
              <Layers size={13} /> По СЗ
            </button>
            <button
              type="button"
              className={`view-switch-btn ${viewMode === 'by_supplier' ? 'active' : ''}`}
              onClick={() => setViewMode('by_supplier')}
            >
              <Building2 size={13} /> Поставщики
            </button>
            <button
              type="button"
              className={`view-switch-btn ${viewMode === 'list' ? 'active' : ''}`}
              onClick={() => setViewMode('list')}
            >
              <List size={13} /> Список
            </button>
          </div>

          {viewMode !== 'list' && grouped.length > 1 && (
            <button type="button" className="btn btn-sm" onClick={toggleAllGroups}>
              {allExpanded ? 'Свернуть все' : 'Развернуть все'}
            </button>
          )}
        </div>

        {selectedIds.size > 0 && (
          <div className="alert alert-info" style={{ alignItems: 'center', flexWrap: 'wrap' }}>
            <CheckSquare size={16} />
            <span>
              Выбрано: <strong>{selectedIds.size}</strong>
            </span>
            <div className="row-inline" style={{ marginLeft: 'auto', flexWrap: 'wrap', gap: 6 }}>
              <input
                className="input ctrl-responsive"
                style={{ width: 130, padding: '4px 8px', fontSize: 12.5 }}
                placeholder="№ HD..."
                value={bulkTicketNo}
                onChange={(e) => setBulkTicketNo(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void applyBulkTicketNo();
                }}
              />
              <button
                className="btn btn-sm"
                disabled={!bulkTicketNo.trim()}
                onClick={() => void applyBulkTicketNo()}
              >
                Проставить HD
              </button>
              <select
                className="select ctrl-responsive"
                style={{ width: 190 }}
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
              <button className="btn btn-sm" onClick={() => setSelectedIds(new Set())}>
                Сбросить
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Main data presentation */}
      {filtered.length === 0 ? (
        <div className="card" style={{ textAlign: 'center', padding: 36 }}>
          <div className="muted" style={{ fontSize: 13.5 }}>
            По текущему фильтру позиций не найдено.
          </div>
        </div>
      ) : viewMode === 'list' ? (
        <div className="card" style={{ padding: 0, overflow: 'hidden' }}>
          {renderRowsTable(filtered.slice(0, listLimit), {
            showMemoCol: true,
            showSupplierCol: true,
          })}
          {filtered.length > listLimit && (
            <div className="pagination-bar">
              <span>
                Показано {Math.min(listLimit, filtered.length)} из {filtered.length}
              </span>
              <div className="toolbar">
                <button
                  className="btn btn-sm"
                  onClick={() => setListLimit((n) => n + PAGE_STEP)}
                >
                  Показать ещё {Math.min(PAGE_STEP, filtered.length - listLimit)}
                </button>
                <button className="btn btn-sm" onClick={() => setListLimit(filtered.length)}>
                  Показать все ({filtered.length})
                </button>
              </div>
            </div>
          )}
        </div>
      ) : (
        <div className="group-stack">
          {grouped.map((g, idx) => {
            const expanded = isGroupExpanded(g.key, idx);
            return (
              <div key={g.key} className="group-card">
                <div className="group-header" onClick={() => toggleGroup(g.key, idx)}>
                  <span className={`group-chevron ${expanded ? 'open' : ''}`}>
                    <ChevronRight size={17} />
                  </span>
                  <div className="group-title-wrap">
                    <div className={`group-title ${viewMode === 'by_supplier' ? 'pii' : ''}`}>
                      <span>{g.title}</span>
                      {g.hasUnmatched && (
                        <span className="badge badge-danger" style={{ fontSize: 10.5 }}>
                          Нужен поставщик
                        </span>
                      )}
                    </div>
                    {g.subtitle && <div className="group-meta">{g.subtitle}</div>}
                  </div>

                  <div className="group-right" onClick={(e) => e.stopPropagation()}>
                    {g.memo?.attachment && (
                      <button
                        className="btn btn-sm"
                        title="Открыть прикреплённый скан"
                        onClick={() => void handleOpenAttachment(g.memo)}
                      >
                        <FileText size={13} /> Скан
                      </button>
                    )}
                    {viewMode === 'by_memo' && g.memo && (
                      <button
                        className="btn btn-sm"
                        title="Удалить заявку и все её позиции"
                        style={{ padding: '4px 6px', color: 'var(--danger)' }}
                        onClick={() => void handleDeleteMemo(g.memo!)}
                      >
                        <Trash2 size={13} />
                      </button>
                    )}
                    {viewMode === 'by_supplier' && g.supplierId && onNavigate && (
                      <button
                        className="btn btn-sm"
                        onClick={() => onNavigate('letters')}
                      >
                        <Mail size={13} /> Письмо
                      </button>
                    )}
                    <span className="badge badge-neutral num">
                      {g.rows.length} поз. · {g.totalQty} ед.
                    </span>
                  </div>
                </div>

                {expanded && (
                  <div className="group-body">
                    {renderRowsTable(g.rows, {
                      showMemoCol: viewMode === 'by_supplier',
                      showSupplierCol: viewMode === 'by_memo',
                    })}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}

      {showAdd && (
        <div className="modal-backdrop" onClick={() => setShowAdd(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <h3 className="card-title">Добавить позицию / новую СЗ</h3>
            <form onSubmit={handleAddItem} style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div className="form-grid-3">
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
                <label className="field-label">Наименование *</label>
                <input
                  className="input"
                  required
                  value={newName}
                  onChange={(e) => setNewName(e.target.value)}
                  placeholder="Например: Перчатки утеплённые"
                />
              </div>

              <div className="form-grid-3">
                <div className="field">
                  <label className="field-label">Размер</label>
                  <input
                    className="input"
                    value={newSize}
                    onChange={(e) => setNewSize(e.target.value)}
                    placeholder="Напр., 52-54/170-176"
                  />
                </div>
                <div className="field">
                  <label className="field-label">Количество *</label>
                  <input
                    className="input"
                    type="number"
                    min="0.01"
                    step="0.01"
                    required
                    value={newQty}
                    onChange={(e) => setNewQty(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label className="field-label">Единица</label>
                  <select className="select" value={newUnit} onChange={(e) => setNewUnit(e.target.value)}>
                    {UNIT_OPTIONS.map((u) => (
                      <option key={u} value={u}>
                        {u}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="grid-2">
                <div className="field">
                  <label className="field-label">Для кого (ФИО / должность)</label>
                  <input
                    className="input"
                    value={newRecipient}
                    onChange={(e) => setNewRecipient(e.target.value)}
                    placeholder="Необязательно"
                  />
                </div>
                <div className="field">
                  <label className="field-label">Примечание</label>
                  <textarea
                    className="textarea drawer-note-input"
                    rows={2}
                    value={newNote}
                    onChange={(e) => setNewNote(e.target.value)}
                    placeholder="Срочно / замена и т.п."
                  />
                </div>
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
      {(() => {
        const drawerRow = drawerState
          ? enriched.find((r) => r.it.id === drawerState.itemId) ?? null
          : null;
        if (!drawerRow || !drawerState) return null;
        return (
          <ProductCardDrawer
            item={drawerRow.it}
            memo={drawerRow.memo}
            supplierName={drawerRow.supplier?.name}
            existingCard={findBestProductCard(drawerRow.it.name, cardsByNormalizedName)}
            initialFocus={drawerState.focus}
            onClose={() => setDrawerState(null)}
            onSaveCard={onSaveCard}
            onDeleteCard={onDeleteCard}
            onUpdateTicketNo={handleUpdateTicketNo}
            onUpdateNotes={handleUpdateNotes}
            onNotify={onNotify}
          />
        );
      })()}
    </>
  );
}
