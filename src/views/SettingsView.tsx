import React, { useState } from 'react';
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
import { todayIsoDate, type VaultDocument } from '../core/domain/schema';
import { exportVaultToXlsx } from '../core/exporters/xlsxExporter';
import {
  parseFirebaseConfigInput,
  type CloudUser,
  type FirebaseCloudConfig,
} from '../core/sync/firebaseSync';
import type { SyncStatus } from '../hooks/useVaultStore';
import { downloadBytes, downloadText } from '../utils/download';

interface SettingsViewProps {
  doc: VaultDocument;
  biometricAvailable: boolean;
  biometricEnabled: boolean;
  cloudConfig: FirebaseCloudConfig | null;
  cloudUser: CloudUser | null;
  syncStatus: SyncStatus;
  lastSyncedAt: string | null;
  syncError: string | null;
  onSaveCloudConfig: (cfg: FirebaseCloudConfig | null) => void;
  onSyncNow: () => Promise<void>;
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
  cloudConfig,
  cloudUser,
  syncStatus,
  lastSyncedAt,
  syncError,
  onSaveCloudConfig,
  onSyncNow,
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
  const [cloudInput, setCloudInput] = useState(
    () => (cloudConfig ? JSON.stringify(cloudConfig, null, 2) : ''),
  );
  const [cloudMsg, setCloudMsg] = useState<string | null>(null);

  const handleSaveCloud = () => {
    setCloudMsg(null);
    const parsed = parseFirebaseConfigInput(cloudInput);
    if (!parsed) {
      setCloudMsg('Не удалось распознать конфиг: вставьте firebaseConfig с полями apiKey, authDomain, projectId, appId.');
      return;
    }
    onSaveCloudConfig(parsed);
    setCloudInput(JSON.stringify(parsed, null, 2));
    setCloudMsg('Сохранено! При следующем входе вы сможете войти по логину и паролю.');
  };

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

  return (
    <>
      <div className="card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div className="card-title">
          <span className="row-inline">
            <Cloud size={16} /> Облачная синхронизация (между устройствами)
          </span>
          {cloudUser && (
            <button
              className="btn btn-primary btn-sm"
              disabled={syncStatus === 'syncing'}
              onClick={() => void onSyncNow()}
            >
              <RefreshCw size={13} />{' '}
              {syncStatus === 'syncing' ? 'Синхронизация...' : 'Синхронизировать сейчас'}
            </button>
          )}
        </div>

        <p className="muted" style={{ margin: 0, fontSize: 12.5 }}>
          Вход по логину и паролю с любого ПК. Данные шифруются <code>AES-256-GCM</code> в браузере
          до отправки в ваш личный бесплатный проект Firebase — в облаке лежит только шифротекст.
        </p>

        {cloudUser && (
          <div className="alert alert-success" style={{ fontSize: 12.5 }}>
            <CheckCircle2 size={15} style={{ flexShrink: 0 }} />
            <span>
              Аккаунт: <strong>{cloudUser.email}</strong>
              {lastSyncedAt
                ? ` · Последняя синхронизация: ${new Date(lastSyncedAt).toLocaleString('ru-RU')}`
                : ''}
            </span>
          </div>
        )}
        {syncError && <div className="alert alert-danger">{syncError}</div>}

        <div className="field">
          <label className="field-label" htmlFor="settings-cloud-cfg">
            Конфигурация Firebase (JSON или JS-объект firebaseConfig)
          </label>
          <textarea
            id="settings-cloud-cfg"
            className="textarea"
            rows={5}
            value={cloudInput}
            onChange={(e) => setCloudInput(e.target.value)}
            placeholder={`{\n  "apiKey": "...",\n  "authDomain": "...",\n  "projectId": "...",\n  "appId": "..."\n}`}
          />
        </div>

        {cloudMsg && <div className="alert alert-info">{cloudMsg}</div>}

        <div className="toolbar">
          <button className="btn btn-primary" onClick={handleSaveCloud}>
            Сохранить конфиг
          </button>
          {cloudConfig && (
            <button
              className="btn"
              onClick={() => {
                onSaveCloudConfig(null);
                setCloudInput('');
                setCloudMsg('Облако отключено — используется локальный режим.');
              }}
            >
              Отключить облако
            </button>
          )}
        </div>

        <details style={{ fontSize: 12.5 }}>
          <summary style={{ cursor: 'pointer', color: 'var(--text-muted)' }}>
            Как бесплатно настроить за 2 минуты (доступ только у вас)
          </summary>
          <ol className="muted" style={{ margin: '8px 0 0', paddingLeft: 18, lineHeight: 1.6 }}>
            <li>Создайте бесплатный проект на console.firebase.google.com и добавьте Web-приложение.</li>
            <li>В разделе Authentication → Sign-in method включите «Email/Password» и вручную создайте 1 пользователя (ваш логин/пароль).</li>
            <li>В Firestore Database создайте базу и опубликуйте правила из файла <code>firestore.rules</code> в репозитории.</li>
            <li>Вставьте сюда <code>firebaseConfig</code> — после этого вход по логину и паролю работает на любом компьютере.</li>
          </ol>
        </details>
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
            <button className="btn" onClick={() => void handleExportXlsx()}>
              <FileSpreadsheet size={15} /> Экспорт в Excel (.xlsx)
            </button>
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

          <div className="row-inline" style={{ justifyContent: 'space-between', marginTop: 6 }}>
            <span className="muted" style={{ fontSize: 12.5 }}>
              Автоблокировка при бездействии (мин.)
            </span>
            <input
              className="input num"
              type="number"
              min="1"
              max="120"
              style={{ width: 76 }}
              value={doc.security.autoLockMinutes}
              onChange={(e) =>
                void onUpdateDoc((prev) => ({
                  ...prev,
                  security: { ...prev.security, autoLockMinutes: Math.max(1, Number(e.target.value) || 10) },
                }))
              }
            />
          </div>

          <label className="row-inline" style={{ fontSize: 12.5 }}>
            <input
              type="checkbox"
              checked={doc.security.lockOnHidden}
              onChange={(e) =>
                void onUpdateDoc((prev) => ({
                  ...prev,
                  security: { ...prev.security, lockOnHidden: e.target.checked },
                }))
              }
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
          <div className="grid-2" style={{ gridTemplateColumns: '1fr 1fr' }}>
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
    </>
  );
}
