import { useState, useEffect, useMemo, useCallback, useRef, useDeferredValue } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { KmaApi, isAbortError } from '../../core/api.js';
import { normalizeVietnamIso } from '../../core/config.js';
import {
  formatEventTimeRange,
  formatShortDate,
  getEventHeaderClass,
  resolvePublicBannerSrc,
} from '../../core/dataStore.js';
import {
  broadcastEventsChanged,
  subscribeEventsChanged,
  isManualPhaseActive,
  canCancelRegistration,
  findConflictingRegisteredEvent,
} from '../../core/listUtils.js';
import { useNotifications } from '../../context/NotificationContext.jsx';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import { useLiveSync } from '../../hooks/useLiveSync.js';
import Modal from '../../components/Modal.jsx';
import LiquidTabIndicator from '../../components/LiquidTabIndicator.jsx';
import LoadErrorState from '../../components/LoadErrorState.jsx';
import EventStatusBadge from '../../components/EventStatusBadge.jsx';

const INITIAL_VISIBLE_COUNT = 12;
const SKELETON_PLACEHOLDERS = [0, 1, 2, 3, 4, 5, 6, 7];

function parseStartMs(iso) {
  const normalized = iso ? normalizeVietnamIso(iso) : '';
  const ts = normalized ? Date.parse(normalized) : NaN;
  return Number.isFinite(ts) ? ts : 0;
}

function getEventPriorityRank(ev) {
  if (ev.status === 'ongoing' || (isManualPhaseActive(ev) && ev.is_registered)) return 0;
  if (ev.status === 'upcoming') return 1;
  return 2;
}

export default function HomePage() {
  const { refreshNotifications } = useNotifications();
  const { toast, confirm } = useFeedback();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  const [events, setEvents] = useState([]);
  const [categories, setCategories] = useState([]);
  const [homeBannerUrl, setHomeBannerUrl] = useState('');
  const [homeBannerMode, setHomeBannerMode] = useState('overlay');
  const [homeBannerFailed, setHomeBannerFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [busyEventIds, setBusyEventIds] = useState(() => new Set());
  const [activeCategory, setActiveCategory] = useState(() => searchParams.get('cat') || 'all');
  const [statusFilter, setStatusFilter] = useState(() => {
    const raw = searchParams.get('status') || 'all';
    return ['all', 'ongoing', 'upcoming', 'ended'].includes(raw) ? raw : 'all';
  });
  const [searchTerm, setSearchTerm] = useState(() => searchParams.get('q') || '');
  const lastSyncedSearchRef = useRef(searchParams.toString());

  useEffect(() => {
    const current = searchParams.toString();
    if (current === lastSyncedSearchRef.current) return;
    lastSyncedSearchRef.current = current;
    setActiveCategory(searchParams.get('cat') || 'all');
    const raw = searchParams.get('status') || 'all';
    setStatusFilter(['all', 'ongoing', 'upcoming', 'ended'].includes(raw) ? raw : 'all');
    setSearchTerm(searchParams.get('q') || '');
  }, [searchParams]);

  useEffect(() => {
    const next = new URLSearchParams(lastSyncedSearchRef.current);
    if (activeCategory !== 'all') next.set('cat', activeCategory);
    else next.delete('cat');
    if (statusFilter !== 'all') next.set('status', statusFilter);
    else next.delete('status');
    if (searchTerm.trim()) next.set('q', searchTerm.trim());
    else next.delete('q');
    const nextStr = next.toString();
    if (nextStr !== lastSyncedSearchRef.current) {
      lastSyncedSearchRef.current = nextStr;
      setSearchParams(next, { replace: true });
    }
  }, [activeCategory, statusFilter, searchTerm, setSearchParams]);
  const deferredSearchTerm = useDeferredValue(searchTerm);
  const [visibleCount, setVisibleCount] = useState(INITIAL_VISIBLE_COUNT);
  const [modalEventTitle, setModalEventTitle] = useState('');
  const [modalOpen, setModalOpen] = useState(false);
  const statusTabsRef = useRef(null);
  const reqSeqRef = useRef(0);

  const loadData = useCallback(
    async (silent = false) => {
      const reqId = ++reqSeqRef.current;
      if (!silent) {
        setLoading(true);
        setLoadError('');
      }
      try {
        const [evRes, catRes] = await Promise.all([
          KmaApi.get('/events'),
          KmaApi.get('/events/meta/catalog').catch(() => null),
        ]);
        if (reqSeqRef.current !== reqId) return;
        if (Array.isArray(evRes)) {
          setEvents(evRes);
        }
        if (catRes) {
          if (Array.isArray(catRes.categories)) {
            setCategories(catRes.categories);
          }
          setHomeBannerUrl(catRes.home_banner_url || '');
          setHomeBannerMode(catRes.home_banner_mode || 'overlay');
          setHomeBannerFailed(false);
        }
        setLoadError('');
      } catch (err) {
        if (isAbortError(err) || reqSeqRef.current !== reqId) return;
        if (!silent) {
          const msg = err.message || 'Không thể tải danh sách sự kiện từ máy chủ.';
          setLoadError(msg);
          toast.error(msg);
        }
      } finally {
        if (!silent && reqSeqRef.current === reqId) setLoading(false);
      }
    },
    [toast]
  );

  useEffect(() => {
    document.title = 'Trang chủ — KMA Hub';
    loadData(false);
    return subscribeEventsChanged(() => loadData(true));
  }, [loadData]);

  useLiveSync(() => loadData(true), {
    enabled: !modalOpen && busyEventIds.size === 0,
  });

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

  const registeredActiveEvents = useMemo(
    () =>
      events.filter(
        (e) => e.is_registered && e.status !== 'cancelled' && e.moderation_status !== 'locked'
      ),
    [events]
  );

  const visibleEvents = useMemo(() => {
    const q = deferredSearchTerm.trim().toLowerCase();
    const filtered = events.filter((ev) => {
      const catOk = activeCategory === 'all' || String(ev.category_id) === activeCategory;
      const statusOk = statusFilter === 'all' || ev.status === statusFilter;
      const searchOk =
        !q ||
        (ev.title || '').toLowerCase().includes(q) ||
        (ev.location_name || '').toLowerCase().includes(q) ||
        (ev.category_name || '').toLowerCase().includes(q);
      return catOk && statusOk && searchOk;
    });
    return filtered.sort((a, b) => {
      const rankDiff = getEventPriorityRank(a) - getEventPriorityRank(b);
      if (rankDiff !== 0) return rankDiff;
      const ta = parseStartMs(a.start_time);
      const tb = parseStartMs(b.start_time);
      // Ended events show most recent first; ongoing/upcoming show nearest first
      if (a.status === 'ended' && b.status === 'ended') {
        return tb - ta;
      }
      return ta - tb;
    });
  }, [events, activeCategory, statusFilter, deferredSearchTerm]);

  useEffect(() => {
    setVisibleCount(INITIAL_VISIBLE_COUNT);
  }, [activeCategory, statusFilter, searchTerm]);

  const hasActiveFilters =
    statusFilter !== 'all' || activeCategory !== 'all' || searchTerm.trim().length > 0;

  const handleResetFilters = () => {
    setStatusFilter('all');
    setActiveCategory('all');
    setSearchTerm('');
  };

  const pagedEvents = useMemo(
    () => visibleEvents.slice(0, visibleCount),
    [visibleEvents, visibleCount]
  );
  const remainingCount = Math.max(0, visibleEvents.length - pagedEvents.length);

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
                is_waitlisted: false,
                waitlist_position: null,
                current_seats:
                  typeof nextSeats === 'number' ? nextSeats : (item.current_seats ?? 0) + 1,
              }
            : item
        )
      );
      toast.success(res?.message || `Đăng ký tham gia "${ev.title}" thành công!`);
      broadcastEventsChanged();
      refreshNotifications();
    } catch (err) {
      toast.error(err.message || 'Không thể đăng ký sự kiện.');
      if (err?.status === 400 || err?.status === 404 || err?.status === 409) {
        loadData(true);
      }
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
                  typeof nextSeats === 'number'
                    ? nextSeats
                    : Math.max(0, (item.current_seats ?? 0) - 1),
              }
            : item
        )
      );
      toast.info(res?.message || `Đã hủy đăng ký "${ev.title}".`);
      broadcastEventsChanged();
    } catch (err) {
      toast.error(err.message || 'Không thể hủy đăng ký sự kiện.');
      if (err?.status === 400 || err?.status === 404 || err?.status === 409) {
        loadData(true);
      }
    } finally {
      setBusyEventIds((prev) => {
        const next = new Set(prev);
        next.delete(ev.id);
        return next;
      });
    }
  };

  const handleJoinWaitlist = async (ev) => {
    if (busyEventIds.has(ev.id)) return;
    setBusyEventIds((prev) => new Set(prev).add(ev.id));
    try {
      const res = await KmaApi.post(`/events/${encodeURIComponent(ev.id)}/waitlist`);
      const pos = res?.data?.waitlist_position;
      const wlCount = res?.data?.waitlist_count;
      setEvents((prev) =>
        prev.map((item) =>
          item.id === ev.id
            ? {
                ...item,
                is_waitlisted: true,
                waitlist_position: typeof pos === 'number' ? pos : (item.waitlist_count || 0) + 1,
                waitlist_count: typeof wlCount === 'number' ? wlCount : (item.waitlist_count || 0) + 1,
              }
            : item
        )
      );
      toast.success(res?.message || `Đã vào danh sách chờ "${ev.title}".`);
      broadcastEventsChanged();
      refreshNotifications();
    } catch (err) {
      toast.error(err.message || 'Không thể vào danh sách chờ.');
      if (err?.status === 400 || err?.status === 404 || err?.status === 409) {
        loadData(true);
      }
    } finally {
      setBusyEventIds((prev) => {
        const next = new Set(prev);
        next.delete(ev.id);
        return next;
      });
    }
  };

  const handleLeaveWaitlist = async (ev) => {
    if (busyEventIds.has(ev.id)) return;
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

    setBusyEventIds((prev) => new Set(prev).add(ev.id));
    try {
      const res = await KmaApi.del(`/events/${encodeURIComponent(ev.id)}/waitlist`);
      const wlCount = res?.data?.waitlist_count;
      setEvents((prev) =>
        prev.map((item) =>
          item.id === ev.id
            ? {
                ...item,
                is_waitlisted: false,
                waitlist_position: null,
                waitlist_count:
                  typeof wlCount === 'number' ? wlCount : Math.max(0, (item.waitlist_count || 0) - 1),
              }
            : item
        )
      );
      toast.info(res?.message || `Đã rời khỏi danh sách chờ "${ev.title}".`);
      broadcastEventsChanged();
    } catch (err) {
      toast.error(err.message || 'Không thể rời khỏi danh sách chờ.');
      loadData(true);
    } finally {
      setBusyEventIds((prev) => {
        const next = new Set(prev);
        next.delete(ev.id);
        return next;
      });
    }
  };

  const safeHomeBanner = resolvePublicBannerSrc(homeBannerUrl);

  const heroContent = (
    <div className="student-hero-content">
      <div className="student-hero-copy">
        <div className="student-hero-headline">Học viện Kỹ thuật Mật mã</div>
        <h1 className="student-hero-title">Sự kiện &amp; Điểm danh sinh viên</h1>
        <div className="student-hero-desc">
          Đăng ký tham gia hoạt động, điểm danh sự kiện và theo dõi điểm rèn luyện theo học kỳ.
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
      {safeHomeBanner && !homeBannerFailed && homeBannerMode === 'image_only' ? (
        <div className="student-hero student-hero-image-only">
          <img
            src={safeHomeBanner}
            alt="Banner KMA Hub"
            onError={() => setHomeBannerFailed(true)}
          />
        </div>
      ) : safeHomeBanner && !homeBannerFailed ? (
        <div
          className="student-hero student-hero-with-image"
          style={{ backgroundImage: `url("${safeHomeBanner}")` }}
        >
          {heroContent}
        </div>
      ) : (
        <div className="student-hero">{heroContent}</div>
      )}

      <div id="featured-events" className="student-events-toolbar">
        <div
          ref={statusTabsRef}
          className="kma-status-tabs"
          id="eventStatusTabs"
          role="tablist"
          aria-label="Trạng thái sự kiện"
        >
          <LiquidTabIndicator
            containerRef={statusTabsRef}
            activeKey={statusFilter}
            measureKey={`${statusCounts.all}-${statusCounts.ongoing}-${statusCounts.upcoming}-${statusCounts.ended}`}
            activeSelector=".kma-status-tab.active"
            itemSelector=".kma-status-tab"
            variant="tabs"
            padY={4}
          />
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

        <div className="search-bar">
          <span className="search-icon" aria-hidden="true">
            <svg
              width="15"
              height="15"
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
            placeholder="Tìm sự kiện, địa điểm, danh mục..."
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
          />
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
        <div className="student-events-grid" aria-busy="true" aria-label="Đang tải danh sách sự kiện">
          {SKELETON_PLACEHOLDERS.map((idx) => (
            <div key={idx} className="event-card event-card-skeleton">
              <div className="kma-skel-header" />
              <div className="event-card-body">
                <div className="kma-skel-block" style={{ height: 18, width: '82%', marginBottom: 10 }} />
                <div className="kma-skel-block" style={{ height: 14, width: '60%', marginBottom: 14 }} />
                <div className="kma-skel-block" style={{ height: 13, width: '72%', marginBottom: 8 }} />
                <div className="kma-skel-block" style={{ height: 13, width: '58%', marginBottom: 12 }} />
                <div className="kma-skel-block" style={{ height: 5, width: '100%' }} />
              </div>
              <div className="event-card-footer" style={{ padding: '12px 16px' }}>
                <div className="kma-skel-block" style={{ height: 30, width: 72 }} />
                <div className="kma-skel-block" style={{ height: 30, width: 88 }} />
              </div>
            </div>
          ))}
        </div>
      ) : loadError && events.length === 0 ? (
        <LoadErrorState variant="card" message={loadError} onRetry={() => loadData(false)} />
      ) : visibleEvents.length === 0 ? (
        <div className="card">
          <div
            className="card-body"
            style={{ textAlign: 'center', padding: 40, color: 'var(--color-text-muted)' }}
          >
            <div style={{ marginBottom: hasActiveFilters ? 14 : 0 }}>
              {events.length === 0
                ? 'Hiện chưa có sự kiện nào đang mở đăng ký.'
                : 'Không tìm thấy sự kiện nào khớp với bộ lọc hiện tại.'}
            </div>
            {hasActiveFilters && (
              <button type="button" className="btn btn-outline btn-sm" onClick={handleResetFilters}>
                Đặt lại bộ lọc
              </button>
            )}
          </div>
        </div>
      ) : (
        <>
          <div className="student-events-grid" id="eventsGrid">
            {pagedEvents.map((ev) => {
              const isRegistered = Boolean(ev.is_registered);
              const isWaitlisted = Boolean(ev.is_waitlisted);
              const waitlistCount = Number(ev.waitlist_count) || 0;
              const waitlistPos = ev.waitlist_position;
              const busy = busyEventIds.has(ev.id);
              const safeBanner = resolvePublicBannerSrc(ev.banner_url);
              const curSeats = Number(ev.current_seats) || 0;
              const maxSeats = Number(ev.max_seats) || 0;
              const fillPct = maxSeats > 0 ? Math.min(100, Math.round((curSeats / maxSeats) * 100)) : 0;
              const isFull = maxSeats > 0 && curSeats >= maxSeats;
              const isAlmostFull = !isFull && maxSeats > 0 && fillPct >= 85;
              const deadlineMs = ev.registration_deadline
                ? new Date(normalizeVietnamIso(ev.registration_deadline)).getTime()
                : Number.NaN;
              const isPastRegDeadline =
                Boolean(ev.registration_deadline) && !Number.isNaN(deadlineMs) && Date.now() > deadlineMs;
              const isRegistrableStatus =
                ev.status !== 'ended' &&
                ev.status !== 'cancelled' &&
                ev.moderation_status !== 'locked';
              const conflictEv =
                !isRegistered && isRegistrableStatus
                  ? findConflictingRegisteredEvent(ev, registeredActiveEvents)
                  : null;

              return (
                <div key={ev.id} className="event-card card-hover" data-category={ev.category_slug}>
                  <div
                    className={`custom-card-header ${getEventHeaderClass(ev)}${
                      safeBanner ? '' : ' custom-card-header-compact'
                    }`}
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
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        alignItems: 'flex-start',
                        gap: 8,
                      }}
                    >
                      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                        <EventStatusBadge status={ev.status} onCover />
                        {isRegistered && ev.status !== 'ended' && (
                          <span
                            className="badge"
                            style={{
                              background: 'rgba(255, 255, 255, 0.94)',
                              color: 'var(--color-success)',
                              fontWeight: 700,
                            }}
                          >
                            Đã đăng ký
                          </span>
                        )}
                        {isWaitlisted && ev.status === 'upcoming' && (
                          <span
                            className="badge"
                            style={{
                              background: '#FEF3C7',
                              color: '#92400E',
                              fontWeight: 700,
                            }}
                          >
                            Đang chờ{waitlistPos ? ` #${waitlistPos}` : ''}
                          </span>
                        )}
                        {conflictEv && (
                          <span className="badge badge-warning" style={{ fontWeight: 700 }}>
                            Trùng lịch
                          </span>
                        )}
                      </div>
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

                    {!safeBanner && (
                      <div className="card-header-submeta">
                        <span className="card-header-submeta-cat">
                          {ev.category_name || 'Hoạt động sinh viên'}
                        </span>
                        <span style={{ flexShrink: 0 }}>{formatShortDate(ev.start_time)}</span>
                      </div>
                    )}
                  </div>

                  <div className="event-card-body">
                    <Link
                      to={`/student/events/${encodeURIComponent(ev.id)}`}
                      style={{ textDecoration: 'none', color: 'inherit' }}
                    >
                      <h3 className="event-card-title" title={ev.title}>
                        {ev.title}
                      </h3>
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

                    <div className="event-seat-progress">
                      <div className="event-seat-row">
                        <span>
                          {curSeats} / {maxSeats} chỗ
                        </span>
                        {isFull ? (
                          <span style={{ color: 'var(--color-error)', fontWeight: 600 }}>
                            Đã đủ chỗ{waitlistCount > 0 ? ` · ${waitlistCount} chờ` : ''}
                          </span>
                        ) : isAlmostFull ? (
                          <span style={{ color: 'var(--color-warning)', fontWeight: 600 }}>Sắp hết chỗ</span>
                        ) : (
                          <span>{fillPct}%</span>
                        )}
                      </div>
                      <div className="event-seat-bar">
                        <div
                          className={`event-seat-fill${
                            isFull ? ' is-full' : isAlmostFull ? ' is-warn' : ''
                          }`}
                          style={{ width: `${fillPct}%` }}
                        />
                      </div>
                    </div>

                    {conflictEv && (
                      <div className="event-conflict-hint" role="status">
                        <span>
                          Trùng giờ với &ldquo;{conflictEv.title}&rdquo; (
                          {formatEventTimeRange(conflictEv.start_time, conflictEv.end_time)})
                        </span>
                        <Link
                          to={`/student/events/${encodeURIComponent(conflictEv.id)}`}
                          className="event-conflict-hint-link"
                        >
                          Xem lịch trùng
                        </Link>
                      </div>
                    )}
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
                        isRegistered ? (
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            onClick={() => handleStudentCheckin(ev)}
                          >
                            Điểm danh ngay
                          </button>
                        ) : conflictEv ? (
                          <button
                            type="button"
                            className="btn btn-outline btn-sm"
                            disabled
                            title={`Trùng giờ với "${conflictEv.title}".`}
                          >
                            Trùng lịch sự kiện
                          </button>
                        ) : (
                          <button
                            type="button"
                            className="btn btn-outline btn-sm"
                            onClick={() => handleStudentCheckin(ev)}
                          >
                            Chưa đăng ký
                          </button>
                        )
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
                      ) : isWaitlisted ? (
                        <button
                          type="button"
                          className="btn btn-outline btn-sm"
                          disabled={busy}
                          onClick={() => handleLeaveWaitlist(ev)}
                        >
                          {busy ? 'Đang xử lý...' : `Hủy chờ${waitlistPos ? ` (#${waitlistPos})` : ''}`}
                        </button>
                      ) : isFull && ev.registration_open && !isPastRegDeadline && ev.status === 'upcoming' ? (
                        <button
                          type="button"
                          className="btn btn-outline btn-sm"
                          disabled={busy || Boolean(conflictEv)}
                          title={
                            conflictEv
                              ? `Trùng giờ với "${conflictEv.title}". Hủy sự kiện cũ nếu muốn đổi.`
                              : 'Vào danh sách chờ — tự động đôn khi có người hủy'
                          }
                          onClick={() => handleJoinWaitlist(ev)}
                        >
                          {busy
                            ? 'Đang xử lý...'
                            : conflictEv
                            ? 'Trùng lịch sự kiện'
                            : 'Vào DS chờ'}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={busy || !ev.registration_open || isFull || isPastRegDeadline || Boolean(conflictEv)}
                          title={
                            conflictEv
                              ? `Trùng giờ với "${conflictEv.title}". Hủy sự kiện cũ nếu muốn đổi.`
                              : undefined
                          }
                          onClick={() => handleStudentRegister(ev)}
                        >
                          {busy
                            ? 'Đang xử lý...'
                            : !ev.registration_open || isPastRegDeadline
                            ? 'Đã đóng ĐK'
                            : isFull
                            ? 'Hết chỗ'
                            : conflictEv
                            ? 'Trùng lịch sự kiện'
                            : 'Đăng ký'}
                        </button>
                      )}
                    </div>
                  </div>
                </div>
              );
            })}
          </div>

          {remainingCount > 0 && (
            <div className="student-load-more-wrap">
              <button
                type="button"
                className="btn btn-outline"
                onClick={() => setVisibleCount((prev) => prev + INITIAL_VISIBLE_COUNT)}
              >
                Xem thêm sự kiện (còn {remainingCount})
              </button>
            </div>
          )}
        </>
      )}

      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title="Chưa đăng ký sự kiện"
        maxWidth={440}
        footer={
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => setModalOpen(false)}
          >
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
