import React, { useState } from 'react';
import { Plus, Search, Trash2 } from 'lucide-react';
import { makeId, type VaultDocument } from '../core/domain/schema';
import { matchSupplierForItem } from '../core/matching/matcher';
import {
  countSupplierReferences,
  removeSupplierWithReferences,
} from '../core/domain/supplierCleanup';
import { recordTombstone } from '../core/sync/mergeVault';

interface CatalogViewProps {
  doc: VaultDocument;
  onUpdateDoc: (
    updater: (prev: VaultDocument) => VaultDocument,
    audit?: { action: string; entityType: string; entityId: string; summary: string },
  ) => Promise<void>;
  onNotify: (msg: string) => void;
}

export function CatalogView({ doc, onUpdateDoc, onNotify }: CatalogViewProps) {
  const [subTab, setSubTab] = useState<'rules' | 'suppliers'>('rules');
  const [testPhrase, setTestPhrase] = useState('');
  const [ruleSearch, setRuleSearch] = useState('');

  // Add rule state
  const [kw, setKw] = useState('');
  const [grp, setGrp] = useState('');
  const [supId, setSupId] = useState(doc.suppliers[0]?.id ?? '');
  const [hint, setHint] = useState('');

  // Add supplier state
  const [sName, setSName] = useState('');
  const [sEmail, setSEmail] = useState('');
  const [sContractNo, setSContractNo] = useState('');
  const [sHasContract, setSHasContract] = useState(false);

  const supMap = new Map(doc.suppliers.map((s) => [s.id, s]));
  const testResult = testPhrase.trim() ? matchSupplierForItem(testPhrase, doc.rules) : null;

  const filteredRules = doc.rules.filter((r) => {
    const q = ruleSearch.trim().toLowerCase();
    if (!q) return true;
    return (
      r.keyword.toLowerCase().includes(q) ||
      r.group.toLowerCase().includes(q) ||
      (supMap.get(r.primarySupplierId)?.name.toLowerCase().includes(q) ?? false)
    );
  });

  const handleAddRule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!kw.trim() || !supId) return;
    await onUpdateDoc(
      (prev) => ({
        ...prev,
        rules: [
          ...prev.rules,
          {
            id: makeId('rule'),
            keyword: kw.trim().toLowerCase(),
            group: grp.trim() || 'Прочее',
            primarySupplierId: supId,
            hint: hint.trim(),
          },
        ],
      }),
      {
        action: 'RULE_CREATED',
        entityType: 'rule',
        entityId: kw.trim().toLowerCase(),
        summary: `Правило «${kw.trim()}» добавлено`,
      },
    );
    setKw('');
    setGrp('');
    setHint('');
    onNotify('Правило добавлено в Справочник');
  };

  const handleDeleteRule = async (rule: { id: string; keyword: string }) => {
    await onUpdateDoc(
      (prev) => ({
        ...prev,
        rules: prev.rules.filter((x) => x.id !== rule.id),
        tombstones: recordTombstone(prev.tombstones, 'rule', rule.id),
      }),
      {
        action: 'RULE_DELETED',
        entityType: 'rule',
        entityId: rule.id,
        summary: `Правило «${rule.keyword}» удалено`,
      },
    );
    onNotify('Правило удалено');
  };

  const handleDeleteSupplier = async (supplier: { id: string; name: string }) => {
    const counts = countSupplierReferences(doc, supplier.id);
    const confirmed = window.confirm(
      `Удалить поставщика «${supplier.name}»?\n` +
        `Будут удалены правила подбора: ${counts.rules}.\n` +
        `Будут очищены ссылки на поставщика в позициях: ${counts.items}.\n` +
        `Это действие нельзя отменить.`,
    );
    if (!confirmed) return;
    await onUpdateDoc(
      (prev) => removeSupplierWithReferences(prev, supplier.id).doc,
      {
        action: 'SUPPLIER_DELETED',
        entityType: 'supplier',
        entityId: supplier.id,
        summary: `Удалён поставщик «${supplier.name}»: удалено правил — ${counts.rules}, очищено позиций — ${counts.items}`,
      },
    );
    onNotify('Поставщик удалён');
  };

  const handleAddSupplier = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!sName.trim()) return;
    await onUpdateDoc(
      (prev) => ({
        ...prev,
        suppliers: [
          ...prev.suppliers,
          {
            id: makeId('sup'),
            name: sName.trim(),
            workForm: sHasContract ? `Договор ${sContractNo}` : 'Без договора, по счёту',
            assortment: '',
            email: sEmail.trim(),
            letterPhrase: sHasContract
              ? `Просим подготовить спецификацию к договору ${sContractNo} и выставить счёт на оплату, а также сообщить срок поставки и наличие в нужных размерах:`
              : 'Просим выставить счёт на оплату и сообщить срок поставки и наличие в нужных размерах:',
            hasContract: sHasContract,
            contractNo: sContractNo.trim(),
            sortOrder: prev.suppliers.length + 1,
          },
        ],
      }),
      {
        action: 'SUPPLIER_CREATED',
        entityType: 'supplier',
        entityId: sName.trim(),
        summary: `Добавлен поставщик «${sName.trim()}»`,
      },
    );
    setSName('');
    setSEmail('');
    setSContractNo('');
    setSHasContract(false);
    onNotify('Поставщик добавлен');
  };

  return (
    <>
      <div className="toolbar">
        <button
          className={`btn ${subTab === 'rules' ? 'btn-primary' : ''}`}
          onClick={() => setSubTab('rules')}
        >
          Правила подбора ({doc.rules.length})
        </button>
        <button
          className={`btn ${subTab === 'suppliers' ? 'btn-primary' : ''}`}
          onClick={() => setSubTab('suppliers')}
        >
          Поставщики ({doc.suppliers.length})
        </button>
      </div>

      {subTab === 'rules' ? (
        <>
          <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div className="card-title">Живая проверка подбора поставщика</div>
            <div className="toolbar">
              <input
                className="input"
                style={{ maxWidth: 460 }}
                placeholder="Введите название СИЗ — покажем совпавшее правило..."
                value={testPhrase}
                onChange={(e) => setTestPhrase(e.target.value)}
              />
              {testResult && (
                <span className={`badge ${testResult.rule ? 'badge-success' : 'badge-danger'}`}>
                  {testResult.rule
                    ? `«${testResult.rule.keyword}» → ${supMap.get(testResult.rule.primarySupplierId)?.name ?? ''}`
                    : '? не найдено ни одного правила'}
                </span>
              )}
            </div>
          </div>

          <div className="card">
            <div className="card-title">Добавить новое правило</div>
            <form onSubmit={handleAddRule} className="toolbar">
              <input
                className="input ctrl-responsive"
                style={{ width: 200 }}
                required
                placeholder="Ключевое слово"
                value={kw}
                onChange={(e) => setKw(e.target.value)}
              />
              <input
                className="input ctrl-responsive"
                style={{ width: 170 }}
                placeholder="Группа"
                value={grp}
                onChange={(e) => setGrp(e.target.value)}
              />
              <select
                className="select ctrl-responsive"
                style={{ width: 250 }}
                value={supId || doc.suppliers[0]?.id || ''}
                onChange={(e) => setSupId(e.target.value)}
              >
                {doc.suppliers.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.name}
                  </option>
                ))}
              </select>
              <input
                className="input"
                style={{ flex: 1, minWidth: 180 }}
                placeholder="Подсказка (опционально)"
                value={hint}
                onChange={(e) => setHint(e.target.value)}
              />
              <button type="submit" className="btn btn-primary">
                <Plus size={14} /> Добавить
              </button>
            </form>
          </div>

          <div className="card" style={{ padding: 0 }}>
            <div style={{ padding: 12, borderBottom: '1px solid var(--border)' }}>
              <div style={{ position: 'relative', maxWidth: 320 }}>
                <Search
                  size={14}
                  style={{ position: 'absolute', left: 10, top: 9, color: 'var(--text-muted)' }}
                />
                <input
                  className="input"
                  style={{ paddingLeft: 30 }}
                  placeholder="Фильтр правил..."
                  value={ruleSearch}
                  onChange={(e) => setRuleSearch(e.target.value)}
                />
              </div>
            </div>
            <div className="table-wrap" style={{ border: 0 }}>
              <table className="table">
                <thead>
                  <tr>
                    <th>Ключевое слово</th>
                    <th>Группа</th>
                    <th>Основной поставщик</th>
                    <th>Подсказка</th>
                    <th style={{ width: 44 }} />
                  </tr>
                </thead>
                <tbody>
                  {filteredRules.map((r) => (
                    <tr key={r.id}>
                      <td>
                        <code>{r.keyword}</code>
                      </td>
                      <td>{r.group}</td>
                      <td className="pii">{supMap.get(r.primarySupplierId)?.name ?? '—'}</td>
                      <td className="muted" style={{ fontSize: 12 }}>
                        {r.hint}
                      </td>
                      <td>
                        <button
                          className="btn btn-sm"
                          style={{ padding: '3px 6px', color: 'var(--danger)' }}
                          onClick={() => void handleDeleteRule(r)}
                        >
                          <Trash2 size={13} />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      ) : (
        <>
          <div className="card">
            <div className="card-title">Добавить поставщика</div>
            <form onSubmit={handleAddSupplier} className="toolbar">
              <input
                className="input ctrl-responsive"
                style={{ width: 250 }}
                required
                placeholder="Название ООО / АО / ИП"
                value={sName}
                onChange={(e) => setSName(e.target.value)}
              />
              <input
                className="input ctrl-responsive"
                style={{ width: 210 }}
                type="email"
                placeholder="E-mail"
                value={sEmail}
                onChange={(e) => setSEmail(e.target.value)}
              />
              <label className="row-inline" style={{ fontSize: 12.5 }}>
                <input
                  type="checkbox"
                  checked={sHasContract}
                  onChange={(e) => setSHasContract(e.target.checked)}
                />
                <span>Есть договор</span>
              </label>
              {sHasContract && (
                <input
                  className="input ctrl-responsive"
                  style={{ width: 150 }}
                  placeholder="№ договора"
                  value={sContractNo}
                  onChange={(e) => setSContractNo(e.target.value)}
                />
              )}
              <button type="submit" className="btn btn-primary">
                <Plus size={14} /> Добавить
              </button>
            </form>
          </div>

          <div className="card" style={{ padding: 0 }}>
            <div className="table-wrap" style={{ border: 0 }}>
              <table className="table">
                <thead>
                  <tr>
                    <th>Поставщик</th>
                    <th>E-mail</th>
                    <th>Договор</th>
                    <th>Фраза в письме</th>
                    <th style={{ width: 44 }} />
                  </tr>
                </thead>
                <tbody>
                  {doc.suppliers.map((s) => (
                    <tr key={s.id}>
                      <td className="pii" style={{ fontWeight: 600 }}>
                        {s.name}
                      </td>
                      <td>
                        <input
                          className="input pii"
                          style={{ padding: '4px 6px', fontSize: 12, minWidth: 180 }}
                          value={s.email}
                          onChange={(e) =>
                            void onUpdateDoc((prev) => ({
                              ...prev,
                              suppliers: prev.suppliers.map((x) =>
                                x.id === s.id ? { ...x, email: e.target.value } : x,
                              ),
                            }))
                          }
                        />
                      </td>
                      <td>
                        {s.hasContract ? (
                          <span className="badge badge-success">{s.contractNo || 'Да'}</span>
                        ) : (
                          <span className="badge badge-neutral">Без договора</span>
                        )}
                      </td>
                      <td style={{ minWidth: 260 }}>
                        <input
                          className="input"
                          style={{ padding: '4px 6px', fontSize: 12 }}
                          value={s.letterPhrase}
                          onChange={(e) =>
                            void onUpdateDoc((prev) => ({
                              ...prev,
                              suppliers: prev.suppliers.map((x) =>
                                x.id === s.id ? { ...x, letterPhrase: e.target.value } : x,
                              ),
                            }))
                          }
                        />
                      </td>
                      <td>
                        <button
                          className="btn btn-sm"
                          style={{ padding: '3px 6px', color: 'var(--danger)' }}
                          onClick={() => void handleDeleteSupplier(s)}
                        >
                          <Trash2 size={13} />
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}
    </>
  );
}
