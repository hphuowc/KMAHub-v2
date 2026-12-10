import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { KmaApi } from '../../core/api.js';
import { normalizeVietnamIso } from '../../core/config.js';
import { formatDateTimeVN, formatTimeOnly } from '../../core/dataStore.js';
import {
  extractCohort,
  compareVietnameseNames,
  isManualPhaseActive as checkManualPhaseActive,
  extractBulkCounts,
} from '../../core/listUtils.js';
import { useTableSelection } from '../../hooks/useTableSelection.js';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import Modal from '../../components/Modal.jsx';
import Pagination from '../../components/Pagination.jsx';
import BulkSelectionBar from '../../components/BulkSelectionBar.jsx';
import BtcEventContextBar from '../../components/BtcEventContextBar.jsx';
import ProtectedImage from '../../components/ProtectedImage.jsx';
import MonthYearFilter, {
  extractAvailableYears,
  matchesMonthYear,
} from '../../components/MonthYearFilter.jsx';

function getRowCohort(row) {
  return extractCohort(row) || extractCohort(row?.class_name);
}

const PHASE_LABELS = {
  CHECKIN: 'Check-in',
  MIDCHECK: 'Giữa giờ',
  CHECKOUT: 'Check-out',
  BOTH: 'Cả 2 lượt',
};

const DIR_LABELS = {
  LEFT: 'TRÁI',
  RIGHT: 'PHẢI',
};

function formatPhaseLabel(code) {
  return PHASE_LABELS[(code || '').toUpperCase()] || code || '—';
}

function formatDirectionLabel(code) {
  return DIR_LABELS[(code || '').toUpperCase()] || code || '';
}

export default function AttendancePage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const queryEventId = searchParams.get('eventId') || searchParams.get('event') || '';
  const queryTab = searchParams.get('tab') || '';
  const initialQueryEventIdRef = useRef(queryEventId);
  const reqSeqRef = useRef(0);
  const selectAllLogsRef = useRef(null);
  const selectAllMakeupsRef = useRef(null);
  const { toast, confirm, prompt } = useFeedback();

  const [events, setEvents] = useState([]);
  const [eventsLoading, setEventsLoading] = useState(true);
  const [selectedEventId, setSelectedEventId] = useState(queryEventId);
  const [viewMode, setViewMode] = useState(() => (queryTab === 'makeups' ? 'makeups' : 'logs')); // logs | makeups
  const [phaseTab, setPhaseTab] = useState('ALL');
  const [statusFilter, setStatusFilter] = useState('all');
  const [cohortFilter, setCohortFilter] = useState('all');
  const [classFilter, setClassFilter] = useState('all');
  const [sortBy, setSortBy] = useState('newest');
  const [monthFilter, setMonthFilter] = useState('');
  const [yearFilter, setYearFilter] = useState('');
  const [searchTerm, setSearchTerm] = useState('');
  const [logs, setLogs] = useState([]);
  const [makeups, setMakeups] = useState([]);
  const [loading, setLoading] = useState(true);
  const [bulkBusy, setBulkBusy] = useState(false);
  const [reviewBusy, setReviewBusy] = useState(false);
  const [modalItem, setModalItem] = useState(null);
  const [controllingPhase, setControllingPhase] = useState(false);
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);

  useEffect(() => {
    document.title = 'Điểm danh & Duyệt bù BTC — KMA Hub';
    let mounted = true;
    const initEventId = initialQueryEventIdRef.current;
    async function loadEvents() {
      setEventsLoading(true);
      try {
        const res = await KmaApi.get('/btc/events');
        const list = Array.isArray(res) ? res : [];
        if (!mounted) return;
        setEvents(list);
        setSelectedEventId((prev) => {
          if (initEventId && list.some((e) => e.id === initEventId)) return initEventId;
          if (prev && list.some((e) => e.id === prev)) return prev;
          return list[0]?.id || '';
        });
        if (!list.length) setLoading(false);
      } catch (err) {
        if (mounted) {
          toast.error(err.message || 'Không thể tải danh sách sự kiện BTC.');
          setLoading(false);
        }
      } finally {
        if (mounted) setEventsLoading(false);
      }
    }
    loadEvents();
    return () => {
      mounted = false;
    };
  }, [toast]);

  useEffect(() => {
    if (queryEventId && events.some((e) => e.id === queryEventId) && queryEventId !== selectedEventId) {
      setSelectedEventId(queryEventId);
      setPage(1);
    }
  }, [queryEventId, events, selectedEventId]);

  useEffect(() => {
    if (queryTab === 'makeups' || queryTab === 'logs') {
      setViewMode(queryTab);
      setPage(1);
    }
  }, [queryTab]);

  const loadRecords = useCallback(async () => {
    if (eventsLoading) return;
    if (!selectedEventId) {
      setLogs([]);
      setMakeups([]);
      setLoading(false);
      return;
    }
    const reqId = ++reqSeqRef.current;
    setLoading(true);
    try {
      const [attRes, mkRes] = await Promise.all([
        KmaApi.get(`/btc/attendance?event_id=${encodeURIComponent(selectedEventId)}`),
        KmaApi.get(`/btc/makeup?event_id=${encodeURIComponent(selectedEventId)}`),
      ]);
      if (reqSeqRef.current !== reqId) return;
      setLogs(Array.isArray(attRes) ? attRes : []);
      setMakeups(Array.isArray(mkRes) ? mkRes : []);
    } catch (err) {
      if (reqSeqRef.current !== reqId) return;
      setLogs([]);
      setMakeups([]);
      toast.error(err.message || 'Không thể tải dữ liệu điểm danh & đơn xin bù.');
    } finally {
      if (reqSeqRef.current === reqId) setLoading(false);
    }
  }, [eventsLoading, selectedEventId, toast]);

  useEffect(() => {
    loadRecords();
  }, [loadRecords]);

  const currentEvent = events.find((e) => e.id === selectedEventId) || events[0] || null;
  const isManualPhaseActive = checkManualPhaseActive(currentEvent);
  const canOpenKiosk = Boolean(
    selectedEventId &&
      currentEvent &&
      currentEvent.attendance_mode !== 'gps_only' &&
      currentEvent.moderation_status !== 'locked' &&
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
      const c = getRowCohort(r);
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
    const q = searchTerm.trim().toLowerCase();
    const list = logs.filter((r) => {
      const phaseOk = phaseTab === 'ALL' || r.check_type === phaseTab;
      const normalizedStatus =
        r.validation_status === 'VALID' || r.validation_status === 'MANUAL_APPROVED'
          ? 'valid'
          : r.validation_status === 'REJECTED'
          ? 'rejected'
          : 'review';
      const stOk = statusFilter === 'all' || normalizedStatus === statusFilter;
      const cohortOk = cohortFilter === 'all' || getRowCohort(r) === cohortFilter;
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
  }, [logs, phaseTab, statusFilter, cohortFilter, classFilter, monthFilter, yearFilter, searchTerm, sortRows]);

  const filteredMakeups = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    const list = makeups.filter((m) => {
      const stOk =
        statusFilter === 'all' ||
        (statusFilter === 'valid' && m.status === 'APPROVED') ||
        (statusFilter === 'review' && m.status === 'PENDING_REVIEW') ||
        (statusFilter === 'rejected' && m.status === 'REJECTED');
      const cohortOk = cohortFilter === 'all' || getRowCohort(m) === cohortFilter;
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
  }, [makeups, statusFilter, cohortFilter, classFilter, monthFilter, yearFilter, searchTerm, sortRows]);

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

  useEffect(() => {
    clearSelection();
  }, [viewMode, clearSelection]);

  useEffect(() => {
    if (viewMode === 'logs' && selectAllLogsRef.current) {
      selectAllLogsRef.current.indeterminate = somePageSelected;
    }
    if (viewMode === 'makeups' && selectAllMakeupsRef.current) {
      selectAllMakeupsRef.current.indeterminate = somePageSelected;
    }
  }, [viewMode, somePageSelected]);

  const handleSelectEvent = (nextId) => {
    setSelectedEventId(nextId);
    setSearchParams({ eventId: nextId, tab: viewMode });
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
      const refreshed = await KmaApi.get('/btc/events');
      if (Array.isArray(refreshed)) setEvents(refreshed);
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
      message: `Xác nhận duyệt lượt ${formatPhaseLabel(row.check_type)} cho sinh viên ${row.student_name} (${row.student_code}) thành HỢP LỆ?`,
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
        message: `Xác nhận phê duyệt ${ids.length} lượt điểm danh đã chọn thành HỢP LỆ? Các lượt đã xử lý trước đó sẽ tự động được bỏ qua.`,
        confirmText: `Duyệt ${ids.length} lượt`,
      });
      if (!ok) return;
    }

    const verb = action === 'approve' ? 'phê duyệt' : 'từ chối';
    setBulkBusy(true);
    try {
      let totalSucceeded = 0;
      let totalSkipped = 0;
      let totalFailed = 0;
      let lastRes = null;
      const CHUNK = 500;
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
        message: `Xác nhận phê duyệt ${ids.length} đơn điểm danh bù đã chọn? Các đơn đã xử lý trước đó sẽ tự động được bỏ qua.`,
        confirmText: `Duyệt ${ids.length} đơn`,
      });
      if (!ok) return;
    }

    const verb = action === 'approve' ? 'phê duyệt' : 'từ chối';
    setBulkBusy(true);
    try {
      let totalSucceeded = 0;
      let totalSkipped = 0;
      let lastRes = null;
      const CHUNK = 500;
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
        message: `Chấp thuận đơn bổ sung ${formatPhaseLabel(mk.check_type)} của ${mk.student_name} (${mk.student_code})?`,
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
    } finally {
      setReviewBusy(false);
    }
  };

  const compactBtn = { padding: '5px 9px', fontSize: 12.5 };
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
          <h1 style={{ fontSize: 26, fontWeight: 800, color: 'var(--color-text-primary)', marginBottom: currentEvent ? 4 : 0 }}>
            Quản lý điểm danh &amp; Duyệt bù
          </h1>
          {currentEvent && (
            <p style={{ color: 'var(--color-text-muted)', fontSize: 14 }}>
              {currentEvent.title} | {currentEvent.location_name}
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
          {canOpenKiosk && (
            <Link
              to={`/btc/events/${encodeURIComponent(selectedEventId)}/kiosk`}
              className="btn btn-primary btn-sm"
              style={{ whiteSpace: 'nowrap' }}
            >
              Mở màn hình Kiosk QR
            </Link>
          )}
        </div>
      </div>

      {selectedEventId && (
        <BtcEventContextBar
          eventId={selectedEventId}
          eventTitle={currentEvent?.title}
          activeTab="attendance"
          showKiosk={canOpenKiosk}
          canEdit={!isEventLocked}
        />
      )}

      {!eventsLoading && events.length === 0 ? (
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
      {/* BTC Quick Phase Control Strip */}
      {currentEvent && currentEvent.moderation_status !== 'locked' && currentEvent.status !== 'cancelled' && (
        <div className="card" style={{ marginBottom: 16 }}>
          <div
            className="card-body"
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              flexWrap: 'wrap',
              gap: 10,
              padding: '12px 18px',
            }}
          >
            <div style={{ fontSize: 13.5, color: 'var(--color-text-secondary)' }}>
              <strong>Điều khiển phiên nhanh:</strong>{' '}
              <span className="badge badge-neutral" style={{ marginLeft: 4 }}>
                {currentEvent.attendance_mode === 'gps_only' ? 'GPS ngoài trời' : 'Kiosk QR 5s'}
              </span>
              {isManualPhaseActive && (
                <span className="badge badge-success" style={{ marginLeft: 6 }}>
                  Đang mở {formatPhaseLabel(currentEvent.manual_phase)}
                </span>
              )}
            </div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <button
                type="button"
                className="btn btn-outline btn-sm"
                style={compactBtn}
                disabled={controllingPhase}
                onClick={() => handlePhaseControl('open', 'CHECKIN', 15)}
              >
                Mở Check-in (15p)
              </button>
              {currentEvent.midcheck_enabled && (
                <button
                  type="button"
                  className="btn btn-outline btn-sm"
                  style={compactBtn}
                  disabled={controllingPhase}
                  onClick={() => handlePhaseControl('open', 'MIDCHECK', 3)}
                >
                  Mở Giữa giờ (3p)
                </button>
              )}
              <button
                type="button"
                className="btn btn-primary btn-sm"
                style={{ ...compactBtn, background: '#C98618', borderColor: '#C98618' }}
                disabled={controllingPhase}
                onClick={() => handlePhaseControl('open', 'CHECKOUT', 7)}
              >
                Mở Check-out (7p)
              </button>
              {isManualPhaseActive && (
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  style={compactBtn}
                  disabled={controllingPhase}
                  onClick={() => handlePhaseControl('close')}
                >
                  Đóng phiên
                </button>
              )}
            </div>
          </div>
        </div>
      )}

      <div className="filter-tabs" style={{ marginBottom: 16 }}>
        <button
          type="button"
          className={`filter-tab${viewMode === 'logs' ? ' active' : ''}`}
          onClick={() => {
            setViewMode('logs');
            setPage(1);
          }}
        >
          Nhật ký điểm danh ({logs.length})
        </button>
        <button
          type="button"
          className={`filter-tab${viewMode === 'makeups' ? ' active' : ''}`}
          onClick={() => {
            setViewMode('makeups');
            setCohortFilter('all');
            setClassFilter('all');
            clearSelection();
            setPage(1);
          }}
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
        ) : (
          <>
            <div className="table-wrapper kma-desktop-table" style={{ border: 'none', borderRadius: 0 }}>
            {viewMode === 'logs' ? (
              <table>
                <thead>
                  <tr>
                    <th style={{ width: 40, textAlign: 'center' }}>
                      <input
                        ref={selectAllLogsRef}
                        type="checkbox"
                        aria-label="Chọn tất cả lượt điểm danh trên trang này"
                        checked={allPageSelected}
                        disabled={selectablePageItems.length === 0}
                        onChange={toggleSelectPage}
                        style={{ width: 16, height: 16, accentColor: 'var(--color-primary)', cursor: 'pointer' }}
                      />
                    </th>
                    <th>Sinh viên</th>
                    <th>Lượt / Giờ</th>
                    <th>GPS</th>
                    <th>Khuôn mặt</th>
                    <th>Trạng thái</th>
                    <th style={{ textAlign: 'right' }}>Thao tác</th>
                  </tr>
                </thead>
                <tbody>
                  {pagedRows.map((row) => {
                    const isReview =
                      row.validation_status === 'PENDING_REVIEW' || row.validation_status === 'INVALID';
                    const isValid =
                      row.validation_status === 'VALID' || row.validation_status === 'MANUAL_APPROVED';
                    const selectable = isLogSelectable(row);
                    const checked = selectedIds.has(row.id);
                    return (
                      <tr key={row.id} className={checked ? 'kma-row-selected' : undefined}>
                        <td style={{ textAlign: 'center' }}>
                          <input
                            type="checkbox"
                            aria-label={`Chọn lượt điểm danh của ${row.student_name}`}
                            checked={checked}
                            disabled={!selectable}
                            title={
                              !selectable
                                ? isEventLocked || row?.locked
                                  ? 'Sự kiện đang bị Admin tạm khóa kiểm duyệt'
                                  : 'Chỉ có thể chọn hàng loạt các lượt đang Chờ duyệt'
                                : undefined
                            }
                            onChange={() => toggleSelectRow(row.id)}
                            style={{
                              width: 16,
                              height: 16,
                              accentColor: 'var(--color-primary)',
                              cursor: selectable ? 'pointer' : 'not-allowed',
                            }}
                          />
                        </td>
                        <td>
                          <div style={{ fontWeight: 700 }}>{row.student_name}</div>
                          <div style={{ fontSize: 12.5, color: 'var(--color-text-muted)' }}>
                            {row.student_code} | {row.class_name || '—'}
                          </div>
                        </td>
                        <td style={{ whiteSpace: 'nowrap' }}>
                          <span className="badge badge-neutral">{formatPhaseLabel(row.check_type)}</span>{' '}
                          <span style={{ fontSize: 13, marginLeft: 4 }}>{formatTimeOnly(row.checked_at)}</span>
                        </td>
                        <td style={{ whiteSpace: 'nowrap' }}>
                          <span
                            style={{
                              fontWeight: 600,
                              color:
                                row.distance_meters == null
                                  ? 'var(--color-text-muted)'
                                  : row.gps_valid
                                  ? 'var(--color-success)'
                                  : 'var(--color-warning)',
                            }}
                          >
                            {row.distance_meters == null
                              ? row.validation_status === 'MANUAL_APPROVED'
                                ? 'Duyệt thủ công'
                                : '—'
                              : row.gps_valid
                              ? `Trong ${row.distance_meters}m`
                              : `Lệch ${row.distance_meters}m / ${row.radius_meters}m`}
                          </span>
                        </td>
                        <td style={{ whiteSpace: 'nowrap' }}>
                          <span
                            style={{
                              fontWeight: 600,
                              color:
                                row.face_match_percent == null
                                  ? 'var(--color-text-muted)'
                                  : row.face_valid
                                  ? 'var(--color-success)'
                                  : 'var(--color-error)',
                            }}
                          >
                            {row.face_match_percent != null
                              ? `${row.face_match_percent}%`
                              : row.validation_status === 'MANUAL_APPROVED'
                              ? 'Duyệt thủ công'
                              : '—'}
                          </span>
                          {row.liveness_score !== null && row.liveness_score !== undefined && (
                            <div
                              style={{
                                fontSize: 11.5,
                                color: row.liveness_passed ? 'var(--color-success)' : 'var(--color-warning)',
                              }}
                            >
                              {row.liveness_passed ? `Live ✓ (${row.liveness_score}%)` : `Liveness ${row.liveness_score}%`}
                            </div>
                          )}
                        </td>
                        <td>
                          <span
                            className={`badge ${
                              isValid ? 'badge-success' : isReview ? 'badge-warning' : 'badge-error'
                            }`}
                          >
                            {row.validation_status === 'VALID'
                              ? 'Hợp lệ'
                              : row.validation_status === 'MANUAL_APPROVED'
                              ? 'Đã duyệt bù'
                              : isReview
                              ? 'Chờ duyệt'
                              : 'Đã từ chối'}
                          </span>
                        </td>
                        <td style={{ textAlign: 'right' }}>
                          <div style={{ display: 'inline-flex', gap: 5, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                            <button
                              type="button"
                              className="btn btn-ghost btn-sm"
                              style={compactBtn}
                              onClick={() => setModalItem({ kind: 'log', data: row })}
                            >
                              Chi tiết
                            </button>
                            {isReview && (
                              <>
                                <button
                                  type="button"
                                  className="btn btn-primary btn-sm"
                                  style={compactBtn}
                                  disabled={isEventLocked || reviewBusy}
                                  title={isEventLocked ? 'Sự kiện đang bị Admin tạm khóa kiểm duyệt' : undefined}
                                  onClick={() => handleApproveLog(row)}
                                >
                                  Duyệt
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-danger btn-sm"
                                  style={compactBtn}
                                  disabled={isEventLocked || reviewBusy}
                                  title={isEventLocked ? 'Sự kiện đang bị Admin tạm khóa kiểm duyệt' : undefined}
                                  onClick={() => handleRejectLog(row)}
                                >
                                  Từ chối
                                </button>
                              </>
                            )}
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            ) : (
              <table>
                <thead>
                  <tr>
                    <th style={{ width: 40, textAlign: 'center' }}>
                      <input
                        ref={selectAllMakeupsRef}
                        type="checkbox"
                        aria-label="Chọn tất cả đơn điểm danh bù trên trang này"
                        checked={allPageSelected}
                        disabled={selectablePageItems.length === 0}
                        onChange={toggleSelectPage}
                        style={{ width: 16, height: 16, accentColor: 'var(--color-primary)', cursor: 'pointer' }}
                      />
                    </th>
                    <th>Sinh viên</th>
                    <th>Lượt xin bù</th>
                    <th>Thời gian gửi</th>
                    <th>Minh chứng</th>
                    <th>Trạng thái</th>
                    <th style={{ textAlign: 'right' }}>Thao tác</th>
                  </tr>
                </thead>
                <tbody>
                  {pagedRows.map((mk) => {
                    const selectable = isMakeupSelectable(mk);
                    const checked = selectedIds.has(mk.id);
                    return (
                    <tr key={mk.id} className={checked ? 'kma-row-selected' : undefined}>
                      <td style={{ textAlign: 'center' }}>
                        <input
                          type="checkbox"
                          aria-label={`Chọn đơn điểm danh bù của ${mk.student_name}`}
                          checked={checked}
                          disabled={!selectable}
                          title={
                            !selectable
                              ? isEventLocked
                                ? 'Sự kiện đang bị Admin tạm khóa kiểm duyệt'
                                : 'Chỉ có thể chọn hàng loạt các đơn đang Chờ duyệt'
                              : undefined
                          }
                          onChange={() => toggleSelectRow(mk.id)}
                          style={{
                            width: 16,
                            height: 16,
                            accentColor: 'var(--color-primary)',
                            cursor: selectable ? 'pointer' : 'not-allowed',
                          }}
                        />
                      </td>
                      <td>
                        <div style={{ fontWeight: 700 }}>{mk.student_name}</div>
                        <div style={{ fontSize: 12.5, color: 'var(--color-text-muted)' }}>
                          {mk.student_code} | {mk.class_name || '—'}
                        </div>
                      </td>
                      <td>
                        <span className="badge badge-neutral">{formatPhaseLabel(mk.check_type)}</span>
                      </td>
                      <td style={{ whiteSpace: 'nowrap', fontSize: 13 }}>{formatDateTimeVN(mk.submitted_at)}</td>
                      <td>{mk.evidences?.length || 0} ảnh</td>
                      <td>
                        <span
                          className={`badge ${
                            mk.status === 'APPROVED'
                              ? 'badge-success'
                              : mk.status === 'PENDING_REVIEW'
                              ? 'badge-warning'
                              : 'badge-error'
                          }`}
                        >
                          {mk.status === 'APPROVED'
                            ? 'Đã duyệt'
                            : mk.status === 'PENDING_REVIEW'
                            ? 'Chờ duyệt'
                            : 'Từ chối'}
                        </span>
                      </td>
                      <td style={{ textAlign: 'right' }}>
                        <div style={{ display: 'inline-flex', gap: 5, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            style={compactBtn}
                            onClick={() => setModalItem({ kind: 'makeup', data: mk })}
                          >
                            Xem đơn
                          </button>
                          {mk.status === 'PENDING_REVIEW' && (
                            <>
                              <button
                                type="button"
                                className="btn btn-primary btn-sm"
                                style={compactBtn}
                                disabled={isEventLocked || reviewBusy}
                                title={isEventLocked ? 'Sự kiện đang bị Admin tạm khóa kiểm duyệt' : undefined}
                                onClick={() => handleReviewMakeup(mk, 'APPROVED')}
                              >
                                Duyệt
                              </button>
                              <button
                                type="button"
                                className="btn btn-danger btn-sm"
                                style={compactBtn}
                                disabled={isEventLocked || reviewBusy}
                                title={isEventLocked ? 'Sự kiện đang bị Admin tạm khóa kiểm duyệt' : undefined}
                                onClick={() => handleReviewMakeup(mk, 'REJECTED')}
                              >
                                Từ chối
                              </button>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
            </div>

            <div className="kma-mobile-card-list">
              {viewMode === 'logs'
                ? pagedRows.map((row) => {
                    const isReview =
                      row.validation_status === 'PENDING_REVIEW' || row.validation_status === 'INVALID';
                    const isValid =
                      row.validation_status === 'VALID' || row.validation_status === 'MANUAL_APPROVED';
                    const selectable = isLogSelectable(row);
                    const checked = selectedIds.has(row.id);
                    return (
                      <article
                        key={row.id}
                        className={`kma-mobile-card${checked ? ' kma-row-selected' : ''}`}
                      >
                        <div className="kma-mobile-card-head">
                          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, minWidth: 0 }}>
                            <input
                              type="checkbox"
                              aria-label={`Chọn lượt điểm danh của ${row.student_name}`}
                              checked={checked}
                              disabled={!selectable}
                              onChange={() => toggleSelectRow(row.id)}
                              style={{
                                width: 18,
                                height: 18,
                                marginTop: 2,
                                flexShrink: 0,
                                accentColor: 'var(--color-primary)',
                              }}
                            />
                            <div style={{ minWidth: 0 }}>
                              <div className="kma-mobile-card-title">{row.student_name}</div>
                              <div className="kma-mobile-card-sub">
                                {row.student_code} · {row.class_name || '—'}
                              </div>
                            </div>
                          </div>
                          <span
                            className={`badge ${
                              isValid ? 'badge-success' : isReview ? 'badge-warning' : 'badge-error'
                            }`}
                          >
                            {row.validation_status === 'VALID'
                              ? 'Hợp lệ'
                              : row.validation_status === 'MANUAL_APPROVED'
                              ? 'Đã duyệt bù'
                              : isReview
                              ? 'Chờ duyệt'
                              : 'Đã từ chối'}
                          </span>
                        </div>

                        <div className="kma-mobile-card-kv-grid">
                          <div>
                            <span className="kma-mobile-kv-label">Lượt / Giờ</span>
                            <strong>
                              {formatPhaseLabel(row.check_type)} · {formatTimeOnly(row.checked_at)}
                            </strong>
                          </div>
                          <div>
                            <span className="kma-mobile-kv-label">GPS</span>
                            <strong
                              style={{
                                color:
                                  row.distance_meters == null
                                    ? 'var(--color-text-muted)'
                                    : row.gps_valid
                                    ? 'var(--color-success)'
                                    : 'var(--color-warning)',
                              }}
                            >
                              {row.distance_meters == null
                                ? row.validation_status === 'MANUAL_APPROVED'
                                  ? 'Thủ công'
                                  : '—'
                                : row.gps_valid
                                ? `Trong ${row.distance_meters}m`
                                : `Lệch ${row.distance_meters}m`}
                            </strong>
                          </div>
                          <div>
                            <span className="kma-mobile-kv-label">Khuôn mặt</span>
                            <strong
                              style={{
                                color:
                                  row.face_match_percent == null
                                    ? 'var(--color-text-muted)'
                                    : row.face_valid
                                    ? 'var(--color-success)'
                                    : 'var(--color-error)',
                              }}
                            >
                              {row.face_match_percent != null
                                ? `${row.face_match_percent}%`
                                : row.validation_status === 'MANUAL_APPROVED'
                                ? 'Thủ công'
                                : '—'}
                            </strong>
                          </div>
                        </div>

                        <div className="kma-mobile-card-actions">
                          <button
                            type="button"
                            className="btn btn-outline btn-sm"
                            onClick={() => setModalItem({ kind: 'log', data: row })}
                          >
                            Chi tiết
                          </button>
                          {isReview && (
                            <>
                              <button
                                type="button"
                                className="btn btn-primary btn-sm"
                                disabled={isEventLocked || reviewBusy}
                                onClick={() => handleApproveLog(row)}
                              >
                                Duyệt
                              </button>
                              <button
                                type="button"
                                className="btn btn-danger btn-sm"
                                disabled={isEventLocked || reviewBusy}
                                onClick={() => handleRejectLog(row)}
                              >
                                Từ chối
                              </button>
                            </>
                          )}
                        </div>
                      </article>
                    );
                  })
                : pagedRows.map((mk) => {
                    const selectable = isMakeupSelectable(mk);
                    const checked = selectedIds.has(mk.id);
                    return (
                      <article
                        key={mk.id}
                        className={`kma-mobile-card${checked ? ' kma-row-selected' : ''}`}
                      >
                        <div className="kma-mobile-card-head">
                          <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, minWidth: 0 }}>
                            <input
                              type="checkbox"
                              aria-label={`Chọn đơn điểm danh bù của ${mk.student_name}`}
                              checked={checked}
                              disabled={!selectable}
                              onChange={() => toggleSelectRow(mk.id)}
                              style={{
                                width: 18,
                                height: 18,
                                marginTop: 2,
                                flexShrink: 0,
                                accentColor: 'var(--color-primary)',
                              }}
                            />
                            <div style={{ minWidth: 0 }}>
                              <div className="kma-mobile-card-title">{mk.student_name}</div>
                              <div className="kma-mobile-card-sub">
                                {mk.student_code} · {mk.class_name || '—'}
                              </div>
                            </div>
                          </div>
                          <span
                            className={`badge ${
                              mk.status === 'APPROVED'
                                ? 'badge-success'
                                : mk.status === 'PENDING_REVIEW'
                                ? 'badge-warning'
                                : 'badge-error'
                            }`}
                          >
                            {mk.status === 'APPROVED'
                              ? 'Đã duyệt'
                              : mk.status === 'PENDING_REVIEW'
                              ? 'Chờ duyệt'
                              : 'Từ chối'}
                          </span>
                        </div>

                        <div className="kma-mobile-card-meta">
                          <div>
                            Lượt xin bù: <strong>{formatPhaseLabel(mk.check_type)}</strong> ·{' '}
                            {mk.evidences?.length || 0} ảnh minh chứng
                          </div>
                          <div>Gửi lúc: {formatDateTimeVN(mk.submitted_at)}</div>
                        </div>

                        <div className="kma-mobile-card-actions">
                          <button
                            type="button"
                            className="btn btn-outline btn-sm"
                            onClick={() => setModalItem({ kind: 'makeup', data: mk })}
                          >
                            Xem đơn
                          </button>
                          {mk.status === 'PENDING_REVIEW' && (
                            <>
                              <button
                                type="button"
                                className="btn btn-primary btn-sm"
                                disabled={isEventLocked || reviewBusy}
                                onClick={() => handleReviewMakeup(mk, 'APPROVED')}
                              >
                                Duyệt
                              </button>
                              <button
                                type="button"
                                className="btn btn-danger btn-sm"
                                disabled={isEventLocked || reviewBusy}
                                onClick={() => handleReviewMakeup(mk, 'REJECTED')}
                              >
                                Từ chối
                              </button>
                            </>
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
          totalItems={activeList.length}
          pageSize={pageSize}
          onPageChange={setPage}
          onPageSizeChange={(nextSize) => {
            setPageSize(nextSize);
            setPage(1);
          }}
          itemLabel={viewMode === 'logs' ? 'lượt điểm danh' : 'đơn điểm danh bù'}
        />
      </div>
        </>
      )}

      <Modal
        open={Boolean(modalItem)}
        onClose={() => setModalItem(null)}
        title={
          modalItem
            ? `${modalItem.kind === 'log' ? 'Hồ sơ điểm danh' : 'Đơn xin điểm danh bù'} · ${
                modalItem.data.student_name
              } (${modalItem.data.student_code})`
            : ''
        }
        subtitle={currentEvent?.title}
        maxWidth={modalItem?.kind === 'log' ? 860 : 620}
        footer={
          modalItem?.kind === 'log' &&
          (modalItem.data.validation_status === 'PENDING_REVIEW' ||
            modalItem.data.validation_status === 'INVALID') ? (
            <>
              <button
                type="button"
                className="btn btn-danger btn-sm"
                disabled={isEventLocked || reviewBusy}
                title={isEventLocked ? 'Sự kiện đang bị Admin tạm khóa kiểm duyệt' : undefined}
                onClick={() => handleRejectLog(modalItem.data)}
              >
                Từ chối
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={isEventLocked || reviewBusy}
                title={isEventLocked ? 'Sự kiện đang bị Admin tạm khóa kiểm duyệt' : undefined}
                onClick={() => handleApproveLog(modalItem.data)}
              >
                Phê duyệt hợp lệ
              </button>
            </>
          ) : modalItem?.kind === 'makeup' && modalItem.data.status === 'PENDING_REVIEW' ? (
            <>
              <button
                type="button"
                className="btn btn-danger btn-sm"
                disabled={isEventLocked || reviewBusy}
                title={isEventLocked ? 'Sự kiện đang bị Admin tạm khóa kiểm duyệt' : undefined}
                onClick={() => handleReviewMakeup(modalItem.data, 'REJECTED')}
              >
                Từ chối đơn
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={isEventLocked || reviewBusy}
                title={isEventLocked ? 'Sự kiện đang bị Admin tạm khóa kiểm duyệt' : undefined}
                onClick={() => handleReviewMakeup(modalItem.data, 'APPROVED')}
              >
                Phê duyệt đơn
              </button>
            </>
          ) : (
            <button type="button" className="btn btn-primary btn-sm" onClick={() => setModalItem(null)}>
              Đóng
            </button>
          )
        }
      >
        {modalItem?.kind === 'log' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12, fontSize: 14 }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
              <div>
                <strong>Lớp:</strong> {modalItem.data.class_name || '—'}
              </div>
              <div>
                <strong>Lượt:</strong> {formatPhaseLabel(modalItem.data.check_type)} ({formatDateTimeVN(modalItem.data.checked_at)})
              </div>
              <div>
                <strong>Chế độ:</strong>{' '}
                <span className="badge badge-neutral">
                  {modalItem.data.verification_mode === 'kiosk_qr' ? 'Kiosk QR 5s' : 'Định vị GPS'}
                </span>
              </div>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14 }}>
              <div>
                <strong>GPS:</strong>{' '}
                {modalItem.data.distance_meters != null
                  ? `${modalItem.data.distance_meters}m / ${modalItem.data.radius_meters}m`
                  : modalItem.data.validation_status === 'MANUAL_APPROVED'
                  ? 'Duyệt thủ công'
                  : '—'}
                {modalItem.data.gps_accuracy != null ? ` (±${Math.round(modalItem.data.gps_accuracy)}m)` : ''}
              </div>
              <div>
                <strong>Độ khớp khuôn mặt:</strong>{' '}
                {modalItem.data.face_match_percent != null
                  ? `${modalItem.data.face_match_percent}%`
                  : modalItem.data.validation_status === 'MANUAL_APPROVED'
                  ? 'Duyệt thủ công'
                  : '—'}
              </div>
              <div>
                <strong>Xác thực người thật:</strong>{' '}
                <span style={{ color: modalItem.data.liveness_passed ? 'var(--color-success)' : 'var(--color-warning)', fontWeight: 700 }}>
                  {modalItem.data.liveness_passed ? 'Đạt' : 'Cần kiểm tra'}
                  {modalItem.data.liveness_score != null ? ` (${modalItem.data.liveness_score}%)` : ''}
                </span>
                {modalItem.data.liveness_challenge ? ` | Quay ${formatDirectionLabel(modalItem.data.liveness_challenge)}` : ''}
              </div>
            </div>
            <div>
              <strong>Ghi chú hệ thống:</strong>
              <p style={{ color: 'var(--color-text-secondary)', marginTop: 4 }}>
                {modalItem.data.note || 'Không có ghi chú.'}
              </p>
            </div>

            {/* Side-by-side Visual Review */}
            {(modalItem.data.reference_face_url || modalItem.data.captured_image_url || modalItem.data.frame2_image_url) && (
              <div>
                <strong style={{ display: 'block', marginBottom: 8 }}>
                  Ảnh đối chiếu:
                </strong>
                <div className="face-review-grid">
                  {[
                    { label: 'Ảnh hồ sơ', url: modalItem.data.reference_face_url },
                    { label: 'Ảnh chính diện', url: modalItem.data.captured_image_url },
                    { label: 'Ảnh quay đầu', url: modalItem.data.frame2_image_url },
                  ].map((slot) => (
                    <div
                      key={slot.label}
                      style={{
                        border: '1px solid var(--color-border)',
                        borderRadius: 'var(--radius-md)',
                        padding: 8,
                        background: 'var(--color-bg-muted)',
                        textAlign: 'center',
                      }}
                    >
                      <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--color-text-secondary)', marginBottom: 6 }}>
                        {slot.label}
                      </div>
                      {slot.url ? (
                        <div
                          style={{
                            width: '100%',
                            height: 240,
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            overflow: 'hidden',
                            background: '#ffffff',
                            borderRadius: 8,
                          }}
                        >
                          <ProtectedImage
                            src={slot.url}
                            alt={slot.label}
                            style={{
                              maxWidth: '100%',
                              maxHeight: '100%',
                              objectFit: 'contain',
                              display: 'block',
                              margin: '0 auto',
                              cursor: 'pointer',
                            }}
                            onClick={() =>
                              KmaApi.openProtectedMedia(slot.url).catch(() =>
                                toast.error(`Không thể mở ${slot.label}.`)
                              )
                            }
                          />
                        </div>
                      ) : (
                        <div
                          style={{
                            height: 240,
                            display: 'grid',
                            placeItems: 'center',
                            fontSize: 12.5,
                            color: 'var(--color-text-muted)',
                            border: '1px dashed var(--color-border)',
                            borderRadius: 8,
                          }}
                        >
                          Chưa có ảnh
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
        {modalItem?.kind === 'makeup' && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10, fontSize: 14 }}>
            <div>
              <strong>Lượt thiếu:</strong> {formatPhaseLabel(modalItem.data.check_type)} | <strong>Gửi lúc:</strong>{' '}
              {formatDateTimeVN(modalItem.data.submitted_at)}
            </div>
            <div>
              <strong>Lý do giải trình:</strong>
              <p style={{ color: 'var(--color-text-secondary)', marginTop: 4 }}>{modalItem.data.reason}</p>
            </div>
            {Array.isArray(modalItem.data.evidences) && modalItem.data.evidences.length > 0 && (
              <div>
                <strong>Ảnh minh chứng ({modalItem.data.evidences.length}):</strong>
                <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', justifyContent: 'center', marginTop: 10 }}>
                  {modalItem.data.evidences.map((img) => (
                    <button
                      key={img.id}
                      type="button"
                      onClick={() =>
                        KmaApi.openProtectedMedia(img.image_url).catch(() =>
                          toast.error('Không thể mở ảnh minh chứng.')
                        )
                      }
                      style={{
                        padding: 4,
                        background: 'var(--color-bg-muted)',
                        border: '1px solid var(--color-border)',
                        borderRadius: 'var(--radius-md)',
                        cursor: 'pointer',
                        width: 170,
                        height: 170,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        overflow: 'hidden',
                      }}
                    >
                      <ProtectedImage
                        src={img.image_url}
                        alt={img.file_name || 'Ảnh minh chứng'}
                        style={{
                          maxWidth: '100%',
                          maxHeight: '100%',
                          objectFit: 'contain',
                          display: 'block',
                          margin: '0 auto',
                        }}
                      />
                    </button>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}
      </Modal>
    </div>
  );
}
