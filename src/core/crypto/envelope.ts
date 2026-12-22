import { gunzipSync, gzipSync } from 'fflate';
import {
  PortableVaultFileSchema,
  type EncryptedEnvelope,
  type PortableVaultFile,
  type VaultDocument,
  type VaultHeader,
} from '../domain/schema';
import { base64ToBytes, bytesToBase64 } from './encoding';

/** OWASP 2023+ recommendation for PBKDF2-HMAC-SHA256 */
export const DEFAULT_PBKDF2_ITERATIONS = 600_000;
export const MIN_PASSPHRASE_LENGTH = 6;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function toBuf(u8: Uint8Array): BufferSource {
  return u8 as unknown as BufferSource;
}

async function deriveKek(
  passphrase: string,
  salt: Uint8Array,
  iterations: number,
  usages: KeyUsage[],
): Promise<CryptoKey> {
  const baseKey = await crypto.subtle.importKey(
    'raw',
    toBuf(encoder.encode(passphrase)),
    'PBKDF2',
    false,
    ['deriveKey'],
  );
  return crypto.subtle.deriveKey(
    {
      name: 'PBKDF2',
      salt: toBuf(salt),
      iterations,
      hash: 'SHA-256',
    },
    baseKey,
    { name: 'AES-GCM', length: 256 },
    false,
    usages,
  );
}

/**
 * Generates a fresh 256-bit DEK and wraps it with a KEK derived from the user's passphrase.
 * Returns a non-extractable runtime DEK (`extractable: false`) plus the persisted VaultHeader.
 */
export async function createVaultHeader(
  passphrase: string,
  iterations = DEFAULT_PBKDF2_ITERATIONS,
): Promise<{ header: VaultHeader; dek: CryptoKey }> {
  if (!passphrase || passphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new Error(`Пароль должен содержать минимум ${MIN_PASSPHRASE_LENGTH} символов.`);
  }
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const rawDek = crypto.getRandomValues(new Uint8Array(32));
  const wrappedDekIv = crypto.getRandomValues(new Uint8Array(12));
  const kek = await deriveKek(passphrase, salt, iterations, ['encrypt']);

  const wrappedDekBuf = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: toBuf(wrappedDekIv), additionalData: toBuf(encoder.encode('sizvault-dek-v1')) },
    kek,
    toBuf(rawDek),
  );

  // Runtime DEK is strictly non-extractable
  const dek = await crypto.subtle.importKey(
    'raw',
    toBuf(rawDek),
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );

  // Best-effort zeroing of raw DEK bytes in JS heap
  rawDek.fill(0);

  const now = new Date().toISOString();
  const header: VaultHeader = {
    v: 1,
    kdf: 'PBKDF2-SHA256',
    iterations,
    salt: bytesToBase64(salt),
    wrappedDekIv: bytesToBase64(wrappedDekIv),
    wrappedDekCiphertext: bytesToBase64(new Uint8Array(wrappedDekBuf)),
    createdAt: now,
    updatedAt: now,
  };

  return { header, dek };
}

/**
 * Unwraps the DEK from the VaultHeader using the passphrase.
 * Returned CryptoKey is strictly non-extractable (`extractable: false`).
 */
export async function unlockDek(header: VaultHeader, passphrase: string): Promise<CryptoKey> {
  const salt = base64ToBytes(header.salt);
  const iv = base64ToBytes(header.wrappedDekIv);
  const wrapped = base64ToBytes(header.wrappedDekCiphertext);
  const kek = await deriveKek(passphrase, salt, header.iterations, ['decrypt']);

  try {
    const rawBuf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: toBuf(iv), additionalData: toBuf(encoder.encode('sizvault-dek-v1')) },
      kek,
      toBuf(wrapped),
    );
    const rawDek = new Uint8Array(rawBuf);
    const dek = await crypto.subtle.importKey(
      'raw',
      toBuf(rawDek),
      { name: 'AES-GCM', length: 256 },
      false,
      ['encrypt', 'decrypt'],
    );
    rawDek.fill(0);
    return dek;
  } catch {
    throw new Error('Неверный пароль или повреждены локальные данные.');
  }
}

/**
 * Re-wraps the existing DEK with a new passphrase without re-encrypting all stored records.
 */
export async function rewrapDek(
  header: VaultHeader,
  oldPassphrase: string,
  newPassphrase: string,
  iterations = header.iterations,
): Promise<VaultHeader> {
  if (!newPassphrase || newPassphrase.length < MIN_PASSPHRASE_LENGTH) {
    throw new Error(`Новый пароль должен содержать минимум ${MIN_PASSPHRASE_LENGTH} символов.`);
  }
  const oldSalt = base64ToBytes(header.salt);
  const oldIv = base64ToBytes(header.wrappedDekIv);
  const oldWrapped = base64ToBytes(header.wrappedDekCiphertext);
  const oldKek = await deriveKek(oldPassphrase, oldSalt, header.iterations, ['decrypt']);

  let rawDek: Uint8Array;
  try {
    const rawBuf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: toBuf(oldIv), additionalData: toBuf(encoder.encode('sizvault-dek-v1')) },
      oldKek,
      toBuf(oldWrapped),
    );
    rawDek = new Uint8Array(rawBuf);
  } catch {
    throw new Error('Текущий пароль указан неверно.');
  }

  try {
    const newSalt = crypto.getRandomValues(new Uint8Array(16));
    const newIv = crypto.getRandomValues(new Uint8Array(12));
    const newKek = await deriveKek(newPassphrase, newSalt, iterations, ['encrypt']);
    const newWrappedBuf = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv: toBuf(newIv), additionalData: toBuf(encoder.encode('sizvault-dek-v1')) },
      newKek,
      toBuf(rawDek),
    );
    return {
      ...header,
      iterations,
      salt: bytesToBase64(newSalt),
      wrappedDekIv: bytesToBase64(newIv),
      wrappedDekCiphertext: bytesToBase64(new Uint8Array(newWrappedBuf)),
      updatedAt: new Date().toISOString(),
    };
  } finally {
    rawDek.fill(0);
  }
}

export async function encryptBytes(
  dek: CryptoKey,
  plaintext: Uint8Array,
  aad: string,
): Promise<EncryptedEnvelope> {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const buf = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: toBuf(iv), additionalData: toBuf(encoder.encode(aad)) },
    dek,
    toBuf(plaintext),
  );
  return {
    v: 1,
    alg: 'AES-256-GCM',
    iv: bytesToBase64(iv),
    ciphertext: bytesToBase64(new Uint8Array(buf)),
    aad,
  };
}

export async function decryptBytes(
  dek: CryptoKey,
  envelope: EncryptedEnvelope,
  expectedAad: string,
): Promise<Uint8Array> {
  if (envelope.aad !== expectedAad) {
    throw new Error('Нарушение целостности метаданных шифртекста (AAD mismatch).');
  }
  const iv = base64ToBytes(envelope.iv);
  const ct = base64ToBytes(envelope.ciphertext);
  try {
    const buf = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: toBuf(iv), additionalData: toBuf(encoder.encode(expectedAad)) },
      dek,
      toBuf(ct),
    );
    return new Uint8Array(buf);
  } catch {
    throw new Error('Не удалось расшифровать запись: данные повреждены или изменены.');
  }
}

export async function encryptJson(
  dek: CryptoKey,
  value: unknown,
  aad: string,
): Promise<EncryptedEnvelope> {
  const raw = encoder.encode(JSON.stringify(value));
  const compressed = gzipSync(raw, { level: 9 });
  return encryptBytes(dek, compressed, aad);
}

export async function decryptJson<T>(
  dek: CryptoKey,
  envelope: EncryptedEnvelope,
  expectedAad: string,
): Promise<T> {
  const bytes = await decryptBytes(dek, envelope, expectedAad);
  const isGzip = bytes.length >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
  const plainBytes = isGzip ? gunzipSync(bytes) : bytes;
  return JSON.parse(decoder.decode(plainBytes)) as T;
}

export async function encryptVaultFile(
  doc: VaultDocument,
  passphrase: string,
  iterations = DEFAULT_PBKDF2_ITERATIONS,
): Promise<string> {
  const { header, dek } = await createVaultHeader(passphrase, iterations);
  const payload = await encryptJson(dek, doc, 'sizvault-export-v1');
  const portable: PortableVaultFile = {
    format: 'SIZVAULT',
    version: 1,
    header,
    payload,
    exportedAt: new Date().toISOString(),
  };
  return JSON.stringify(portable, null, 2);
}

export async function decryptVaultFile(
  rawJson: string,
  passphrase: string,
): Promise<{ header: VaultHeader; dek: CryptoKey; doc: VaultDocument }> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new Error('Файл контейнера .sizvault повреждён (некорректный JSON).');
  }
  const portable = PortableVaultFileSchema.parse(parsed);
  const dek = await unlockDek(portable.header, passphrase);
  const doc = await decryptJson<VaultDocument>(dek, portable.payload, 'sizvault-export-v1');
  return { header: portable.header, dek, doc };
}

export function evaluatePassphraseStrength(passphrase: string): {
  score: 0 | 1 | 2 | 3 | 4;
  label: string;
} {
  if (!passphrase) return { score: 0, label: 'Введите пароль' };
  let points = 0;
  if (passphrase.length >= 8) points += 1;
  if (passphrase.length >= 12) points += 1;
  if (/[a-zа-яё]/.test(passphrase) && /[A-ZА-ЯЁ]/.test(passphrase)) points += 1;
  if (/\d/.test(passphrase) && /[^a-zA-Zа-яА-ЯёЁ0-9]/.test(passphrase)) points += 1;
  const labels = ['Очень слабый', 'Слабый', 'Средний', 'Хороший', 'Надёжный'];
  return { score: points as 0 | 1 | 2 | 3 | 4, label: labels[points] };
}
