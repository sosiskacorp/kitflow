import type { EncryptedEnvelope, VaultHeader } from '../domain/schema';

export interface FirebaseCloudConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  appId: string;
  storageBucket?: string;
  messagingSenderId?: string;
}

export interface CloudUser {
  uid: string;
  email: string;
}

export interface RemoteEncryptedVault {
  v: 1;
  updatedAt: string;
  header: VaultHeader;
  envelope: EncryptedEnvelope;
}

export const CLOUD_CONFIG_STORAGE_KEY = 'kitflow-cloud-config-v1';

const REQUIRED_KEYS: (keyof FirebaseCloudConfig)[] = [
  'apiKey',
  'authDomain',
  'projectId',
  'appId',
];

function isValidConfig(obj: unknown): obj is FirebaseCloudConfig {
  if (!obj || typeof obj !== 'object') return false;
  const rec = obj as Record<string, unknown>;
  return REQUIRED_KEYS.every((k) => typeof rec[k] === 'string' && String(rec[k]).trim().length > 0);
}

/**
 * Safely parses either JSON or a pasted JS snippet (`const firebaseConfig = { ... };`)
 * from Firebase Console without using `eval` or `new Function`.
 */
export function parseFirebaseConfigInput(raw: string): FirebaseCloudConfig | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // 1. Try strict JSON first
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (isValidConfig(parsed)) {
      return {
        apiKey: parsed.apiKey.trim(),
        authDomain: parsed.authDomain.trim(),
        projectId: parsed.projectId.trim(),
        appId: parsed.appId.trim(),
        storageBucket: parsed.storageBucket?.trim() || undefined,
        messagingSenderId: parsed.messagingSenderId?.trim() || undefined,
      };
    }
  } catch {
    // Fall through to JS object literal field extraction
  }

  // 2. Safe regex field extraction for pasted JS snippet
  const extract = (key: string): string | undefined => {
    const re = new RegExp(`["']?${key}["']?\\s*:\\s*["']([^"']+)["']`);
    const match = re.exec(trimmed);
    return match?.[1]?.trim() || undefined;
  };

  const candidate: Partial<FirebaseCloudConfig> = {
    apiKey: extract('apiKey'),
    authDomain: extract('authDomain'),
    projectId: extract('projectId'),
    appId: extract('appId'),
    storageBucket: extract('storageBucket'),
    messagingSenderId: extract('messagingSenderId'),
  };

  if (!isValidConfig(candidate)) return null;
  return candidate;
}

export function loadCloudConfig(): FirebaseCloudConfig | null {
  const envApiKey = import.meta.env.VITE_FIREBASE_API_KEY as string | undefined;
  const envAuthDomain = import.meta.env.VITE_FIREBASE_AUTH_DOMAIN as string | undefined;
  const envProjectId = import.meta.env.VITE_FIREBASE_PROJECT_ID as string | undefined;
  const envAppId = import.meta.env.VITE_FIREBASE_APP_ID as string | undefined;

  if (envApiKey && envAuthDomain && envProjectId && envAppId) {
    return {
      apiKey: envApiKey.trim(),
      authDomain: envAuthDomain.trim(),
      projectId: envProjectId.trim(),
      appId: envAppId.trim(),
      storageBucket: (import.meta.env.VITE_FIREBASE_STORAGE_BUCKET as string | undefined)?.trim() || undefined,
      messagingSenderId:
        (import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID as string | undefined)?.trim() || undefined,
    };
  }

  if (typeof localStorage === 'undefined') return null;
  try {
    const raw = localStorage.getItem(CLOUD_CONFIG_STORAGE_KEY);
    if (!raw) return null;
    return parseFirebaseConfigInput(raw);
  } catch {
    return null;
  }
}

export function saveCloudConfigToStorage(config: FirebaseCloudConfig | null): void {
  if (typeof localStorage === 'undefined') return;
  if (!config) {
    localStorage.removeItem(CLOUD_CONFIG_STORAGE_KEY);
    return;
  }
  localStorage.setItem(CLOUD_CONFIG_STORAGE_KEY, JSON.stringify(config));
}

export function normalizeLoginToEmail(login: string): string {
  const cleaned = login.trim().toLowerCase();
  if (!cleaned) return '';
  return cleaned.includes('@') ? cleaned : `${cleaned}@kitflow.local`;
}

// Lazily initialized Firebase singletons (never imported in local-only mode)
async function getFirebaseServices(config: FirebaseCloudConfig) {
  const [{ initializeApp, getApps }, { getAuth }, { getFirestore }] = await Promise.all([
    import('firebase/app'),
    import('firebase/auth'),
    import('firebase/firestore'),
  ]);
  const appName = `kitflow-${config.projectId}`;
  const existing = getApps().find((a) => a.name === appName);
  const app = existing ?? initializeApp(config, appName);
  return {
    auth: getAuth(app),
    db: getFirestore(app),
  };
}

export function mapFirebaseAuthError(err: unknown): string {
  const code =
    err && typeof err === 'object' && 'code' in err ? String((err as { code: unknown }).code) : '';
  switch (code) {
    case 'auth/invalid-credential':
    case 'auth/wrong-password':
    case 'auth/user-not-found':
      return 'Неверный логин или пароль.';
    case 'auth/invalid-email':
      return 'Некорректный формат логина или email.';
    case 'auth/too-many-requests':
      return 'Слишком много попыток входа. Подождите немного и повторите.';
    case 'auth/network-request-failed':
      return 'Нет подключения к сети для входа.';
    default:
      return err instanceof Error ? err.message : 'Ошибка входа в облако.';
  }
}

export async function cloudSignIn(
  config: FirebaseCloudConfig,
  login: string,
  password: string,
): Promise<CloudUser> {
  const email = normalizeLoginToEmail(login);
  if (!email) throw new Error('Введите логин или email.');
  if (!password) throw new Error('Введите пароль.');

  const { auth } = await getFirebaseServices(config);
  const { signInWithEmailAndPassword } = await import('firebase/auth');
  try {
    const cred = await signInWithEmailAndPassword(auth, email, password);
    return { uid: cred.user.uid, email: cred.user.email ?? email };
  } catch (err) {
    throw new Error(mapFirebaseAuthError(err));
  }
}

export async function cloudSignOut(config: FirebaseCloudConfig): Promise<void> {
  const { auth } = await getFirebaseServices(config);
  const { signOut } = await import('firebase/auth');
  await signOut(auth);
}

export async function cloudPullEncryptedVault(
  config: FirebaseCloudConfig,
  uid: string,
): Promise<RemoteEncryptedVault | null> {
  const { db } = await getFirebaseServices(config);
  const { doc, getDoc } = await import('firebase/firestore');
  const snap = await getDoc(doc(db, 'users', uid, 'vault', 'main'));
  if (!snap.exists()) return null;
  const data = snap.data() as Partial<RemoteEncryptedVault>;
  if (
    data.v !== 1 ||
    typeof data.updatedAt !== 'string' ||
    !data.header ||
    !data.envelope ||
    data.envelope.alg !== 'AES-256-GCM'
  ) {
    throw new Error('Повреждён формат зашифрованных данных в облаке.');
  }
  return data as RemoteEncryptedVault;
}

export async function cloudPushEncryptedVault(
  config: FirebaseCloudConfig,
  uid: string,
  payload: RemoteEncryptedVault,
): Promise<void> {
  const { db } = await getFirebaseServices(config);
  const { doc, setDoc } = await import('firebase/firestore');
  await setDoc(doc(db, 'users', uid, 'vault', 'main'), {
    v: 1,
    updatedAt: payload.updatedAt,
    header: payload.header,
    envelope: payload.envelope,
  });
}
