import { AlertTriangle, CheckCircle2, FileUp, Package, Plus, Warehouse } from 'lucide-react';
import { formatRub, isActiveForOrder, type VaultDocument } from '../core/domain/schema';
import { buildLimitReport, LIMIT_MONTH_NAMES } from '../core/limits/limitEngine';
import { matchSupplierForItem } from '../core/matching/matcher';

interface DashboardViewProps {
  doc: VaultDocument;
  onNavigate: (tab: string) => void;
}

export function DashboardView({ doc, onNavigate }: DashboardViewProps) {
  const activeItems = doc.items.filter((it) => isActiveForOrder(it.status));
  const orderedItems = doc.items.filter(
    (it) => it.status === 'requested' || it.status === 'invoiced' || it.status === 'paid',
  );
  const partialItems = doc.items.filter((it) => it.status === 'partial_received');
  const checkStockItems = activeItems.filter((it) => it.checkStock);

  let unmatchedCount = 0;
  const bySupplier = new Map<string, { name: string; count: number; qty: number }>();
  const supMap = new Map(doc.suppliers.map((s) => [s.id, s]));

  for (const it of activeItems) {
    const m = matchSupplierForItem(it.name, doc.rules, it.overrideSupplierId, it.supplierId);
    if (m.isUnmatched || !m.effectiveSupplierId) {
      unmatchedCount += 1;
      continue;
    }
    const sup = supMap.get(m.effectiveSupplierId);
    const cur = bySupplier.get(m.effectiveSupplierId) ?? {
      name: sup?.name ?? 'Поставщик',
      count: 0,
      qty: 0,
    };
    cur.count += 1;
    cur.qty += it.qty;
    bySupplier.set(m.effectiveSupplierId, cur);
  }

  const limitReport = buildLimitReport(
    doc.items,
    doc.suppliers,
    doc.limits.activeYear,
    doc.limits.monthlyLimitRub,
  );
  const curMonthIdx = new Date().getMonth();
  const limitRows = limitReport.rows
    .map((r) => ({ name: r.supplierName, value: r.months[curMonthIdx] ?? 0 }))
    .sort((a, b) => b.value - a.value)
    .slice(0, 6);

  return (
    <>
      <div className="kpi-grid">
        <div className="kpi-card">
          <span className="kpi-label">К заказу сейчас</span>
          <span className="kpi-value num">{activeItems.length}</span>
          <span className="kpi-sub">позиций войдут в письма поставщикам</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">Уже заказано / в работе</span>
          <span className="kpi-value num" style={{ color: 'var(--success)' }}>
            {orderedItems.length}
          </span>
          <span className="kpi-sub">исключены из новых писем</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">Без поставщика (?)</span>
          <span
            className="kpi-value num"
            style={{ color: unmatchedCount > 0 ? 'var(--danger)' : 'var(--success)' }}
          >
            {unmatchedCount}
          </span>
          <span className="kpi-sub">требуют ручного выбора</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">Недопоставки (УПД)</span>
          <span
            className="kpi-value num"
            style={{ color: partialItems.length > 0 ? 'var(--warn)' : 'var(--text-primary)' }}
          >
            {partialItems.length}
          </span>
          <span className="kpi-sub">частичный приход на склад</span>
        </div>
        <div className="kpi-card">
          <span className="kpi-label">Всего записей в Журнале</span>
          <span className="kpi-value num">{doc.items.length}</span>
          <span className="kpi-sub">{doc.memos.length} служебных записок</span>
        </div>
      </div>

      {doc.items.length === 0 && (
        <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <h3 className="card-title">Рабочее пространство готово</h3>
          <p className="muted" style={{ margin: 0 }}>
            Загрузите вашу текущую таблицу Excel (<code>.xlsx</code>) со всеми 12 листами или
            импортируйте первую служебную записку в формате PDF / DOCX. Все данные останутся строго
            локально в зашифрованном виде.
          </p>
          <div className="toolbar">
            <button className="btn btn-primary" onClick={() => onNavigate('import')}>
              <FileUp size={15} /> Импорт Excel / PDF / DOCX
            </button>
            <button className="btn" onClick={() => onNavigate('requests')}>
              <Plus size={15} /> Добавить заявку вручную
            </button>
          </div>
        </div>
      )}

      {partialItems.length > 0 && (
        <div className="alert alert-warn">
          <AlertTriangle size={17} style={{ flexShrink: 0, marginTop: 2 }} />
          <div>
            <strong>Есть недопоставки ({partialItems.length}):</strong> позиции с частичным приходом
            автоматически добавляются в напоминание в письмах соответствующим поставщикам.{' '}
            <button
              className="btn btn-sm"
              style={{ marginLeft: 8 }}
              onClick={() => onNavigate('letters')}
            >
              Открыть письма
            </button>
          </div>
        </div>
      )}

      {checkStockItems.length > 0 && (
        <div className="alert alert-info">
          <Warehouse size={17} style={{ flexShrink: 0, marginTop: 2 }} />
          <div>
            <strong>Сначала проверить склад ({checkStockItems.length} поз.):</strong>{' '}
            {checkStockItems
              .slice(0, 4)
              .map((i) => `${i.name} (${i.qty} ${i.unit})`)
              .join(', ')}
            {checkStockItems.length > 4 ? ' …' : ''}
          </div>
        </div>
      )}

      <div className="grid-2">
        <div className="card">
          <div className="card-title">
            <span className="row-inline">
              <Package size={16} /> Актуально к заказу по поставщикам
            </span>
            <button className="btn btn-sm" onClick={() => onNavigate('letters')}>
              Письма →
            </button>
          </div>
          {bySupplier.size === 0 ? (
            <div className="muted" style={{ fontSize: 13 }}>
              <CheckCircle2 size={15} style={{ verticalAlign: 'middle', marginRight: 6 }} />
              Нет позиций со статусом «К заказу».
            </div>
          ) : (
            <div className="table-wrap">
              <table className="table">
                <thead>
                  <tr>
                    <th>Поставщик</th>
                    <th style={{ textAlign: 'right' }}>Позиций</th>
                    <th style={{ textAlign: 'right' }}>Сумма кол-ва</th>
                  </tr>
                </thead>
                <tbody>
                  {[...bySupplier.values()]
                    .sort((a, b) => b.count - a.count)
                    .map((row) => (
                      <tr key={row.name}>
                        <td className="pii">{row.name}</td>
                        <td className="num" style={{ textAlign: 'right', fontWeight: 600 }}>
                          {row.count}
                        </td>
                        <td className="num" style={{ textAlign: 'right' }}>
                          {row.qty}
                        </td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="card">
          <div className="card-title">
            <span>
              Лимит без договора ({formatRub(doc.limits.monthlyLimitRub)}/мес.)
            </span>
            <button className="btn btn-sm" onClick={() => onNavigate('limits')}>
              Калькулятор →
            </button>
          </div>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <div style={{ fontSize: 12.5, fontWeight: 600 }}>
                Превышения за {doc.limits.activeYear}: {limitReport.exceedances.length}
              </div>
              {limitReport.exceedances.length === 0 ? (
                <div className="muted" style={{ fontSize: 12.5 }}>
                  Превышений нет
                </div>
              ) : (
                limitReport.exceedances.map((ex) => (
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
                ))
              )}
            </div>
            {limitRows.length === 0 ? (
              <div className="muted">За текущий месяц нет оплаченных/заведённых счетов без договора.</div>
            ) : (
              limitRows.map((row) => {
                const share = row.value / doc.limits.monthlyLimitRub;
                const cls =
                  share >= 1 ? 'danger' : share >= doc.limits.warningThreshold ? 'warn' : 'success';
                return (
                  <div key={row.name} style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                    <div className="row-inline" style={{ justifyContent: 'space-between', fontSize: 12.5 }}>
                      <span className="pii" style={{ fontWeight: 500 }}>
                        {row.name}
                      </span>
                      <span className="num pii">
                        {formatRub(row.value)} ({Math.round(share * 100)}%)
                      </span>
                    </div>
                    <div className={`progress ${cls}`}>
                      <span style={{ width: `${Math.min(share * 100, 100)}%` }} />
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>
    </>
  );
}
