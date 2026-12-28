import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { KmaApi, isAbortError } from '../../core/api.js';
import { formatEventTimeRange } from '../../core/dataStore.js';
import {
  broadcastEventsChanged,
  subscribeEventsChanged,
  extractBulkCounts,
} from '../../core/listUtils.js';
import { useTableSelection } from '../../hooks/useTableSelection.js';
import { useLiveSync } from '../../hooks/useLiveSync.js';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import Pagination from '../../components/Pagination.jsx';
import BulkSelectionBar from '../../components/BulkSelectionBar.jsx';
import LoadErrorState from '../../components/LoadErrorState.jsx';
import EventStatusBadge from '../../components/EventStatusBadge.jsx';

function isEventSelectable(ev) {
  return ev?.moderation_status !== 'locked';
}

export default function EventsPage() {
  const { toast, confirm } = useFeedback();
  const [searchParams, setSearchParams] = useSearchParams();

  const [events, setEvents] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [filterStatus, setFilterStatus] = useState(() => {
    const raw = searchParams.get('status') || 'all';
    return ['all', 'upcoming', 'ongoing', 'ended'].includes(raw) ? raw : 'all';
  });
  const [searchTerm, setSearchTerm] = useState(() => searchParams.get('q') || '');
  const [bulkBusy, setBulkBusy] = useState(false);
  const [busyEventIds, setBusyEventIds] = useState(() => new Set());
  const initialUrlPageRef = useRef(Math.max(1, parseInt(searchParams.get('page') || '1', 10) || 1));
  const urlPageAppliedRef = useRef(false);

  const selectAllRef = useRef(null);
  const mobileSelectAllRef = useRef(null);
  const reqSeqRef = useRef(0);

  const loadEvents = useCallback(async (silent = false) => {
    const reqId = ++reqSeqRef.current;
    if (!silent) {
      setLoading(true);
      setLoadError('');
    }
    try {
      const res = await KmaApi.get('/btc/events');
      if (reqSeqRef.current !== reqId) return;
      if (Array.isArray(res)) {
        setEvents(res);
      }
      setLoadError('');
    } catch (err) {
      if (isAbortError(err) || reqSeqRef.current !== reqId) return;
      if (!silent) {
        const msg = err.message || 'Không thể tải danh sách sự kiện.';
        setLoadError(msg);
        toast.error(msg);
      }
    } finally {
      if (!silent && reqSeqRef.current === reqId) setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    document.title = 'Quản lý sự kiện BTC — KMA Hub';
    loadEvents(false);
    return subscribeEventsChanged(() => loadEvents(true));
  }, [loadEvents]);

  useLiveSync(() => loadEvents(true), {
    enabled: !bulkBusy && busyEventIds.size === 0,
  });

  const statusCounts = useMemo(
    () => ({
      all: events.length,
      upcoming: events.filter((e) => (e.status || '').toLowerCase() === 'upcoming').length,
      ongoing: events.filter((e) => (e.status || '').toLowerCase() === 'ongoing').length,
      ended: events.filter((e) => {
        const st = (e.status || '').toLowerCase();
        return st === 'ended' || st === 'cancelled';
      }).length,
    }),
    [events]
  );

  const filteredEvents = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return events.filter((ev) => {
      const st = (ev.status || '').toLowerCase();
      const matchStatus =
        filterStatus === 'all' ||
        (filterStatus === 'ended' ? st === 'ended' || st === 'cancelled' : st === filterStatus);
      const matchSearch =
        !q ||
        (ev.title || '').toLowerCase().includes(q) ||
        (ev.location_name || '').toLowerCase().includes(q);
      return matchStatus && matchSearch;
    });
  }, [events, filterStatus, searchTerm]);

  const {
    page,
    setPage,
    pageSize,
    setPageSize,
    pagedItems: pagedEvents,
    selectedIds,
    setSelectedIds,
    selectableItems: selectableFiltered,
    selectablePageItems: selectablePage,
    allPageSelected,
    somePageSelected,
    allFilteredSelected,
    toggleSelectPage,
    toggleSelectRow: toggleSelectOne,
    selectAllFiltered: handleSelectAllFiltered,
    clearSelection: handleClearSelection,
  } = useTableSelection(filteredEvents, {
    getId: (ev) => ev.id,
    isSelectable: isEventSelectable,
  });

  const lastSyncedSearchRef = useRef(searchParams.toString());

  useEffect(() => {
    if (!loading && !urlPageAppliedRef.current) {
      urlPageAppliedRef.current = true;
      if (initialUrlPageRef.current > 1) setPage(initialUrlPageRef.current);
    }
  }, [loading, setPage]);

  useEffect(() => {
    const current = searchParams.toString();
    if (current === lastSyncedSearchRef.current) return;
    lastSyncedSearchRef.current = current;
    const raw = searchParams.get('status') || 'all';
    setFilterStatus(['all', 'upcoming', 'ongoing', 'ended'].includes(raw) ? raw : 'all');
    setSearchTerm(searchParams.get('q') || '');
    setPage(Math.max(1, parseInt(searchParams.get('page') || '1', 10) || 1));
  }, [searchParams, setPage]);

  useEffect(() => {
    const next = new URLSearchParams(lastSyncedSearchRef.current);
    if (filterStatus !== 'all') next.set('status', filterStatus);
    else next.delete('status');
    if (searchTerm.trim()) next.set('q', searchTerm.trim());
    else next.delete('q');
    if (urlPageAppliedRef.current) {
      if (page > 1) next.set('page', String(page));
      else next.delete('page');
    }
    const nextStr = next.toString();
    if (nextStr !== lastSyncedSearchRef.current) {
      lastSyncedSearchRef.current = nextStr;
      setSearchParams(next, { replace: true });
    }
  }, [filterStatus, searchTerm, page, setSearchParams]);

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = somePageSelected;
    }
    if (mobileSelectAllRef.current) {
      mobileSelectAllRef.current.indeterminate = somePageSelected;
    }
  }, [somePageSelected]);

  const handleDuplicateEvent = async (ev) => {
    if (busyEventIds.has(ev.id) || ev.moderation_status === 'locked') return;
    setBusyEventIds((prev) => new Set(prev).add(ev.id));
    try {
      const res = await KmaApi.post(`/btc/events/${encodeURIComponent(ev.id)}/duplicate`);
      toast.success(res?.message || 'Đã nhân bản sự kiện thành công.');
      await loadEvents(true);
      broadcastEventsChanged();
    } catch (err) {
      toast.error(err.message || 'Không thể nhân bản sự kiện.');
      if (err?.status === 404 || err?.status === 409) {
        loadEvents(true);
      }
    } finally {
      setBusyEventIds((prev) => {
        const next = new Set(prev);
        next.delete(ev.id);
        return next;
      });
    }
  };

  const handleToggleRegistration = async (ev) => {
    if (busyEventIds.has(ev.id)) return;
    setBusyEventIds((prev) => new Set(prev).add(ev.id));
    try {
      const res = await KmaApi.patch(
        `/btc/events/${encodeURIComponent(ev.id)}/registration-toggle`
      );
      toast.info(res?.message || 'Đã cập nhật trạng thái đăng ký.');
      await loadEvents(true);
      broadcastEventsChanged();
    } catch (err) {
      toast.error(err.message || 'Không thể thay đổi trạng thái đăng ký.');
      if (err?.status === 404 || err?.status === 409) {
        loadEvents(true);
      }
    } finally {
      setBusyEventIds((prev) => {
        const next = new Set(prev);
        next.delete(ev.id);
        return next;
      });
    }
  };

  const handleDeleteEvent = async (ev) => {
    if (busyEventIds.has(ev.id)) return;
    const ok = await confirm({
      title: 'Xóa / Hủy sự kiện',
      message: (
        <>
          Bạn có chắc muốn xóa sự kiện{' '}
          &quot;<strong style={{ color: 'var(--color-text-primary)' }}>{ev.title}</strong>&quot;?
          Thao tác này không thể hoàn tác.
        </>
      ),
      confirmText: 'Xóa sự kiện',
      danger: true,
    });
    if (!ok) return;

    setBusyEventIds((prev) => new Set(prev).add(ev.id));
    try {
      const res = await KmaApi.del(`/btc/events/${encodeURIComponent(ev.id)}`);
      setEvents((prev) => prev.filter((item) => item.id !== ev.id));
      setSelectedIds((prev) => {
        const next = new Set(prev);
        next.delete(ev.id);
        return next;
      });
      toast.success(res?.message || `Đã xóa sự kiện "${ev.title}".`);
      broadcastEventsChanged();
    } catch (err) {
      toast.error(err.message || 'Không thể xóa sự kiện.');
      if (err?.status === 404 || err?.status === 409) {
        loadEvents(true);
      }
    } finally {
      setBusyEventIds((prev) => {
        const next = new Set(prev);
        next.delete(ev.id);
        return next;
      });
    }
  };

  const handleBulkAction = async (action) => {
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;

    const metaMap = {
      delete: {
        title: 'Xóa hàng loạt sự kiện',
        message: (
          <>
            Bạn có chắc muốn xóa{' '}
            <strong style={{ color: 'var(--color-text-primary)' }}>{ids.length} sự kiện</strong> đã
            chọn? Các sự kiện đang diễn ra, đã có điểm danh hoặc bị Admin khóa sẽ tự động được bỏ
            qua.
          </>
        ),
        confirmText: `Xóa ${ids.length} sự kiện`,
        actionLabel: 'xóa',
        danger: true,
      },
      open_reg: {
        title: 'Mở đăng ký hàng loạt',
        message: (
          <>
            Xác nhận mở đăng ký cho{' '}
            <strong style={{ color: 'var(--color-text-primary)' }}>{ids.length} sự kiện</strong> đã
            chọn? Các sự kiện đã kết thúc hoặc bị khóa sẽ được bỏ qua.
          </>
        ),
        confirmText: 'Mở đăng ký',
        actionLabel: 'mở đăng ký',
        danger: false,
      },
      close_reg: {
        title: 'Đóng đăng ký hàng loạt',
        message: (
          <>
            Xác nhận đóng đăng ký cho{' '}
            <strong style={{ color: 'var(--color-text-primary)' }}>{ids.length} sự kiện</strong> đã
            chọn?
          </>
        ),
        confirmText: 'Đóng đăng ký',
        actionLabel: 'đóng đăng ký',
        danger: false,
      },
    };

    const meta = metaMap[action];
    if (!meta) return;

    const ok = await confirm({
      title: meta.title,
      message: meta.message,
      confirmText: meta.confirmText,
      danger: meta.danger,
    });
    if (!ok) return;

    setBulkBusy(true);
    let totalSucceeded = 0;
    let totalSkipped = 0;
    let totalFailed = 0;
    try {
      let lastRes = null;
      const CHUNK = 500;
      const totalChunks = Math.ceil(ids.length / CHUNK);

      for (let i = 0; i < ids.length; i += CHUNK) {
        const chunkIds = ids.slice(i, i + CHUNK);
        const res = await KmaApi.post('/btc/events/bulk-action', {
          action,
          event_ids: chunkIds,
        });
        lastRes = res;
        const counts = extractBulkCounts(res);
        totalSucceeded += counts.succeededCount;
        totalSkipped += counts.skippedCount;
        totalFailed += counts.failedCount;
      }

      const combinedText =
        totalChunks === 1 && lastRes?.message
          ? lastRes.message
          : totalSucceeded === 0 && (totalSkipped > 0 || totalFailed > 0)
          ? `Không có sự kiện nào được ${meta.actionLabel} (bỏ qua ${totalSkipped}${totalFailed > 0 ? `, lỗi ${totalFailed}` : ''}).`
          : `Đã ${meta.actionLabel} ${totalSucceeded} sự kiện${totalSkipped > 0 ? `, bỏ qua ${totalSkipped} sự kiện` : ''}${totalFailed > 0 ? `, lỗi ${totalFailed}` : ''}.`;

      if (totalSucceeded === 0 && (totalSkipped > 0 || totalFailed > 0)) {
        toast.warning(combinedText);
      } else if (totalSkipped > 0 || totalFailed > 0) {
        toast.info(combinedText);
      } else {
        toast.success(combinedText);
      }
      setSelectedIds(new Set());
      await loadEvents(true);
      broadcastEventsChanged();
    } catch (err) {
      if (totalSucceeded > 0) {
        await loadEvents(true);
        broadcastEventsChanged();
      }
      toast.error(err.message || `Không thể thực hiện ${meta.actionLabel} hàng loạt.`);
    } finally {
      setBulkBusy(false);
    }
  };

  const compactBtnStyle = { padding: '4px 7px', fontSize: 11.5, lineHeight: 1.25, whiteSpace: 'nowrap' };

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
        <h1 style={{ fontSize: 26, fontWeight: 800, color: 'var(--color-text-primary)', margin: 0 }}>
          Quản lý sự kiện
        </h1>
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          <Link to="/btc/event-create" className="btn btn-primary btn-sm">
            + Tạo sự kiện mới
          </Link>
        </div>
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
              { key: 'all', label: `Tất cả (${statusCounts.all})` },
              { key: 'upcoming', label: `Sắp diễn ra (${statusCounts.upcoming})` },
              { key: 'ongoing', label: `Đang diễn ra (${statusCounts.ongoing})` },
              { key: 'ended', label: `Đã kết thúc (${statusCounts.ended})` },
            ].map((tab) => (
              <button
                key={tab.key}
                type="button"
                className={`filter-tab${filterStatus === tab.key ? ' active' : ''}`}
                onClick={() => {
                  setFilterStatus(tab.key);
                  setPage(1);
                }}
              >
                {tab.label}
              </button>
            ))}
          </div>
          <input
            type="text"
            className="form-input"
            style={{ maxWidth: 300 }}
            placeholder="Tìm theo tên sự kiện, địa điểm"
            value={searchTerm}
            onChange={(e) => {
              setSearchTerm(e.target.value);
              setPage(1);
            }}
          />
        </div>
      </div>

      <BulkSelectionBar
        selectedCount={selectedIds.size}
        pageSelectableCount={selectablePage.length}
        totalFilteredSelectableCount={selectableFiltered.length}
        allPageSelected={allPageSelected}
        allFilteredSelected={allFilteredSelected}
        onSelectAllFiltered={handleSelectAllFiltered}
        onClearSelection={handleClearSelection}
        itemLabel="sự kiện"
      >
        <button
          type="button"
          className="btn btn-outline btn-sm"
          disabled={bulkBusy}
          onClick={() => handleBulkAction('open_reg')}
        >
          Mở đăng ký
        </button>
        <button
          type="button"
          className="btn btn-outline btn-sm"
          disabled={bulkBusy}
          onClick={() => handleBulkAction('close_reg')}
        >
          Đóng đăng ký
        </button>
        <button
          type="button"
          className="btn btn-danger btn-sm"
          disabled={bulkBusy}
          onClick={() => handleBulkAction('delete')}
        >
          Xóa đã chọn
        </button>
      </BulkSelectionBar>

      <div className="card">
        {loading ? (
          <div className="kma-table-empty">Đang tải dữ liệu sự kiện...</div>
        ) : loadError && events.length === 0 ? (
          <LoadErrorState message={loadError} onRetry={() => loadEvents(false)} />
        ) : pagedEvents.length === 0 ? (
          <div className="kma-table-empty">
            {events.length === 0 ? (
              <>
                <div style={{ marginBottom: 12 }}>
                  Đơn vị chưa có sự kiện nào. Tạo sự kiện đầu tiên để mở đăng ký cho sinh viên.
                </div>
                <Link to="/btc/event-create" className="btn btn-primary btn-sm">
                  + Tạo sự kiện mới
                </Link>
              </>
            ) : (
              'Không tìm thấy sự kiện nào phù hợp.'
            )}
          </div>
        ) : (
          <>
          <div className="table-wrapper kma-desktop-table" style={{ border: 'none', borderRadius: 0 }}>
            <table className="admin-compact-table">
              <thead>
                <tr>
                  <th style={{ width: 40, textAlign: 'center' }}>
                    <input
                      ref={selectAllRef}
                      type="checkbox"
                      aria-label="Chọn tất cả sự kiện trên trang này"
                      checked={allPageSelected}
                      disabled={selectablePage.length === 0}
                      onChange={toggleSelectPage}
                      style={{ width: 16, height: 16, accentColor: 'var(--color-primary)', cursor: 'pointer' }}
                    />
                  </th>
                  <th>Tên sự kiện</th>
                  <th>Thời gian</th>
                  <th>Đăng ký</th>
                  <th>Trạng thái</th>
                  <th style={{ textAlign: 'right' }}>Thao tác</th>
                </tr>
              </thead>
              <tbody>
                {pagedEvents.map((ev) => {
                  const selectable = isEventSelectable(ev);
                  const checked = selectedIds.has(ev.id);
                  const isBusy = busyEventIds.has(ev.id);
                  return (
                    <tr key={ev.id} className={checked ? 'kma-row-selected' : undefined}>
                      <td style={{ textAlign: 'center' }}>
                        <input
                          type="checkbox"
                          aria-label={`Chọn sự kiện ${ev.title}`}
                          checked={checked}
                          disabled={!selectable}
                          title={!selectable ? 'Sự kiện đang bị Admin tạm khóa kiểm duyệt' : undefined}
                          onChange={() => toggleSelectOne(ev.id)}
                          style={{
                            width: 16,
                            height: 16,
                            accentColor: 'var(--color-primary)',
                            cursor: selectable ? 'pointer' : 'not-allowed',
                          }}
                        />
                      </td>
                      <td style={{ maxWidth: 210 }}>
                        <div style={{ fontWeight: 700, color: 'var(--color-text-primary)', lineHeight: 1.35, fontSize: 13.5 }}>
                          {ev.title}
                        </div>
                        <div style={{ fontSize: 12, color: 'var(--color-text-muted)', marginTop: 2, lineHeight: 1.35 }}>
                          {ev.location_name || 'Học viện KMA'} | +{ev.drl_points ?? 0} ĐRL |{' '}
                          <span style={{ color: 'var(--color-primary)', fontWeight: 600 }}>
                            {ev.attendance_mode === 'gps_only' ? 'GPS ngoài trời' : 'QR hội trường'}
                          </span>
                        </div>
                      </td>
                      <td style={{ fontSize: 12.5, lineHeight: 1.35, maxWidth: 115 }}>
                        {formatEventTimeRange(ev.start_time, ev.end_time)}
                      </td>
                      <td style={{ whiteSpace: 'nowrap', fontSize: 13 }}>
                        <strong>{ev.current_seats ?? 0}</strong>/{ev.max_seats ?? 0}
                        {(ev.waitlist_count ?? 0) > 0 && (
                          <div style={{ fontSize: 11.5, color: 'var(--color-warning)', fontWeight: 600 }}>
                            +{ev.waitlist_count} chờ
                          </div>
                        )}
                        {ev.registration_open === false &&
                          ev.status !== 'ended' &&
                          ev.status !== 'cancelled' && (
                          <div style={{ fontSize: 11.5, color: 'var(--color-warning)' }}>Đã đóng ĐK</div>
                        )}
                      </td>
                      <td>
                        <EventStatusBadge
                          status={ev.status}
                          moderationStatus={ev.moderation_status}
                          showLocked
                        />
                      </td>
                      <td style={{ textAlign: 'right', minWidth: 205 }}>
                        <div
                          style={{
                            display: 'inline-flex',
                            gap: 4,
                            flexWrap: 'wrap',
                            justifyContent: 'flex-end',
                            alignItems: 'center',
                            maxWidth: 222,
                          }}
                        >
                          {ev.moderation_status === 'locked' ? (
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              style={compactBtnStyle}
                              disabled
                              title="Sự kiện đang bị Admin tạm khóa kiểm duyệt"
                            >
                              Sửa
                            </button>
                          ) : (
                            <Link
                              to={`/btc/events/${encodeURIComponent(ev.id)}/edit`}
                              className="btn btn-ghost btn-sm"
                              style={compactBtnStyle}
                            >
                              Sửa
                            </Link>
                          )}
                          <Link
                            to={`/btc/registrants?eventId=${encodeURIComponent(ev.id)}`}
                            className="btn btn-ghost btn-sm"
                            style={compactBtnStyle}
                          >
                            SV ({ev.current_seats ?? 0})
                          </Link>
                          <Link
                            to={`/btc/attendance?eventId=${encodeURIComponent(ev.id)}`}
                            className="btn btn-outline btn-sm"
                            style={compactBtnStyle}
                          >
                            Điểm danh
                          </Link>
                          {ev.attendance_mode !== 'gps_only' &&
                            ev.moderation_status !== 'locked' &&
                            ev.status !== 'ended' &&
                            ev.status !== 'cancelled' && (
                            <Link
                              to={`/btc/events/${encodeURIComponent(ev.id)}/kiosk`}
                              className="btn btn-primary btn-sm"
                              style={compactBtnStyle}
                            >
                              Màn hình QR
                            </Link>
                          )}
                          {ev.moderation_status !== 'locked' && (
                            <button
                              type="button"
                              className="btn btn-outline btn-sm"
                              style={compactBtnStyle}
                              disabled={isBusy}
                              onClick={() => handleDuplicateEvent(ev)}
                            >
                              Nhân bản
                            </button>
                          )}
                          {ev.status !== 'ended' && ev.status !== 'cancelled' && (
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              style={compactBtnStyle}
                              disabled={isBusy || ev.moderation_status === 'locked'}
                              title={ev.moderation_status === 'locked' ? 'Sự kiện đang bị Admin tạm khóa kiểm duyệt' : undefined}
                              onClick={() => handleToggleRegistration(ev)}
                            >
                              {isBusy ? 'Đang xử lý...' : ev.registration_open === false ? 'Mở ĐK' : 'Đóng ĐK'}
                            </button>
                          )}
                          <button
                            type="button"
                            className={`btn btn-sm ${ev.moderation_status === 'locked' || ev.can_delete === false ? 'btn-ghost' : 'btn-danger'}`}
                            style={compactBtnStyle}
                            disabled={isBusy || ev.moderation_status === 'locked' || ev.can_delete === false}
                            title={
                              ev.moderation_status === 'locked'
                                ? 'Sự kiện đang bị Admin tạm khóa kiểm duyệt'
                                : ev.can_delete === false
                                ? ev.delete_block_reason || 'Không thể xóa sự kiện đang diễn ra hoặc đã có điểm danh'
                                : undefined
                            }
                            onClick={() => handleDeleteEvent(ev)}
                          >
                            Xóa
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {selectablePage.length > 0 && (
            <div className="kma-mobile-select-all-bar">
              <label>
                <input
                  ref={mobileSelectAllRef}
                  type="checkbox"
                  aria-label="Chọn tất cả sự kiện trên trang này"
                  checked={allPageSelected}
                  onChange={toggleSelectPage}
                />
                <span>Chọn tất cả trên trang này ({selectablePage.length})</span>
              </label>
              {selectedIds.size > 0 && (
                <span style={{ color: 'var(--color-primary)', fontSize: 12.5 }}>
                  Đã chọn {selectedIds.size}
                </span>
              )}
            </div>
          )}

          <div className="kma-mobile-card-list">
            {pagedEvents.map((ev) => {
              const selectable = isEventSelectable(ev);
              const checked = selectedIds.has(ev.id);
              const isBusy = busyEventIds.has(ev.id);
              return (
                <article
                  key={ev.id}
                  className={`kma-mobile-card${checked ? ' kma-row-selected' : ''}`}
                >
                  <div className="kma-mobile-card-head">
                    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, minWidth: 0 }}>
                      <input
                        type="checkbox"
                        aria-label={`Chọn sự kiện ${ev.title}`}
                        checked={checked}
                        disabled={!selectable}
                        onChange={() => toggleSelectOne(ev.id)}
                        style={{
                          width: 16,
                          height: 16,
                          marginTop: 3,
                          flexShrink: 0,
                          accentColor: 'var(--color-primary)',
                        }}
                      />
                      <div className="kma-mobile-card-title">{ev.title}</div>
                    </div>
                    <EventStatusBadge
                      status={ev.status}
                      moderationStatus={ev.moderation_status}
                      showLocked
                    />
                  </div>
                  <div className="kma-mobile-card-meta">
                    <div>
                      {ev.location_name || 'Học viện KMA'} | +{ev.drl_points ?? 0} ĐRL |{' '}
                      <strong style={{ color: 'var(--color-primary)' }}>
                        {ev.attendance_mode === 'gps_only' ? 'GPS ngoài trời' : 'QR hội trường'}
                      </strong>
                    </div>
                    <div>{formatEventTimeRange(ev.start_time, ev.end_time)}</div>
                    <div>
                      Đăng ký: <strong>{ev.current_seats ?? 0}</strong>/{ev.max_seats ?? 0}
                      {(ev.waitlist_count ?? 0) > 0 && (
                        <span style={{ color: 'var(--color-warning)', fontWeight: 600, marginLeft: 6 }}>
                          (+{ev.waitlist_count} chờ)
                        </span>
                      )}
                      {ev.registration_open === false &&
                        ev.status !== 'ended' &&
                        ev.status !== 'cancelled' && (
                        <span style={{ color: 'var(--color-warning)', marginLeft: 6 }}>(Đã đóng ĐK)</span>
                      )}
                    </div>
                  </div>
                  <div className="kma-mobile-card-actions">
                    {ev.moderation_status !== 'locked' && (
                      <Link
                        to={`/btc/events/${encodeURIComponent(ev.id)}/edit`}
                        className="btn btn-outline btn-sm"
                      >
                        Sửa
                      </Link>
                    )}
                    <Link
                      to={`/btc/registrants?eventId=${encodeURIComponent(ev.id)}`}
                      className="btn btn-outline btn-sm"
                    >
                      SV ({ev.current_seats ?? 0})
                    </Link>
                    <Link
                      to={`/btc/attendance?eventId=${encodeURIComponent(ev.id)}`}
                      className="btn btn-outline btn-sm"
                    >
                      Điểm danh
                    </Link>
                    {ev.attendance_mode !== 'gps_only' &&
                      ev.moderation_status !== 'locked' &&
                      ev.status !== 'ended' &&
                      ev.status !== 'cancelled' && (
                      <Link
                        to={`/btc/events/${encodeURIComponent(ev.id)}/kiosk`}
                        className="btn btn-primary btn-sm"
                      >
                        Màn hình QR
                      </Link>
                    )}
                    {ev.moderation_status !== 'locked' && (
                      <button
                        type="button"
                        className="btn btn-outline btn-sm"
                        disabled={isBusy}
                        onClick={() => handleDuplicateEvent(ev)}
                      >
                        Nhân bản
                      </button>
                    )}
                    {ev.status !== 'ended' && ev.status !== 'cancelled' && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        disabled={isBusy || ev.moderation_status === 'locked'}
                        onClick={() => handleToggleRegistration(ev)}
                      >
                        {isBusy ? 'Đang xử lý...' : ev.registration_open === false ? 'Mở ĐK' : 'Đóng ĐK'}
                      </button>
                    )}
                    <button
                      type="button"
                      className={`btn btn-sm ${ev.moderation_status === 'locked' || ev.can_delete === false ? 'btn-ghost' : 'btn-danger'}`}
                      disabled={isBusy || ev.moderation_status === 'locked' || ev.can_delete === false}
                      title={
                        ev.moderation_status === 'locked'
                          ? 'Sự kiện đang bị Quản trị viên tạm khóa'
                          : ev.can_delete === false
                          ? ev.delete_block_reason || 'Không thể xóa sự kiện đã có dữ liệu điểm danh hoặc đang diễn ra'
                          : 'Xóa sự kiện'
                      }
                      onClick={() => handleDeleteEvent(ev)}
                    >
                      Xóa
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
          </>
        )}
        <Pagination
          page={page}
          totalItems={filteredEvents.length}
          pageSize={pageSize}
          onPageChange={setPage}
          onPageSizeChange={setPageSize}
          itemLabel="sự kiện"
        />
      </div>
    </>
  );
}
