import { useState, useEffect, useMemo, useCallback } from 'react';
import { KmaApi } from '../../core/api.js';
import { downloadCsv, deriveSemester } from '../../core/dataStore.js';
import { useFeedback } from '../../context/FeedbackContext.jsx';

export default function ReportsPage() {
  const { toast } = useFeedback();
  const [events, setEvents] = useState([]);
  const [categories, setCategories] = useState([]);
  const [loading, setLoading] = useState(true);
  const [semesterFilter, setSemesterFilter] = useState('all');
  const [categoryFilter, setCategoryFilter] = useState('all');

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const [evRes, catRes] = await Promise.all([
        KmaApi.get('/btc/events'),
        KmaApi.get('/events/meta/catalog').catch(() => null),
      ]);
      setEvents(Array.isArray(evRes) ? evRes : []);
      setCategories(Array.isArray(catRes?.categories) ? catRes.categories : []);
    } catch (err) {
      toast.error(err.message || 'Không thể tải dữ liệu báo cáo BTC.');
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    document.title = 'Thống kê & Báo cáo BTC — KMA Hub';
    loadData();
  }, [loadData]);

  const enrichedEvents = useMemo(
    () => events.map((ev) => ({ ...ev, semester: deriveSemester(ev.start_time) })),
    [events]
  );

  const semesters = useMemo(
    () => Array.from(new Set(enrichedEvents.map((e) => e.semester))),
    [enrichedEvents]
  );

  const filteredEvents = useMemo(() => {
    return enrichedEvents.filter((ev) => {
      const semOk = semesterFilter === 'all' || ev.semester === semesterFilter;
      const catOk = categoryFilter === 'all' || (ev.category_slug || 'hoithao') === categoryFilter;
      return semOk && catOk;
    });
  }, [enrichedEvents, semesterFilter, categoryFilter]);

  const totalRegs = filteredEvents.reduce((acc, e) => acc + (e.current_seats || 0), 0);
  const totalAttended = filteredEvents.reduce((acc, e) => acc + (e.attended_count || 0), 0);
  const rate = totalRegs > 0 ? ((totalAttended / totalRegs) * 100).toFixed(1) : '0.0';

  const handleExportReport = () => {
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
          `+${ev.drl_points || 5}`,
        ];
      })
    );
    toast.success(`Đã xuất báo cáo CSV tổng hợp (${filteredEvents.length} sự kiện).`);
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
        <h1 style={{ fontSize: 26, fontWeight: 800, color: 'var(--color-text-primary)', margin: 0 }}>
          Thống kê &amp; Báo cáo
        </h1>
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          <select
            className="form-select"
            style={{ width: 170 }}
            aria-label="Lọc học kỳ"
            value={semesterFilter}
            onChange={(e) => setSemesterFilter(e.target.value)}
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
            onChange={(e) => setCategoryFilter(e.target.value)}
          >
            <option value="all">Tất cả danh mục</option>
            {categories.map((c) => (
              <option key={c.id} value={c.slug}>
                {c.name}
              </option>
            ))}
          </select>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={filteredEvents.length === 0}
            onClick={handleExportReport}
          >
            Xuất báo cáo CSV / Excel
          </button>
        </div>
      </div>

      <div className="grid grid-cols-4 gap-6" style={{ marginBottom: 28 }}>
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

      <div className="card">
        <div className="card-header">
          <h3 style={{ fontSize: 16, margin: 0 }}>Hiệu quả điểm danh theo từng sự kiện</h3>
        </div>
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
              {loading ? (
                <tr>
                  <td colSpan={5} style={{ textAlign: 'center', padding: 32, color: 'var(--color-text-muted)' }}>
                    Đang tải dữ liệu thống kê...
                  </td>
                </tr>
              ) : filteredEvents.length === 0 ? (
                <tr>
                  <td colSpan={5} style={{ textAlign: 'center', padding: 32, color: 'var(--color-text-muted)' }}>
                    Không có sự kiện nào trong kỳ lọc.
                  </td>
                </tr>
              ) : (
                filteredEvents.map((ev) => {
                  const regs = ev.current_seats || 0;
                  const att = ev.attended_count || 0;
                  const pct = regs > 0 ? Math.round((att / regs) * 1000) / 10 : 0;
                  return (
                    <tr key={ev.id}>
                      <td>
                        <div style={{ fontWeight: 700 }}>{ev.title}</div>
                        <div style={{ fontSize: 12.5, color: 'var(--color-text-muted)' }}>
                          {ev.location_name}
                        </div>
                      </td>
                      <td>{ev.semester}</td>
                      <td>
                        <strong>{regs}</strong> / {ev.max_seats || 100}
                      </td>
                      <td style={{ fontWeight: 700, color: 'var(--color-success)' }}>{att} SV</td>
                      <td style={{ minWidth: 168 }}>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                          <div className="progress-bar" style={{ flex: 1, minWidth: 72 }}>
                            <div className="progress-fill" style={{ width: `${Math.min(100, pct)}%` }} />
                          </div>
                          <span style={{ fontWeight: 700, fontSize: 13, minWidth: 44, textAlign: 'right', flexShrink: 0, whiteSpace: 'nowrap' }}>
                            {pct}%
                          </span>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </>
  );
}
