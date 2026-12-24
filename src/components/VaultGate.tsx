import React, { useState } from 'react';
import { Fingerprint, Lock, ShieldCheck, Upload } from 'lucide-react';
import {
  evaluatePassphraseStrength,
  MIN_PASSPHRASE_LENGTH,
} from '../core/crypto/envelope';
import { APP_VERSION } from '../utils/version';

interface VaultGateProps {
  mode: 'create' | 'unlock';
  biometricAvailable: boolean;
  biometricEnabled: boolean;
  cloudEnabled: boolean;
  busy: boolean;
  error: string | null;
  onCreate: (passphrase: string, loadDemo: boolean) => Promise<void>;
  onUnlock: (passphrase: string) => Promise<void>;
  onCloudLogin: (login: string, password: string) => Promise<void>;
  onUnlockBiometric: () => Promise<void>;
  onRestoreVaultFile: (rawJson: string, passphrase: string) => Promise<void>;
}

export function VaultGate({
  mode,
  biometricAvailable,
  biometricEnabled,
  cloudEnabled,
  busy,
  error,
  onCreate,
  onUnlock,
  onCloudLogin,
  onUnlockBiometric,
  onRestoreVaultFile,
}: VaultGateProps) {
  const [login, setLogin] = useState('');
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
        setLocalError('Введите пароль от резервной копии.');
        return;
      }
      await onRestoreVaultFile(restoreJson, passphrase);
      return;
    }
    if (cloudEnabled) {
      if (!login.trim()) {
        setLocalError('Введите логин или email.');
        return;
      }
      if (!passphrase) {
        setLocalError('Введите пароль.');
        return;
      }
      await onCloudLogin(login, passphrase);
      return;
    }
    if (mode === 'create') {
      if (passphrase.length < MIN_PASSPHRASE_LENGTH) {
        setLocalError(`Минимальная длина пароля — ${MIN_PASSPHRASE_LENGTH} символов.`);
        return;
      }
      if (passphrase !== confirm) {
        setLocalError('Пароли не совпадают.');
        return;
      }
      await onCreate(passphrase, loadDemo);
    } else {
      if (!passphrase) {
        setLocalError('Введите пароль.');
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
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 8 }}>
              <span style={{ fontSize: 19, fontWeight: 700, letterSpacing: '-0.02em' }}>KitFlow</span>
              <span className="muted" style={{ fontSize: 11 }}>v{APP_VERSION}</span>
            </div>
            <div className="muted" style={{ fontSize: 12 }}>
              Локальное рабочее пространство для заявок
            </div>
          </div>
        </div>

        <div className="alert alert-info" style={{ fontSize: 12.2 }}>
          <ShieldCheck size={16} style={{ flexShrink: 0, marginTop: 2 }} />
          <div>
            {cloudEnabled
              ? 'Войдите под своим логином и паролем — все данные синхронизируются между устройствами в зашифрованном виде.'
              : 'Все данные и файлы хранятся и шифруются локально в браузере — без серверов и облаков.'}
          </div>
        </div>

        <form onSubmit={handleSubmit} style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          {showRestore && restoreJson && (
            <div className="alert alert-success" style={{ fontSize: 12.5 }}>
              Выбран файл: <strong>{restoreFileName}</strong>
            </div>
          )}

          {cloudEnabled && !showRestore && (
            <div className="field">
              <label className="field-label" htmlFor="vault-login">
                Логин (или email)
              </label>
              <input
                id="vault-login"
                className="input"
                type="text"
                autoFocus
                autoComplete="username"
                value={login}
                onChange={(e) => setLogin(e.target.value)}
                placeholder="Например: user@example.com"
              />
            </div>
          )}

          <div className="field">
            <label className="field-label" htmlFor="vault-pass">
              {showRestore
                ? 'Пароль от резервной копии'
                : cloudEnabled
                  ? 'Пароль'
                  : mode === 'create'
                    ? 'Придумайте пароль для входа'
                    : 'Пароль'}
            </label>
            <input
              id="vault-pass"
              className="input"
              type="password"
              autoFocus={!cloudEnabled || showRestore}
              autoComplete={mode === 'create' && !cloudEnabled ? 'new-password' : 'current-password'}
              value={passphrase}
              onChange={(e) => setPassphrase(e.target.value)}
              placeholder={cloudEnabled ? 'Введите пароль' : `От ${MIN_PASSPHRASE_LENGTH} символов`}
            />
          </div>

          {mode === 'create' && !showRestore && !cloudEnabled && (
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
                  placeholder="Повторите пароль"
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
              ? 'Вход...'
              : showRestore
                ? 'Восстановить копию'
                : cloudEnabled
                  ? 'Войти'
                  : mode === 'create'
                    ? 'Начать работу'
                    : 'Войти'}
          </button>
        </form>

        {mode === 'unlock' && !cloudEnabled && biometricAvailable && biometricEnabled && !showRestore && (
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
            flexWrap: 'wrap',
            gap: 8,
            borderTop: '1px solid var(--border)',
            paddingTop: 12,
            fontSize: 12.5,
          }}
        >
          <label className="btn btn-sm" style={{ cursor: 'pointer' }}>
            <Upload size={14} />
            Восстановить из файла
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
                setLocalError(null);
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
