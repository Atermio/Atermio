import React, { useState, useRef, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { invoke } from '@tauri-apps/api/core';
import { FileText, X, Download, ZoomIn, Check } from 'lucide-react';
import { AiAttachment } from '../types';
import { useI18n } from '../utils/i18n';
import { Z_LAYER } from '../utils/zIndex';
import { reportNonFatalError } from '../utils/errorHandling';

interface AttachmentChipProps {
  attachment: AiAttachment;
  onRemove?: () => void;
  showSize?: boolean;
  compact?: boolean;
}

interface PreviewPos {
  left: number;
  top: number;
  placeAbove: boolean;
}

export const ImageLightboxModal: React.FC<{
  src: string;
  name: string;
  sizeBytes?: number;
  onClose: () => void;
}> = ({ src, name, sizeBytes, onClose }) => {
  const { t } = useI18n();
  const [savedPath, setSavedPath] = useState<string | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const handleSave = async (e: React.MouseEvent) => {
    e.stopPropagation();
    try {
      const safeName = name.toLowerCase().endsWith('.png') ? name : `${name}.png`;
      const path = await invoke<string | null>('save_base64_image_with_dialog', {
        defaultName: safeName,
        dataUrl: src,
        title: t('screenshot_save_title'),
      });
      if (path) {
        setSavedPath(path);
        setTimeout(() => setSavedPath(null), 3000);
      }
    } catch (nonFatalErr) {
      reportNonFatalError('AttachmentChip', nonFatalErr);
    }
  };

  return createPortal(
    <div
      className={`fixed inset-0 ${Z_LAYER.TOAST} flex flex-col items-center justify-center bg-black/80 backdrop-blur-md p-6 animate-in fade-in`}
      onClick={onClose}
    >
      <div
        className="w-full max-w-5xl flex items-center justify-between gap-3 mb-3 px-4 py-2 rounded-xl bg-[#0c1220]/95 border border-slate-800/90 shadow-xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2 min-w-0 text-xs">
          <span className="font-mono text-slate-100 truncate">{name}</span>
          {sizeBytes ? (
            <span className="text-[11px] font-mono text-slate-400 shrink-0">
              ({Math.max(1, Math.round(sizeBytes / 1024))} KB)
            </span>
          ) : null}
          {savedPath && (
            <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded bg-emerald-500/20 border border-emerald-500/40 text-emerald-300 text-[10px] truncate max-w-[260px]">
              <Check className="w-3 h-3 shrink-0" />
              <span className="truncate">{savedPath}</span>
            </span>
          )}
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={handleSave}
            className="inline-flex items-center gap-1.5 px-3 py-1 rounded-lg bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-medium transition-colors cursor-pointer"
            title={t('attachment_save_image')}
          >
            <Download className="w-3.5 h-3.5" />
            <span>{t('attachment_save_image')}</span>
          </button>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg bg-slate-800/90 hover:bg-slate-700 text-slate-300 hover:text-white transition-colors cursor-pointer"
            title={t('close')}
          >
            <X className="w-4 h-4" />
          </button>
        </div>
      </div>

      <div
        className="relative max-w-[92vw] max-h-[82vh] flex items-center justify-center"
        onClick={(e) => e.stopPropagation()}
      >
        <img
          src={src}
          alt={name}
          className="max-w-[90vw] max-h-[80vh] object-contain rounded-xl border border-slate-700/80 shadow-2xl bg-[#070b14]"
        />
      </div>
    </div>,
    document.body
  );
};

export const AttachmentChip: React.FC<AttachmentChipProps> = ({
  attachment,
  onRemove,
  showSize = false,
  compact = false,
}) => {
  const { t } = useI18n();
  const chipRef = useRef<HTMLSpanElement>(null);
  const [hoverPos, setHoverPos] = useState<PreviewPos | null>(null);
  const [lightboxOpen, setLightboxOpen] = useState(false);

  const isImage = attachment.kind === 'image' && Boolean(attachment.content);

  const handleMouseEnter = () => {
    if (!isImage || !chipRef.current) return;
    const rect = chipRef.current.getBoundingClientRect();
    const previewW = 340;
    const previewH = 260;
    const clampedLeft = Math.max(
      12,
      Math.min(window.innerWidth - previewW - 12, rect.left + rect.width / 2 - previewW / 2)
    );
    const placeAbove = rect.top > previewH + 20;
    const top = placeAbove ? rect.top - 10 : Math.min(window.innerHeight - previewH - 12, rect.bottom + 10);
    setHoverPos({ left: clampedLeft, top, placeAbove });
  };

  const handleMouseLeave = () => {
    setHoverPos(null);
  };

  return (
    <>
      <span
        ref={chipRef}
        onMouseEnter={handleMouseEnter}
        onMouseLeave={handleMouseLeave}
        onClick={() => {
          if (isImage) {
            setHoverPos(null);
            setLightboxOpen(true);
          }
        }}
        className={`inline-flex items-center gap-1.5 ${
          compact ? 'px-2 py-0.5 rounded text-[11px] font-mono' : 'px-2 py-1 rounded-lg text-[11px]'
        } bg-slate-900 border border-slate-700/80 text-slate-200 transition-colors ${
          isImage ? 'hover:border-indigo-400/70 hover:bg-slate-800/90 cursor-zoom-in' : ''
        }`}
        title={isImage ? `${attachment.name} · ${t('attachment_click_zoom')}` : attachment.name}
      >
        {isImage ? (
          <img
            src={attachment.content}
            alt={attachment.name}
            className="w-4 h-4 rounded-sm object-cover border border-slate-600/80 shrink-0"
          />
        ) : (
          <FileText className="w-3 h-3 text-sky-400 shrink-0" />
        )}
        <span className="max-w-[140px] truncate">{attachment.name}</span>
        {showSize && (
          <span className="text-[10px] text-slate-500 shrink-0">
            ({Math.max(1, Math.round(attachment.sizeBytes / 1024))}KB)
          </span>
        )}
        {onRemove && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              setHoverPos(null);
              onRemove();
            }}
            className="text-slate-400 hover:text-rose-400 cursor-pointer shrink-0"
            title={t('close')}
          >
            <X className="w-3 h-3" />
          </button>
        )}
      </span>

      {/* Floating Hover Image Preview Portal (never clipped by overflow-hidden containers) */}
      {isImage &&
        hoverPos &&
        !lightboxOpen &&
        createPortal(
          <div
            className={`fixed ${Z_LAYER.POPOVER} pointer-events-none w-[340px] rounded-xl bg-[#0c1220]/98 border border-slate-700/90 shadow-2xl p-2 space-y-1.5 backdrop-blur-md`}
            style={{
              left: `${hoverPos.left}px`,
              top: `${hoverPos.top}px`,
              transform: hoverPos.placeAbove ? 'translateY(-100%)' : 'none',
            }}
          >
            <div className="rounded-lg overflow-hidden bg-[#060911] border border-slate-800 flex items-center justify-center max-h-[220px]">
              <img
                src={attachment.content}
                alt={attachment.name}
                className="max-w-full max-h-[220px] object-contain"
              />
            </div>
            <div className="flex items-center justify-between gap-2 px-1 text-[10px]">
              <span className="font-mono text-slate-200 truncate">{attachment.name}</span>
              <span className="inline-flex items-center gap-1 text-indigo-300 shrink-0">
                <ZoomIn className="w-3 h-3" />
                <span>{t('attachment_click_zoom')}</span>
              </span>
            </div>
          </div>,
          document.body
        )}

      {isImage && lightboxOpen && (
        <ImageLightboxModal
          src={attachment.content}
          name={attachment.name}
          sizeBytes={attachment.sizeBytes}
          onClose={() => setLightboxOpen(false)}
        />
      )}
    </>
  );
};
