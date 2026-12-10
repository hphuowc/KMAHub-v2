import { useState, useEffect, useCallback, useRef } from 'react';
import { Link, useParams } from 'react-router-dom';
import QRCode from 'qrcode';
import { KmaApi } from '../../core/api.js';
import { useAuth } from '../../context/AuthContext.jsx';
import { useFeedback } from '../../context/FeedbackContext.jsx';

function formatCountdown(sec) {
  const s = Math.max(0, Number(sec) || 0);
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
}

const PHASE_LABELS = {
  CHECKIN: { text: 'ĐANG MỞ CHECK-IN', badge: 'badge-success', color: '#16a34a' },
  MIDCHECK: { text: 'ĐANG MỞ ĐIỂM DANH GIỮA GIỜ', badge: 'badge-warning', color: '#d97706' },
  CHECKOUT: { text: 'ĐANG MỞ CHECK-OUT', badge: 'badge-primary', color: '#9B1B1E' },
  CLOSED: { text: 'CHƯA MỞ PHIÊN ĐIỂM DANH', badge: 'badge-neutral', color: '#64748b' },
};

export default function KioskQrPage() {
  const { eventId } = useParams();
  const { user } = useAuth();
  const { toast } = useFeedback();
  const isAdmin = user?.role === 'admin';
  const backToAttendancePath = isAdmin
    ? '/admin/events'
    : `/btc/attendance?eventId=${encodeURIComponent(eventId || '')}`;
  const backToEventsPath = isAdmin ? '/admin/events' : '/btc/events';

  const [kiosk, setKiosk] = useState(null);
  const [qrDataUrl, setQrDataUrl] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [pollWarning, setPollWarning] = useState('');
  const [controlling, setControlling] = useState(false);
  const [checkoutDuration, setCheckoutDuration] = useState(7);
  const [isFullscreen, setIsFullscreen] = useState(false);

  const lastPayloadRef = useRef('');
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    lastPayloadRef.current = '';
    setQrDataUrl('');
    setKiosk(null);
    setLoading(true);
    setError('');
  }, [eventId]);

  const kioskRef = useRef(null);
  kioskRef.current = kiosk;

  const fetchToken = useCallback(async () => {
    if (!eventId) return { ok: false, expiresIn: 4 };
    try {
      const data = await KmaApi.get(`/btc/events/${encodeURIComponent(eventId)}/kiosk-token`);
      if (!mountedRef.current) return { ok: false, expiresIn: 4 };
      setKiosk(data);
      setError('');
      setPollWarning('');
      if (data?.qr_payload && data.qr_payload !== lastPayloadRef.current) {
        lastPayloadRef.current = data.qr_payload;
        const url = await QRCode.toDataURL(data.qr_payload, {
          width: 380,
          margin: 2,
          errorCorrectionLevel: 'M',
          color: { dark: '#111827', light: '#FFFFFF' },
        });
        if (mountedRef.current) setQrDataUrl(url);
      }
      return { ok: true, expiresIn: data?.expires_in_seconds };
    } catch (err) {
      const httpStatus = Number(err?.status) || 0;
      const isClientBlock = httpStatus === 400 || httpStatus === 403 || httpStatus === 404;
      if (mountedRef.current) {
        const msg = err.message || 'Không thể tải mã Kiosk QR cho sự kiện này.';
        if (kioskRef.current && !isClientBlock) {
          setPollWarning(`Mất kết nối tạm thời với máy chủ (${msg}). Hệ thống đang tự động thử lại...`);
        } else {
          setKiosk(null);
          setError(msg);
        }
      }
      return { ok: false, expiresIn: 4, stopPolling: isClientBlock };
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, [eventId]);

  useEffect(() => {
    document.title = 'Màn hình Kiosk QR Hội trường — KMA Hub';
    let cancelled = false;
    let timerId = null;
    let inFlight = false;

    const scheduleNext = (delayMs) => {
      if (timerId) clearTimeout(timerId);
      if (!cancelled) {
        timerId = setTimeout(poll, delayMs);
      }
    };

    const poll = async () => {
      if (cancelled || inFlight) return;
      if (typeof document !== 'undefined' && document.hidden) {
        scheduleNext(3000);
        return;
      }
      inFlight = true;
      try {
        const res = await fetchToken();
        if (!cancelled && !res?.stopPolling) {
          // Align next poll to QR rotation boundary (cap at 3s for live hall stats)
          const exp = res?.expiresIn ?? 3;
          const nextDelay = res?.ok
            ? Math.max(1000, Math.min(3000, Math.max(1, Number(exp)) * 1000))
            : 5000;
          scheduleNext(nextDelay);
        }
      } finally {
        inFlight = false;
      }
    };

    const handleVisibility = () => {
      if (!document.hidden && !cancelled && !inFlight) {
        if (timerId) {
          clearTimeout(timerId);
          timerId = null;
        }
        poll();
      }
    };

    document.addEventListener('visibilitychange', handleVisibility);
    poll();
    return () => {
      cancelled = true;
      document.removeEventListener('visibilitychange', handleVisibility);
      if (timerId) clearTimeout(timerId);
    };
  }, [fetchToken]);

  // Smooth client-side 1s countdown between server syncs (zero extra HTTP calls)
  useEffect(() => {
    const id = setInterval(() => {
      setKiosk((prev) => {
        if (!prev) return prev;
        const nextQr = Math.max(0, (Number(prev.expires_in_seconds) || 0) - 1);
        const nextPhase =
          prev.phase_remaining_seconds != null
            ? Math.max(0, Number(prev.phase_remaining_seconds) - 1)
            : null;
        return {
          ...prev,
          expires_in_seconds: nextQr,
          phase_remaining_seconds: nextPhase,
        };
      });
    }, 1000);
    return () => clearInterval(id);
  }, []);

  useEffect(() => {
    const onFs = () => setIsFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onFs);
    return () => document.removeEventListener('fullscreenchange', onFs);
  }, []);

  const toggleFullscreen = async () => {
    try {
      if (!document.fullscreenElement) {
        await document.documentElement.requestFullscreen();
      } else {
        await document.exitFullscreen();
      }
    } catch {
      toast.warning('Trình duyệt không hỗ trợ chế độ toàn màn hình.');
    }
  };

  const triggerPhase = async (action, phase = null, durationMinutes = 10) => {
    setControlling(true);
    try {
      const body =
        action === 'close'
          ? { action: 'close' }
          : { action: 'open', phase, duration_minutes: durationMinutes };
      const res = await KmaApi.post(`/btc/events/${encodeURIComponent(eventId)}/phase-control`, body);
      toast.success(res?.message || 'Đã cập nhật phiên điểm danh.');
      await fetchToken();
    } catch (err) {
      toast.error(err.message || 'Không thể điều khiển phiên điểm danh.');
    } finally {
      setControlling(false);
    }
  };

  const phaseMeta = PHASE_LABELS[kiosk?.active_phase || 'CLOSED'] || PHASE_LABELS.CLOSED;
  const stepSec = kiosk?.step_seconds || 5;
  const expSec = kiosk?.expires_in_seconds ?? stepSec;
  const progressPct = Math.max(0, Math.min(100, Math.round((expSec / stepSec) * 100)));

  return (
    <div
      style={{
        minHeight: '100vh',
        background: 'linear-gradient(135deg, #fffafa 0%, #fff7ed 50%, #ffffff 100%)',
        padding: isFullscreen ? '24px 36px' : '20px 28px',
        display: 'flex',
        flexDirection: 'column',
        gap: 20,
      }}
    >
      {/* Top Bar */}
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          flexWrap: 'wrap',
          gap: 12,
          paddingBottom: 14,
          borderBottom: '2px solid var(--color-border-rose)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 14 }}>
          <img src="/images/kma-logo.png" alt="KMA Logo" style={{ width: 46, height: 46, objectFit: 'contain' }} />
          <div>
            <div style={{ fontSize: 12, fontWeight: 800, color: 'var(--color-primary)', letterSpacing: 1 }}>
              HỌC VIỆN KỸ THUẬT MẬT MÃ | KMA HUB KIOSK QR
            </div>
            <h1 style={{ fontSize: 22, fontWeight: 800, color: 'var(--color-text-primary)', margin: 0 }}>
              {kiosk?.event_title || 'Màn hình chiếu QR Điểm danh'}
            </h1>
            {kiosk?.location_name && (
              <div style={{ fontSize: 13.5, color: 'var(--color-text-muted)' }}>{kiosk.location_name}</div>
            )}
          </div>
        </div>

        <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
          <Link to={backToAttendancePath} className="btn btn-outline btn-sm">
            {isAdmin ? '← Quản lý sự kiện' : '← Quản lý điểm danh'}
          </Link>
          <button type="button" className="btn btn-primary btn-sm" onClick={toggleFullscreen}>
            {isFullscreen ? 'Thoát toàn màn hình' : 'Chiếu toàn màn hình (F11)'}
          </button>
        </div>
      </div>

      {loading ? (
        <div className="card">
          <div className="card-body" style={{ textAlign: 'center', padding: 60, color: 'var(--color-text-muted)' }}>
            Đang khởi tạo mã Kiosk QR động...
          </div>
        </div>
      ) : !kiosk || error ? (
        <div className="card">
          <div className="card-body" style={{ textAlign: 'center', padding: 48 }}>
            <div style={{ color: 'var(--color-error)', fontWeight: 700, marginBottom: 14 }}>{error}</div>
            <div style={{ display: 'flex', justifyContent: 'center', gap: 10, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-outline btn-sm"
                onClick={() => {
                  setLoading(true);
                  fetchToken();
                }}
              >
                Thử tải lại
              </button>
              <Link to={backToEventsPath} className="btn btn-primary btn-sm">
                Quay lại danh sách sự kiện
              </Link>
            </div>
          </div>
        </div>
      ) : (
        <>
          {pollWarning && (
            <div className="notice" style={{ borderColor: '#FDE68A', background: 'var(--color-warning-bg)' }}>
              <div className="notice-title" style={{ color: 'var(--color-warning)' }}>Cảnh báo đồng bộ Kiosk QR</div>
              <p>{pollWarning}</p>
            </div>
          )}
          <div className="kiosk-main-grid">
          {/* Left: High-Contrast Rotating 5s QR Code */}
          <div
            className="card"
            style={{
              border: '2px solid var(--color-primary)',
              boxShadow: '0 16px 40px rgba(155, 27, 30, 0.10)',
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              justifyContent: 'center',
              padding: 28,
              textAlign: 'center',
              background: '#ffffff',
            }}
          >
            <span
              className={`badge ${phaseMeta.badge}`}
              style={{ fontSize: 14, padding: '6px 14px', marginBottom: 14 }}
            >
              {phaseMeta.text}
            </span>

            {kiosk.active_phase !== 'CLOSED' ? (
              <>
                <div
                  style={{
                    padding: 16,
                    background: '#ffffff',
                    borderRadius: 18,
                    border: '2px solid #f1f5f9',
                    boxShadow: '0 8px 24px rgba(15, 23, 42, 0.08)',
                    marginBottom: 16,
                  }}
                >
                  {qrDataUrl ? (
                    <img
                      src={qrDataUrl}
                      alt="Mã QR điểm danh động 5 giây"
                      style={{ width: 'min(320px, 72vw)', height: 'auto', aspectRatio: '1 / 1', display: 'block' }}
                    />
                  ) : (
                    <div style={{ width: 'min(320px, 72vw)', aspectRatio: '1 / 1', display: 'grid', placeItems: 'center' }}>
                      Đang tạo QR...
                    </div>
                  )}
                </div>

                <div style={{ width: '100%', maxWidth: 340, marginBottom: 12 }}>
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      fontSize: 13,
                      fontWeight: 700,
                      color: 'var(--color-text-secondary)',
                      marginBottom: 6,
                    }}
                  >
                    <span>Mã QR tự đổi sau mỗi {stepSec} giây</span>
                    <span style={{ color: 'var(--color-primary)' }}>{expSec}s</span>
                  </div>
                  <div
                    style={{
                      height: 8,
                      borderRadius: 999,
                      background: '#f1f5f9',
                      overflow: 'hidden',
                    }}
                  >
                    <div
                      style={{
                        width: `${progressPct}%`,
                        height: '100%',
                        background: 'linear-gradient(90deg, var(--color-primary), var(--color-accent))',
                        transition: 'width 0.45s linear',
                      }}
                    />
                  </div>
                </div>

                <div style={{ fontSize: 12.5, color: 'var(--color-text-muted)', fontWeight: 600 }}>
                  Sinh viên đưa camera điện thoại vào khung QR để quét trực tiếp (tự động đổi sau mỗi {stepSec} giây).
                </div>
              </>
            ) : (
              <div style={{ padding: '48px 16px', color: 'var(--color-text-muted)' }}>
                <div style={{ fontSize: 18, fontWeight: 800, color: 'var(--color-text-primary)', marginBottom: 8 }}>
                  Phiên điểm danh đang đóng
                </div>
                <p style={{ fontSize: 14, maxWidth: 320, margin: '0 auto' }}>
                  Bấm nút <strong>Mở Check-in{kiosk.midcheck_enabled ? ' / Giữa giờ' : ''} / Check-out</strong> ở bảng điều khiển phiên điểm danh để hiển thị mã QR động cho sinh viên quét.
                </p>
              </div>
            )}
          </div>

          {/* Right: Live Hall Stats + Quick Phase Controls + Student Instructions */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
            {/* Live Stats */}
            <div className="grid grid-cols-4 gap-4">
              <div className="stat-card">
                <div className="stat-label">Đã đăng ký</div>
                <div className="stat-value">{kiosk.total_registered}</div>
              </div>
              <div className="stat-card">
                <div className="stat-label">Check-in hợp lệ</div>
                <div className="stat-value" style={{ color: 'var(--color-success)' }}>
                  {kiosk.checkin_valid_count}
                </div>
              </div>
              <div className="stat-card">
                <div className="stat-label">Check-out hợp lệ</div>
                <div className="stat-value text-primary">{kiosk.checkout_valid_count}</div>
              </div>
              <div className="stat-card">
                <div className="stat-label">Chờ BTC duyệt</div>
                <div className="stat-value" style={{ color: 'var(--color-warning)' }}>
                  {kiosk.pending_review_count}
                </div>
              </div>
            </div>

            {kiosk.midcheck_enabled && (
              <div
                style={{
                  background: 'var(--color-warning-bg)',
                  border: '1px solid #fde68a',
                  borderRadius: 12,
                  padding: '10px 16px',
                  fontSize: 13.5,
                  fontWeight: 700,
                  color: '#92400e',
                }}
              >
                Sự kiện có bật mốc điểm danh giữa giờ (3 phút) · Đã hoàn tất: {kiosk.midcheck_valid_count} / {kiosk.total_registered} SV
              </div>
            )}

            {/* Quick Phase Controls */}
            <div className="card">
              <div className="card-header">
                <h3 style={{ fontSize: 16, margin: 0, color: 'var(--color-primary)' }}>
                  Điều khiển nhanh phiên điểm danh
                </h3>
                {kiosk.phase_remaining_seconds > 0 && (
                  <span className="badge badge-primary">
                    Còn lại: {formatCountdown(kiosk.phase_remaining_seconds)}
                  </span>
                )}
              </div>
              <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={controlling}
                    onClick={() => triggerPhase('open', 'CHECKIN', 15)}
                  >
                    Mở Check-in (15 phút)
                  </button>
                  {kiosk.midcheck_enabled && (
                    <button
                      type="button"
                      className="btn btn-outline btn-sm"
                      disabled={controlling}
                      onClick={() => triggerPhase('open', 'MIDCHECK', 3)}
                    >
                      Mở Giữa giờ (3 phút)
                    </button>
                  )}

                  <div style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    <select
                      className="form-select"
                      style={{ width: 108, height: 34, padding: '5px 32px 5px 10px', fontSize: 13 }}
                      aria-label="Thời lượng Check-out"
                      value={checkoutDuration}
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
                      style={{ background: '#C98618', borderColor: '#C98618' }}
                      disabled={controlling}
                      onClick={() => triggerPhase('open', 'CHECKOUT', checkoutDuration)}
                    >
                      Mở Check-out ({checkoutDuration} phút)
                    </button>
                  </div>

                  {kiosk.manual_phase && (
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      disabled={controlling}
                      onClick={() => triggerPhase('close')}
                    >
                      Đóng phiên ngay
                    </button>
                  )}
                </div>
                <div style={{ fontSize: 12.5, color: 'var(--color-text-muted)' }}>
                  Chế độ điểm danh:{' '}
                  <strong>
                    {kiosk.attendance_mode === 'kiosk_qr'
                      ? 'Quét QR hội trường + GPS + Khuôn mặt'
                      : 'GPS + Khuôn mặt (Ngoài trời)'}
                  </strong>
                </div>
              </div>
            </div>

            {/* Clear Student Instructions for Hall Projector */}
            <div className="card" style={{ flex: 1 }}>
              <div className="card-header">
                <h3 style={{ fontSize: 16, margin: 0 }}>Hướng dẫn sinh viên điểm danh</h3>
              </div>
              <div className="card-body">
                <ol style={{ margin: 0, paddingLeft: 20, display: 'flex', flexDirection: 'column', gap: 10, fontSize: 15, color: 'var(--color-text-secondary)' }}>
                  <li>
                    Mở <strong>Chrome (Android)</strong> hoặc <strong>Safari (iPhone)</strong>, đăng nhập <strong>KMA Hub</strong> và vào mục <strong>Điểm danh</strong> (không mở trực tiếp trong Zalo / Messenger).
                  </li>
                  <li>
                    Hướng camera điện thoại quét <strong>mã QR động 5 giây</strong> trên màn hình này.
                  </li>
                  <li>
                    Trong <strong>25 giây</strong> sau khi quét: chụp <strong>Bước 1 (nhìn thẳng)</strong> → <strong>Bước 2 (quay nhẹ đầu TRÁI/PHẢI theo hướng dẫn)</strong> để hoàn tất điểm danh.
                  </li>
                </ol>
              </div>
            </div>
          </div>
        </div>
        </>
      )}
    </div>
  );
}
