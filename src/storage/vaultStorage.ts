import {
  decryptBytes,
  decryptJson,
  encryptBytes,
  encryptJson,
} from '../core/crypto/envelope';
import type {
  EncryptedEnvelope,
  ProductCard,
  VaultDocument,
  VaultHeader,
} from '../core/domain/schema';

export interface SessionRecord {
  dek: CryptoKey;
  expiresAt: number;
  cloudUser?: { uid: string; email: string };
}

export interface VaultStorage {
  getHeader(): Promise<VaultHeader | null>;
  setHeader(header: VaultHeader): Promise<void>;
  getSession(): Promise<SessionRecord | null>;
  setSession(session: SessionRecord): Promise<void>;
  clearSession(): Promise<void>;
  loadDocument(dek: CryptoKey): Promise<VaultDocument | null>;
  saveDocument(dek: CryptoKey, doc: VaultDocument): Promise<void>;
  putAttachment(dek: CryptoKey, id: string, bytes: Uint8Array): Promise<void>;
  getAttachment(dek: CryptoKey, id: string): Promise<Uint8Array | null>;
  deleteAttachment(id: string): Promise<void>;
  loadAllCards(dek: CryptoKey): Promise<Record<string, ProductCard>>;
  saveCard(dek: CryptoKey, card: ProductCard): Promise<EncryptedEnvelope>;
  deleteCard(cardId: string): Promise<void>;
  getRawEnvelope(): Promise<EncryptedEnvelope | null>;
  destroyVault(): Promise<void>;
}

const DB_NAME = 'siz-vault-db';
const DB_VERSION = 1;
const STORE_META = 'meta';
const STORE_RECORDS = 'records';
const STORE_ATTACHMENTS = 'attachments';

const KEY_HEADER = 'vault-header-v1';
const KEY_SESSION = 'vault-session-v1';
const KEY_DOC = 'vault-doc-v1';
const AAD_DOC = 'records:vault-doc-v1:v1';

let cachedDb: Promise<IDBDatabase> | null = null;

function isStaleConnectionError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const name = 'name' in err ? String((err as { name: unknown }).name) : '';
  const message = 'message' in err ? String((err as { message: unknown }).message).toLowerCase() : '';
  return (
    name === 'InvalidStateError' ||
    name === 'AbortError' ||
    message.includes('closing') ||
    message.includes('closed')
  );
}

function openVaultDb(): Promise<IDBDatabase> {
  if (cachedDb) return cachedDb;
  cachedDb = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_META)) db.createObjectStore(STORE_META);
      if (!db.objectStoreNames.contains(STORE_RECORDS)) db.createObjectStore(STORE_RECORDS);
      if (!db.objectStoreNames.contains(STORE_ATTACHMENTS)) db.createObjectStore(STORE_ATTACHMENTS);
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onclose = () => {
        cachedDb = null;
      };
      db.onversionchange = () => {
        db.close();
        cachedDb = null;
      };
      db.onabort = () => {
        cachedDb = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      cachedDb = null;
      reject(req.error);
    };
  });
  return cachedDb;
}

async function withStore<T>(
  storeName: string,
  mode: IDBTransactionMode,
  runner: (store: IDBObjectStore) => Promise<T>,
): Promise<T> {
  try {
    const db = await openVaultDb();
    const tx = db.transaction(storeName, mode);
    return await runner(tx.objectStore(storeName));
  } catch (err) {
    if (!isStaleConnectionError(err)) throw err;
    cachedDb = null;
    const db = await openVaultDb();
    const tx = db.transaction(storeName, mode);
    return await runner(tx.objectStore(storeName));
  }
}

function idbGet<T>(storeName: string, key: string): Promise<T | null> {
  return withStore(storeName, 'readonly', (store) => {
    return new Promise<T | null>((resolve, reject) => {
      const req = store.get(key);
      req.onsuccess = () => resolve((req.result as T | undefined) ?? null);
      req.onerror = () => reject(req.error);
    });
  });
}

function idbPut<T>(storeName: string, key: string, value: T): Promise<void> {
  return withStore(storeName, 'readwrite', (store) => {
    return new Promise<void>((resolve, reject) => {
      const req = store.put(value, key);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  });
}

function idbDelete(storeName: string, key: string): Promise<void> {
  return withStore(storeName, 'readwrite', (store) => {
    return new Promise<void>((resolve, reject) => {
      const req = store.delete(key);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  });
}

/** Запрашивает постоянное хранилище браузера, чтобы IndexedDB не очищалась автоматически. */
export async function requestPersistentStorage(): Promise<boolean> {
  try {
    if (typeof navigator === 'undefined' || !navigator.storage?.persist) return false;
    return await navigator.storage.persist();
  } catch {
    return false;
  }
}

/**
 * Production IndexedDB storage: stores ONLY AES-256-GCM ciphertext blobs.
 * Never writes any business data or PII to localStorage.
 */
export const encryptedIndexedDbStore: VaultStorage = {
  getHeader: () => idbGet<VaultHeader>(STORE_META, KEY_HEADER),
  setHeader: (header) => idbPut(STORE_META, KEY_HEADER, header),
  getSession: () => idbGet<SessionRecord>(STORE_META, KEY_SESSION),
  setSession: (session) => idbPut(STORE_META, KEY_SESSION, session),
  clearSession: () => idbDelete(STORE_META, KEY_SESSION),
  getRawEnvelope: () => idbGet<EncryptedEnvelope>(STORE_RECORDS, KEY_DOC),

  async loadDocument(dek: CryptoKey): Promise<VaultDocument | null> {
    const env = await idbGet<EncryptedEnvelope>(STORE_RECORDS, KEY_DOC);
    if (!env) return null;
    return decryptJson<VaultDocument>(dek, env, AAD_DOC);
  },

  async saveDocument(dek: CryptoKey, doc: VaultDocument): Promise<void> {
    const env = await encryptJson(dek, doc, AAD_DOC);
    await idbPut(STORE_RECORDS, KEY_DOC, env);
  },

  async putAttachment(dek: CryptoKey, id: string, bytes: Uint8Array): Promise<void> {
    const env = await encryptBytes(dek, bytes, `attachments:${id}:v1`);
    await idbPut(STORE_ATTACHMENTS, id, env);
  },

  async getAttachment(dek: CryptoKey, id: string): Promise<Uint8Array | null> {
    const env = await idbGet<EncryptedEnvelope>(STORE_ATTACHMENTS, id);
    if (!env) return null;
    return decryptBytes(dek, env, `attachments:${id}:v1`);
  },

  deleteAttachment: (id: string) => idbDelete(STORE_ATTACHMENTS, id),

  async loadAllCards(dek: CryptoKey): Promise<Record<string, ProductCard>> {
    const entries = await withStore(STORE_ATTACHMENTS, 'readonly', (store) => {
      return new Promise<[string, EncryptedEnvelope][]>((resolve, reject) => {
        const out: [string, EncryptedEnvelope][] = [];
        const req = store.openCursor();
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) {
            resolve(out);
            return;
          }
          const key = String(cursor.key);
          if (key.startsWith('card:')) {
            out.push([key.slice(5), cursor.value as EncryptedEnvelope]);
          }
          cursor.continue();
        };
        req.onerror = () => reject(req.error);
      });
    });

    const cards: Record<string, ProductCard> = {};
    for (const [id, env] of entries) {
      try {
        cards[id] = await decryptJson<ProductCard>(dek, env, `cards:${id}:v1`);
      } catch {
        // Skip unreadable card
      }
    }
    return cards;
  },

  async saveCard(dek: CryptoKey, card: ProductCard): Promise<EncryptedEnvelope> {
    const env = await encryptJson(dek, card, `cards:${card.id}:v1`);
    await idbPut(STORE_ATTACHMENTS, `card:${card.id}`, env);
    return env;
  },

  deleteCard: (cardId: string) => idbDelete(STORE_ATTACHMENTS, `card:${cardId}`),

  async destroyVault(): Promise<void> {
    const db = await openVaultDb();
    db.close();
    cachedDb = null;
    await new Promise<void>((resolve, reject) => {
      const req = indexedDB.deleteDatabase(DB_NAME);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
      req.onblocked = () => resolve();
    });
  },
};

/** In-memory encrypted store for fast, isolated unit tests (Liskov-substitutable). */
export function createMemoryVaultStore(): VaultStorage {
  let header: VaultHeader | null = null;
  let session: SessionRecord | null = null;
  let docEnv: EncryptedEnvelope | null = null;
  const attachments = new Map<string, EncryptedEnvelope>();

  return {
    async getHeader() {
      return header;
    },
    async setHeader(next) {
      header = next;
    },
    async getSession() {
      return session;
    },
    async setSession(next) {
      session = next;
    },
    async clearSession() {
      session = null;
    },
    async getRawEnvelope() {
      return docEnv;
    },
    async loadDocument(dek) {
      if (!docEnv) return null;
      return decryptJson<VaultDocument>(dek, docEnv, AAD_DOC);
    },
    async saveDocument(dek, doc) {
      docEnv = await encryptJson(dek, doc, AAD_DOC);
    },
    async putAttachment(dek, id, bytes) {
      attachments.set(id, await encryptBytes(dek, bytes, `attachments:${id}:v1`));
    },
    async getAttachment(dek, id) {
      const env = attachments.get(id);
      if (!env) return null;
      return decryptBytes(dek, env, `attachments:${id}:v1`);
    },
    async deleteAttachment(id) {
      attachments.delete(id);
    },
    async loadAllCards(dek) {
      const out: Record<string, ProductCard> = {};
      for (const [k, env] of attachments.entries()) {
        if (!k.startsWith('card:')) continue;
        const id = k.slice(5);
        out[id] = await decryptJson<ProductCard>(dek, env, `cards:${id}:v1`);
      }
      return out;
    },
    async saveCard(dek, card) {
      const env = await encryptJson(dek, card, `cards:${card.id}:v1`);
      attachments.set(`card:${card.id}`, env);
      return env;
    },
    async deleteCard(cardId) {
      attachments.delete(`card:${cardId}`);
    },
    async destroyVault() {
      header = null;
      session = null;
      docEnv = null;
      attachments.clear();
    },
  };
}
