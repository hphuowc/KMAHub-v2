import { useState, useEffect, useCallback, useMemo, useRef } from 'react';
import { Link, useSearchParams, useParams, useNavigate, useLocation } from 'react-router-dom';
import { KmaApi, isAbortError } from '../../core/api.js';
import { normalizeVietnamIso } from '../../core/config.js';
import {
  formatEventTimeRange,
  formatEventDateLabel,
  formatTimeOnly,
  isSameCalendarDay,
  resolvePublicBannerSrc,
} from '../../core/dataStore.js';
import {
  broadcastEventsChanged,
  subscribeEventsChanged,
  isManualPhaseActive,
  canCancelRegistration,
  findConflictingPeerEvent,
  phaseLabelVN,
  copyTextToClipboard,
} from '../../core/listUtils.js';
import { downloadEventIcs, buildGoogleCalendarUrl } from '../../core/calendarUtils.js';
import { useAuth } from '../../context/AuthContext.jsx';
import { useNotifications } from '../../context/NotificationContext.jsx';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import { useLiveSync } from '../../hooks/useLiveSync.js';
import Modal from '../../components/Modal.jsx';
import EventStatusBadge from '../../components/EventStatusBadge.jsx';

export default function EventDetailPage() {
  const { eventId } = useParams();
  const [searchParams] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const { user } = useAuth();
  const isStudent = user?.role === 'student';
  const { refreshNotifications } = useNotifications();
  const { toast, confirm } = useFeedback();
  const fromMyEvents = location.state?.from === 'my-events';

  const reqId = eventId || searchParams.get('event') || '';
  const [ev, setEv] = useState(null);
  const [registeredEvents, setRegisteredEvents] = useState([]);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState('');
  const [busy, setBusy] = useState(false);
  const [notRegModalOpen, setNotRegModalOpen] = useState(false);
  const reqSeqRef = useRef(0);
  const loadAbortRef = useRef(null);

  const loadDetail = useCallback(async ({ silent = false } = {}) => {
    if (loadAbortRef.current) {
      loadAbortRef.current.abort();
      loadAbortRef.current = null;
    }
    const seqId = ++reqSeqRef.current;
    if (!reqId) {
      if (!silent) {
        setErrorMsg('Không xác định được mã sự kiện.');
        setLoading(false);
      }
      return;
    }
    const controller = new AbortController();
    loadAbortRef.current = controller;
    if (!silent) {
      setLoading(true);
      setErrorMsg('');
    }
    try {
      const [data, regRes] = await Promise.all([
        KmaApi.get(`/events/${encodeURIComponent(reqId)}`, {
          signal: controller.signal,
        }),
        isStudent
          ? KmaApi.get('/events?registered_only=true', {
              signal: controller.signal,
            }).catch(() => [])
          : Promise.resolve([]),
      ]);
      if (reqSeqRef.current !== seqId) return;
      setEv(data);
      setRegisteredEvents(Array.isArray(regRes) ? regRes : []);
      setErrorMsg('');
    } catch (err) {
      if (isAbortError(err) || reqSeqRef.current !== seqId) return;
      if (!silent || err?.status === 404 || err?.status === 403) {
        setEv(null);
        setRegisteredEvents([]);
        setErrorMsg(
          err.message ||
            (err?.status === 403
              ? 'Sự kiện đã bị tạm khóa hoặc bạn không có quyền truy cập.'
              : 'Sự kiện không tồn tại hoặc đã bị xóa.')
        );
      }
    } finally {
      if (!silent && reqSeqRef.current === seqId) {
        setLoading(false);
      }
      if (loadAbortRef.current === controller) {
        loadAbortRef.current = null;
      }
    }
  }, [reqId, isStudent]);

  useEffect(() => {
    loadDetail({ silent: false });
    const unsub = subscribeEventsChanged(() => loadDetail({ silent: true }));
    return () => {
      unsub();
      if (loadAbortRef.current) {
        loadAbortRef.current.abort();
        loadAbortRef.current = null;
      }
    };
  }, [loadDetail]);

  useEffect(() => {
    if (ev?.title) document.title = `${ev.title} — KMA Hub`;
  }, [ev?.title]);

  useLiveSync(() => loadDetail({ silent: true }), {
    enabled: Boolean(reqId) && !busy && !notRegModalOpen,
  });

  const conflictEv = useMemo(() => {
    if (
      !ev ||
      ev.status === 'ended' ||
      ev.status === 'cancelled' ||
      ev.moderation_status === 'locked'
    ) {
      return null;
    }
    return findConflictingPeerEvent(ev, registeredEvents);
  }, [ev, registeredEvents]);

  if (loading) {
    return (
      <div style={{ maxWidth: 960, margin: '0 auto' }}>
        <div className="card">
          <div className="card-body" style={{ textAlign: 'center', padding: 48, color: 'var(--color-text-muted)' }}>
            Đang tải chi tiết sự kiện...
          </div>
        </div>
      </div>
    );
  }

  if (errorMsg || !ev) {
    return (
      <div style={{ maxWidth: 680, margin: '40px auto' }}>
        <div className="card">
          <div className="card-body" style={{ textAlign: 'center', padding: 40 }}>
            <h2 style={{ marginBottom: 8 }}>Không tìm thấy sự kiện</h2>
            <p style={{ color: 'var(--color-text-muted)', marginBottom: 20 }}>{errorMsg}</p>
            <Link to="/student/home" className="btn btn-primary btn-sm">
              ← Quay về Trang chủ
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const isRegistered = Boolean(ev.is_registered);
  const isWaitlisted = Boolean(ev.is_waitlisted);
  const waitlistCount = Number(ev.waitlist_count) || 0;
  const waitlistPos = ev.waitlist_position;
  const currentSeats = Number(ev.current_seats) || 0;
  const maxSeats = Number(ev.max_seats) || 0;
  const isFull = maxSeats > 0 && currentSeats >= maxSeats;
  const pct = maxSeats > 0 ? Math.min(100, Math.round((currentSeats / maxSeats) * 1000) / 10) : 0;
  const regDeadlineMs = ev.registration_deadline
    ? new Date(normalizeVietnamIso(ev.registration_deadline)).getTime()
    : Number.NaN;
  const isPastRegDeadline =
    Boolean(ev.registration_deadline) && !Number.isNaN(regDeadlineMs) && Date.now() > regDeadlineMs;
  const canJoinWaitlist =
    ev.status === 'upcoming' &&
    Boolean(ev.registration_open) &&
    isFull &&
    !isPastRegDeadline &&
    !isRegistered &&
    !isWaitlisted;

  const cleanDesc = String(ev.description || '');
  const paragraphs = cleanDesc
    .split('\n')
    .map((p) => p.trim())
    .filter(Boolean);
  const agenda = Array.isArray(ev.agendas) ? ev.agendas : [];
  const sameDay = isSameCalendarDay(ev.start_time, ev.end_time);
  const primaryTimeLine = sameDay
    ? `${formatTimeOnly(ev.start_time)} - ${formatTimeOnly(ev.end_time)}`
    : formatEventTimeRange(ev.start_time, ev.end_time);
  const secondaryDateLine = sameDay
    ? formatEventDateLabel(ev.start_time)
    : `${formatEventDateLabel(ev.start_time)} → ${formatEventDateLabel(ev.end_time)}`;
  const safeBanner = resolvePublicBannerSrc(ev.banner_url);

  const handleCheckin = () => {
    if (isRegistered) {
      navigate(`/student/attendance?event_id=${encodeURIComponent(ev.id)}`);
    } else {
      setNotRegModalOpen(true);
    }
  };

  const handleRegister = async () => {
    if (busy || isFull || conflictEv) return;
    setBusy(true);
    try {
      const res = await KmaApi.post(`/events/${encodeURIComponent(ev.id)}/register`);
      const nextSeats = res?.data?.current_seats;
      setEv((prev) =>
        prev
          ? {
              ...prev,
              is_registered: true,
              is_waitlisted: false,
              waitlist_position: null,
              current_seats: typeof nextSeats === 'number' ? nextSeats : prev.current_seats + 1,
            }
          : prev
      );
      setRegisteredEvents((prev) =>
        prev.some((item) => String(item.id) === String(ev.id))
          ? prev
          : [...prev, { ...ev, is_registered: true }]
      );
      toast.success(res?.message || `Đăng ký tham gia "${ev.title}" thành công!`);
      broadcastEventsChanged();
      refreshNotifications();
    } catch (err) {
      toast.error(err.message || 'Không thể đăng ký sự kiện.');
      if (err?.status === 400 || err?.status === 404 || err?.status === 409) {
        loadDetail({ silent: true });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleCancelRegister = async () => {
    if (busy) return;
    const ok = await confirm({
      title: 'Hủy đăng ký sự kiện',
      message: (
        <>
          Bạn có chắc muốn hủy đăng ký tham gia{' '}
          &quot;<strong style={{ color: 'var(--color-text-primary)' }}>{ev.title}</strong>&quot;?
        </>
      ),
      confirmText: 'Xác nhận hủy đăng ký',
      cancelText: 'Đóng',
      danger: true,
    });
    if (!ok) return;

    setBusy(true);
    try {
      const res = await KmaApi.del(`/events/${encodeURIComponent(ev.id)}/register`);
      const nextSeats = res?.data?.current_seats;
      setEv((prev) =>
        prev
          ? {
              ...prev,
              is_registered: false,
              current_seats:
                typeof nextSeats === 'number' ? nextSeats : Math.max(0, (prev.current_seats ?? 0) - 1),
            }
          : prev
      );
      setRegisteredEvents((prev) => prev.filter((item) => String(item.id) !== String(ev.id)));
      toast.info(res?.message || `Đã hủy đăng ký "${ev.title}".`);
      broadcastEventsChanged();
    } catch (err) {
      toast.error(err.message || 'Không thể hủy đăng ký sự kiện.');
      if (err?.status === 400 || err?.status === 404 || err?.status === 409) {
        loadDetail({ silent: true });
      }
    } finally {
      setBusy(false);
    }
  };

  const handleJoinWaitlist = async () => {
    if (busy || !canJoinWaitlist || conflictEv) return;
    setBusy(true);
    try {
      const res = await KmaApi.post(`/events/${encodeURIComponent(ev.id)}/waitlist`);
      const pos = res?.data?.waitlist_position;
      const wlCount = res?.data?.waitlist_count;
      setEv((prev) =>
        prev
          ? {
              ...prev,
              is_waitlisted: true,
              waitlist_position: typeof pos === 'number' ? pos : (prev.waitlist_count || 0) + 1,
              waitlist_count: typeof wlCount === 'number' ? wlCount : (prev.waitlist_count || 0) + 1,
            }
          : prev
      );
      toast.success(res?.message || `Đã vào danh sách chờ "${ev.title}".`);
      broadcastEventsChanged();
      refreshNotifications();
    } catch (err) {
      toast.error(err.message || 'Không thể vào danh sách chờ.');
      loadDetail({ silent: true });
    } finally {
      setBusy(false);
    }
  };

  const handleLeaveWaitlist = async () => {
    if (busy) return;
    const ok = await confirm({
      title: 'Rời khỏi danh sách chờ',
      message: (
        <>
          Bạn có chắc muốn rời khỏi danh sách chờ sự kiện{' '}
          &quot;<strong style={{ color: 'var(--color-text-primary)' }}>{ev.title}</strong>&quot;?
        </>
      ),
      confirmText: 'Rời danh sách chờ',
      cancelText: 'Đóng',
      danger: true,
    });
    if (!ok) return;

    setBusy(true);
    try {
      const res = await KmaApi.del(`/events/${encodeURIComponent(ev.id)}/waitlist`);
      const wlCount = res?.data?.waitlist_count;
      setEv((prev) =>
        prev
          ? {
              ...prev,
              is_waitlisted: false,
              waitlist_position: null,
              waitlist_count:
                typeof wlCount === 'number' ? wlCount : Math.max(0, (prev.waitlist_count || 0) - 1),
            }
          : prev
      );
      toast.info(res?.message || `Đã rời khỏi danh sách chờ "${ev.title}".`);
      broadcastEventsChanged();
    } catch (err) {
      toast.error(err.message || 'Không thể rời khỏi danh sách chờ.');
      loadDetail({ silent: true });
    } finally {
      setBusy(false);
    }
  };

  const handleCopyLink = async () => {
    const publicShareUrl = `${window.location.origin}/events/${encodeURIComponent(ev.id)}`;
    const ok = await copyTextToClipboard(publicShareUrl);
    if (ok) {
      toast.success('Đã sao chép liên kết công khai của sự kiện vào bộ nhớ tạm.');
    } else {
      toast.error('Không thể truy cập bộ nhớ tạm trên trình duyệt này.');
    }
  };

  const handleDownloadIcs = () => {
    if (downloadEventIcs(ev)) {
      toast.success('Đã tải tệp lịch (.ics) cho sự kiện.');
    } else {
      toast.error('Sự kiện chưa có thông tin thời gian hợp lệ để xuất lịch.');
    }
  };

  const googleCalUrl = buildGoogleCalendarUrl(ev);

  const isKiosk = (ev.attendance_mode || 'kiosk_qr') === 'kiosk_qr';
  const hasActiveManualPhase = isManualPhaseActive(ev);
  const canAttendNow = ev.status === 'ongoing' || (hasActiveManualPhase && isRegistered);
  const canCancelReg = canCancelRegistration(ev, { hasConflict: Boolean(conflictEv) });
  const activePhaseText = phaseLabelVN(ev.manual_phase, '');

  return (
    <div className="event-detail-page" style={{ width: '100%' }}>
      <div style={{ marginBottom: 12, fontSize: 13, color: 'var(--color-text-muted)' }}>
        <Link to="/student/home">Trang chủ</Link>
        {fromMyEvents && (
          <>
            {' '}/ <Link to="/student/my-events">Sự kiện của tôi</Link>
          </>
        )}{' '}
        / <span>{ev.title}</span>
      </div>

      <div
        className="event-cover-banner"
        style={
          safeBanner
            ? {
                backgroundImage: `linear-gradient(180deg, rgba(24,24,27,0.35), rgba(94,14,18,0.88)), url("${safeBanner}")`,
                backgroundSize: 'cover',
                backgroundPosition: 'center',
              }
            : undefined
        }
      >
        <div className="event-cover-content">
          <div style={{ display: 'flex', gap: 8, marginBottom: 12, flexWrap: 'wrap' }}>
            <span className="badge badge-warning" style={{ background: 'var(--color-accent)', color: '#FFFFFF' }}>
              {ev.category_name || 'Sự kiện KMA'}
            </span>
            <EventStatusBadge status={ev.status} />
            <span
              className="badge"
              style={{ background: '#FEF3C7', color: '#92400E', fontWeight: 700 }}
            >
              +{ev.drl_points ?? 0} ĐRL
            </span>
          </div>
          <h1 style={{ color: '#FFFFFF', fontSize: 26, marginBottom: 6 }}>{ev.title}</h1>
          <div style={{ fontSize: 14, color: 'rgba(255, 255, 255, 0.88)' }}>
            Đơn vị tổ chức: {ev.organizer_name || 'Ban Tổ Chức Học viện Kỹ thuật Mật mã'}
            {ev.target_audience ? ` | Đối tượng: ${ev.target_audience}` : ''}
          </div>
        </div>
      </div>

      <div className="split-main-aside">
        <div>
          <div className="meta-box-grid">
            <div className="meta-box">
              <div className="meta-box-icon">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <rect x="3" y="4" width="18" height="18" rx="2" ry="2" />
                  <line x1="16" y1="2" x2="16" y2="6" />
                  <line x1="8" y1="2" x2="8" y2="6" />
                  <line x1="3" y1="10" x2="21" y2="10" />
                </svg>
              </div>
              <div>
                <div style={{ fontSize: 12, color: 'var(--color-text-muted)' }}>Thời gian</div>
                <div style={{ fontWeight: 700, fontSize: 14 }}>{primaryTimeLine}</div>
                <div style={{ fontSize: 12.5, color: 'var(--color-text-secondary)' }}>
                  {secondaryDateLine}
                </div>
              </div>
            </div>

            <div className="meta-box">
              <div className="meta-box-icon">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
                  <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z" />
                  <circle cx="12" cy="10" r="3" />
                </svg>
              </div>
              <div>
                <div style={{ fontSize: 12, color: 'var(--color-text-muted)' }}>Địa điểm</div>
                <div style={{ fontWeight: 700, fontSize: 14 }}>{ev.location_name}</div>
              </div>
            </div>
          </div>

          <div className="card" style={{ marginBottom: 24 }}>
            <div className="card-body">
              <h3 style={{ marginBottom: 12 }}>Giới thiệu sự kiện</h3>
              {paragraphs.length === 0 ? (
                <p style={{ color: 'var(--color-text-muted)' }}>Chưa có mô tả chi tiết cho sự kiện này.</p>
              ) : (
                paragraphs.map((p, i) => (
                  <p
                    key={i}
                    style={{
                      color: 'var(--color-text-secondary)',
                      marginBottom: i < paragraphs.length - 1 ? 12 : 0,
                      lineHeight: 1.65,
                    }}
                  >
                    {p}
                  </p>
                ))
              )}
            </div>
          </div>

          {agenda.length > 0 && (
            <div className="card">
              <div className="card-body">
                <h3>Lịch trình dự kiến</h3>
                <div className="agenda-timeline">
                  {agenda.map((a, idx) => (
                    <div key={idx} className="agenda-item">
                      <div className="agenda-time">{a.time_slot}</div>
                      <div className="agenda-content">
                        <div style={{ fontWeight: 700, marginBottom: 2 }}>{a.title}</div>
                        <div style={{ fontSize: 13, color: 'var(--color-text-muted)' }}>
                          {a.description}
                        </div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          )}
        </div>

        <div>
          <div className="card" style={{ position: 'sticky', top: 84 }}>
            <div className="card-body">
              <h3 style={{ fontSize: 17, marginBottom: 14 }}>
                {canAttendNow ? 'Điểm danh sự kiện' : 'Đăng ký tham gia'}
              </h3>

              <div
                style={{
                  display: 'flex',
                  justifyContent: 'space-between',
                  fontSize: 13.5,
                  marginBottom: 8,
                }}
              >
                <span style={{ color: 'var(--color-text-secondary)' }}>Số lượng chỗ</span>
                <span style={{ fontWeight: 700, color: 'var(--color-primary)' }}>
                  {currentSeats} / {maxSeats} ({pct}%)
                </span>
              </div>
              <div className="progress-bar" style={{ marginBottom: waitlistCount > 0 ? 8 : 16 }}>
                <div className="progress-fill" style={{ width: `${pct}%` }} />
              </div>
              {waitlistCount > 0 && (
                <div style={{ fontSize: 12.5, color: 'var(--color-text-muted)', marginBottom: 14 }}>
                  Danh sách chờ hiện tại: <strong>{waitlistCount}</strong> sinh viên
                </div>
              )}

              <div className="notice" style={{ marginBottom: 16 }}>
                <div className="notice-title">Quy định điểm danh</div>
                <p>
                  Hoàn tất đủ{' '}
                  {ev.midcheck_enabled ? (
                    <>
                      3 lượt <strong>Check-in</strong>, <strong>Giữa giờ</strong> và <strong>Check-out</strong>
                    </>
                  ) : (
                    <>
                      2 lượt <strong>Check-in</strong> và <strong>Check-out</strong>
                    </>
                  )}{' '}
                  bằng{' '}
                  <strong>{isKiosk ? 'QR hội trường + GPS + Khuôn mặt' : 'GPS + Khuôn mặt'}</strong> để
                  được cộng <strong>+{ev.drl_points ?? 0} ĐRL</strong>.
                </p>
                {hasActiveManualPhase && activePhaseText && (
                  <div style={{ marginTop: 8 }}>
                    <span className="badge badge-success">BTC đang mở phiên: {activePhaseText}</span>
                  </div>
                )}
              </div>

              {conflictEv && (
                <div className="notice notice-warning" role="alert" style={{ marginBottom: 16 }}>
                  <div className="notice-title">Trùng khung giờ sự kiện</div>
                  <p>
                    {isRegistered ? (
                      <>
                        Trùng giờ với &ldquo;<strong>{conflictEv.title}</strong>&rdquo; (
                        {formatEventTimeRange(conflictEv.start_time, conflictEv.end_time)}). Bạn chỉ
                        được tính điểm danh cho 1 sự kiện cùng khung giờ.
                      </>
                    ) : (
                      <>
                        Trùng giờ với &ldquo;<strong>{conflictEv.title}</strong>&rdquo; (
                        {formatEventTimeRange(conflictEv.start_time, conflictEv.end_time)}). Hãy hủy
                        đăng ký sự kiện cũ nếu muốn đổi.
                      </>
                    )}
                  </p>
                  <div className="notice-actions">
                    <Link
                      to={`/student/events/${encodeURIComponent(conflictEv.id)}`}
                      className="btn btn-outline btn-sm"
                    >
                      Xem sự kiện đang trùng
                    </Link>
                    <Link to="/student/my-events" className="btn btn-ghost btn-sm">
                      Mở Sự kiện của tôi
                    </Link>
                  </div>
                </div>
              )}

              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {ev.status === 'cancelled' ? (
                  <button type="button" className="btn btn-outline btn-block" disabled>
                    Sự kiện đã bị hủy
                  </button>
                ) : canAttendNow ? (
                  <button type="button" className="btn btn-primary btn-block" onClick={handleCheckin}>
                    Điểm danh sự kiện ngay
                  </button>
                ) : ev.status === 'ended' ? (
                  <button type="button" className="btn btn-outline btn-block" disabled>
                    Sự kiện đã kết thúc
                  </button>
                ) : isRegistered ? (
                  <>
                    <div className="badge badge-success" style={{ justifyContent: 'center', padding: '8px 12px' }}>
                      Bạn đã đăng ký sự kiện này
                    </div>
                    {canCancelReg && (
                      <button
                        type="button"
                        className="btn btn-danger btn-block btn-sm"
                        disabled={busy}
                        onClick={handleCancelRegister}
                      >
                        {busy ? 'Đang xử lý...' : 'Hủy đăng ký tham gia'}
                      </button>
                    )}
                  </>
                ) : isWaitlisted ? (
                  <>
                    <div className="badge badge-warning" style={{ justifyContent: 'center', padding: '8px 12px' }}>
                      Đang trong danh sách chờ{waitlistPos ? ` (vị trí #${waitlistPos})` : ''}
                    </div>
                    <div style={{ fontSize: 12.5, color: 'var(--color-text-muted)', lineHeight: 1.5 }}>
                      Bạn sẽ được tự động đôn lên khi có chỗ trống.
                    </div>
                    <button
                      type="button"
                      className="btn btn-danger btn-block btn-sm"
                      disabled={busy}
                      onClick={handleLeaveWaitlist}
                    >
                      {busy ? 'Đang xử lý...' : 'Rời khỏi danh sách chờ'}
                    </button>
                  </>
                ) : canJoinWaitlist ? (
                  <button
                    type="button"
                    className="btn btn-primary btn-block"
                    disabled={busy || Boolean(conflictEv)}
                    title={
                      conflictEv
                        ? `Trùng giờ với "${conflictEv.title}". Hủy sự kiện cũ nếu muốn đổi.`
                        : undefined
                    }
                    onClick={handleJoinWaitlist}
                  >
                    {busy
                      ? 'Đang xử lý...'
                      : conflictEv
                      ? 'Trùng lịch sự kiện'
                      : 'Tham gia danh sách chờ'}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn btn-primary btn-block"
                    disabled={busy || !ev.registration_open || isFull || isPastRegDeadline || Boolean(conflictEv)}
                    title={
                      conflictEv
                        ? `Trùng giờ với "${conflictEv.title}". Hủy sự kiện cũ nếu muốn đổi.`
                        : undefined
                    }
                    onClick={handleRegister}
                  >
                    {busy
                      ? 'Đang xử lý...'
                      : !ev.registration_open || isPastRegDeadline
                      ? 'Đã đóng đăng ký'
                      : isFull
                      ? 'Đã hết chỗ'
                      : conflictEv
                      ? 'Trùng lịch sự kiện'
                      : 'Đăng ký tham gia'}
                  </button>
                )}

                <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                  <button type="button" className="btn btn-outline btn-sm" onClick={handleDownloadIcs}>
                    Thêm vào lịch (.ics)
                  </button>
                  {googleCalUrl ? (
                    <a
                      href={googleCalUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="btn btn-outline btn-sm"
                      style={{ textAlign: 'center' }}
                    >
                      Google Calendar
                    </a>
                  ) : (
                    <button type="button" className="btn btn-outline btn-sm" disabled>
                      Google Calendar
                    </button>
                  )}
                </div>

                <button type="button" className="btn btn-outline btn-block btn-sm" onClick={handleCopyLink}>
                  Sao chép liên kết sự kiện
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>

      <div className="event-mobile-sticky-cta" aria-label="Thao tác nhanh sự kiện">
        <div className="event-mobile-sticky-meta">
          <span className="event-mobile-sticky-drl">+{ev.drl_points ?? 0} ĐRL</span>
          <span className="event-mobile-sticky-seats">
            {currentSeats}/{maxSeats} chỗ
          </span>
        </div>
        <div className="event-mobile-sticky-action">
          {ev.status === 'cancelled' ? (
            <button type="button" className="btn btn-outline btn-block" disabled>
              Đã hủy
            </button>
          ) : canAttendNow ? (
            <button type="button" className="btn btn-primary btn-block" onClick={handleCheckin}>
              Điểm danh ngay
            </button>
          ) : ev.status === 'ended' ? (
            <button type="button" className="btn btn-outline btn-block" disabled>
              Đã kết thúc
            </button>
          ) : isRegistered ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <div className="badge badge-success event-mobile-sticky-registered">
                Đã đăng ký
              </div>
              {canCancelReg && (
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  disabled={busy}
                  onClick={handleCancelRegister}
                  style={{ whiteSpace: 'nowrap' }}
                >
                  {busy ? '...' : 'Hủy đăng ký'}
                </button>
              )}
            </div>
          ) : isWaitlisted ? (
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <div className="badge badge-warning event-mobile-sticky-registered">
                Chờ #{waitlistPos || 1}
              </div>
              <button
                type="button"
                className="btn btn-danger btn-sm"
                disabled={busy}
                onClick={handleLeaveWaitlist}
                style={{ whiteSpace: 'nowrap' }}
              >
                {busy ? '...' : 'Hủy chờ'}
              </button>
            </div>
          ) : canJoinWaitlist ? (
            <button
              type="button"
              className="btn btn-primary btn-block"
              disabled={busy || Boolean(conflictEv)}
              onClick={handleJoinWaitlist}
            >
              {busy ? 'Đang xử lý...' : conflictEv ? 'Trùng lịch sự kiện' : 'Vào DS chờ'}
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-primary btn-block"
              disabled={busy || !ev.registration_open || isFull || isPastRegDeadline || Boolean(conflictEv)}
              title={
                conflictEv
                  ? `Trùng giờ với "${conflictEv.title}". Hủy sự kiện cũ nếu muốn đổi.`
                  : undefined
              }
              onClick={handleRegister}
            >
              {busy
                ? 'Đang xử lý...'
                : !ev.registration_open || isPastRegDeadline
                ? 'Đã đóng ĐK'
                : isFull
                ? 'Đã hết chỗ'
                : conflictEv
                ? 'Trùng lịch sự kiện'
                : 'Đăng ký ngay'}
            </button>
          )}
        </div>
      </div>

      <Modal
        open={notRegModalOpen}
        onClose={() => setNotRegModalOpen(false)}
        title="Chưa đăng ký sự kiện"
        maxWidth={440}
        footer={
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => setNotRegModalOpen(false)}
          >
            Đóng
          </button>
        }
      >
        <p style={{ fontSize: 14, color: 'var(--color-text-secondary)', lineHeight: 1.6 }}>
          Bạn chưa đăng ký tham gia <strong>{ev.title}</strong> nên chưa thể thực hiện điểm danh.
        </p>
      </Modal>
    </div>
  );
}
