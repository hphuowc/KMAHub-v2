import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { KmaApi, isAbortError } from '../../core/api.js';
import { downloadCsv, deriveSemester, describeSemesterMonths } from '../../core/dataStore.js';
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

export default function ReportsPage() {
  const { toast } = useFeedback();

  const [activeTab, setActiveTab] = useState('events'); // events | drl
  const [exportingXlsx, setExportingXlsx] = useState(false);

  // Tab 1: Events overview state
  const [events, setEvents] = useState([]);
  const [categories, setCategories] = useState([]);
  const [semesterBounds, setSemesterBounds] = useState({ hk1Start: 8, hk1End: 12 });
  const [loadingEvents, setLoadingEvents] = useState(true);
  const [eventsLoadError, setEventsLoadError] = useState('');
  const [eventSearch, setEventSearch] = useState('');
  const [semesterFilter, setSemesterFilter] = useState('all');
  const [categoryFilter, setCategoryFilter] = useState('all');
  const [eventMonth, setEventMonth] = useState('');
  const [eventYear, setEventYear] = useState('');
  const [mobileEventFiltersOpen, setMobileEventFiltersOpen] = useState(false);

  // Tab 2: Student DRL summary state
  const [drlData, setDrlData] = useState(null);
  const [loadingDrl, setLoadingDrl] = useState(false);
  const [drlLoadError, setDrlLoadError] = useState('');
  const [drlSearch, setDrlSearch] = useState('');
  const [debouncedDrlSearch, setDebouncedDrlSearch] = useState('');
  const [drlSemester, setDrlSemester] = useState('');
  const [drlCohort, setDrlCohort] = useState('');
  const [drlClass, setDrlClass] = useState('');
  const [drlMonth, setDrlMonth] = useState('');
  const [drlYear, setDrlYear] = useState('');
  const [mobileDrlFiltersOpen, setMobileDrlFiltersOpen] = useState(false);

  const eventsReqSeqRef = useRef(0);
  const drlReqSeqRef = useRef(0);
  const drlAbortRef = useRef(null);

  const loadEventsData = useCallback(async () => {
    const reqId = ++eventsReqSeqRef.current;
    setLoadingEvents(true);
    setEventsLoadError('');
    try {
      const [evRes, catRes] = await Promise.all([
        KmaApi.get('/btc/events'),
        KmaApi.get('/events/meta/catalog').catch(() => null),
      ]);
      if (eventsReqSeqRef.current !== reqId) return;
      setEvents(Array.isArray(evRes) ? evRes : []);
      setCategories(Array.isArray(catRes?.categories) ? catRes.categories : []);
      if (catRes?.hk1_start_month && catRes?.hk1_end_month) {
        setSemesterBounds({
          hk1Start: Number(catRes.hk1_start_month),
          hk1End: Number(catRes.hk1_end_month),
        });
      }
    } catch (err) {
      if (isAbortError(err) || eventsReqSeqRef.current !== reqId) return;
      const msg = err.message || 'Không thể tải dữ liệu báo cáo sự kiện.';
      setEventsLoadError(msg);
      toast.error(msg);
    } finally {
      if (eventsReqSeqRef.current === reqId) {
        setLoadingEvents(false);
      }
    }
  }, [toast]);

  useEffect(() => {
    document.title = 'Thống kê & Báo cáo — KMA Hub';
    loadEventsData();
  }, [loadEventsData]);

  // Debounce DRL search input so typing does not spam API requests
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedDrlSearch(drlSearch.trim());
    }, 300);
    return () => clearTimeout(timer);
  }, [drlSearch]);

  const buildDrlQueryString = useCallback(
    (searchOverride = null) => {
      const params = new URLSearchParams();
      const q = searchOverride !== null ? searchOverride : debouncedDrlSearch;
      if (q) params.set('search', q);
      if (drlSemester) params.set('semester', drlSemester);
      if (drlCohort) params.set('cohort', drlCohort);
      if (drlClass) params.set('class_name', drlClass);
      if (drlMonth) params.set('month', drlMonth);
      if (drlYear) params.set('year', drlYear);
      return params.toString();
    },
    [debouncedDrlSearch, drlSemester, drlCohort, drlClass, drlMonth, drlYear]
  );

  const loadDrlSummary = useCallback(async () => {
    if (drlAbortRef.current) {
      drlAbortRef.current.abort();
    }
    const controller = new AbortController();
    drlAbortRef.current = controller;
    const reqId = ++drlReqSeqRef.current;

    setLoadingDrl(true);
    setDrlLoadError('');
    try {
      const qs = buildDrlQueryString();
      const res = await KmaApi.get(`/btc/reports/drl-summary${qs ? `?${qs}` : ''}`, {
        signal: controller.signal,
      });
      if (drlReqSeqRef.current !== reqId) return;
      setDrlData(res || null);
      if (res?.semester_config?.hk1_start_month && res?.semester_config?.hk1_end_month) {
        setSemesterBounds({
          hk1Start: Number(res.semester_config.hk1_start_month),
          hk1End: Number(res.semester_config.hk1_end_month),
        });
      }
    } catch (err) {
      if (isAbortError(err) || drlReqSeqRef.current !== reqId) return;
      const msg = err.message || 'Không thể tải báo cáo tổng hợp ĐRL sinh viên.';
      setDrlLoadError(msg);
      toast.error(msg);
      setDrlData(null);
    } finally {
      if (drlReqSeqRef.current === reqId) {
        setLoadingDrl(false);
      }
      if (drlAbortRef.current === controller) {
        drlAbortRef.current = null;
      }
    }
  }, [buildDrlQueryString, toast]);

  useEffect(() => {
    if (activeTab === 'drl') {
      loadDrlSummary();
    }
    return () => {
      if (drlAbortRef.current) {
        drlAbortRef.current.abort();
        drlAbortRef.current = null;
      }
    };
  }, [activeTab, loadDrlSummary]);

  const semesterSchedule = useMemo(
    () => describeSemesterMonths(semesterBounds.hk1Start, semesterBounds.hk1End),
    [semesterBounds]
  );

  // Tab 1 derived data
  const enrichedEvents = useMemo(
    () =>
      events.map((ev) => ({
        ...ev,
        semester: deriveSemester(ev.start_time, semesterBounds.hk1Start, semesterBounds.hk1End),
      })),
    [events, semesterBounds]
  );

  const semesters = useMemo(
    () => Array.from(new Set(enrichedEvents.map((e) => e.semester))).sort(compareSemestersDesc),
    [enrichedEvents]
  );

  const availableYears = useMemo(() => {
    const fromEvents = extractAvailableYears(events, (e) => e.start_time);
    const curYear = new Date().getFullYear();
    const merged = new Set([...fromEvents, curYear]);
    return Array.from(merged).sort((a, b) => b - a);
  }, [events]);

  const filteredEvents = useMemo(() => {
    const q = eventSearch.trim().toLowerCase();
    return enrichedEvents.filter((ev) => {
      const semOk = semesterFilter === 'all' || ev.semester === semesterFilter;
      const catOk = categoryFilter === 'all' || String(ev.category_id) === categoryFilter;
      const dateOk = matchesMonthYear(ev.start_time, eventMonth, eventYear);
      const qOk =
        !q ||
        (ev.title || '').toLowerCase().includes(q) ||
        (ev.location_name || '').toLowerCase().includes(q);
      return semOk && catOk && dateOk && qOk;
    });
  }, [enrichedEvents, eventSearch, semesterFilter, categoryFilter, eventMonth, eventYear]);

  const {
    page: eventPage,
    setPage: setEventPage,
    pageSize: eventPageSize,
    setPageSize: setEventPageSize,
    pagedItems: pagedEvents,
  } = useClientPagination(filteredEvents);

  const totalRegs = filteredEvents.reduce((acc, e) => acc + (e.current_seats || 0), 0);
  const totalAttended = filteredEvents.reduce((acc, e) => acc + (e.attended_count || 0), 0);
  const rate = totalRegs > 0 ? ((totalAttended / totalRegs) * 100).toFixed(1) : '0.0';

  // Tab 2 derived data
  const drlItems = useMemo(
    () => (Array.isArray(drlData?.items) ? drlData.items : []),
    [drlData]
  );
  const drlSemesters = useMemo(() => {
    const list =
      Array.isArray(drlData?.semesters) && drlData.semesters.length > 0
        ? drlData.semesters
        : semesters;
    return [...list].sort(compareSemestersDesc);
  }, [drlData, semesters]);
  const drlCohorts = useMemo(
    () => (Array.isArray(drlData?.cohorts) ? drlData.cohorts : []),
    [drlData]
  );
  const drlClasses = useMemo(
    () => (Array.isArray(drlData?.classes) ? drlData.classes : []),
    [drlData]
  );

  const {
    page: drlPage,
    setPage: setDrlPage,
    pageSize: drlPageSize,
    setPageSize: setDrlPageSize,
    pagedItems: pagedDrlItems,
  } = useClientPagination(drlItems);

  // Export handlers
  const handleExportEventsExcel = async () => {
    if (exportingXlsx) return;
    setExportingXlsx(true);
    try {
      const params = new URLSearchParams();
      if (eventSearch.trim()) params.set('search', eventSearch.trim());
      if (semesterFilter !== 'all') params.set('semester', semesterFilter);
      if (categoryFilter !== 'all') params.set('category_id', categoryFilter);
      if (eventMonth) params.set('month', eventMonth);
      if (eventYear) params.set('year', eventYear);
      const qs = params.toString();
      const slug =
        semesterFilter !== 'all'
          ? semesterFilter.replace(/\s+/g, '_')
          : 'kma';
      await KmaApi.downloadFile(
        `/btc/reports/events/export${qs ? `?${qs}` : ''}`,
        `bao_cao_su_kien_${slug}.xlsx`
      );
      toast.success('Đã xuất file Excel (.xlsx) báo cáo sự kiện thành công.');
    } catch (err) {
      toast.error(err.message || 'Không thể xuất file Excel báo cáo sự kiện.');
    } finally {
      setExportingXlsx(false);
    }
  };

  const handleExportEventsCsv = () => {
    downloadCsv(
      `bao_cao_su_kien_kma_${semesterFilter.replace(/\s+/g, '_')}.csv`,
      ['Mã sự kiện', 'Tên sự kiện', 'Học kỳ', 'Địa điểm', 'Đăng ký', 'Điểm danh hợp lệ', 'Tỷ lệ (%)', 'ĐRL'],
      filteredEvents.map((ev) => {
        const pct = ev.current_seats
          ? (((ev.attended_count || 0) / ev.current_seats) * 100).toFixed(1)
          : '0.0';
        return [
          ev.id,
          ev.title,
          ev.semester,
          ev.location_name,
          ev.current_seats || 0,
          ev.attended_count || 0,
          `${pct}%`,
          `+${ev.drl_points ?? 0}`,
        ];
      })
    );
    toast.success(`Đã xuất báo cáo CSV tổng hợp (${filteredEvents.length} sự kiện).`);
  };

  const handleExportDrlExcel = async () => {
    if (exportingXlsx) return;
    setExportingXlsx(true);
    try {
      const qs = buildDrlQueryString(drlSearch.trim());
      const slug = drlSemester ? drlSemester.replace(/\s+/g, '_') : 'kma';
      await KmaApi.downloadFile(
        `/btc/reports/drl-summary/export${qs ? `?${qs}` : ''}`,
        `tong_hop_drl_${slug}.xlsx`
      );
      toast.success('Đã xuất file Excel (.xlsx) tổng hợp điểm rèn luyện sinh viên thành công.');
    } catch (err) {
      toast.error(err.message || 'Không thể xuất file Excel tổng hợp ĐRL.');
    } finally {
      setExportingXlsx(false);
    }
  };

  const activeEventFilterCount = [
    semesterFilter !== 'all',
    categoryFilter !== 'all',
    Boolean(eventMonth),
    Boolean(eventYear),
  ].filter(Boolean).length;

  const activeDrlFilterCount = [
    Boolean(drlSemester),
    Boolean(drlCohort),
    Boolean(drlClass),
    Boolean(drlMonth),
    Boolean(drlYear),
  ].filter(Boolean).length;

  return (
    <>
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
        <h1 style={{ fontSize: 26, fontWeight: 800, color: 'var(--color-text-primary)', margin: 0 }}>
          Thống kê &amp; Báo cáo
        </h1>
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          {activeTab === 'events' ? (
            <>
              <button
                type="button"
                className="btn btn-outline btn-sm"
                disabled={filteredEvents.length === 0}
                onClick={handleExportEventsCsv}
              >
                Xuất CSV
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={exportingXlsx || filteredEvents.length === 0}
                onClick={handleExportEventsExcel}
              >
                {exportingXlsx ? 'Đang tạo Excel...' : 'Xuất Excel (.xlsx)'}
              </button>
            </>
          ) : (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={exportingXlsx || loadingDrl || drlItems.length === 0}
              onClick={handleExportDrlExcel}
            >
              {exportingXlsx ? 'Đang tạo Excel...' : 'Xuất Excel ĐRL (.xlsx)'}
            </button>
          )}
        </div>
      </div>

      {/* Main 2-tab switch */}
      <div className="filter-tabs" style={{ marginBottom: 20 }}>
        <button
          type="button"
          className={`filter-tab${activeTab === 'events' ? ' active' : ''}`}
          onClick={() => setActiveTab('events')}
        >
          Tổng quan sự kiện ({events.length})
        </button>
        <button
          type="button"
          className={`filter-tab${activeTab === 'drl' ? ' active' : ''}`}
          onClick={() => setActiveTab('drl')}
        >
          Tổng hợp ĐRL Sinh viên
          {drlData ? ` (${drlData.total_students ?? drlItems.length})` : ''}
        </button>
      </div>

      {activeTab === 'events' ? (
        <>
          <div className="grid grid-cols-4 gap-6" style={{ marginBottom: 24 }}>
            <div className="stat-card">
              <div className="stat-label">Sự kiện trong kỳ lọc</div>
              <div className="stat-value">{filteredEvents.length}</div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Tổng lượt đăng ký</div>
              <div className="stat-value text-primary">{totalRegs.toLocaleString('vi-VN')}</div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Đã điểm danh hợp lệ</div>
              <div className="stat-value" style={{ color: 'var(--color-success)' }}>
                {totalAttended.toLocaleString('vi-VN')}
              </div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Tỷ lệ hoàn tất trung bình</div>
              <div className="stat-value">{rate}%</div>
            </div>
          </div>

          <div className="card" style={{ marginBottom: 20 }}>
            <div className="card-body kma-filter-toolbar">
              <div className="kma-filter-row">
                <input
                  type="text"
                  className="form-input"
                  style={{ width: 280, maxWidth: '100%' }}
                  placeholder="Tìm theo tên sự kiện, địa điểm"
                  value={eventSearch}
                  onChange={(e) => {
                    setEventSearch(e.target.value);
                    setEventPage(1);
                  }}
                />
              </div>

              <div>
                <button
                  type="button"
                  className="btn btn-outline btn-sm kma-mobile-filter-toggle"
                  aria-expanded={mobileEventFiltersOpen}
                  onClick={() => setMobileEventFiltersOpen((prev) => !prev)}
                >
                  <span>{mobileEventFiltersOpen ? 'Ẩn bộ lọc' : 'Bộ lọc'}</span>
                  {activeEventFilterCount > 0 && (
                    <span className="kma-filter-count-badge">{activeEventFilterCount}</span>
                  )}
                </button>

                <div className={`kma-mobile-filter-panel${mobileEventFiltersOpen ? ' is-open' : ''}`}>
                  <select
                    className="form-select"
                    style={{ width: 170 }}
                    aria-label="Lọc học kỳ"
                    value={semesterFilter}
                    onChange={(e) => {
                      setSemesterFilter(e.target.value);
                      setEventPage(1);
                    }}
                  >
                    <option value="all">Tất cả học kỳ</option>
                    {semesters.map((s) => (
                      <option key={s} value={s}>
                        {s}
                      </option>
                    ))}
                  </select>

                  <select
                    className="form-select"
                    style={{ width: 200 }}
                    aria-label="Lọc danh mục"
                    value={categoryFilter}
                    onChange={(e) => {
                      setCategoryFilter(e.target.value);
                      setEventPage(1);
                    }}
                  >
                    <option value="all">Tất cả danh mục</option>
                    {categories.map((c) => (
                      <option key={c.id} value={String(c.id)}>
                        {c.name}
                      </option>
                    ))}
                  </select>

                  <MonthYearFilter
                    month={eventMonth}
                    year={eventYear}
                    years={availableYears}
                    onMonthChange={(v) => {
                      setEventMonth(v);
                      setEventPage(1);
                    }}
                    onYearChange={(v) => {
                      setEventYear(v);
                      setEventPage(1);
                    }}
                  />
                </div>
              </div>
            </div>
          </div>

          <div className="card">
            <div className="card-header">
              <h3 style={{ fontSize: 16, margin: 0 }}>Hiệu quả điểm danh theo từng sự kiện</h3>
            </div>
            {loadingEvents ? (
              <div className="kma-table-empty">Đang tải dữ liệu thống kê...</div>
            ) : eventsLoadError && events.length === 0 ? (
              <LoadErrorState message={eventsLoadError} onRetry={loadEventsData} />
            ) : pagedEvents.length === 0 ? (
              <div className="kma-table-empty">Không có sự kiện nào trong kỳ lọc.</div>
            ) : (
              <div className="table-wrapper" style={{ border: 'none', borderRadius: 0 }}>
                <table>
                  <thead>
                    <tr>
                      <th>Sự kiện</th>
                      <th>Học kỳ</th>
                      <th>Đăng ký / Sức chứa</th>
                      <th>Điểm danh hợp lệ</th>
                      <th>Tỷ lệ hoàn tất</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pagedEvents.map((ev) => {
                      const regs = ev.current_seats || 0;
                      const att = ev.attended_count || 0;
                      const pct = regs > 0 ? Math.round((att / regs) * 1000) / 10 : 0;
                      return (
                        <tr key={ev.id}>
                          <td>
                            <div style={{ fontWeight: 700 }}>{ev.title}</div>
                            <div style={{ fontSize: 12.5, color: 'var(--color-text-muted)' }}>
                              {ev.location_name} | +{ev.drl_points ?? 0} ĐRL
                            </div>
                          </td>
                          <td style={{ whiteSpace: 'nowrap' }}>{ev.semester}</td>
                          <td style={{ whiteSpace: 'nowrap' }}>
                            <strong>{regs}</strong> / {ev.max_seats ?? 0}
                          </td>
                          <td style={{ fontWeight: 700, color: 'var(--color-success)', whiteSpace: 'nowrap' }}>
                            {att} SV
                          </td>
                          <td style={{ minWidth: 168 }}>
                            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                              <div className="progress-bar" style={{ flex: 1, minWidth: 72 }}>
                                <div className="progress-fill" style={{ width: `${Math.min(100, pct)}%` }} />
                              </div>
                              <span
                                style={{
                                  fontWeight: 700,
                                  fontSize: 13,
                                  minWidth: 44,
                                  textAlign: 'right',
                                  flexShrink: 0,
                                  whiteSpace: 'nowrap',
                                }}
                              >
                                {pct}%
                              </span>
                            </div>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            <Pagination
              page={eventPage}
              totalItems={filteredEvents.length}
              pageSize={eventPageSize}
              onPageChange={setEventPage}
              onPageSizeChange={setEventPageSize}
              itemLabel="sự kiện"
            />
          </div>
        </>
      ) : (
        <>
          <div className="grid grid-cols-3 gap-6" style={{ marginBottom: 24 }}>
            <div className="stat-card">
              <div className="stat-label">Tổng sinh viên</div>
              <div className="stat-value">
                {loadingDrl ? '—' : (drlData?.total_students ?? 0).toLocaleString('vi-VN')}
              </div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Tổng lượt hoàn thành</div>
              <div className="stat-value text-primary">
                {loadingDrl ? '—' : (drlData?.total_completed_participations ?? 0).toLocaleString('vi-VN')}
              </div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Tổng ĐRL đã cộng</div>
              <div className="stat-value" style={{ color: 'var(--color-success)' }}>
                {loadingDrl ? '—' : `+${(drlData?.total_drl_awarded ?? 0).toLocaleString('vi-VN')}`}
              </div>
            </div>
          </div>

          <div className="card" style={{ marginBottom: 20 }}>
            <div className="card-body kma-filter-toolbar">
              <div className="kma-filter-row">
                <input
                  type="text"
                  className="form-input"
                  style={{ width: 290, maxWidth: '100%' }}
                  placeholder="Tìm theo MSSV, họ tên, lớp, khoa"
                  value={drlSearch}
                  onChange={(e) => {
                    setDrlSearch(e.target.value);
                    setDrlPage(1);
                  }}
                />
              </div>

              <div>
                <button
                  type="button"
                  className="btn btn-outline btn-sm kma-mobile-filter-toggle"
                  aria-expanded={mobileDrlFiltersOpen}
                  onClick={() => setMobileDrlFiltersOpen((prev) => !prev)}
                >
                  <span>{mobileDrlFiltersOpen ? 'Ẩn bộ lọc' : 'Bộ lọc'}</span>
                  {activeDrlFilterCount > 0 && (
                    <span className="kma-filter-count-badge">{activeDrlFilterCount}</span>
                  )}
                </button>

                <div className={`kma-mobile-filter-panel${mobileDrlFiltersOpen ? ' is-open' : ''}`}>
                  <select
                    className="form-select"
                    style={{ width: 175 }}
                    aria-label="Lọc theo học kỳ"
                    value={drlSemester}
                    onChange={(e) => {
                      setDrlSemester(e.target.value);
                      setDrlClass('');
                      setDrlPage(1);
                    }}
                  >
                    <option value="">Tất cả học kỳ</option>
                    {drlSemesters.map((sem) => (
                      <option key={sem} value={sem}>
                        {sem}
                      </option>
                    ))}
                  </select>

                  <select
                    className="form-select"
                    style={{ width: 145 }}
                    aria-label="Lọc theo khóa"
                    value={drlCohort}
                    onChange={(e) => {
                      setDrlCohort(e.target.value);
                      setDrlClass('');
                      setDrlPage(1);
                    }}
                  >
                    <option value="">Tất cả khóa</option>
                    {drlCohorts.map((c) => (
                      <option key={c} value={c}>
                        Khóa {c}
                      </option>
                    ))}
                  </select>

                  <select
                    className="form-select"
                    style={{ width: 155 }}
                    aria-label="Lọc theo lớp"
                    value={drlClass}
                    onChange={(e) => {
                      setDrlClass(e.target.value);
                      setDrlPage(1);
                    }}
                  >
                    <option value="">Tất cả lớp</option>
                    {drlClasses.map((cls) => (
                      <option key={cls} value={cls}>
                        {cls}
                      </option>
                    ))}
                  </select>

                  <MonthYearFilter
                    month={drlMonth}
                    year={drlYear}
                    years={availableYears}
                    onMonthChange={(v) => {
                      setDrlMonth(v);
                      setDrlPage(1);
                    }}
                    onYearChange={(v) => {
                      setDrlYear(v);
                      setDrlPage(1);
                    }}
                  />
                </div>
              </div>
            </div>
          </div>

          <div className="card">
            <div className="card-header" style={{ flexWrap: 'wrap', gap: 8 }}>
              <div>
                <h3 style={{ fontSize: 16, margin: 0 }}>Bảng tổng hợp Điểm rèn luyện sinh viên</h3>
                <div style={{ fontSize: 12.5, color: 'var(--color-text-muted)', marginTop: 2 }}>
                  Mốc học kỳ hiện tại: HK1 ({semesterSchedule.hk1Label}) · HK2 ({semesterSchedule.hk2Label})
                </div>
              </div>
              <span className="badge badge-neutral">{drlItems.length} sinh viên</span>
            </div>
            {loadingDrl ? (
              <div className="kma-table-empty">Đang tổng hợp điểm rèn luyện sinh viên...</div>
            ) : drlLoadError && drlItems.length === 0 ? (
              <LoadErrorState message={drlLoadError} onRetry={loadDrlSummary} />
            ) : pagedDrlItems.length === 0 ? (
              <div className="kma-table-empty">Chưa có dữ liệu điểm rèn luyện phù hợp bộ lọc.</div>
            ) : (
              <div className="table-wrapper" style={{ border: 'none', borderRadius: 0 }}>
                <table>
                  <thead>
                    <tr>
                      <th>MSSV</th>
                      <th>Họ tên</th>
                      <th>Lớp / Khóa</th>
                      <th>Khoa</th>
                      <th>Hoàn thành / ĐK</th>
                      <th>Tổng ĐRL</th>
                      <th>Chi tiết sự kiện</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pagedDrlItems.map((row) => {
                      const titles = Array.isArray(row.event_titles) ? row.event_titles : [];
                      return (
                        <tr key={row.user_id}>
                          <td style={{ fontWeight: 700, color: 'var(--color-primary)', whiteSpace: 'nowrap' }}>
                            {row.student_code || '—'}
                          </td>
                          <td style={{ fontWeight: 600, minWidth: 150 }}>{row.full_name}</td>
                          <td style={{ whiteSpace: 'nowrap', fontSize: 13 }}>
                            <div>{row.class_name || '—'}</div>
                            {row.cohort && (
                              <div style={{ fontSize: 11.5, color: 'var(--color-text-muted)' }}>
                                Khóa {row.cohort}
                              </div>
                            )}
                          </td>
                          <td style={{ fontSize: 13, color: 'var(--color-text-secondary)' }}>
                            {row.department || '—'}
                          </td>
                          <td style={{ whiteSpace: 'nowrap', fontSize: 13 }}>
                            <strong style={{ color: 'var(--color-success)' }}>{row.completed_events ?? 0}</strong> /{' '}
                            {row.registered_events ?? 0}
                          </td>
                          <td style={{ whiteSpace: 'nowrap' }}>
                            <span
                              className={`badge ${
                                (row.total_drl ?? 0) > 0 ? 'badge-success' : 'badge-neutral'
                              }`}
                            >
                              +{row.total_drl ?? 0} ĐRL
                            </span>
                          </td>
                          <td style={{ fontSize: 12.5, color: 'var(--color-text-secondary)', maxWidth: 300 }}>
                            {titles.length === 0 ? (
                              <span style={{ color: 'var(--color-text-muted)' }}>—</span>
                            ) : (
                              <div
                                title={titles.join(' • ')}
                                style={{
                                  display: '-webkit-box',
                                  WebkitLineClamp: 2,
                                  WebkitBoxOrient: 'vertical',
                                  overflow: 'hidden',
                                  lineHeight: 1.4,
                                }}
                              >
                                {titles.join(' | ')}
                              </div>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
            <Pagination
              page={drlPage}
              totalItems={drlItems.length}
              pageSize={drlPageSize}
              onPageChange={setDrlPage}
              onPageSizeChange={setDrlPageSize}
              itemLabel="sinh viên"
            />
          </div>
        </>
      )}
    </>
  );
}
