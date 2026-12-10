/**
 * Shared Vietnamese load-error state with retry action.
 * Variants:
 * - "table": renders inside `.kma-table-empty`
 * - "card": renders inside `.card > .card-body`
 * - "notice": renders inline `.notice` (with title) or `.kma-inline-error` banner
 */
export default function LoadErrorState({
  message,
  error,
  title = '',
  onRetry,
  retryLabel = 'Thử lại',
  variant = 'table',
  className = '',
  style,
}) {
  const text = message || error || 'Không thể tải dữ liệu từ máy chủ. Vui lòng thử lại.';

  if (variant === 'notice') {
    if (title) {
      return (
        <div
          className={`notice${className ? ` ${className}` : ''}`}
          role="alert"
          style={{
            marginBottom: 20,
            borderColor: '#FECACA',
            background: '#fef2f2',
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 12,
            flexWrap: 'wrap',
            ...style,
          }}
        >
          <div>
            <div className="notice-title" style={{ color: 'var(--color-error)' }}>
              {title}
            </div>
            <p style={{ margin: 0 }}>{text}</p>
          </div>
          {onRetry && (
            <button type="button" className="btn btn-outline btn-sm" onClick={onRetry}>
              {retryLabel}
            </button>
          )}
        </div>
      );
    }

    return (
      <div
        className={`kma-inline-error${className ? ` ${className}` : ''}`}
        role="alert"
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: 12,
          flexWrap: 'wrap',
          ...style,
        }}
      >
        <span>{text}</span>
        {onRetry && (
          <button type="button" className="btn btn-outline btn-sm" onClick={onRetry}>
            {retryLabel}
          </button>
        )}
      </div>
    );
  }

  if (variant === 'card') {
    return (
      <div className={`card${className ? ` ${className}` : ''}`} style={style}>
        <div className="card-body" role="alert" style={{ textAlign: 'center', padding: 36 }}>
          {title && (
            <div style={{ fontWeight: 700, color: 'var(--color-error)', marginBottom: 6 }}>
              {title}
            </div>
          )}
          <div style={{ color: 'var(--color-error)', marginBottom: onRetry ? 12 : 0 }}>{text}</div>
          {onRetry && (
            <button type="button" className="btn btn-outline btn-sm" onClick={onRetry}>
              {retryLabel}
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className={`kma-table-empty${className ? ` ${className}` : ''}`} role="alert" style={style}>
      {title && <div style={{ fontWeight: 700, color: 'var(--color-error)' }}>{title}</div>}
      <div style={{ color: 'var(--color-error)' }}>{text}</div>
      {onRetry && (
        <button type="button" className="btn btn-outline btn-sm" onClick={onRetry}>
          {retryLabel}
        </button>
      )}
    </div>
  );
}
