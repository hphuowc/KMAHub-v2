import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { KmaApi } from '../../core/api.js';
import { formatDateTimeVN, formatTimeOnly } from '../../core/dataStore.js';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import Modal from '../../components/Modal.jsx';
import Pagination from '../../components/Pagination.jsx';
import ProtectedImage from '../../components/ProtectedImage.jsx';
import MonthYearFilter, {
  extractAvailableYears,
  matchesMonthYear,
} from '../../components/MonthYearFilter.jsx';

const PAGE_SIZE = 6;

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
  const initialEventRef = useRef(searchParams.get('event') || '');
  const { toast, confirm, prompt } = useFeedback();

  const [events, setEvents] = useState([]);
  const [eventsLoading, setEventsLoading] = useState(true);
  const [selectedEventId, setSelectedEventId] = useState(initialEventRef.current);
  const [viewMode, setViewMode] = useState('logs'); // logs | makeups
  const [phaseTab, setPhaseTab] = useState('ALL');
  const [statusFilter, setStatusFilter] = useState('all');
  const [monthFilter, setMonthFilter] = useState('');
  const [yearFilter, setYearFilter] = useState('');
  const [searchTerm, setSearchTerm] = useState('');
  const [logs, setLogs] = useState([]);
  const [makeups, setMakeups] = useState([]);
  const [loading, setLoading] = useState(true);
  const [page, setPage] = useState(1);
  const [modalItem, setModalItem] = useState(null);
  const [controllingPhase, setControllingPhase] = useState(false);

  useEffect(() => {
    document.title = 'Điểm danh & Duyệt bù BTC — KMA Hub';
    let mounted = true;
    async function loadEvents() {
      setEventsLoading(true);
      try {
        const res = await KmaApi.get('/btc/events');
        const list = Array.isArray(res) ? res : [];
        if (!mounted) return;
        setEvents(list);
        const reqId = initialEventRef.current;
        if (reqId && list.some((e) => e.id === reqId)) {
          setSelectedEventId(reqId);
        } else if (list[0]) {
          setSelectedEventId(list[0].id);
        } else {
          setSelectedEventId('');
          setLoading(false);
        }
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

  const loadRecords = useCallback(async () => {
    if (eventsLoading) return;
    if (!selectedEventId) {
      setLogs([]);
      setMakeups([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const [attRes, mkRes] = await Promise.all([
        KmaApi.get(`/btc/attendance?event_id=${encodeURIComponent(selectedEventId)}`),
        KmaApi.get(`/btc/makeup?event_id=${encodeURIComponent(selectedEventId)}`),
      ]);
      setLogs(Array.isArray(attRes) ? attRes : []);
      setMakeups(Array.isArray(mkRes) ? mkRes : []);
    } catch (err) {
      toast.error(err.message || 'Không thể tải dữ liệu điểm danh & đơn xin bù.');
    } finally {
      setLoading(false);
    }
  }, [eventsLoading, selectedEventId, toast]);

  useEffect(() => {
    loadRecords();
  }, [loadRecords]);

  const currentEvent = events.find((e) => e.id === selectedEventId) || events[0] || null;
  const pendingMakeupCount = makeups.filter((m) => m.status === 'PENDING_REVIEW').length;

  const availableYears = useMemo(() => {
    const items = viewMode === 'logs' ? logs : makeups;
    return extractAvailableYears(items, (r) => (viewMode === 'logs' ? r.checked_at : r.submitted_at));
  }, [viewMode, logs, makeups]);

  const filteredLogs = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return logs.filter((r) => {
      const phaseOk = phaseTab === 'ALL' || r.check_type === phaseTab;
      const normalizedStatus =
        r.validation_status === 'VALID' || r.validation_status === 'MANUAL_APPROVED'
          ? 'valid'
          : r.validation_status === 'REJECTED'
          ? 'rejected'
          : 'review';
      const stOk = statusFilter === 'all' || normalizedStatus === statusFilter;
      const dateOk = matchesMonthYear(r.checked_at, monthFilter, yearFilter);
      const qOk =
        !q ||
        (r.student_code || '').toLowerCase().includes(q) ||
        (r.student_name || '').toLowerCase().includes(q) ||
        (r.class_name || '').toLowerCase().includes(q);
      return phaseOk && stOk && dateOk && qOk;
    });
  }, [logs, phaseTab, statusFilter, monthFilter, yearFilter, searchTerm]);

  const filteredMakeups = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return makeups.filter((m) => {
      const stOk =
        statusFilter === 'all' ||
        (statusFilter === 'valid' && m.status === 'APPROVED') ||
        (statusFilter === 'review' && m.status === 'PENDING_REVIEW') ||
        (statusFilter === 'rejected' && m.status === 'REJECTED');
      const dateOk = matchesMonthYear(m.submitted_at, monthFilter, yearFilter);
      const qOk =
        !q ||
        (m.student_code || '').toLowerCase().includes(q) ||
        (m.student_name || '').toLowerCase().includes(q) ||
        (m.reason || '').toLowerCase().includes(q);
      return stOk && dateOk && qOk;
    });
  }, [makeups, statusFilter, monthFilter, yearFilter, searchTerm]);

  const activeList = viewMode === 'logs' ? filteredLogs : filteredMakeups;
  const pagedRows = useMemo(() => {
    const start = (page - 1) * PAGE_SIZE;
    return activeList.slice(start, start + PAGE_SIZE);
  }, [activeList, page]);

  const handleSelectEvent = (nextId) => {
    setSelectedEventId(nextId);
    setSearchParams({ event: nextId });
    setPage(1);
  };

  const handlePhaseControl = async (action, phase = null, durationMinutes = 10) => {
    if (!selectedEventId) return;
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
    const ok = await confirm({
      title: 'Phê duyệt điểm danh ngoại lệ',
      message: `Xác nhận duyệt lượt ${formatPhaseLabel(row.check_type)} cho sinh viên ${row.student_name} (${row.student_code}) thành HỢP LỆ?`,
      confirmText: 'Phê duyệt',
    });
    if (!ok) return;
    try {
      const res = await KmaApi.post(`/btc/attendance/${row.id}/approve`);
      toast.success(res?.message || 'Đã phê duyệt lượt điểm danh.');
      setModalItem(null);
      await loadRecords();
    } catch (err) {
      toast.error(err.message || 'Không thể phê duyệt điểm danh.');
    }
  };

  const handleRejectLog = async (row) => {
    const reason = await prompt({
      title: `Từ chối điểm danh — ${row.student_name}`,
      message: 'Nhập lý do từ chối để thông báo lại cho sinh viên:',
      defaultValue: 'Không đủ bằng chứng có mặt tại sự kiện',
      confirmText: 'Xác nhận từ chối',
    });
    if (!reason) return;
    try {
      const res = await KmaApi.post(
        `/btc/attendance/${row.id}/reject?reason=${encodeURIComponent(reason)}`
      );
      toast.warning(res?.message || 'Đã từ chối lượt điểm danh.');
      setModalItem(null);
      await loadRecords();
    } catch (err) {
      toast.error(err.message || 'Không thể từ chối điểm danh.');
    }
  };

  const handleReviewMakeup = async (mk, decision) => {
    let note = '';
    if (decision === 'REJECTED') {
      note = await prompt({
        title: `Từ chối đơn bù — ${mk.student_name}`,
        message: 'Nhập lý do từ chối đơn điểm danh bù:',
        defaultValue: 'Ảnh minh chứng chưa thể hiện rõ sự tham gia tại hội trường',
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
    }
  };

  const compactBtn = { padding: '5px 9px', fontSize: 12.5 };

  return (
    <div className="btc-attendance-page">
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
        <div>
          <h1 style={{ fontSize: 26, fontWeight: 800, color: 'var(--color-text-primary)', marginBottom: currentEvent ? 4 : 0 }}>
            Quản lý điểm danh &amp; Duyệt bù
          </h1>
          {currentEvent && (
            <p style={{ color: 'var(--color-text-muted)', fontSize: 14 }}>
              {currentEvent.title} • {currentEvent.location_name}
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
          {selectedEventId && (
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

      {/* BTC 1-Click Flexible Phase Control Strip */}
      {currentEvent && currentEvent.moderation_status !== 'locked' && (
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
              {currentEvent.manual_phase && (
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
              <button
                type="button"
                className="btn btn-outline btn-sm"
                style={compactBtn}
                disabled={controllingPhase}
                onClick={() => handlePhaseControl('open', 'MIDCHECK', 3)}
              >
                Mở Giữa giờ (3p)
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                style={{ ...compactBtn, background: '#C98618', borderColor: '#C98618' }}
                disabled={controllingPhase}
                onClick={() => handlePhaseControl('open', 'CHECKOUT', 7)}
              >
                Mở Check-out (7p)
              </button>
              {currentEvent.manual_phase && (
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
            setPage(1);
          }}
        >
          Đơn điểm danh bù ({makeups.length}
          {pendingMakeupCount > 0 ? ` • ${pendingMakeupCount} chờ duyệt` : ''})
        </button>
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
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
            {viewMode === 'logs' && (
              <div className="filter-tabs">
                {[
                  { key: 'ALL', label: 'Tất cả lượt' },
                  { key: 'CHECKIN', label: 'Check-in' },
                  { key: 'MIDCHECK', label: 'Giữa giờ' },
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
            )}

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
          </div>

          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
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
            <input
              type="text"
              className="form-input"
              style={{ maxWidth: 230 }}
              placeholder="Tìm MSSV, họ tên, lớp..."
              value={searchTerm}
              onChange={(e) => {
                setSearchTerm(e.target.value);
                setPage(1);
              }}
            />
          </div>
        </div>
      </div>

      <div className="card">
        <div className="table-wrapper" style={{ border: 'none', borderRadius: 0 }}>
          {viewMode === 'logs' ? (
            <table>
              <thead>
                <tr>
                  <th>Sinh viên</th>
                  <th>Lượt / Giờ</th>
                  <th>GPS</th>
                  <th>Khuôn mặt</th>
                  <th>Trạng thái</th>
                  <th style={{ textAlign: 'right' }}>Thao tác</th>
                </tr>
              </thead>
              <tbody>
                {loading ? (
                  <tr>
                    <td colSpan={6} style={{ textAlign: 'center', padding: 32, color: 'var(--color-text-muted)' }}>
                      Đang tải dữ liệu điểm danh...
                    </td>
                  </tr>
                ) : pagedRows.length === 0 ? (
                  <tr>
                    <td colSpan={6} style={{ textAlign: 'center', padding: 32, color: 'var(--color-text-muted)' }}>
                      Chưa có lượt điểm danh nào phù hợp cho sự kiện này.
                    </td>
                  </tr>
                ) : (
                  pagedRows.map((row) => {
                    const isReview =
                      row.validation_status === 'PENDING_REVIEW' || row.validation_status === 'INVALID';
                    const isValid =
                      row.validation_status === 'VALID' || row.validation_status === 'MANUAL_APPROVED';
                    return (
                      <tr key={row.id}>
                        <td>
                          <div style={{ fontWeight: 700 }}>{row.student_name}</div>
                          <div style={{ fontSize: 12.5, color: 'var(--color-text-muted)' }}>
                            {row.student_code} • {row.class_name || '—'}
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
                              color: row.gps_valid ? 'var(--color-success)' : 'var(--color-warning)',
                            }}
                          >
                            {row.gps_valid
                              ? `Trong ${row.distance_meters}m`
                              : `Lệch ${row.distance_meters}m / ${row.radius_meters}m`}
                          </span>
                        </td>
                        <td style={{ whiteSpace: 'nowrap' }}>
                          <span
                            style={{
                              fontWeight: 600,
                              color: row.face_valid ? 'var(--color-success)' : 'var(--color-error)',
                            }}
                          >
                            {row.face_match_percent}%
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
                                  onClick={() => handleApproveLog(row)}
                                >
                                  Duyệt
                                </button>
                                <button
                                  type="button"
                                  className="btn btn-danger btn-sm"
                                  style={compactBtn}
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
                  })
                )}
              </tbody>
            </table>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Sinh viên</th>
                  <th>Lượt xin bù</th>
                  <th>Thời gian gửi</th>
                  <th>Minh chứng</th>
                  <th>Trạng thái</th>
                  <th style={{ textAlign: 'right' }}>Thao tác</th>
                </tr>
              </thead>
              <tbody>
                {loading ? (
                  <tr>
                    <td colSpan={6} style={{ textAlign: 'center', padding: 32, color: 'var(--color-text-muted)' }}>
                      Đang tải đơn xin điểm danh bù...
                    </td>
                  </tr>
                ) : pagedRows.length === 0 ? (
                  <tr>
                    <td colSpan={6} style={{ textAlign: 'center', padding: 32, color: 'var(--color-text-muted)' }}>
                      Chưa có đơn điểm danh bù nào cho sự kiện này.
                    </td>
                  </tr>
                ) : (
                  pagedRows.map((mk) => (
                    <tr key={mk.id}>
                      <td>
                        <div style={{ fontWeight: 700 }}>{mk.student_name}</div>
                        <div style={{ fontSize: 12.5, color: 'var(--color-text-muted)' }}>
                          {mk.student_code} • {mk.class_name || '—'}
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
                                onClick={() => handleReviewMakeup(mk, 'APPROVED')}
                              >
                                Duyệt
                              </button>
                              <button
                                type="button"
                                className="btn btn-danger btn-sm"
                                style={compactBtn}
                                onClick={() => handleReviewMakeup(mk, 'REJECTED')}
                              >
                                Từ chối
                              </button>
                            </>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          )}
        </div>
        <Pagination
          page={page}
          totalItems={activeList.length}
          pageSize={PAGE_SIZE}
          onPageChange={setPage}
          itemLabel={viewMode === 'logs' ? 'lượt điểm danh' : 'đơn điểm danh bù'}
        />
      </div>

      <Modal
        open={Boolean(modalItem)}
        onClose={() => setModalItem(null)}
        title={
          modalItem
            ? `${modalItem.kind === 'log' ? 'Hồ sơ điểm danh' : 'Đơn xin điểm danh bù'} — ${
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
                onClick={() => handleRejectLog(modalItem.data)}
              >
                Từ chối
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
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
                onClick={() => handleReviewMakeup(modalItem.data, 'REJECTED')}
              >
                Từ chối đơn
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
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
                  {modalItem.data.verification_mode === 'kiosk_qr' ? 'Kiosk QR 5s' : 'GPS Geofence'}
                </span>
              </div>
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14 }}>
              <div>
                <strong>GPS:</strong> {modalItem.data.distance_meters}m / {modalItem.data.radius_meters}m
                {modalItem.data.gps_accuracy != null ? ` (±${Math.round(modalItem.data.gps_accuracy)}m)` : ''}
              </div>
              <div>
                <strong>Độ khớp khuôn mặt:</strong> {modalItem.data.face_match_percent}%
              </div>
              <div>
                <strong>Xác thực người thật:</strong>{' '}
                <span style={{ color: modalItem.data.liveness_passed ? 'var(--color-success)' : 'var(--color-warning)', fontWeight: 700 }}>
                  {modalItem.data.liveness_passed ? 'Đạt' : 'Cần kiểm tra'}
                  {modalItem.data.liveness_score != null ? ` (${modalItem.data.liveness_score}%)` : ''}
                </span>
                {modalItem.data.liveness_challenge ? ` • Quay ${formatDirectionLabel(modalItem.data.liveness_challenge)}` : ''}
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
                <div
                  style={{
                    display: 'grid',
                    gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
                    gap: 12,
                  }}
                >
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
              <strong>Lượt thiếu:</strong> {modalItem.data.check_type} • <strong>Gửi lúc:</strong>{' '}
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
