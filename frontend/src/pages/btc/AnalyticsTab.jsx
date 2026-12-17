import { useState, useMemo } from 'react';
import { useClientPagination } from '../../hooks/useClientPagination.js';
import Pagination from '../../components/Pagination.jsx';
import LoadErrorState from '../../components/LoadErrorState.jsx';

export default function AnalyticsTab({
  data,
  loading,
  loadError,
  onRetry,
  categories,
  isAdmin = false,
  organizerOptions = [],
  organizerFilter = 'all',
  onOrganizerChange,
  semesters,
  availableYears,
  semesterFilter,
  onSemesterChange,
  categoryFilter,
  onCategoryChange,
  monthFilter,
  yearFilter,
  onMonthChange,
  onYearChange,
  onExportExcel,
  onExportCsv,
  exportingXlsx,
  MonthYearFilterComponent,
}) {
  const [orgDimension, setOrgDimension] = useState('faculty'); // faculty | cohort | class

  const overview = data?.overview || {};
  const monthlyTrend = useMemo(
    () => (Array.isArray(data?.monthly_trend) ? data.monthly_trend : []),
    [data]
  );
  const byCategory = useMemo(
    () => (Array.isArray(data?.by_category) ? data.by_category : []),
    [data]
  );
  const topEvents = useMemo(
    () => (Array.isArray(data?.top_events) ? data.top_events : []),
    [data]
  );
  const highNoShowEvents = useMemo(
    () => (Array.isArray(data?.high_noshow_events) ? data.high_noshow_events : []),
    [data]
  );

  const orgRows = useMemo(() => {
    if (!data) return [];
    if (orgDimension === 'cohort') return Array.isArray(data.by_cohort) ? data.by_cohort : [];
    if (orgDimension === 'class') return Array.isArray(data.by_class) ? data.by_class : [];
    return Array.isArray(data.by_faculty) ? data.by_faculty : [];
  }, [data, orgDimension]);

  const {
    page: orgPage,
    setPage: setOrgPage,
    pageSize: orgPageSize,
    setPageSize: setOrgPageSize,
    pagedItems: pagedOrgRows,
  } = useClientPagination(orgRows, { initialPageSize: 10 });

  const maxMonthlyValue = useMemo(() => {
    const m = Math.max(
      1,
      ...monthlyTrend.map((item) => Math.max(Number(item.registrations) || 0, Number(item.attended) || 0))
    );
    return m;
  }, [monthlyTrend]);

  const maxCategoryRegs = useMemo(() => {
    return Math.max(1, ...byCategory.map((c) => Number(c.registrations) || 0));
  }, [byCategory]);

  const orgDimensionLabel =
    orgDimension === 'faculty' ? 'Khoa / Đơn vị' : orgDimension === 'cohort' ? 'Khóa học' : 'Lớp sinh viên';

  return (
    <div>
      {/* Filter & Export Toolbar */}
      <div className="card" style={{ marginBottom: 20 }}>
        <div
          className="card-body"
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 12,
          }}
        >
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
            <select
              className="form-select"
              style={{ width: 190 }}
              aria-label="Lọc thống kê theo học kỳ"
              value={semesterFilter}
              onChange={(e) => onSemesterChange(e.target.value)}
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
              aria-label="Lọc thống kê theo danh mục"
              value={categoryFilter}
              onChange={(e) => onCategoryChange(e.target.value)}
            >
              <option value="all">Tất cả danh mục</option>
              {categories.map((c) => (
                <option key={c.id} value={String(c.id)}>
                  {c.name}
                </option>
              ))}
            </select>

            {isAdmin && organizerOptions.length > 0 && onOrganizerChange && (
              <select
                className="form-select"
                style={{ width: 220 }}
                aria-label="Lọc thống kê theo Đơn vị tổ chức (BTC)"
                value={organizerFilter}
                onChange={(e) => onOrganizerChange(e.target.value)}
              >
                <option value="all">Tất cả đơn vị tổ chức (BTC)</option>
                {organizerOptions.map((org) => (
                  <option key={org.id} value={org.id}>
                    {org.name}
                  </option>
                ))}
              </select>
            )}

            {MonthYearFilterComponent && (
              <MonthYearFilterComponent
                month={monthFilter}
                year={yearFilter}
                years={availableYears}
                onMonthChange={onMonthChange}
                onYearChange={onYearChange}
              />
            )}
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button
              type="button"
              className="btn btn-outline btn-sm"
              disabled={loading || !data || (overview.total_events || 0) === 0}
              onClick={onExportCsv}
            >
              Xuất CSV
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={loading || exportingXlsx || !data || (overview.total_events || 0) === 0}
              onClick={onExportExcel}
            >
              {exportingXlsx ? 'Đang xuất Excel...' : 'Xuất Excel (.xlsx)'}
            </button>
          </div>
        </div>
      </div>

      {loading ? (
        <div className="card">
          <div className="card-body" style={{ textAlign: 'center', padding: 48, color: 'var(--color-text-muted)' }}>
            Đang tổng hợp số liệu thống kê chuyên sâu...
          </div>
        </div>
      ) : loadError && !data ? (
        <LoadErrorState variant="card" message={loadError} onRetry={onRetry} />
      ) : (overview.total_events || 0) === 0 ? (
        <div className="card">
          <div className="card-body" style={{ textAlign: 'center', padding: 48, color: 'var(--color-text-muted)' }}>
            Chưa có dữ liệu sự kiện hợp lệ phù hợp với bộ lọc thời gian hiện tại.
          </div>
        </div>
      ) : (
        <>
          {/* KPI Overview */}
          <div className="grid grid-cols-4 gap-6" style={{ marginBottom: 24 }}>
            <div className="stat-card">
              <div className="stat-label">Sự kiện hợp lệ / SV tham gia</div>
              <div className="stat-value">
                {(overview.total_events || 0).toLocaleString('vi-VN')}
                <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--color-text-muted)', marginLeft: 6 }}>
                  / {(overview.unique_students || 0).toLocaleString('vi-VN')} SV
                </span>
              </div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Tỷ lệ hoàn thành điểm danh</div>
              <div className="stat-value" style={{ color: 'var(--color-success)' }}>
                {Number(overview.completion_rate || 0).toFixed(1)}%
              </div>
              <div style={{ fontSize: 12, color: 'var(--color-text-muted)', marginTop: 4 }}>
                {(overview.total_attended || 0).toLocaleString('vi-VN')} /{' '}
                {(overview.total_registrations || 0).toLocaleString('vi-VN')} lượt ĐK
              </div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Tỷ lệ vắng mặt</div>
              <div
                className="stat-value"
                style={{
                  color:
                    Number(overview.no_show_rate || 0) >= 35
                      ? 'var(--color-error)'
                      : 'var(--color-warning)',
                }}
              >
                {Number(overview.no_show_rate || 0).toFixed(1)}%
              </div>
              <div style={{ fontSize: 12, color: 'var(--color-text-muted)', marginTop: 4 }}>
                Đang chờ danh sách chờ: {(overview.total_waitlisted || 0).toLocaleString('vi-VN')} SV
              </div>
            </div>
            <div className="stat-card">
              <div className="stat-label">Tổng ĐRL đã trao</div>
              <div className="stat-value text-primary">
                +{(overview.total_drl_awarded || 0).toLocaleString('vi-VN')}
              </div>
              <div style={{ fontSize: 12, color: 'var(--color-text-muted)', marginTop: 4 }}>
                TB {Number(overview.avg_drl_per_student || 0).toFixed(1)} ĐRL / SV tham gia
              </div>
            </div>
          </div>

          {/* 1. Monthly Trend SVG Chart */}
          <div className="card" style={{ marginBottom: 24 }}>
            <div className="card-header" style={{ flexWrap: 'wrap', gap: 10 }}>
              <h3 style={{ fontSize: 16, margin: 0 }}>1. Xu hướng tham gia &amp; điểm danh theo tháng</h3>
              <div style={{ display: 'flex', gap: 14, fontSize: 12.5, alignItems: 'center' }}>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <span style={{ width: 10, height: 10, borderRadius: 2, background: '#CBD5E1', display: 'inline-block' }} />
                  Lượt đăng ký
                </span>
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                  <span style={{ width: 10, height: 10, borderRadius: 2, background: 'var(--color-primary)', display: 'inline-block' }} />
                  Hoàn thành điểm danh
                </span>
              </div>
            </div>
            <div className="card-body">
              {monthlyTrend.length === 0 ? (
                <div style={{ textAlign: 'center', color: 'var(--color-text-muted)', padding: 24 }}>
                  Chưa có dữ liệu xu hướng theo tháng.
                </div>
              ) : (
                <div style={{ overflowX: 'auto', paddingBottom: 6 }}>
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'flex-end',
                      gap: 18,
                      minWidth: Math.max(460, monthlyTrend.length * 86),
                      minHeight: 248,
                      padding: '14px 12px 10px',
                      borderBottom: '1px solid var(--color-border)',
                    }}
                  >
                    {monthlyTrend.map((m) => {
                      const regH = Math.max(4, Math.round(((Number(m.registrations) || 0) / maxMonthlyValue) * 145));
                      const attH = Math.max(4, Math.round(((Number(m.attended) || 0) / maxMonthlyValue) * 145));
                      return (
                        <div
                          key={m.key}
                          style={{
                            flex: 1,
                            minWidth: 68,
                            display: 'flex',
                            flexDirection: 'column',
                            alignItems: 'center',
                            gap: 6,
                          }}
                          title={`${m.label}: ${m.events_count} SK | ĐK: ${m.registrations} | Hoàn thành: ${m.attended} (${m.completion_rate}%) | +${m.drl_awarded} ĐRL`}
                        >
                          <div style={{ fontSize: 11.5, fontWeight: 700, color: 'var(--color-primary)' }}>
                            {Number(m.completion_rate || 0).toFixed(0)}%
                          </div>
                          <div style={{ display: 'flex', alignItems: 'flex-end', gap: 5, height: 150 }}>
                            <div
                              style={{
                                width: 18,
                                height: regH,
                                borderRadius: '4px 4px 0 0',
                                background: '#CBD5E1',
                                transition: 'height 0.25s ease',
                              }}
                            />
                            <div
                              style={{
                                width: 18,
                                height: attH,
                                borderRadius: '4px 4px 0 0',
                                background: 'var(--color-primary)',
                                transition: 'height 0.25s ease',
                              }}
                            />
                          </div>
                          <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--color-text-primary)' }}>
                            {m.label}
                          </div>
                          <div style={{ fontSize: 11, color: 'var(--color-text-muted)' }}>
                            {m.events_count} SK · {m.attended}/{m.registrations}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* 2. Faculty / Cohort / Class Breakdown + 3. Category Distribution */}
          <div className="grid grid-cols-2 gap-6" style={{ marginBottom: 24 }}>
            <div className="card">
              <div className="card-header" style={{ flexWrap: 'wrap', gap: 8 }}>
                <h3 style={{ fontSize: 16, margin: 0 }}>2. Phân tích theo {orgDimensionLabel}</h3>
                <div className="filter-tabs" style={{ margin: 0 }}>
                  {[
                    { key: 'faculty', label: 'Khoa' },
                    { key: 'cohort', label: 'Khóa' },
                    { key: 'class', label: 'Lớp' },
                  ].map((d) => (
                    <button
                      key={d.key}
                      type="button"
                      className={`filter-tab${orgDimension === d.key ? ' active' : ''}`}
                      style={{ padding: '4px 10px', fontSize: 12 }}
                      onClick={() => {
                        setOrgDimension(d.key);
                        setOrgPage(1);
                      }}
                    >
                      {d.label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="card-body" style={{ padding: 0 }}>
                {orgRows.length === 0 ? (
                  <div className="kma-table-empty">Chưa có dữ liệu sinh viên tham gia.</div>
                ) : (
                  <div className="table-wrapper" style={{ border: 'none', borderRadius: 0, maxHeight: 340, overflowY: 'auto' }}>
                    <table>
                      <thead>
                        <tr>
                          <th>{orgDimensionLabel}</th>
                          <th style={{ textAlign: 'center' }}>SV</th>
                          <th style={{ textAlign: 'center' }}>Hoàn thành</th>
                          <th style={{ textAlign: 'right' }}>Tổng ĐRL</th>
                        </tr>
                      </thead>
                      <tbody>
                        {pagedOrgRows.map((r, idx) => (
                          <tr key={`${r.name}-${idx}`}>
                            <td>
                              <div style={{ fontWeight: 700, fontSize: 13 }}>{r.name}</div>
                              <div style={{ fontSize: 11.5, color: 'var(--color-text-muted)' }}>
                                TB {Number(r.avg_drl || 0).toFixed(1)} ĐRL/SV
                              </div>
                            </td>
                            <td style={{ textAlign: 'center', fontWeight: 600 }}>{r.unique_students}</td>
                            <td>
                              <div style={{ fontSize: 12, textAlign: 'center', marginBottom: 4 }}>
                                <strong>{r.attended}</strong>/{r.registrations} ({Number(r.completion_rate || 0).toFixed(0)}%)
                              </div>
                              <div className="progress-bar" style={{ height: 5 }}>
                                <div
                                  className="progress-fill"
                                  style={{ width: `${Math.min(100, Number(r.completion_rate || 0))}%` }}
                                />
                              </div>
                            </td>
                            <td style={{ textAlign: 'right' }}>
                              <span className="badge badge-success">+{r.total_drl}</span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                {orgRows.length > 0 && (
                  <Pagination
                    page={orgPage}
                    totalItems={orgRows.length}
                    pageSize={orgPageSize}
                    onPageChange={setOrgPage}
                    onPageSizeChange={setOrgPageSize}
                    itemLabel={orgDimensionLabel.toLowerCase()}
                  />
                )}
              </div>
            </div>

            <div className="card">
              <div className="card-header">
                <h3 style={{ fontSize: 16, margin: 0 }}>3. Phân bổ theo Danh mục sự kiện</h3>
              </div>
              <div className="card-body">
                {byCategory.length === 0 ? (
                  <div style={{ textAlign: 'center', color: 'var(--color-text-muted)', padding: 24 }}>
                    Chưa có dữ liệu theo danh mục.
                  </div>
                ) : (
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                    {byCategory.map((c) => {
                      const barPct = Math.max(4, Math.round(((Number(c.registrations) || 0) / maxCategoryRegs) * 100));
                      return (
                        <div key={c.category_id || c.category_name}>
                          <div
                            style={{
                              display: 'flex',
                              justifyContent: 'space-between',
                              alignItems: 'baseline',
                              gap: 8,
                              marginBottom: 4,
                            }}
                          >
                            <span style={{ fontWeight: 700, fontSize: 13.5 }}>{c.category_name}</span>
                            <span style={{ fontSize: 12, color: 'var(--color-text-muted)' }}>
                              {c.events_count} SK · {c.attended}/{c.registrations} ({Number(c.completion_rate || 0).toFixed(0)}%) ·{' '}
                              <strong style={{ color: 'var(--color-primary)' }}>+{c.total_drl} ĐRL</strong>
                            </span>
                          </div>
                          <div className="progress-bar" style={{ height: 8 }}>
                            <div className="progress-fill" style={{ width: `${barPct}%` }} />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          </div>

          {/* 4. Top Events & High No-Show Alerts */}
          <div className="grid grid-cols-2 gap-6">
            <div className="card">
              <div className="card-header">
                <h3 style={{ fontSize: 16, margin: 0 }}>4a. Sự kiện tham gia nổi bật nhất</h3>
              </div>
              <div className="card-body" style={{ padding: 0 }}>
                {topEvents.length === 0 ? (
                  <div className="kma-table-empty">Chưa có sự kiện nào.</div>
                ) : (
                  <div className="table-wrapper" style={{ border: 'none', borderRadius: 0 }}>
                    <table>
                      <thead>
                        <tr>
                          <th>Sự kiện</th>
                          <th style={{ textAlign: 'center' }}>Hoàn thành</th>
                          <th style={{ textAlign: 'right' }}>Tỷ lệ</th>
                        </tr>
                      </thead>
                      <tbody>
                        {topEvents.map((ev) => (
                          <tr key={ev.event_id}>
                            <td>
                              <div style={{ fontWeight: 700, fontSize: 13 }}>{ev.title}</div>
                              <div style={{ fontSize: 11.5, color: 'var(--color-text-muted)' }}>
                                {ev.organizer_name} · {ev.category_name}
                              </div>
                            </td>
                            <td style={{ textAlign: 'center', whiteSpace: 'nowrap' }}>
                              <strong>{ev.attended}</strong> / {ev.registrations}
                            </td>
                            <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                              <span className="badge badge-success">{Number(ev.completion_rate || 0).toFixed(1)}%</span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>

            <div className="card">
              <div className="card-header">
                <h3 style={{ fontSize: 16, margin: 0 }}>4b. Cảnh báo tỷ lệ vắng mặt cao</h3>
              </div>
              <div className="card-body" style={{ padding: 0 }}>
                {highNoShowEvents.length === 0 ? (
                  <div className="kma-table-empty">Không có sự kiện nào có tỷ lệ vắng đáng chú ý.</div>
                ) : (
                  <div className="table-wrapper" style={{ border: 'none', borderRadius: 0 }}>
                    <table>
                      <thead>
                        <tr>
                          <th>Sự kiện</th>
                          <th style={{ textAlign: 'center' }}>Vắng / ĐK</th>
                          <th style={{ textAlign: 'right' }}>Vắng mặt</th>
                        </tr>
                      </thead>
                      <tbody>
                        {highNoShowEvents.map((ev) => (
                          <tr key={ev.event_id}>
                            <td>
                              <div style={{ fontWeight: 700, fontSize: 13 }}>{ev.title}</div>
                              <div style={{ fontSize: 11.5, color: 'var(--color-text-muted)' }}>
                                {ev.organizer_name}
                              </div>
                            </td>
                            <td style={{ textAlign: 'center', whiteSpace: 'nowrap' }}>
                              <strong>{ev.no_show_count}</strong> / {ev.registrations}
                            </td>
                            <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                              <span
                                className={`badge ${
                                  Number(ev.no_show_rate || 0) >= 50 ? 'badge-error' : 'badge-warning'
                                }`}
                              >
                                {Number(ev.no_show_rate || 0).toFixed(1)}%
                              </span>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          </div>
        </>
      )}
    </div>
  );
}
