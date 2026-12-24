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
import {
  computeProductCardId,
  normalizeProductName,
} from '../core/domain/productCards';
import type { ProductCard, VaultDocument, VaultHeader } from '../core/domain/schema';
import {
  cloudDeleteCard,
  cloudPullAllCards,
  cloudPullEncryptedVault,
  cloudPushCard,
  cloudPushEncryptedVault,
  cloudRestoreCurrentUser,
  cloudSignIn,
  cloudSignOut,
  loadCloudConfig,
  type CloudUser,
  type FirebaseCloudConfig,
} from '../core/sync/firebaseSync';
import { mergeVaultDocuments, normalizeVaultDocument } from '../core/sync/mergeVault';
import { mergeBeforeCloudPush } from '../core/sync/pushMerge';
import {
  computeSessionExpiresAt,
  isPermanentSessionError,
  migrateSecuritySettings,
  shouldAutoLock,
} from '../core/session/sessionPolicy';
import {
  encryptedIndexedDbStore,
  requestPersistentStorage,
  type VaultStorage,
} from '../storage/vaultStorage';

export type VaultState = 'loading' | 'create' | 'unlock' | 'ready';
export type SyncStatus = 'local' | 'syncing' | 'synced' | 'error';

const AAD_DOC = 'records:vault-doc-v1:v1';

// Remember only non-sensitive biometric flag (credentialId is a public WebAuthn handle).
// Zero business data ever touches localStorage.
const BIOMETRIC_HANDLE_KEY = 'siz_vault_webauthn_handle';
const LOCK_ON_HIDDEN_KEY = 'kitflow-lock-on-hidden';

export interface ToastAction {
  label: string;
  onClick: () => void;
}

export interface ToastState {
  message: string;
  action?: ToastAction;
}

const TOAST_DURATION_MS = 3200;
const TOAST_ACTION_DURATION_MS = 8000;

export function useVaultStore(storage: VaultStorage = encryptedIndexedDbStore) {
  const [state, setState] = useState<VaultState>('loading');
  const [doc, setDoc] = useState<VaultDocument | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [toast, setToast] = useState<ToastState | null>(null);
  const [privacyMode, setPrivacyMode] = useState(false);
  const [biometricAvailable, setBiometricAvailable] = useState(false);
  const [biometricCredentialId, setBiometricCredentialId] = useState<string | null>(() => {
    try {
      return localStorage.getItem(BIOMETRIC_HANDLE_KEY);
    } catch {
      return null;
    }
  });
  const [cloudConfig] = useState<FirebaseCloudConfig | null>(() => loadCloudConfig());
  const [cloudUser, setCloudUser] = useState<CloudUser | null>(null);
  const [cards, setCards] = useState<Record<string, ProductCard>>({});
  const [lockOnHidden, setLockOnHiddenState] = useState<boolean>(() => {
    try {
      return localStorage.getItem(LOCK_ON_HIDDEN_KEY) === '1';
    } catch {
      return false;
    }
  });
  const [syncStatus, setSyncStatus] = useState<SyncStatus>('local');
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);
  const [syncError, setSyncError] = useState<string | null>(null);
  // Длина ciphertext локальной зашифрованной копии — именно она уходит в облачный документ.
  const [cloudVaultBytes, setCloudVaultBytes] = useState<number | null>(null);

  // Non-extractable DEK lives strictly in RAM while unlocked
  const dekRef = useRef<CryptoKey | null>(null);
  const headerRef = useRef<VaultHeader | null>(null);
  const docRef = useRef<VaultDocument | null>(null);
  const cloudConfigRef = useRef<FirebaseCloudConfig | null>(cloudConfig);
  const cloudUserRef = useRef<CloudUser | null>(cloudUser);
  const pushTimerRef = useRef<number | null>(null);
  const lastActivityRef = useRef<number>(Date.now());
  const lastSessionTouchRef = useRef<number>(0);
  const sessionPassphraseHintRef = useRef<string | null>(null); // cleared on lock

  const setLockOnHidden = useCallback((value: boolean) => {
    setLockOnHiddenState(value);
    try {
      if (value) localStorage.setItem(LOCK_ON_HIDDEN_KEY, '1');
      else localStorage.removeItem(LOCK_ON_HIDDEN_KEY);
    } catch {
      // ignore storage quota errors
    }
  }, []);

  const persistSession = useCallback(
    async (dek: CryptoKey, targetDoc: VaultDocument, user: CloudUser | null) => {
      const expiresAt = computeSessionExpiresAt(Date.now(), targetDoc.security.autoLockMinutes);
      lastSessionTouchRef.current = Date.now();
      try {
        await storage.setSession({
          dek,
          expiresAt,
          cloudUser: user ?? undefined,
        });
      } catch {
        // Ignore browsers that block storing CryptoKey in IndexedDB
      }
    },
    [storage],
  );

  const applySecurityMigration = useCallback(
    (targetDoc: VaultDocument): { doc: VaultDocument; migrated: boolean } => {
      const { security, migrated } = migrateSecuritySettings(targetDoc.security);
      if (!migrated) return { doc: targetDoc, migrated: false };
      return {
        doc: {
          ...targetDoc,
          security,
          updatedAt: new Date().toISOString(),
        },
        migrated: true,
      };
    },
    [],
  );

  cloudConfigRef.current = cloudConfig;
  cloudUserRef.current = cloudUser;
  docRef.current = doc;

  const refreshCloudVaultBytes = useCallback(async () => {
    try {
      const env = await storage.getRawEnvelope();
      setCloudVaultBytes(env ? env.ciphertext.length : null);
    } catch {
      // Размер облачной копии — вспомогательная информация, ошибку не показываем
    }
  }, [storage]);

  const toastTimerRef = useRef<number | null>(null);

  const notify = useCallback((msg: string, action?: ToastAction) => {
    const next: ToastState = action ? { message: msg, action } : { message: msg };
    setToast(next);
    if (toastTimerRef.current !== null) {
      window.clearTimeout(toastTimerRef.current);
    }
    toastTimerRef.current = window.setTimeout(
      () => {
        toastTimerRef.current = null;
        setToast((prev) => (prev === next ? null : prev));
      },
      action ? TOAST_ACTION_DURATION_MS : TOAST_DURATION_MS,
    );
  }, []);

  // Bootstrap: check for active persisted session (so F5 / reload stays logged in)
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const [hdr, bio, savedSession] = await Promise.all([
          storage.getHeader(),
          isPlatformBiometricAvailable(),
          storage.getSession().catch(() => null),
        ]);
        if (!active) return;
        setBiometricAvailable(bio);
        headerRef.current = hdr;

        if (hdr && savedSession && Date.now() < savedSession.expiresAt) {
          const tryRestore = async () => {
            const rawLoaded = await storage.loadDocument(savedSession.dek);
            const normalized = rawLoaded ? normalizeVaultDocument(rawLoaded) : null;
            if (!normalized) return null;
            const { doc: loaded, migrated } = applySecurityMigration(normalized);
            const loadedCards = await storage.loadAllCards(savedSession.dek);
            return { rawLoaded, loaded, migrated, loadedCards };
          };
          let restored: Awaited<ReturnType<typeof tryRestore>> = null;
          let permanentError = false;
          try {
            restored = await tryRestore();
          } catch (restoreErr) {
            if (isPermanentSessionError(restoreErr)) {
              permanentError = true;
            } else {
              // Retry once after brief pause (e.g., closing IndexedDB handle after sleep)
              await new Promise((r) => window.setTimeout(r, 50));
              try {
                restored = await tryRestore();
              } catch (retryErr) {
                permanentError = isPermanentSessionError(retryErr);
              }
            }
          }
          if (!active) return;
          if (restored) {
            const { rawLoaded, loaded, migrated, loadedCards } = restored;
            dekRef.current = savedSession.dek;
            docRef.current = loaded;
            lastActivityRef.current = Date.now();
            void requestPersistentStorage();
            if (
              migrated ||
              (rawLoaded &&
                (rawLoaded.memos.length !== loaded.memos.length ||
                  rawLoaded.items.length !== loaded.items.length ||
                  rawLoaded.suppliers.length !== loaded.suppliers.length ||
                  rawLoaded.rules.length !== loaded.rules.length))
            ) {
              void storage.saveDocument(savedSession.dek, loaded).catch(() => {});
            }
            setDoc(loaded);
            setCards(loadedCards);
            setPrivacyMode(loaded.security.privacyModeDefault);
            void refreshCloudVaultBytes();
            setState('ready');

            const cfg = cloudConfigRef.current;
            let restoredUser: CloudUser | null = savedSession.cloudUser ?? null;
            if (cfg) {
              try {
                const fbUser = await cloudRestoreCurrentUser(cfg);
                if (fbUser) restoredUser = fbUser;
              } catch {
                // Keep cached cloudUser hint if offline
              }
            }
            if (!active) return;
            if (restoredUser) {
              setCloudUser(restoredUser);
              setSyncStatus('synced');
            }
            void persistSession(savedSession.dek, loaded, restoredUser);

            // Silent background cloud pull/merge on reload
            if (cfg && restoredUser) {
              void (async () => {
                try {
                  const remote = await cloudPullEncryptedVault(cfg, restoredUser.uid);
                  if (remote && active && dekRef.current) {
                    const remoteDoc = await decryptJson<VaultDocument>(
                      dekRef.current,
                      remote.envelope,
                      AAD_DOC,
                    );
                    if (Date.parse(remoteDoc.updatedAt) > Date.parse(loaded.updatedAt)) {
                      const merged = normalizeVaultDocument(
                        mergeVaultDocuments(docRef.current ?? loaded, remoteDoc),
                      );
                      const { doc: finalMerged } = applySecurityMigration(merged);
                      setDoc(finalMerged);
                      docRef.current = finalMerged;
                      await storage.saveDocument(dekRef.current, finalMerged);
                      void refreshCloudVaultBytes();
                    }
                  }
                } catch {
                  // Stay usable offline on reload
                }
              })();
            }
            return;
          }
          if (permanentError) {
            void storage.clearSession().catch(() => {});
          }
        } else if (savedSession) {
          void storage.clearSession().catch(() => {});
        }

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
  }, [storage, persistSession, applySecurityMigration, refreshCloudVaultBytes]);

  const pushCurrentEnvelope = useCallback(
    async (
      cfg: FirebaseCloudConfig,
      user: CloudUser,
      options?: { replaceCloud?: boolean },
    ) => {
      const hdr = headerRef.current;
      const dek = dekRef.current;
      const currentDoc = docRef.current;
      const sendLocalEnvelope = async () => {
        const rawEnv = await storage.getRawEnvelope();
        if (!hdr || !rawEnv) return;
        setCloudVaultBytes(rawEnv.ciphertext.length);
        await cloudPushEncryptedVault(cfg, user.uid, {
          v: 1,
          updatedAt: new Date().toISOString(),
          header: hdr,
          envelope: rawEnv,
        });
      };
      if (!hdr) return;
      if (!dek || !currentDoc) {
        // Нет ключа/документа в памяти — отправляем как раньше, без слияния.
        await sendLocalEnvelope();
      } else {
        // Перед каждой отправкой подтягиваем облако и сливаем, чтобы не затереть чужие правки и надгробия.
        await mergeBeforeCloudPush({
          pull: () => cloudPullEncryptedVault(cfg, user.uid),
          decrypt: (envelope) => decryptJson<VaultDocument>(dek, envelope, AAD_DOC),
          currentDoc: docRef.current ?? currentDoc,
          getCurrentDoc: () => docRef.current ?? currentDoc,
          onMerged: async (merged) => {
            setDoc(merged);
            docRef.current = merged;
            await storage.saveDocument(dek, merged);
          },
          push: sendLocalEnvelope,
          replaceCloud: options?.replaceCloud,
        });
      }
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
    }, 500);
  }, [pushCurrentEnvelope]);

  const lockVault = useCallback(() => {
    const cfg = cloudConfigRef.current;
    const user = cloudUserRef.current;
    const hadPendingPush = pushTimerRef.current !== null;
    if (pushTimerRef.current !== null) {
      window.clearTimeout(pushTimerRef.current);
      pushTimerRef.current = null;
    }
    const finalize = () => {
      if (cfg && user) {
        void cloudSignOut(cfg).catch(() => {
          // Ignore network errors on sign-out
        });
      }
      dekRef.current = null;
      sessionPassphraseHintRef.current = null;
      void storage.clearSession().catch(() => {});
      setCloudUser(null);
      setCards({});
      setSyncStatus('local');
      setSyncError(null);
      setDoc(null);
      setCloudVaultBytes(null);
      setError(null);
      setState(headerRef.current ? 'unlock' : 'create');
    };
    if (hadPendingPush && cfg && user && dekRef.current && headerRef.current) {
      void pushCurrentEnvelope(cfg, user)
        .catch(() => {
          // Keep encrypted copy safely in IndexedDB even if offline
        })
        .finally(finalize);
    } else {
      finalize();
    }
  }, [pushCurrentEnvelope, storage]);

  // Inactivity & optional tab-hidden auto-lock (disabled by default -> 30-day rolling session)
  const autoLockMinutes = doc?.security.autoLockMinutes ?? 0;
  useEffect(() => {
    if (state !== 'ready') return;
    const TOUCH_THROTTLE_MS = 300_000;
    const bump = () => {
      const now = Date.now();
      lastActivityRef.current = now;
      if (dekRef.current && docRef.current && now - lastSessionTouchRef.current > TOUCH_THROTTLE_MS) {
        void persistSession(dekRef.current, docRef.current, cloudUserRef.current);
      }
    };
    const events = ['pointerdown', 'keydown', 'scroll', 'touchstart', 'mousemove', 'focus'];
    for (const ev of events) window.addEventListener(ev, bump, { passive: true });

    const interval =
      autoLockMinutes > 0
        ? window.setInterval(() => {
            if (shouldAutoLock(lastActivityRef.current, Date.now(), autoLockMinutes)) {
              lockVault();
            }
          }, 30_000)
        : null;

    const onVisibility = () => {
      if (document.hidden) {
        if (lockOnHidden) {
          lockVault();
        } else if (dekRef.current && docRef.current) {
          void persistSession(dekRef.current, docRef.current, cloudUserRef.current);
        }
        return;
      }
      const now = Date.now();
      lastActivityRef.current = now;
      if (dekRef.current && docRef.current && now - lastSessionTouchRef.current > TOUCH_THROTTLE_MS) {
        void persistSession(dekRef.current, docRef.current, cloudUserRef.current);
      }
      const cfg = cloudConfigRef.current;
      if (cfg && !cloudUserRef.current && dekRef.current) {
        void cloudRestoreCurrentUser(cfg)
          .then((fbUser) => {
            if (fbUser && dekRef.current) {
              setCloudUser(fbUser);
              setSyncStatus('synced');
            }
          })
          .catch(() => {});
      }
    };
    document.addEventListener('visibilitychange', onVisibility);

    return () => {
      for (const ev of events) window.removeEventListener(ev, bump);
      if (interval !== null) window.clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [state, autoLockMinutes, lockOnHidden, lockVault, persistSession]);

  const persistDoc = useCallback(
    async (next: VaultDocument) => {
      const dek = dekRef.current;
      if (!dek) throw new Error('Сессия заблокирована.');
      await storage.saveDocument(dek, next);
      await refreshCloudVaultBytes();
    },
    [storage, refreshCloudVaultBytes],
  );

  const updateDoc = useCallback(
    async (
      updater: (prev: VaultDocument) => VaultDocument,
      audit?: { action: string; entityType: string; entityId: string; summary: string },
      options?: { immediate?: boolean; replaceCloud?: boolean },
    ) => {
      const current = docRef.current ?? doc;
      if (!current || !dekRef.current) return;
      let next = updater(current);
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
      if ((options?.immediate || options?.replaceCloud) && cloudConfigRef.current && cloudUserRef.current) {
        if (pushTimerRef.current !== null) {
          window.clearTimeout(pushTimerRef.current);
          pushTimerRef.current = null;
        }
        setSyncStatus('syncing');
        try {
          await pushCurrentEnvelope(cloudConfigRef.current, cloudUserRef.current, {
            replaceCloud: options.replaceCloud,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : 'Ошибка синхронизации';
          setSyncStatus('error');
          setSyncError(msg);
          notify(msg);
        }
      } else {
        scheduleCloudPush();
      }
    },
    [doc, persistDoc, pushCurrentEnvelope, scheduleCloudPush, notify],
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
        await persistSession(dek, initial, null);
        headerRef.current = header;
        dekRef.current = dek;
        lastActivityRef.current = Date.now();
        setDoc(initial);
        setPrivacyMode(initial.security.privacyModeDefault);
        void refreshCloudVaultBytes();
        setState('ready');
        notify('Рабочее пространство создано');
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Не удалось создать рабочее пространство.');
      } finally {
        setBusy(false);
      }
    },
    [storage, notify, persistSession, refreshCloudVaultBytes],
  );

  const unlockVault = useCallback(
    async (passphrase: string) => {
      const header = headerRef.current;
      if (!header) return;
      setBusy(true);
      setError(null);
      try {
        const dek = await unlockDek(header, passphrase);
        const rawLoaded = (await storage.loadDocument(dek)) ?? createEmptyVault();
        const { doc: loaded, migrated } = applySecurityMigration(rawLoaded);
        if (migrated) {
          await storage.saveDocument(dek, loaded);
        }
        const loadedCards = await storage.loadAllCards(dek);
        await persistSession(dek, loaded, null);
        void requestPersistentStorage();
        dekRef.current = dek;
        docRef.current = loaded;
        lastActivityRef.current = Date.now();
        setDoc(loaded);
        setCards(loadedCards);
        setPrivacyMode(loaded.security.privacyModeDefault);
        void refreshCloudVaultBytes();
        setState('ready');
        notify('Вход выполнен');
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Ошибка входа');
      } finally {
        setBusy(false);
      }
    },
    [storage, notify, persistSession, applySecurityMigration, refreshCloudVaultBytes],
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
        const { doc: finalDoc } = applySecurityMigration({ ...restoredDoc, auditLog: nextLog });
        await storage.setHeader(header);
        await storage.saveDocument(dek, finalDoc);
        await persistSession(dek, finalDoc, cloudUserRef.current);
        void requestPersistentStorage();
        headerRef.current = header;
        dekRef.current = dek;
        docRef.current = finalDoc;
        lastActivityRef.current = Date.now();
        setDoc(finalDoc);
        void refreshCloudVaultBytes();
        setState('ready');
        notify('Резервная копия восстановлена');
      } catch (err) {
        setError(err instanceof Error ? err.message : 'Не удалось восстановить резервную копию.');
      } finally {
        setBusy(false);
      }
    },
    [storage, notify, persistSession, applySecurityMigration, refreshCloudVaultBytes],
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
    setCloudVaultBytes(null);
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

  const deleteEncryptedAttachment = useCallback(
    async (id: string): Promise<void> => {
      await storage.deleteAttachment(id);
    },
    [storage],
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
          const mergedDoc = normalizeVaultDocument(
            localDoc ? mergeVaultDocuments(localDoc, remoteDoc) : remoteDoc,
          );
          const { doc: migratedDoc, migrated: securityMigrated } = applySecurityMigration(mergedDoc);
          finalDoc = migratedDoc;
          await storage.setHeader(finalHeader);
          await storage.saveDocument(finalDek, finalDoc);
          if (localDoc || securityMigrated) {
            const rawEnv = await storage.getRawEnvelope();
            if (rawEnv) {
              try {
                await cloudPushEncryptedVault(cfg, user.uid, {
                  v: 1,
                  updatedAt: new Date().toISOString(),
                  header: finalHeader,
                  envelope: rawEnv,
                });
              } catch (pushErr) {
                const pMsg = pushErr instanceof Error ? pushErr.message : 'Ошибка отправки в облако';
                setSyncError(pMsg);
                setSyncStatus('error');
                notify(pMsg);
              }
            }
          }
        } else {
          // First login on this cloud account: push existing local vault if unlockable, else create fresh
          const localHdr = await storage.getHeader();
          if (localHdr) {
            try {
              finalDek = await unlockDek(localHdr, password);
              finalHeader = localHdr;
              finalDoc = normalizeVaultDocument(
                (await storage.loadDocument(finalDek)) ?? createEmptyVault(),
              );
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
            try {
              await cloudPushEncryptedVault(cfg, user.uid, {
                v: 1,
                updatedAt: new Date().toISOString(),
                header: finalHeader,
                envelope: rawEnv,
              });
            } catch (pushErr) {
              const pMsg = pushErr instanceof Error ? pushErr.message : 'Ошибка первичной выгрузки в облако';
              setSyncError(pMsg);
              setSyncStatus('error');
              notify(pMsg);
            }
          }
        }

        // Load local encrypted product cards & merge with cloud cards
        const localCards = await storage.loadAllCards(finalDek);
        const mergedCards: Record<string, ProductCard> = { ...localCards };
        try {
          const remoteCards = await cloudPullAllCards(cfg, user.uid);
          for (const rc of remoteCards) {
            try {
              const decoded = await decryptJson<ProductCard>(finalDek, rc.envelope, `cards:${rc.id}:v1`);
              const existing = mergedCards[rc.id];
              if (!existing || Date.parse(decoded.updatedAt) > Date.parse(existing.updatedAt)) {
                mergedCards[rc.id] = decoded;
                await storage.saveCard(finalDek, decoded);
              }
            } catch {
              // Skip unreadable remote card
            }
          }
        } catch {
          // Cards subcollection may not exist yet or rules still propagating
        }

        headerRef.current = finalHeader;
        dekRef.current = finalDek;
        docRef.current = finalDoc;
        lastActivityRef.current = Date.now();
        await persistSession(finalDek, finalDoc, user);
        void requestPersistentStorage();
        setCloudUser(user);
        setDoc(finalDoc);
        setCards(mergedCards);
        setPrivacyMode(finalDoc.security.privacyModeDefault);
        setLastSyncedAt(new Date().toISOString());
        setSyncStatus((prev) => (prev === 'error' ? 'error' : 'synced'));
        void refreshCloudVaultBytes();
        setState('ready');
        notify('Вход выполнен');
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Ошибка облачного входа.';
        setError(msg);
        setSyncError(msg);
        setSyncStatus('error');
      } finally {
        setBusy(false);
      }
    },
    [storage, notify, persistSession, applySecurityMigration, refreshCloudVaultBytes],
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
      let nextDoc = normalizeVaultDocument(currentDoc);
      if (remote) {
        const remoteDoc = await decryptJson<VaultDocument>(dek, remote.envelope, AAD_DOC);
        nextDoc = normalizeVaultDocument(mergeVaultDocuments(currentDoc, remoteDoc));
      }
      setDoc(nextDoc);
      docRef.current = nextDoc;
      await storage.saveDocument(dek, nextDoc);
      await refreshCloudVaultBytes();
      await pushCurrentEnvelope(cfg, user);
      // Sync encrypted product cards too
      const localCards = await storage.loadAllCards(dek);
      const mergedCards: Record<string, ProductCard> = { ...localCards };
      try {
        const remoteCards = await cloudPullAllCards(cfg, user.uid);
        for (const rc of remoteCards) {
          try {
            const decoded = await decryptJson<ProductCard>(dek, rc.envelope, `cards:${rc.id}:v1`);
            const existing = mergedCards[rc.id];
            if (!existing || Date.parse(decoded.updatedAt) > Date.parse(existing.updatedAt)) {
              mergedCards[rc.id] = decoded;
              await storage.saveCard(dek, decoded);
            }
          } catch {
            // Skip unreadable card
          }
        }
      } catch {
        // Ignore if cards rules not ready yet
      }
      setCards(mergedCards);
      notify('Синхронизация завершена');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Ошибка синхронизации';
      setSyncStatus('error');
      setSyncError(msg);
      notify(msg);
    }
  }, [storage, pushCurrentEnvelope, notify, refreshCloudVaultBytes]);

  const saveProductCard = useCallback(
    async (card: ProductCard) => {
      const dek = dekRef.current;
      if (!dek) throw new Error('Сессия заблокирована');
      const stamped: ProductCard = { ...card, updatedAt: new Date().toISOString() };
      const env = await storage.saveCard(dek, stamped);
      setCards((prev) => ({ ...prev, [stamped.id]: stamped }));
      const cfg = cloudConfigRef.current;
      const user = cloudUserRef.current;
      if (cfg && user) {
        try {
          await cloudPushCard(cfg, user.uid, stamped.id, stamped.updatedAt, env);
        } catch (err) {
          notify(err instanceof Error ? err.message : 'Карточка сохранена локально (облако недоступно)');
          return;
        }
      }
      notify('Карточка товара сохранена');
    },
    [storage, notify],
  );

  const importProductCards = useCallback(
    async (incoming: Partial<ProductCard>[]) => {
      const dek = dekRef.current;
      if (!dek) throw new Error('Сессия заблокирована');
      const now = new Date().toISOString();
      const cfg = cloudConfigRef.current;
      const user = cloudUserRef.current;
      const nextMap: Record<string, ProductCard> = {};
      let count = 0;

      for (const raw of incoming) {
        const nameSource = raw.normalizedName || raw.displayName;
        if (!nameSource || !String(nameSource).trim()) continue;
        const normalizedName = normalizeProductName(String(nameSource));
        if (!normalizedName) continue;
        const id = await computeProductCardId(normalizedName);
        const card: ProductCard = {
          id,
          normalizedName,
          displayName: String(raw.displayName || nameSource).trim(),
          article: raw.article ? String(raw.article).trim() : undefined,
          description: raw.description ? String(raw.description).trim() : undefined,
          specs: raw.specs ? String(raw.specs).trim() : undefined,
          sourceUrl: raw.sourceUrl ? String(raw.sourceUrl).trim() : undefined,
          imageDataUrl: undefined,
          updatedAt: now,
        };
        const env = await storage.saveCard(dek, card);
        nextMap[id] = card;
        count += 1;
        if (cfg && user) {
          void cloudPushCard(cfg, user.uid, id, now, env).catch(() => {
            // Keep locally if cloud push fails for a single card
          });
        }
      }

      if (count > 0) {
        setCards((prev) => ({ ...prev, ...nextMap }));
      }
      notify(`Загружено карточек товаров: ${count}`);
      return count;
    },
    [storage, notify],
  );

  const deleteProductCard = useCallback(
    async (cardId: string) => {
      await storage.deleteCard(cardId);
      setCards((prev) => {
        const next = { ...prev };
        delete next[cardId];
        return next;
      });
      const cfg = cloudConfigRef.current;
      const user = cloudUserRef.current;
      if (cfg && user) {
        void cloudDeleteCard(cfg, user.uid, cardId).catch(() => {
          // Ignore cloud delete error
        });
      }
      notify('Карточка удалена');
    },
    [storage, notify],
  );

  return {
    state,
    doc,
    cards,
    busy,
    error,
    toast,
    privacyMode,
    setPrivacyMode,
    lockOnHidden,
    setLockOnHidden,
    biometricAvailable,
    biometricEnabled: Boolean(biometricCredentialId),
    cloudConfig,
    cloudUser,
    syncStatus,
    lastSyncedAt,
    syncError,
    cloudVaultBytes,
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
    deleteEncryptedAttachment,
    saveProductCard,
    importProductCards,
    deleteProductCard,
  };
}
