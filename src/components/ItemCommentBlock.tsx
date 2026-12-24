import { useState } from 'react';
import { ChevronDown, ChevronUp, MessageSquarePlus, Pencil } from 'lucide-react';
import { collectItemComments, isLongComment } from '../core/domain/itemNotes';
import type { LineItem } from '../core/domain/schema';

interface ItemCommentBlockProps {
  item: Pick<LineItem, 'note' | 'journalComment'>;
  onEdit?: () => void;
  showEmptyAction?: boolean;
}

export function ItemCommentBlock({
  item,
  onEdit,
  showEmptyAction = false,
}: ItemCommentBlockProps) {
  const [expanded, setExpanded] = useState(false);
  const entries = collectItemComments(item);

  if (entries.length === 0) {
    if (!showEmptyAction || !onEdit) return null;
    return (
      <button
        type="button"
        className="comment-add-chip"
        onClick={(e) => {
          e.stopPropagation();
          onEdit();
        }}
      >
        <MessageSquarePlus size={11} /> Комментарий
      </button>
    );
  }

  const toggleIfNotSelecting = (long: boolean) => {
    if (!long) return;
    const selected = window.getSelection()?.toString() ?? '';
    if (selected.length > 0) return;
    setExpanded((v) => !v);
  };

  return (
    <div className="item-comment-list">
      {entries.map((entry) => {
        const long = isLongComment(entry.text);
        return (
          <div key={entry.kind} className={`item-comment-card tone-${entry.tone}`}>
            {entries.length > 1 && <span className="item-comment-tag">{entry.label}</span>}
            <div
              className={`item-comment-text ${long && !expanded ? 'clamped' : ''}`}
              onClick={() => toggleIfNotSelecting(long)}
            >
              {entry.text}
            </div>
            {(long || onEdit) && (
              <div className="item-comment-actions">
                {long && (
                  <button
                    type="button"
                    className="item-comment-btn"
                    onClick={(e) => {
                      e.stopPropagation();
                      setExpanded((v) => !v);
                    }}
                  >
                    {expanded ? <ChevronUp size={12} /> : <ChevronDown size={12} />}
                    {expanded ? 'Свернуть' : 'Развернуть'}
                  </button>
                )}
                {onEdit && (
                  <button
                    type="button"
                    className="item-comment-btn muted-btn"
                    title="Редактировать комментарий"
                    onClick={(e) => {
                      e.stopPropagation();
                      onEdit();
                    }}
                  >
                    <Pencil size={11} /> Изменить
                  </button>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
