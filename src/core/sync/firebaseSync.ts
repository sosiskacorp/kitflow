import { getApps, initializeApp } from 'firebase/app';
import { getAuth, signInWithEmailAndPassword, signOut } from 'firebase/auth';
import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  getFirestore,
  setDoc,
} from 'firebase/firestore';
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

/**
 * Public Firebase web app configuration for KitFlow.
 * Contains no secrets — access is strictly enforced by Firebase Auth and firestore.rules.
 */
export const DEFAULT_CLOUD_CONFIG: FirebaseCloudConfig = {
  apiKey: 'AIzaSyAAi7calFKWowSAEKQvSKkxXyOfA8MRv1g',
  authDomain: 'kitflow-a12b1.firebaseapp.com',
  projectId: 'kitflow-a12b1',
  storageBucket: 'kitflow-a12b1.firebasestorage.app',
  messagingSenderId: '111740150259',
  appId: '1:111740150259:web:7ef8690dc5635fc3203286',
};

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
  if (import.meta.env.VITE_LOCAL_ONLY === '1') {
    return null;
  }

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

  return DEFAULT_CLOUD_CONFIG;
}

export function normalizeLoginToEmail(login: string): string {
  const cleaned = login.trim().toLowerCase();
  if (!cleaned) return '';
  return cleaned.includes('@') ? cleaned : `${cleaned}@kitflow.local`;
}

// Lazily initialized Firebase app singletons (zero network calls until used)
function getFirebaseServices(config: FirebaseCloudConfig) {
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

  const { auth } = getFirebaseServices(config);
  try {
    const cred = await signInWithEmailAndPassword(auth, email, password);
    return { uid: cred.user.uid, email: cred.user.email ?? email };
  } catch (err) {
    throw new Error(mapFirebaseAuthError(err));
  }
}

export async function cloudSignOut(config: FirebaseCloudConfig): Promise<void> {
  const { auth } = getFirebaseServices(config);
  await signOut(auth);
}

/** Restores the currently authenticated Firebase user across page reloads (no sign-in prompt). */
export async function cloudRestoreCurrentUser(
  config: FirebaseCloudConfig,
): Promise<CloudUser | null> {
  const { auth } = getFirebaseServices(config);
  await auth.authStateReady();
  const u = auth.currentUser;
  if (!u) return null;
  return { uid: u.uid, email: u.email ?? '' };
}

export async function cloudPullEncryptedVault(
  config: FirebaseCloudConfig,
  uid: string,
): Promise<RemoteEncryptedVault | null> {
  const { db } = getFirebaseServices(config);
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

/** Лимит размера шифротекста базы в одном документе Firestore (в символах base64). */
export const CLOUD_VAULT_LIMIT_BYTES = 880_000;

export async function cloudPushEncryptedVault(
  config: FirebaseCloudConfig,
  uid: string,
  payload: RemoteEncryptedVault,
): Promise<void> {
  if (payload.envelope.ciphertext.length > CLOUD_VAULT_LIMIT_BYTES) {
    throw new Error(
      `Зашифрованная база превышает лимит облачного документа (${Math.round(payload.envelope.ciphertext.length / 1024)} КБ).`,
    );
  }
  const cleanHeader: Record<string, string | number> = {
    v: 1,
    kdf: payload.header.kdf,
    iterations: payload.header.iterations,
    salt: payload.header.salt,
    wrappedDekIv: payload.header.wrappedDekIv,
    wrappedDekCiphertext: payload.header.wrappedDekCiphertext,
  };
  if (typeof payload.header.createdAt === 'string') cleanHeader.createdAt = payload.header.createdAt;
  if (typeof payload.header.updatedAt === 'string') cleanHeader.updatedAt = payload.header.updatedAt;

  const cleanEnvelope: Record<string, string | number> = {
    v: 1,
    alg: 'AES-256-GCM',
    iv: payload.envelope.iv,
    aad: payload.envelope.aad,
    ciphertext: payload.envelope.ciphertext,
  };

  const { db } = getFirebaseServices(config);
  await setDoc(doc(db, 'users', uid, 'vault', 'main'), {
    v: 1,
    updatedAt: payload.updatedAt,
    header: cleanHeader,
    envelope: cleanEnvelope,
  });
}

export interface RemoteEncryptedCard {
  id: string;
  v: 1;
  updatedAt: string;
  envelope: EncryptedEnvelope;
}

export async function cloudPullAllCards(
  config: FirebaseCloudConfig,
  uid: string,
): Promise<RemoteEncryptedCard[]> {
  const { db } = getFirebaseServices(config);
  const snap = await getDocs(collection(db, 'users', uid, 'cards'));
  const out: RemoteEncryptedCard[] = [];
  snap.forEach((docSnap) => {
    const data = docSnap.data() as Partial<RemoteEncryptedCard>;
    if (
      data.v === 1 &&
      typeof data.updatedAt === 'string' &&
      data.envelope &&
      data.envelope.alg === 'AES-256-GCM'
    ) {
      out.push({
        id: docSnap.id,
        v: 1,
        updatedAt: data.updatedAt,
        envelope: data.envelope,
      });
    }
  });
  return out;
}

export async function cloudPushCard(
  config: FirebaseCloudConfig,
  uid: string,
  cardId: string,
  updatedAt: string,
  envelope: EncryptedEnvelope,
): Promise<void> {
  if (envelope.ciphertext.length > 195_000) {
    throw new Error('Карточка товара слишком большая (попробуйте изображение меньшего размера).');
  }
  const { db } = getFirebaseServices(config);
  await setDoc(doc(db, 'users', uid, 'cards', cardId), {
    v: 1,
    updatedAt,
    envelope: {
      v: 1,
      alg: 'AES-256-GCM',
      iv: envelope.iv,
      aad: envelope.aad,
      ciphertext: envelope.ciphertext,
    },
  });
}

export async function cloudDeleteCard(
  config: FirebaseCloudConfig,
  uid: string,
  cardId: string,
): Promise<void> {
  const { db } = getFirebaseServices(config);
  await deleteDoc(doc(db, 'users', uid, 'cards', cardId));
}
