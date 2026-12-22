import { useCallback, useEffect, useRef, useState } from 'react';
import { appendAuditEntry } from '../core/crypto/audit';
import {
  createVaultHeader,
  decryptVaultFile,
  rewrapDek,
  unlockDek,
} from '../core/crypto/envelope';
import {
  isPlatformBiometricAvailable,
  registerBiometricPasskey,
  verifyBiometricPasskey,
} from '../core/crypto/webauthn';
import { createDemoVault, createEmptyVault } from '../core/domain/factory';
import type { VaultDocument, VaultHeader } from '../core/domain/schema';
import { encryptedIndexedDbStore, type VaultStorage } from '../storage/vaultStorage';

export type VaultState = 'loading' | 'create' | 'unlock' | 'ready';

// Remember only non-sensitive biometric flag (credentialId is a public WebAuthn handle).
// Zero business data ever touches localStorage.
const BIOMETRIC_HANDLE_KEY = 'siz_vault_webauthn_handle';

export function useVaultStore(storage: VaultStorage = encryptedIndexedDbStore) {
  const [state, setState] = useState<VaultState>('loading');
  const [doc, setDoc] = useState<VaultDocument | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [privacyMode, setPrivacyMode] = useState(false);
  const [biometricAvailable, setBiometricAvailable] = useState(false);
  const [biometricCredentialId, setBiometricCredentialId] = useState<string | null>(() => {
    try {
      return localStorage.getItem(BIOMETRIC_HANDLE_KEY);
    } catch {
      return null;
    }
  });

  // Non-extractable DEK lives strictly in RAM while unlocked
  const dekRef = useRef<CryptoKey | null>(null);
  const headerRef = useRef<VaultHeader | null>(null);
  const lastActivityRef = useRef<number>(Date.now());
  const sessionPassphraseHintRef = useRef<string | null>(null); // cleared on lock

  const notify = useCallback((msg: string) => {
    setToast(msg);
    setTimeout(() => {
      setToast((prev) => (prev === msg ? null : prev));
    }, 3200);
  }, []);

  // Bootstrap: check if encrypted vault header exists in IndexedDB
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const [hdr, bio] = await Promise.all([
          storage.getHeader(),
          isPlatformBiometricAvailable(),
        ]);
        if (!active) return;
        setBiometricAvailable(bio);
        headerRef.current = hdr;
        setState(hdr ? 'unlock' : 'create');
      } catch (err) {
        if (!active) return;
        setError(err instanceof Error ? err.message : 'Ошибка доступа к IndexedDB');
        setState('create');
      }
    })();
    return () => {
      active = false;
    };
  }, [storage]);

  const lockVault = useCallback(() => {
    dekRef.current = null;
    sessionPassphraseHintRef.current = null;
    setDoc(null);
    setError(null);
    setState(headerRef.current ? 'unlock' : 'create');
  }, []);

  // Inactivity & tab-hidden auto-lock
  useEffect(() => {
    if (state !== 'ready' || !doc) return;
    const bump = () => {
      lastActivityRef.current = Date.now();
    };
    const events = ['pointerdown', 'keydown', 'scroll', 'touchstart'];
    for (const ev of events) window.addEventListener(ev, bump, { passive: true });

    const interval = window.setInterval(() => {
      const idleMs = Date.now() - lastActivityRef.current;
      if (idleMs > doc.security.autoLockMinutes * 60_000) {
        lockVault();
      }
    }, 15_000);

    const onVisibility = () => {
      if (document.hidden && doc.security.lockOnHidden) {
        lockVault();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      for (const ev of events) window.removeEventListener(ev, bump);
      window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [state, doc, lockVault]);

  const persistDoc = useCallback(
    async (next: VaultDocument) => {
      const dek = dekRef.current;
      if (!dek) throw new Error('Сейф заблокирован.');
      await storage.saveDocument(dek, next);
    },
    [storage],
  );

  const updateDoc = useCallback(
    async (
      updater: (prev: VaultDocument) => VaultDocument,
      audit?: { action: string; entityType: string; entityId: string; summary: string },
    ) => {
      if (!doc || !dekRef.current) return;
      let next = updater(doc);
      next.updatedAt = new Date().toISOString();
      if (audit) {
        const nextLog = await appendAuditEntry(
          next.auditLog,
          audit.action,
          audit.entityType,
          audit.entityId,
          audit.summary,
        );
        next = { ...next, auditLog: nextLog };
      }
      setDoc(next);
      await persistDoc(next);
    },
    [doc, persistDoc],
  );

  const createVault = useCallback(
    async (passphrase: string, loadDemo: boolean) => {
      setBusy(true);
      setError(null);
      try {
        const { header, dek } = await createVaultHeader(passphrase);
        let initial = loadDemo ? createDemoVault() : createEmptyVault();
        initial.auditLog = await appendAuditEntry(
          [],
          'VAULT_CREATED',
          'vault',
          'root',
          loadDemo ? 'Создан новый сейф с демо-данными' : 'Создан пустой зашифрованный сейф',
        );
        await storage.setHeader(header);
        await storage.saveDocument(dek, initial);
        headerRef.current = header;
        dekRef.current = dek;
        lastActivityRef.current = Date.now();
        setDoc(initial);
        setPrivacyMode(initial.security.privacyModeDefault);
        setState('ready');
        notify('Сейф создан и зашифрован (AES-256-GCM)');
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Не удалось создать сейф.');
      } finally {
        setBusy(false);
      }
    },
    [storage, notify],
  );

  const unlockVault = useCallback(
    async (passphrase: string) => {
      const header = headerRef.current;
      if (!header) return;
      setBusy(true);
      setError(null);
      try {
        const dek = await unlockDek(header, passphrase);
        const loaded = (await storage.loadDocument(dek)) ?? createEmptyVault();
        dekRef.current = dek;
        lastActivityRef.current = Date.now();
        setDoc(loaded);
        setPrivacyMode(loaded.security.privacyModeDefault);
        setState('ready');
        notify('Сейф разблокирован');
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Ошибка разблокировки');
      } finally {
        setBusy(false);
      }
    },
    [storage, notify],
  );

  const unlockWithBiometric = useCallback(async () => {
    // WebAuthn proves local presence, but we still ask passphrase unless user uses OS password manager.
    if (!biometricCredentialId) return;
    setBusy(true);
    setError(null);
    try {
      const ok = await verifyBiometricPasskey(biometricCredentialId);
      if (ok) {
        setError(
          'Биометрия подтверждена! В целях Zero-Knowledge защиты (ключ DEK не хранится в открытом виде) введите мастер-пароль сейфа.',
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Проверка биометрии отменена');
    } finally {
      setBusy(false);
    }
  }, [biometricCredentialId]);

  const enableBiometric = useCallback(async () => {
    try {
      const handle = await registerBiometricPasskey();
      localStorage.setItem(BIOMETRIC_HANDLE_KEY, handle);
      setBiometricCredentialId(handle);
      notify('Windows Hello / биометрия привязаны');
    } catch (err) {
      notify(err instanceof Error ? err.message : 'Не удалось подключить биометрию');
    }
  }, [notify]);

  const disableBiometric = useCallback(() => {
    localStorage.removeItem(BIOMETRIC_HANDLE_KEY);
    setBiometricCredentialId(null);
    notify('Биометрия отключена');
  }, [notify]);

  const restoreFromVaultFile = useCallback(
    async (rawJson: string, passphrase: string) => {
      setBusy(true);
      setError(null);
      try {
        const { header, dek, doc: restoredDoc } = await decryptVaultFile(rawJson, passphrase);
        const nextLog = await appendAuditEntry(
          restoredDoc.auditLog,
          'VAULT_RESTORED',
          'vault',
          'root',
          'Восстановлен сейф из зашифрованного контейнера .sizvault',
        );
        const finalDoc = { ...restoredDoc, auditLog: nextLog };
        await storage.setHeader(header);
        await storage.saveDocument(dek, finalDoc);
        headerRef.current = header;
        dekRef.current = dek;
        lastActivityRef.current = Date.now();
        setDoc(finalDoc);
        setState('ready');
        notify('Сейф успешно восстановлен из .sizvault');
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Не удалось восстановить контейнер.');
      } finally {
        setBusy(false);
      }
    },
    [storage, notify],
  );

  const changePassphrase = useCallback(
    async (oldPass: string, newPass: string) => {
      const header = headerRef.current;
      if (!header) throw new Error('Сейф не инициализирован.');
      const nextHeader = await rewrapDek(header, oldPass, newPass);
      await storage.setHeader(nextHeader);
      headerRef.current = nextHeader;
      await updateDoc(
        (prev) => prev,
        {
          action: 'PASSPHRASE_CHANGED',
          entityType: 'security',
          entityId: 'header',
          summary: 'Изменён мастер-пароль сейфа (переобёрнут DEK)',
        },
      );
      notify('Мастер-пароль обновлён');
    },
    [storage, updateDoc, notify],
  );

  const destroyVaultCompletely = useCallback(async () => {
    dekRef.current = null;
    headerRef.current = null;
    localStorage.removeItem(BIOMETRIC_HANDLE_KEY);
    setBiometricCredentialId(null);
    await storage.destroyVault();
    setDoc(null);
    setState('create');
    notify('Сейф и все зашифрованные данные уничтожены');
  }, [storage, notify]);

  const putEncryptedAttachment = useCallback(
    async (id: string, bytes: Uint8Array) => {
      if (!dekRef.current) throw new Error('Сейф заблокирован');
      await storage.putAttachment(dekRef.current, id, bytes);
    },
    [storage],
  );

  const getEncryptedAttachment = useCallback(
    async (id: string): Promise<Uint8Array | null> => {
      if (!dekRef.current) throw new Error('Сейф заблокирован');
      return storage.getAttachment(dekRef.current, id);
    },
    [storage],
  );

  return {
    state,
    doc,
    busy,
    error,
    toast,
    privacyMode,
    setPrivacyMode,
    biometricAvailable,
    biometricEnabled: Boolean(biometricCredentialId),
    notify,
    createVault,
    unlockVault,
    unlockWithBiometric,
    enableBiometric,
    disableBiometric,
    lockVault,
    updateDoc,
    restoreFromVaultFile,
    changePassphrase,
    destroyVaultCompletely,
    putEncryptedAttachment,
    getEncryptedAttachment,
  };
}
