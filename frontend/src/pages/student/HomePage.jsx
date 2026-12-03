import { useState, useEffect, useMemo, useCallback } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { KmaApi } from '../../core/api.js';
import { formatEventTimeRange, getEventHeaderClass, getSafeBannerUrl } from '../../core/dataStore.js';
import {
  subscribeEventsChanged,
  isManualPhaseActive,
  canCancelRegistration,
} from '../../core/listUtils.js';
import { useNotifications } from '../../context/NotificationContext.jsx';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import Modal from '../../components/Modal.jsx';

export default function HomePage() {
  const { refreshNotifications } = useNotifications();
  const { toast, confirm } = useFeedback();
  const navigate = useNavigate();

  const [events, setEvents] = useState([]);
  const [categories, setCategories] = useState([]);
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
      const [evRes, catRes] = await Promise.all([
        KmaApi.get('/events'),
        KmaApi.get('/events/meta/catalog').catch(() => null),
      ]);
      if (Array.isArray(evRes)) {
        setEvents(evRes);
      }
      if (catRes) {
        if (Array.isArray(catRes.categories)) {
          setCategories(catRes.categories);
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
          ● Đang diễn ra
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

  const safeHomeBanner = getSafeBannerUrl(homeBannerUrl);
  const heroContent = (
    <div className="student-hero-content">
      <h1 className="student-hero-title">
        KMA <span>Hub</span>
      </h1>
      <div className="student-hero-headline">Truyền cảm hứng – Lan tỏa tri thức</div>
      <div className="student-hero-desc">
        Nền tảng quản lý sự kiện và điểm danh sinh viên thông minh của Học viện Kỹ thuật Mật mã.
      </div>
      <div className="hero-actions">
        <a href="#featured-events" className="btn btn-primary btn-lg">
          Khám phá sự kiện
        </a>
        <Link
          to="/student/attendance"
          className="btn btn-outline btn-lg"
          style={{ background: '#ffffff' }}
        >
          Vào điểm danh ngay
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
        <div className="student-hero">
          {heroContent}

          <svg
            className="hero-wave-graphic"
            viewBox="0 0 500 250"
            fill="none"
            xmlns="http://www.w3.org/2000/svg"
          >
            <path
              d="M50 200 C 150 120, 280 260, 480 140"
              stroke="#E08A28"
              strokeWidth="4"
              strokeLinecap="round"
            />
            <path
              d="M0 160 C 120 80, 260 220, 480 90"
              stroke="#8B0000"
              strokeWidth="6"
              strokeLinecap="round"
            />
            <rect
              x="280"
              y="20"
              width="180"
              height="120"
              rx="12"
              fill="none"
              stroke="rgba(139,0,0,0.15)"
              strokeWidth="2"
            />
            <path
              d="M260 50 L370 10 L480 50"
              fill="none"
              stroke="rgba(139,0,0,0.25)"
              strokeWidth="2"
            />
          </svg>
        </div>
      )}

      <div id="featured-events" className="section-title-wrap">
        <h2 className="section-title" style={{ margin: 0 }}>Sự kiện nổi bật</h2>

        <div className="search-bar" style={{ minWidth: 0, flex: '1 1 260px', maxWidth: 340 }}>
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

      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          gap: 12,
          flexWrap: 'wrap',
          marginBottom: 16,
        }}
      >
        <div className="filter-scroll filter-tabs" id="eventStatusTabs" style={{ marginBottom: 0 }}>
          {[
            { key: 'all', label: `Tất cả (${statusCounts.all})` },
            { key: 'ongoing', label: `Đang diễn ra (${statusCounts.ongoing})` },
            { key: 'upcoming', label: `Sắp diễn ra (${statusCounts.upcoming})` },
            { key: 'ended', label: `Đã kết thúc (${statusCounts.ended})` },
          ].map((st) => (
            <button
              key={st.key}
              type="button"
              className={`filter-tab${statusFilter === st.key ? ' active' : ''}`}
              onClick={() => setStatusFilter(st.key)}
            >
              {st.label}
            </button>
          ))}
        </div>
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
        <div className="card" style={{ marginBottom: 48 }}>
          <div className="card-body" style={{ textAlign: 'center', padding: 40, color: 'var(--color-text-muted)' }}>
            Đang tải danh sách sự kiện từ hệ thống...
          </div>
        </div>
      ) : visibleEvents.length === 0 ? (
        <div className="card" style={{ marginBottom: 48 }}>
          <div className="card-body" style={{ textAlign: 'center', padding: 40, color: 'var(--color-text-muted)' }}>
            Không tìm thấy sự kiện nào khớp với bộ lọc hiện tại.
          </div>
        </div>
      ) : (
        <div className="grid grid-cols-3 gap-6" id="eventsGrid" style={{ marginBottom: 48 }}>
          {visibleEvents.map((ev) => {
            const isRegistered = Boolean(ev.is_registered);
            const busy = busyEventIds.has(ev.id);
            const safeBanner = getSafeBannerUrl(ev.banner_url);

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
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start' }}>
                    {renderStatusBadge(ev)}
                    <span
                      className="badge"
                      style={{
                        background: '#FEF3C7',
                        color: '#92400E',
                        fontWeight: 700,
                        fontSize: 12,
                      }}
                    >
                      +{ev.drl_points ?? 0} ĐRL
                    </span>
                  </div>
                  {!safeBanner && (
                    <svg viewBox="0 0 300 50" fill="none" style={{ width: '100%' }}>
                      <path
                        d="M0 35 C 70 5, 180 50, 300 15"
                        stroke="#E08A28"
                        strokeWidth="3"
                        opacity="0.7"
                      />
                      <path
                        d="M0 45 C 100 15, 200 60, 300 25"
                        stroke="#FFFFFF"
                        strokeWidth="2"
                        opacity="0.3"
                      />
                    </svg>
                  )}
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
                        <span className="badge badge-success">✓ Đã đăng ký</span>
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
