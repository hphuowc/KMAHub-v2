/**
 * Unified event status badge across Student, BTC, and Admin pages.
 * Renders `ongoing`, `upcoming`, `ended`, `cancelled`, plus optional moderation lock state
 * (`showLocked`, `lockedLabel`) and high-contrast cover pill styling (`onCover`).
 */
export default function EventStatusBadge({
  status,
  moderationStatus,
  showLocked = false,
  lockedLabel = 'Admin tạm khóa',
  onCover = false,
  className = '',
  style,
}) {
  if (showLocked && String(moderationStatus || '').toLowerCase() === 'locked') {
    return (
      <span
        className={`badge badge-error${className ? ` ${className}` : ''}`}
        style={onCover ? { fontWeight: 700, ...style } : style}
      >
        {lockedLabel}
      </span>
    );
  }

  const normalized = String(status || '').toLowerCase();

  if (normalized === 'cancelled') {
    return (
      <span
        className={`badge badge-error${className ? ` ${className}` : ''}`}
        style={onCover ? { fontWeight: 700, ...style } : style}
      >
        Đã hủy
      </span>
    );
  }

  if (normalized === 'ongoing') {
    return (
      <span
        className={`badge badge-success${className ? ` ${className}` : ''}`}
        style={onCover ? { fontWeight: 700, ...style } : style}
      >
        Đang diễn ra
      </span>
    );
  }

  if (normalized === 'ended') {
    return (
      <span
        className={`badge badge-neutral${className ? ` ${className}` : ''}`}
        style={onCover ? { fontWeight: 700, ...style } : style}
      >
        Đã kết thúc
      </span>
    );
  }

  if (onCover) {
    return (
      <span
        className={`badge badge-neutral${className ? ` ${className}` : ''}`}
        style={{
          background: '#FFFFFF',
          color: 'var(--color-primary)',
          fontWeight: 700,
          ...style,
        }}
      >
        Sắp diễn ra
      </span>
    );
  }

  return (
    <span className={`badge badge-primary${className ? ` ${className}` : ''}`} style={style}>
      Sắp diễn ra
    </span>
  );
}
