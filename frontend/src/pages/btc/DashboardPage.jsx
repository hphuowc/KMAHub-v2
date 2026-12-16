import { useState, useEffect, useCallback, useRef } from 'react';
import { Link } from 'react-router-dom';
import { KmaApi, isAbortError } from '../../core/api.js';
import { formatEventTimeRange } from '../../core/dataStore.js';
import { useAuth } from '../../context/AuthContext.jsx';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import { useLiveSync } from '../../hooks/useLiveSync.js';
import LoadErrorState from '../../components/LoadErrorState.jsx';
import EventStatusBadge from '../../components/EventStatusBadge.jsx';

export default function DashboardPage() {
  const { user } = useAuth();
  const { toast } = useFeedback();

  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const reqSeqRef = useRef(0);

  const loadDashboard = useCallback(async (silent = false) => {
    const isSilent = silent === true;
    const reqId = ++reqSeqRef.current;
    if (!isSilent) {
      setLoading(true);
      setLoadError('');
    }
    try {
      const res = await KmaApi.get('/btc/dashboard');
      if (reqSeqRef.current !== reqId) return;
      setData(res);
      setLoadError('');
    } catch (err) {
      if (isAbortError(err) || reqSeqRef.current !== reqId) return;
      if (!isSilent) {
        const msg = err.message || 'Không thể tải dữ liệu tổng quan BTC.';
        setLoadError(msg);
        toast.error(msg);
      }
    } finally {
      if (!isSilent && reqSeqRef.current === reqId) {
        setLoading(false);
      }
    }
  }, [toast]);

  useEffect(() => {
    document.title = 'Tổng quan Ban Tổ Chức — KMA Hub';
    loadDashboard(false);
  }, [loadDashboard]);

  useLiveSync(() => loadDashboard(true));

  const events = Array.isArray(data?.events) ? data.events : [];
  const activeEvent = events.find((e) => e.status === 'ongoing') || events[0] || null;
  const orgDisplayName = String(user.userName || 'Ban Tổ Chức').replace(/\s*[—–]\s*/g, ' · ');

  return (
    <>
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'flex-start',
          marginBottom: 24,
          flexWrap: 'wrap',
          gap: 12,
        }}
      >
        <h1
          style={{
            fontSize: 'clamp(20px, 5vw, 26px)',
            fontWeight: 800,
            lineHeight: 1.25,
            color: 'var(--color-text-primary)',
            margin: 0,
          }}
        >
          Xin chào, {orgDisplayName}
        </h1>
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          <Link to="/btc/attendance?tab=makeups" className="btn btn-outline btn-sm">
            Duyệt điểm danh bù ({loading ? '—' : (data?.pending_makeups ?? 0).toLocaleString('vi-VN')})
          </Link>
          <Link to="/btc/event-create" className="btn btn-primary btn-sm">
            + Tạo sự kiện mới
          </Link>
        </div>
      </div>

      {loadError && !data && !loading && (
        <LoadErrorState
          variant="notice"
          title="Không thể tải dữ liệu tổng quan Ban Tổ Chức"
          message={loadError}
          onRetry={loadDashboard}
        />
      )}

      <div className="grid grid-cols-4 gap-6" style={{ marginBottom: 28 }}>
        <div className="stat-card">
          <div className="stat-label">Sự kiện đang quản lý</div>
          <div className="stat-value">
            {loading ? '—' : (data?.total_events ?? 0).toLocaleString('vi-VN')}
          </div>
        </div>
        <div className="stat-card">
          <div className="stat-label">Đang diễn ra / Sắp tới</div>
          <div className="stat-value text-primary">
            {loading
              ? '—'
              : `${(data?.ongoing_events ?? 0).toLocaleString('vi-VN')} / ${(data?.upcoming_events ?? 0).toLocaleString('vi-VN')}`}
          </div>
        </div>
        <div className="stat-card">
          <div className="stat-label">Tổng lượt đăng ký</div>
          <div className="stat-value">
            {loading ? '—' : (data?.total_registrants ?? 0).toLocaleString('vi-VN')}
          </div>
        </div>
        <div className="stat-card">
          <div className="stat-label">Đã hoàn tất điểm danh</div>
          <div className="stat-value" style={{ color: 'var(--color-success)' }}>
            {loading ? '—' : (data?.valid_attendances ?? 0).toLocaleString('vi-VN')}
          </div>
        </div>
      </div>

      <div
        className="split-main-aside"
        style={!activeEvent ? { gridTemplateColumns: '1fr' } : undefined}
      >
        <div className="card">
          <div className="card-header" style={{ flexWrap: 'wrap', gap: 8 }}>
            <h3 style={{ fontSize: 16, margin: 0 }}>Lịch trình điều hành sự kiện</h3>
            <Link to="/btc/events" className="action-link" style={{ fontSize: 13 }}>
              Quản lý tất cả →
            </Link>
          </div>
          {loading ? (
            <div className="kma-table-empty">Đang tải dữ liệu sự kiện...</div>
          ) : loadError && events.length === 0 ? (
            <LoadErrorState message={loadError} onRetry={loadDashboard} />
          ) : events.length === 0 ? (
            <div className="kma-table-empty">
              <div style={{ marginBottom: 12 }}>
                Đơn vị chưa có sự kiện nào. Tạo sự kiện đầu tiên để mở đăng ký và điểm danh.
              </div>
              <Link to="/btc/event-create" className="btn btn-primary btn-sm">
                + Tạo sự kiện mới
              </Link>
            </div>
          ) : (
            <>
              <div className="table-wrapper kma-desktop-table" style={{ border: 'none', borderRadius: 0 }}>
                <table>
                  <thead>
                    <tr>
                      <th>Sự kiện</th>
                      <th>Đăng ký</th>
                      <th>Trạng thái</th>
                      <th style={{ textAlign: 'right' }}>Điều hành</th>
                    </tr>
                  </thead>
                  <tbody>
                    {events.slice(0, 6).map((ev) => (
                      <tr key={ev.id}>
                        <td>
                          <div style={{ fontWeight: 700 }}>{ev.title}</div>
                          <div style={{ fontSize: 12.5, color: 'var(--color-text-muted)' }}>
                            {formatEventTimeRange(ev.start_time, ev.end_time)} | {ev.location_name}
                          </div>
                        </td>
                        <td>
                          <strong>{ev.current_seats ?? 0}</strong> / {ev.max_seats ?? 0}
                        </td>
                        <td>
                          <EventStatusBadge
                            status={ev.status}
                            moderationStatus={ev.moderation_status}
                            showLocked
                            lockedLabel="Admin khóa"
                          />
                        </td>
                        <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                          <Link
                            to={`/btc/attendance?eventId=${encodeURIComponent(ev.id)}`}
                            className="btn btn-outline btn-sm"
                          >
                            Điểm danh
                          </Link>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="kma-mobile-card-list">
                {events.slice(0, 6).map((ev) => (
                  <article key={ev.id} className="kma-mobile-card">
                    <div className="kma-mobile-card-head">
                      <div className="kma-mobile-card-title">{ev.title}</div>
                      <EventStatusBadge
                        status={ev.status}
                        moderationStatus={ev.moderation_status}
                        showLocked
                        lockedLabel="Admin khóa"
                      />
                    </div>
                    <div className="kma-mobile-card-meta">
                      <div>{formatEventTimeRange(ev.start_time, ev.end_time)}</div>
                      <div>{ev.location_name || 'Học viện KMA'}</div>
                      <div>
                        Đăng ký: <strong>{ev.current_seats ?? 0}</strong> / {ev.max_seats ?? 0} SV
                      </div>
                    </div>
                    <div className="kma-mobile-card-actions">
                      <Link
                        to={`/btc/attendance?eventId=${encodeURIComponent(ev.id)}`}
                        className="btn btn-outline btn-sm"
                      >
                        Điểm danh
                      </Link>
                    </div>
                  </article>
                ))}
              </div>
            </>
          )}
        </div>

        {activeEvent && (
          <div className="card">
            <div className="card-header">
              <h3 style={{ fontSize: 16, margin: 0 }}>
                {activeEvent.status === 'ongoing' ? 'Sự kiện đang diễn ra' : 'Sự kiện gần nhất'}
              </h3>
            </div>
            <div className="card-body">
              <div
                style={{
                  background: 'var(--color-bg-muted)',
                  border: '1px solid var(--color-border)',
                  borderRadius: 'var(--radius-md)',
                  marginBottom: 14,
                  padding: '12px 14px',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                }}
              >
                <div style={{ fontSize: 13, fontWeight: 600, color: 'var(--color-text-secondary)' }}>
                  {activeEvent.location_name}
                </div>
                <span className="badge badge-warning">+{activeEvent.drl_points ?? 0} ĐRL</span>
              </div>
              <h4 style={{ fontSize: 15.5, marginBottom: 6 }}>{activeEvent.title}</h4>
              <div style={{ fontSize: 13, color: 'var(--color-text-muted)', marginBottom: 14 }}>
                {formatEventTimeRange(activeEvent.start_time, activeEvent.end_time)} |{' '}
                {activeEvent.current_seats ?? 0}/{activeEvent.max_seats ?? 0} SV đăng ký
              </div>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                <Link
                  to={`/btc/attendance?eventId=${encodeURIComponent(activeEvent.id)}`}
                  className="btn btn-primary btn-block btn-sm"
                >
                  Quản lý phiên điểm danh
                </Link>
                <Link to="/btc/reports" className="btn btn-outline btn-block btn-sm">
                  Xem thống kê &amp; ĐRL
                </Link>
              </div>
            </div>
          </div>
        )}
      </div>
    </>
  );
}
