import { useEffect } from 'react';

export default function Modal({ open, onClose, title, subtitle, maxWidth = 560, footer, children }) {
  useEffect(() => {
    if (!open) return undefined;
    const onKeyDown = (e) => {
      if (e.key === 'Escape' && onClose) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [open, onClose]);

  if (!open) return null;

  return (
    <div
      className="kma-modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-label={title || 'Hộp thoại'}
      onClick={(e) => {
        if (e.target === e.currentTarget && onClose) onClose();
      }}
    >
      <div className="kma-modal-dialog" style={{ maxWidth }}>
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
