import { useState, useEffect, useMemo, useCallback } from 'react';
import { KmaApi } from '../../core/api.js';
import { downloadCsv, formatDateTimeVN } from '../../core/dataStore.js';
import {
  DEFAULT_PAGE_SIZE,
  formatMetaSeparator,
  classifyActionGroup,
} from '../../core/listUtils.js';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import Pagination from '../../components/Pagination.jsx';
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

const LOGIN_STATUS_META = {
  SUCCESS: { label: 'Thành công', badge: 'badge-success' },
  FAILED: { label: 'Thất bại', badge: 'badge-error' },
  LOCKED: { label: 'Tài khoản khóa', badge: 'badge-warning' },
};

const ACTION_GROUP_OPTIONS = [
  { key: 'all', label: 'Tất cả hành động' },
  { key: 'account', label: 'Tài khoản & Phân quyền' },
  { key: 'event', label: 'Sự kiện' },
  { key: 'attendance', label: 'Điểm danh' },
  { key: 'makeup', label: 'Điểm danh bù' },
  { key: 'system', label: 'Hệ thống & Cấu hình' },
];

export default function AuditLogsPage() {
  const { toast } = useFeedback();

  const [viewMode, setViewMode] = useState('audit'); // audit | logins
  const [logs, setLogs] = useState([]);
  const [loginRows, setLoginRows] = useState([]);
  const [auditLoaded, setAuditLoaded] = useState(false);
  const [loginsLoaded, setLoginsLoaded] = useState(false);
  const [loading, setLoading] = useState(true);

  const [roleFilter, setRoleFilter] = useState('all');
  const [actionGroupFilter, setActionGroupFilter] = useState('all');
  const [loginStatusFilter, setLoginStatusFilter] = useState('all');
  const [monthFilter, setMonthFilter] = useState('');
  const [yearFilter, setYearFilter] = useState('');
  const [searchTerm, setSearchTerm] = useState('');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE);

  const loadTab = useCallback(
    async (tab, force = false) => {
      if (!force && ((tab === 'audit' && auditLoaded) || (tab === 'logins' && loginsLoaded))) {
        return;
      }
      setLoading(true);
      try {
        if (tab === 'audit') {
          const auditRes = await KmaApi.get('/admin/audit-logs?limit=1000');
          if (Array.isArray(auditRes)) setLogs(auditRes);
          setAuditLoaded(true);
        } else {
          const loginRes = await KmaApi.get('/admin/login-history?limit=1000');
          if (Array.isArray(loginRes)) setLoginRows(loginRes);
          setLoginsLoaded(true);
        }
      } catch (err) {
        toast.error(err.message || 'Không thể tải nhật ký hệ thống từ CSDL.');
      } finally {
        setLoading(false);
      }
    },
    [auditLoaded, loginsLoaded, toast]
  );

  useEffect(() => {
    document.title = 'Nhật ký hệ thống & Lịch sử đăng nhập — KMA Hub';
  }, []);

  useEffect(() => {
    loadTab(viewMode, false);
  }, [viewMode, loadTab]);

  const availableYears = useMemo(() => {
    const items = viewMode === 'audit' ? logs : loginRows;
    return extractAvailableYears(items, (r) => (viewMode === 'audit' ? r.created_at : r.logged_in_at));
  }, [viewMode, logs, loginRows]);

  const filteredAudit = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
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
  }, [logs, roleFilter, actionGroupFilter, monthFilter, yearFilter, searchTerm]);

  const filteredLogins = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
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
  }, [loginRows, roleFilter, loginStatusFilter, monthFilter, yearFilter, searchTerm]);

  const activeList = viewMode === 'audit' ? filteredAudit : filteredLogins;
  const totalPages = Math.max(1, Math.ceil(activeList.length / pageSize));
  useEffect(() => {
    if (page > totalPages) setPage(totalPages);
  }, [page, totalPages]);

  const paged = useMemo(() => {
    const start = (page - 1) * pageSize;
    return activeList.slice(start, start + pageSize);
  }, [activeList, page, pageSize]);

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
            disabled={loading}
            onClick={() => loadTab(viewMode, true)}
          >
            Làm mới
          </button>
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
        <div className="notice" style={{ marginBottom: 16, borderLeftColor: 'var(--color-info)' }}>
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

          <div className="kma-filter-controls">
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

      <div className="card">
        <div className="table-wrapper" style={{ border: 'none', borderRadius: 0 }}>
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
                {loading ? (
                  <tr>
                    <td colSpan={5} style={{ textAlign: 'center', padding: 32, color: 'var(--color-text-muted)' }}>
                      Đang tải nhật ký hệ thống...
                    </td>
                  </tr>
                ) : paged.length === 0 ? (
                  <tr>
                    <td colSpan={5} style={{ textAlign: 'center', padding: 32, color: 'var(--color-text-muted)' }}>
                      Chưa có bản ghi nhật ký nào khớp điều kiện lọc.
                    </td>
                  </tr>
                ) : (
                  paged.map((l) => {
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
                  })
                )}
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
                {loading ? (
                  <tr>
                    <td colSpan={6} style={{ textAlign: 'center', padding: 32, color: 'var(--color-text-muted)' }}>
                      Đang tải lịch sử phiên đăng nhập...
                    </td>
                  </tr>
                ) : paged.length === 0 ? (
                  <tr>
                    <td colSpan={6} style={{ textAlign: 'center', padding: 32, color: 'var(--color-text-muted)' }}>
                      Chưa có phiên đăng nhập nào khớp điều kiện lọc.
                    </td>
                  </tr>
                ) : (
                  paged.map((r) => {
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
                  })
                )}
              </tbody>
            </table>
          )}
        </div>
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
