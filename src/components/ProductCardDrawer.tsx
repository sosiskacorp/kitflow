import React, { useEffect, useState } from 'react';
import {
  Bookmark,
  ClipboardPaste,
  ExternalLink,
  ImagePlus,
  Package,
  Save,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import {
  buildSupplierBookmarklet,
  compressImageBlob,
  computeProductCardId,
  normalizeProductName,
  parseClippedProduct,
} from '../core/domain/productCards';
import type { LineItem, ProductCard } from '../core/domain/schema';

interface ProductCardDrawerProps {
  item: LineItem;
  existingCard?: ProductCard;
  onClose: () => void;
  onSaveCard: (card: ProductCard) => Promise<void>;
  onDeleteCard: (cardId: string) => Promise<void>;
  onUpdateTicketNo: (itemId: string, ticketNo: string) => Promise<void>;
  onNotify: (msg: string) => void;
}

export function ProductCardDrawer({
  item,
  existingCard,
  onClose,
  onSaveCard,
  onDeleteCard,
  onUpdateTicketNo,
  onNotify,
}: ProductCardDrawerProps) {
  const normalizedName = normalizeProductName(item.name);
  const [ticketNo, setTicketNo] = useState(item.ticketNo ?? '');
  const [displayName, setDisplayName] = useState(existingCard?.displayName ?? item.name);
  const [article, setArticle] = useState(existingCard?.article ?? item.article ?? '');
  const [sourceUrl, setSourceUrl] = useState(existingCard?.sourceUrl ?? '');
  const [description, setDescription] = useState(existingCard?.description ?? '');
  const [specs, setSpecs] = useState(existingCard?.specs ?? '');
  const [imageDataUrl, setImageDataUrl] = useState(existingCard?.imageDataUrl ?? '');
  const [saving, setSaving] = useState(false);

  const bookmarkletCode = buildSupplierBookmarklet();

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  const handleImageFile = async (blob: Blob) => {
    try {
      const compressed = await compressImageBlob(blob, 480, 0.78);
      setImageDataUrl(compressed);
      onNotify('Изображение сжато и добавлено в карточку');
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Не удалось обработать изображение');
    }
  };

  const handlePaste = (e: React.ClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    for (const clip of Array.from(items)) {
      if (clip.type.startsWith('image/')) {
        const blob = clip.getAsFile();
        if (blob) {
          e.preventDefault();
          void handleImageFile(blob);
          return;
        }
      }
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
      if (parsed.imageDataUrl) setImageDataUrl(parsed.imageDataUrl);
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
      if (trimmedTicket !== (item.ticketNo ?? '')) {
        await onUpdateTicketNo(item.id, trimmedTicket);
      }
      const id = existingCard?.id ?? (await computeProductCardId(normalizedName));
      const card: ProductCard = {
        id,
        normalizedName,
        displayName: displayName.trim() || item.name,
        article: article.trim() || undefined,
        description: description.trim() || undefined,
        specs: specs.trim() || undefined,
        sourceUrl: sourceUrl.trim() || undefined,
        imageDataUrl: imageDataUrl.trim() || undefined,
        updatedAt: new Date().toISOString(),
      };
      await onSaveCard(card);
      onClose();
    } catch (err) {
      onNotify(err instanceof Error ? err.message : 'Не удалось сохранить карточку');
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="drawer-backdrop" onClick={onClose}>
      <div
        className="drawer-panel"
        onClick={(e) => e.stopPropagation()}
        onPaste={handlePaste}
        role="dialog"
        aria-label="Карточка товара"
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

          <div className="paste-zone">
            {imageDataUrl ? (
              <div style={{ display: 'flex', gap: 12, alignItems: 'center', width: '100%' }}>
                <img
                  src={imageDataUrl}
                  alt={displayName}
                  style={{
                    width: 88,
                    height: 88,
                    objectFit: 'contain',
                    background: '#fff',
                    borderRadius: 8,
                    border: '1px solid var(--border)',
                    flexShrink: 0,
                  }}
                />
                <div style={{ display: 'flex', flexDirection: 'column', gap: 6, flex: 1 }}>
                  <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                    Фото прикреплено (подтянется ко всем размерам этого товара)
                  </span>
                  <div className="toolbar">
                    <label className="btn btn-sm" style={{ cursor: 'pointer' }}>
                      <ImagePlus size={13} /> Заменить
                      <input
                        type="file"
                        accept="image/*"
                        style={{ display: 'none' }}
                        onChange={(e) => {
                          const f = e.target.files?.[0];
                          if (f) void handleImageFile(f);
                        }}
                      />
                    </label>
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ color: 'var(--danger)' }}
                      onClick={() => setImageDataUrl('')}
                    >
                      Убрать
                    </button>
                  </div>
                </div>
              </div>
            ) : (
              <div style={{ display: 'flex', alignItems: 'center', gap: 12, width: '100%' }}>
                <div className="thumb-empty">
                  <Package size={24} />
                </div>
                <div style={{ flex: 1 }}>
                  <div style={{ fontSize: 12.5, fontWeight: 600 }}>Фото товара</div>
                  <div className="muted" style={{ fontSize: 11.5 }}>
                    Скопируйте картинку с сайта поставщика и нажмите <strong>Ctrl+V</strong> прямо
                    сюда — или выберите файл.
                  </div>
                </div>
                <label className="btn btn-sm" style={{ cursor: 'pointer' }}>
                  <ImagePlus size={14} /> Файл
                  <input
                    type="file"
                    accept="image/*"
                    style={{ display: 'none' }}
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) void handleImageFile(f);
                    }}
                  />
                </label>
              </div>
            )}
          </div>

          <div className="toolbar">
            <button type="button" className="btn btn-sm" onClick={() => void handlePasteFromBookmarklet()}>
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

          <div className="grid-2" style={{ gridTemplateColumns: '1.4fr 1fr' }}>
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
            <summary style={{ cursor: 'pointer', color: 'var(--text-secondary)', display: 'flex', alignItems: 'center', gap: 5 }}>
              <Bookmark size={13} /> Кнопка-закладка для автопарсинга с любого сайта поставщика
            </summary>
            <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div className="muted">
                1. Скопируйте код ниже и создайте закладку на панели браузера (вставьте код в поле URL).<br />
                2. На странице любого товара нажмите эту закладку → вернитесь сюда и нажмите{' '}
                <strong>«Вставить данные со страницы поставщика»</strong>.
              </div>
              <div className="toolbar">
                <button type="button" className="btn btn-sm" onClick={() => void handleCopyBookmarklet()}>
                  Скопировать код закладки
                </button>
              </div>
            </div>
          </details>

          <div className="drawer-footer">
            {existingCard && (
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
