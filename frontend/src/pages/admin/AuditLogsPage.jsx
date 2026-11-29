import { useState, useEffect, useMemo, useCallback } from 'react';
import { KmaApi } from '../../core/api.js';
import { downloadCsv, formatDateTimeVN } from '../../core/dataStore.js';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import Pagination from '../../components/Pagination.jsx';
import MonthYearFilter, {
  extractAvailableYears,
  matchesMonthYear,
} from '../../components/MonthYearFilter.jsx';

const PAGE_SIZE = 8;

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

export default function AuditLogsPage() {
  const { toast } = useFeedback();

  const [viewMode, setViewMode] = useState('audit'); // audit | logins
  const [logs, setLogs] = useState([]);
  const [loginRows, setLoginRows] = useState([]);
  const [loading, setLoading] = useState(true);

  const [roleFilter, setRoleFilter] = useState('all');
  const [loginStatusFilter, setLoginStatusFilter] = useState('all');
  const [monthFilter, setMonthFilter] = useState('');
  const [yearFilter, setYearFilter] = useState('');
  const [searchTerm, setSearchTerm] = useState('');
  const [page, setPage] = useState(1);

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [auditRes, loginRes] = await Promise.all([
        KmaApi.get('/admin/audit-logs?limit=500'),
        KmaApi.get('/admin/login-history?limit=500'),
      ]);
      if (Array.isArray(auditRes)) setLogs(auditRes);
      if (Array.isArray(loginRes)) setLoginRows(loginRes);
    } catch (err) {
      toast.error(err.message || 'Không thể tải nhật ký hệ thống từ CSDL.');
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    document.title = 'Nhật ký hệ thống & Lịch sử đăng nhập — KMA Hub';
    loadData();
  }, [loadData]);

  const availableYears = useMemo(() => {
    const items = viewMode === 'audit' ? logs : loginRows;
    return extractAvailableYears(items, (r) => (viewMode === 'audit' ? r.created_at : r.logged_in_at));
  }, [viewMode, logs, loginRows]);

  const filteredAudit = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return logs.filter((l) => {
      const roleOk = roleFilter === 'all' || l.actor_role === roleFilter;
      const dateOk = matchesMonthYear(l.created_at, monthFilter, yearFilter);
      const qOk =
        !q ||
        (l.actor_label || '').toLowerCase().includes(q) ||
        (l.action || '').toLowerCase().includes(q) ||
        (l.target || '').toLowerCase().includes(q) ||
        (l.detail || '').toLowerCase().includes(q);
      return roleOk && dateOk && qOk;
    });
  }, [logs, roleFilter, monthFilter, yearFilter, searchTerm]);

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
        (r.device_label || '').toLowerCase().includes(q) ||
        (r.detail || '').toLowerCase().includes(q);
      return roleOk && statusOk && dateOk && qOk;
    });
  }, [loginRows, roleFilter, loginStatusFilter, monthFilter, yearFilter, searchTerm]);

  const activeList = viewMode === 'audit' ? filteredAudit : filteredLogins;
  const totalPages = Math.max(1, Math.ceil(activeList.length / PAGE_SIZE));
  useEffect(() => {
    if (page > totalPages) setPage(totalPages);
  }, [page, totalPages]);

  const paged = useMemo(() => {
    const start = (page - 1) * PAGE_SIZE;
    return activeList.slice(start, start + PAGE_SIZE);
  }, [activeList, page]);

  const handleExport = () => {
    if (viewMode === 'audit') {
      downloadCsv(
        'kma_hub_audit_logs.csv',
        ['Thời gian', 'Người thực hiện', 'Vai trò', 'Hành động', 'Đối tượng', 'Chi tiết'],
        filteredAudit.map((l) => [
          formatDateTimeVN(l.created_at),
          l.actor_label,
          l.actor_role,
          l.action,
          l.target,
          l.detail || '',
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
          r.device_label || '',
          r.status,
          r.detail || '',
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
          <button type="button" className="btn btn-outline btn-sm" onClick={loadData}>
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
          Nhật ký thao tác hệ thống ({logs.length})
        </button>
        <button
          type="button"
          className={`filter-tab${viewMode === 'logins' ? ' active' : ''}`}
          onClick={() => {
            setViewMode('logins');
            setPage(1);
          }}
        >
          Lịch sử phiên đăng nhập ({loginRows.length})
        </button>
      </div>

      {/* Search + Role + Status + Month/Year Filter Bar */}
      <div className="card" style={{ marginBottom: 20 }}>
        <div
          className="card-body"
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 12,
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 12, flexWrap: 'wrap' }}>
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

            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              {viewMode === 'logins' && (
                <select
                  className="form-select"
                  style={{ width: 150 }}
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

              <input
                type="text"
                className="form-input"
                style={{ width: 250 }}
                placeholder={
                  viewMode === 'audit'
                    ? 'Tìm MSSV, hành động, sự kiện...'
                    : 'Tìm MSSV, họ tên, IP, thiết bị...'
                }
                value={searchTerm}
                onChange={(e) => {
                  setSearchTerm(e.target.value);
                  setPage(1);
                }}
              />
            </div>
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
                        <td style={{ maxWidth: 210 }}>
                          <div
                            title={l.actor_label}
                            style={{
                              fontWeight: 700,
                              overflow: 'hidden',
                              textOverflow: 'ellipsis',
                              whiteSpace: 'nowrap',
                            }}
                          >
                            {l.actor_label}
                          </div>
                          <span className={`badge ${rm.badge}`}>{rm.label}</span>
                        </td>
                        <td style={{ fontWeight: 600, color: 'var(--color-primary)', maxWidth: 180 }}>
                          {l.action}
                        </td>
                        <td style={{ fontWeight: 600, maxWidth: 200, wordBreak: 'break-word' }}>{l.target}</td>
                        <td
                          style={{
                            color: 'var(--color-text-secondary)',
                            fontSize: 12.5,
                            maxWidth: 280,
                            wordBreak: 'break-word',
                            lineHeight: 1.4,
                          }}
                        >
                          {l.detail}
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
                        <td style={{ fontSize: 13 }}>{r.device_label || '—'}</td>
                        <td>
                          <span className={`badge ${sm.badge}`}>{sm.label}</span>
                        </td>
                        <td style={{ fontSize: 13, color: 'var(--color-text-secondary)' }}>{r.detail || '—'}</td>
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
          pageSize={PAGE_SIZE}
          onPageChange={setPage}
          itemLabel={viewMode === 'audit' ? 'nhật ký' : 'phiên đăng nhập'}
        />
      </div>
    </>
  );
}
