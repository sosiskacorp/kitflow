import { describe, expect, it } from 'vitest';
import {
  collectItemComments,
  detectCommentTone,
  isLongComment,
} from '../domain/itemNotes';

describe('itemNotes helpers', () => {
  it('detects semantic comment tones for Russian procurement notes', () => {
    expect(detectCommentTone('СРОЧНО нужно на участок')).toBe('danger');
    expect(detectCommentTone('Возможный дубль с прошлой заявкой')).toBe('danger');
    expect(detectCommentTone('Отказ от поставки')).toBe('danger');
    expect(detectCommentTone('Недопоставка 2 пар')).toBe('danger');

    expect(detectCommentTone('Внимание: проверить остатки')).toBe('warn');
    expect(detectCommentTone('Уточнить размер у мастера')).toBe('warn');
    expect(detectCommentTone('Частичная отгрузка, ждём остаток')).toBe('warn');
    expect(detectCommentTone('Возможна замена модели')).toBe('warn');

    expect(detectCommentTone('Оплачено полностью')).toBe('success');
    expect(detectCommentTone('Получено по УПД №42')).toBe('success');
    expect(detectCommentTone('Позиция закрыта')).toBe('success');

    expect(detectCommentTone('Запрошено КП у поставщика')).toBe('info');
    expect(detectCommentTone('Счёт №15 отправлен в бухгалтерию')).toBe('info');
    expect(detectCommentTone('Передано по ЗнРДС')).toBe('info');

    expect(detectCommentTone('Обычное пояснение к позиции')).toBe('neutral');
    expect(detectCommentTone('   ')).toBe('neutral');
  });

  it('collects and deduplicates note and journalComment entries', () => {
    expect(collectItemComments({})).toEqual([]);
    expect(collectItemComments({ note: '  ', journalComment: '\n' })).toEqual([]);

    expect(collectItemComments({ note: 'Срочно' })).toEqual([
      { kind: 'note', label: 'Примечание', text: 'Срочно', tone: 'danger' },
    ]);

    expect(collectItemComments({ journalComment: 'Оплачено' })).toEqual([
      { kind: 'journal', label: 'Журнал', text: 'Оплачено', tone: 'success' },
    ]);

    expect(
      collectItemComments({ note: 'Нужен размер XL', journalComment: 'нужен размер xl' }),
    ).toEqual([
      { kind: 'note', label: 'Примечание', text: 'Нужен размер XL', tone: 'neutral' },
    ]);

    expect(
      collectItemComments({ note: 'Срочно', journalComment: 'Получено по УПД' }),
    ).toEqual([
      { kind: 'note', label: 'Примечание', text: 'Срочно', tone: 'danger' },
      { kind: 'journal', label: 'Журнал', text: 'Получено по УПД', tone: 'success' },
    ]);
  });

  it('identifies long and multiline comments', () => {
    expect(isLongComment('Короткая заметка')).toBe(false);
    expect(isLongComment('А'.repeat(90))).toBe(false);
    expect(isLongComment('А'.repeat(91))).toBe(true);
    expect(isLongComment('Первая строка\nВторая строка')).toBe(true);
  });
});
