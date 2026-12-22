import { useMemo, useState } from 'react';
import { Check, Copy, Download, Mail, Send } from 'lucide-react';
import { todayIsoDate, type VaultDocument } from '../core/domain/schema';
import {
  buildEmlContent,
  buildMailtoHref,
  buildOrderBaskets,
  generateSupplierLetter,
} from '../core/letters/letterGenerator';
import { copyToClipboard, downloadText } from '../utils/download';

interface OrdersLettersViewProps {
  doc: VaultDocument;
  onUpdateDoc: (
    updater: (prev: VaultDocument) => VaultDocument,
    audit?: { action: string; entityType: string; entityId: string; summary: string },
  ) => Promise<void>;
  onNotify: (msg: string) => void;
}

export function OrdersLettersView({ doc, onUpdateDoc, onNotify }: OrdersLettersViewProps) {
  const baskets = useMemo(
    () =>
      buildOrderBaskets({
        items: doc.items,
        suppliers: doc.suppliers,
        rules: doc.rules,
      }),
    [doc.items, doc.suppliers, doc.rules],
  );

  const [selectedSupId, setSelectedSupId] = useState<string>('');
  const [includePartial, setIncludePartial] = useState(true);
  const [copied, setCopied] = useState(false);

  const activeGroup =
    baskets.find((g) => g.supplier.id === selectedSupId) ?? baskets[0] ?? null;

  const letter = activeGroup
    ? generateSupplierLetter({
        group: activeGroup,
        memos: doc.memos,
        signature: doc.signature,
        includePartialReminder: includePartial,
      })
    : null;

  const handleCopy = async () => {
    if (!letter) return;
    const ok = await copyToClipboard(letter.body);
    if (ok) {
      setCopied(true);
      onNotify('Текст письма скопирован в буфер обмена');
      setTimeout(() => setCopied(false), 2000);
    }
  };

  const handleDownloadEml = () => {
    if (!letter || !activeGroup) return;
    const eml = buildEmlContent(letter);
    const safeName = activeGroup.supplier.name.replace(/[^\p{L}\p{N}_-]+/gu, '_');
    downloadText(eml, `Заявка_${safeName}_${todayIsoDate()}.eml`, 'message/rfc822;charset=utf-8');
    onNotify('Черновик письма (.eml) скачан');
  };

  const handleMarkRequested = async () => {
    if (!letter || !activeGroup || letter.itemIds.length === 0) return;
    const ids = new Set(letter.itemIds);
    const today = todayIsoDate();
    await onUpdateDoc(
      (prev) => ({
        ...prev,
        items: prev.items.map((it) =>
          ids.has(it.id)
            ? {
                ...it,
                status: 'requested',
                supplierId: activeGroup.supplier.id,
                requestedDate: today,
                updatedAt: new Date().toISOString(),
              }
            : it,
        ),
      }),
      {
        action: 'ORDER_REQUESTED',
        entityType: 'supplier',
        entityId: activeGroup.supplier.id,
        summary: `Отмечено заказано (${letter.itemIds.length} поз.) у «${activeGroup.supplier.name}»`,
      },
    );
    onNotify(`Помечено «Запрос отправлен (заказано)»: ${letter.itemIds.length} поз.`);
  };

  if (baskets.length === 0) {
    return (
      <div className="card">
        <h3 className="card-title">Заказ по поставщикам и письма</h3>
        <p className="muted" style={{ margin: 0 }}>
          Сейчас нет активных позиций со статусом «К заказу» или недопоставок. Переведите нужные
          строки в статус «К заказу» в разделе «Заявки» или импортируйте новую СЗ.
        </p>
      </div>
    );
  }

  return (
    <div className="grid-2" style={{ gridTemplateColumns: 'minmax(260px, 0.8fr) minmax(380px, 1.8fr)' }}>
      <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        <div className="card-title">Поставщики ({baskets.length})</div>
        {baskets.map((g) => {
          const isActive = activeGroup?.supplier.id === g.supplier.id;
          return (
            <button
              key={g.supplier.id}
              className={`nav-btn ${isActive ? 'active' : ''}`}
              style={{
                border: '1px solid var(--border)',
                background: isActive ? 'var(--accent-soft)' : 'var(--bg-surface)',
              }}
              onClick={() => setSelectedSupId(g.supplier.id)}
            >
              <div style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
                <span className="pii" style={{ fontSize: 13, fontWeight: 600 }}>
                  {g.supplier.name}
                </span>
                <span className="muted" style={{ fontSize: 11.5 }}>
                  К заказу: {g.items.length} поз. ({g.totalQty} ед.)
                  {g.partialDeliveries.length > 0 ? ` · недопоставка: ${g.partialDeliveries.length}` : ''}
                </span>
              </div>
            </button>
          );
        })}
      </div>

      {activeGroup && letter && (
        <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div className="card-title">
            <span className="pii">{activeGroup.supplier.name}</span>
            <span className="badge badge-info">{letter.itemIds.length} поз. к заказу</span>
          </div>

          <div className="grid-2" style={{ gridTemplateColumns: '1fr 1fr' }}>
            <div className="field">
              <label className="field-label">E-mail поставщика</label>
              <div className="input pii" style={{ background: 'var(--bg-subtle)' }}>
                {letter.to || 'не указан (заполните в «Справочник → Поставщики»)'}
              </div>
            </div>
            <div className="field">
              <label className="field-label">Тема письма</label>
              <div className="input" style={{ background: 'var(--bg-subtle)' }}>
                {letter.subject}
              </div>
            </div>
          </div>

          <label className="row-inline" style={{ fontSize: 12.5 }}>
            <input
              type="checkbox"
              checked={includePartial}
              onChange={(e) => setIncludePartial(e.target.checked)}
            />
            <span>Добавлять блок напоминания о недопоставленных позициях (УПД)</span>
          </label>

          <textarea
            className="textarea pii"
            rows={18}
            readOnly
            value={letter.body}
          />

          <div className="toolbar">
            <button className="btn btn-primary" onClick={() => void handleCopy()}>
              {copied ? <Check size={15} /> : <Copy size={15} />}
              {copied ? 'Скопировано' : 'Копировать текст'}
            </button>
            <a className="btn" href={buildMailtoHref(letter)}>
              <Mail size={15} /> Открыть в почте
            </a>
            <button className="btn" onClick={handleDownloadEml}>
              <Download size={15} /> Скачать .eml
            </button>
            <div className="spacer" />
            {letter.itemIds.length > 0 && (
              <button className="btn" onClick={() => void handleMarkRequested()}>
                <Send size={15} /> Отметить все «Заказано»
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
