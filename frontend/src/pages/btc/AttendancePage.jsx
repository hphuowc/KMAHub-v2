import { useState, useEffect, useMemo, useCallback, useRef, useDeferredValue } from 'react';
import { Link } from 'react-router-dom';
import { KmaApi } from '../../core/api.js';
import { normalizeVietnamIso } from '../../core/config.js';
import {
  extractCohort,
  compareVietnameseNames,
  extractBulkCounts,
  phaseLabelVN,
} from '../../core/listUtils.js';
import { useBtcEventSelector } from '../../hooks/useBtcEventSelector.js';
import { useTableSelection } from '../../hooks/useTableSelection.js';
import { useLiveSync } from '../../hooks/useLiveSync.js';
import { useAuth } from '../../context/AuthContext.jsx';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import Pagination from '../../components/Pagination.jsx';
import BulkSelectionBar from '../../components/BulkSelectionBar.jsx';
import BtcEventContextBar from '../../components/BtcEventContextBar.jsx';
import PhaseControlBar from '../../components/PhaseControlBar.jsx';
import LoadErrorState from '../../components/LoadErrorState.jsx';
import MonthYearFilter, {
  extractAvailableYears,
  matchesMonthYear,
} from '../../components/MonthYearFilter.jsx';
import AttendanceReviewModal from './AttendanceReviewModal.jsx';
import AttendanceLogsView from './AttendanceLogsView.jsx';
import MakeupRequestsView from './MakeupRequestsView.jsx';

export default function AttendancePage() {
  const reqSeqRef = useRef(0);
  const onUrlEventSyncRef = useRef(null);
  const { user } = useAuth();
  const { toast, confirm, prompt } = useFeedback();

  const {
    events,
    eventsLoading,
    eventsLoadError,
    selectedEventId,
    currentEvent,
    selectEvent,
    loadEvents,
    searchParams,
    setSearchParams,
  } = useBtcEventSelector({
    errorMessage: 'Không thể tải danh sách sự kiện BTC.',
    onUrlEventSync: () => onUrlEventSyncRef.current?.(),
  });
  const queryTab = searchParams.get('tab') || '';

  const [viewMode, setViewMode] = useState(() => (queryTab === 'makeups' ? 'makeups' : 'logs')); // logs | makeups
  const [phaseTab, setPhaseTab] = useState('ALL');
  const [statusFilter, setStatusFilter] = useState('all');
  const [cohortFilter, setCohortFilter] = useState('all');
  const [classFilter, setClassFilter] = useState('all');
  const [sortBy, setSortBy] = useState('newest');
  const [monthFilter, setMonthFilter] = useState('');
  const [yearFilter, setYearFilter] = useState('');
  const [searchTerm, setSearchTerm] = useState('');
  const deferredSearchTerm = useDeferredValue(searchTerm);
  const [logs, setLogs] = useState([]);
  const [makeups, setMakeups] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);
  const [reviewBusy, setReviewBusy] = useState(false);
  const [modalItem, setModalItem] = useState(null);
  const [controllingPhase, setControllingPhase] = useState(false);
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);

  useEffect(() => {
    document.title = 'Điểm danh & Duyệt bù BTC — KMA Hub';
  }, []);

  useEffect(() => {
    if (queryTab === 'makeups' || queryTab === 'logs') {
      setViewMode(queryTab);
      onUrlEventSyncRef.current?.();
    }
  }, [queryTab]);

  const loadRecords = useCallback(async (silent = false) => {
    const isSilent = silent === true;
    if (eventsLoading) return;
    if (!selectedEventId || (eventsLoadError && events.length === 0)) {
      setLogs([]);
      setMakeups([]);
      if (!isSilent) setLoading(false);
      return;
    }
    const reqId = ++reqSeqRef.current;
    if (!isSilent) {
      setLoading(true);
      setLoadError('');
    }
    try {
      const [attRes, mkRes] = await Promise.all([
        KmaApi.get(`/btc/attendance?event_id=${encodeURIComponent(selectedEventId)}`),
        KmaApi.get(`/btc/makeup?event_id=${encodeURIComponent(selectedEventId)}`),
      ]);
      if (reqSeqRef.current !== reqId) return;
      setLogs(Array.isArray(attRes) ? attRes : []);
      setMakeups(Array.isArray(mkRes) ? mkRes : []);
      setLoadError('');
    } catch (err) {
      if (reqSeqRef.current !== reqId) return;
      if (!isSilent) {
        setLogs([]);
        setMakeups([]);
        const msg = err.message || 'Không thể tải dữ liệu điểm danh & đơn xin bù.';
        setLoadError(msg);
        toast.error(msg);
      }
    } finally {
      if (!isSilent && reqSeqRef.current === reqId) setLoading(false);
    }
  }, [eventsLoading, eventsLoadError, events.length, selectedEventId, toast]);

  useEffect(() => {
    loadRecords(false);
  }, [loadRecords]);

  const handleLiveSyncRecords = useCallback(() => {
    loadEvents(true);
    loadRecords(true);
  }, [loadEvents, loadRecords]);

  useLiveSync(handleLiveSyncRecords, {
    enabled: Boolean(selectedEventId) && !modalItem && !bulkBusy && !reviewBusy && !controllingPhase,
  });

  const canOpenKiosk = Boolean(
    selectedEventId &&
      currentEvent &&
      currentEvent.attendance_mode !== 'gps_only' &&
      currentEvent.moderation_status !== 'locked' &&
      currentEvent.status !== 'ended' &&
      currentEvent.status !== 'cancelled'
  );
  const isEventLocked = currentEvent?.moderation_status === 'locked';
  useEffect(() => {
    if (currentEvent && !currentEvent.midcheck_enabled && phaseTab === 'MIDCHECK') {
      setPhaseTab('ALL');
    }
  }, [currentEvent, phaseTab]);
  const pendingMakeupCount = makeups.filter((m) => m.status === 'PENDING_REVIEW').length;

  const availableYears = useMemo(() => {
    const items = viewMode === 'logs' ? logs : makeups;
    return extractAvailableYears(items, (r) => (viewMode === 'logs' ? r.checked_at : r.submitted_at));
  }, [viewMode, logs, makeups]);

  const cohortOptions = useMemo(() => {
    const items = viewMode === 'logs' ? logs : makeups;
    const set = new Set();
    items.forEach((r) => {
      const c = extractCohort(r);
      if (c) set.add(c);
    });
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'vi', { numeric: true }));
  }, [viewMode, logs, makeups]);

  const classOptions = useMemo(() => {
    const items = viewMode === 'logs' ? logs : makeups;
    const set = new Set();
    items.forEach((r) => {
      const cls = String(r.class_name || '').trim();
      if (cls && cls !== '—') set.add(cls);
    });
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'vi', { numeric: true }));
  }, [viewMode, logs, makeups]);

  const sortRows = useCallback(
    (list, dateGetter) => {
      const sorted = [...list];
      sorted.sort((a, b) => {
        if (sortBy === 'name_asc') {
          return compareVietnameseNames(a.student_name, b.student_name);
        }
        if (sortBy === 'name_desc') {
          return -compareVietnameseNames(a.student_name, b.student_name);
        }
        if (sortBy === 'code_asc') {
          return String(a.student_code || '').localeCompare(String(b.student_code || ''), 'vi', {
            numeric: true,
          });
        }
        if (sortBy === 'code_desc') {
          return String(b.student_code || '').localeCompare(String(a.student_code || ''), 'vi', {
            numeric: true,
          });
        }
        const tA = new Date(normalizeVietnamIso(dateGetter(a)) || 0).getTime() || 0;
        const tB = new Date(normalizeVietnamIso(dateGetter(b)) || 0).getTime() || 0;
        return tB - tA;
      });
      return sorted;
    },
    [sortBy]
  );

  const filteredLogs = useMemo(() => {
    const q = deferredSearchTerm.trim().toLowerCase();
    const list = logs.filter((r) => {
      const phaseOk = phaseTab === 'ALL' || r.check_type === phaseTab;
      const normalizedStatus =
        r.validation_status === 'VALID' || r.validation_status === 'MANUAL_APPROVED'
          ? 'valid'
          : r.validation_status === 'REJECTED'
          ? 'rejected'
          : 'review';
      const stOk = statusFilter === 'all' || normalizedStatus === statusFilter;
      const cohortOk = cohortFilter === 'all' || extractCohort(r) === cohortFilter;
      const classOk = classFilter === 'all' || (r.class_name || '') === classFilter;
      const dateOk = matchesMonthYear(r.checked_at, monthFilter, yearFilter);
      const qOk =
        !q ||
        (r.student_code || '').toLowerCase().includes(q) ||
        (r.student_name || '').toLowerCase().includes(q) ||
        (r.class_name || '').toLowerCase().includes(q);
      return phaseOk && stOk && cohortOk && classOk && dateOk && qOk;
    });
    return sortRows(list, (r) => r.checked_at);
  }, [logs, phaseTab, statusFilter, cohortFilter, classFilter, monthFilter, yearFilter, deferredSearchTerm, sortRows]);

  const filteredMakeups = useMemo(() => {
    const q = deferredSearchTerm.trim().toLowerCase();
    const list = makeups.filter((m) => {
      const stOk =
        statusFilter === 'all' ||
        (statusFilter === 'valid' && m.status === 'APPROVED') ||
        (statusFilter === 'review' && m.status === 'PENDING_REVIEW') ||
        (statusFilter === 'rejected' && m.status === 'REJECTED');
      const cohortOk = cohortFilter === 'all' || extractCohort(m) === cohortFilter;
      const classOk = classFilter === 'all' || (m.class_name || '') === classFilter;
      const dateOk = matchesMonthYear(m.submitted_at, monthFilter, yearFilter);
      const qOk =
        !q ||
        (m.student_code || '').toLowerCase().includes(q) ||
        (m.student_name || '').toLowerCase().includes(q) ||
        (m.class_name || '').toLowerCase().includes(q) ||
        (m.reason || '').toLowerCase().includes(q);
      return stOk && cohortOk && classOk && dateOk && qOk;
    });
    return sortRows(list, (m) => m.submitted_at);
  }, [makeups, statusFilter, cohortFilter, classFilter, monthFilter, yearFilter, deferredSearchTerm, sortRows]);

  const activeList = viewMode === 'logs' ? filteredLogs : filteredMakeups;

  const isLogSelectable = useCallback(
    (row) => !isEventLocked && !row?.locked && row?.validation_status === 'PENDING_REVIEW',
    [isEventLocked]
  );

  const isMakeupSelectable = useCallback(
    (mk) => !isEventLocked && mk?.status === 'PENDING_REVIEW',
    [isEventLocked]
  );

  const {
    page,
    setPage,
    pageSize,
    setPageSize,
    pagedItems: pagedRows,
    selectedIds,
    selectableItems: selectableFilteredItems,
    selectablePageItems: selectablePageItems,
    allPageSelected,
    somePageSelected,
    allFilteredSelected,
    toggleSelectPage,
    toggleSelectRow,
    selectAllFiltered,
    clearSelection,
  } = useTableSelection(activeList, {
    getId: (item) => item.id,
    isSelectable: viewMode === 'logs' ? isLogSelectable : isMakeupSelectable,
  });

  onUrlEventSyncRef.current = () => setPage(1);

  useEffect(() => {
    clearSelection();
  }, [viewMode, clearSelection]);

  const handleSelectEvent = (nextId) => {
    selectEvent(nextId, { tab: viewMode });
    setPhaseTab('ALL');
    setStatusFilter('all');
    setCohortFilter('all');
    setClassFilter('all');
    setMonthFilter('');
    setYearFilter('');
    setSearchTerm('');
    clearSelection();
    setPage(1);
  };

  const handlePhaseControl = async (action, phase = null, durationMinutes = 10) => {
    if (!selectedEventId || isEventLocked) return;
    setControllingPhase(true);
    try {
      const body =
        action === 'close'
          ? { action: 'close' }
          : { action: 'open', phase, duration_minutes: durationMinutes };
      const res = await KmaApi.post(`/btc/events/${encodeURIComponent(selectedEventId)}/phase-control`, body);
      toast.success(res?.message || 'Đã cập nhật phiên điểm danh.');
      await loadEvents(true);
    } catch (err) {
      toast.error(err.message || 'Không thể điều khiển phiên điểm danh.');
    } finally {
      setControllingPhase(false);
    }
  };

  const handleApproveLog = async (row) => {
    if (reviewBusy || isEventLocked) return;
    const ok = await confirm({
      title: 'Phê duyệt điểm danh ngoại lệ',
      message: (
        <>
          Xác nhận duyệt lượt{' '}
          <strong style={{ color: 'var(--color-text-primary)' }}>
            {phaseLabelVN(row.check_type, { short: true, fallback: row.check_type || '—' })}
          </strong>{' '}
          cho sinh viên{' '}
          <strong style={{ color: 'var(--color-text-primary)' }}>{row.student_name}</strong>{' '}
          (<strong style={{ color: 'var(--color-text-primary)' }}>{row.student_code}</strong>) thành
          HỢP LỆ?
        </>
      ),
      confirmText: 'Phê duyệt',
    });
    if (!ok) return;
    setReviewBusy(true);
    try {
      const res = await KmaApi.post(`/btc/attendance/${row.id}/approve`);
      toast.success(res?.message || 'Đã phê duyệt lượt điểm danh.');
      setModalItem(null);
      await loadRecords();
    } catch (err) {
      toast.error(err.message || 'Không thể phê duyệt điểm danh.');
      if (err?.status === 404 || err?.status === 409) {
        setModalItem(null);
        loadRecords(true);
      }
    } finally {
      setReviewBusy(false);
    }
  };

  const handleRejectLog = async (row) => {
    if (reviewBusy || isEventLocked) return;
    const reason = await prompt({
      title: `Từ chối điểm danh — ${row.student_name}`,
      message: 'Nhập lý do từ chối để thông báo lại cho sinh viên:',
      placeholder: 'Nhập lý do từ chối...',
      confirmText: 'Xác nhận từ chối',
    });
    if (!reason) return;
    setReviewBusy(true);
    try {
      const res = await KmaApi.post(`/btc/attendance/${row.id}/reject`, { reason });
      toast.warning(res?.message || 'Đã từ chối lượt điểm danh.');
      setModalItem(null);
      await loadRecords();
    } catch (err) {
      toast.error(err.message || 'Không thể từ chối điểm danh.');
      if (err?.status === 404 || err?.status === 409) {
        setModalItem(null);
        loadRecords(true);
      }
    } finally {
      setReviewBusy(false);
    }
  };

  const handleBulkReviewLogs = async (action) => {
    if (bulkBusy || isEventLocked) return;
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;

    let reason = null;
    if (action === 'reject') {
      reason = await prompt({
        title: `Từ chối hàng loạt (${ids.length} lượt điểm danh)`,
        message: 'Nhập lý do từ chối áp dụng cho các lượt điểm danh đã chọn:',
        placeholder: 'Nhập lý do từ chối...',
        confirmText: `Từ chối ${ids.length} lượt`,
      });
      if (!reason) return;
    } else {
      const ok = await confirm({
        title: 'Duyệt hàng loạt điểm danh',
        message: (
          <>
            Xác nhận phê duyệt{' '}
            <strong style={{ color: 'var(--color-text-primary)' }}>
              {ids.length} lượt điểm danh
            </strong>{' '}
            đã chọn thành HỢP LỆ? Các lượt đã xử lý trước đó sẽ tự động được bỏ qua.
          </>
        ),
        confirmText: `Duyệt ${ids.length} lượt`,
      });
      if (!ok) return;
    }

    const verb = action === 'approve' ? 'phê duyệt' : 'từ chối';
    setBulkBusy(true);
    let totalSucceeded = 0;
    let totalSkipped = 0;
    let totalFailed = 0;
    try {
      let lastRes = null;
      const CHUNK = 200;
      const totalChunks = Math.ceil(ids.length / CHUNK);

      for (let i = 0; i < ids.length; i += CHUNK) {
        const chunkIds = ids.slice(i, i + CHUNK);
        const res = await KmaApi.post('/btc/attendance/bulk-review', {
          action,
          attendance_ids: chunkIds,
          reason: action === 'reject' ? reason : undefined,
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
          ? `Không có lượt điểm danh nào được ${verb} (bỏ qua ${totalSkipped}${totalFailed > 0 ? `, lỗi ${totalFailed}` : ''}).`
          : `Đã ${verb} ${totalSucceeded} lượt điểm danh${totalSkipped > 0 ? `, bỏ qua ${totalSkipped} lượt` : ''}${totalFailed > 0 ? `, lỗi ${totalFailed}` : ''}.`;

      if (totalSucceeded === 0 && (totalSkipped > 0 || totalFailed > 0)) {
        toast.warning(combinedText);
      } else if (totalSkipped > 0 || totalFailed > 0) {
        toast.info(combinedText);
      } else {
        toast.success(combinedText);
      }
      clearSelection();
      await loadRecords();
    } catch (err) {
      if (totalSucceeded > 0) {
        await loadRecords();
      }
      toast.error(
        err.message ||
          (action === 'approve'
            ? 'Không thể phê duyệt hàng loạt.'
            : 'Không thể từ chối hàng loạt.')
      );
    } finally {
      setBulkBusy(false);
    }
  };

  const handleBulkReviewMakeups = async (action) => {
    if (bulkBusy || isEventLocked) return;
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;

    let reason = undefined;
    if (action === 'reject') {
      reason = await prompt({
        title: `Từ chối hàng loạt (${ids.length} đơn điểm danh bù)`,
        message: 'Nhập lý do từ chối áp dụng cho các đơn điểm danh bù đã chọn:',
        placeholder: 'Nhập lý do từ chối...',
        confirmText: `Từ chối ${ids.length} đơn`,
      });
      if (!reason) return;
    } else {
      const ok = await confirm({
        title: 'Duyệt hàng loạt đơn điểm danh bù',
        message: (
          <>
            Xác nhận phê duyệt{' '}
            <strong style={{ color: 'var(--color-text-primary)' }}>
              {ids.length} đơn điểm danh bù
            </strong>{' '}
            đã chọn? Các đơn đã xử lý trước đó sẽ tự động được bỏ qua.
          </>
        ),
        confirmText: `Duyệt ${ids.length} đơn`,
      });
      if (!ok) return;
    }

    const verb = action === 'approve' ? 'phê duyệt' : 'từ chối';
    setBulkBusy(true);
    let totalSucceeded = 0;
    let totalSkipped = 0;
    try {
      let lastRes = null;
      const CHUNK = 200;
      const totalChunks = Math.ceil(ids.length / CHUNK);

      for (let i = 0; i < ids.length; i += CHUNK) {
        const chunkIds = ids.slice(i, i + CHUNK);
        const res = await KmaApi.post('/btc/makeup/bulk-review', {
          makeup_ids: chunkIds,
          action,
          ...(action === 'reject' ? { reason } : {}),
        });
        lastRes = res;
        const counts = extractBulkCounts(res);
        totalSucceeded += counts.succeededCount;
        totalSkipped += counts.skippedCount;
      }

      const combinedText =
        totalChunks === 1 && lastRes?.message
          ? lastRes.message
          : totalSucceeded === 0 && totalSkipped > 0
          ? `Không có đơn điểm danh bù nào được ${verb} (bỏ qua ${totalSkipped}).`
          : `Đã ${verb} ${totalSucceeded} đơn điểm danh bù${totalSkipped > 0 ? `, bỏ qua ${totalSkipped} đơn` : ''}.`;

      if (totalSucceeded === 0 && totalSkipped > 0) {
        toast.warning(combinedText);
      } else if (totalSkipped > 0) {
        toast.info(combinedText);
      } else {
        toast.success(combinedText);
      }
      clearSelection();
      await loadRecords();
    } catch (err) {
      if (totalSucceeded > 0) {
        await loadRecords();
      }
      toast.error(
        err.message ||
          (action === 'approve'
            ? 'Không thể phê duyệt hàng loạt đơn điểm danh bù.'
            : 'Không thể từ chối hàng loạt đơn điểm danh bù.')
      );
    } finally {
      setBulkBusy(false);
    }
  };

  const handleReviewMakeup = async (mk, decision) => {
    if (reviewBusy || isEventLocked) return;
    let note = '';
    if (decision === 'REJECTED') {
      note = await prompt({
        title: `Từ chối đơn bù — ${mk.student_name}`,
        message: 'Nhập lý do từ chối đơn điểm danh bù:',
        placeholder: 'Nhập lý do từ chối...',
        confirmText: 'Xác nhận từ chối',
      });
      if (!note) return;
    } else {
      const ok = await confirm({
        title: 'Phê duyệt đơn điểm danh bù',
        message: (
          <>
            Chấp thuận đơn bổ sung{' '}
            <strong style={{ color: 'var(--color-text-primary)' }}>
              {phaseLabelVN(mk.check_type, { short: true, fallback: mk.check_type || '—' })}
            </strong>{' '}
            của <strong style={{ color: 'var(--color-text-primary)' }}>{mk.student_name}</strong>{' '}
            (<strong style={{ color: 'var(--color-text-primary)' }}>{mk.student_code}</strong>)?
          </>
        ),
        confirmText: 'Phê duyệt',
      });
      if (!ok) return;
      note = 'Đã kiểm tra minh chứng và chấp thuận điểm danh bù.';
    }

    setReviewBusy(true);
    try {
      const res = await KmaApi.post(`/btc/makeup/${mk.id}/review`, {
        status: decision,
        review_note: note,
      });
      toast.success(res?.message || 'Đã xử lý đơn điểm danh bù.');
      setModalItem(null);
      await loadRecords();
    } catch (err) {
      toast.error(err.message || 'Không thể xử lý đơn điểm danh bù.');
      if (err?.status === 404 || err?.status === 409) {
        setModalItem(null);
        loadRecords(true);
      }
    } finally {
      setReviewBusy(false);
    }
  };

  const switchViewMode = (nextMode) => {
    setViewMode(nextMode);
    setCohortFilter('all');
    setClassFilter('all');
    clearSelection();
    setPage(1);
    setSearchParams(
      (prev) => {
        const next = new URLSearchParams(prev);
        if (nextMode === 'makeups') next.set('tab', 'makeups');
        else next.delete('tab');
        return next;
      },
      { replace: true }
    );
  };

  const activeFilterCount =
    (cohortFilter !== 'all' ? 1 : 0) +
    (classFilter !== 'all' ? 1 : 0) +
    (statusFilter !== 'all' ? 1 : 0) +
    (sortBy !== 'newest' ? 1 : 0) +
    (monthFilter ? 1 : 0) +
    (yearFilter ? 1 : 0);

  return (
    <div className="btc-attendance-page">
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'flex-start',
          marginBottom: 20,
          flexWrap: 'wrap',
          gap: 12,
        }}
      >
        <div>
          <h1 style={{ fontSize: 26, fontWeight: 800, color: 'var(--color-text-primary)', marginBottom: currentEvent?.location_name ? 4 : 0 }}>
            Quản lý điểm danh &amp; Duyệt bù
          </h1>
          {currentEvent?.location_name && (
            <p style={{ color: 'var(--color-text-muted)', fontSize: 14, margin: 0 }}>
              Địa điểm: {currentEvent.location_name}
            </p>
          )}
        </div>

        <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
          <select
            className="form-select"
            style={{ minWidth: 260, maxWidth: 340 }}
            aria-label="Chọn sự kiện điểm danh"
            value={selectedEventId}
            onChange={(e) => handleSelectEvent(e.target.value)}
          >
            {eventsLoading ? (
              <option value="">Đang tải sự kiện...</option>
            ) : events.length === 0 ? (
              <option value="">Chưa có sự kiện nào</option>
            ) : (
              events.map((ev) => (
                <option key={ev.id} value={ev.id}>
                  {ev.title}
                </option>
              ))
            )}
          </select>
        </div>
      </div>

      {currentEvent && (
        <BtcEventContextBar
          eventId={currentEvent.id}
          eventTitle={currentEvent.title}
          activeTab="attendance"
          showKiosk={canOpenKiosk}
          canEdit={!isEventLocked}
        />
      )}

      {!eventsLoading && eventsLoadError && events.length === 0 ? (
        <div className="card">
          <LoadErrorState message={eventsLoadError} onRetry={() => loadEvents(false)} />
        </div>
      ) : !eventsLoading && events.length === 0 ? (
        <div className="card">
          <div className="kma-table-empty">
            <div style={{ fontWeight: 700, color: 'var(--color-text-primary)', marginBottom: 6 }}>
              Đơn vị chưa có sự kiện nào
            </div>
            <div style={{ marginBottom: 14 }}>
              Tạo sự kiện đầu tiên để mở phiên điểm danh, chiếu mã QR hội trường và duyệt đơn điểm danh bù.
            </div>
            <Link to="/btc/event-create" className="btn btn-primary btn-sm">
              + Tạo sự kiện mới
            </Link>
          </div>
        </div>
      ) : (
        <>
      {/* Unified BTC Quick Phase Control Bar */}
      {currentEvent && (
        <PhaseControlBar
          event={currentEvent}
          midcheckDurationMin={Number(currentEvent.midcheck_duration_minutes) || 3}
          controlling={controllingPhase}
          onControl={handlePhaseControl}
          role={user?.role}
          compact
        />
      )}

      <div className="filter-tabs" style={{ marginBottom: 16 }}>
        <button
          type="button"
          className={`filter-tab${viewMode === 'logs' ? ' active' : ''}`}
          onClick={() => switchViewMode('logs')}
        >
          Nhật ký điểm danh ({logs.length})
        </button>
        <button
          type="button"
          className={`filter-tab${viewMode === 'makeups' ? ' active' : ''}`}
          onClick={() => switchViewMode('makeups')}
        >
          Đơn điểm danh bù ({makeups.length}
          {pendingMakeupCount > 0 ? ` | ${pendingMakeupCount} chờ duyệt` : ''})
        </button>
      </div>

      <div className="card" style={{ marginBottom: 20 }}>
        <div
          className="card-body"
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 12,
          }}
        >
          <div
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 10,
              flexWrap: 'wrap',
            }}
          >
            {viewMode === 'logs' ? (
              <div className="filter-tabs">
                {[
                  { key: 'ALL', label: 'Tất cả lượt' },
                  { key: 'CHECKIN', label: 'Check-in' },
                  ...(currentEvent?.midcheck_enabled ? [{ key: 'MIDCHECK', label: 'Giữa giờ' }] : []),
                  { key: 'CHECKOUT', label: 'Check-out' },
                ].map((t) => (
                  <button
                    key={t.key}
                    type="button"
                    className={`filter-tab${phaseTab === t.key ? ' active' : ''}`}
                    onClick={() => {
                      setPhaseTab(t.key);
                      setPage(1);
                    }}
                  >
                    {t.label}
                  </button>
                ))}
              </div>
            ) : (
              <div />
            )}

            <input
              type="text"
              className="form-input"
              style={{ maxWidth: 290, flex: '1 1 220px' }}
              placeholder="Tìm theo mã sinh viên, họ tên, lớp"
              value={searchTerm}
              onChange={(e) => {
                setSearchTerm(e.target.value);
                setPage(1);
              }}
            />
          </div>

          <button
            type="button"
            className="kma-mobile-filter-toggle"
            aria-expanded={mobileFiltersOpen}
            onClick={() => setMobileFiltersOpen((prev) => !prev)}
          >
            <span>{mobileFiltersOpen ? 'Ẩn bộ lọc nâng cao' : 'Bộ lọc nâng cao'}</span>
            {activeFilterCount > 0 && (
              <span className="kma-filter-count-badge">{activeFilterCount}</span>
            )}
          </button>

          <div
            className={`kma-mobile-filter-panel${mobileFiltersOpen ? ' is-open' : ''}`}
            style={{ gap: 8, alignItems: 'center', flexWrap: 'wrap' }}
          >
            <select
              className="form-select"
              style={{ width: 135 }}
              aria-label="Lọc theo khóa"
              value={cohortFilter}
              onChange={(e) => {
                setCohortFilter(e.target.value);
                setPage(1);
              }}
            >
              <option value="all">Tất cả khóa</option>
              {cohortOptions.map((c) => (
                <option key={c} value={c}>
                  Khóa {c}
                </option>
              ))}
            </select>

            <select
              className="form-select"
              style={{ width: 145 }}
              aria-label="Lọc theo lớp"
              value={classFilter}
              onChange={(e) => {
                setClassFilter(e.target.value);
                setPage(1);
              }}
            >
              <option value="all">Tất cả lớp</option>
              {classOptions.map((cls) => (
                <option key={cls} value={cls}>
                  {cls}
                </option>
              ))}
            </select>

            <select
              className="form-select"
              style={{ width: 170 }}
              aria-label="Lọc trạng thái điểm danh"
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value);
                setPage(1);
              }}
            >
              <option value="all">Mọi trạng thái</option>
              <option value="valid">Hợp lệ / Đã duyệt</option>
              <option value="review">Chờ duyệt / Ngoại lệ</option>
              <option value="rejected">Đã từ chối</option>
            </select>

            <select
              className="form-select"
              style={{ width: 195 }}
              aria-label="Sắp xếp danh sách"
              value={sortBy}
              onChange={(e) => {
                setSortBy(e.target.value);
                setPage(1);
              }}
            >
              <option value="newest">Sắp xếp: Mới nhất</option>
              <option value="name_asc">Tên (A → Z)</option>
              <option value="name_desc">Tên (Z → A)</option>
              <option value="code_asc">Mã sinh viên (Tăng dần)</option>
              <option value="code_desc">Mã sinh viên (Giảm dần)</option>
            </select>

            <MonthYearFilter
              month={monthFilter}
              year={yearFilter}
              years={availableYears}
              onMonthChange={(v) => {
                setMonthFilter(v);
                setPage(1);
              }}
              onYearChange={(v) => {
                setYearFilter(v);
                setPage(1);
              }}
            />
          </div>
        </div>
      </div>

      <BulkSelectionBar
        selectedCount={selectedIds.size}
        pageSelectableCount={selectablePageItems.length}
        totalFilteredSelectableCount={selectableFilteredItems.length}
        allPageSelected={allPageSelected}
        allFilteredSelected={allFilteredSelected}
        onSelectAllFiltered={selectAllFiltered}
        onClearSelection={clearSelection}
        itemLabel={viewMode === 'logs' ? 'lượt điểm danh' : 'đơn điểm danh bù'}
      >
        {viewMode === 'logs' ? (
          <>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={bulkBusy}
              onClick={() => handleBulkReviewLogs('approve')}
            >
              Duyệt hàng loạt
            </button>
            <button
              type="button"
              className="btn btn-danger btn-sm"
              disabled={bulkBusy}
              onClick={() => handleBulkReviewLogs('reject')}
            >
              Từ chối hàng loạt
            </button>
          </>
        ) : (
          <>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={bulkBusy}
              onClick={() => handleBulkReviewMakeups('approve')}
            >
              Duyệt đã chọn
            </button>
            <button
              type="button"
              className="btn btn-danger btn-sm"
              disabled={bulkBusy}
              onClick={() => handleBulkReviewMakeups('reject')}
            >
              Từ chối đã chọn
            </button>
          </>
        )}
      </BulkSelectionBar>

      <div className="card">
        {loading ? (
          <div className="kma-table-empty">
            {viewMode === 'logs' ? 'Đang tải dữ liệu điểm danh...' : 'Đang tải đơn xin điểm danh bù...'}
          </div>
        ) : loadError && logs.length === 0 && makeups.length === 0 ? (
          <LoadErrorState message={loadError} onRetry={loadRecords} />
        ) : pagedRows.length === 0 ? (
          <div className="kma-table-empty">
            {viewMode === 'logs'
              ? logs.length === 0
                ? 'Chưa có lượt điểm danh nào cho sự kiện này.'
                : 'Không có lượt điểm danh nào phù hợp bộ lọc.'
              : makeups.length === 0
              ? 'Chưa có đơn điểm danh bù nào cho sự kiện này.'
              : 'Không có đơn điểm danh bù nào phù hợp bộ lọc.'}
          </div>
        ) : viewMode === 'logs' ? (
          <AttendanceLogsView
            rows={pagedRows}
            selectedIds={selectedIds}
            allPageSelected={allPageSelected}
            somePageSelected={somePageSelected}
            selectablePageCount={selectablePageItems.length}
            isRowSelectable={isLogSelectable}
            isEventLocked={isEventLocked}
            reviewBusy={reviewBusy}
            onToggleSelectPage={toggleSelectPage}
            onToggleSelectRow={toggleSelectRow}
            onInspectRow={(row) => setModalItem({ kind: 'log', data: row })}
            onApproveLog={handleApproveLog}
            onRejectLog={handleRejectLog}
          />
        ) : (
          <MakeupRequestsView
            rows={pagedRows}
            selectedIds={selectedIds}
            allPageSelected={allPageSelected}
            somePageSelected={somePageSelected}
            selectablePageCount={selectablePageItems.length}
            isRowSelectable={isMakeupSelectable}
            isEventLocked={isEventLocked}
            reviewBusy={reviewBusy}
            onToggleSelectPage={toggleSelectPage}
            onToggleSelectRow={toggleSelectRow}
            onInspectRow={(mk) => setModalItem({ kind: 'makeup', data: mk })}
            onReviewMakeup={handleReviewMakeup}
          />
        )}
        <Pagination
          page={page}
          totalItems={activeList.length}
          pageSize={pageSize}
          onPageChange={setPage}
          onPageSizeChange={setPageSize}
          itemLabel={viewMode === 'logs' ? 'lượt điểm danh' : 'đơn điểm danh bù'}
        />
      </div>
        </>
      )}

      <AttendanceReviewModal
        modalItem={modalItem}
        eventTitle={currentEvent?.title}
        isEventLocked={isEventLocked}
        reviewBusy={reviewBusy}
        onClose={() => setModalItem(null)}
        onApproveLog={handleApproveLog}
        onRejectLog={handleRejectLog}
        onReviewMakeup={handleReviewMakeup}
      />
    </div>
  );
}
