import type { LineItem } from './schema';

export type CommentTone = 'neutral' | 'info' | 'warn' | 'danger' | 'success';

export interface CommentEntry {
  kind: 'note' | 'journal';
  label: string;
  text: string;
  tone: CommentTone;
}

const DANGER_RE =
  /(?:^|[^а-яёa-z0-9])(срочно|дубль|отказ|возврат|брак|недопостав[а-яёa-z0-9]*|просроч[а-яёa-z0-9]*)/i;
const WARN_RE =
  /(?:^|[^а-яёa-z0-9])(внимание|проверить|уточнить|частичн[а-яёa-z0-9]*|жд[её]м|ожидает[а-яёa-z0-9]*|нет в наличии|замена)/i;
const SUCCESS_RE =
  /(?:^|[^а-яёa-z0-9])(оплачен[а-яёa-z0-9]*|получен[а-яёa-z0-9]*|поступил[а-яёa-z0-9]*|выдан[а-яёa-z0-9]*|закрыт[а-яёa-z0-9]*|упд)(?:$|[^а-яёa-z0-9])/i;
const INFO_RE =
  /(?:^|[^а-яёa-z0-9])(запрош[а-яёa-z0-9]*|сч[её]т[а-яёa-z0-9]*|знрдс|кп|отправлен[а-яёa-z0-9]*)(?:$|[^а-яёa-z0-9])/i;

export function detectCommentTone(text: string): CommentTone {
  const s = text.trim();
  if (!s) return 'neutral';
  if (DANGER_RE.test(s)) return 'danger';
  if (WARN_RE.test(s)) return 'warn';
  if (SUCCESS_RE.test(s)) return 'success';
  if (INFO_RE.test(s)) return 'info';
  return 'neutral';
}

export function collectItemComments(
  item: Pick<LineItem, 'note' | 'journalComment'>,
): CommentEntry[] {
  const note = item.note?.trim() ?? '';
  const journal = item.journalComment?.trim() ?? '';
  const entries: CommentEntry[] = [];
  if (note) {
    entries.push({
      kind: 'note',
      label: 'Примечание',
      text: note,
      tone: detectCommentTone(note),
    });
  }
  if (journal && journal.toLowerCase() !== note.toLowerCase()) {
    entries.push({
      kind: 'journal',
      label: 'Журнал',
      text: journal,
      tone: detectCommentTone(journal),
    });
  }
  return entries;
}

export function isLongComment(text: string, maxChars = 90): boolean {
  return text.length > maxChars || text.includes('\n');
}
