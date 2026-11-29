import { useState, useEffect, useMemo, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { KmaApi } from '../../core/api.js';
import { formatEventTimeRange } from '../../core/dataStore.js';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import Pagination from '../../components/Pagination.jsx';

const PAGE_SIZE = 6;

function getStatusBadge(ev) {
  const st = (ev.status || '').toLowerCase();
  if (ev.moderation_status === 'locked') {
    return <span className="badge badge-error">Admin tạm khóa</span>;
  }
  if (st === 'ongoing') {
    return <span className="badge badge-success">Đang diễn ra</span>;
  }
  if (st === 'ended') {
    return <span className="badge badge-neutral">Đã kết thúc</span>;
  }
  return <span className="badge badge-primary">Sắp diễn ra</span>;
}

export default function EventsPage() {
  const { toast, confirm } = useFeedback();

  const [events, setEvents] = useState([]);
  const [loading, setLoading] = useState(true);
  const [filterStatus, setFilterStatus] = useState('all');
  const [searchTerm, setSearchTerm] = useState('');
  const [page, setPage] = useState(1);

  const loadEvents = useCallback(async () => {
    setLoading(true);
    try {
      const res = await KmaApi.get('/btc/events');
      if (Array.isArray(res)) {
        setEvents(res);
      }
    } catch (err) {
      toast.error(err.message || 'Không thể tải danh sách sự kiện từ CSDL.');
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    document.title = 'Quản lý sự kiện BTC — KMA Hub';
    loadEvents();
  }, [loadEvents]);

  const filteredEvents = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return events.filter((ev) => {
      const st = (ev.status || '').toLowerCase();
      const matchStatus = filterStatus === 'all' || st === filterStatus;
      const matchSearch =
        !q ||
        (ev.title || '').toLowerCase().includes(q) ||
        (ev.location_name || '').toLowerCase().includes(q);
      return matchStatus && matchSearch;
    });
  }, [events, filterStatus, searchTerm]);

  const totalPages = Math.max(1, Math.ceil(filteredEvents.length / PAGE_SIZE));
  useEffect(() => {
    if (page > totalPages) {
      setPage(totalPages);
    }
  }, [page, totalPages]);

  const pagedEvents = useMemo(() => {
    const start = (page - 1) * PAGE_SIZE;
    return filteredEvents.slice(start, start + PAGE_SIZE);
  }, [filteredEvents, page]);

  const handleToggleRegistration = async (ev) => {
    try {
      const res = await KmaApi.patch(`/btc/events/${encodeURIComponent(ev.id)}/registration-toggle`);
      toast.info(res?.message || 'Đã cập nhật trạng thái đăng ký.');
      await loadEvents();
    } catch (err) {
      toast.error(err.message || 'Không thể thay đổi trạng thái đăng ký.');
    }
  };

  const handleDeleteEvent = async (ev) => {
    const ok = await confirm({
      title: 'Xóa / Hủy sự kiện',
      message: `Bạn có chắc muốn xóa sự kiện "${ev.title}" khỏi CSDL? Thao tác này không thể hoàn tác.`,
      confirmText: 'Xóa sự kiện',
      danger: true,
    });
    if (!ok) return;

    try {
      const res = await KmaApi.del(`/btc/events/${encodeURIComponent(ev.id)}`);
      setEvents((prev) => prev.filter((item) => item.id !== ev.id));
      toast.success(res?.message || `Đã xóa sự kiện "${ev.title}".`);
    } catch (err) {
      toast.error(err.message || 'Không thể xóa sự kiện.');
    }
  };

  const compactBtnStyle = { padding: '5px 9px', fontSize: 12.5 };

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
          Quản lý sự kiện
        </h1>
        <Link to="/btc/event-create" className="btn btn-primary btn-sm">
          + Tạo sự kiện mới
        </Link>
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
          <div className="filter-tabs">
            {[
              { key: 'all', label: `Tất cả (${events.length})` },
              { key: 'ongoing', label: 'Đang diễn ra' },
              { key: 'upcoming', label: 'Sắp diễn ra' },
              { key: 'ended', label: 'Đã kết thúc' },
            ].map((tab) => (
              <button
                key={tab.key}
                type="button"
                className={`filter-tab${filterStatus === tab.key ? ' active' : ''}`}
                onClick={() => {
                  setFilterStatus(tab.key);
                  setPage(1);
                }}
              >
                {tab.label}
              </button>
            ))}
          </div>
          <input
            type="text"
            className="form-input"
            style={{ maxWidth: 280 }}
            placeholder="Tìm kiếm tên sự kiện, địa điểm..."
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
                <th>Tên sự kiện</th>
                <th>Thời gian</th>
                <th>Đăng ký</th>
                <th>Trạng thái</th>
                <th style={{ textAlign: 'right' }}>Thao tác</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr>
                  <td colSpan={5} style={{ textAlign: 'center', padding: 28, color: 'var(--color-text-muted)' }}>
                    Đang tải dữ liệu sự kiện...
                  </td>
                </tr>
              ) : pagedEvents.length === 0 ? (
                <tr>
                  <td colSpan={5} style={{ textAlign: 'center', padding: 32, color: 'var(--color-text-muted)' }}>
                    Không tìm thấy sự kiện nào phù hợp.
                  </td>
                </tr>
              ) : (
                pagedEvents.map((ev) => (
                  <tr key={ev.id}>
                    <td style={{ maxWidth: 210 }}>
                      <div style={{ fontWeight: 700, color: 'var(--color-text-primary)', lineHeight: 1.35, fontSize: 13.5 }}>
                        {ev.title}
                      </div>
                      <div style={{ fontSize: 12, color: 'var(--color-text-muted)', marginTop: 2, lineHeight: 1.35 }}>
                        {ev.location_name || 'Học viện KMA'} • +{ev.drl_points || 5} ĐRL •{' '}
                        <span style={{ color: 'var(--color-primary)', fontWeight: 600 }}>
                          {ev.attendance_mode === 'gps_only' ? 'GPS ngoài trời' : 'Kiosk QR 5s'}
                        </span>
                      </div>
                    </td>
                    <td style={{ fontSize: 12.5, lineHeight: 1.35, maxWidth: 115 }}>
                      {formatEventTimeRange(ev.start_time, ev.end_time)}
                    </td>
                    <td style={{ whiteSpace: 'nowrap', fontSize: 13 }}>
                      <strong>{ev.current_seats || 0}</strong>/{ev.max_seats || 100}
                      {ev.registration_open === false && ev.status !== 'ended' && (
                        <div style={{ fontSize: 11.5, color: 'var(--color-warning)' }}>Đã đóng ĐK</div>
                      )}
                    </td>
                    <td>{getStatusBadge(ev)}</td>
                    <td style={{ textAlign: 'right', minWidth: 155 }}>
                      <div
                        style={{
                          display: 'inline-flex',
                          gap: 4,
                          flexWrap: 'wrap',
                          justifyContent: 'flex-end',
                          alignItems: 'center',
                          maxWidth: 185,
                        }}
                      >
                        {ev.moderation_status === 'locked' ? (
                          <span
                            className="btn btn-ghost btn-sm disabled"
                            style={compactBtnStyle}
                            title="Sự kiện đang bị Admin tạm khóa hậu kiểm"
                          >
                            Sửa
                          </span>
                        ) : (
                          <Link
                            to={`/btc/events/${encodeURIComponent(ev.id)}/edit`}
                            className="btn btn-ghost btn-sm"
                            style={compactBtnStyle}
                          >
                            Sửa
                          </Link>
                        )}
                        <Link
                          to={`/btc/registrants?event=${encodeURIComponent(ev.id)}`}
                          className="btn btn-ghost btn-sm"
                          style={compactBtnStyle}
                        >
                          SV ({ev.current_seats || 0})
                        </Link>
                        <Link
                          to={`/btc/attendance?event=${encodeURIComponent(ev.id)}`}
                          className="btn btn-outline btn-sm"
                          style={compactBtnStyle}
                        >
                          Điểm danh
                        </Link>
                        {ev.moderation_status !== 'locked' && ev.status !== 'ended' && (
                          <Link
                            to={`/btc/events/${encodeURIComponent(ev.id)}/kiosk`}
                            className="btn btn-primary btn-sm"
                            style={compactBtnStyle}
                          >
                            Màn hình QR
                          </Link>
                        )}
                        {ev.status !== 'ended' && (
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            style={compactBtnStyle}
                            disabled={ev.moderation_status === 'locked'}
                            title={ev.moderation_status === 'locked' ? 'Sự kiện đang bị Admin tạm khóa hậu kiểm' : undefined}
                            onClick={() => handleToggleRegistration(ev)}
                          >
                            {ev.registration_open === false ? 'Mở ĐK' : 'Đóng ĐK'}
                          </button>
                        )}
                        <button
                          type="button"
                          className={`btn btn-sm ${ev.moderation_status === 'locked' || ev.can_delete === false ? 'btn-ghost' : 'btn-danger'}`}
                          style={compactBtnStyle}
                          disabled={ev.moderation_status === 'locked' || ev.can_delete === false}
                          title={
                            ev.moderation_status === 'locked'
                              ? 'Sự kiện đang bị Admin tạm khóa hậu kiểm'
                              : ev.can_delete === false
                              ? ev.delete_block_reason || 'Không thể xóa sự kiện đang diễn ra hoặc đã có điểm danh'
                              : undefined
                          }
                          onClick={() => handleDeleteEvent(ev)}
                        >
                          Xóa
                        </button>
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
        <Pagination
          page={page}
          totalItems={filteredEvents.length}
          pageSize={PAGE_SIZE}
          onPageChange={setPage}
          itemLabel="sự kiện"
        />
      </div>
    </>
  );
}
