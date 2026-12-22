import React, { useState } from 'react';
import {
  Maximize2,
  Minimize2,
  Minus,
  Plus,
  RotateCcw,
  RotateCw,
  Search,
  ZoomIn,
} from 'lucide-react';

interface ScanViewerProps {
  imageDataUrl?: string;
  rawText?: string;
  sourceType: string;
  pageCount: number;
  activePageIdx: number;
  canRotate: boolean;
  onSelectPage: (idx: number) => void;
  onRotate: (deltaDeg: number) => void;
}

const ZOOM_STEPS = [1, 1.5, 2, 3];

export function ScanViewer({
  imageDataUrl,
  rawText,
  sourceType,
  pageCount,
  activePageIdx,
  canRotate,
  onSelectPage,
  onRotate,
}: ScanViewerProps) {
  const [zoom, setZoom] = useState(1);
  const [loupeOn, setLoupeOn] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [loupePos, setLoupePos] = useState<{
    x: number;
    y: number;
    pctX: number;
    pctY: number;
    w: number;
    h: number;
  } | null>(null);

  const stepZoom = (dir: 1 | -1) => {
    setZoom((prev) => {
      if (dir === 1) {
        return ZOOM_STEPS.find((z) => z > prev + 0.01) ?? ZOOM_STEPS[ZOOM_STEPS.length - 1];
      }
      return [...ZOOM_STEPS].reverse().find((z) => z < prev - 0.01) ?? ZOOM_STEPS[0];
    });
  };

  const updateLoupeFromClient = (clientX: number, clientY: number, el: HTMLDivElement) => {
    if (!loupeOn || !imageDataUrl) return;
    const rect = el.getBoundingClientRect();
    const x = clientX - rect.left;
    const y = clientY - rect.top;
    if (x < 0 || y < 0 || x > rect.width || y > rect.height) {
      setLoupePos(null);
      return;
    }
    setLoupePos({
      x,
      y,
      pctX: (x / Math.max(1, rect.width)) * 100,
      pctY: (y / Math.max(1, rect.height)) * 100,
      w: rect.width,
      h: rect.height,
    });
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    updateLoupeFromClient(e.clientX, e.clientY, e.currentTarget);
  };

  const handleTouchMove = (e: React.TouchEvent<HTMLDivElement>) => {
    const touch = e.touches[0];
    if (!touch) return;
    updateLoupeFromClient(touch.clientX, touch.clientY, e.currentTarget);
  };

  const renderToolbar = (inModal = false) => (
    <div className="toolbar" style={{ justifyContent: 'space-between', marginBottom: 10, gap: 6 }}>
      <div className="row-inline" style={{ flexWrap: 'wrap', gap: 4 }}>
        <span className="badge badge-info">{sourceType}</span>
        {pageCount > 1 &&
          Array.from({ length: pageCount }, (_, idx) => (
            <button
              key={idx}
              type="button"
              className={`btn btn-sm ${idx === activePageIdx ? 'btn-primary' : ''}`}
              onClick={() => onSelectPage(idx)}
            >
              Стр. {idx + 1}
            </button>
          ))}
      </div>

      <div className="row-inline" style={{ flexWrap: 'wrap', gap: 4 }}>
        {imageDataUrl && (
          <>
            <button
              type="button"
              className={`btn btn-sm ${loupeOn ? 'btn-primary' : ''}`}
              title="Лупа 2.5× — наведите курсор на скан"
              onClick={() => {
                setLoupeOn((v) => !v);
                setLoupePos(null);
              }}
            >
              <ZoomIn size={13} /> Лупа
            </button>
            <button
              type="button"
              className="btn btn-sm"
              title="Уменьшить"
              disabled={zoom <= ZOOM_STEPS[0]}
              onClick={() => stepZoom(-1)}
            >
              <Minus size={13} />
            </button>
            <span className="muted num" style={{ fontSize: 11.5, minWidth: 38, textAlign: 'center' }}>
              {Math.round(zoom * 100)}%
            </span>
            <button
              type="button"
              className="btn btn-sm"
              title="Увеличить"
              disabled={zoom >= ZOOM_STEPS[ZOOM_STEPS.length - 1]}
              onClick={() => stepZoom(1)}
            >
              <Plus size={13} />
            </button>
            {zoom > 1 && (
              <button
                type="button"
                className="btn btn-sm"
                title="Сбросить масштаб"
                onClick={() => setZoom(1)}
              >
                <RotateCcw size={12} />
              </button>
            )}
          </>
        )}

        {canRotate && (
          <>
            <button
              type="button"
              className="btn btn-sm"
              title="Повернуть на +90° и распознать заново"
              onClick={() => onRotate(90)}
            >
              <RotateCw size={13} /> +90°
            </button>
            <button
              type="button"
              className="btn btn-sm"
              title="Повернуть на 180° и распознать заново"
              onClick={() => onRotate(180)}
            >
              <RotateCw size={13} /> 180°
            </button>
          </>
        )}

        {imageDataUrl && (
          <button
            type="button"
            className="btn btn-sm"
            title={inModal ? 'Закрыть полный экран' : 'Открыть скан на весь экран'}
            onClick={() => setFullscreen((v) => !v)}
          >
            {inModal ? <Minimize2 size={13} /> : <Maximize2 size={13} />}
          </button>
        )}
      </div>
    </div>
  );

  const renderStage = (isModal = false) => {
    if (!imageDataUrl) {
      return (
        <pre
          className="mono"
          style={{
            textAlign: 'left',
            whiteSpace: 'pre-wrap',
            background: 'var(--bg-surface)',
            padding: 12,
            borderRadius: 6,
          }}
        >
          {rawText || 'Нет предпросмотра'}
        </pre>
      );
    }

    const lensW = Math.min(isModal ? 300 : 250, Math.max(120, Math.floor((loupePos?.w ?? 300) - 16)));
    const lensH = Math.min(isModal ? 210 : 180, Math.max(100, Math.floor((loupePos?.h ?? 220) - 16)));
    const lensLeft = loupePos
      ? Math.max(8, Math.min(loupePos.w - lensW - 8, loupePos.x - lensW / 2))
      : 0;
    const lensTop = loupePos
      ? Math.max(8, Math.min(loupePos.h - lensH - 8, loupePos.y - lensH - 18 >= 8 ? loupePos.y - lensH - 18 : loupePos.y + 18))
      : 0;

    return (
      <div
        className={`scan-stage ${loupeOn ? 'loupe-active' : ''}`}
        onMouseMove={handleMouseMove}
        onMouseLeave={() => setLoupePos(null)}
        onTouchStart={handleTouchMove}
        onTouchMove={handleTouchMove}
        onTouchEnd={() => setLoupePos(null)}
        style={{
          position: 'relative',
          display: 'inline-block',
          maxWidth: '100%',
          touchAction: loupeOn ? 'none' : 'auto',
        }}
      >
        <img
          src={imageDataUrl}
          alt={`Страница ${activePageIdx + 1}`}
          draggable={false}
          style={{
            width: zoom === 1 ? '100%' : `${Math.round(zoom * 100)}%`,
            maxWidth: zoom === 1 ? '100%' : 'none',
            display: 'block',
          }}
        />
        {loupeOn && loupePos && (
          <div
            className="scan-loupe"
            style={{
              width: lensW,
              height: lensH,
              left: lensLeft,
              top: lensTop,
              backgroundImage: `url(${imageDataUrl})`,
              backgroundSize: `${Math.round(loupePos.w * 2.5)}px ${Math.round(loupePos.h * 2.5)}px`,
              backgroundPosition: `${Math.round(lensW / 2 - loupePos.x * 2.5)}px ${Math.round(lensH / 2 - loupePos.y * 2.5)}px`,
            }}
          >
            <span className="scan-loupe-crosshair" />
          </div>
        )}
      </div>
    );
  };

  return (
    <>
      <div className="scan-pane">
        {renderToolbar(false)}
        {loupeOn && imageDataUrl && (
          <div className="muted" style={{ fontSize: 11.5, marginBottom: 6, textAlign: 'left' }}>
            <Search size={11} style={{ verticalAlign: -1, marginRight: 4 }} />
            Наведите курсор на скан, чтобы увеличить участок в 2.5×.
          </div>
        )}
        <div className="scan-scroll">{renderStage(false)}</div>
      </div>

      {fullscreen && imageDataUrl && (
        <div className="scan-lightbox" onClick={() => setFullscreen(false)}>
          <div className="scan-lightbox-inner" onClick={(e) => e.stopPropagation()}>
            {renderToolbar(true)}
            <div className="scan-lightbox-scroll">{renderStage(true)}</div>
          </div>
        </div>
      )}
    </>
  );
}
