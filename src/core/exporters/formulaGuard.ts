/**
 * Neutralizes spreadsheet formula injection (CWE-1236) when exporting user-supplied text to CSV/XLSX.
 */
export function sanitizeSpreadsheetCell(value: string | number | boolean | null | undefined): string | number | boolean {
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  const str = String(value);
  if (/^[=+\-@\t\r]/.test(str)) {
    return `'${str}`;
  }
  return str;
}
