import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import { KmaApi, isAbortError } from '../../core/api.js';
import { getVietnamDateParts } from '../../core/config.js';
import { downloadCsv, deriveSemester, describeSemesterMonths } from '../../core/dataStore.js';
import { useClientPagination } from '../../hooks/useClientPagination.js';
import { useAuth } from '../../context/AuthContext.jsx';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import Pagination from '../../components/Pagination.jsx';
import LoadErrorState from '../../components/LoadErrorState.jsx';
import MonthYearFilter, {
  extractAvailableYears,
  matchesMonthYear,
} from '../../components/MonthYearFilter.jsx';
import AnalyticsTab from './AnalyticsTab.jsx';
import { useLiveSync } from '../../hooks/useLiveSync.js';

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

function formatCompletionPct(attended, registered) {
  const regs = Number(registered) || 0;
  const att = Number(attended) || 0;
  if (regs <= 0) return { num: 0, label: '0.0' };
  const clamped = Math.min(100, Math.max(0, (att / regs) * 100));
  return { num: clamped, label: clamped.toFixed(1) };
}

export default function ReportsPage() {
  const { user } = useAuth();
  const { toast } = useFeedback();
  const [searchParams, setSearchParams] = useSearchParams();
  const isAdmin = user?.role === 'admin';

  const [activeTab, setActiveTab] = useState(() => {
    const t = searchParams.get('tab');
    if (t === 'drl' || t === 'analytics') return t;
    return 'events';
  }); // events | drl | analytics
  const [exportingXlsx, setExportingXlsx] = useState(false);

  // Tab 3: Deep Analytics state
  const [analyticsData, setAnalyticsData] = useState(null);
  const [loadingAnalytics, setLoadingAnalytics] = useState(false);
  const [analyticsLoadError, setAnalyticsLoadError] = useState('');
  const analyticsReqSeqRef = useRef(0);
  const analyticsAbortRef = useRef(null);

  // Tab 1: Events overview state
  const [events, setEvents] = useState([]);
  const [categories, setCategories] = useState([]);
  const [semesterBounds, setSemesterBounds] = useState({ hk1Start: 8, hk1End: 12 });
  const [loadingEvents, setLoadingEvents] = useState(true);
  const [eventsLoadError, setEventsLoadError] = useState('');
  const [eventSearch, setEventSearch] = useState(() => searchParams.get('q') || '');
  const [semesterFilter, setSemesterFilter] = useState(() => searchParams.get('semester') || 'all');
  const [categoryFilter, setCategoryFilter] = useState(() => searchParams.get('category') || 'all');
  const [organizerFilter, setOrganizerFilter] = useState(() => searchParams.get('organizer') || 'all');
  const [eventMonth, setEventMonth] = useState(() => searchParams.get('month') || '');
  const [eventYear, setEventYear] = useState(() => searchParams.get('year') || '');
  const [mobileEventFiltersOpen, setMobileEventFiltersOpen] = useState(false);

  // Tab 2: Student DRL summary state
  const [drlData, setDrlData] = useState(null);
  const [loadingDrl, setLoadingDrl] = useState(false);
  const [drlLoadError, setDrlLoadError] = useState('');
  const [drlSearch, setDrlSearch] = useState(() => searchParams.get('drl_q') || '');
  const [debouncedDrlSearch, setDebouncedDrlSearch] = useState(() => (searchParams.get('drl_q') || '').trim());
  const [drlSemester, setDrlSemester] = useState(() => searchParams.get('drl_sem') || '');
  const [drlCohort, setDrlCohort] = useState(() => searchParams.get('drl_cohort') || '');
  const [drlClass, setDrlClass] = useState(() => searchParams.get('drl_class') || '');
  const [drlMonth, setDrlMonth] = useState(() => searchParams.get('drl_month') || '');
  const [drlYear, setDrlYear] = useState(() => searchParams.get('drl_year') || '');
  const [mobileDrlFiltersOpen, setMobileDrlFiltersOpen] = useState(false);
  const lastSyncedSearchRef = useRef(searchParams.toString());

  useEffect(() => {
    const current = searchParams.toString();
    if (current === lastSyncedSearchRef.current) return;
    lastSyncedSearchRef.current = current;
    const rawTab = searchParams.get('tab');
    setActiveTab(rawTab === 'drl' || rawTab === 'analytics' ? rawTab : 'events');
    setEventSearch(searchParams.get('q') || '');
    setSemesterFilter(searchParams.get('semester') || 'all');
    setCategoryFilter(searchParams.get('category') || 'all');
    setOrganizerFilter(searchParams.get('organizer') || 'all');
    setEventMonth(searchParams.get('month') || '');
    setEventYear(searchParams.get('year') || '');
    const nextDrlQ = searchParams.get('drl_q') || '';
    setDrlSearch(nextDrlQ);
    setDebouncedDrlSearch(nextDrlQ.trim());
    setDrlSemester(searchParams.get('drl_sem') || '');
    setDrlCohort(searchParams.get('drl_cohort') || '');
    setDrlClass(searchParams.get('drl_class') || '');
    setDrlMonth(searchParams.get('drl_month') || '');
    setDrlYear(searchParams.get('drl_year') || '');
  }, [searchParams]);

  useEffect(() => {
    const next = new URLSearchParams(lastSyncedSearchRef.current);
    if (activeTab === 'drl' || activeTab === 'analytics') next.set('tab', activeTab);
    else next.delete('tab');

    if (eventSearch.trim()) next.set('q', eventSearch.trim());
    else next.delete('q');
    if (semesterFilter !== 'all') next.set('semester', semesterFilter);
    else next.delete('semester');
    if (categoryFilter !== 'all') next.set('category', categoryFilter);
    else next.delete('category');
    if (isAdmin && organizerFilter !== 'all') next.set('organizer', organizerFilter);
    else next.delete('organizer');
    if (eventMonth) next.set('month', eventMonth);
    else next.delete('month');
    if (eventYear) next.set('year', eventYear);
    else next.delete('year');

    if (drlSearch.trim()) next.set('drl_q', drlSearch.trim());
    else next.delete('drl_q');
    if (drlSemester) next.set('drl_sem', drlSemester);
    else next.delete('drl_sem');
    if (drlCohort) next.set('drl_cohort', drlCohort);
    else next.delete('drl_cohort');
    if (drlClass) next.set('drl_class', drlClass);
    else next.delete('drl_class');
    if (drlMonth) next.set('drl_month', drlMonth);
    else next.delete('drl_month');
    if (drlYear) next.set('drl_year', drlYear);
    else next.delete('drl_year');

    const nextStr = next.toString();
    if (nextStr !== lastSyncedSearchRef.current) {
      lastSyncedSearchRef.current = nextStr;
      setSearchParams(next, { replace: true });
    }
  }, [
    activeTab,
    eventSearch,
    semesterFilter,
    categoryFilter,
    isAdmin,
    organizerFilter,
    eventMonth,
    eventYear,
    drlSearch,
    drlSemester,
    drlCohort,
    drlClass,
    drlMonth,
    drlYear,
    setSearchParams,
  ]);

  const eventsReqSeqRef = useRef(0);
  const drlReqSeqRef = useRef(0);
  const drlAbortRef = useRef(null);

  const loadEventsData = useCallback(async (silent = false) => {
    const isSilent = silent === true;
    const reqId = ++eventsReqSeqRef.current;
    if (!isSilent) {
      setLoadingEvents(true);
      setEventsLoadError('');
    }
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
      setEventsLoadError('');
    } catch (err) {
      if (isAbortError(err) || eventsReqSeqRef.current !== reqId) return;
      if (!isSilent) {
        const msg = err.message || 'Không thể tải dữ liệu báo cáo sự kiện.';
        setEventsLoadError(msg);
        toast.error(msg);
      }
    } finally {
      if (!isSilent && eventsReqSeqRef.current === reqId) {
        setLoadingEvents(false);
      }
    }
  }, [toast]);

  useEffect(() => {
    document.title = isAdmin ? 'Báo cáo toàn trường & ĐRL — KMA Hub' : 'Thống kê & Báo cáo — KMA Hub';
    loadEventsData();
  }, [isAdmin, loadEventsData]);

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

  const loadDrlSummary = useCallback(async (silent = false) => {
    const isSilent = silent === true;
    if (drlAbortRef.current) {
      drlAbortRef.current.abort();
    }
    const controller = new AbortController();
    drlAbortRef.current = controller;
    const reqId = ++drlReqSeqRef.current;

    if (!isSilent) {
      setLoadingDrl(true);
      setDrlLoadError('');
    }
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
      setDrlLoadError('');
    } catch (err) {
      if (isAbortError(err) || drlReqSeqRef.current !== reqId) return;
      if (!isSilent) {
        const msg = err.message || 'Không thể tải báo cáo tổng hợp ĐRL sinh viên.';
        setDrlLoadError(msg);
        toast.error(msg);
      }
    } finally {
      if (!isSilent && drlReqSeqRef.current === reqId) {
        setLoadingDrl(false);
      }
      if (drlAbortRef.current === controller) {
        drlAbortRef.current = null;
      }
    }
  }, [buildDrlQueryString, toast]);

  const buildAnalyticsQueryString = useCallback(() => {
    const params = new URLSearchParams();
    if (semesterFilter && semesterFilter !== 'all') params.set('semester', semesterFilter);
    if (categoryFilter && categoryFilter !== 'all') params.set('category_id', categoryFilter);
    if (isAdmin && organizerFilter && organizerFilter !== 'all') {
      params.set('organizer_id', organizerFilter);
    }
    if (eventMonth) params.set('month', eventMonth);
    if (eventYear) params.set('year', eventYear);
    return params.toString();
  }, [semesterFilter, categoryFilter, isAdmin, organizerFilter, eventMonth, eventYear]);

  const loadAnalytics = useCallback(async (silent = false) => {
    const isSilent = silent === true;
    if (analyticsAbortRef.current) {
      analyticsAbortRef.current.abort();
    }
    const controller = new AbortController();
    analyticsAbortRef.current = controller;
    const reqId = ++analyticsReqSeqRef.current;

    if (!isSilent) {
      setLoadingAnalytics(true);
      setAnalyticsLoadError('');
    }
    try {
      const qs = buildAnalyticsQueryString();
      const res = await KmaApi.get(`/btc/reports/analytics${qs ? `?${qs}` : ''}`, {
        signal: controller.signal,
      });
      if (analyticsReqSeqRef.current !== reqId) return;
      setAnalyticsData(res || null);
      if (res?.semester_config?.hk1_start_month && res?.semester_config?.hk1_end_month) {
        setSemesterBounds({
          hk1Start: Number(res.semester_config.hk1_start_month),
          hk1End: Number(res.semester_config.hk1_end_month),
        });
      }
      setAnalyticsLoadError('');
    } catch (err) {
      if (isAbortError(err) || analyticsReqSeqRef.current !== reqId) return;
      if (!isSilent) {
        const msg = err.message || 'Không thể tải dữ liệu thống kê chuyên sâu.';
        setAnalyticsLoadError(msg);
        toast.error(msg);
      }
    } finally {
      if (!isSilent && analyticsReqSeqRef.current === reqId) setLoadingAnalytics(false);
      if (analyticsAbortRef.current === controller) analyticsAbortRef.current = null;
    }
  }, [buildAnalyticsQueryString, toast]);

  useEffect(() => {
    if (activeTab === 'analytics') {
      loadAnalytics(false);
    }
    return () => {
      if (analyticsAbortRef.current) {
        analyticsAbortRef.current.abort();
        analyticsAbortRef.current = null;
      }
    };
  }, [activeTab, loadAnalytics]);

  useLiveSync(() => {
    loadEventsData(true);
    if (activeTab === 'drl') loadDrlSummary(true);
    else if (activeTab === 'analytics') loadAnalytics(true);
  }, { intervalMs: 30000 });

  useEffect(() => {
    if (activeTab === 'drl') {
      loadDrlSummary(false);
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
    const curYear = getVietnamDateParts(new Date())?.year || new Date().getFullYear();
    const merged = new Set([...fromEvents, curYear]);
    return Array.from(merged).sort((a, b) => b - a);
  }, [events]);

  const organizerOptions = useMemo(() => {
    if (!isAdmin) return [];
    const map = new Map();
    events.forEach((ev) => {
      const id = String(ev.organizer_id || ev.organizer_name || '').trim();
      const name = String(ev.organizer_name || '').trim();
      if (id && name && !map.has(id)) {
        map.set(id, name);
      }
    });
    return Array.from(map.entries())
      .map(([id, name]) => ({ id, name }))
      .sort((a, b) => a.name.localeCompare(b.name, 'vi'));
  }, [isAdmin, events]);

  const filteredEvents = useMemo(() => {
    const q = eventSearch.trim().toLowerCase();
    return enrichedEvents.filter((ev) => {
      const semOk = semesterFilter === 'all' || ev.semester === semesterFilter;
      const catOk = categoryFilter === 'all' || String(ev.category_id) === categoryFilter;
      const orgKey = String(ev.organizer_id || ev.organizer_name || '').trim();
      const orgOk = !isAdmin || organizerFilter === 'all' || orgKey === organizerFilter;
      const dateOk = matchesMonthYear(ev.start_time, eventMonth, eventYear);
      const qOk =
        !q ||
        (ev.title || '').toLowerCase().includes(q) ||
        (ev.location_name || '').toLowerCase().includes(q) ||
        (isAdmin && (ev.organizer_name || '').toLowerCase().includes(q));
      return semOk && catOk && orgOk && dateOk && qOk;
    });
  }, [
    enrichedEvents,
    eventSearch,
    semesterFilter,
    categoryFilter,
    isAdmin,
    organizerFilter,
    eventMonth,
    eventYear,
  ]);

  const {
    page: eventPage,
    setPage: setEventPage,
    pageSize: eventPageSize,
    setPageSize: setEventPageSize,
    pagedItems: pagedEvents,
  } = useClientPagination(filteredEvents);

  // SYS-04: Exclude locked/cancelled events from Tab 1 KPI totals to match /btc/dashboard
  const kpiEvents = useMemo(
    () =>
      filteredEvents.filter(
        (e) => e.moderation_status !== 'locked' && e.status !== 'cancelled'
      ),
    [filteredEvents]
  );
  const totalRegs = kpiEvents.reduce((acc, e) => acc + (e.current_seats || 0), 0);
  const totalAttended = kpiEvents.reduce((acc, e) => acc + (e.attended_count || 0), 0);
  const rate = formatCompletionPct(totalAttended, totalRegs).label;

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
      if (isAdmin && organizerFilter !== 'all') params.set('organizer_id', organizerFilter);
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
    const headers = isAdmin
      ? ['Mã sự kiện', 'Tên sự kiện', 'Đơn vị tổ chức (BTC)', 'Học kỳ', 'Địa điểm', 'Đăng ký', 'Điểm danh hợp lệ', 'Tỷ lệ (%)', 'ĐRL']
      : ['Mã sự kiện', 'Tên sự kiện', 'Học kỳ', 'Địa điểm', 'Đăng ký', 'Điểm danh hợp lệ', 'Tỷ lệ (%)', 'ĐRL'];
    downloadCsv(
      `bao_cao_su_kien_kma_${semesterFilter.replace(/\s+/g, '_')}.csv`,
      headers,
      filteredEvents.map((ev) => {
        const pct = formatCompletionPct(ev.attended_count, ev.current_seats).label;
        return isAdmin
          ? [
              ev.id,
              ev.title,
              ev.organizer_name || 'Ban Tổ Chức',
              ev.semester,
              ev.location_name,
              ev.current_seats || 0,
              ev.attended_count || 0,
              `${pct}%`,
              `+${ev.drl_points ?? 0}`,
            ]
          : [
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

  const handleExportAnalyticsExcel = async () => {
    if (exportingXlsx) return;
    setExportingXlsx(true);
    try {
      const qs = buildAnalyticsQueryString();
      const slug = semesterFilter !== 'all' ? semesterFilter.replace(/\s+/g, '_') : 'kma';
      await KmaApi.downloadFile(
        `/btc/reports/analytics/export${qs ? `?${qs}` : ''}`,
        `thong_ke_chuyen_sau_${slug}.xlsx`
      );
      toast.success('Đã xuất file Excel (.xlsx) thống kê chuyên sâu thành công.');
    } catch (err) {
      toast.error(err.message || 'Không thể xuất file Excel thống kê chuyên sâu.');
    } finally {
      setExportingXlsx(false);
    }
  };

  const handleExportAnalyticsCsv = () => {
    if (!analyticsData) return;
    const rows = [];
    for (const [grp, list] of [
      ['Khoa', analyticsData.by_faculty || []],
      ['Khóa', analyticsData.by_cohort || []],
      ['Lớp', analyticsData.by_class || []],
    ]) {
      for (const item of list) {
        rows.push([
          grp,
          item.name,
          item.unique_students,
          item.registrations,
          item.attended,
          `${Number(item.completion_rate || 0).toFixed(1)}%`,
          item.total_drl,
          item.avg_drl,
        ]);
      }
    }
    downloadCsv(
      `thong_ke_chuyen_sau_${semesterFilter.replace(/\s+/g, '_')}.csv`,
      ['Phân nhóm', 'Đơn vị / Lớp', 'Số SV', 'Lượt ĐK', 'Hoàn thành', 'Tỷ lệ (%)', 'Tổng ĐRL', 'ĐRL TB/SV'],
      rows
    );
    toast.success(`Đã xuất báo cáo CSV thống kê chuyên sâu (${rows.length} dòng).`);
  };

  const activeEventFilterCount = [
    semesterFilter !== 'all',
    categoryFilter !== 'all',
    isAdmin && organizerFilter !== 'all',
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
          {isAdmin ? 'Báo cáo toàn trường & ĐRL' : 'Thống kê & Báo cáo'}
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
          ) : activeTab === 'drl' ? (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={exportingXlsx || loadingDrl || drlItems.length === 0}
              onClick={handleExportDrlExcel}
            >
              {exportingXlsx ? 'Đang tạo Excel...' : 'Xuất Excel ĐRL (.xlsx)'}
            </button>
          ) : null}
        </div>
      </div>

      {/* Main 3-tab switch */}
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
        <button
          type="button"
          className={`filter-tab${activeTab === 'analytics' ? ' active' : ''}`}
          onClick={() => setActiveTab('analytics')}
        >
          Thống kê
        </button>
      </div>

      {activeTab === 'analytics' ? (
        <AnalyticsTab
          data={analyticsData}
          loading={loadingAnalytics}
          loadError={analyticsLoadError}
          onRetry={() => loadAnalytics(false)}
          categories={categories}
          isAdmin={isAdmin}
          organizerOptions={organizerOptions}
          organizerFilter={organizerFilter}
          onOrganizerChange={setOrganizerFilter}
          semesters={
            Array.isArray(analyticsData?.semesters) && analyticsData.semesters.length > 0
              ? analyticsData.semesters
              : semesters
          }
          availableYears={availableYears}
          semesterFilter={semesterFilter}
          onSemesterChange={setSemesterFilter}
          categoryFilter={categoryFilter}
          onCategoryChange={setCategoryFilter}
          monthFilter={eventMonth}
          yearFilter={eventYear}
          onMonthChange={setEventMonth}
          onYearChange={setEventYear}
          onExportExcel={handleExportAnalyticsExcel}
          onExportCsv={handleExportAnalyticsCsv}
          exportingXlsx={exportingXlsx}
          MonthYearFilterComponent={MonthYearFilter}
        />
      ) : activeTab === 'events' ? (
        <>
          <div className="grid grid-cols-4 gap-6" style={{ marginBottom: 24 }}>
            <div className="stat-card">
              <div className="stat-label">Sự kiện trong kỳ lọc</div>
              <div className="stat-value">
                {loadingEvents ? '—' : filteredEvents.length.toLocaleString('vi-VN')}
              </div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Tổng lượt đăng ký</div>
              <div className="stat-value text-primary">
                {loadingEvents ? '—' : totalRegs.toLocaleString('vi-VN')}
              </div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Đã điểm danh hợp lệ</div>
              <div className="stat-value" style={{ color: 'var(--color-success)' }}>
                {loadingEvents ? '—' : totalAttended.toLocaleString('vi-VN')}
              </div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Tỷ lệ hoàn tất trung bình</div>
              <div className="stat-value">{loadingEvents ? '—' : `${rate}%`}</div>
            </div>
          </div>

          <div className="card" style={{ marginBottom: 20 }}>
            <div className="card-body kma-filter-toolbar">
              <div className="kma-filter-row">
                <input
                  type="text"
                  className="form-input"
                  style={{ width: 280, maxWidth: '100%' }}
                  placeholder={
                    isAdmin
                      ? 'Tìm theo tên sự kiện, địa điểm, đơn vị tổ chức'
                      : 'Tìm theo tên sự kiện, địa điểm'
                  }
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

                  {isAdmin && (
                    <select
                      className="form-select"
                      style={{ width: 220 }}
                      aria-label="Lọc theo Đơn vị tổ chức (BTC)"
                      value={organizerFilter}
                      onChange={(e) => {
                        setOrganizerFilter(e.target.value);
                        setEventPage(1);
                      }}
                    >
                      <option value="all">Tất cả đơn vị tổ chức (BTC)</option>
                      {organizerOptions.map((org) => (
                        <option key={org.id} value={org.id}>
                          {org.name}
                        </option>
                      ))}
                    </select>
                  )}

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
              <>
                <div className="table-wrapper kma-desktop-table" style={{ border: 'none', borderRadius: 0 }}>
                  <table>
                    <thead>
                      <tr>
                        <th>Sự kiện</th>
                        {isAdmin && <th>Đơn vị tổ chức (BTC)</th>}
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
                        const { num: pctNum, label: pctLabel } = formatCompletionPct(att, regs);
                        return (
                          <tr key={ev.id}>
                            <td>
                              <div style={{ fontWeight: 700 }}>{ev.title}</div>
                              <div style={{ fontSize: 12.5, color: 'var(--color-text-muted)' }}>
                                {ev.location_name} | +{ev.drl_points ?? 0} ĐRL
                              </div>
                            </td>
                            {isAdmin && (
                              <td style={{ fontSize: 13, color: 'var(--color-text-secondary)' }}>
                                {ev.organizer_name || 'Ban Tổ Chức'}
                              </td>
                            )}
                            <td style={{ whiteSpace: 'nowrap' }}>{ev.semester}</td>
                            <td style={{ whiteSpace: 'nowrap' }}>
                              <strong>{regs.toLocaleString('vi-VN')}</strong> / {(ev.max_seats ?? 0).toLocaleString('vi-VN')}
                            </td>
                            <td style={{ fontWeight: 700, color: 'var(--color-success)', whiteSpace: 'nowrap' }}>
                              {att.toLocaleString('vi-VN')} SV
                            </td>
                            <td style={{ minWidth: 168 }}>
                              <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                                <div className="progress-bar" style={{ flex: 1, minWidth: 72 }}>
                                  <div className="progress-fill" style={{ width: `${pctNum}%` }} />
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
                                  {pctLabel}%
                                </span>
                              </div>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                <div className="kma-mobile-card-list">
                  {pagedEvents.map((ev) => {
                    const regs = ev.current_seats || 0;
                    const att = ev.attended_count || 0;
                    const { num: pctNum, label: pctLabel } = formatCompletionPct(att, regs);
                    return (
                      <article key={ev.id} className="kma-mobile-card">
                        <div className="kma-mobile-card-head">
                          <div className="kma-mobile-card-title">{ev.title}</div>
                          <span className="badge badge-neutral">{ev.semester}</span>
                        </div>
                        <div className="kma-mobile-card-meta">
                          {isAdmin && <div>BTC: {ev.organizer_name || 'Ban Tổ Chức'}</div>}
                          <div>{ev.location_name} | +{ev.drl_points ?? 0} ĐRL</div>
                        </div>
                        <div className="kma-mobile-card-kv-grid">
                          <div>
                            <span className="kma-mobile-kv-label">Đăng ký / Sức chứa</span>
                            <strong>{regs.toLocaleString('vi-VN')} / {(ev.max_seats ?? 0).toLocaleString('vi-VN')}</strong>
                          </div>
                          <div>
                            <span className="kma-mobile-kv-label">Điểm danh hợp lệ</span>
                            <strong style={{ color: 'var(--color-success)' }}>{att.toLocaleString('vi-VN')} SV</strong>
                          </div>
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                          <div className="progress-bar" style={{ flex: 1 }}>
                            <div className="progress-fill" style={{ width: `${pctNum}%` }} />
                          </div>
                          <span style={{ fontWeight: 700, fontSize: 13, whiteSpace: 'nowrap' }}>{pctLabel}%</span>
                        </div>
                      </article>
                    );
                  })}
                </div>
              </>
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
          <div className="grid grid-cols-4 gap-6" style={{ marginBottom: 24 }}>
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
            <div className="stat-card">
              <div className="stat-label">ĐRL trung bình / SV</div>
              <div className="stat-value">
                {loadingDrl
                  ? '—'
                  : (drlData?.total_students ?? 0) > 0
                  ? ((drlData?.total_drl_awarded ?? 0) / drlData.total_students).toFixed(1)
                  : '0.0'}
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
              <>
                <div className="table-wrapper kma-desktop-table" style={{ border: 'none', borderRadius: 0 }}>
                  <table className="admin-compact-table">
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
                            <td style={{ fontWeight: 600, maxWidth: 170, wordBreak: 'break-word' }}>
                              {row.full_name}
                            </td>
                            <td style={{ whiteSpace: 'nowrap', fontSize: 13 }}>
                              <div>{row.class_name || '—'}</div>
                              {row.cohort && (
                                <div style={{ fontSize: 11.5, color: 'var(--color-text-muted)' }}>
                                  Khóa {row.cohort}
                                </div>
                              )}
                            </td>
                            <td style={{ fontSize: 13, color: 'var(--color-text-secondary)', maxWidth: 160, wordBreak: 'break-word' }}>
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
                            <td style={{ fontSize: 12.5, color: 'var(--color-text-secondary)', maxWidth: 240, wordBreak: 'break-word' }}>
                              {titles.length === 0 ? (
                                <span style={{ color: 'var(--color-text-muted)' }}>—</span>
                              ) : (
                                <div
                                  title={titles.join(' | ')}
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

                <div className="kma-mobile-card-list">
                  {pagedDrlItems.map((row) => {
                    const titles = Array.isArray(row.event_titles) ? row.event_titles : [];
                    return (
                      <article key={row.user_id} className="kma-mobile-card">
                        <div className="kma-mobile-card-head">
                          <div>
                            <div className="kma-mobile-card-title">{row.full_name}</div>
                            <div style={{ fontSize: 12.5, fontWeight: 700, color: 'var(--color-primary)' }}>
                              {row.student_code || '—'}
                            </div>
                          </div>
                          <span
                            className={`badge ${
                              (row.total_drl ?? 0) > 0 ? 'badge-success' : 'badge-neutral'
                            }`}
                          >
                            +{row.total_drl ?? 0} ĐRL
                          </span>
                        </div>
                        <div className="kma-mobile-card-meta">
                          <div>
                            {row.class_name || '—'}
                            {row.cohort ? ` · Khóa ${row.cohort}` : ''}
                            {row.department ? ` · ${row.department}` : ''}
                          </div>
                          <div>
                            Hoàn thành:{' '}
                            <strong style={{ color: 'var(--color-success)' }}>{row.completed_events ?? 0}</strong> /{' '}
                            {row.registered_events ?? 0} sự kiện
                          </div>
                          {titles.length > 0 && (
                            <div style={{ color: 'var(--color-text-secondary)', lineHeight: 1.4 }}>
                              {titles.join(' | ')}
                            </div>
                          )}
                        </div>
                      </article>
                    );
                  })}
                </div>
              </>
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
