import { useEffect, useRef } from 'react';

let openModalCount = 0;
let savedBodyOverflow = '';

export function acquireBodyScrollLock() {
  if (typeof document === 'undefined') return;
  if (openModalCount === 0) {
    savedBodyOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
  }
  openModalCount += 1;
}

export function releaseBodyScrollLock() {
  if (typeof document === 'undefined') return;
  openModalCount = Math.max(0, openModalCount - 1);
  if (openModalCount === 0) {
    document.body.style.overflow = savedBodyOverflow;
  }
}

export default function Modal({ open, onClose, title, subtitle, maxWidth = 560, footer, children }) {
  const onCloseRef = useRef(onClose);
  const dialogRef = useRef(null);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return undefined;
    const prevActive = document.activeElement;
    acquireBodyScrollLock();

    if (dialogRef.current && !dialogRef.current.contains(document.activeElement)) {
      dialogRef.current.focus({ preventScroll: true });
    }

    const onKeyDown = (e) => {
      if (e.key === 'Escape' && onCloseRef.current) {
        onCloseRef.current();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      releaseBodyScrollLock();
      window.removeEventListener('keydown', onKeyDown);
      if (prevActive && typeof prevActive.focus === 'function' && document.contains(prevActive)) {
        prevActive.focus({ preventScroll: true });
      }
    };
  }, [open]);

  if (!open) return null;

  return (
    <div
      className="kma-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={title || 'Hộp thoại'}
      onClick={(e) => {
        if (e.target === e.currentTarget && onCloseRef.current) onCloseRef.current();
      }}
    >
      <div
        ref={dialogRef}
        tabIndex={-1}
        className="kma-modal-dialog"
        style={{ maxWidth, outline: 'none' }}
      >
        <div className="kma-modal-header">
          <div>
            <h3>{title}</h3>
            {subtitle && <p className="kma-modal-subtitle">{subtitle}</p>}
          </div>
          {onClose && (
            <button
              type="button"
              className="kma-modal-close"
              aria-label="Đóng cửa sổ"
              onClick={onClose}
            >
              ×
            </button>
          )}
        </div>
        <div className="kma-modal-body">{children}</div>
        {footer && <div className="kma-modal-footer">{footer}</div>}
      </div>
    </div>
  );
}
