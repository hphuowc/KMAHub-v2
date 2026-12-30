import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { KmaApi } from '../../core/api.js';
import { formatShortDate, formatTimeOnly, deriveSemester } from '../../core/dataStore.js';
import { useClientPagination } from '../../hooks/useClientPagination.js';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import Pagination from '../../components/Pagination.jsx';
import LoadErrorState from '../../components/LoadErrorState.jsx';
import MonthYearFilter, {
  extractAvailableYears,
  matchesMonthYear,
} from '../../components/MonthYearFilter.jsx';

function compareSemestersDesc(a, b) {
  const parse = (s) => {
    const m = String(s || '').match(/HK(\d+)\s+(\d{4})/i);
    if (!m) return { year: -1, term: -1 };
    return { year: Number(m[2]), term: Number(m[1]) };
  };
  const pa = parse(a);
  const pb = parse(b);
  if (pa.year !== pb.year) return pb.year - pa.year;
  if (pa.term !== pb.term) return pb.term - pa.term;
  return String(b || '').localeCompare(String(a || ''), 'vi');
}

export default function HistoryPage() {
  const { toast } = useFeedback();
  const [searchParams, setSearchParams] = useSearchParams();

  const [rows, setRows] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [semesterFilter, setSemesterFilter] = useState(() => searchParams.get('semester') || 'all');
  const [statusFilter, setStatusFilter] = useState(() => searchParams.get('status') || 'all');
  const [monthFilter, setMonthFilter] = useState(() => searchParams.get('month') || '');
  const [yearFilter, setYearFilter] = useState(() => searchParams.get('year') || '');
  const [searchTerm, setSearchTerm] = useState(() => searchParams.get('q') || '');
  const lastSyncedSearchRef = useRef(searchParams.toString());

  useEffect(() => {
    const current = searchParams.toString();
    if (current === lastSyncedSearchRef.current) return;
    lastSyncedSearchRef.current = current;
    setSemesterFilter(searchParams.get('semester') || 'all');
    setStatusFilter(searchParams.get('status') || 'all');
    setMonthFilter(searchParams.get('month') || '');
    setYearFilter(searchParams.get('year') || '');
    setSearchTerm(searchParams.get('q') || '');
  }, [searchParams]);

  useEffect(() => {
    const next = new URLSearchParams(lastSyncedSearchRef.current);
    if (semesterFilter !== 'all') next.set('semester', semesterFilter);
    else next.delete('semester');
    if (statusFilter !== 'all') next.set('status', statusFilter);
    else next.delete('status');
    if (monthFilter) next.set('month', monthFilter);
    else next.delete('month');
    if (yearFilter) next.set('year', yearFilter);
    else next.delete('year');
    if (searchTerm.trim()) next.set('q', searchTerm.trim());
    else next.delete('q');
    const nextStr = next.toString();
    if (nextStr !== lastSyncedSearchRef.current) {
      lastSyncedSearchRef.current = nextStr;
      setSearchParams(next, { replace: true });
    }
  }, [semesterFilter, statusFilter, monthFilter, yearFilter, searchTerm, setSearchParams]);

  const loadHistory = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const [data, catRes] = await Promise.all([
        KmaApi.get('/attendance/my-summary'),
        KmaApi.get('/events/meta/catalog').catch(() => null),
      ]);
      const hk1Start = Number(catRes?.hk1_start_month) || 8;
      const hk1End = Number(catRes?.hk1_end_month) || 12;
      if (Array.isArray(data)) {
        setRows(
          data.map((item) => {
            const phaseEntries = [
              { label: 'Check-in', log: item.checkin },
              ...(item.midcheck_enabled ? [{ label: 'Giữa giờ', log: item.midcheck }] : []),
              { label: 'Check-out', log: item.checkout },
            ].filter((p) => p.log);
            const latestLog = phaseEntries.length ? phaseEntries[phaseEntries.length - 1].log : null;
            const isManualOrValid = (log) =>
              Boolean(log && (log.is_valid || log.validation_status === 'MANUAL_APPROVED'));
            const isGpsOk = (log) => Boolean(log && (log.gps_valid || isManualOrValid(log)));
            const isFaceOk = (log) => Boolean(log && (log.face_valid || isManualOrValid(log)));
            const failedGpsPhase = phaseEntries.find((p) => !isGpsOk(p.log));
            const failedFacePhase = phaseEntries.find((p) => !isFaceOk(p.log));
            const gpsTarget = failedGpsPhase || (phaseEntries.length ? phaseEntries[phaseEntries.length - 1] : null);
            const faceTarget = failedFacePhase || (phaseEntries.length ? phaseEntries[phaseEntries.length - 1] : null);

            const formatPhasePrefix = (entry) => (phaseEntries.length > 1 && entry ? `${entry.label}: ` : '');
            const gpsLog = gpsTarget?.log;
            const gpsPassed = isGpsOk(gpsLog);
            const gpsText = gpsLog
              ? gpsLog.distance_meters == null
                ? `${formatPhasePrefix(gpsTarget)}${gpsPassed ? 'Duyệt thủ công' : 'Không hợp lệ'}`
                : gpsLog.gps_valid
                ? `${formatPhasePrefix(gpsTarget)}Trong ${gpsLog.distance_meters}m`
                : isManualOrValid(gpsLog)
                ? `${formatPhasePrefix(gpsTarget)}Duyệt thủ công`
                : `${formatPhasePrefix(gpsTarget)}Lệch ${gpsLog.distance_meters}m / ${item.radius_meters}m`
              : '—';

            const faceLog = faceTarget?.log;
            const facePassed = isFaceOk(faceLog);
            const faceText = faceLog
              ? faceLog.face_match_percent != null
                ? faceLog.face_valid
                  ? `${formatPhasePrefix(faceTarget)}Khớp ${faceLog.face_match_percent}%`
                  : isManualOrValid(faceLog)
                  ? `${formatPhasePrefix(faceTarget)}Duyệt thủ công`
                  : `${formatPhasePrefix(faceTarget)}${faceLog.face_match_percent}% (Chưa đạt)`
                : facePassed
                ? `${formatPhasePrefix(faceTarget)}Duyệt thủ công`
                : `${formatPhasePrefix(faceTarget)}Không đạt`
              : '—';

            return {
              id: item.event_id,
              eventId: item.event_id,
              title: item.title,
              location: item.location_name || 'Học viện KMA',
              startTimeRaw: item.start_time,
              date: formatShortDate(item.start_time),
              semester: deriveSemester(item.start_time, hk1Start, hk1End),
              hasMidcheck: Boolean(item.midcheck_enabled),
              checkinAt: item.checkin ? formatTimeOnly(item.checkin.checked_at) : '—',
              midcheckAt: item.midcheck ? formatTimeOnly(item.midcheck.checked_at) : '—',
              checkoutAt: item.checkout ? formatTimeOnly(item.checkout.checked_at) : '—',
              gps: gpsText,
              gpsKind: !latestLog ? 'muted' : gpsPassed ? 'success' : 'warning',
              face: faceText,
              faceKind: !latestLog ? 'muted' : facePassed ? 'success' : 'error',
              drl: item.earned_drl || 0,
              status: item.status,
              statusLabel: item.status_label,
            };
          })
        );
      }
    } catch (err) {
      const msg = err.message || 'Không thể tải lịch sử điểm danh.';
      setLoadError(msg);
      toast.error(msg);
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    document.title = 'Lịch sử điểm danh & Điểm rèn luyện — KMA Hub';
    loadHistory();
  }, [loadHistory]);

  const semesters = useMemo(() => {
    const unique = new Set(rows.map((r) => r.semester).filter(Boolean));
    return Array.from(unique).sort(compareSemestersDesc);
  }, [rows]);

  const availableYears = useMemo(
    () => extractAvailableYears(rows, (r) => r.startTimeRaw),
    [rows]
  );

  const filtered = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return rows.filter((r) => {
      const semOk = semesterFilter === 'all' || r.semester === semesterFilter;
      const stOk = statusFilter === 'all' || r.status === statusFilter;
      const dateOk = matchesMonthYear(r.startTimeRaw, monthFilter, yearFilter);
      const qOk =
        !q ||
        (r.title || '').toLowerCase().includes(q) ||
        (r.location || '').toLowerCase().includes(q);
      return semOk && stOk && dateOk && qOk;
    });
  }, [rows, semesterFilter, statusFilter, monthFilter, yearFilter, searchTerm]);

  const {
    page,
    setPage,
    pageSize,
    setPageSize,
    pagedItems: paged,
  } = useClientPagination(filtered);

  const totalDrl = useMemo(
    () => filtered.reduce((acc, item) => acc + (item.status === 'valid' ? item.drl : 0), 0),
    [filtered]
  );
  const validCount = filtered.filter((r) => r.status === 'valid').length;
  const pendingCount = filtered.filter((r) => r.status === 'pending' || r.status === 'incomplete').length;

  return (
    <div className="history-page">
      <div className="section-header" style={{ flexWrap: 'wrap', gap: 12 }}>
        <h1 className="section-title" style={{ margin: 0 }}>Lịch sử điểm danh &amp; Điểm rèn luyện</h1>
        <div style={{ display: 'flex', gap: 10 }}>
          <Link to="/student/account" className="btn btn-outline btn-sm">
            Hồ sơ cá nhân
          </Link>
          <Link to="/student/makeup" className="btn btn-primary btn-sm">
            Gửi điểm danh bù
          </Link>
        </div>
      </div>

      <div className="grid grid-cols-3 gap-6 history-kpi-grid" style={{ marginBottom: 24 }}>
        <div className="stat-card">
          <div className="stat-label">Tổng ĐRL tích lũy</div>
          <div className="stat-value text-primary">
            {loading ? '—' : `+${totalDrl.toLocaleString('vi-VN')}`}
          </div>
        </div>
        <div className="stat-card">
          <div className="stat-label">Sự kiện hợp lệ</div>
          <div className="stat-value" style={{ color: 'var(--color-success)' }}>
            {loading ? '—' : validCount.toLocaleString('vi-VN')}
          </div>
        </div>
        <div className="stat-card">
          <div className="stat-label">Cần xử lý / Chờ duyệt</div>
          <div className="stat-value" style={{ color: 'var(--color-warning)' }}>
            {loading ? '—' : pendingCount.toLocaleString('vi-VN')}
          </div>
        </div>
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
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <div className="filter-tabs">
              {[
                { key: 'all', label: 'Tất cả' },
                { key: 'valid', label: 'Hợp lệ' },
                { key: 'pending', label: 'Chờ duyệt' },
                { key: 'incomplete', label: 'Thiếu lượt' },
                { key: 'blocked', label: 'Bị khóa/hủy' },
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
              style={{ width: 260, maxWidth: '100%' }}
              placeholder="Tìm theo tên sự kiện, địa điểm"
              value={searchTerm}
              onChange={(e) => {
                setSearchTerm(e.target.value);
                setPage(1);
              }}
            />
          </div>

          <div className="history-filter-row" style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
            <select
              className="form-select history-semester-select"
              style={{ width: 190 }}
              aria-label="Lọc theo học kỳ"
              value={semesterFilter}
              onChange={(e) => {
                setSemesterFilter(e.target.value);
                setPage(1);
              }}
            >
              <option value="all">Tất cả học kỳ</option>
              {semesters.map((sem) => (
                <option key={sem} value={sem}>
                  {sem}
                </option>
              ))}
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

      <div className="card">
        {loading ? (
          <div className="kma-table-empty">Đang tải dữ liệu điểm danh...</div>
        ) : loadError && rows.length === 0 ? (
          <LoadErrorState message={loadError} onRetry={loadHistory} />
        ) : paged.length === 0 ? (
          <div className="kma-table-empty">
            {rows.length === 0
              ? 'Bạn chưa có dữ liệu điểm danh sự kiện nào.'
              : 'Chưa có dữ liệu điểm danh nào phù hợp bộ lọc.'}
          </div>
        ) : (
          <>
            <div className="table-wrapper kma-desktop-table" style={{ border: 'none', borderRadius: 0 }}>
              <table>
                <thead>
                  <tr>
                    <th>Sự kiện</th>
                    <th>Học kỳ / Ngày</th>
                    <th>Check-in</th>
                    <th>Check-out</th>
                    <th>GPS &amp; Khuôn mặt</th>
                    <th>ĐRL</th>
                    <th>Trạng thái</th>
                  </tr>
                </thead>
                <tbody>
                  {paged.map((r) => (
                    <tr key={r.id}>
                      <td>
                        <div style={{ fontWeight: 700 }}>
                          {r.eventId ? (
                            <Link
                              to={`/student/events/${encodeURIComponent(r.eventId)}`}
                              style={{ color: 'var(--color-text-primary)' }}
                            >
                              {r.title}
                            </Link>
                          ) : (
                            r.title
                          )}
                        </div>
                        <div style={{ fontSize: 12.5, color: 'var(--color-text-muted)' }}>{r.location}</div>
                        {r.hasMidcheck && (
                          <div style={{ marginTop: 4 }}>
                            <span
                              className={`badge ${
                                r.midcheckAt !== '—' ? 'badge-success' : 'badge-warning'
                              }`}
                              style={{ fontSize: 11 }}
                            >
                              Giữa giờ: {r.midcheckAt !== '—' ? `✓ ${r.midcheckAt}` : 'Chưa điểm danh'}
                            </span>
                          </div>
                        )}
                      </td>
                      <td>
                        <div>{r.date}</div>
                        <div style={{ fontSize: 12.5, color: 'var(--color-text-muted)' }}>{r.semester}</div>
                      </td>
                      <td>
                        <strong
                          style={{
                            color: r.checkinAt === '—' ? 'var(--color-error)' : 'var(--color-text-primary)',
                          }}
                        >
                          {r.checkinAt}
                        </strong>
                      </td>
                      <td>
                        <strong
                          style={{
                            color: r.checkoutAt === '—' ? 'var(--color-text-muted)' : 'var(--color-text-primary)',
                          }}
                        >
                          {r.checkoutAt}
                        </strong>
                      </td>
                      <td>
                        <div
                          style={{
                            fontSize: 13,
                            fontWeight: 600,
                            color:
                              r.gpsKind === 'success'
                                ? 'var(--color-success)'
                                : r.gpsKind === 'muted'
                                ? 'var(--color-text-muted)'
                                : 'var(--color-warning)',
                          }}
                        >
                          GPS: {r.gps}
                        </div>
                        <div
                          style={{
                            fontSize: 12.5,
                            color:
                              r.faceKind === 'success'
                                ? 'var(--color-success)'
                                : r.faceKind === 'muted'
                                ? 'var(--color-text-muted)'
                                : 'var(--color-error)',
                          }}
                        >
                          Khuôn mặt: {r.face}
                        </div>
                      </td>
                      <td>
                        <span className={`badge ${r.drl > 0 ? 'badge-success' : 'badge-neutral'}`}>
                          {r.drl > 0 ? `+${r.drl} ĐRL` : '0 ĐRL'}
                        </span>
                      </td>
                      <td>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 6, alignItems: 'flex-start' }}>
                          <span
                            className={`badge ${
                              r.status === 'valid'
                                ? 'badge-success'
                                : r.status === 'pending'
                                ? 'badge-warning'
                                : r.status === 'blocked'
                                ? 'badge-neutral'
                                : 'badge-error'
                            }`}
                          >
                            {r.status === 'blocked' ? r.statusLabel || 'Sự kiện bị khóa/hủy' : r.statusLabel}
                          </span>
                          {r.status === 'incomplete' && r.eventId && (
                            <Link
                              to={`/student/makeup?event_id=${encodeURIComponent(r.eventId)}`}
                              className="action-link"
                              style={{ fontSize: 12.5, whiteSpace: 'nowrap' }}
                            >
                              Gửi đơn bù
                            </Link>
                          )}
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="kma-mobile-card-list">
              {paged.map((r) => (
                <article key={r.id} className="kma-mobile-card">
                  <div className="kma-mobile-card-head">
                    {r.eventId ? (
                      <Link
                        to={`/student/events/${encodeURIComponent(r.eventId)}`}
                        className="kma-mobile-card-title"
                      >
                        {r.title}
                      </Link>
                    ) : (
                      <div className="kma-mobile-card-title">{r.title}</div>
                    )}
                    <span
                      className={`badge ${
                        r.status === 'valid'
                          ? 'badge-success'
                          : r.status === 'pending'
                          ? 'badge-warning'
                          : r.status === 'blocked'
                          ? 'badge-neutral'
                          : 'badge-error'
                      }`}
                    >
                      {r.status === 'blocked' ? r.statusLabel || 'Sự kiện bị khóa/hủy' : r.statusLabel}
                    </span>
                  </div>

                  <div className="kma-mobile-card-meta">
                    <div>
                      {r.date} · {r.semester}
                    </div>
                    <div>{r.location}</div>
                  </div>

                  <div className="kma-mobile-card-kv-grid">
                    <div>
                      <span className="kma-mobile-kv-label">Check-in</span>
                      <strong
                        style={{
                          color: r.checkinAt === '—' ? 'var(--color-error)' : 'var(--color-text-primary)',
                        }}
                      >
                        {r.checkinAt}
                      </strong>
                    </div>
                    <div>
                      <span className="kma-mobile-kv-label">Check-out</span>
                      <strong
                        style={{
                          color: r.checkoutAt === '—' ? 'var(--color-text-muted)' : 'var(--color-text-primary)',
                        }}
                      >
                        {r.checkoutAt}
                      </strong>
                    </div>
                    {r.hasMidcheck && (
                      <div>
                        <span className="kma-mobile-kv-label">Giữa giờ</span>
                        <strong
                          style={{
                            color: r.midcheckAt !== '—' ? 'var(--color-success)' : 'var(--color-warning)',
                          }}
                        >
                          {r.midcheckAt !== '—' ? `✓ ${r.midcheckAt}` : 'Chưa điểm danh'}
                        </strong>
                      </div>
                    )}
                  </div>

                  <div className="kma-mobile-card-meta" style={{ gap: 3 }}>
                    <div
                      style={{
                        fontWeight: 600,
                        color:
                          r.gpsKind === 'success'
                            ? 'var(--color-success)'
                            : r.gpsKind === 'muted'
                            ? 'var(--color-text-muted)'
                            : 'var(--color-warning)',
                      }}
                    >
                      GPS: {r.gps}
                    </div>
                    <div
                      style={{
                        color:
                          r.faceKind === 'success'
                            ? 'var(--color-success)'
                            : r.faceKind === 'muted'
                            ? 'var(--color-text-muted)'
                            : 'var(--color-error)',
                      }}
                    >
                      Khuôn mặt: {r.face}
                    </div>
                  </div>

                  <div
                    className="kma-mobile-card-badges"
                    style={{ justifyContent: 'space-between', alignItems: 'center' }}
                  >
                    <span className={`badge ${r.drl > 0 ? 'badge-success' : 'badge-neutral'}`}>
                      {r.drl > 0 ? `+${r.drl} ĐRL` : '0 ĐRL'}
                    </span>
                    {r.status === 'incomplete' && r.eventId && (
                      <Link
                        to={`/student/makeup?event_id=${encodeURIComponent(r.eventId)}`}
                        className="btn btn-outline btn-sm"
                      >
                        Gửi đơn bù
                      </Link>
                    )}
                  </div>
                </article>
              ))}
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
