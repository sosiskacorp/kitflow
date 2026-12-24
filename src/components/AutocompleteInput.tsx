import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';

export interface AutocompleteSuggestion {
  value: string;
  hint?: string;
}

interface AutocompleteInputProps {
  value: string;
  onChange: (value: string) => void;
  onSelect?: (value: string) => void;
  suggestions: AutocompleteSuggestion[];
  placeholder?: string;
  className?: string;
  style?: React.CSSProperties;
  /** Открывать список сразу при фокусе (например, для поля размера). */
  openOnFocus?: boolean;
  maxItems?: number;
  maxMenuWidth?: number;
}

function highlightMatch(text: string, query: string): React.ReactNode {
  const q = query.trim().toLowerCase();
  if (!q) return text;
  const idx = text.toLowerCase().indexOf(q);
  if (idx < 0) return text;
  return (
    <>
      {text.slice(0, idx)}
      <mark>{text.slice(idx, idx + q.length)}</mark>
      {text.slice(idx + q.length)}
    </>
  );
}

/** Поле ввода с выпадающими подсказками: подстрока без учёта регистра, ↑↓/Enter/Esc/клик. */
export function AutocompleteInput({
  value,
  onChange,
  onSelect,
  suggestions,
  placeholder,
  className = 'input',
  style,
  openOnFocus = false,
  maxItems = 8,
  maxMenuWidth = 520,
}: AutocompleteInputProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const menuRef = useRef<HTMLUListElement>(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const [rect, setRect] = useState<{ left: number; top: number; width: number; bottom: number } | null>(null);

  const query = value.trim().toLowerCase();

  const matched = useMemo(
    () =>
      query
        ? suggestions.filter((s) => s.value.toLowerCase().includes(query))
        : suggestions,
    [suggestions, query],
  );
  const visible = useMemo(() => matched.slice(0, maxItems), [matched, maxItems]);

  const measure = useCallback(() => {
    const el = inputRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setRect({ left: r.left, top: r.bottom + 3, width: r.width, bottom: r.bottom });
  }, []);

  useEffect(() => {
    if (!open) return;
    measure();
    const onScroll = () => measure();
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onScroll);
    return () => {
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onScroll);
    };
  }, [open, measure]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as Node;
      if (inputRef.current?.contains(target)) return;
      if (menuRef.current?.contains(target)) return;
      setOpen(false);
    };
    document.addEventListener('pointerdown', onDown);
    return () => document.removeEventListener('pointerdown', onDown);
  }, [open]);

  useEffect(() => {
    if (active >= visible.length) setActive(0);
  }, [active, visible.length]);

  const choose = (s: AutocompleteSuggestion) => {
    onChange(s.value);
    onSelect?.(s.value);
    setOpen(false);
    setActive(0);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      if (!open) {
        measure();
        setOpen(true);
        setActive(0);
        return;
      }
      if (visible.length > 0) setActive((i) => (i + 1) % visible.length);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      if (!open) {
        measure();
        setOpen(true);
        setActive(0);
        return;
      }
      if (visible.length > 0) setActive((i) => (i - 1 + visible.length) % visible.length);
    } else if (e.key === 'Enter') {
      if (open && visible.length > 0) {
        e.preventDefault();
        choose(visible[Math.min(active, visible.length - 1)]);
      }
    } else if (e.key === 'Escape') {
      if (open) {
        e.preventDefault();
        setOpen(false);
      }
    } else if (e.key === 'Tab') {
      setOpen(false);
    }
  };

  const menuOpen = open && visible.length > 0 && rect !== null;

  const menuStyle: React.CSSProperties = menuOpen
    ? (() => {
        const margin = 8;
        const estimatedHeight = Math.min(visible.length * 31 + 10, 280);
        const openUp = rect.top + estimatedHeight > window.innerHeight && rect.top > estimatedHeight;
        const viewportMaxW = Math.max(160, window.innerWidth - margin * 2);
        const effectiveMaxW = Math.min(maxMenuWidth, viewportMaxW);
        const effectiveMinW = Math.min(rect.width, effectiveMaxW);
        const clampedLeft = Math.max(
          margin,
          Math.min(rect.left, window.innerWidth - margin - effectiveMinW),
        );
        return {
          position: 'fixed',
          left: clampedLeft,
          top: openUp ? undefined : rect.top,
          bottom: openUp ? window.innerHeight - (rect.bottom - 3) : undefined,
          minWidth: effectiveMinW,
          maxWidth: Math.min(effectiveMaxW, window.innerWidth - margin - clampedLeft),
          width: 'max-content',
        };
      })()
    : {};

  return (
    <>
      <input
        ref={inputRef}
        className={className}
        style={style}
        value={value}
        placeholder={placeholder}
        autoComplete="off"
        onChange={(e) => {
          onChange(e.target.value);
          measure();
          setOpen(true);
          setActive(0);
        }}
        onFocus={() => {
          if (openOnFocus) {
            measure();
            setOpen(true);
            setActive(0);
          }
        }}
        onBlur={() => {
          // Закрытие по клику вне поля обрабатывается через mousedown,
          // чтобы не перехватить выбор пункта списка.
        }}
        onKeyDown={onKeyDown}
      />
      {menuOpen && (
        <ul ref={menuRef} className="ac-menu" style={menuStyle}>
          {visible.map((s, i) => (
            <li
              key={`${s.value}-${i}`}
              className={i === active ? 'active' : ''}
              onMouseEnter={() => setActive(i)}
              onPointerDown={(e) => {
                e.preventDefault();
                choose(s);
              }}
            >
              <span>{highlightMatch(s.value, query)}</span>
              {s.hint && <span className="hint">{s.hint}</span>}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
