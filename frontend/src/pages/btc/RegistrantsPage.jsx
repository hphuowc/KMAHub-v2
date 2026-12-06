import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { useSearchParams, Link } from 'react-router-dom';
import { KmaApi } from '../../core/api.js';
import { normalizeVietnamIso } from '../../core/config.js';
import { downloadCsv, formatDateTimeVN } from '../../core/dataStore.js';
import {
  DEFAULT_PAGE_SIZE,
  extractCohort,
  compareVietnameseNames,
} from '../../core/listUtils.js';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import Pagination from '../../components/Pagination.jsx';
import BulkSelectionBar from '../../components/BulkSelectionBar.jsx';
import BtcEventContextBar from '../../components/BtcEventContextBar.jsx';

function getStudentCohort(s) {
  return (
    extractCohort({ cohort: s.cohort, student_code: s.student_id }) ||
    extractCohort(s.class_name)
  );
}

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
  const [searchParams, setSearchParams] = useSearchParams();
  const queryEventId = searchParams.get('eventId') || searchParams.get('event') || '';
  const initialQueryEventIdRef = useRef(queryEventId);
  const reqSeqRef = useRef(0);
  const selectAllRef = useRef(null);
  const { toast } = useFeedback();

  const [events, setEvents] = useState([]);
  const [eventsLoading, setEventsLoading] = useState(true);
  const [selectedId, setSelectedId] = useState(queryEventId);
  const [students, setStudents] = useState([]);
  const [loading, setLoading] = useState(true);

  const [cohortFilter, setCohortFilter] = useState('all');
  const [classFilter, setClassFilter] = useState('all');
  const [facultyFilter, setFacultyFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [sortBy, setSortBy] = useState('default');
  const [searchTerm, setSearchTerm] = useState('');

  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE);
  const [selectedRowIds, setSelectedRowIds] = useState(() => new Set());

  useEffect(() => {
    document.title = 'Danh sách sinh viên đăng ký — KMA Hub';
    let mounted = true;
    const initEventId = initialQueryEventIdRef.current;
    async function loadEvents() {
      setEventsLoading(true);
      try {
        const res = await KmaApi.get('/btc/events');
        const list = Array.isArray(res) ? res : [];
        if (!mounted) return;
        setEvents(list);
        setSelectedId((prev) => {
          if (initEventId && list.some((e) => e.id === initEventId)) return initEventId;
          if (prev && list.some((e) => e.id === prev)) return prev;
          return list[0]?.id || '';
        });
        if (!list.length) setLoading(false);
      } catch (err) {
        if (mounted) {
          toast.error(err.message || 'Không thể tải danh sách sự kiện.');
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
    if (queryEventId && events.some((e) => e.id === queryEventId) && queryEventId !== selectedId) {
      setSelectedId(queryEventId);
      setPage(1);
    }
  }, [queryEventId, events, selectedId]);

  const loadRegistrants = useCallback(async () => {
    if (eventsLoading) return;
    if (!selectedId) {
      setStudents([]);
      setLoading(false);
      return;
    }
    const reqId = ++reqSeqRef.current;
    setLoading(true);
    try {
      const res = await KmaApi.get(`/btc/events/${encodeURIComponent(selectedId)}/registrants`);
      if (reqSeqRef.current !== reqId) return;
      setStudents(Array.isArray(res) ? res : []);
    } catch (err) {
      if (reqSeqRef.current !== reqId) return;
      toast.error(err.message || 'Không thể tải danh sách sinh viên đăng ký.');
      setStudents([]);
    } finally {
      if (reqSeqRef.current === reqId) setLoading(false);
    }
  }, [eventsLoading, selectedId, toast]);

  useEffect(() => {
    loadRegistrants();
  }, [loadRegistrants]);

  const currentEv = events.find((e) => e.id === selectedId) || events[0] || null;

  const cohortOptions = useMemo(() => {
    const set = new Set();
    students.forEach((s) => {
      const c = getStudentCohort(s);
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
    const q = searchTerm.trim().toLowerCase();
    const list = students.filter((s) => {
      const cohortOk = cohortFilter === 'all' || getStudentCohort(s) === cohortFilter;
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
  }, [students, cohortFilter, classFilter, facultyFilter, statusFilter, searchTerm, sortBy]);

  const totalPages = Math.max(1, Math.ceil(filteredAndSorted.length / pageSize));
  useEffect(() => {
    if (page > totalPages) setPage(totalPages);
  }, [page, totalPages]);

  const paged = useMemo(() => {
    const start = (page - 1) * pageSize;
    return filteredAndSorted.slice(start, start + pageSize);
  }, [filteredAndSorted, page, pageSize]);

  // Prune selection against current filtered list
  useEffect(() => {
    const validIds = new Set(filteredAndSorted.map((s) => s.registration_id));
    setSelectedRowIds((prev) => {
      if (prev.size === 0) return prev;
      const next = new Set();
      prev.forEach((id) => {
        if (validIds.has(id)) next.add(id);
      });
      return next.size === prev.size ? prev : next;
    });
  }, [filteredAndSorted]);

  const selectedOnPageCount = useMemo(
    () => paged.filter((s) => selectedRowIds.has(s.registration_id)).length,
    [paged, selectedRowIds]
  );

  const allPageSelected = paged.length > 0 && selectedOnPageCount === paged.length;
  const somePageSelected = selectedOnPageCount > 0 && !allPageSelected;
  const allFilteredSelected =
    filteredAndSorted.length > 0 && selectedRowIds.size === filteredAndSorted.length;

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = somePageSelected;
    }
  }, [somePageSelected]);

  const toggleSelectPage = () => {
    if (paged.length === 0) return;
    setSelectedRowIds((prev) => {
      const next = new Set(prev);
      if (allPageSelected) {
        paged.forEach((s) => next.delete(s.registration_id));
      } else {
        paged.forEach((s) => next.add(s.registration_id));
      }
      return next;
    });
  };

  const toggleSelectOne = (regId) => {
    setSelectedRowIds((prev) => {
      const next = new Set(prev);
      if (next.has(regId)) {
        next.delete(regId);
      } else {
        next.add(regId);
      }
      return next;
    });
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
              marginBottom: currentEv ? 4 : 0,
            }}
          >
            Danh sách đăng ký theo sự kiện
          </h1>
          {currentEv && (
            <p style={{ color: 'var(--color-text-muted)', fontSize: 14 }}>
              {currentEv.title} | {currentEv.location_name}
            </p>
          )}
        </div>
        <div style={{ display: 'flex', gap: 10 }}>
          {selectedId && (
            <Link
              to={`/btc/attendance?eventId=${encodeURIComponent(selectedId)}`}
              className="btn btn-outline btn-sm"
            >
              Mở điểm danh
            </Link>
          )}
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={filteredAndSorted.length === 0}
            onClick={handleExportCsv}
          >
            Xuất file CSV / Excel
          </button>
        </div>
      </div>

      {selectedId && (
        <BtcEventContextBar
          eventId={selectedId}
          eventTitle={currentEv?.title}
          activeTab="registrants"
          showKiosk={
            currentEv?.attendance_mode !== 'gps_only' &&
            currentEv?.moderation_status !== 'locked' &&
            currentEv?.status !== 'cancelled'
          }
          canEdit={currentEv?.moderation_status !== 'locked'}
        />
      )}

      {!eventsLoading && events.length === 0 ? (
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
                setSelectedId(e.target.value);
                setSearchParams({ eventId: e.target.value });
                setCohortFilter('all');
                setClassFilter('all');
                setFacultyFilter('all');
                setStatusFilter('all');
                setSearchTerm('');
                setSelectedRowIds(new Set());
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

          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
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

      <BulkSelectionBar
        selectedCount={selectedRowIds.size}
        pageSelectableCount={paged.length}
        totalFilteredSelectableCount={filteredAndSorted.length}
        allPageSelected={allPageSelected}
        allFilteredSelected={allFilteredSelected}
        onSelectAllFiltered={() =>
          setSelectedRowIds(new Set(filteredAndSorted.map((s) => s.registration_id)))
        }
        onClearSelection={() => setSelectedRowIds(new Set())}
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
        ) : paged.length === 0 ? (
          <div className="kma-table-empty">
            {students.length === 0
              ? 'Chưa có sinh viên nào đăng ký tham gia sự kiện này.'
              : 'Không có sinh viên đăng ký nào phù hợp bộ lọc.'}
          </div>
        ) : (
          <div className="table-wrapper" style={{ border: 'none', borderRadius: 0 }}>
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
        )}
        <Pagination
          page={page}
          totalItems={filteredAndSorted.length}
          pageSize={pageSize}
          onPageChange={setPage}
          onPageSizeChange={(nextSize) => {
            setPageSize(nextSize);
            setPage(1);
          }}
          itemLabel="sinh viên"
        />
      </div>
        </>
      )}
    </>
  );
}
