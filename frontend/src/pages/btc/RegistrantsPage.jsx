import { useState, useEffect, useMemo, useCallback, useRef, useDeferredValue } from 'react';
import { Link } from 'react-router-dom';
import { KmaApi } from '../../core/api.js';
import { normalizeVietnamIso } from '../../core/config.js';
import { downloadCsv, formatDateTimeVN } from '../../core/dataStore.js';
import {
  extractCohort,
  compareVietnameseNames,
} from '../../core/listUtils.js';
import { useBtcEventSelector } from '../../hooks/useBtcEventSelector.js';
import { useTableSelection } from '../../hooks/useTableSelection.js';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import Pagination from '../../components/Pagination.jsx';
import BulkSelectionBar from '../../components/BulkSelectionBar.jsx';
import BtcEventContextBar from '../../components/BtcEventContextBar.jsx';
import LoadErrorState from '../../components/LoadErrorState.jsx';

function getAttendanceBucket(s) {
  if (s.status === 'ATTENDED' || s.attendance_status === 'complete') return 'complete';
  if (
    s.status === 'PENDING' ||
    s.status === 'PARTIAL' ||
    s.attendance_status === 'partial' ||
    /Đã xong \d+\/\d+|Thiếu lượt/i.test(s.drl_label || '')
  ) {
    return 'partial';
  }
  return 'absent';
}

export default function RegistrantsPage() {
  const reqSeqRef = useRef(0);
  const selectAllRef = useRef(null);
  const mobileSelectAllRef = useRef(null);
  const onUrlEventSyncRef = useRef(null);
  const { toast } = useFeedback();

  const {
    events,
    eventsLoading,
    eventsLoadError,
    selectedEventId: selectedId,
    currentEvent: currentEv,
    selectEvent,
    loadEvents,
  } = useBtcEventSelector({
    errorMessage: 'Không thể tải danh sách sự kiện.',
    onUrlEventSync: () => onUrlEventSyncRef.current?.(),
  });

  const [students, setStudents] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');

  const [cohortFilter, setCohortFilter] = useState('all');
  const [classFilter, setClassFilter] = useState('all');
  const [facultyFilter, setFacultyFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [sortBy, setSortBy] = useState('default');
  const [searchTerm, setSearchTerm] = useState('');
  const deferredSearchTerm = useDeferredValue(searchTerm);
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const [exportingExcel, setExportingExcel] = useState(false);

  useEffect(() => {
    document.title = 'Danh sách sinh viên đăng ký — KMA Hub';
  }, []);

  const loadRegistrants = useCallback(async () => {
    if (eventsLoading) return;
    if (!selectedId || (eventsLoadError && events.length === 0)) {
      setStudents([]);
      setLoading(false);
      return;
    }
    const reqId = ++reqSeqRef.current;
    setLoading(true);
    setLoadError('');
    try {
      const res = await KmaApi.get(`/btc/events/${encodeURIComponent(selectedId)}/registrants`);
      if (reqSeqRef.current !== reqId) return;
      setStudents(Array.isArray(res) ? res : []);
    } catch (err) {
      if (reqSeqRef.current !== reqId) return;
      const msg = err.message || 'Không thể tải danh sách sinh viên đăng ký.';
      setLoadError(msg);
      toast.error(msg);
      setStudents([]);
    } finally {
      if (reqSeqRef.current === reqId) setLoading(false);
    }
  }, [eventsLoading, eventsLoadError, events.length, selectedId, toast]);

  useEffect(() => {
    loadRegistrants();
  }, [loadRegistrants]);

  const cohortOptions = useMemo(() => {
    const set = new Set();
    students.forEach((s) => {
      const c = extractCohort(s);
      if (c) set.add(c);
    });
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'vi', { numeric: true }));
  }, [students]);

  const classOptions = useMemo(() => {
    const set = new Set();
    students.forEach((s) => {
      const cls = String(s.class_name || '').trim();
      if (cls && cls !== '—') set.add(cls);
    });
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'vi', { numeric: true }));
  }, [students]);

  const facultyOptions = useMemo(() => {
    const set = new Set();
    students.forEach((s) => {
      const fac = String(s.faculty || '').trim();
      if (fac && fac !== '—') set.add(fac);
    });
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'vi'));
  }, [students]);

  const filteredAndSorted = useMemo(() => {
    const q = deferredSearchTerm.trim().toLowerCase();
    const list = students.filter((s) => {
      const cohortOk = cohortFilter === 'all' || extractCohort(s) === cohortFilter;
      const classOk = classFilter === 'all' || (s.class_name || '') === classFilter;
      const facultyOk = facultyFilter === 'all' || (s.faculty || '') === facultyFilter;
      const statusOk = statusFilter === 'all' || getAttendanceBucket(s) === statusFilter;
      const qOk =
        !q ||
        (s.student_id || '').toLowerCase().includes(q) ||
        (s.full_name || '').toLowerCase().includes(q) ||
        (s.class_name || '').toLowerCase().includes(q);
      return cohortOk && classOk && facultyOk && statusOk && qOk;
    });

    if (sortBy === 'default') return list;

    const sorted = [...list];
    sorted.sort((a, b) => {
      if (sortBy === 'name_asc') {
        return compareVietnameseNames(a.full_name, b.full_name);
      }
      if (sortBy === 'name_desc') {
        return -compareVietnameseNames(a.full_name, b.full_name);
      }
      if (sortBy === 'code_asc') {
        return String(a.student_id || '').localeCompare(String(b.student_id || ''), 'vi', {
          numeric: true,
        });
      }
      if (sortBy === 'code_desc') {
        return String(b.student_id || '').localeCompare(String(a.student_id || ''), 'vi', {
          numeric: true,
        });
      }
      if (sortBy === 'registered_desc') {
        const tA = new Date(normalizeVietnamIso(a.registered_at) || 0).getTime() || 0;
        const tB = new Date(normalizeVietnamIso(b.registered_at) || 0).getTime() || 0;
        return tB - tA;
      }
      return 0;
    });
    return sorted;
  }, [students, cohortFilter, classFilter, facultyFilter, statusFilter, deferredSearchTerm, sortBy]);

  const {
    page,
    setPage,
    pageSize,
    setPageSize,
    pagedItems: paged,
    selectedIds: selectedRowIds,
    allPageSelected,
    somePageSelected,
    allFilteredSelected,
    toggleSelectPage,
    toggleSelectRow: toggleSelectOne,
    selectAllFiltered,
    clearSelection,
  } = useTableSelection(filteredAndSorted, {
    getId: (s) => s.registration_id,
  });

  onUrlEventSyncRef.current = () => setPage(1);

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = somePageSelected;
    }
    if (mobileSelectAllRef.current) {
      mobileSelectAllRef.current.indeterminate = somePageSelected;
    }
  }, [somePageSelected]);

  const handleExportExcel = async () => {
    if (!selectedId || exportingExcel) return;
    setExportingExcel(true);
    try {
      await KmaApi.downloadFile(
        `/btc/events/${encodeURIComponent(selectedId)}/registrants/export`,
        `danh_sach_${selectedId}.xlsx`
      );
      toast.success('Đã xuất file Excel (.xlsx) danh sách sinh viên đăng ký thành công.');
    } catch (err) {
      toast.error(err.message || 'Không thể xuất file Excel danh sách đăng ký.');
    } finally {
      setExportingExcel(false);
    }
  };

  const exportRowsToCsv = (rows, filenamePrefix) => {
    if (!rows.length) return;
    downloadCsv(
      `${filenamePrefix}_${selectedId || 'kma'}.csv`,
      ['STT', 'MSSV', 'Họ và tên', 'Lớp', 'Khoa', 'Thời gian đăng ký', 'Trạng thái', 'Điểm RL'],
      rows.map((s, idx) => [
        idx + 1,
        s.student_id,
        s.full_name,
        s.class_name,
        s.faculty || '',
        formatDateTimeVN(s.registered_at),
        s.status,
        s.drl_label,
      ])
    );
    toast.success(`Đã tải xuống file CSV (${rows.length} sinh viên) mở trực tiếp bằng Excel.`);
  };

  const handleExportCsv = () => {
    exportRowsToCsv(filteredAndSorted, 'danh_sach_dang_ky');
  };

  const handleExportSelectedCsv = () => {
    const selectedRows = filteredAndSorted.filter((s) => selectedRowIds.has(s.registration_id));
    exportRowsToCsv(selectedRows, 'danh_sach_dang_ky_da_chon');
  };

  const activeFilterCount = [
    cohortFilter !== 'all',
    classFilter !== 'all',
    facultyFilter !== 'all',
    statusFilter !== 'all',
    sortBy !== 'default',
  ].filter(Boolean).length;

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
        <div>
          <h1
            style={{
              fontSize: 26,
              fontWeight: 800,
              color: 'var(--color-text-primary)',
              marginBottom: currentEv?.location_name ? 4 : 0,
            }}
          >
            Danh sách đăng ký theo sự kiện
          </h1>
          {currentEv?.location_name && (
            <p style={{ color: 'var(--color-text-muted)', fontSize: 14, margin: 0 }}>
              Địa điểm: {currentEv.location_name}
            </p>
          )}
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="btn btn-outline btn-sm"
            disabled={filteredAndSorted.length === 0}
            onClick={handleExportCsv}
          >
            Xuất CSV
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={!selectedId || exportingExcel || students.length === 0}
            onClick={handleExportExcel}
          >
            {exportingExcel ? 'Đang tạo Excel...' : 'Xuất Excel (.xlsx)'}
          </button>
        </div>
      </div>

      {currentEv && (
        <BtcEventContextBar
          eventId={currentEv.id}
          eventTitle={currentEv.title}
          activeTab="registrants"
          showKiosk={
            currentEv.attendance_mode !== 'gps_only' &&
            currentEv.moderation_status !== 'locked' &&
            currentEv.status !== 'cancelled'
          }
          canEdit={currentEv.moderation_status !== 'locked'}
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
              Hãy tạo sự kiện đầu tiên để mở cổng đăng ký và theo dõi danh sách sinh viên tham gia.
            </div>
            <Link to="/btc/event-create" className="btn btn-primary btn-sm">
              + Tạo sự kiện mới
            </Link>
          </div>
        </div>
      ) : (
        <>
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
            <select
              className="form-select"
              style={{ minWidth: 260, maxWidth: 420, flex: '1 1 260px' }}
              aria-label="Chọn sự kiện"
              value={selectedId}
              onChange={(e) => {
                selectEvent(e.target.value);
                setCohortFilter('all');
                setClassFilter('all');
                setFacultyFilter('all');
                setStatusFilter('all');
                setSearchTerm('');
                clearSelection();
                setPage(1);
              }}
            >
              {eventsLoading ? (
                <option value="">Đang tải sự kiện...</option>
              ) : events.length === 0 ? (
                <option value="">Chưa có sự kiện nào</option>
              ) : (
                events.map((ev) => (
                  <option key={ev.id} value={ev.id}>
                    {ev.title} ({ev.current_seats || 0}/{ev.max_seats || 100})
                  </option>
                ))
              )}
            </select>

            <input
              type="text"
              className="form-input"
              style={{ maxWidth: 300, flex: '1 1 220px' }}
              placeholder="Tìm theo mã sinh viên, họ tên, lớp"
              value={searchTerm}
              onChange={(e) => {
                setSearchTerm(e.target.value);
                setPage(1);
              }}
            />
          </div>

          <div>
            <button
              type="button"
              className="btn btn-outline btn-sm kma-mobile-filter-toggle"
              aria-expanded={mobileFiltersOpen}
              onClick={() => setMobileFiltersOpen((prev) => !prev)}
            >
              <span>{mobileFiltersOpen ? 'Ẩn bộ lọc' : 'Bộ lọc'}</span>
              {activeFilterCount > 0 && (
                <span className="kma-filter-count-badge">{activeFilterCount}</span>
              )}
            </button>

            <div className={`kma-mobile-filter-panel${mobileFiltersOpen ? ' is-open' : ''}`}>
              <select
                className="form-select"
                style={{ width: 140 }}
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
                style={{ width: 150 }}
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
                style={{ width: 185 }}
                aria-label="Lọc theo khoa"
                value={facultyFilter}
                onChange={(e) => {
                  setFacultyFilter(e.target.value);
                  setPage(1);
                }}
              >
                <option value="all">Tất cả khoa</option>
                {facultyOptions.map((fac) => (
                  <option key={fac} value={fac}>
                    {fac}
                  </option>
                ))}
              </select>

              <select
                className="form-select"
                style={{ width: 195 }}
                aria-label="Lọc trạng thái điểm danh"
                value={statusFilter}
                onChange={(e) => {
                  setStatusFilter(e.target.value);
                  setPage(1);
                }}
              >
                <option value="all">Tất cả trạng thái</option>
                <option value="complete">Đủ lượt điểm danh</option>
                <option value="partial">Thiếu lượt / Chờ duyệt</option>
                <option value="absent">Chưa điểm danh / Vắng</option>
              </select>

              <select
                className="form-select"
                style={{ width: 210 }}
                aria-label="Sắp xếp danh sách"
                value={sortBy}
                onChange={(e) => {
                  setSortBy(e.target.value);
                  setPage(1);
                }}
              >
                <option value="default">Sắp xếp: Mặc định</option>
                <option value="name_asc">Tên (A → Z)</option>
                <option value="name_desc">Tên (Z → A)</option>
                <option value="code_asc">Mã sinh viên (Tăng dần)</option>
                <option value="code_desc">Mã sinh viên (Giảm dần)</option>
                <option value="registered_desc">Thời gian đăng ký</option>
              </select>
            </div>
          </div>
        </div>
      </div>

      <BulkSelectionBar
        selectedCount={selectedRowIds.size}
        pageSelectableCount={paged.length}
        totalFilteredSelectableCount={filteredAndSorted.length}
        allPageSelected={allPageSelected}
        allFilteredSelected={allFilteredSelected}
        onSelectAllFiltered={selectAllFiltered}
        onClearSelection={clearSelection}
        itemLabel="sinh viên"
      >
        <button
          type="button"
          className="btn btn-primary btn-sm"
          onClick={handleExportSelectedCsv}
        >
          Xuất CSV danh sách đã chọn
        </button>
      </BulkSelectionBar>

      <div className="card">
        {loading ? (
          <div className="kma-table-empty">Đang tải danh sách sinh viên...</div>
        ) : loadError && students.length === 0 ? (
          <LoadErrorState message={loadError} onRetry={loadRegistrants} />
        ) : paged.length === 0 ? (
          <div className="kma-table-empty">
            {students.length === 0
              ? 'Chưa có sinh viên nào đăng ký tham gia sự kiện này.'
              : 'Không có sinh viên đăng ký nào phù hợp bộ lọc.'}
          </div>
        ) : (
          <>
          <div className="table-wrapper kma-desktop-table" style={{ border: 'none', borderRadius: 0 }}>
            <table>
              <thead>
                <tr>
                  <th style={{ width: 40, textAlign: 'center' }}>
                    <input
                      ref={selectAllRef}
                      type="checkbox"
                      aria-label="Chọn tất cả sinh viên trên trang này"
                      checked={allPageSelected}
                      disabled={paged.length === 0}
                      onChange={toggleSelectPage}
                      style={{ width: 16, height: 16, accentColor: 'var(--color-primary)', cursor: 'pointer' }}
                    />
                  </th>
                  <th>STT</th>
                  <th>MSSV</th>
                  <th>Họ và tên</th>
                  <th>Lớp</th>
                  <th>Thời gian đăng ký</th>
                  <th>Trạng thái</th>
                  <th>Điểm RL</th>
                </tr>
              </thead>
              <tbody>
                {paged.map((s, idx) => {
                  const checked = selectedRowIds.has(s.registration_id);
                  return (
                    <tr key={s.registration_id} className={checked ? 'kma-row-selected' : undefined}>
                      <td style={{ textAlign: 'center' }}>
                        <input
                          type="checkbox"
                          aria-label={`Chọn sinh viên ${s.full_name}`}
                          checked={checked}
                          onChange={() => toggleSelectOne(s.registration_id)}
                          style={{ width: 16, height: 16, accentColor: 'var(--color-primary)', cursor: 'pointer' }}
                        />
                      </td>
                      <td>{(page - 1) * pageSize + idx + 1}</td>
                      <td style={{ fontWeight: 700, color: 'var(--color-primary)' }}>{s.student_id}</td>
                      <td style={{ fontWeight: 600 }}>{s.full_name}</td>
                      <td>{s.class_name}</td>
                      <td style={{ whiteSpace: 'nowrap' }}>{formatDateTimeVN(s.registered_at)}</td>
                      <td>
                        <span
                          className={`badge ${
                            s.status === 'ATTENDED'
                              ? 'badge-success'
                              : s.status === 'PENDING'
                              ? 'badge-warning'
                              : s.status === 'REGISTERED'
                              ? 'badge-primary'
                              : 'badge-neutral'
                          }`}
                        >
                          {s.status === 'ATTENDED'
                            ? 'Đã điểm danh'
                            : s.status === 'PENDING'
                            ? 'Chờ duyệt bù'
                            : s.status === 'REGISTERED'
                            ? 'Đã đăng ký'
                            : 'Vắng'}
                        </span>
                      </td>
                      <td>{s.drl_label}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="kma-mobile-select-all-bar">
            <label>
              <input
                ref={mobileSelectAllRef}
                type="checkbox"
                aria-label="Chọn tất cả sinh viên trên trang này"
                checked={allPageSelected}
                disabled={paged.length === 0}
                onChange={toggleSelectPage}
              />
              <span>Chọn tất cả trên trang này ({paged.length})</span>
            </label>
            {selectedRowIds.size > 0 && (
              <span style={{ color: 'var(--color-primary)', fontSize: 12.5 }}>
                Đã chọn {selectedRowIds.size}
              </span>
            )}
          </div>

          <div className="kma-mobile-card-list">
            {paged.map((s, idx) => {
              const checked = selectedRowIds.has(s.registration_id);
              return (
                <article
                  key={s.registration_id}
                  className={`kma-mobile-card${checked ? ' kma-row-selected' : ''}`}
                >
                  <div className="kma-mobile-card-head">
                    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, minWidth: 0 }}>
                      <input
                        type="checkbox"
                        aria-label={`Chọn sinh viên ${s.full_name}`}
                        checked={checked}
                        onChange={() => toggleSelectOne(s.registration_id)}
                        style={{
                          width: 18,
                          height: 18,
                          marginTop: 2,
                          flexShrink: 0,
                          accentColor: 'var(--color-primary)',
                        }}
                      />
                      <div style={{ minWidth: 0 }}>
                        <div className="kma-mobile-card-title">
                          #{(page - 1) * pageSize + idx + 1} · {s.full_name}
                        </div>
                        <div className="kma-mobile-card-sub">
                          <strong style={{ color: 'var(--color-primary)' }}>{s.student_id}</strong>
                          {' · '}
                          {s.class_name || '—'}
                          {s.faculty ? ` · ${s.faculty}` : ''}
                        </div>
                      </div>
                    </div>
                    <span
                      className={`badge ${
                        s.status === 'ATTENDED'
                          ? 'badge-success'
                          : s.status === 'PENDING'
                          ? 'badge-warning'
                          : s.status === 'REGISTERED'
                          ? 'badge-primary'
                          : 'badge-neutral'
                      }`}
                    >
                      {s.status === 'ATTENDED'
                        ? 'Đã điểm danh'
                        : s.status === 'PENDING'
                        ? 'Chờ duyệt bù'
                        : s.status === 'REGISTERED'
                        ? 'Đã đăng ký'
                        : 'Vắng'}
                    </span>
                  </div>

                  <div className="kma-mobile-card-kv-grid">
                    <div>
                      <span className="kma-mobile-kv-label">Đăng ký lúc</span>
                      <strong>{formatDateTimeVN(s.registered_at)}</strong>
                    </div>
                    <div>
                      <span className="kma-mobile-kv-label">Điểm rèn luyện</span>
                      <strong>{s.drl_label || '—'}</strong>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
          </>
        )}
        <Pagination
          page={page}
          totalItems={filteredAndSorted.length}
          pageSize={pageSize}
          onPageChange={setPage}
          onPageSizeChange={setPageSize}
          itemLabel="sinh viên"
        />
      </div>
        </>
      )}
    </>
  );
}
