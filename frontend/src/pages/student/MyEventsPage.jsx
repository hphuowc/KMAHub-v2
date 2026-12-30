import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router-dom';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import { KmaApi, isAbortError } from '../../core/api.js';
import { normalizeVietnamIso } from '../../core/config.js';
import { formatDateTimeVN, formatEventTimeRange } from '../../core/dataStore.js';
import { downloadEventIcs } from '../../core/calendarUtils.js';
import {
  broadcastEventsChanged,
  subscribeEventsChanged,
  isManualPhaseActive,
  canCancelRegistration,
  findConflictingPeerEvent,
} from '../../core/listUtils.js';
import { useClientPagination } from '../../hooks/useClientPagination.js';
import { useLiveSync } from '../../hooks/useLiveSync.js';
import Pagination from '../../components/Pagination.jsx';
import LoadErrorState from '../../components/LoadErrorState.jsx';
import EventStatusBadge from '../../components/EventStatusBadge.jsx';

export default function MyEventsPage() {
  const { toast, confirm } = useFeedback();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();

  const [myEvents, setMyEvents] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [busyEventIds, setBusyEventIds] = useState(() => new Set());
  const [statusFilter, setStatusFilter] = useState(() => {
    const raw = searchParams.get('status') || 'all';
    return ['all', 'ongoing', 'upcoming', 'waitlisted', 'ended'].includes(raw) ? raw : 'all';
  });
  const [searchTerm, setSearchTerm] = useState(() => searchParams.get('q') || '');
  const reqSeqRef = useRef(0);
  const lastSyncedSearchRef = useRef(searchParams.toString());

  useEffect(() => {
    const current = searchParams.toString();
    if (current === lastSyncedSearchRef.current) return;
    lastSyncedSearchRef.current = current;
    const raw = searchParams.get('status') || 'all';
    setStatusFilter(['all', 'ongoing', 'upcoming', 'waitlisted', 'ended'].includes(raw) ? raw : 'all');
    setSearchTerm(searchParams.get('q') || '');
  }, [searchParams]);

  useEffect(() => {
    const next = new URLSearchParams(lastSyncedSearchRef.current);
    if (statusFilter && statusFilter !== 'all') next.set('status', statusFilter);
    else next.delete('status');
    if (searchTerm.trim()) next.set('q', searchTerm.trim());
    else next.delete('q');
    const nextStr = next.toString();
    if (nextStr !== lastSyncedSearchRef.current) {
      lastSyncedSearchRef.current = nextStr;
      setSearchParams(next, { replace: true });
    }
  }, [statusFilter, searchTerm, setSearchParams]);

  const loadMyEvents = useCallback(
    async (silent = false) => {
      const reqId = ++reqSeqRef.current;
      if (!silent) {
        setLoading(true);
        setLoadError('');
      }
      try {
        const res = await KmaApi.get('/events?registered_only=true&include_waitlisted=true');
        if (reqSeqRef.current !== reqId) return;
        if (Array.isArray(res)) {
          setMyEvents(res);
        }
        setLoadError('');
      } catch (err) {
        if (isAbortError(err) || reqSeqRef.current !== reqId) return;
        const msg = err.message || 'Không thể tải danh sách sự kiện đã đăng ký.';
        if (!silent) {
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
    document.title = 'Sự kiện của tôi — KMA Hub';
    loadMyEvents(false);
    return subscribeEventsChanged(() => loadMyEvents(true));
  }, [loadMyEvents]);

  useLiveSync(() => loadMyEvents(true), {
    enabled: busyEventIds.size === 0,
  });

  const counts = useMemo(
    () => ({
      all: myEvents.length,
      ongoing: myEvents.filter((e) => !e.is_waitlisted && e.status === 'ongoing').length,
      upcoming: myEvents.filter((e) => !e.is_waitlisted && e.status === 'upcoming').length,
      waitlisted: myEvents.filter((e) => Boolean(e.is_waitlisted)).length,
      ended: myEvents.filter((e) => !e.is_waitlisted && e.status === 'ended').length,
    }),
    [myEvents]
  );

  const activeRegisteredEvents = useMemo(
    () =>
      myEvents.filter(
        (e) =>
          Boolean(e.is_registered) &&
          e.status !== 'cancelled' &&
          e.moderation_status !== 'locked'
      ),
    [myEvents]
  );

  const filtered = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return myEvents.filter((ev) => {
      const matchStatus =
        statusFilter === 'all'
          ? true
          : statusFilter === 'waitlisted'
          ? Boolean(ev.is_waitlisted)
          : !ev.is_waitlisted && ev.status === statusFilter;
      const matchSearch =
        !q ||
        (ev.title || '').toLowerCase().includes(q) ||
        (ev.location_name || '').toLowerCase().includes(q);
      return matchStatus && matchSearch;
    });
  }, [myEvents, statusFilter, searchTerm]);

  const {
    page,
    setPage,
    pageSize,
    setPageSize,
    pagedItems: paged,
  } = useClientPagination(filtered);

  const handleCancelRegistration = async (ev) => {
    if (busyEventIds.has(ev.id)) return;
    const ok = await confirm({
      title: 'Hủy đăng ký sự kiện',
      message: (
        <>
          Bạn có chắc muốn hủy đăng ký tham gia{' '}
          &quot;<strong style={{ color: 'var(--color-text-primary)' }}>{ev.title}</strong>&quot;?
          Chỗ ngồi sẽ được trả lại cho sinh viên khác.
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
      setMyEvents((prev) => prev.filter((item) => item.id !== ev.id));
      toast.success(res?.message || `Đã hủy đăng ký sự kiện "${ev.title}".`);
      broadcastEventsChanged();
    } catch (err) {
      toast.error(err.message || 'Không thể hủy đăng ký sự kiện.');
      loadMyEvents(true);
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
      setMyEvents((prev) => prev.filter((item) => item.id !== ev.id));
      toast.info(res?.message || `Đã rời khỏi danh sách chờ "${ev.title}".`);
      broadcastEventsChanged();
    } catch (err) {
      toast.error(err.message || 'Không thể rời khỏi danh sách chờ.');
      loadMyEvents(true);
    } finally {
      setBusyEventIds((prev) => {
        const next = new Set(prev);
        next.delete(ev.id);
        return next;
      });
    }
  };

  const handleAddToCalendar = (ev) => {
    if (downloadEventIcs(ev)) {
      toast.success(`Đã tải tệp lịch (.ics) cho "${ev.title}".`);
    } else {
      toast.error('Sự kiện chưa có thông tin thời gian hợp lệ.');
    }
  };

  return (
    <div style={{ maxWidth: 1120, margin: '0 auto' }}>
      <div className="section-header" style={{ flexWrap: 'wrap', gap: 12 }}>
        <h1 className="section-title" style={{ margin: 0 }}>
          Sự kiện của tôi
        </h1>
        <Link to="/student/home" className="btn btn-primary btn-sm">
          + Khám phá thêm sự kiện
        </Link>
      </div>

      <div className="card" style={{ marginBottom: 20 }}>
        <div
          className="card-body"
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 12,
            flexWrap: 'wrap',
          }}
        >
          <div className="filter-tabs">
            {[
              { key: 'all', label: `Tất cả (${counts.all})` },
              { key: 'ongoing', label: `Đang diễn ra (${counts.ongoing})` },
              { key: 'upcoming', label: `Sắp diễn ra (${counts.upcoming})` },
              { key: 'waitlisted', label: `Đang chờ (${counts.waitlisted})` },
              { key: 'ended', label: `Đã kết thúc (${counts.ended})` },
            ].map((t) => (
              <button
                key={t.key}
                type="button"
                className={`filter-tab${statusFilter === t.key ? ' active' : ''}`}
                onClick={() => {
                  setStatusFilter(t.key);
                  setPage(1);
                }}
              >
                {t.label}
              </button>
            ))}
          </div>
          <input
            type="text"
            className="form-input"
            style={{ maxWidth: 280 }}
            placeholder="Tìm theo tên sự kiện, địa điểm"
            value={searchTerm}
            onChange={(e) => {
              setSearchTerm(e.target.value);
              setPage(1);
            }}
          />
        </div>
      </div>

      <div className="card">
        {loading ? (
          <div className="kma-table-empty">Đang tải danh sách sự kiện của bạn...</div>
        ) : loadError && myEvents.length === 0 ? (
          <LoadErrorState message={loadError} onRetry={() => loadMyEvents(false)} />
        ) : paged.length === 0 ? (
          <div className="kma-table-empty">
            {myEvents.length === 0 ? (
              <>
                Bạn chưa đăng ký sự kiện nào.{' '}
                <Link to="/student/home" className="action-link">
                  Khám phá sự kiện ngay
                </Link>
              </>
            ) : (
              'Không có sự kiện nào phù hợp với bộ lọc hiện tại.'
            )}
          </div>
        ) : (
          <>
            <div className="table-wrapper kma-desktop-table" style={{ border: 'none', borderRadius: 0 }}>
              <table>
                <thead>
                  <tr>
                    <th>Sự kiện</th>
                    <th>Thời gian</th>
                    <th>Điểm RL</th>
                    <th>Trạng thái</th>
                    <th style={{ textAlign: 'right' }}>Thao tác</th>
                  </tr>
                </thead>
                <tbody>
                  {paged.map((ev) => {
                    const isWaitlisted = Boolean(ev.is_waitlisted);
                    const isActiveRegistered =
                      !isWaitlisted &&
                      ev.status !== 'cancelled' &&
                      ev.moderation_status !== 'locked' &&
                      ev.status !== 'ended';
                    const conflictEv = isActiveRegistered
                      ? findConflictingPeerEvent(ev, activeRegisteredEvents)
                      : null;
                    const canCancel =
                      !isWaitlisted && canCancelRegistration(ev, { hasConflict: Boolean(conflictEv) });
                    const deadlineMs = ev.registration_deadline
                      ? new Date(normalizeVietnamIso(ev.registration_deadline)).getTime()
                      : Number.NaN;
                    const isPastDeadline =
                      ev.registration_deadline &&
                      !Number.isNaN(deadlineMs) &&
                      Date.now() > deadlineMs;
                    const deadlineText = ev.registration_deadline
                      ? formatDateTimeVN(ev.registration_deadline)
                      : '';
                    return (
                      <tr key={ev.id}>
                        <td>
                          <Link
                            to={`/student/events/${encodeURIComponent(ev.id)}`}
                            state={{ from: 'my-events' }}
                            style={{ fontWeight: 700, color: 'var(--color-text-primary)' }}
                          >
                            {ev.title}
                          </Link>
                          <div
                            style={{ fontSize: 12.5, color: 'var(--color-text-muted)', marginTop: 2 }}
                          >
                            {ev.location_name}
                          </div>
                          {conflictEv && (
                            <div className="event-conflict-hint" role="status" style={{ marginTop: 6 }}>
                              Trùng khung giờ với &ldquo;{conflictEv.title}&rdquo; — chỉ được điểm
                              danh &amp; nhận ĐRL 1 trong 2 sự kiện.
                            </div>
                          )}
                        </td>
                        <td style={{ whiteSpace: 'nowrap' }}>
                          <div>{formatEventTimeRange(ev.start_time, ev.end_time)}</div>
                          {deadlineText && (
                            <div
                              style={{
                                fontSize: 12,
                                marginTop: 3,
                                color:
                                  isPastDeadline && ev.status === 'upcoming'
                                    ? 'var(--color-warning)'
                                    : 'var(--color-text-muted)',
                                fontWeight: isPastDeadline && ev.status === 'upcoming' ? 600 : 400,
                              }}
                            >
                              {isPastDeadline
                                ? `Đã quá hạn hủy (${deadlineText})`
                                : `Hạn hủy ĐK: ${deadlineText}`}
                            </div>
                          )}
                        </td>
                        <td>
                          <span className="badge badge-warning">+{ev.drl_points} ĐRL</span>
                        </td>
                        <td>
                          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
                            <EventStatusBadge
                              status={ev.status}
                              moderationStatus={ev.moderation_status}
                              showLocked
                            />
                            {isWaitlisted && (
                              <span className="badge badge-warning">
                                Đang chờ{ev.waitlist_position ? ` #${ev.waitlist_position}` : ''}
                              </span>
                            )}
                            {conflictEv && <span className="badge badge-warning">Trùng lịch</span>}
                          </div>
                        </td>
                        <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                          <div style={{ display: 'inline-flex', gap: 8, alignItems: 'center' }}>
                            <Link
                              to={`/student/events/${encodeURIComponent(ev.id)}`}
                              state={{ from: 'my-events' }}
                              className="btn btn-ghost btn-sm"
                            >
                              Chi tiết
                            </Link>
                            {!isWaitlisted && ev.status === 'upcoming' && (
                              <button
                                type="button"
                                className="btn btn-outline btn-sm"
                                title="Tải tệp lịch .ics"
                                onClick={() => handleAddToCalendar(ev)}
                              >
                                Thêm vào lịch
                              </button>
                            )}
                            {!isWaitlisted && (ev.status === 'ongoing' || isManualPhaseActive(ev)) && (
                              <button
                                type="button"
                                className="btn btn-primary btn-sm"
                                onClick={() =>
                                  navigate(
                                    `/student/attendance?event_id=${encodeURIComponent(ev.id)}`
                                  )
                                }
                              >
                                Điểm danh
                              </button>
                            )}
                            {isWaitlisted && ev.status === 'upcoming' && (
                              <button
                                type="button"
                                className="btn btn-danger btn-sm"
                                disabled={busyEventIds.has(ev.id)}
                                onClick={() => handleLeaveWaitlist(ev)}
                              >
                                {busyEventIds.has(ev.id) ? 'Đang xử lý...' : 'Hủy chờ'}
                              </button>
                            )}
                            {canCancel && (
                              <button
                                type="button"
                                className="btn btn-danger btn-sm"
                                disabled={busyEventIds.has(ev.id)}
                                onClick={() => handleCancelRegistration(ev)}
                              >
                                {busyEventIds.has(ev.id) ? 'Đang xử lý...' : 'Hủy đăng ký'}
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="kma-mobile-card-list">
              {paged.map((ev) => {
                const isWaitlisted = Boolean(ev.is_waitlisted);
                const isActiveRegistered =
                  !isWaitlisted &&
                  ev.status !== 'cancelled' &&
                  ev.moderation_status !== 'locked' &&
                  ev.status !== 'ended';
                const conflictEv = isActiveRegistered
                  ? findConflictingPeerEvent(ev, activeRegisteredEvents)
                  : null;
                const canCancel =
                  !isWaitlisted && canCancelRegistration(ev, { hasConflict: Boolean(conflictEv) });
                const deadlineMs = ev.registration_deadline
                  ? new Date(normalizeVietnamIso(ev.registration_deadline)).getTime()
                  : Number.NaN;
                const isPastDeadline =
                  ev.registration_deadline &&
                  !Number.isNaN(deadlineMs) &&
                  Date.now() > deadlineMs;
                const deadlineText = ev.registration_deadline
                  ? formatDateTimeVN(ev.registration_deadline)
                  : '';
                return (
                  <article key={ev.id} className="kma-mobile-card">
                    <div className="kma-mobile-card-head">
                      <Link
                        to={`/student/events/${encodeURIComponent(ev.id)}`}
                        state={{ from: 'my-events' }}
                        className="kma-mobile-card-title"
                      >
                        {ev.title}
                      </Link>
                      <EventStatusBadge
                        status={ev.status}
                        moderationStatus={ev.moderation_status}
                        showLocked
                      />
                    </div>

                    <div className="kma-mobile-card-meta">
                      <div>{ev.location_name}</div>
                      <div>{formatEventTimeRange(ev.start_time, ev.end_time)}</div>
                      {deadlineText && (
                        <div
                          style={{
                            color:
                              isPastDeadline && ev.status === 'upcoming'
                                ? 'var(--color-warning)'
                                : 'var(--color-text-muted)',
                            fontWeight: isPastDeadline && ev.status === 'upcoming' ? 600 : 400,
                          }}
                        >
                          {isPastDeadline
                            ? `Đã quá hạn hủy (${deadlineText})`
                            : `Hạn hủy ĐK: ${deadlineText}`}
                        </div>
                      )}
                    </div>

                    <div className="kma-mobile-card-badges">
                      <span className="badge badge-warning">+{ev.drl_points} ĐRL</span>
                      {isWaitlisted && (
                        <span className="badge badge-warning">
                          Đang chờ{ev.waitlist_position ? ` #${ev.waitlist_position}` : ''}
                        </span>
                      )}
                      {conflictEv && <span className="badge badge-warning">Trùng lịch</span>}
                    </div>

                    {conflictEv && (
                      <div className="event-conflict-hint" role="status" style={{ marginTop: 8 }}>
                        Trùng khung giờ với &ldquo;{conflictEv.title}&rdquo; — chỉ được điểm danh
                        &amp; nhận ĐRL 1 trong 2 sự kiện.
                      </div>
                    )}

                    <div className="kma-mobile-card-actions">
                      <Link
                        to={`/student/events/${encodeURIComponent(ev.id)}`}
                        state={{ from: 'my-events' }}
                        className="btn btn-outline btn-sm"
                      >
                        Chi tiết
                      </Link>
                      {!isWaitlisted && ev.status === 'upcoming' && (
                        <button
                          type="button"
                          className="btn btn-outline btn-sm"
                          onClick={() => handleAddToCalendar(ev)}
                        >
                          Thêm vào lịch
                        </button>
                      )}
                      {!isWaitlisted && (ev.status === 'ongoing' || isManualPhaseActive(ev)) && (
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          onClick={() =>
                            navigate(`/student/attendance?event_id=${encodeURIComponent(ev.id)}`)
                          }
                        >
                          Điểm danh
                        </button>
                      )}
                      {isWaitlisted && ev.status === 'upcoming' && (
                        <button
                          type="button"
                          className="btn btn-danger btn-sm"
                          disabled={busyEventIds.has(ev.id)}
                          onClick={() => handleLeaveWaitlist(ev)}
                        >
                          {busyEventIds.has(ev.id) ? 'Đang xử lý...' : 'Hủy chờ'}
                        </button>
                      )}
                      {canCancel && (
                        <button
                          type="button"
                          className="btn btn-danger btn-sm"
                          disabled={busyEventIds.has(ev.id)}
                          onClick={() => handleCancelRegistration(ev)}
                        >
                          {busyEventIds.has(ev.id) ? 'Đang xử lý...' : 'Hủy đăng ký'}
                        </button>
                      )}
                    </div>
                  </article>
                );
              })}
            </div>
          </>
        )}
        <Pagination
          page={page}
          totalItems={filtered.length}
          pageSize={pageSize}
          onPageChange={setPage}
          onPageSizeChange={setPageSize}
          itemLabel="sự kiện"
        />
      </div>
    </div>
  );
}
