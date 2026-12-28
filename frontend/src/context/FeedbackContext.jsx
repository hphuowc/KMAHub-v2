import { createContext, useContext, useState, useCallback, useEffect, useRef, useMemo } from 'react';
import { createPortal } from 'react-dom';
import {
  acquireBodyScrollLock,
  releaseBodyScrollLock,
  trapFocusOnTab,
} from '../components/Modal.jsx';

const FeedbackContext = createContext(null);

let toastSeq = 1;

export function FeedbackProvider({ children }) {
  const [toasts, setToasts] = useState([]);
  const [dialog, setDialog] = useState(null);
  const [promptValue, setPromptValue] = useState('');
  const resolverRef = useRef(null);
  const dialogBoxRef = useRef(null);
  const confirmPrimaryBtnRef = useRef(null);
  const toastTimersRef = useRef(new Map());
  const startedOnBackdropRef = useRef(false);

  const dismissToast = useCallback((id) => {
    const timerId = toastTimersRef.current.get(id);
    if (timerId !== undefined) {
      clearTimeout(timerId);
      toastTimersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  const pushToast = useCallback(
    (type, message, durationMs = 3800) => {
      const id = toastSeq++;
      setToasts((prev) => {
        if (prev.length >= 5) {
          const dropped = prev.slice(0, prev.length - 4);
          dropped.forEach((item) => {
            const droppedTimerId = toastTimersRef.current.get(item.id);
            if (droppedTimerId !== undefined) {
              clearTimeout(droppedTimerId);
              toastTimersRef.current.delete(item.id);
            }
          });
        }
        return [...prev.slice(-4), { id, type, message }];
      });
      if (durationMs > 0) {
        const timerId = setTimeout(() => {
          toastTimersRef.current.delete(id);
          setToasts((prev) => prev.filter((t) => t.id !== id));
        }, durationMs);
        toastTimersRef.current.set(id, timerId);
      }
      return id;
    },
    []
  );

  useEffect(() => {
    const timers = toastTimersRef.current;
    return () => {
      timers.forEach((timerId) => clearTimeout(timerId));
      timers.clear();
    };
  }, []);

  const toast = useMemo(
    () => ({
      success: (msg, ms) => pushToast('success', msg, ms),
      error: (msg, ms) => pushToast('error', msg, ms || 4600),
      warning: (msg, ms) => pushToast('warning', msg, ms),
      info: (msg, ms) => pushToast('info', msg, ms),
    }),
    [pushToast]
  );

  const closeDialog = useCallback((result) => {
    const pending = resolverRef.current;
    resolverRef.current = null;
    setDialog(null);
    setPromptValue('');
    if (pending?.resolve) pending.resolve(result);
  }, []);

  const confirm = useCallback(
    ({
      title = 'Xác nhận thao tác',
      message = '',
      confirmText = 'Xác nhận',
      cancelText = 'Hủy',
      danger = false,
    }) =>
      new Promise((resolve) => {
        if (resolverRef.current) {
          const prev = resolverRef.current;
          prev.resolve(prev.kind === 'confirm' ? false : null);
        }
        resolverRef.current = { resolve, kind: 'confirm' };
        setDialog({ kind: 'confirm', title, message, confirmText, cancelText, danger });
      }),
    []
  );

  const prompt = useCallback(
    ({
      title = 'Nhập thông tin',
      message = '',
      defaultValue = '',
      placeholder = 'Nhập nội dung...',
      confirmText = 'Xác nhận',
      cancelText = 'Hủy',
      required = true,
    }) =>
      new Promise((resolve) => {
        if (resolverRef.current) {
          const prev = resolverRef.current;
          prev.resolve(prev.kind === 'confirm' ? false : null);
        }
        resolverRef.current = { resolve, kind: 'prompt' };
        setPromptValue(defaultValue || '');
        setDialog({
          kind: 'prompt',
          title,
          message,
          placeholder,
          confirmText,
          cancelText,
          required,
        });
      }),
    []
  );

  const isDialogOpen = Boolean(dialog);

  useEffect(() => {
    if (!isDialogOpen) return undefined;
    acquireBodyScrollLock();
    return () => releaseBodyScrollLock();
  }, [isDialogOpen]);

  useEffect(() => {
    if (!dialog) return undefined;
    const prevActive = document.activeElement;
    if (dialog.kind === 'confirm') {
      window.requestAnimationFrame(() => {
        if (confirmPrimaryBtnRef.current) {
          confirmPrimaryBtnRef.current.focus({ preventScroll: true });
        } else if (dialogBoxRef.current) {
          dialogBoxRef.current.focus({ preventScroll: true });
        }
      });
    }

    const onKeyDown = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        closeDialog(dialog.kind === 'confirm' ? false : null);
        return;
      }
      if (e.key === 'Tab') {
        e.stopImmediatePropagation();
        trapFocusOnTab(e, dialogBoxRef.current);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      if (prevActive && typeof prevActive.focus === 'function' && document.contains(prevActive)) {
        prevActive.focus({ preventScroll: true });
      }
    };
  }, [dialog, closeDialog]);

  useEffect(() => {
    const handleUnauthorized = () => {
      const pending = resolverRef.current;
      if (!pending) return;
      closeDialog(pending.kind === 'confirm' ? false : null);
    };
    window.addEventListener('kma:unauthorized', handleUnauthorized);
    return () => {
      window.removeEventListener('kma:unauthorized', handleUnauthorized);
    };
  }, [closeDialog]);

  const handlePromptSubmit = (e) => {
    e.preventDefault();
    const val = promptValue.trim();
    if (dialog?.required && !val) return;
    closeDialog(val);
  };

  const contextValue = useMemo(
    () => ({ toast, confirm, prompt }),
    [toast, confirm, prompt]
  );

  return (
    <FeedbackContext.Provider value={contextValue}>
      {children}

      {/* Toast Stack */}
      <div className="kma-toast-stack" role="region" aria-label="Thông báo hệ thống" aria-live="polite">
        {toasts.map((t) => (
          <div key={t.id} className={`kma-toast kma-toast-${t.type}`}>
            <span className="kma-toast-dot" aria-hidden="true" />
            <div className="kma-toast-msg">{t.message}</div>
            <button
              type="button"
              className="kma-toast-close"
              aria-label="Đóng thông báo"
              onClick={() => dismissToast(t.id)}
            >
              ×
            </button>
          </div>
        ))}
      </div>

      {/* Confirm / Prompt Dialog (portaled above any open <Modal>) */}
      {dialog &&
        typeof document !== 'undefined' &&
        createPortal(
          <div
            className="kma-modal-backdrop kma-feedback-backdrop"
            role="dialog"
            aria-modal="true"
            aria-labelledby="kma-dialog-title"
            onMouseDown={(e) => {
              startedOnBackdropRef.current = e.target === e.currentTarget;
            }}
            onClick={(e) => {
              const startedOnBackdrop = startedOnBackdropRef.current;
              startedOnBackdropRef.current = false;
              if (startedOnBackdrop && e.target === e.currentTarget) {
                closeDialog(dialog.kind === 'confirm' ? false : null);
              }
            }}
          >
            <div
              ref={dialogBoxRef}
              tabIndex={-1}
              className="kma-modal-dialog"
              style={{ maxWidth: 460, outline: 'none' }}
            >
              <div className="kma-modal-header">
                <h3 id="kma-dialog-title">{dialog.title}</h3>
                <button
                  type="button"
                  className="kma-modal-close"
                  aria-label="Đóng hộp thoại"
                  onClick={() => closeDialog(dialog.kind === 'confirm' ? false : null)}
                >
                  ×
                </button>
              </div>

              {dialog.kind === 'confirm' ? (
                <>
                  <div className="kma-modal-body">
                    <p style={{ fontSize: 14, color: 'var(--color-text-secondary)', lineHeight: 1.6 }}>
                      {dialog.message}
                    </p>
                  </div>
                  <div className="kma-modal-footer">
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => closeDialog(false)}
                    >
                      {dialog.cancelText}
                    </button>
                    <button
                      ref={confirmPrimaryBtnRef}
                      type="button"
                      className={`btn btn-sm ${dialog.danger ? 'btn-danger' : 'btn-primary'}`}
                      onClick={() => closeDialog(true)}
                    >
                      {dialog.confirmText}
                    </button>
                  </div>
                </>
              ) : (
                <form onSubmit={handlePromptSubmit}>
                  <div className="kma-modal-body">
                    {dialog.message && (
                      <p
                        style={{
                          fontSize: 14,
                          color: 'var(--color-text-secondary)',
                          marginBottom: 12,
                          lineHeight: 1.55,
                        }}
                      >
                        {dialog.message}
                      </p>
                    )}
                    <input
                      type="text"
                      className="form-input"
                      placeholder={dialog.placeholder}
                      value={promptValue}
                      onChange={(e) => setPromptValue(e.target.value)}
                      autoFocus
                      required={dialog.required}
                    />
                  </div>
                  <div className="kma-modal-footer">
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => closeDialog(null)}
                    >
                      {dialog.cancelText}
                    </button>
                    <button type="submit" className="btn btn-primary btn-sm">
                      {dialog.confirmText}
                    </button>
                  </div>
                </form>
              )}
            </div>
          </div>,
          document.body
        )}
    </FeedbackContext.Provider>
  );
}

export function useFeedback() {
  const ctx = useContext(FeedbackContext);
  if (!ctx) throw new Error('useFeedback must be used inside FeedbackProvider');
  return ctx;
}
