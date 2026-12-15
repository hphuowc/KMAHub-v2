import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { KmaApi, isAbortError } from '../../core/api.js';
import { downloadCsv, formatDateTimeVN } from '../../core/dataStore.js';
import {
  ACTION_GROUP_OPTIONS,
  formatMetaSeparator,
  classifyActionGroup,
} from '../../core/listUtils.js';
import { useClientPagination } from '../../hooks/useClientPagination.js';
import { useAuth } from '../../context/AuthContext.jsx';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import Pagination from '../../components/Pagination.jsx';
import LoadErrorState from '../../components/LoadErrorState.jsx';
import MonthYearFilter, {
  extractAvailableYears,
  matchesMonthYear,
} from '../../components/MonthYearFilter.jsx';

const ACTION_GROUP_BADGES = {
  account: { label: 'Tài khoản', cls: 'badge-warning' },
  event: { label: 'Sự kiện', cls: 'badge-primary' },
  attendance: { label: 'Điểm danh', cls: 'badge-success' },
  makeup: { label: 'Điểm danh bù', cls: 'badge-neutral' },
  system: { label: 'Hệ thống', cls: 'badge-neutral' },
};

export default function ActivityLogsPage({ roleOverride }) {
  const { user } = useAuth();
  const { toast } = useFeedback();

  const role = roleOverride || user.role || 'student';
  const groupOptions = useMemo(() => {
    if (role === 'student') {
      return ACTION_GROUP_OPTIONS.filter((opt) => opt.key !== 'account' && opt.key !== 'system');
    }
    return ACTION_GROUP_OPTIONS;
  }, [role]);
  const [logs, setLogs] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const reqSeqRef = useRef(0);

  const [actionGroup, setActionGroup] = useState('all');
  const [monthFilter, setMonthFilter] = useState('');
  const [yearFilter, setYearFilter] = useState('');
  const [searchTerm, setSearchTerm] = useState('');

  const loadLogs = useCallback(async () => {
    const reqId = ++reqSeqRef.current;
    setLoading(true);
    setLoadError('');
    try {
      const res = await KmaApi.get('/auth/my-audit-logs?limit=1000');
      if (reqSeqRef.current !== reqId) return;
      if (Array.isArray(res)) {
        setLogs(res);
      }
    } catch (err) {
      if (isAbortError(err) || reqSeqRef.current !== reqId) return;
      const msg = err.message || 'Không thể tải nhật ký hoạt động cá nhân.';
      setLoadError(msg);
      toast.error(msg);
    } finally {
      if (reqSeqRef.current === reqId) setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    document.title =
      role === 'btc'
        ? 'Nhật ký hoạt động Ban Tổ Chức — KMA Hub'
        : 'Nhật ký hoạt động cá nhân — KMA Hub';
    loadLogs();
  }, [role, loadLogs]);

  const availableYears = useMemo(
    () => extractAvailableYears(logs, (item) => item.created_at),
    [logs]
  );

  const filteredLogs = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return logs.filter((item) => {
      const group = classifyActionGroup(item);
      const groupOk = actionGroup === 'all' || group === actionGroup;
      const dateOk = matchesMonthYear(item.created_at, monthFilter, yearFilter);
      const detailFormatted = formatMetaSeparator(item.detail || '');
      const qOk =
        !q ||
        String(item.action || '').toLowerCase().includes(q) ||
        String(item.target || '').toLowerCase().includes(q) ||
        detailFormatted.toLowerCase().includes(q);
      return groupOk && dateOk && qOk;
    });
  }, [logs, actionGroup, monthFilter, yearFilter, searchTerm]);

  const {
    page,
    setPage,
    pageSize,
    setPageSize,
    pagedItems: pagedLogs,
  } = useClientPagination(filteredLogs);

  const handleExportCsv = () => {
    downloadCsv(
      `nhat_ky_hoat_dong_${role}_kma.csv`,
      ['Thời gian', 'Nhóm hành động', 'Hành động', 'Đối tượng', 'Chi tiết'],
      filteredLogs.map((l) => {
        const grp = ACTION_GROUP_BADGES[classifyActionGroup(l)]?.label || 'Khác';
        return [
          formatDateTimeVN(l.created_at),
          grp,
          formatMetaSeparator(l.action || ''),
          formatMetaSeparator(l.target || ''),
          formatMetaSeparator(l.detail || ''),
        ];
      })
    );
    toast.success(`Đã xuất ${filteredLogs.length} dòng nhật ký hoạt động.`);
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
            Nhật ký hoạt động
          </h1>
          <p style={{ fontSize: 13.5, color: 'var(--color-text-muted)', marginTop: 4, marginBottom: 0 }}>
            {role === 'btc'
              ? 'Theo dõi toàn bộ thao tác tạo sự kiện, mở phiên điểm danh và duyệt đơn của tài khoản Ban Tổ Chức'
              : 'Theo dõi toàn bộ lịch sử thao tác đăng ký, điểm danh, gửi đơn bù và bảo mật tài khoản của bạn'}
          </p>
        </div>
        <div style={{ display: 'flex', gap: 8 }}>
          <button
            type="button"
            className="btn btn-outline btn-sm"
            disabled={filteredLogs.length === 0}
            onClick={handleExportCsv}
          >
            Xuất CSV ({filteredLogs.length})
          </button>
        </div>
      </div>

      <div className="card" style={{ marginBottom: 20 }}>
        <div className="card-body kma-filter-toolbar">
          <div className="kma-filter-row">
            <div className="kma-filter-controls">
              <select
                className="form-select"
                style={{ width: 215 }}
                aria-label="Lọc nhóm hành động"
                value={actionGroup}
                onChange={(e) => {
                  setActionGroup(e.target.value);
                  setPage(1);
                }}
              >
                {groupOptions.map((opt) => (
                  <option key={opt.key} value={opt.key}>
                    {opt.label}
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

            <input
              type="text"
              className="form-input"
              style={{ width: 290, maxWidth: '100%' }}
              placeholder="Tìm theo hành động, đối tượng, chi tiết"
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
        {loading ? (
          <div className="kma-table-empty">Đang tải nhật ký hoạt động...</div>
        ) : loadError && logs.length === 0 ? (
          <LoadErrorState message={loadError} onRetry={loadLogs} />
        ) : pagedLogs.length === 0 ? (
          <div className="kma-table-empty">
            {logs.length === 0
              ? 'Chưa có nhật ký hoạt động nào.'
              : 'Chưa có nhật ký hoạt động nào khớp điều kiện lọc.'}
          </div>
        ) : (
          <>
            <div className="table-wrapper kma-desktop-table" style={{ border: 'none', borderRadius: 0 }}>
              <table>
                <thead>
                  <tr>
                    <th>Thời gian</th>
                    <th>Nhóm</th>
                    <th>Hành động</th>
                    <th>Đối tượng</th>
                    <th>Chi tiết</th>
                  </tr>
                </thead>
                <tbody>
                  {pagedLogs.map((l) => {
                    const grpKey = classifyActionGroup(l);
                    const grpMeta = ACTION_GROUP_BADGES[grpKey] || ACTION_GROUP_BADGES.system;
                    return (
                      <tr key={l.id}>
                        <td style={{ whiteSpace: 'nowrap', fontSize: 12.5 }}>
                          {formatDateTimeVN(l.created_at)}
                        </td>
                        <td style={{ whiteSpace: 'nowrap' }}>
                          <span className={`badge ${grpMeta.cls}`}>{grpMeta.label}</span>
                        </td>
                        <td style={{ fontWeight: 600, color: 'var(--color-primary)', maxWidth: 220 }}>
                          {formatMetaSeparator(l.action)}
                        </td>
                        <td style={{ fontWeight: 600, maxWidth: 240, wordBreak: 'break-word' }}>
                          {formatMetaSeparator(l.target)}
                        </td>
                        <td
                          style={{
                            color: 'var(--color-text-secondary)',
                            fontSize: 12.5,
                            maxWidth: 320,
                            wordBreak: 'break-word',
                            lineHeight: 1.45,
                          }}
                        >
                          {formatMetaSeparator(l.detail) || '—'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>

            <div className="kma-mobile-card-list">
              {pagedLogs.map((l) => {
                const grpKey = classifyActionGroup(l);
                const grpMeta = ACTION_GROUP_BADGES[grpKey] || ACTION_GROUP_BADGES.system;
                const detailText = formatMetaSeparator(l.detail);
                return (
                  <article key={l.id} className="kma-mobile-card">
                    <div className="kma-mobile-card-head">
                      <div className="kma-mobile-card-title" style={{ color: 'var(--color-primary)', fontSize: 14 }}>
                        {formatMetaSeparator(l.action)}
                      </div>
                      <span className={`badge ${grpMeta.cls}`}>{grpMeta.label}</span>
                    </div>
                    <div className="kma-mobile-card-meta">
                      <div>{formatDateTimeVN(l.created_at)}</div>
                      {l.target && (
                        <div style={{ fontWeight: 600, color: 'var(--color-text-primary)', wordBreak: 'break-word' }}>
                          {formatMetaSeparator(l.target)}
                        </div>
                      )}
                      {detailText && (
                        <div style={{ color: 'var(--color-text-secondary)', wordBreak: 'break-word', lineHeight: 1.45 }}>
                          {detailText}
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
          page={page}
          totalItems={filteredLogs.length}
          pageSize={pageSize}
          onPageChange={setPage}
          onPageSizeChange={setPageSize}
          itemLabel="hoạt động"
        />
      </div>
    </>
  );
}
