import { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';

let openModalCount = 0;
let savedBodyOverflow = '';
let modalIdSeq = 1;
const openModalStack = [];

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

const FOCUSABLE_SELECTOR =
  'a[href], button:not([disabled]), textarea:not([disabled]), input:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';

function getFocusableElements(container) {
  if (!container) return [];
  return Array.from(container.querySelectorAll(FOCUSABLE_SELECTOR)).filter(
    (el) => !el.hasAttribute('hidden') && el.offsetParent !== null
  );
}

export function trapFocusOnTab(e, container) {
  if (e.key !== 'Tab' || !container) return;
  const focusables = getFocusableElements(container);
  if (focusables.length === 0) {
    e.preventDefault();
    container.focus({ preventScroll: true });
    return;
  }
  const first = focusables[0];
  const last = focusables[focusables.length - 1];
  const active = document.activeElement;
  if (e.shiftKey) {
    if (active === first || !container.contains(active)) {
      e.preventDefault();
      last.focus({ preventScroll: true });
    }
  } else if (active === last || !container.contains(active)) {
    e.preventDefault();
    first.focus({ preventScroll: true });
  }
}

export default function Modal({ open, onClose, title, subtitle, maxWidth = 560, footer, children }) {
  const onCloseRef = useRef(onClose);
  const dialogRef = useRef(null);
  const modalIdRef = useRef(null);
  const startedOnBackdropRef = useRef(false);
  if (modalIdRef.current === null) {
    modalIdRef.current = modalIdSeq++;
  }
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return undefined;
    const prevActive = document.activeElement;
    const modalId = modalIdRef.current;
    openModalStack.push(modalId);
    acquireBodyScrollLock();

    if (dialogRef.current && !dialogRef.current.contains(document.activeElement)) {
      const focusables = getFocusableElements(dialogRef.current);
      if (focusables.length > 0) {
        focusables[0].focus({ preventScroll: true });
      } else {
        dialogRef.current.focus({ preventScroll: true });
      }
    }

    const onKeyDown = (e) => {
      if (openModalStack[openModalStack.length - 1] !== modalId) return;
      if (e.key === 'Escape' && onCloseRef.current) {
        e.preventDefault();
        e.stopImmediatePropagation();
        onCloseRef.current();
        return;
      }
      if (e.key === 'Tab') {
        trapFocusOnTab(e, dialogRef.current);
      }
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      const idx = openModalStack.lastIndexOf(modalId);
      if (idx !== -1) openModalStack.splice(idx, 1);
      releaseBodyScrollLock();
      document.removeEventListener('keydown', onKeyDown, true);
      if (prevActive && typeof prevActive.focus === 'function' && document.contains(prevActive)) {
        prevActive.focus({ preventScroll: true });
      }
    };
  }, [open]);

  if (!open) return null;

  const modalNode = (
    <div
      className="kma-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={title || 'Hộp thoại'}
      onMouseDown={(e) => {
        startedOnBackdropRef.current = e.target === e.currentTarget;
      }}
      onClick={(e) => {
        const startedOnBackdrop = startedOnBackdropRef.current;
        startedOnBackdropRef.current = false;
        if (startedOnBackdrop && e.target === e.currentTarget && onCloseRef.current) {
          onCloseRef.current();
        }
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

  return typeof document !== 'undefined' ? createPortal(modalNode, document.body) : modalNode;
}
