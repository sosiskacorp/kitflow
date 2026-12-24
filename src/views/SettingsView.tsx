import React, { useMemo, useState } from 'react';
import {
  CheckCircle2,
  Cloud,
  Download,
  FileSpreadsheet,
  Fingerprint,
  KeyRound,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import { verifyAuditChain, type AuditVerificationResult } from '../core/crypto/audit';
import { encryptVaultFile } from '../core/crypto/envelope';
import { todayIsoDate, type ProductCard, type VaultDocument } from '../core/domain/schema';
import { exportVaultToXlsx } from '../core/exporters/xlsxExporter';
import {
  AUTO_LOCK_OPTIONS,
  SESSION_POLICY_VERSION,
} from '../core/session/sessionPolicy';
import { CLOUD_VAULT_LIMIT_BYTES, type CloudUser } from '../core/sync/firebaseSync';
import { measureVaultSize, vaultLimitLevel } from '../core/sync/vaultSize';
import type { SyncStatus } from '../hooks/useVaultStore';
import { downloadBytes, downloadText } from '../utils/download';
import { APP_VERSION } from '../utils/version';

interface SettingsViewProps {
  doc: VaultDocument;
  biometricAvailable: boolean;
  biometricEnabled: boolean;
  lockOnHidden: boolean;
  onSetLockOnHidden: (val: boolean) => void;
  cloudUser: CloudUser | null;
  cloudVaultBytes: number | null;
  syncStatus: SyncStatus;
  lastSyncedAt: string | null;
  syncError: string | null;
  onSyncNow: () => Promise<void>;
  onImportCards: (incoming: Partial<ProductCard>[]) => Promise<number>;
  onUpdateDoc: (
    updater: (prev: VaultDocument) => VaultDocument,
    audit?: { action: string; entityType: string; entityId: string; summary: string },
  ) => Promise<void>;
  onEnableBiometric: () => Promise<void>;
  onDisableBiometric: () => void;
  onChangePassphrase: (oldPass: string, newPass: string) => Promise<void>;
  onDestroyVault: () => Promise<void>;
  onNotify: (msg: string) => void;
}

export function SettingsView({
  doc,
  biometricAvailable,
  biometricEnabled,
  lockOnHidden,
  onSetLockOnHidden,
  cloudUser,
  cloudVaultBytes,
  syncStatus,
  lastSyncedAt,
  syncError,
  onSyncNow,
  onImportCards,
  onUpdateDoc,
  onEnableBiometric,
  onDisableBiometric,
  onChangePassphrase,
  onDestroyVault,
  onNotify,
}: SettingsViewProps) {
  const [backupPass, setBackupPass] = useState('');
  const [oldPass, setOldPass] = useState('');
  const [newPass, setNewPass] = useState('');
  const [passMsg, setPassMsg] = useState<string | null>(null);
  const [auditResult, setAuditResult] = useState<AuditVerificationResult | null>(null);
  const [confirmDestroy, setConfirmDestroy] = useState('');

  const handleExportSizVault = async () => {
    if (backupPass.length < 8) {
      onNotify('Введите пароль от 8 символов для шифрования резервной копии.');
      return;
    }
    const raw = await encryptVaultFile(doc, backupPass);
    downloadText(raw, `siz-vault-backup-${todayIsoDate()}.sizvault`, 'application/json');
    setBackupPass('');
    onNotify('Зашифрованный контейнер .sizvault сохранён');
  };

  const handleExportXlsx = async () => {
    const bytes = await exportVaultToXlsx(doc);
    downloadBytes(
      bytes,
      `Заявки_Спецодежда_${todayIsoDate()}.xlsx`,
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    );
    await onUpdateDoc((prev) => prev, {
      action: 'XLSX_EXPORTED',
      entityType: 'vault',
      entityId: 'export',
      summary: `Экспорт в открытый Excel (${doc.items.length} поз.)`,
    });
    onNotify('Книга Excel (.xlsx) выгружена');
  };

  const handleChangePass = async (e: React.FormEvent) => {
    e.preventDefault();
    setPassMsg(null);
    try {
      await onChangePassphrase(oldPass, newPass);
      setOldPass('');
      setNewPass('');
      setPassMsg('Мастер-пароль успешно изменён (DEK переобёрнут).');
    } catch (err) {
      setPassMsg(err instanceof Error ? err.message : 'Ошибка смены пароля');
    }
  };

  const handleVerifyAudit = async () => {
    const res = await verifyAuditChain(doc.auditLog);
    setAuditResult(res);
  };

  const vaultSize = useMemo(() => measureVaultSize(doc), [doc]);
  const tombstoneCount = doc.tombstones?.length ?? 0;
  const canTrimAudit = doc.auditLog.length > 200;
  const canClearTombstones = tombstoneCount > 0;
  const handleTrimAudit = async () => {
    const removed = doc.auditLog.length - 200;
    if (removed <= 0) return;
    await onUpdateDoc(
      (prev) => ({
        ...prev,
        auditLog: prev.auditLog.slice(-200),
      }),
      {
        action: 'AUDIT_TRIMMED',
        entityType: 'vault',
        entityId: 'auditLog',
        summary: `Журнал аудита сокращён до 200 последних записей (удалено ${removed})`,
      },
    );
    onNotify(`Журнал аудита сокращён (удалено записей: ${removed})`);
  };
  const handleClearTombstones = async () => {
    if (tombstoneCount === 0) return;
    const ok = window.confirm(
      `Очистить надгробия удалённых записей (${tombstoneCount} шт.)?\n` +
        'Делайте это только если все ваши устройства уже синхронизированы — иначе давно удалённые позиции с офлайн-устройства могут вернуться.',
    );
    if (!ok) return;
    await onUpdateDoc(
      (prev) => ({
        ...prev,
        tombstones: [],
      }),
      {
        action: 'TOMBSTONES_CLEARED',
        entityType: 'vault',
        entityId: 'tombstones',
        summary: `Очищено надгробий удалённых записей: ${tombstoneCount}`,
      },
    );
    onNotify(`Очищено надгробий: ${tombstoneCount}`);
  };
  const cloudLimitKb = Math.round(CLOUD_VAULT_LIMIT_BYTES / 1024);
  const cloudUsedKb = cloudVaultBytes === null ? 0 : Math.round(cloudVaultBytes / 1024);
  const cloudUsedPct =
    cloudVaultBytes === null
      ? 0
      : Math.min(100, Math.floor((cloudVaultBytes / CLOUD_VAULT_LIMIT_BYTES) * 100));
  const cloudLevel = cloudVaultBytes === null ? 'ok' : vaultLimitLevel(cloudVaultBytes);
  const formatKb = (bytes: number) => (bytes < 1024 ? '<1 КБ' : `${Math.round(bytes / 1024)} КБ`);
  const cloudBreakdown: { key: string; label: string; bytes: number }[] = [
    { key: 'items', label: 'Позиции', bytes: vaultSize.items },
    { key: 'memos', label: 'Заявки', bytes: vaultSize.memos },
    { key: 'auditLog', label: 'Журнал аудита', bytes: vaultSize.auditLog },
    { key: 'tombstones', label: 'Надгробия удалённых', bytes: vaultSize.tombstones },
    { key: 'rest', label: 'Прочее (поставщики, правила, подписи)', bytes: vaultSize.rest },
  ]
    .filter((part) => part.bytes > 0)
    .sort((a, b) => b.bytes - a.bytes);

  return (
    <>
      {cloudUser && (
        <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div className="card-title">
            <span className="row-inline">
              <Cloud size={16} /> Синхронизация между устройствами
            </span>
            <button
              className="btn btn-primary btn-sm"
              disabled={syncStatus === 'syncing'}
              onClick={() => void onSyncNow()}
            >
              <RefreshCw size={13} />{' '}
              {syncStatus === 'syncing' ? 'Синхронизация...' : 'Синхронизировать сейчас'}
            </button>
          </div>
          <div className="alert alert-success" style={{ fontSize: 12.5 }}>
            <CheckCircle2 size={15} style={{ flexShrink: 0 }} />
            <span>
              Аккаунт: <strong>{cloudUser.email}</strong>
              {lastSyncedAt
                ? ` · Последняя синхронизация: ${new Date(lastSyncedAt).toLocaleString('ru-RU')}`
                : ''}
            </span>
          </div>
          {syncError && <div className="alert alert-danger">{syncError}</div>}
          <p className="muted" style={{ margin: 0, fontSize: 12 }}>
            Данные шифруются в браузере (<code>AES-256-GCM</code>) перед отправкой и автоматически
            подтягиваются при входе с любого устройства.
          </p>
        </div>
      )}

      <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div className="card-title">
          <span className="row-inline">
            <Cloud size={16} /> Облачная копия
          </span>
          {!cloudUser && <span className="badge badge-neutral">локальная копия</span>}
        </div>
        <div className="row-inline" style={{ justifyContent: 'space-between', fontSize: 12.5 }}>
          <span>
            {cloudVaultBytes === null
              ? 'Размер облачной копии ещё не измерен'
              : `Занято ${cloudUsedKb} КБ из ${cloudLimitKb} КБ (${cloudUsedPct}%)`}
          </span>
          {cloudUser && <span className="muted">лимит документа Firestore</span>}
        </div>
        <div
          className={`progress ${
            cloudLevel === 'critical' ? 'danger' : cloudLevel === 'warning' ? 'warn' : 'success'
          }`}
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={cloudUsedPct}
          aria-label="Заполнение облачной копии"
        >
          <span style={{ width: `${cloudUsedPct}%` }} />
        </div>
        {cloudLevel !== 'ok' && (
          <div
            className={`alert ${cloudLevel === 'critical' ? 'alert-danger' : 'alert-warn'}`}
            style={{ fontSize: 12.5 }}
          >
            <ShieldAlert size={15} style={{ flexShrink: 0 }} />
            <span>
              Чтобы освободить место: сократите старые записи журнала аудита, очистите надгробия
              удалённых позиций и удалите ненужные старые заявки.
            </span>
          </div>
        )}
        {cloudBreakdown.length > 0 && (
          <div>
            <div className="muted" style={{ fontSize: 12, marginBottom: 4 }}>
              Что занимает место (JSON до шифрования):
            </div>
            {cloudBreakdown.map((part) => (
              <div
                key={part.key}
                className="row-inline"
                style={{ justifyContent: 'space-between', fontSize: 12.5 }}
              >
                <span>{part.label}</span>
                <span className="num muted">{formatKb(part.bytes)}</span>
              </div>
            ))}
          </div>
        )}
        {(canTrimAudit || canClearTombstones) && (
          <div className="toolbar">
            {canTrimAudit && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void handleTrimAudit()}
              >
                Сократить аудит до 200 записей ({doc.auditLog.length})
              </button>
            )}
            {canClearTombstones && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void handleClearTombstones()}
              >
                Очистить надгробия удалённых ({tombstoneCount})
              </button>
            )}
          </div>
        )}
        <p className="muted" style={{ margin: 0, fontSize: 12 }}>
          Перед загрузкой в облако данные сжимаются (gzip) и шифруются (AES-256-GCM, base64),
          поэтому итоговый объём обычно меньше исходного JSON. Лимит — {cloudLimitKb} КБ на один
          документ.
        </p>
      </div>

      <div className="grid-2">
        <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div className="card-title">
            <span className="row-inline">
              <Download size={16} /> Резервное копирование
            </span>
          </div>
          <div className="field">
            <label className="field-label">Зашифрованная резервная копия (.sizvault)</label>
            <div className="row-inline">
              <input
                className="input"
                type="password"
                placeholder="Пароль контейнера (мин. 8 симв.)"
                value={backupPass}
                onChange={(e) => setBackupPass(e.target.value)}
              />
              <button className="btn btn-primary" onClick={() => void handleExportSizVault()}>
                Скачать
              </button>
            </div>
          </div>
          <div style={{ borderTop: '1px solid var(--border)', paddingTop: 10 }}>
            <div className="alert alert-warn" style={{ fontSize: 12, marginBottom: 8 }}>
              <ShieldAlert size={15} style={{ flexShrink: 0 }} />
              <span>
                Экспорт в Excel (<code>.xlsx</code>) создаёт <strong>незашифрованный</strong> файл
                (с защитой от Formula Injection). Передавайте его только по защищённым каналам.
              </span>
            </div>
            <div className="toolbar">
              <button className="btn" onClick={() => void handleExportXlsx()}>
                <FileSpreadsheet size={15} /> Экспорт в Excel (.xlsx)
              </button>
              <label className="btn" style={{ cursor: 'pointer' }}>
                <Download size={15} style={{ transform: 'rotate(180deg)' }} /> Импорт карточек (.json)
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
            </div>
          </div>
        </div>

        <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div className="card-title">
            <span className="row-inline">
              <KeyRound size={16} /> Безопасность и пароль
            </span>
          </div>
          <form onSubmit={handleChangePass} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
            <input
              className="input"
              type="password"
              placeholder="Текущий мастер-пароль"
              value={oldPass}
              onChange={(e) => setOldPass(e.target.value)}
            />
            <input
              className="input"
              type="password"
              placeholder="Новый мастер-пароль (мин. 8 симв.)"
              value={newPass}
              onChange={(e) => setNewPass(e.target.value)}
            />
            <button type="submit" className="btn">
              Сменить мастер-пароль
            </button>
            {passMsg && <div className="muted" style={{ fontSize: 12.5 }}>{passMsg}</div>}
          </form>

          <div className="field" style={{ gap: 6, marginTop: 6 }}>
            <label className="field-label" htmlFor="auto-lock-select">
              Автовыход при бездействии
            </label>
            <select
              id="auto-lock-select"
              className="input"
              value={doc.security.autoLockMinutes}
              onChange={(e) =>
                void onUpdateDoc((prev) => ({
                  ...prev,
                  security: {
                    ...prev.security,
                    autoLockMinutes: Math.max(0, Number(e.target.value) || 0),
                    sessionPolicyVersion: SESSION_POLICY_VERSION,
                  },
                }))
              }
            >
              {AUTO_LOCK_OPTIONS.map((opt) => (
                <option key={opt.value} value={opt.value}>
                  {opt.label}
                </option>
              ))}
              {!AUTO_LOCK_OPTIONS.some((opt) => opt.value === doc.security.autoLockMinutes) && (
                <option value={doc.security.autoLockMinutes}>
                  Через {doc.security.autoLockMinutes} минут
                </option>
              )}
            </select>
            <span className="muted" style={{ fontSize: 11.5 }}>
              {doc.security.autoLockMinutes <= 0
                ? 'Сессия сохраняется на 30 дней и автоматически продлевается при работе. Выход — только вручную.'
                : 'Сессия завершится после указанного времени бездействия.'}
            </span>
          </div>

          <label className="row-inline" style={{ fontSize: 12.5 }}>
            <input
              type="checkbox"
              checked={lockOnHidden}
              onChange={(e) => onSetLockOnHidden(e.target.checked)}
            />
            <span>Блокировать вход при сворачивании вкладки</span>
          </label>

          {biometricAvailable && (
            <button
              className="btn"
              onClick={() => (biometricEnabled ? onDisableBiometric() : void onEnableBiometric())}
            >
              <Fingerprint size={15} />
              {biometricEnabled ? 'Отключить биометрию' : 'Привязать Windows Hello / биометрию'}
            </button>
          )}
        </div>
      </div>

      <div className="grid-2">
        <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div className="card-title">Подпись в письмах поставщикам</div>
          <div className="field">
            <label className="field-label">Организация</label>
            <input
              className="input pii"
              value={doc.signature.organization}
              onChange={(e) =>
                void onUpdateDoc((prev) => ({
                  ...prev,
                  signature: { ...prev.signature, organization: e.target.value },
                }))
              }
            />
          </div>
          <div className="field">
            <label className="field-label">ФИО</label>
            <input
              className="input pii"
              value={doc.signature.fullName}
              onChange={(e) =>
                void onUpdateDoc((prev) => ({
                  ...prev,
                  signature: { ...prev.signature, fullName: e.target.value },
                }))
              }
            />
          </div>
          <div className="field">
            <label className="field-label">Должность</label>
            <input
              className="input"
              value={doc.signature.position}
              onChange={(e) =>
                void onUpdateDoc((prev) => ({
                  ...prev,
                  signature: { ...prev.signature, position: e.target.value },
                }))
              }
            />
          </div>
          <div className="form-grid-2">
            <div className="field">
              <label className="field-label">Телефон</label>
              <input
                className="input pii"
                value={doc.signature.phone}
                onChange={(e) =>
                  void onUpdateDoc((prev) => ({
                    ...prev,
                    signature: { ...prev.signature, phone: e.target.value },
                  }))
                }
              />
            </div>
            <div className="field">
              <label className="field-label">E-mail</label>
              <input
                className="input pii"
                value={doc.signature.email}
                onChange={(e) =>
                  void onUpdateDoc((prev) => ({
                    ...prev,
                    signature: { ...prev.signature, email: e.target.value },
                  }))
                }
              />
            </div>
          </div>
        </div>

        <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div className="card-title">Параметры лимитов</div>
          <div className="field">
            <label className="field-label">Месячный лимит без договора, ₽</label>
            <input
              className="input num"
              type="number"
              min="1000"
              step="1000"
              value={doc.limits.monthlyLimitRub}
              onChange={(e) =>
                void onUpdateDoc((prev) => ({
                  ...prev,
                  limits: { ...prev.limits, monthlyLimitRub: Number(e.target.value) || 200_000 },
                }))
              }
            />
          </div>
          <div className="field">
            <label className="field-label">Режим расчёта</label>
            <select
              className="select"
              value={doc.limits.mode}
              onChange={(e) =>
                void onUpdateDoc((prev) => ({
                  ...prev,
                  limits: {
                    ...prev.limits,
                    mode: e.target.value === 'global' ? 'global' : 'per_supplier',
                  },
                }))
              }
            >
              <option value="per_supplier">По каждому поставщику</option>
              <option value="global">Общий по всем поставщикам</option>
            </select>
          </div>
          <div className="field">
            <label className="field-label">Год таблицы лимитов</label>
            <input
              className="input num"
              type="number"
              min="2020"
              max="2100"
              value={doc.limits.activeYear}
              onChange={(e) =>
                void onUpdateDoc((prev) => ({
                  ...prev,
                  limits: { ...prev.limits, activeYear: Number(e.target.value) || 2026 },
                }))
              }
            />
          </div>
        </div>
      </div>

      <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div className="card-title">
          <span className="row-inline">
            <ShieldCheck size={16} /> Неизменяемый журнал аудита (SHA-256 hash chain)
          </span>
          <button className="btn btn-sm" onClick={() => void handleVerifyAudit()}>
            Проверить целостность
          </button>
        </div>

        {auditResult && (
          <div className={`alert ${auditResult.valid ? 'alert-success' : 'alert-danger'}`}>
            {auditResult.valid ? <CheckCircle2 size={16} /> : <ShieldAlert size={16} />}
            <span>
              {auditResult.valid
                ? `Цепочка валидна! Проверено записей: ${auditResult.checkedCount}.`
                : `Нарушение целостности: ${auditResult.reason}`}
            </span>
          </div>
        )}

        <div className="table-wrap" style={{ maxHeight: 260 }}>
          <table className="table">
            <thead>
              <tr>
                <th>#</th>
                <th>Время</th>
                <th>Действие</th>
                <th>Описание</th>
                <th>SHA-256</th>
              </tr>
            </thead>
            <tbody>
              {[...doc.auditLog].reverse().slice(0, 50).map((entry) => (
                <tr key={entry.seq}>
                  <td className="num">{entry.seq}</td>
                  <td className="mono" style={{ whiteSpace: 'nowrap' }}>
                    {entry.ts.replace('T', ' ').slice(0, 19)}
                  </td>
                  <td>
                    <span className="badge badge-neutral">{entry.action}</span>
                  </td>
                  <td className="pii">{entry.summary}</td>
                  <td className="mono muted">{entry.hash.slice(0, 12)}…</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      <div className="card" style={{ borderColor: 'var(--danger)' }}>
        <div className="card-title" style={{ color: 'var(--danger)' }}>
          <span className="row-inline">
            <Trash2 size={16} /> Полная очистка локальных данных (Crypto-Shredding)
          </span>
        </div>
        <p className="muted" style={{ marginTop: 0, fontSize: 12.5 }}>
          Безвозвратно удаляет IndexedDB базу и ключи на этом устройстве. Введите{' '}
          <code>УДАЛИТЬ</code> для подтверждения.
        </p>
        <div className="toolbar">
          <input
            className="input"
            style={{ maxWidth: 220 }}
            placeholder="УДАЛИТЬ"
            value={confirmDestroy}
            onChange={(e) => setConfirmDestroy(e.target.value)}
          />
          <button
            className="btn btn-danger"
            disabled={confirmDestroy !== 'УДАЛИТЬ'}
            onClick={() => void onDestroyVault()}
          >
            Очистить все данные
          </button>
        </div>
      </div>

      <div className="muted" style={{ fontSize: 12, padding: '0 2px' }}>
        Версия приложения: {APP_VERSION}
      </div>
    </>
  );
}
