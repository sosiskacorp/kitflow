import { useMemo, useState } from 'react';
import { Calculator, FileDown } from 'lucide-react';
import { formatMoney, formatRub, roundMoney, todayIsoDate, type VaultDocument } from '../core/domain/schema';
import { exportSpecificationToDocx } from '../core/exporters/docxSpecExporter';
import { buildLimitReport, evaluateInvoiceLimit, LIMIT_MONTH_NAMES } from '../core/limits/limitEngine';
import { matchSupplierForItem } from '../core/matching/matcher';
import { downloadBytes } from '../utils/download';

const MONTHS = ['Янв', 'Фев', 'Мар', 'Апр', 'Май', 'Июн', 'Июл', 'Авг', 'Сен', 'Окт', 'Ноя', 'Дек'];

interface LimitSpecViewProps {
  doc: VaultDocument;
  onNotify: (msg: string) => void;
}

export function LimitSpecView({ doc, onNotify }: LimitSpecViewProps) {
  const [calcSupId, setCalcSupId] = useState(doc.suppliers[0]?.id ?? '');
  const [calcDate, setCalcDate] = useState(todayIsoDate());
  const [calcAmount, setCalcAmount] = useState('');
  const [specNumber, setSpecNumber] = useState('1');
  const [deliveryTerm, setDeliveryTerm] = useState(
    '21 (двадцать один) календарный день с момента согласования Спецификации. Допускается досрочная поставка.',
  );
  const [invoiceRef, setInvoiceRef] = useState('');
  const [prices, setPrices] = useState<Record<string, string>>({});
  const [articles, setArticles] = useState<Record<string, string>>({});
  const [excluded, setExcluded] = useState<Set<string>>(new Set());

  const selectedSupplier = doc.suppliers.find((s) => s.id === calcSupId) ?? doc.suppliers[0];
  const memoMap = useMemo(() => new Map(doc.memos.map((m) => [m.id, m])), [doc.memos]);

  const supplierActiveItems = useMemo(() => {
    if (!selectedSupplier) return [];
    return doc.items.filter((it) => {
      if (it.status !== 'to_order' && it.status !== 'requested') return false;
      const m = matchSupplierForItem(it.name, doc.rules, it.overrideSupplierId, it.supplierId);
      return m.effectiveSupplierId === selectedSupplier.id;
    });
  }, [doc.items, doc.rules, selectedSupplier]);

  const specLines = useMemo(() => {
    return supplierActiveItems
      .filter((it) => !excluded.has(it.id))
      .map((it, idx) => ({
        id: it.id,
        index: idx + 1,
        name: it.name,
        size: it.size,
        article: articles[it.id] ?? it.article ?? '',
        unit: it.unit,
        qty: it.qty,
        vatRate: it.vatRate ?? 22,
        unitPriceVat: Number((prices[it.id] ?? '').replace(',', '.')) || it.unitPriceVat || 0,
        department: memoMap.get(it.memoId)?.department,
        memoNumber: memoMap.get(it.memoId)?.number,
      }));
  }, [supplierActiveItems, excluded, articles, prices, memoMap]);

  const specTotal = roundMoney(specLines.reduce((acc, l) => acc + roundMoney(l.qty * l.unitPriceVat), 0));
  const effectiveCheckAmount = Number(calcAmount.replace(',', '.')) || specTotal;

  const decision = evaluateInvoiceLimit({
    supplier: selectedSupplier,
    invoiceDateIso: calcDate,
    amountRub: effectiveCheckAmount,
    items: doc.items,
    settings: doc.limits,
  });

  const report = useMemo(
    () =>
      buildLimitReport(
        doc.items,
        doc.suppliers,
        doc.limits.activeYear,
        doc.limits.monthlyLimitRub,
      ),
    [doc.items, doc.suppliers, doc.limits.activeYear, doc.limits.monthlyLimitRub],
  );

  const handleExportDocx = async () => {
    if (!selectedSupplier || specLines.length === 0) return;
    const bytes = await exportSpecificationToDocx({
      specNumber,
      specDateIso: calcDate,
      deliveryTerm,
      invoiceRef: invoiceRef.trim() || undefined,
      buyerOrg: doc.signature.organization,
      supplier: selectedSupplier,
      lines: specLines,
    });
    const safeSup = selectedSupplier.name.replace(/[^\p{L}\p{N}_-]+/gu, '_');
    downloadBytes(
      bytes,
      `Спецификация_${specNumber}_${safeSup}_${calcDate}.docx`,
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    );
    onNotify('Word-файл Спецификации (.docx) сформирован локально без макросов');
  };

  const verdictAlertClass =
    decision.verdict === 'without_contract'
      ? 'alert-success'
      : decision.verdict === 'specification'
        ? 'alert-info'
        : decision.verdict === 'limit_exceeded_no_contract'
          ? 'alert-danger'
          : 'alert-warn';

  return (
    <>
      <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div className="card-title">
          <span className="row-inline">
            <Calculator size={16} /> Проверка лимита ({formatRub(doc.limits.monthlyLimitRub)}/мес.,{' '}
            {doc.limits.mode === 'per_supplier' ? 'по поставщику' : 'общий'})
          </span>
        </div>

        <div className="limit-grid-3">
          <div className="field">
            <label className="field-label">Поставщик</label>
            <select
              className="select pii"
              value={selectedSupplier?.id ?? ''}
              onChange={(e) => setCalcSupId(e.target.value)}
            >
              {doc.suppliers.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label className="field-label">Дата счёта / спецификации</label>
            <input
              className="input"
              type="date"
              value={calcDate}
              onChange={(e) => setCalcDate(e.target.value)}
            />
          </div>
          <div className="field">
            <label className="field-label">Сумма счёта с НДС, ₽ (пусто = из таблицы)</label>
            <input
              className="input num"
              type="number"
              min="0"
              step="0.01"
              placeholder={specTotal.toFixed(2)}
              value={calcAmount}
              onChange={(e) => setCalcAmount(e.target.value)}
            />
          </div>
        </div>

        <div className={`alert ${verdictAlertClass}`}>
          <div>
            <strong>{decision.message}</strong>
            <div style={{ fontSize: 12, marginTop: 3 }}>
              Уже использовано без договора в месяце:{' '}
              <span className="num pii">{formatRub(decision.usedInMonthRub)}</span>{' '}
              · Остаток до счёта:{' '}
              <span className="num pii">{formatRub(decision.remainingBeforeRub)}</span>
            </div>
          </div>
        </div>
      </div>

      <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
        <div className="card-title">
          <span>Конструктор Спецификации Word (.docx, без макросов VBA)</span>
          <button
            className="btn btn-primary btn-sm"
            disabled={!selectedSupplier || specLines.length === 0}
            onClick={() => void handleExportDocx()}
          >
            <FileDown size={14} /> Скачать .docx
          </button>
        </div>

        <div className="spec-grid-3">
          <div className="field">
            <label className="field-label">№ спецификации</label>
            <input className="input" value={specNumber} onChange={(e) => setSpecNumber(e.target.value)} />
          </div>
          <div className="field">
            <label className="field-label">Счёт-основание (для себя)</label>
            <input
              className="input"
              value={invoiceRef}
              onChange={(e) => setInvoiceRef(e.target.value)}
              placeholder="Счёт № ... от ..."
            />
          </div>
          <div className="field">
            <label className="field-label">Срок поставки (текст в документ)</label>
            <input
              className="input"
              value={deliveryTerm}
              onChange={(e) => setDeliveryTerm(e.target.value)}
            />
          </div>
        </div>

        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th style={{ width: 32 }}>Вкл.</th>
                <th>Позиция / СЗ</th>
                <th>Размер</th>
                <th style={{ width: 110 }}>Артикул</th>
                <th style={{ textAlign: 'right' }}>Кол-во</th>
                <th style={{ width: 125 }}>Цена с НДС, ₽</th>
                <th style={{ textAlign: 'right' }}>Сумма с НДС, ₽</th>
              </tr>
            </thead>
            <tbody>
              {supplierActiveItems.length === 0 ? (
                <tr>
                  <td colSpan={7} className="muted" style={{ textAlign: 'center', padding: 20 }}>
                    У выбранного поставщика нет активных позиций («К заказу» / «Заказано»).
                  </td>
                </tr>
              ) : (
                supplierActiveItems.map((it) => {
                  const isExcluded = excluded.has(it.id);
                  const unitPrice = Number((prices[it.id] ?? '').replace(',', '.')) || it.unitPriceVat || 0;
                  const memo = memoMap.get(it.memoId);
                  return (
                    <tr key={it.id} style={{ opacity: isExcluded ? 0.5 : 1 }}>
                      <td>
                        <input
                          type="checkbox"
                          checked={!isExcluded}
                          onChange={() =>
                            setExcluded((prev) => {
                              const next = new Set(prev);
                              if (next.has(it.id)) next.delete(it.id);
                              else next.add(it.id);
                              return next;
                            })
                          }
                        />
                      </td>
                      <td>
                        <div>{it.name}</div>
                        <div className="muted" style={{ fontSize: 11 }}>
                          СЗ {memo?.number} {memo?.department ? `(${memo.department})` : ''}
                        </div>
                      </td>
                      <td>{it.size || '—'}</td>
                      <td>
                        <input
                          className="input"
                          style={{ padding: '4px 6px', fontSize: 12 }}
                          value={articles[it.id] ?? it.article ?? ''}
                          onChange={(e) => setArticles({ ...articles, [it.id]: e.target.value })}
                        />
                      </td>
                      <td className="num" style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                        {it.qty} {it.unit}
                      </td>
                      <td>
                        <input
                          className="input num"
                          type="number"
                          min="0"
                          step="0.01"
                          style={{ padding: '4px 6px', fontSize: 12 }}
                          placeholder="0.00"
                          value={prices[it.id] ?? (it.unitPriceVat ? String(it.unitPriceVat) : '')}
                          onChange={(e) => setPrices({ ...prices, [it.id]: e.target.value })}
                        />
                      </td>
                      <td className="num pii" style={{ textAlign: 'right', fontWeight: 600 }}>
                        {formatMoney(roundMoney(it.qty * unitPrice))}
                      </td>
                    </tr>
                  );
                })
              )}
              <tr>
                <td colSpan={6} style={{ textAlign: 'right', fontWeight: 700 }}>
                  ИТОГО с НДС по выбранным позициям:
                </td>
                <td className="num pii" style={{ textAlign: 'right', fontWeight: 700 }}>
                  {formatRub(specTotal)}
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <div className="card">
        <div className="card-title">
          Превышения лимита за {report.year}: {report.exceedances.length}
        </div>
        {report.exceedances.length === 0 ? (
          <div className="muted" style={{ fontSize: 13 }}>
            Превышений нет
          </div>
        ) : (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            {report.exceedances.map((ex) => (
              <div
                key={`${ex.supplierId}-${ex.monthIdx}`}
                className="row-inline"
                style={{ justifyContent: 'space-between', fontSize: 12.5, color: 'var(--danger)' }}
              >
                <span className="pii" style={{ fontWeight: 500 }}>
                  {ex.supplierName} · {LIMIT_MONTH_NAMES[ex.monthIdx]}
                </span>
                <span className="num pii">
                  {formatRub(ex.amount)} ({Math.round(ex.share * 100)}%)
                </span>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="card">
        <div className="card-title">Использование лимита по месяцам ({report.year}, без договора, ₽)</div>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Поставщик</th>
                {MONTHS.map((m) => (
                  <th key={m} style={{ textAlign: 'right' }}>
                    {m}
                  </th>
                ))}
                <th style={{ textAlign: 'right' }}>За год</th>
              </tr>
            </thead>
            <tbody>
              {report.rows.map((r) => (
                <tr key={r.supplierId}>
                  <td className="pii" style={{ whiteSpace: 'nowrap' }}>
                    {r.supplierName}
                  </td>
                  {r.months.map((v, idx) => {
                    const over = v > doc.limits.monthlyLimitRub;
                    const warn = !over && v >= doc.limits.monthlyLimitRub * doc.limits.warningThreshold;
                    return (
                      <td
                        key={idx}
                        className="num pii"
                        style={{
                          textAlign: 'right',
                          color: over ? 'var(--danger)' : warn ? 'var(--warn)' : undefined,
                          fontWeight: over || warn ? 700 : undefined,
                        }}
                      >
                        {v > 0 ? formatMoney(v) : '—'}
                      </td>
                    );
                  })}
                  <td className="num pii" style={{ textAlign: 'right', fontWeight: 700 }}>
                    {formatMoney(r.yearTotal)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        {(report.missingDateCount > 0 || report.unspecifiedFormCount > 0) && (
          <div className="muted" style={{ fontSize: 12, marginTop: 8 }}>
            Без распознанной даты счёта: {report.missingDateCount} · Без отметки «без договора /
            спецификация»: {report.unspecifiedFormCount}
          </div>
        )}
      </div>
    </>
  );
}
