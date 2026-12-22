import React, { useState } from 'react';
import { Fingerprint, Lock, ShieldCheck, Upload } from 'lucide-react';
import {
  evaluatePassphraseStrength,
  MIN_PASSPHRASE_LENGTH,
} from '../core/crypto/envelope';

interface VaultGateProps {
  mode: 'create' | 'unlock';
  biometricAvailable: boolean;
  biometricEnabled: boolean;
  busy: boolean;
  error: string | null;
  onCreate: (passphrase: string, loadDemo: boolean) => Promise<void>;
  onUnlock: (passphrase: string) => Promise<void>;
  onUnlockBiometric: () => Promise<void>;
  onRestoreVaultFile: (rawJson: string, passphrase: string) => Promise<void>;
}

export function VaultGate({
  mode,
  biometricAvailable,
  biometricEnabled,
  busy,
  error,
  onCreate,
  onUnlock,
  onUnlockBiometric,
  onRestoreVaultFile,
}: VaultGateProps) {
  const [passphrase, setPassphrase] = useState('');
  const [confirm, setConfirm] = useState('');
  const [loadDemo, setLoadDemo] = useState(false);
  const [showRestore, setShowRestore] = useState(false);
  const [restoreJson, setRestoreJson] = useState<string | null>(null);
  const [restoreFileName, setRestoreFileName] = useState('');
  const [localError, setLocalError] = useState<string | null>(null);

  const strength = evaluatePassphraseStrength(passphrase);
  const activeError = localError || error;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);
    if (showRestore && restoreJson) {
      if (!passphrase) {
        setLocalError('Введите пароль от резервного контейнера .sizvault');
        return;
      }
      await onRestoreVaultFile(restoreJson, passphrase);
      return;
    }
    if (mode === 'create') {
      if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
        setLocalError(`Минимальная длина мастер-пароля — ${MIN_PASSPHRASE_LENGTH} символов.`);
        return;
      }
      if (passphrase !== confirm) {
        setLocalError('Пароли не совпадают.');
        return;
      }
      await onCreate(passphrase, loadDemo);
    } else {
      if (!passphrase) {
        setLocalError('Введите мастер-пароль.');
        return;
      }
      await onUnlock(passphrase);
    }
  };

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setRestoreJson(await file.text());
    setRestoreFileName(file.name);
    setShowRestore(true);
    setLocalError(null);
  };

  const strengthColor =
    strength.score <= 1 ? 'var(--danger)' : strength.score === 2 ? 'var(--warn)' : 'var(--success)';

  return (
    <div className="gate-backdrop">
      <div className="gate-card">
        <div className="row-inline" style={{ gap: 12 }}>
          <img src="./favicon.svg" alt="" width={44} height={44} />
          <div>
            <div style={{ fontSize: 19, fontWeight: 700, letterSpacing: '-0.02em' }}>СИЗ-Сейф</div>
            <div className="muted" style={{ fontSize: 12 }}>
              Zero-Knowledge учёт заявок · AES-256-GCM · Offline PWA
            </div>
          </div>
        </div>

        <div className="alert alert-info" style={{ fontSize: 12.2 }}>
          <ShieldCheck size={16} style={{ flexShrink: 0, marginTop: 2 }} />
          <div>
            Все данные и PDF-сканы шифруются <strong>локально в вашем браузере</strong> (PBKDF2 600&nbsp;000
            итер. + AES-256-GCM). Никаких серверов, облаков и отправки файлов в сеть.
          </div>
        </div>

        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {showRestore && restoreJson && (
            <div className="alert alert-success" style={{ fontSize: 12.5 }}>
              Выбран контейнер: <strong>{restoreFileName}</strong>
            </div>
          )}

          <div className="field">
            <label className="field-label" htmlFor="vault-pass">
              {showRestore
                ? 'Пароль от контейнера .sizvault'
                : mode === 'create'
                  ? 'Придумайте мастер-пароль сейфа'
                  : 'Мастер-пароль'}
            </label>
            <input
              id="vault-pass"
              className="input"
              type="password"
              autoFocus
              autoComplete={mode === 'create' ? 'new-password' : 'current-password'}
              value={passphrase}
              onChange={(e) => setPassphrase(e.target.value)}
              placeholder={`Минимум ${MIN_PASSPHRASE_LENGTH} символов`}
            />
          </div>

          {mode === 'create' && !showRestore && (
            <>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                <div className="strength-bars">
                  {[1, 2, 3, 4].map((lvl) => (
                    <span
                      key={lvl}
                      style={{ background: strength.score >= lvl ? strengthColor : undefined }}
                    />
                  ))}
                </div>
                <span className="muted" style={{ fontSize: 11.5 }}>
                  Стойкость: {strength.label}
                </span>
              </div>

              <div className="field">
                <label className="field-label" htmlFor="vault-pass-confirm">
                  Подтверждение пароля
                </label>
                <input
                  id="vault-pass-confirm"
                  className="input"
                  type="password"
                  autoComplete="new-password"
                  value={confirm}
                  onChange={(e) => setConfirm(e.target.value)}
                  placeholder="Повторите мастер-пароль"
                />
              </div>

              <label className="row-inline" style={{ fontSize: 12.5, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={loadDemo}
                  onChange={(e) => setLoadDemo(e.target.checked)}
                />
                <span>Загрузить нейтральные демо-данные (для осмотра функций)</span>
              </label>
            </>
          )}

          {activeError && <div className="alert alert-danger">{activeError}</div>}

          <button type="submit" className="btn btn-primary" disabled={busy} style={{ padding: '10px 14px' }}>
            <Lock size={15} />
            {busy
              ? 'Шифрование / расшифровка...'
              : showRestore
                ? 'Восстановить из .sizvault'
                : mode === 'create'
                  ? 'Создать зашифрованный сейф'
                  : 'Разблокировать сейф'}
          </button>
        </form>

        {mode === 'unlock' && biometricAvailable && biometricEnabled && !showRestore && (
          <button
            type="button"
            className="btn"
            disabled={busy}
            onClick={() => void onUnlockBiometric()}
          >
            <Fingerprint size={16} />
            Войти через Windows Hello / биометрию
          </button>
        )}

        <div
          className="row-inline"
          style={{
            justifyContent: 'space-between',
            borderTop: '1px solid var(--border)',
            paddingTop: 12,
            fontSize: 12.5,
          }}
        >
          <label className="btn btn-sm" style={{ cursor: 'pointer' }}>
            <Upload size={14} />
            Восстановить .sizvault
            <input
              type="file"
              accept=".sizvault,.json"
              onChange={handleFileChange}
              style={{ display: 'none' }}
            />
          </label>
          {showRestore && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                setShowRestore(false);
                setRestoreJson(null);
              }}
            >
              Назад
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
