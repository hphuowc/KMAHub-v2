import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { useSearchParams, Link } from 'react-router-dom';
import { KmaApi } from '../../core/api.js';
import { downloadCsv, formatDateTimeVN } from '../../core/dataStore.js';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import Pagination from '../../components/Pagination.jsx';

const PAGE_SIZE = 6;

export default function RegistrantsPage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const initialEventRef = useRef(searchParams.get('event') || '');
  const { toast } = useFeedback();

  const [events, setEvents] = useState([]);
  const [eventsLoading, setEventsLoading] = useState(true);
  const [selectedId, setSelectedId] = useState(initialEventRef.current);
  const [students, setStudents] = useState([]);
  const [loading, setLoading] = useState(true);
  const [statusFilter, setStatusFilter] = useState('ALL');
  const [searchTerm, setSearchTerm] = useState('');
  const [page, setPage] = useState(1);

  useEffect(() => {
    document.title = 'Danh sách sinh viên đăng ký — KMA Hub';
    let mounted = true;
    async function loadEvents() {
      setEventsLoading(true);
      try {
        const res = await KmaApi.get('/btc/events');
        const list = Array.isArray(res) ? res : [];
        if (!mounted) return;
        setEvents(list);
        const reqId = initialEventRef.current;
        if (reqId && list.some((e) => e.id === reqId)) {
          setSelectedId(reqId);
        } else if (list[0]) {
          setSelectedId(list[0].id);
        } else {
          setSelectedId('');
          setLoading(false);
        }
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

  const loadRegistrants = useCallback(async () => {
    if (eventsLoading) return;
    if (!selectedId) {
      setStudents([]);
      setLoading(false);
      return;
    }
    setLoading(true);
    try {
      const res = await KmaApi.get(`/btc/events/${encodeURIComponent(selectedId)}/registrants`);
      setStudents(Array.isArray(res) ? res : []);
    } catch (err) {
      toast.error(err.message || 'Không thể tải danh sách sinh viên đăng ký.');
      setStudents([]);
    } finally {
      setLoading(false);
    }
  }, [eventsLoading, selectedId, toast]);

  useEffect(() => {
    loadRegistrants();
  }, [loadRegistrants]);

  const currentEv = events.find((e) => e.id === selectedId) || events[0] || null;

  const filtered = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return students.filter((s) => {
      const stOk = statusFilter === 'ALL' || s.status === statusFilter;
      const qOk =
        !q ||
        (s.student_id || '').toLowerCase().includes(q) ||
        (s.full_name || '').toLowerCase().includes(q) ||
        (s.class_name || '').toLowerCase().includes(q);
      return stOk && qOk;
    });
  }, [students, statusFilter, searchTerm]);

  const paged = useMemo(() => {
    const start = (page - 1) * PAGE_SIZE;
    return filtered.slice(start, start + PAGE_SIZE);
  }, [filtered, page]);

  const handleExportCsv = () => {
    downloadCsv(
      `danh_sach_dang_ky_${selectedId || 'kma'}.csv`,
      ['STT', 'MSSV', 'Họ và tên', 'Lớp', 'Thời gian đăng ký', 'Trạng thái', 'Điểm RL'],
      filtered.map((s, idx) => [
        idx + 1,
        s.student_id,
        s.full_name,
        s.class_name,
        formatDateTimeVN(s.registered_at),
        s.status,
        s.drl_label,
      ])
    );
    toast.success(`Đã tải xuống file CSV (${filtered.length} sinh viên) mở trực tiếp bằng Excel.`);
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
          <h1 style={{ fontSize: 26, fontWeight: 800, color: 'var(--color-text-primary)', marginBottom: currentEv ? 4 : 0 }}>
            Danh sách đăng ký theo sự kiện
          </h1>
          {currentEv && (
            <p style={{ color: 'var(--color-text-muted)', fontSize: 14 }}>
              {currentEv.title} • {currentEv.location_name}
            </p>
          )}
        </div>
        <div style={{ display: 'flex', gap: 10 }}>
          {selectedId && (
            <Link
              to={`/btc/attendance?event=${encodeURIComponent(selectedId)}`}
              className="btn btn-outline btn-sm"
            >
              Mở điểm danh
            </Link>
          )}
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={filtered.length === 0}
            onClick={handleExportCsv}
          >
            Xuất file CSV / Excel
          </button>
        </div>
      </div>

      <div className="card" style={{ marginBottom: 20 }}>
        <div
          className="card-body"
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 12,
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
            <select
              className="form-select"
              style={{ minWidth: 260 }}
              aria-label="Chọn sự kiện"
              value={selectedId}
              onChange={(e) => {
                setSelectedId(e.target.value);
                setSearchParams({ event: e.target.value });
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

            <select
              className="form-select"
              style={{ width: 175 }}
              aria-label="Lọc trạng thái"
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value);
                setPage(1);
              }}
            >
              <option value="ALL">Tất cả trạng thái</option>
              <option value="ATTENDED">Đã điểm danh</option>
              <option value="PENDING">Chờ duyệt bù</option>
              <option value="REGISTERED">Đã đăng ký</option>
              <option value="ABSENT">Vắng</option>
            </select>
          </div>

          <input
            type="text"
            className="form-input"
            style={{ maxWidth: 260 }}
            placeholder="Tìm MSSV, họ tên, lớp..."
            value={searchTerm}
            onChange={(e) => {
              setSearchTerm(e.target.value);
              setPage(1);
            }}
          />
        </div>
      </div>

      <div className="card">
        <div className="table-wrapper" style={{ border: 'none', borderRadius: 0 }}>
          <table>
            <thead>
              <tr>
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
              {loading ? (
                <tr>
                  <td colSpan={7} style={{ textAlign: 'center', padding: 32, color: 'var(--color-text-muted)' }}>
                    Đang tải danh sách sinh viên...
                  </td>
                </tr>
              ) : paged.length === 0 ? (
                <tr>
                  <td colSpan={7} style={{ textAlign: 'center', padding: 32, color: 'var(--color-text-muted)' }}>
                    Chưa có sinh viên đăng ký cho sự kiện này.
                  </td>
                </tr>
              ) : (
                paged.map((s, idx) => (
                  <tr key={s.registration_id}>
                    <td>{(page - 1) * PAGE_SIZE + idx + 1}</td>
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
                ))
              )}
            </tbody>
          </table>
        </div>
        <Pagination
          page={page}
          totalItems={filtered.length}
          pageSize={PAGE_SIZE}
          onPageChange={setPage}
          itemLabel="sinh viên"
        />
      </div>
    </>
  );
}
