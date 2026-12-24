import React, { useEffect, useRef, useState } from 'react';
import {
  Bookmark,
  ClipboardPaste,
  Copy,
  ExternalLink,
  Save,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import {
  buildSupplierBookmarklet,
  computeProductCardId,
  normalizeProductName,
  parseClippedProduct,
} from '../core/domain/productCards';
import {
  formatRuDate,
  STATUS_META,
  type LineItem,
  type ProductCard,
  type RequestMemo,
} from '../core/domain/schema';

interface ProductCardDrawerProps {
  item: LineItem;
  memo?: RequestMemo;
  supplierName?: string;
  existingCard?: ProductCard;
  initialFocus?: 'notes' | 'card';
  onClose: () => void;
  onSaveCard?: (card: ProductCard) => Promise<void>;
  onDeleteCard?: (cardId: string) => Promise<void>;
  onUpdateTicketNo?: (itemId: string, ticketNo: string) => Promise<void>;
  onUpdateNotes?: (
    itemId: string,
    patch: { note?: string; journalComment?: string },
  ) => Promise<void>;
  onNotify: (msg: string) => void;
}

export function ProductCardDrawer({
  item,
  memo,
  supplierName,
  existingCard,
  initialFocus = 'card',
  onClose,
  onSaveCard,
  onDeleteCard,
  onUpdateTicketNo,
  onUpdateNotes,
  onNotify,
}: ProductCardDrawerProps) {
  const normalizedName = normalizeProductName(item.name);
  const [ticketNo, setTicketNo] = useState(item.ticketNo ?? '');
  const [note, setNote] = useState(item.note ?? '');
  const [journalComment, setJournalComment] = useState(item.journalComment ?? '');
  const [displayName, setDisplayName] = useState(existingCard?.displayName ?? item.name);
  const [article, setArticle] = useState(existingCard?.article ?? item.article ?? '');
  const [sourceUrl, setSourceUrl] = useState(existingCard?.sourceUrl ?? '');
  const [description, setDescription] = useState(existingCard?.description ?? '');
  const [specs, setSpecs] = useState(existingCard?.specs ?? '');
  const [saving, setSaving] = useState(false);

  const noteTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const bookmarkletCode = buildSupplierBookmarklet();

  useEffect(() => {
    setTicketNo(item.ticketNo ?? '');
    setNote(item.note ?? '');
    setJournalComment(item.journalComment ?? '');
    setDisplayName(existingCard?.displayName ?? item.name);
    setArticle(existingCard?.article ?? item.article ?? '');
    setSourceUrl(existingCard?.sourceUrl ?? '');
    setDescription(existingCard?.description ?? '');
    setSpecs(existingCard?.specs ?? '');
  }, [item.id, item.name, item.article, item.ticketNo, item.note, item.journalComment, existingCard]);

  useEffect(() => {
    if (initialFocus === 'notes') {
      noteTextareaRef.current?.focus();
    }
  }, [initialFocus, item.id]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const handleCopyText = async (text: string, label: string) => {
    try {
      await navigator.clipboard.writeText(text);
      onNotify(`${label} скопировано`);
    } catch {
      onNotify('Не удалось скопировать — выделите текст вручную.');
    }
  };

  const handlePasteFromBookmarklet = async () => {
    try {
      const text = await navigator.clipboard.readText();
      const parsed = parseClippedProduct(text);
      if (!parsed) {
        onNotify('В буфере нет данных от закладки или ссылки https://...');
        return;
      }
      if (parsed.displayName && !existingCard?.displayName) setDisplayName(parsed.displayName);
      if (parsed.article) setArticle(parsed.article);
      if (parsed.description) setDescription(parsed.description);
      if (parsed.specs) setSpecs(parsed.specs);
      if (parsed.sourceUrl) setSourceUrl(parsed.sourceUrl);
      onNotify('Данные со страницы поставщика подставлены!');
    } catch {
      onNotify('Разрешите доступ к буферу обмена или вставьте через Ctrl+V');
    }
  };

  const handleCopyBookmarklet = async () => {
    try {
      await navigator.clipboard.writeText(bookmarkletCode);
      onNotify('Код закладки скопирован! Создайте закладку в браузере и вставьте в поле URL.');
    } catch {
      onNotify('Не удалось скопировать — выделите код вручную.');
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    try {
      const trimmedTicket = ticketNo.trim();
      const ticketChanged = trimmedTicket !== (item.ticketNo ?? '');
      if (onUpdateTicketNo && ticketChanged) {
        await onUpdateTicketNo(item.id, trimmedTicket);
      }

      const trimmedNote = note.trim();
      const trimmedJournal = journalComment.trim();
      const notesChanged =
        trimmedNote !== (item.note ?? '').trim() ||
        trimmedJournal !== (item.journalComment ?? '').trim();
      if (onUpdateNotes && notesChanged) {
        await onUpdateNotes(item.id, {
          note: trimmedNote || undefined,
          journalComment: trimmedJournal || undefined,
        });
      }

      const shouldSaveCard =
        Boolean(onSaveCard) &&
        (Boolean(existingCard) ||
          displayName.trim() !== item.name.trim() ||
          article.trim() !== (item.article ?? '').trim() ||
          sourceUrl.trim() !== '' ||
          description.trim() !== '' ||
          specs.trim() !== '');

      if (onSaveCard && shouldSaveCard) {
        const id = existingCard?.id ?? (await computeProductCardId(normalizedName));
        const card: ProductCard = {
          id,
          normalizedName,
          displayName: displayName.trim() || item.name,
          article: article.trim() || undefined,
          description: description.trim() || undefined,
          specs: specs.trim() || undefined,
          sourceUrl: sourceUrl.trim() || undefined,
          imageDataUrl: undefined,
          updatedAt: new Date().toISOString(),
        };
        await onSaveCard(card);
      } else if (ticketChanged && !notesChanged) {
        onNotify('Сохранено');
      }

      onClose();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Не удалось сохранить изменения');
    } finally {
      setSaving(false);
    }
  };

  const statusMeta = STATUS_META[item.status];
  const memoSummary = [memo?.number, formatRuDate(memo?.date), memo?.department]
    .filter(Boolean)
    .join(' · ');

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <div
        className="drawer-panel"
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-label="Позиция и комментарии"
      >
        <div className="drawer-header">
          <div style={{ minWidth: 0 }}>
            <div style={{ fontSize: 16, fontWeight: 700, lineHeight: 1.3 }}>
              {item.name}
            </div>
            <div className="muted" style={{ fontSize: 11.5, marginTop: 2 }}>
              Ключ каталога: <code>{normalizedName || '—'}</code>
            </div>
          </div>
          <button type="button" className="btn btn-sm" onClick={onClose} aria-label="Закрыть">
            <X size={16} />
          </button>
        </div>

        <form onSubmit={(e) => void handleSave(e)} className="drawer-body">
          <div className="drawer-context-strip">
            <span className={`badge badge-${statusMeta.tone}`}>{statusMeta.label}</span>
            <span className="meta-chip">
              {item.qty} {item.unit}
            </span>
            {item.size && <span className="meta-chip">р. {item.size}</span>}
            {memoSummary && <span className="meta-chip">{memoSummary}</span>}
            {supplierName && <span className="meta-chip pii">{supplierName}</span>}
            {item.invoiceNo && <span className="meta-chip">Счёт: {item.invoiceNo}</span>}
            {item.updNo && <span className="meta-chip">УПД: {item.updNo}</span>}
            {item.contractSpec && <span className="meta-chip">Спец.: {item.contractSpec}</span>}
          </div>

          <div className="drawer-section-title">Комментарии к позиции</div>

          <div className="field">
            <div className="row-inline" style={{ justifyContent: 'space-between' }}>
              <label className="field-label" htmlFor="drawer-note">
                Примечание к заявке
              </label>
              {note.trim() && (
                <button
                  type="button"
                  className="item-comment-btn"
                  onClick={() => void handleCopyText(note, 'Примечание')}
                >
                  <Copy size={11} /> Копировать
                </button>
              )}
            </div>
            <textarea
              ref={noteTextareaRef}
              id="drawer-note"
              className="textarea drawer-note-input"
              rows={3}
              value={note}
              readOnly={!onUpdateNotes}
              onChange={(e) => setNote(e.target.value)}
              placeholder="Срочно, замена, уточнения по размеру или доставке..."
            />
          </div>

          <div className="field">
            <div className="row-inline" style={{ justifyContent: 'space-between' }}>
              <label className="field-label" htmlFor="drawer-journal-comment">
                Комментарий журнала / закупки
              </label>
              {journalComment.trim() && (
                <button
                  type="button"
                  className="item-comment-btn"
                  onClick={() => void handleCopyText(journalComment, 'Комментарий журнала')}
                >
                  <Copy size={11} /> Копировать
                </button>
              )}
            </div>
            <textarea
              id="drawer-journal-comment"
              className="textarea drawer-note-input"
              rows={3}
              value={journalComment}
              readOnly={!onUpdateNotes}
              onChange={(e) => setJournalComment(e.target.value)}
              placeholder="Сведения по счёту, УПД, ЗнРДС, срокам поставки..."
            />
          </div>

          {onUpdateTicketNo && (
            <div className="field">
              <label className="field-label" htmlFor="drawer-ticket">
                № заявки с хелпдеска (ОВС / HD)
              </label>
              <input
                id="drawer-ticket"
                className="input"
                value={ticketNo}
                onChange={(e) => setTicketNo(e.target.value)}
                placeholder="Например: HD-12345 или 45892"
              />
            </div>
          )}

          {onSaveCard && (
            <>
              <div className="drawer-section-title">Карточка товара в справочнике</div>

              <div className="toolbar">
                <button
                  type="button"
                  className="btn btn-sm"
                  onClick={() => void handlePasteFromBookmarklet()}
                >
                  <ClipboardPaste size={14} /> Вставить данные с сайта
                </button>
                <a
                  className="btn btn-sm"
                  href={`https://yandex.ru/search/?text=${encodeURIComponent(`${item.name} характеристики артикул`)}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{ textDecoration: 'none' }}
                >
                  <Search size={14} /> Найти в интернете
                </a>
                {sourceUrl && /^https?:\/\//i.test(sourceUrl) && (
                  <a
                    className="btn btn-sm"
                    href={sourceUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    style={{ textDecoration: 'none' }}
                  >
                    <ExternalLink size={14} /> Открыть сайт
                  </a>
                )}
              </div>

              <div className="drawer-grid-2">
                <div className="field">
                  <label className="field-label" htmlFor="drawer-title">
                    Название в карточке
                  </label>
                  <input
                    id="drawer-title"
                    className="input"
                    value={displayName}
                    onChange={(e) => setDisplayName(e.target.value)}
                  />
                </div>
                <div className="field">
                  <label className="field-label" htmlFor="drawer-article">
                    Артикул
                  </label>
                  <input
                    id="drawer-article"
                    className="input"
                    value={article}
                    onChange={(e) => setArticle(e.target.value)}
                    placeholder="Напр. DG-043"
                  />
                </div>
              </div>

              <div className="field">
                <label className="field-label" htmlFor="drawer-url">
                  Ссылка на сайт поставщика
                </label>
                <input
                  id="drawer-url"
                  className="input"
                  type="url"
                  value={sourceUrl}
                  onChange={(e) => setSourceUrl(e.target.value)}
                  placeholder="https://..."
                />
              </div>

              <div className="field">
                <label className="field-label" htmlFor="drawer-desc">
                  Описание
                </label>
                <textarea
                  id="drawer-desc"
                  className="textarea"
                  style={{ fontFamily: 'var(--font-sans)' }}
                  rows={3}
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  placeholder="Краткое описание товара с сайта поставщика..."
                />
              </div>

              <div className="field">
                <label className="field-label" htmlFor="drawer-specs">
                  Характеристики / ГОСТ / защитные свойства
                </label>
                <textarea
                  id="drawer-specs"
                  className="textarea"
                  style={{ fontFamily: 'var(--font-sans)' }}
                  rows={2}
                  value={specs}
                  onChange={(e) => setSpecs(e.target.value)}
                  placeholder="ТР ТС 019/2011, ГОСТ, материал..."
                />
              </div>

              <details style={{ fontSize: 12 }}>
                <summary
                  style={{
                    cursor: 'pointer',
                    color: 'var(--text-secondary)',
                    display: 'flex',
                    alignItems: 'center',
                    gap: 5,
                  }}
                >
                  <Bookmark size={13} /> Кнопка-закладка для автопарсинга с любого сайта поставщика
                </summary>
                <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
                  <div className="muted">
                    1. Скопируйте код ниже и создайте закладку на панели браузера (вставьте код в
                    поле URL).
                    <br />
                    2. На странице любого товара нажмите эту закладку → вернитесь сюда и нажмите{' '}
                    <strong>«Вставить данные со страницы поставщика»</strong>.
                  </div>
                  <div className="toolbar">
                    <button
                      type="button"
                      className="btn btn-sm"
                      onClick={() => void handleCopyBookmarklet()}
                    >
                      Скопировать код закладки
                    </button>
                  </div>
                </div>
              </details>
            </>
          )}

          <div className="drawer-footer">
            {existingCard && onDeleteCard && (
              <button
                type="button"
                className="btn btn-danger btn-sm"
                onClick={() => {
                  void onDeleteCard(existingCard.id).then(onClose);
                }}
              >
                <Trash2 size={14} /> Удалить карточку
              </button>
            )}
            <div className="spacer" />
            <button type="button" className="btn" onClick={onClose}>
              Отмена
            </button>
            <button type="submit" className="btn btn-primary" disabled={saving}>
              <Save size={14} /> {saving ? 'Сохранение...' : 'Сохранить'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
