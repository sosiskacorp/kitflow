import { useMemo, useState } from 'react';
import { CheckCircle2 } from 'lucide-react';
import type { VaultDocument } from '../core/domain/schema';
import {
  checkTable,
  TABLE_ISSUE_KINDS,
  TABLE_ISSUE_META,
  type TableIssue,
  type TableIssueKind,
} from '../core/validation/tableCheck';

interface CheckViewProps {
  doc: VaultDocument;
}

const SEVERITY_TONE: Record<TableIssue['severity'], string> = {
  error: 'badge-danger',
  warn: 'badge-warn',
  info: 'badge-info',
};

export function CheckView({ doc }: CheckViewProps) {
  const [kindFilter, setKindFilter] = useState<TableIssueKind | 'all'>('all');

  const { issues, counts } = useMemo(() => checkTable(doc), [doc]);
  const activeKinds = useMemo(
    () => TABLE_ISSUE_KINDS.filter((k) => counts[k] > 0),
    [counts],
  );
  const visible = useMemo(
    () => (kindFilter === 'all' ? issues : issues.filter((i) => i.kind === kindFilter)),
    [issues, kindFilter],
  );

  if (issues.length === 0) {
    return (
      <div className="alert alert-success" role="status">
        <CheckCircle2 size={16} style={{ flexShrink: 0 }} />
        <span>Замечаний нет — таблица в порядке.</span>
      </div>
    );
  }

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
      <div className="card">
        <div
          className="row-inline"
          style={{ justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}
        >
          <div style={{ fontSize: 15, fontWeight: 600 }}>Замечаний: {issues.length}</div>
          <span className="muted" style={{ fontSize: 12 }}>
            Проверено позиций: {doc.items.length}
          </span>
        </div>

        <div className="kpi-grid" style={{ marginTop: 12 }}>
          {activeKinds.map((kind) => {
            const meta = TABLE_ISSUE_META[kind];
            const active = kindFilter === kind;
            return (
              <button
                key={kind}
                type="button"
                className="kpi-card"
                onClick={() => setKindFilter(active ? 'all' : kind)}
                title={active ? 'Показать все замечания' : 'Показать только этот вид'}
                style={{
                  textAlign: 'left',
                  cursor: 'pointer',
                  border: active ? '1px solid var(--accent)' : '1px solid var(--border)',
                }}
              >
                <span className="kpi-label">{meta.label}</span>
                <span className="kpi-value num">{counts[kind]}</span>
                <span className="kpi-sub">
                  {meta.severity === 'error'
                    ? 'ошибка'
                    : meta.severity === 'warn'
                      ? 'предупреждение'
                      : 'к сведению'}
                </span>
              </button>
            );
          })}
        </div>

        <div className="row-inline" style={{ marginTop: 12, gap: 8, flexWrap: 'wrap' }}>
          <span className="muted" style={{ fontSize: 12 }}>
            Фильтр:
          </span>
          <button
            type="button"
            className={`badge ${kindFilter === 'all' ? 'badge-info' : 'badge-neutral'}`}
            onClick={() => setKindFilter('all')}
            style={{ cursor: 'pointer', border: 0 }}
          >
            Все ({issues.length})
          </button>
          {activeKinds.map((kind) => (
            <button
              key={kind}
              type="button"
              className={`badge ${kindFilter === kind ? 'badge-info' : 'badge-neutral'}`}
              onClick={() => setKindFilter(kind)}
              style={{ cursor: 'pointer', border: 0 }}
            >
              {TABLE_ISSUE_META[kind].label} ({counts[kind]})
            </button>
          ))}
        </div>
      </div>

      <div className="card" style={{ padding: 0 }}>
        <div className="table-wrap" style={{ border: 0 }}>
          <table className="table">
            <thead>
              <tr>
                <th style={{ width: 150 }}>№ заявки</th>
                <th>Наименование</th>
                <th style={{ width: 190 }}>Вид замечания</th>
                <th>Замечание</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((issue) => (
                <tr
                  key={`${issue.kind}-${issue.itemId}`}
                  className={issue.severity === 'error' ? 'row-warn' : ''}
                >
                  <td style={{ whiteSpace: 'nowrap', fontWeight: 600 }}>{issue.memoNumber}</td>
                  <td style={{ minWidth: 180 }}>{issue.itemName}</td>
                  <td>
                    <span className={`badge ${SEVERITY_TONE[issue.severity]}`}>
                      {TABLE_ISSUE_META[issue.kind].label}
                    </span>
                  </td>
                  <td>{issue.message}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
}
