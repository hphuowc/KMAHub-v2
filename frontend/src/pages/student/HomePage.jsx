import { useState, useEffect, useMemo, useCallback } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { KmaApi } from '../../core/api.js';
import {
  formatEventTimeRange,
  getEventHeaderClass,
  resolvePublicBannerSrc,
  deriveSemester,
} from '../../core/dataStore.js';
import {
  subscribeEventsChanged,
  isManualPhaseActive,
  canCancelRegistration,
} from '../../core/listUtils.js';
import { useAuth } from '../../context/AuthContext.jsx';
import { useNotifications } from '../../context/NotificationContext.jsx';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import Modal from '../../components/Modal.jsx';

export default function HomePage() {
  const { user } = useAuth();
  const { refreshNotifications } = useNotifications();
  const { toast, confirm } = useFeedback();
  const navigate = useNavigate();

  const [events, setEvents] = useState([]);
  const [categories, setCategories] = useState([]);
  const [summaryItems, setSummaryItems] = useState([]);
  const [semesterBounds, setSemesterBounds] = useState({ hk1Start: 8, hk1End: 12 });
  const [homeBannerUrl, setHomeBannerUrl] = useState('');
  const [homeBannerMode, setHomeBannerMode] = useState('overlay');
  const [loading, setLoading] = useState(true);
  const [busyEventIds, setBusyEventIds] = useState(() => new Set());
  const [activeCategory, setActiveCategory] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [searchTerm, setSearchTerm] = useState('');
  const [modalEventTitle, setModalEventTitle] = useState('');
  const [modalOpen, setModalOpen] = useState(false);

  const loadData = useCallback(async (silent = false) => {
    if (!silent) setLoading(true);
    try {
      const [evRes, catRes, summaryRes] = await Promise.all([
        KmaApi.get('/events'),
        KmaApi.get('/events/meta/catalog').catch(() => null),
        KmaApi.get('/attendance/my-summary').catch(() => null),
      ]);
      if (Array.isArray(evRes)) {
        setEvents(evRes);
      }
      if (Array.isArray(summaryRes)) {
        setSummaryItems(summaryRes);
      }
      if (catRes) {
        if (Array.isArray(catRes.categories)) {
          setCategories(catRes.categories);
        }
        if (catRes.hk1_start_month && catRes.hk1_end_month) {
          setSemesterBounds({
            hk1Start: Number(catRes.hk1_start_month),
            hk1End: Number(catRes.hk1_end_month),
          });
        }
        setHomeBannerUrl(catRes.home_banner_url || '');
        setHomeBannerMode(catRes.home_banner_mode || 'overlay');
      }
    } catch (err) {
      if (!silent) {
        toast.error(err.message || 'Không thể tải danh sách sự kiện từ máy chủ.');
      }
    } finally {
      if (!silent) setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    document.title = 'Trang chủ — KMA Hub';
    loadData(false);
    return subscribeEventsChanged(() => loadData(true));
  }, [loadData]);

  const filterTabs = useMemo(() => {
    const base = [{ key: 'all', label: 'Tất cả danh mục' }];
    const seen = new Set(['all']);
    categories.forEach((c) => {
      const idKey = String(c.id);
      if (!seen.has(idKey)) {
        seen.add(idKey);
        base.push({ key: idKey, label: c.name });
      }
    });
    return base;
  }, [categories]);

  const statusCounts = useMemo(
    () => ({
      all: events.length,
      ongoing: events.filter((e) => e.status === 'ongoing').length,
      upcoming: events.filter((e) => e.status === 'upcoming').length,
      ended: events.filter((e) => e.status === 'ended').length,
    }),
    [events]
  );

  const visibleEvents = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return events.filter((ev) => {
      const catOk = activeCategory === 'all' || String(ev.category_id) === activeCategory;
      const statusOk = statusFilter === 'all' || ev.status === statusFilter;
      const searchOk =
        !q ||
        (ev.title || '').toLowerCase().includes(q) ||
        (ev.location_name || '').toLowerCase().includes(q);
      return catOk && statusOk && searchOk;
    });
  }, [events, activeCategory, statusFilter, searchTerm]);

  const drlSnapshot = useMemo(() => {
    const currentSem = deriveSemester(
      new Date().toISOString(),
      semesterBounds.hk1Start,
      semesterBounds.hk1End
    );
    let semDrl = 0;
    let semCompleted = 0;
    let totalDrl = 0;
    summaryItems.forEach((item) => {
      const earned = Number(item.earned_drl) || 0;
      totalDrl += earned;
      const itemSem = deriveSemester(
        item.start_time,
        semesterBounds.hk1Start,
        semesterBounds.hk1End
      );
      if (itemSem === currentSem) {
        semDrl += earned;
        if (earned > 0 || item.status === 'completed') {
          semCompleted += 1;
        }
      }
    });
    return { currentSem, semDrl, semCompleted, totalDrl };
  }, [summaryItems, semesterBounds]);

  const upcomingRegistered = useMemo(() => {
    return events
      .filter((ev) => ev.is_registered && ev.status !== 'ended')
      .slice(0, 3);
  }, [events]);

  const handleStudentCheckin = (ev) => {
    if (ev.is_registered) {
      navigate(`/student/attendance?event_id=${encodeURIComponent(ev.id)}`);
    } else {
      setModalEventTitle(ev.title);
      setModalOpen(true);
    }
  };

  const handleStudentRegister = async (ev) => {
    if (busyEventIds.has(ev.id)) return;
    setBusyEventIds((prev) => new Set(prev).add(ev.id));
    try {
      const res = await KmaApi.post(`/events/${encodeURIComponent(ev.id)}/register`);
      const nextSeats = res?.data?.current_seats;
      setEvents((prev) =>
        prev.map((item) =>
          item.id === ev.id
            ? {
                ...item,
                is_registered: true,
                current_seats: typeof nextSeats === 'number' ? nextSeats : (item.current_seats ?? 0) + 1,
              }
            : item
        )
      );
      toast.success(res?.message || `Đăng ký tham gia "${ev.title}" thành công!`);
      refreshNotifications();
    } catch (err) {
      toast.error(err.message || 'Không thể đăng ký sự kiện.');
    } finally {
      setBusyEventIds((prev) => {
        const next = new Set(prev);
        next.delete(ev.id);
        return next;
      });
    }
  };

  const handleCancelRegister = async (ev) => {
    if (busyEventIds.has(ev.id)) return;
    const ok = await confirm({
      title: 'Hủy đăng ký sự kiện',
      message: `Bạn có chắc muốn hủy đăng ký tham gia "${ev.title}"?`,
      confirmText: 'Xác nhận hủy đăng ký',
      cancelText: 'Đóng',
      danger: true,
    });
    if (!ok) return;

    setBusyEventIds((prev) => new Set(prev).add(ev.id));
    try {
      const res = await KmaApi.del(`/events/${encodeURIComponent(ev.id)}/register`);
      const nextSeats = res?.data?.current_seats;
      setEvents((prev) =>
        prev.map((item) =>
          item.id === ev.id
            ? {
                ...item,
                is_registered: false,
                current_seats:
                  typeof nextSeats === 'number' ? nextSeats : Math.max(0, (item.current_seats ?? 0) - 1),
              }
            : item
        )
      );
      toast.info(res?.message || `Đã hủy đăng ký "${ev.title}".`);
    } catch (err) {
      toast.error(err.message || 'Không thể hủy đăng ký sự kiện.');
    } finally {
      setBusyEventIds((prev) => {
        const next = new Set(prev);
        next.delete(ev.id);
        return next;
      });
    }
  };

  const renderStatusBadge = (ev) => {
    if (ev.status === 'ongoing') {
      return (
        <span className="badge badge-success" style={{ fontWeight: 700 }}>
          Đang diễn ra
        </span>
      );
    }
    if (ev.status === 'ended') {
      return (
        <span className="badge badge-neutral" style={{ fontWeight: 700 }}>
          Đã kết thúc
        </span>
      );
    }
    return (
      <span
        className="badge badge-neutral"
        style={{ background: '#FFFFFF', color: 'var(--color-primary)', fontWeight: 700 }}
      >
        Sắp diễn ra
      </span>
    );
  };

  const safeHomeBanner = resolvePublicBannerSrc(homeBannerUrl);
  const heroContent = (
    <div className="student-hero-content">
      <div className="student-hero-copy">
        <div className="student-hero-headline">Học viện Kỹ thuật Mật mã</div>
        <h1 className="student-hero-title">Sự kiện &amp; Điểm danh sinh viên</h1>
        <div className="student-hero-desc">
          Đăng ký tham gia hoạt động, điểm danh tại hội trường và theo dõi điểm rèn luyện theo học kỳ.
        </div>
      </div>
      <div className="hero-actions">
        <Link to="/student/attendance" className="btn btn-hero-light">
          Vào điểm danh
        </Link>
        <Link to="/student/my-events" className="btn btn-hero-ghost">
          Sự kiện của tôi
        </Link>
      </div>
    </div>
  );

  return (
    <>
      {safeHomeBanner && homeBannerMode === 'image_only' ? (
        <div className="student-hero student-hero-image-only">
          <img src={safeHomeBanner} alt="Banner KMA Hub" />
        </div>
      ) : safeHomeBanner ? (
        <div
          className="student-hero student-hero-with-image"
          style={{ backgroundImage: `url("${safeHomeBanner}")` }}
        >
          {heroContent}
        </div>
      ) : (
        <div className="student-hero">{heroContent}</div>
      )}

      <div className="split-main-aside" style={{ marginBottom: 32 }}>
        <div>
          <div id="featured-events" className="section-title-wrap">
            <h2 className="section-title" style={{ margin: 0 }}>Danh sách sự kiện</h2>

            <div className="search-bar" style={{ minWidth: 0, flex: '1 1 240px', maxWidth: 320 }}>
              <span className="search-icon" aria-hidden="true">
                <svg
                  width="16"
                  height="16"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <circle cx="11" cy="11" r="8" />
                  <line x1="21" y1="21" x2="16.65" y2="16.65" />
                </svg>
              </span>
              <input
                type="text"
                id="eventSearch"
                placeholder="Tìm kiếm sự kiện, địa điểm"
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
              />
            </div>
          </div>

          <div className="kma-status-tabs" id="eventStatusTabs" role="tablist" aria-label="Trạng thái sự kiện">
            {[
              { key: 'all', label: 'Tất cả', count: statusCounts.all },
              { key: 'ongoing', label: 'Đang diễn ra', count: statusCounts.ongoing },
              { key: 'upcoming', label: 'Sắp diễn ra', count: statusCounts.upcoming },
              { key: 'ended', label: 'Đã kết thúc', count: statusCounts.ended },
            ].map((st) => (
              <button
                key={st.key}
                type="button"
                role="tab"
                aria-selected={statusFilter === st.key}
                className={`kma-status-tab${statusFilter === st.key ? ' active' : ''}`}
                onClick={() => setStatusFilter(st.key)}
              >
                {st.label}
                <span className="kma-status-tab-count">{st.count}</span>
              </button>
            ))}
          </div>

          <div className="filter-scroll filter-tabs" id="eventFilterTabs">
            {filterTabs.map((tab) => (
              <button
                key={tab.key}
                type="button"
                className={`filter-tab${activeCategory === tab.key ? ' active' : ''}`}
                onClick={() => setActiveCategory(tab.key)}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {loading ? (
            <div className="card">
              <div className="card-body" style={{ textAlign: 'center', padding: 40, color: 'var(--color-text-muted)' }}>
                Đang tải danh sách sự kiện từ hệ thống...
              </div>
            </div>
          ) : visibleEvents.length === 0 ? (
            <div className="card">
              <div className="card-body" style={{ textAlign: 'center', padding: 40, color: 'var(--color-text-muted)' }}>
                {events.length === 0
                  ? 'Hiện chưa có sự kiện nào đang mở đăng ký.'
                  : 'Không tìm thấy sự kiện nào khớp với bộ lọc hiện tại.'}
              </div>
            </div>
          ) : (
            <div className="student-events-grid" id="eventsGrid">
          {visibleEvents.map((ev) => {
            const isRegistered = Boolean(ev.is_registered);
            const busy = busyEventIds.has(ev.id);
            const safeBanner = resolvePublicBannerSrc(ev.banner_url);

            return (
              <div key={ev.id} className="event-card card-hover" data-category={ev.category_slug}>
                <div
                  className={`custom-card-header ${getEventHeaderClass(ev)}`}
                  style={
                    safeBanner
                      ? {
                          backgroundImage: `linear-gradient(180deg, rgba(24,24,27,0.45), rgba(122,20,24,0.75)), url("${safeBanner}")`,
                          backgroundSize: 'cover',
                          backgroundPosition: 'center',
                        }
                      : undefined
                  }
                >
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 8 }}>
                    {renderStatusBadge(ev)}
                    <span
                      className="badge"
                      style={{
                        background: '#FEF3C7',
                        color: '#92400E',
                        fontWeight: 700,
                      }}
                    >
                      +{ev.drl_points ?? 0} ĐRL
                    </span>
                  </div>
                </div>

                <div className="event-card-body">
                  <Link
                    to={`/student/events/${encodeURIComponent(ev.id)}`}
                    style={{ textDecoration: 'none', color: 'inherit' }}
                  >
                    <h3 className="event-card-title">{ev.title}</h3>
                  </Link>
                  <div className="event-card-meta">
                    <svg
                      width="14"
                      height="14"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <rect x="3" y="4" width="18" height="18" rx="2" ry="2" />
                      <line x1="16" y1="2" x2="16" y2="6" />
                      <line x1="8" y1="2" x2="8" y2="6" />
                      <line x1="3" y1="10" x2="21" y2="10" />
                    </svg>
                    <span>{formatEventTimeRange(ev.start_time, ev.end_time)}</span>
                  </div>
                  <div className="event-card-meta">
                    <svg
                      width="14"
                      height="14"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M21 10c0 7-9 13-9 13s-9-6-9-13a9 9 0 0 1 18 0z" />
                      <circle cx="12" cy="10" r="3" />
                    </svg>
                    <span>{ev.location_name || 'Học viện KMA'}</span>
                  </div>
                  <div className="event-card-meta">
                    <svg
                      width="14"
                      height="14"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
                      <circle cx="9" cy="7" r="4" />
                    </svg>
                    <span>
                      {ev.current_seats ?? 0} / {ev.max_seats ?? 0} đã đăng ký
                    </span>
                  </div>
                </div>

                <div
                  className="event-card-footer"
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: 8,
                    padding: '12px 16px',
                  }}
                >
                  <Link
                    to={`/student/events/${encodeURIComponent(ev.id)}`}
                    className="btn btn-outline btn-sm"
                    style={{ whiteSpace: 'nowrap' }}
                  >
                    Chi tiết
                  </Link>

                  <div style={{ display: 'flex', gap: 6 }}>
                    {ev.status === 'ongoing' || (isManualPhaseActive(ev) && isRegistered) ? (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        onClick={() => handleStudentCheckin(ev)}
                      >
                        Điểm danh ngay
                      </button>
                    ) : ev.status === 'ended' ? (
                      <span className="badge badge-neutral">Đã kết thúc</span>
                    ) : isRegistered ? (
                      canCancelRegistration(ev) ? (
                        <button
                          type="button"
                          className="btn btn-danger btn-sm"
                          disabled={busy}
                          onClick={() => handleCancelRegister(ev)}
                        >
                          {busy ? 'Đang xử lý...' : 'Hủy đăng ký'}
                        </button>
                      ) : (
                        <span className="badge badge-success">Đã đăng ký</span>
                      )
                    ) : (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={busy || !ev.registration_open}
                        onClick={() => handleStudentRegister(ev)}
                      >
                        {busy ? 'Đang xử lý...' : !ev.registration_open ? 'Đã đóng ĐK' : 'Đăng ký'}
                      </button>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
        </div>

        <aside className="student-home-aside" aria-label="Tóm tắt cá nhân">
          <div className="card">
            <div className="card-header">
              <h3 style={{ fontSize: 15, margin: 0 }}>Điểm rèn luyện kỳ này</h3>
              <span className="badge badge-neutral">{drlSnapshot.currentSem}</span>
            </div>
            <div className="card-body">
              <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', marginBottom: 10 }}>
                <div style={{ fontSize: 30, fontWeight: 700, color: 'var(--color-primary)', lineHeight: 1.1 }}>
                  +{drlSnapshot.semDrl}
                  <span style={{ fontSize: 13.5, fontWeight: 600, color: 'var(--color-text-muted)', marginLeft: 4 }}>
                    ĐRL
                  </span>
                </div>
                <span style={{ fontSize: 12.5, color: 'var(--color-text-muted)' }}>
                  Tổng tích lũy: <strong>+{drlSnapshot.totalDrl}</strong>
                </span>
              </div>
              <div style={{ fontSize: 13, color: 'var(--color-text-secondary)', marginBottom: 14 }}>
                Hoàn thành <strong>{drlSnapshot.semCompleted}</strong> sự kiện trong {drlSnapshot.currentSem}.
              </div>
              <Link to="/student/history" className="btn btn-outline btn-block btn-sm">
                Xem lịch sử điểm rèn luyện
              </Link>
            </div>
          </div>

          <div className="card">
            <div className="card-header">
              <h3 style={{ fontSize: 15, margin: 0 }}>Lịch của bạn sắp tới</h3>
              <Link to="/student/my-events" className="action-link" style={{ fontSize: 12.5 }}>
                Tất cả →
              </Link>
            </div>
            <div className="card-body">
              {upcomingRegistered.length === 0 ? (
                <div style={{ fontSize: 13, color: 'var(--color-text-muted)', lineHeight: 1.55 }}>
                  Bạn chưa đăng ký sự kiện nào sắp diễn ra. Chọn sự kiện ở danh sách bên trái để tham gia.
                </div>
              ) : (
                <div>
                  {upcomingRegistered.map((ev) => {
                    const canAttend = ev.status === 'ongoing' || isManualPhaseActive(ev);
                    return (
                      <div key={ev.id} className="student-aside-event-item">
                        <Link
                          to={`/student/events/${encodeURIComponent(ev.id)}`}
                          style={{ fontWeight: 600, fontSize: 13.5, color: 'var(--color-text-primary)', lineHeight: 1.35 }}
                        >
                          {ev.title}
                        </Link>
                        <div style={{ fontSize: 12.5, color: 'var(--color-text-muted)' }}>
                          {formatEventTimeRange(ev.start_time, ev.end_time)}
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginTop: 2 }}>
                          <span className="badge badge-warning">+{ev.drl_points ?? 0} ĐRL</span>
                          {canAttend ? (
                            <button
                              type="button"
                              className="btn btn-primary btn-sm"
                              onClick={() => handleStudentCheckin(ev)}
                            >
                              Điểm danh
                            </button>
                          ) : (
                            <Link
                              to={`/student/events/${encodeURIComponent(ev.id)}`}
                              className="action-link"
                              style={{ fontSize: 12.5 }}
                            >
                              Chi tiết
                            </Link>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          <div className="card">
            <div className="card-header">
              <h3 style={{ fontSize: 15, margin: 0 }}>Hồ sơ &amp; Lối tắt</h3>
            </div>
            <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 8,
                  padding: '8px 10px',
                  borderRadius: 'var(--radius-md)',
                  background: 'var(--color-bg-muted)',
                  border: '1px solid var(--color-border)',
                  fontSize: 12.5,
                }}
              >
                <span style={{ color: 'var(--color-text-secondary)' }}>Ảnh khuôn mặt</span>
                <span className={`badge ${user.hasFaceProfile ? 'badge-success' : 'badge-warning'}`}>
                  {user.hasFaceProfile ? 'Đã xác minh' : 'Chưa cập nhật'}
                </span>
              </div>
              <Link to="/student/makeup" className="btn btn-outline btn-block btn-sm">
                Gửi đơn điểm danh bù
              </Link>
              <Link to="/student/account" className="btn btn-outline btn-block btn-sm">
                Thông tin tài khoản
              </Link>
            </div>
          </div>
        </aside>
      </div>

      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title="Chưa đăng ký sự kiện"
        maxWidth={440}
        footer={
          <button type="button" className="btn btn-primary btn-sm" onClick={() => setModalOpen(false)}>
            Đã hiểu
          </button>
        }
      >
        <p style={{ fontSize: 14, color: 'var(--color-text-secondary)', lineHeight: 1.6 }}>
          Bạn chưa có tên trong danh sách đăng ký của <strong>{modalEventTitle}</strong>. Vui lòng
          đăng ký tham gia trước khi thực hiện điểm danh.
        </p>
      </Modal>
    </>
  );
}
