import { useState, useEffect, useMemo, useCallback, useRef, useDeferredValue } from 'react';
import { useSearchParams } from 'react-router-dom';
import { KmaApi, isAbortError } from '../../core/api.js';
import { downloadCsv, formatDateTimeVN } from '../../core/dataStore.js';
import {
  LOGIN_STATUS_META,
  ACTION_GROUP_OPTIONS,
  formatMetaSeparator,
  classifyActionGroup,
} from '../../core/listUtils.js';
import { useClientPagination } from '../../hooks/useClientPagination.js';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import Pagination from '../../components/Pagination.jsx';
import LoadErrorState from '../../components/LoadErrorState.jsx';
import MonthYearFilter, {
  extractAvailableYears,
  matchesMonthYear,
} from '../../components/MonthYearFilter.jsx';

const ROLE_META = {
  admin: { label: 'Admin', badge: 'badge-warning' },
  btc: { label: 'BTC', badge: 'badge-primary' },
  student: { label: 'Sinh viên', badge: 'badge-success' },
  system: { label: 'Hệ thống', badge: 'badge-neutral' },
  unknown: { label: 'Không xác định', badge: 'badge-neutral' },
};

export default function AuditLogsPage() {
  const { toast } = useFeedback();
  const [searchParams, setSearchParams] = useSearchParams();

  const [viewMode, setViewMode] = useState(() =>
    searchParams.get('tab') === 'logins' ? 'logins' : 'audit'
  ); // audit | logins
  const [logs, setLogs] = useState([]);
  const [loginRows, setLoginRows] = useState([]);
  const [auditLoaded, setAuditLoaded] = useState(false);
  const [loginsLoaded, setLoginsLoaded] = useState(false);
  const [auditLoading, setAuditLoading] = useState(true);
  const [auditError, setAuditError] = useState('');
  const [loginLoading, setLoginLoading] = useState(false);
  const [loginError, setLoginError] = useState('');
  const auditReqSeqRef = useRef(0);
  const loginReqSeqRef = useRef(0);
  const auditAbortRef = useRef(null);
  const loginAbortRef = useRef(null);

  const [roleFilter, setRoleFilter] = useState(() => searchParams.get('role') || 'all');
  const [actionGroupFilter, setActionGroupFilter] = useState(() => searchParams.get('group') || 'all');
  const [loginStatusFilter, setLoginStatusFilter] = useState(() => searchParams.get('login_status') || 'all');
  const [monthFilter, setMonthFilter] = useState(() => searchParams.get('month') || '');
  const [yearFilter, setYearFilter] = useState(() => searchParams.get('year') || '');
  const [searchTerm, setSearchTerm] = useState(() => searchParams.get('q') || '');
  const deferredSearchTerm = useDeferredValue(searchTerm);
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const lastSyncedSearchRef = useRef(searchParams.toString());

  useEffect(() => {
    const current = searchParams.toString();
    if (current === lastSyncedSearchRef.current) return;
    lastSyncedSearchRef.current = current;
    setViewMode(searchParams.get('tab') === 'logins' ? 'logins' : 'audit');
    setRoleFilter(searchParams.get('role') || 'all');
    setActionGroupFilter(searchParams.get('group') || 'all');
    setLoginStatusFilter(searchParams.get('login_status') || 'all');
    setMonthFilter(searchParams.get('month') || '');
    setYearFilter(searchParams.get('year') || '');
    setSearchTerm(searchParams.get('q') || '');
  }, [searchParams]);

  useEffect(() => {
    const next = new URLSearchParams(lastSyncedSearchRef.current);
    if (viewMode === 'logins') next.set('tab', 'logins');
    else next.delete('tab');
    if (roleFilter !== 'all') next.set('role', roleFilter);
    else next.delete('role');
    if (actionGroupFilter !== 'all') next.set('group', actionGroupFilter);
    else next.delete('group');
    if (loginStatusFilter !== 'all') next.set('login_status', loginStatusFilter);
    else next.delete('login_status');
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
  }, [
    viewMode,
    roleFilter,
    actionGroupFilter,
    loginStatusFilter,
    monthFilter,
    yearFilter,
    searchTerm,
    setSearchParams,
  ]);

  const loadTab = useCallback(
    async (tab, force = false) => {
      if (tab === 'audit') {
        if (!force && auditLoaded) return;
        if (auditAbortRef.current) auditAbortRef.current.abort();
        const controller = new AbortController();
        auditAbortRef.current = controller;
        const reqId = ++auditReqSeqRef.current;
        setAuditLoading(true);
        setAuditError('');
        try {
          const auditRes = await KmaApi.get('/admin/audit-logs?limit=1000', {
            signal: controller.signal,
          });
          if (auditReqSeqRef.current !== reqId) return;
          if (Array.isArray(auditRes)) setLogs(auditRes);
          setAuditLoaded(true);
        } catch (err) {
          if (isAbortError(err) || auditReqSeqRef.current !== reqId) return;
          const msg = err.message || 'Không thể tải nhật ký hệ thống.';
          setAuditError(msg);
          toast.error(msg);
        } finally {
          if (auditReqSeqRef.current === reqId) setAuditLoading(false);
          if (auditAbortRef.current === controller) auditAbortRef.current = null;
        }
        return;
      }

      if (!force && loginsLoaded) return;
      if (loginAbortRef.current) loginAbortRef.current.abort();
      const controller = new AbortController();
      loginAbortRef.current = controller;
      const reqId = ++loginReqSeqRef.current;
      setLoginLoading(true);
      setLoginError('');
      try {
        const loginRes = await KmaApi.get('/admin/login-history?limit=1000', {
          signal: controller.signal,
        });
        if (loginReqSeqRef.current !== reqId) return;
        if (Array.isArray(loginRes)) setLoginRows(loginRes);
        setLoginsLoaded(true);
      } catch (err) {
        if (isAbortError(err) || loginReqSeqRef.current !== reqId) return;
        const msg = err.message || 'Không thể tải lịch sử phiên đăng nhập.';
        setLoginError(msg);
        toast.error(msg);
      } finally {
        if (loginReqSeqRef.current === reqId) setLoginLoading(false);
        if (loginAbortRef.current === controller) loginAbortRef.current = null;
      }
    },
    [auditLoaded, loginsLoaded, toast]
  );

  useEffect(() => {
    document.title = 'Nhật ký hệ thống & Lịch sử đăng nhập — KMA Hub';
    return () => {
      if (auditAbortRef.current) auditAbortRef.current.abort();
      if (loginAbortRef.current) loginAbortRef.current.abort();
    };
  }, []);

  useEffect(() => {
    loadTab(viewMode, false);
  }, [viewMode, loadTab]);

  const activeLoading = viewMode === 'audit' ? auditLoading : loginLoading;
  const activeError = viewMode === 'audit' ? auditError : loginError;

  const availableYears = useMemo(() => {
    const items = viewMode === 'audit' ? logs : loginRows;
    return extractAvailableYears(items, (r) => (viewMode === 'audit' ? r.created_at : r.logged_in_at));
  }, [viewMode, logs, loginRows]);

  const filteredAudit = useMemo(() => {
    const q = deferredSearchTerm.trim().toLowerCase();
    return logs.filter((l) => {
      const roleOk = roleFilter === 'all' || l.actor_role === roleFilter;
      const groupOk = actionGroupFilter === 'all' || classifyActionGroup(l) === actionGroupFilter;
      const dateOk = matchesMonthYear(l.created_at, monthFilter, yearFilter);
      const formattedDetail = formatMetaSeparator(l.detail || '');
      const qOk =
        !q ||
        (l.actor_label || '').toLowerCase().includes(q) ||
        (l.action || '').toLowerCase().includes(q) ||
        (l.target || '').toLowerCase().includes(q) ||
        formattedDetail.toLowerCase().includes(q);
      return roleOk && groupOk && dateOk && qOk;
    });
  }, [logs, roleFilter, actionGroupFilter, monthFilter, yearFilter, deferredSearchTerm]);

  const filteredLogins = useMemo(() => {
    const q = deferredSearchTerm.trim().toLowerCase();
    return loginRows.filter((r) => {
      const roleOk = roleFilter === 'all' || r.actor_role === roleFilter;
      const statusOk = loginStatusFilter === 'all' || r.status === loginStatusFilter;
      const dateOk = matchesMonthYear(r.logged_in_at, monthFilter, yearFilter);
      const qOk =
        !q ||
        (r.username_attempted || '').toLowerCase().includes(q) ||
        (r.full_name || '').toLowerCase().includes(q) ||
        (r.student_code || '').toLowerCase().includes(q) ||
        (r.ip_address || '').toLowerCase().includes(q) ||
        formatMetaSeparator(r.device_label || '').toLowerCase().includes(q) ||
        formatMetaSeparator(r.detail || '').toLowerCase().includes(q);
      return roleOk && statusOk && dateOk && qOk;
    });
  }, [loginRows, roleFilter, loginStatusFilter, monthFilter, yearFilter, deferredSearchTerm]);

  const activeList = viewMode === 'audit' ? filteredAudit : filteredLogins;
  const {
    page,
    setPage,
    pageSize,
    setPageSize,
    pagedItems: paged,
  } = useClientPagination(activeList);

  const handleExport = () => {
    if (viewMode === 'audit') {
      downloadCsv(
        'kma_hub_audit_logs.csv',
        ['Thời gian', 'Người thực hiện', 'Vai trò', 'Hành động', 'Đối tượng', 'Chi tiết'],
        filteredAudit.map((l) => [
          formatDateTimeVN(l.created_at),
          formatMetaSeparator(l.actor_label),
          l.actor_role,
          formatMetaSeparator(l.action),
          formatMetaSeparator(l.target),
          formatMetaSeparator(l.detail || ''),
        ])
      );
      toast.success(`Đã xuất ${filteredAudit.length} dòng nhật ký thao tác.`);
    } else {
      downloadCsv(
        'kma_hub_login_history.csv',
        ['Thời gian', 'Tài khoản', 'Họ tên', 'Vai trò', 'Địa chỉ IP', 'Thiết bị / Trình duyệt', 'Trạng thái', 'Chi tiết'],
        filteredLogins.map((r) => [
          formatDateTimeVN(r.logged_in_at),
          r.student_code || r.username_attempted,
          r.full_name || '',
          r.actor_role,
          r.ip_address,
          formatMetaSeparator(r.device_label || ''),
          r.status,
          formatMetaSeparator(r.detail || ''),
        ])
      );
      toast.success(`Đã xuất ${filteredLogins.length} dòng lịch sử đăng nhập.`);
    }
  };

  const activeFilterCount = [
    viewMode === 'audit' ? actionGroupFilter !== 'all' : loginStatusFilter !== 'all',
    Boolean(monthFilter),
    Boolean(yearFilter),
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
        <div>
          <h1 style={{ fontSize: 26, fontWeight: 800, color: 'var(--color-text-primary)', margin: 0 }}>
            Nhật ký hệ thống &amp; Phiên đăng nhập
          </h1>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button
            type="button"
            className="btn btn-outline btn-sm"
            disabled={activeList.length === 0}
            onClick={handleExport}
          >
            Xuất CSV ({activeList.length})
          </button>
        </div>
      </div>

      {/* Main View Mode Tabs */}
      <div className="filter-tabs" style={{ marginBottom: 16 }}>
        <button
          type="button"
          className={`filter-tab${viewMode === 'audit' ? ' active' : ''}`}
          onClick={() => {
            setViewMode('audit');
            setPage(1);
          }}
        >
          Nhật ký thao tác hệ thống{auditLoaded ? ` (${logs.length})` : ''}
        </button>
        <button
          type="button"
          className={`filter-tab${viewMode === 'logins' ? ' active' : ''}`}
          onClick={() => {
            setViewMode('logins');
            setPage(1);
          }}
        >
          Lịch sử phiên đăng nhập{loginsLoaded ? ` (${loginRows.length})` : ''}
        </button>
      </div>

      {((viewMode === 'audit' && logs.length >= 1000) ||
        (viewMode === 'logins' && loginRows.length >= 1000)) && (
        <div className="notice" style={{ marginBottom: 16 }}>
          <div className="notice-title">Giới hạn hiển thị 1.000 bản ghi gần nhất</div>
          <p>
            Hệ thống đang tải tối đa 1.000 bản ghi mới nhất để đảm bảo hiệu năng trình duyệt. Hãy sử dụng bộ lọc hoặc Xuất CSV cho phạm vi hiện tại.
          </p>
        </div>
      )}

      {/* Search + Role + Action Group / Status + Month/Year Filter Bar */}
      <div className="card" style={{ marginBottom: 20 }}>
        <div className="card-body kma-filter-toolbar">
          <div className="kma-filter-row">
            <div className="filter-tabs">
              {[
                { key: 'all', label: 'Tất cả vai trò' },
                { key: 'admin', label: 'Quản trị viên' },
                { key: 'btc', label: 'Ban Tổ Chức' },
                { key: 'student', label: 'Sinh viên' },
              ].map((t) => (
                <button
                  key={t.key}
                  type="button"
                  className={`filter-tab${roleFilter === t.key ? ' active' : ''}`}
                  onClick={() => {
                    setRoleFilter(t.key);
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
              style={{ width: 310, maxWidth: '100%' }}
              placeholder={
                viewMode === 'audit'
                  ? 'Tìm người thực hiện, hành động, chi tiết'
                  : 'Tìm tài khoản, IP, thiết bị'
              }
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
              {viewMode === 'audit' ? (
                <select
                  className="form-select"
                  style={{ width: 215 }}
                  aria-label="Lọc nhóm hành động"
                  value={actionGroupFilter}
                  onChange={(e) => {
                    setActionGroupFilter(e.target.value);
                    setPage(1);
                  }}
                >
                  {ACTION_GROUP_OPTIONS.map((opt) => (
                    <option key={opt.key} value={opt.key}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              ) : (
                <select
                  className="form-select"
                  style={{ width: 165 }}
                  aria-label="Lọc trạng thái đăng nhập"
                  value={loginStatusFilter}
                  onChange={(e) => {
                    setLoginStatusFilter(e.target.value);
                    setPage(1);
                  }}
                >
                  <option value="all">Mọi trạng thái</option>
                  <option value="SUCCESS">Thành công</option>
                  <option value="FAILED">Thất bại</option>
                  <option value="LOCKED">Tài khoản khóa</option>
                </select>
              )}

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
      </div>

      <div className="card">
        {activeLoading ? (
          <div className="kma-table-empty">
            {viewMode === 'audit' ? 'Đang tải nhật ký hệ thống...' : 'Đang tải lịch sử phiên đăng nhập...'}
          </div>
        ) : activeError && activeList.length === 0 ? (
          <LoadErrorState message={activeError} onRetry={() => loadTab(viewMode, true)} />
        ) : paged.length === 0 ? (
          <div className="kma-table-empty">
            {viewMode === 'audit'
              ? 'Chưa có bản ghi nhật ký nào khớp điều kiện lọc.'
              : 'Chưa có phiên đăng nhập nào khớp điều kiện lọc.'}
          </div>
        ) : (
          <>
          <div className="table-wrapper kma-desktop-table" style={{ border: 'none', borderRadius: 0 }}>
            {viewMode === 'audit' ? (
              <table>
                <thead>
                  <tr>
                    <th>Thời gian</th>
                    <th>Người thực hiện</th>
                    <th>Hành động</th>
                    <th>Đối tượng</th>
                    <th>Chi tiết</th>
                  </tr>
                </thead>
                <tbody>
                  {paged.map((l) => {
                    const rm = ROLE_META[l.actor_role] || ROLE_META.system;
                    return (
                      <tr key={l.id}>
                        <td style={{ whiteSpace: 'nowrap', fontSize: 12.5 }}>{formatDateTimeVN(l.created_at)}</td>
                        <td style={{ minWidth: 210, maxWidth: 280 }}>
                          <div
                            title={formatMetaSeparator(l.actor_label)}
                            style={{
                              fontWeight: 700,
                              fontSize: 13,
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                              marginBottom: 3,
                            }}
                          >
                            {formatMetaSeparator(l.actor_label)}
                          </div>
                          <span className={`badge ${rm.badge}`}>{rm.label}</span>
                        </td>
                        <td style={{ fontWeight: 600, color: 'var(--color-primary)', maxWidth: 190 }}>
                          {formatMetaSeparator(l.action)}
                        </td>
                        <td style={{ fontWeight: 600, maxWidth: 200, wordBreak: 'break-word' }}>
                          {formatMetaSeparator(l.target)}
                        </td>
                        <td
                          style={{
                            color: 'var(--color-text-secondary)',
                            fontSize: 12.5,
                            maxWidth: 280,
                            wordBreak: 'break-word',
                            lineHeight: 1.4,
                          }}
                        >
                          {formatMetaSeparator(l.detail) || '—'}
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
                    <th>Thời gian</th>
                    <th>Tài khoản</th>
                    <th>Địa chỉ IP</th>
                    <th>Thiết bị / Trình duyệt</th>
                    <th>Trạng thái</th>
                    <th>Chi tiết</th>
                  </tr>
                </thead>
                <tbody>
                  {paged.map((r) => {
                    const rm = ROLE_META[r.actor_role] || ROLE_META.unknown;
                    const sm = LOGIN_STATUS_META[r.status] || LOGIN_STATUS_META.FAILED;
                    return (
                      <tr key={r.id}>
                        <td style={{ whiteSpace: 'nowrap', fontSize: 13 }}>{formatDateTimeVN(r.logged_in_at)}</td>
                        <td>
                          <div style={{ fontWeight: 700 }}>
                            {r.full_name ? `${r.full_name} (${r.student_code || r.username_attempted})` : r.username_attempted}
                          </div>
                          <span className={`badge ${rm.badge}`}>{rm.label}</span>
                        </td>
                        <td style={{ fontFamily: 'monospace', fontWeight: 600, fontSize: 13 }}>{r.ip_address}</td>
                        <td style={{ fontSize: 13 }}>{formatMetaSeparator(r.device_label) || '—'}</td>
                        <td>
                          <span className={`badge ${sm.badge}`}>{sm.label}</span>
                        </td>
                        <td style={{ fontSize: 13, color: 'var(--color-text-secondary)' }}>
                          {formatMetaSeparator(r.detail) || '—'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            )}
          </div>

          <div className="kma-mobile-card-list">
            {viewMode === 'audit'
              ? paged.map((l) => {
                  const rm = ROLE_META[l.actor_role] || ROLE_META.system;
                  const detailText = formatMetaSeparator(l.detail);
                  return (
                    <article key={l.id} className="kma-mobile-card">
                      <div className="kma-mobile-card-head">
                        <div className="kma-mobile-card-title" style={{ color: 'var(--color-primary)', fontSize: 14 }}>
                          {formatMetaSeparator(l.action)}
                        </div>
                        <span className={`badge ${rm.badge}`}>{rm.label}</span>
                      </div>
                      <div className="kma-mobile-card-meta">
                        <div>{formatDateTimeVN(l.created_at)}</div>
                        <div style={{ fontWeight: 600, color: 'var(--color-text-primary)', wordBreak: 'break-word' }}>
                          {formatMetaSeparator(l.actor_label)}
                        </div>
                        {l.target && (
                          <div style={{ wordBreak: 'break-word' }}>
                            <strong>Đối tượng:</strong> {formatMetaSeparator(l.target)}
                          </div>
                        )}
                        {detailText && (
                          <div style={{ color: 'var(--color-text-secondary)', wordBreak: 'break-word', lineHeight: 1.4 }}>
                            {detailText}
                          </div>
                        )}
                      </div>
                    </article>
                  );
                })
              : paged.map((r) => {
                  const rm = ROLE_META[r.actor_role] || ROLE_META.unknown;
                  const sm = LOGIN_STATUS_META[r.status] || LOGIN_STATUS_META.FAILED;
                  const detailText = formatMetaSeparator(r.detail);
                  return (
                    <article key={r.id} className="kma-mobile-card">
                      <div className="kma-mobile-card-head">
                        <div className="kma-mobile-card-title" style={{ fontSize: 14 }}>
                          {r.full_name
                            ? `${r.full_name} (${r.student_code || r.username_attempted})`
                            : r.username_attempted}
                        </div>
                        <span className={`badge ${sm.badge}`}>{sm.label}</span>
                      </div>
                      <div className="kma-mobile-card-meta">
                        <div>{formatDateTimeVN(r.logged_in_at)}</div>
                        <div style={{ fontFamily: 'monospace', fontWeight: 600, wordBreak: 'break-all' }}>
                          IP: {r.ip_address || '—'}
                        </div>
                        <div>{formatMetaSeparator(r.device_label) || '—'}</div>
                        {detailText && (
                          <div style={{ color: 'var(--color-text-secondary)', wordBreak: 'break-word' }}>
                            {detailText}
                          </div>
                        )}
                      </div>
                      <div className="kma-mobile-card-badges">
                        <span className={`badge ${rm.badge}`}>{rm.label}</span>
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
          onPageSizeChange={setPageSize}
          itemLabel={viewMode === 'audit' ? 'nhật ký' : 'phiên đăng nhập'}
        />
      </div>
    </>
  );
}
