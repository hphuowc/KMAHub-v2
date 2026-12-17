import { useState, useEffect, useCallback, useRef } from 'react';
import { Link, useParams, useNavigate } from 'react-router-dom';
import { KmaApi, isAbortError } from '../../core/api.js';
import { normalizeVietnamIso } from '../../core/config.js';
import {
  formatEventTimeRange,
  formatEventDateLabel,
  formatTimeOnly,
  isSameCalendarDay,
  resolvePublicBannerSrc,
} from '../../core/dataStore.js';
import { downloadEventIcs, buildGoogleCalendarUrl } from '../../core/calendarUtils.js';
import { copyTextToClipboard } from '../../core/listUtils.js';
import { useAuth, getHomePathForRole } from '../../context/AuthContext.jsx';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import EventStatusBadge from '../../components/EventStatusBadge.jsx';

export default function PublicEventPreviewPage() {
  const { eventId } = useParams();
  const navigate = useNavigate();
  const { user, bootstrapping } = useAuth();
  const { toast } = useFeedback();

  const [ev, setEv] = useState(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState('');
  const reqSeqRef = useRef(0);
  const abortRef = useRef(null);

  const loadPublicEvent = useCallback(async () => {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    const seqId = ++reqSeqRef.current;
    if (!eventId) {
      setErrorMsg('Không xác định được mã sự kiện.');
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    abortRef.current = controller;
    setLoading(true);
    setErrorMsg('');
    try {
      const data = await KmaApi.get(`/events/public/${encodeURIComponent(eventId)}`, {
        signal: controller.signal,
        skipAuthEvents: true,
        skipRefreshRetry: true,
      });
      if (reqSeqRef.current !== seqId) return;
      setEv(data);
    } catch (err) {
      if (isAbortError(err) || reqSeqRef.current !== seqId) return;
      setEv(null);
      setErrorMsg(err.message || 'Không tìm thấy sự kiện công khai hoặc sự kiện đã bị khóa.');
    } finally {
      if (reqSeqRef.current === seqId) {
        setLoading(false);
      }
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
    }
  }, [eventId]);

  useEffect(() => {
    loadPublicEvent();
    return () => {
      if (abortRef.current) {
        abortRef.current.abort();
        abortRef.current = null;
      }
    };
  }, [loadPublicEvent]);

  useEffect(() => {
    if (ev?.title) {
      document.title = `${ev.title} — KMA Hub`;
    } else {
      document.title = 'Thông tin sự kiện — KMA Hub';
    }
  }, [ev?.title]);

  const handleDownloadIcs = () => {
    if (!ev) return;
    if (downloadEventIcs(ev)) {
      toast.success('Đã tải tệp lịch (.ics) cho sự kiện.');
    } else {
      toast.error('Sự kiện chưa có thông tin thời gian hợp lệ để xuất lịch.');
    }
  };

  const handleCopyShareLink = async () => {
    const shareUrl = `${window.location.origin}/events/${encodeURIComponent(ev?.id || eventId || '')}`;
    const ok = await copyTextToClipboard(shareUrl);
    if (ok) {
      toast.success('Đã sao chép liên kết chia sẻ sự kiện.');
    } else {
      toast.error('Không thể sao chép liên kết trên trình duyệt này.');
    }
  };

  const handlePrimaryCta = () => {
    const targetStudentPath = `/student/events/${encodeURIComponent(ev?.id || eventId || '')}`;
    if (user.isAuthenticated) {
      if (user.role === 'student') {
        navigate(targetStudentPath);
      } else {
        navigate(getHomePathForRole(user.role));
      }
      return;
    }
    navigate('/login', { state: { from: targetStudentPath } });
  };

  const topBar = (
    <header
      style={{
        background: 'var(--color-bg-card)',
        borderBottom: '1px solid var(--color-border)',
        padding: '12px 20px',
        position: 'sticky',
        top: 0,
        zIndex: 30,
      }}
    >
      <div
        style={{
          maxWidth: 1080,
          margin: '0 auto',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          flexWrap: 'wrap',
        }}
      >
        <Link
          to={user.isAuthenticated ? getHomePathForRole(user.role) : '/login'}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            gap: 10,
            textDecoration: 'none',
            color: 'var(--color-text-primary)',
          }}
        >
          <img
            src="/images/kma-logo.webp"
            alt="Logo KMA"
            style={{ width: 32, height: 32, borderRadius: 8, objectFit: 'contain' }}
          />
          <div>
            <div style={{ fontWeight: 800, fontSize: 15, lineHeight: 1.2 }}>KMA Hub</div>
            <div style={{ fontSize: 11.5, color: 'var(--color-text-muted)' }}>
              Cổng sự kiện sinh viên Học viện Kỹ thuật Mật mã
            </div>
          </div>
        </Link>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          {!bootstrapping && user.isAuthenticated ? (
            <Link
              to={
                user.role === 'student'
                  ? `/student/events/${encodeURIComponent(ev?.id || eventId || '')}`
                  : getHomePathForRole(user.role)
              }
              className="btn btn-primary btn-sm"
            >
              {user.role === 'student' ? 'Mở trong cổng Sinh viên' : 'Vào hệ thống'}
            </Link>
          ) : (
            <button type="button" className="btn btn-primary btn-sm" onClick={handlePrimaryCta}>
              Đăng nhập KMA Hub
            </button>
          )}
        </div>
      </div>
    </header>
  );

  if (loading) {
    return (
      <div style={{ minHeight: '100vh', background: 'var(--color-bg-page)' }}>
        {topBar}
        <main style={{ maxWidth: 1040, margin: '28px auto', padding: '0 16px' }}>
          <div className="card">
            <div className="card-body" style={{ textAlign: 'center', padding: 48, color: 'var(--color-text-muted)' }}>
              Đang tải thông tin sự kiện...
            </div>
          </div>
        </main>
      </div>
    );
  }

  if (errorMsg || !ev) {
    return (
      <div style={{ minHeight: '100vh', background: 'var(--color-bg-page)' }}>
        {topBar}
        <main style={{ maxWidth: 680, margin: '48px auto', padding: '0 16px' }}>
          <div className="card">
            <div className="card-body" style={{ textAlign: 'center', padding: 40 }}>
              <h2 style={{ marginBottom: 8 }}>Không thể hiển thị sự kiện</h2>
              <p style={{ color: 'var(--color-text-muted)', marginBottom: 20 }}>{errorMsg}</p>
              <button type="button" className="btn btn-primary btn-sm" onClick={handlePrimaryCta}>
                {user.isAuthenticated ? 'Quay về trang chủ' : 'Đăng nhập KMA Hub'}
              </button>
            </div>
          </div>
        </main>
      </div>
    );
  }

  const effectiveStatus = ev.effective_status || ev.status || 'upcoming';
  const currentSeats = Number(ev.current_seats) || 0;
  const maxSeats = Number(ev.max_seats) || 0;
  const isFull = maxSeats > 0 && currentSeats >= maxSeats;
  const isRegOpen = ev.registration_open !== false;
  const regDeadlineMs = ev.registration_deadline
    ? new Date(normalizeVietnamIso(ev.registration_deadline)).getTime()
    : Number.NaN;
  const isPastRegDeadline =
    Boolean(ev.registration_deadline) && !Number.isNaN(regDeadlineMs) && Date.now() > regDeadlineMs;
  const canRegisterNow = isRegOpen && !isPastRegDeadline;
  const pct = maxSeats > 0 ? Math.min(100, Math.round((currentSeats / maxSeats) * 1000) / 10) : 0;
  const paragraphs = String(ev.description || '')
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
  const googleCalUrl = buildGoogleCalendarUrl(ev);
  const isKiosk = (ev.attendance_mode || 'kiosk_qr') === 'kiosk_qr';

  return (
    <div style={{ minHeight: '100vh', background: 'var(--color-bg-page)', paddingBottom: 48 }}>
      {topBar}
      <main style={{ maxWidth: 1080, margin: '24px auto 0', padding: '0 16px' }}>
        <div className="event-detail-page" style={{ width: '100%' }}>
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
                <EventStatusBadge status={effectiveStatus} />
                <span className="badge" style={{ background: '#FEF3C7', color: '#92400E', fontWeight: 700 }}>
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
                    <div style={{ fontSize: 12.5, color: 'var(--color-text-secondary)' }}>{secondaryDateLine}</div>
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
                            <div style={{ fontSize: 13, color: 'var(--color-text-muted)' }}>{a.description}</div>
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
                  <h3 style={{ fontSize: 17, marginBottom: 14 }}>Tham gia sự kiện</h3>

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
                  <div className="progress-bar" style={{ marginBottom: 16 }}>
                    <div className="progress-fill" style={{ width: `${pct}%` }} />
                  </div>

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
                  </div>

                  <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                    {effectiveStatus === 'cancelled' ? (
                      <button type="button" className="btn btn-outline btn-block" disabled>
                        Sự kiện đã bị hủy
                      </button>
                    ) : effectiveStatus === 'ended' ? (
                      <button type="button" className="btn btn-outline btn-block" disabled>
                        Sự kiện đã kết thúc
                      </button>
                    ) : !canRegisterNow && effectiveStatus === 'upcoming' ? (
                      <button type="button" className="btn btn-outline btn-block" onClick={handlePrimaryCta}>
                        {user.isAuthenticated
                          ? 'Đã đóng đăng ký — Xem chi tiết'
                          : 'Đã đóng đăng ký — Đăng nhập để xem'}
                      </button>
                    ) : isFull && effectiveStatus === 'upcoming' && canRegisterNow ? (
                      <button type="button" className="btn btn-primary btn-block" onClick={handlePrimaryCta}>
                        {user.isAuthenticated
                          ? user.role === 'student'
                            ? 'Vào danh sách chờ trong cổng Sinh viên'
                            : 'Mở trang quản trị'
                          : 'Đăng nhập để vào danh sách chờ'}
                      </button>
                    ) : (
                      <button type="button" className="btn btn-primary btn-block" onClick={handlePrimaryCta}>
                        {user.isAuthenticated
                          ? user.role === 'student'
                            ? effectiveStatus === 'ongoing'
                              ? 'Mở cổng Sinh viên để điểm danh'
                              : 'Xem & Đăng ký trong cổng Sinh viên'
                            : 'Mở trang quản trị'
                          : effectiveStatus === 'ongoing'
                          ? 'Đăng nhập để điểm danh sự kiện'
                          : 'Đăng nhập để đăng ký tham gia'}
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

                    <button type="button" className="btn btn-ghost btn-block btn-sm" onClick={handleCopyShareLink}>
                      Sao chép liên kết chia sẻ
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </main>
    </div>
  );
}
