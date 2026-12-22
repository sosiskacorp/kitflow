import { useCallback, useEffect, useRef, useState } from 'react';
import { appendAuditEntry } from '../core/crypto/audit';
import {
  createVaultHeader,
  decryptJson,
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
import {
  cloudPullEncryptedVault,
  cloudPushEncryptedVault,
  cloudSignIn,
  cloudSignOut,
  loadCloudConfig,
  saveCloudConfigToStorage,
  type CloudUser,
  type FirebaseCloudConfig,
} from '../core/sync/firebaseSync';
import { mergeVaultDocuments } from '../core/sync/mergeVault';
import { encryptedIndexedDbStore, type VaultStorage } from '../storage/vaultStorage';

export type VaultState = 'loading' | 'create' | 'unlock' | 'ready';
export type SyncStatus = 'local' | 'syncing' | 'synced' | 'error';

const AAD_DOC = 'records:vault-doc-v1:v1';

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
  const [cloudConfig, setCloudConfig] = useState<FirebaseCloudConfig | null>(() => loadCloudConfig());
  const [cloudUser, setCloudUser] = useState<CloudUser | null>(null);
  const [syncStatus, setSyncStatus] = useState<SyncStatus>('local');
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);

  // Non-extractable DEK lives strictly in RAM while unlocked
  const dekRef = useRef<CryptoKey | null>(null);
  const headerRef = useRef<VaultHeader | null>(null);
  const docRef = useRef<VaultDocument | null>(null);
  const cloudConfigRef = useRef<FirebaseCloudConfig | null>(cloudConfig);
  const cloudUserRef = useRef<CloudUser | null>(cloudUser);
  const pushTimerRef = useRef<number | null>(null);
  const lastActivityRef = useRef<number>(Date.now());
  const sessionPassphraseHintRef = useRef<string | null>(null); // cleared on lock

  cloudConfigRef.current = cloudConfig;
  cloudUserRef.current = cloudUser;
  docRef.current = doc;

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

  const pushCurrentEnvelope = useCallback(
    async (cfg: FirebaseCloudConfig, user: CloudUser) => {
      const hdr = headerRef.current;
      const rawEnv = await storage.getRawEnvelope();
      if (!hdr || !rawEnv) return;
      await cloudPushEncryptedVault(cfg, user.uid, {
        v: 1,
        updatedAt: new Date().toISOString(),
        header: hdr,
        envelope: rawEnv,
      });
      const ts = new Date().toISOString();
      setLastSyncedAt(ts);
      setSyncError(null);
      setSyncStatus('synced');
    },
    [storage],
  );

  const scheduleCloudPush = useCallback(() => {
    const cfg = cloudConfigRef.current;
    const user = cloudUserRef.current;
    if (!cfg || !user || !dekRef.current || !headerRef.current) return;
    if (pushTimerRef.current !== null) {
      window.clearTimeout(pushTimerRef.current);
    }
    setSyncStatus('syncing');
    pushTimerRef.current = window.setTimeout(() => {
      pushTimerRef.current = null;
      const activeCfg = cloudConfigRef.current;
      const activeUser = cloudUserRef.current;
      if (!activeCfg || !activeUser || !dekRef.current || !headerRef.current) return;
      void pushCurrentEnvelope(activeCfg, activeUser).catch((err) => {
        setSyncStatus('error');
        setSyncError(err instanceof Error ? err.message : 'Ошибка синхронизации');
      });
    }, 1500);
  }, [pushCurrentEnvelope]);

  const lockVault = useCallback(() => {
    if (pushTimerRef.current !== null) {
      window.clearTimeout(pushTimerRef.current);
      pushTimerRef.current = null;
    }
    const cfg = cloudConfigRef.current;
    const user = cloudUserRef.current;
    if (cfg && user) {
      void cloudSignOut(cfg).catch(() => {
        // Ignore network errors on sign-out
      });
    }
    dekRef.current = null;
    sessionPassphraseHintRef.current = null;
    setCloudUser(null);
    setSyncStatus('local');
    setSyncError(null);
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
      if (!dek) throw new Error('Сессия заблокирована.');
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
      docRef.current = next;
      await persistDoc(next);
      scheduleCloudPush();
    },
    [doc, persistDoc, scheduleCloudPush],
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
          loadDemo ? 'Создано рабочее пространство с демо-данными' : 'Создано пустое рабочее пространство',
        );
        await storage.setHeader(header);
        await storage.saveDocument(dek, initial);
        headerRef.current = header;
        dekRef.current = dek;
        lastActivityRef.current = Date.now();
        setDoc(initial);
        setPrivacyMode(initial.security.privacyModeDefault);
        setState('ready');
        notify('Рабочее пространство создано');
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Не удалось создать рабочее пространство.');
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
        notify('Вход выполнен');
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Ошибка входа');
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
          'Биометрия подтверждена! Введите пароль для расшифровки локальных данных.',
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
          'Данные восстановлены из резервной копии',
        );
        const finalDoc = { ...restoredDoc, auditLog: nextLog };
        await storage.setHeader(header);
        await storage.saveDocument(dek, finalDoc);
        headerRef.current = header;
        dekRef.current = dek;
        lastActivityRef.current = Date.now();
        setDoc(finalDoc);
        setState('ready');
        notify('Резервная копия восстановлена');
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Не удалось восстановить резервную копию.');
      } finally {
        setBusy(false);
      }
    },
    [storage, notify],
  );

  const changePassphrase = useCallback(
    async (oldPass: string, newPass: string) => {
      const header = headerRef.current;
      if (!header) throw new Error('Хранилище не инициализировано.');
      const nextHeader = await rewrapDek(header, oldPass, newPass);
      await storage.setHeader(nextHeader);
      headerRef.current = nextHeader;
      await updateDoc(
        (prev) => prev,
        {
          action: 'PASSPHRASE_CHANGED',
          entityType: 'security',
          entityId: 'header',
          summary: 'Изменён пароль входа',
        },
      );
      notify('Пароль изменён');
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
    notify('Локальные данные очищены');
  }, [storage, notify]);

  const putEncryptedAttachment = useCallback(
    async (id: string, bytes: Uint8Array) => {
      if (!dekRef.current) throw new Error('Сессия заблокирована');
      await storage.putAttachment(dekRef.current, id, bytes);
    },
    [storage],
  );

  const getEncryptedAttachment = useCallback(
    async (id: string): Promise<Uint8Array | null> => {
      if (!dekRef.current) throw new Error('Сессия заблокирована');
      return storage.getAttachment(dekRef.current, id);
    },
    [storage],
  );

  const saveCloudConfig = useCallback(
    (cfg: FirebaseCloudConfig | null) => {
      saveCloudConfigToStorage(cfg);
      setCloudConfig(cfg);
      cloudConfigRef.current = cfg;
      if (!cfg) {
        setCloudUser(null);
        setSyncStatus('local');
        setLastSyncedAt(null);
        setSyncError(null);
        notify('Облачная синхронизация отключена');
      } else {
        notify('Конфигурация облака сохранена');
      }
    },
    [notify],
  );

  const cloudLogin = useCallback(
    async (login: string, password: string) => {
      const cfg = cloudConfigRef.current;
      if (!cfg) {
        setError('Сначала укажите конфигурацию облака (Firebase).');
        return;
      }
      setBusy(true);
      setError(null);
      setSyncError(null);
      setSyncStatus('syncing');
      try {
        const user = await cloudSignIn(cfg, login, password);
        const remote = await cloudPullEncryptedVault(cfg, user.uid);

        let finalHeader: VaultHeader;
        let finalDek: CryptoKey;
        let finalDoc: VaultDocument;

        if (remote) {
          finalHeader = remote.header;
          finalDek = await unlockDek(remote.header, password);
          const remoteDoc = await decryptJson<VaultDocument>(finalDek, remote.envelope, AAD_DOC);

          // Try merging with local IndexedDB copy if it unlocks with the same password
          let localDoc: VaultDocument | null = null;
          const localHdr = await storage.getHeader();
          if (localHdr) {
            try {
              const localDek = await unlockDek(localHdr, password);
              localDoc = await storage.loadDocument(localDek);
            } catch {
              // Ignore local copy if encrypted with another password
            }
          }
          finalDoc = localDoc ? mergeVaultDocuments(localDoc, remoteDoc) : remoteDoc;
          await storage.setHeader(finalHeader);
          await storage.saveDocument(finalDek, finalDoc);
          if (localDoc) {
            const rawEnv = await storage.getRawEnvelope();
            if (rawEnv) {
              await cloudPushEncryptedVault(cfg, user.uid, {
                v: 1,
                updatedAt: new Date().toISOString(),
                header: finalHeader,
                envelope: rawEnv,
              });
            }
          }
        } else {
          // First login on this cloud account: push existing local vault if unlockable, else create fresh
          const localHdr = await storage.getHeader();
          if (localHdr) {
            try {
              finalDek = await unlockDek(localHdr, password);
              finalHeader = localHdr;
              finalDoc = (await storage.loadDocument(finalDek)) ?? createEmptyVault();
            } catch {
              const created = await createVaultHeader(password);
              finalHeader = created.header;
              finalDek = created.dek;
              finalDoc = createEmptyVault();
            }
          } else {
            const created = await createVaultHeader(password);
            finalHeader = created.header;
            finalDek = created.dek;
            finalDoc = createEmptyVault();
          }
          finalDoc.auditLog = await appendAuditEntry(
            finalDoc.auditLog,
            'CLOUD_LINKED',
            'sync',
            user.uid,
            `Привязана облачная синхронизация (${user.email})`,
          );
          await storage.setHeader(finalHeader);
          await storage.saveDocument(finalDek, finalDoc);
          const rawEnv = await storage.getRawEnvelope();
          if (rawEnv) {
            await cloudPushEncryptedVault(cfg, user.uid, {
              v: 1,
              updatedAt: new Date().toISOString(),
              header: finalHeader,
              envelope: rawEnv,
            });
          }
        }

        headerRef.current = finalHeader;
        dekRef.current = finalDek;
        docRef.current = finalDoc;
        lastActivityRef.current = Date.now();
        setCloudUser(user);
        setDoc(finalDoc);
        setPrivacyMode(finalDoc.security.privacyModeDefault);
        setLastSyncedAt(new Date().toISOString());
        setSyncStatus('synced');
        setState('ready');
        notify('Вход выполнен, данные синхронизированы');
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Ошибка облачного входа.';
        setError(msg);
        setSyncError(msg);
        setSyncStatus('error');
      } finally {
        setBusy(false);
      }
    },
    [storage, notify],
  );

  const syncNow = useCallback(async () => {
    const cfg = cloudConfigRef.current;
    const user = cloudUserRef.current;
    const dek = dekRef.current;
    const hdr = headerRef.current;
    const currentDoc = docRef.current;
    if (!cfg || !user || !dek || !hdr || !currentDoc) {
      notify('Сначала войдите в облачный аккаунт');
      return;
    }
    setSyncStatus('syncing');
    setSyncError(null);
    try {
      const remote = await cloudPullEncryptedVault(cfg, user.uid);
      let nextDoc = currentDoc;
      if (remote) {
        const remoteDoc = await decryptJson<VaultDocument>(dek, remote.envelope, AAD_DOC);
        nextDoc = mergeVaultDocuments(currentDoc, remoteDoc);
      }
      setDoc(nextDoc);
      docRef.current = nextDoc;
      await storage.saveDocument(dek, nextDoc);
      await pushCurrentEnvelope(cfg, user);
      notify('Синхронизация завершена');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Ошибка синхронизации';
      setSyncStatus('error');
      setSyncError(msg);
      notify(msg);
    }
  }, [storage, pushCurrentEnvelope, notify]);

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
    cloudConfig,
    cloudUser,
    syncStatus,
    lastSyncedAt,
    syncError,
    saveCloudConfig,
    cloudLogin,
    syncNow,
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
