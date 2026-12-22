export const MAX_IMPORT_BYTES = 25 * 1024 * 1024; // 25 MiB strict guard

export function assertValidFileSize(bytes: Uint8Array, fileName: string): void {
  if (bytes.byteLength === 0) {
    throw new Error(`Файл «${fileName}» пуст.`);
  }
  if (bytes.byteLength > MAX_IMPORT_BYTES) {
    throw new Error(`Файл «${fileName}» превышает допустимый лимит 25 МБ.`);
  }
}

export function isPdfBytes(bytes: Uint8Array): boolean {
  // %PDF-
  return (
    bytes.length >= 5 &&
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  );
}

export function isZipOfficeBytes(bytes: Uint8Array): boolean {
  // PK\x03\x04 (DOCX / XLSX are ZIP containers)
  return (
    bytes.length >= 4 &&
    bytes[0] === 0x50 &&
    bytes[1] === 0x4b &&
    (bytes[2] === 0x03 || bytes[2] === 0x05) &&
    (bytes[3] === 0x04 || bytes[3] === 0x06)
  );
}
