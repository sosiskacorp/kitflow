import { formatRuDate, type LineItem, type VaultDocument } from '../domain/schema';

export type TableIssueKind =
  | 'paid_before_request'
  | 'requested_before_request'
  | 'received_before_request'
  | 'received_placeholder'
  | 'term_after_received'
  | 'term_not_date'
  | 'empty_amount'
  | 'empty_supplier'
  | 'requested_without_date'
  | 'memo_number_double'
  | 'memo_number_format'
  | 'duplicate_row';

export interface TableIssue {
  kind: TableIssueKind;
  severity: 'error' | 'warn' | 'info';
  itemId: string;
  memoNumber: string;
  itemName: string;
  message: string; // по-русски, одна строка, с датами/суммами
}

/** Описание вида замечания для экрана «Проверка таблицы». */
export const TABLE_ISSUE_META: Record<
  TableIssueKind,
  { label: string; severity: 'error' | 'warn' | 'info' }
> = {
  paid_before_request: { label: 'Оплата раньше заявки', severity: 'error' },
  requested_before_request: { label: 'Запрос раньше заявки', severity: 'warn' },
  received_before_request: { label: 'Поступление раньше заявки', severity: 'warn' },
  received_placeholder: { label: 'Заглушка 01.01 в поступлении', severity: 'warn' },
  term_after_received: { label: 'Срок поставки позже поступления', severity: 'warn' },
  term_not_date: { label: 'Срок поставки — не дата', severity: 'info' },
  empty_amount: { label: 'Пустая сумма', severity: 'warn' },
  empty_supplier: { label: 'Пустой поставщик', severity: 'warn' },
  requested_without_date: { label: 'Запрос без даты', severity: 'warn' },
  memo_number_double: { label: 'Два номера заявки в ячейке', severity: 'warn' },
  memo_number_format: { label: 'Номер заявки нестандартного вида', severity: 'info' },
  duplicate_row: { label: 'Дубль строки', severity: 'warn' },
};

export const TABLE_ISSUE_KINDS = Object.keys(TABLE_ISSUE_META) as TableIssueKind[];

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function isIsoDate(value?: string): value is string {
  return Boolean(value && ISO_DATE_RE.test(value));
}

/** Разбирает «Срок поставки» как дату: ISO, ISO с временем или дд.мм.гггг. Иначе — undefined. */
export function parseDeliveryTermDate(raw?: string): string | undefined {
  const s = (raw ?? '').trim();
  if (!s) return undefined;
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[ T].*)?$/.exec(s);
  if (iso) return `${iso[1]}-${iso[2]}-${iso[3]}`;
  const ru = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(s);
  if (ru) {
    return `${ru[3]}-${ru[2].padStart(2, '0')}-${ru[1].padStart(2, '0')}`;
  }
  return undefined;
}

/** Номер заявки вида «Лф…-…-…» (с допустимым суффиксом «(дозаказ)») или «б/н (HD …)». */
export function isStandardMemoNumber(raw: string): boolean {
  const s = (raw ?? '').trim();
  if (!s) return false;
  const withoutSuffix = s.replace(/\s*\(дозаказ\)\s*$/i, '').trim();
  if (/^б\/н\s*\(HD[^)]*\)$/i.test(withoutSuffix)) return true;
  return /^Лф\S+-\S+-\S+$/.test(withoutSuffix);
}

/** В ячейке номера заявки запятая или два вхождения «Лф». */
function isDoubleMemoNumber(raw: string): boolean {
  const s = (raw ?? '').trim();
  if (!s) return false;
  if (s.includes(',')) return true;
  return (s.match(/Лф/gi) ?? []).length >= 2;
}

/** Срок поставки задан приблизительно: «до 13.03.2026», «до конца декабря». */
function isApproxDeliveryTerm(raw: string): boolean {
  return /^до\s+\S/i.test(raw.trim());
}

const REQUEST_NOTE_RE = /(запрос|отправлен|заказано|\bsent\b)/i;

/** В примечании (или комментарии журнала) есть отметка о том, что запрос поставщику уже сделан. */
function hasRequestNote(it: LineItem): boolean {
  return REQUEST_NOTE_RE.test(`${it.note ?? ''} ${it.journalComment ?? ''}`);
}

function duplicateKey(it: LineItem): string {
  return [
    it.memoId,
    it.name.trim().toLowerCase(),
    (it.size ?? '').trim().toLowerCase(),
    String(it.qty),
    (it.recipient ?? '').trim().toLowerCase(),
  ].join('|');
}

export function checkTable(doc: VaultDocument): {
  issues: TableIssue[];
  counts: Record<TableIssueKind, number>;
} {
  const counts = Object.fromEntries(TABLE_ISSUE_KINDS.map((k) => [k, 0])) as Record<
    TableIssueKind,
    number
  >;
  const issues: TableIssue[] = [];
  const memoMap = new Map(doc.memos.map((m) => [m.id, m]));

  // Дубли строк: (заявка, наименование, размер, кол-во, получатель)
  const groups = new Map<string, LineItem[]>();
  for (const it of doc.items) {
    const key = duplicateKey(it);
    const list = groups.get(key);
    if (list) list.push(it);
    else groups.set(key, [it]);
  }

  const push = (
    kind: TableIssueKind,
    item: LineItem,
    memoNumber: string,
    message: string,
  ): void => {
    counts[kind] += 1;
    issues.push({
      kind,
      severity: TABLE_ISSUE_META[kind].severity,
      itemId: item.id,
      memoNumber,
      itemName: item.name,
      message,
    });
  };

  for (const it of doc.items) {
    const memo = memoMap.get(it.memoId);
    const memoNumber = memo?.number ?? 'б/н';
    const memoDate = memo?.date;

    // 1. Даты раньше даты заявки
    if (isIsoDate(memoDate)) {
      if (isIsoDate(it.paidDate) && it.paidDate < memoDate) {
        push(
          'paid_before_request',
          it,
          memoNumber,
          `Оплата ${formatRuDate(it.paidDate)} раньше даты заявки ${formatRuDate(memoDate)}`,
        );
      }
      if (isIsoDate(it.requestedDate) && it.requestedDate < memoDate) {
        push(
          'requested_before_request',
          it,
          memoNumber,
          `Запрос поставщику ${formatRuDate(it.requestedDate)} раньше даты заявки ${formatRuDate(memoDate)}`,
        );
      }
      if (isIsoDate(it.receivedDate) && it.receivedDate < memoDate) {
        push(
          'received_before_request',
          it,
          memoNumber,
          `Поступление ${formatRuDate(it.receivedDate)} раньше даты заявки ${formatRuDate(memoDate)}`,
        );
      }
    }

    // 2. Заглушка 1 января в поступлении
    if (isIsoDate(it.receivedDate) && it.receivedDate.endsWith('-01-01')) {
      push(
        'received_placeholder',
        it,
        memoNumber,
        `Поступление указано ${formatRuDate(it.receivedDate)} — похоже на заглушку`,
      );
    }

    // 3. Срок поставки: «до …» без даты или дата позже поступления
    const termRaw = (it.deliveryTerm ?? '').trim();
    if (termRaw) {
      const termDate = parseDeliveryTermDate(termRaw);
      if (!termDate) {
        if (isApproxDeliveryTerm(termRaw)) {
          push(
            'term_not_date',
            it,
            memoNumber,
            `Срок поставки «${termRaw}» не распознаётся как дата`,
          );
        }
      } else if (isIsoDate(it.receivedDate) && termDate > it.receivedDate) {
        push(
          'term_after_received',
          it,
          memoNumber,
          `Срок поставки ${formatRuDate(termDate)} позже поступления ${formatRuDate(it.receivedDate)}`,
        );
      }
    }

    // 4. Пустая сумма при заполненной оплате или поступлении
    const hasAmount = it.totalAmount !== undefined && it.totalAmount > 0;
    if (!hasAmount && (it.paidDate || it.receivedDate)) {
      const what = it.paidDate
        ? `есть оплата ${formatRuDate(it.paidDate)}`
        : `есть поступление ${formatRuDate(it.receivedDate)}`;
      push('empty_amount', it, memoNumber, `Не заполнена сумма, хотя ${what}`);
    }

    // 5. Пустой поставщик (кроме отменённых и уже полученных на склад)
    if (!it.supplierId && it.status !== 'cancelled' && it.status !== 'in_stock') {
      push('empty_supplier', it, memoNumber, 'Не указан поставщик');
    }

    // 6. «Запрос отправлен» без даты запроса (если в примечании нет отметки о запросе)
    if (it.status === 'requested' && !it.requestedDate && !hasRequestNote(it)) {
      push(
        'requested_without_date',
        it,
        memoNumber,
        'Статус «Запрос отправлен», но дата запроса не заполнена',
      );
    }

    // 7. Номер заявки: два номера в ячейке / нестандартный вид
    if (isDoubleMemoNumber(memoNumber)) {
      push(
        'memo_number_double',
        it,
        memoNumber,
        `В номере заявки «${memoNumber}» указано несколько номеров`,
      );
    } else if (!isStandardMemoNumber(memoNumber)) {
      push(
        'memo_number_format',
        it,
        memoNumber,
        `Номер заявки «${memoNumber}» не в формате Лф…-…-…`,
      );
    }

    // 8. Дубль строки
    const twins = groups.get(duplicateKey(it));
    if (twins && twins.length > 1) {
      push(
        'duplicate_row',
        it,
        memoNumber,
        `Дубль строки: в таблице ещё ${twins.length - 1} такая же позиция (${it.name}, ${it.qty} ${it.unit})`,
      );
    }
  }

  return { issues, counts };
}
