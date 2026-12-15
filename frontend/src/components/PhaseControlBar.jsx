import { useState, useEffect } from 'react';
import { normalizeVietnamIso } from '../core/config.js';
import { isManualPhaseActive, phaseLabelVN } from '../core/listUtils.js';

function formatCountdown(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

function computeExpiresRemainingSec(expiresAt) {
  if (!expiresAt) return 0;
  const ms = new Date(normalizeVietnamIso(expiresAt)).getTime();
  if (Number.isNaN(ms)) return 0;
  return Math.max(0, Math.ceil((ms - Date.now()) / 1000));
}

/**
 * Unified PhaseControlBar shared between KioskQrPage and btc/AttendancePage.
 * Supports Check-in (15p), Midcheck (configurable, default 3p), Checkout (5/7/10/15p),
 * live phase countdown, BUG-04 disabled guards for ended/cancelled/locked events,
 * and Admin break-glass warning banner.
 */
export default function PhaseControlBar({
  event,
  phaseRemainingSeconds = null,
  midcheckDurationMin = 3,
  controlling = false,
  onControl,
  role = 'btc',
  compact = false,
}) {
  const [checkoutDuration, setCheckoutDuration] = useState(7);
  const [localRemainingSec, setLocalRemainingSec] = useState(() =>
    computeExpiresRemainingSec(event?.manual_phase_expires_at)
  );

  const manualExpiresAt = event?.manual_phase_expires_at || null;
  const hasServerRemaining = phaseRemainingSeconds !== null && phaseRemainingSeconds !== undefined;

  useEffect(() => {
    if (hasServerRemaining) return undefined;
    const sync = () => setLocalRemainingSec(computeExpiresRemainingSec(manualExpiresAt));
    sync();
    if (!manualExpiresAt) return undefined;
    const id = setInterval(sync, 1000);
    return () => clearInterval(id);
  }, [hasServerRemaining, manualExpiresAt]);

  if (!event) return null;

  const isAdmin = String(role || '').toLowerCase() === 'admin';
  const effectiveStatus = event.effective_status || event.status || '';
  const isLocked = event.moderation_status === 'locked';
  const isCancelled = event.status === 'cancelled' || effectiveStatus === 'cancelled';
  const isEnded = effectiveStatus === 'ended';
  const openBlocked = isLocked || isCancelled || isEnded;

  const manualActive = Boolean(
    event.manual_phase &&
      (hasServerRemaining ? Number(phaseRemainingSeconds) > 0 : isManualPhaseActive(event))
  );
  const displayRemainingSec = hasServerRemaining
    ? Math.max(0, Number(phaseRemainingSeconds) || 0)
    : manualActive
    ? localRemainingSec
    : 0;

  const blockReason = isLocked
    ? 'Sự kiện đang bị khóa kiểm duyệt nên không thể mở phiên điểm danh.'
    : isCancelled
    ? 'Sự kiện đã bị hủy nên không thể mở phiên điểm danh.'
    : isEnded
    ? 'Sự kiện đã kết thúc — không thể mở thêm phiên điểm danh trực tiếp.'
    : '';

  const btnStyle = compact ? { padding: '5px 10px', fontSize: 12.5 } : undefined;
  const selectStyle = compact
    ? { width: 96, height: 32, padding: '4px 28px 4px 8px', fontSize: 12.5 }
    : { width: 108, height: 34, padding: '5px 32px 5px 10px', fontSize: 13 };

  return (
    <div className="card" style={compact ? { marginBottom: 16 } : undefined}>
      <div className="card-header" style={{ flexWrap: 'wrap', gap: 8 }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
          <h3 style={{ fontSize: compact ? 15 : 16, margin: 0, color: 'var(--color-primary)' }}>
            Điều khiển nhanh phiên điểm danh
          </h3>
          <span className="badge badge-neutral">
            {event.attendance_mode === 'gps_only' ? 'GPS ngoài trời' : 'Kiosk QR 5s'}
          </span>
          {manualActive && (
            <span className="badge badge-success">
              Đang mở {phaseLabelVN(event.manual_phase, { short: true, fallback: event.manual_phase })}
            </span>
          )}
        </div>
        {displayRemainingSec > 0 && (
          <span className="badge badge-primary">
            Còn lại: {formatCountdown(displayRemainingSec)}
          </span>
        )}
      </div>

      <div
        className="card-body"
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 12,
          padding: compact ? '12px 18px' : undefined,
        }}
      >
        {isAdmin && (
          <div
            role="status"
            style={{
              padding: '10px 14px',
              borderRadius: 'var(--radius-md)',
              background: 'var(--color-warning-bg)',
              border: '1px solid #FDE68A',
              color: '#92400e',
              fontSize: 13,
              lineHeight: 1.5,
              fontWeight: 500,
            }}
          >
            <strong>Chế độ hỗ trợ quản trị:</strong> Bạn đang thao tác bằng quyền Admin trên phiên của BTC. Mọi thao tác mở/đóng phiên đều được ghi vào Nhật ký hệ thống (Audit Log).
          </div>
        )}

        {blockReason && (
          <div
            style={{
              padding: '8px 12px',
              borderRadius: 'var(--radius-md)',
              background: 'var(--color-bg-muted)',
              border: '1px solid var(--color-border)',
              color: 'var(--color-text-secondary)',
              fontSize: 13,
            }}
          >
            {blockReason}
          </div>
        )}

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            style={btnStyle}
            disabled={controlling || openBlocked}
            onClick={() => onControl?.('open', 'CHECKIN', 15)}
          >
            Mở Check-in (15 phút)
          </button>

          {event.midcheck_enabled && (
            <button
              type="button"
              className="btn btn-outline btn-sm"
              style={btnStyle}
              disabled={controlling || openBlocked}
              onClick={() => onControl?.('open', 'MIDCHECK', midcheckDurationMin)}
            >
              Mở Giữa giờ ({midcheckDurationMin} phút)
            </button>
          )}

          <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
            <select
              className="form-select"
              style={selectStyle}
              aria-label="Thời lượng Check-out"
              value={checkoutDuration}
              disabled={controlling || openBlocked}
              onChange={(e) => setCheckoutDuration(Number(e.target.value))}
            >
              <option value={5}>5 phút</option>
              <option value={7}>7 phút</option>
              <option value={10}>10 phút</option>
              <option value={15}>15 phút</option>
            </select>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              style={{
                ...(btnStyle || {}),
                background: '#C98618',
                borderColor: '#C98618',
              }}
              disabled={controlling || openBlocked}
              onClick={() => onControl?.('open', 'CHECKOUT', checkoutDuration)}
            >
              Mở Check-out ({checkoutDuration} phút)
            </button>
          </div>

          {manualActive && (
            <button
              type="button"
              className="btn btn-danger btn-sm"
              style={btnStyle}
              disabled={controlling || isLocked}
              onClick={() => onControl?.('close')}
            >
              Đóng phiên ngay
            </button>
          )}
        </div>

        {!compact && (
          <div style={{ fontSize: 12.5, color: 'var(--color-text-muted)' }}>
            Chế độ điểm danh:{' '}
            <strong>
              {event.attendance_mode === 'kiosk_qr'
                ? 'Quét QR hội trường + GPS + Khuôn mặt'
                : 'GPS + Khuôn mặt (Ngoài trời)'}
            </strong>
          </div>
        )}
      </div>
    </div>
  );
}
