import { useState, useEffect, useMemo, useCallback } from 'react';
import { KmaApi } from '../../core/api.js';
import { downloadCsv, formatEventTimeRange } from '../../core/dataStore.js';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import Modal from '../../components/Modal.jsx';
import Pagination from '../../components/Pagination.jsx';

const PAGE_SIZE = 6;

export default function EventsPage() {
  const { toast, prompt } = useFeedback();

  const [events, setEvents] = useState([]);
  const [loading, setLoading] = useState(true);
  const [modFilter, setModFilter] = useState('all'); // all | approved | locked
  const [searchTerm, setSearchTerm] = useState('');
  const [page, setPage] = useState(1);
  const [detailEvent, setDetailEvent] = useState(null);

  const loadEvents = useCallback(async () => {
    setLoading(true);
    try {
      const res = await KmaApi.get('/admin/events');
      if (Array.isArray(res)) setEvents(res);
    } catch (err) {
      toast.error(err.message || 'Không thể tải danh sách sự kiện toàn trường.');
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    document.title = 'Giám sát & Hậu kiểm sự kiện — KMA Hub';
    loadEvents();
  }, [loadEvents]);

  const filtered = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return events.filter((ev) => {
      const mod = ev.moderation_status || 'approved';
      const modOk = modFilter === 'all' || mod === modFilter;
      const qOk =
        !q ||
        (ev.title || '').toLowerCase().includes(q) ||
        (ev.organizer_name || '').toLowerCase().includes(q) ||
        (ev.location_name || '').toLowerCase().includes(q);
      return modOk && qOk;
    });
  }, [events, modFilter, searchTerm]);

  const totalPages = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  useEffect(() => {
    if (page > totalPages) {
      setPage(totalPages);
    }
  }, [page, totalPages]);

  const paged = useMemo(() => {
    const start = (page - 1) * PAGE_SIZE;
    return filtered.slice(start, start + PAGE_SIZE);
  }, [filtered, page]);

  const handleToggleLockEvent = async (ev) => {
    const isLocked = ev.moderation_status === 'locked';
    if (isLocked) {
      try {
        const updated = await KmaApi.patch(
          `/admin/events/${encodeURIComponent(ev.id)}/moderation`,
          { moderation_status: 'approved', reason: 'Admin mở khóa sự kiện.' }
        );
        setEvents((prev) => prev.map((item) => (item.id === ev.id ? updated : item)));
        toast.success(`Đã mở khóa sự kiện "${ev.title}".`);
      } catch (err) {
        toast.error(err.message || 'Không thể mở khóa sự kiện.');
      }
      return;
    }

    const reason = await prompt({
      title: `Tạm khóa sự kiện — ${ev.title}`,
      message: 'Nhập lý do tạm khóa để thông báo cho Ban Tổ Chức:',
      defaultValue: 'Cần xác minh lại thông tin địa điểm GPS / khung điểm rèn luyện',
      confirmText: 'Tạm khóa sự kiện',
    });
    if (!reason) return;

    try {
      const updated = await KmaApi.patch(
        `/admin/events/${encodeURIComponent(ev.id)}/moderation`,
        { moderation_status: 'locked', reason }
      );
      setEvents((prev) => prev.map((item) => (item.id === ev.id ? updated : item)));
      toast.warning(`Đã tạm khóa sự kiện "${ev.title}".`);
    } catch (err) {
      toast.error(err.message || 'Không thể tạm khóa sự kiện.');
    }
  };

  const handleDeleteEvent = async (ev) => {
    if (!ev.can_delete) {
      toast.warning(ev.delete_block_reason || 'Sự kiện này không đủ điều kiện để xóa.');
      return;
    }

    const regNote =
      (ev.current_seats || 0) > 0
        ? ` Hiện có ${ev.current_seats} sinh viên đã đăng ký sẽ nhận được thông báo hủy.`
        : '';
    const reason = await prompt({
      title: `Xóa sự kiện — ${ev.title}`,
      message: `Hành động này sẽ xóa vĩnh viễn sự kiện khỏi hệ thống.${regNote} Nhập lý do xóa để lưu nhật ký và thông báo cho BTC:`,
      defaultValue: 'Dọn sự kiện chưa diễn ra / sự kiện demo',
      confirmText: 'Xóa vĩnh viễn',
    });
    if (!reason) return;

    try {
      const res = await KmaApi.del(
        `/admin/events/${encodeURIComponent(ev.id)}?reason=${encodeURIComponent(reason)}`
      );
      setEvents((prev) => prev.filter((item) => item.id !== ev.id));
      if (detailEvent?.id === ev.id) {
        setDetailEvent(null);
      }
      toast.success(res?.message || `Đã xóa sự kiện "${ev.title}".`);
    } catch (err) {
      toast.error(err.message || 'Không thể xóa sự kiện.');
    }
  };

  const handleExportSchoolCsv = () => {
    downloadCsv(
      'giam_sat_su_kien_toan_truong_kma.csv',
      ['Mã sự kiện', 'Tên sự kiện', 'Đơn vị tổ chức', 'Địa điểm', 'Đăng ký', 'Điểm danh', 'ĐRL', 'Trạng thái giám sát'],
      filtered.map((ev) => [
        ev.id,
        ev.title,
        ev.organizer_name || 'BTC KMA',
        ev.location_name,
        `${ev.current_seats || 0}/${ev.max_seats || 100}`,
        ev.attended_count || 0,
        `+${ev.drl_points || 5}`,
        ev.moderation_status === 'locked' ? 'Tạm khóa' : 'Đang công khai',
      ])
    );
    toast.success(`Đã xuất báo cáo toàn trường (${filtered.length} sự kiện).`);
  };

  const lockedCount = events.filter((e) => e.moderation_status === 'locked').length;
  const approvedCount = events.length - lockedCount;
  const ongoingCount = events.filter((e) => e.status === 'ongoing' && e.moderation_status !== 'locked').length;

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
          Giám sát sự kiện toàn trường
        </h1>
        <button
          type="button"
          className="btn btn-outline btn-sm"
          disabled={filtered.length === 0}
          onClick={handleExportSchoolCsv}
        >
          Xuất thống kê năm học (CSV)
        </button>
      </div>

      <div className="grid grid-cols-4 gap-6" style={{ marginBottom: 24 }}>
        <div className="stat-card">
          <div className="stat-label">Tổng sự kiện toàn trường</div>
          <div className="stat-value">{events.length}</div>
        </div>
        <div className="stat-card">
          <div className="stat-label">Đang công khai</div>
          <div className="stat-value" style={{ color: 'var(--color-success)' }}>
            {approvedCount}
          </div>
        </div>
        <div className="stat-card">
          <div className="stat-label">Đang diễn ra</div>
          <div className="stat-value text-primary">{ongoingCount}</div>
        </div>
        <div className="stat-card">
          <div className="stat-label">Đang tạm khóa</div>
          <div className="stat-value" style={{ color: 'var(--color-error)' }}>
            {lockedCount}
          </div>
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
          <div className="filter-tabs">
            {[
              { key: 'all', label: `Tất cả (${events.length})` },
              { key: 'approved', label: `Đang công khai (${approvedCount})` },
              { key: 'locked', label: `Tạm khóa (${lockedCount})` },
            ].map((t) => (
              <button
                key={t.key}
                type="button"
                className={`filter-tab${modFilter === t.key ? ' active' : ''}`}
                onClick={() => {
                  setModFilter(t.key);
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
            style={{ maxWidth: 280 }}
            placeholder="Tìm tên sự kiện, đơn vị BTC..."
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
                <th>Sự kiện &amp; Đơn vị BTC</th>
                <th>Thời gian / Địa điểm</th>
                <th>Đăng ký / Điểm danh</th>
                <th>Giám sát</th>
                <th style={{ textAlign: 'right' }}>Thao tác quản trị</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr>
                  <td colSpan={5} style={{ textAlign: 'center', padding: 32, color: 'var(--color-text-muted)' }}>
                    Đang tải danh sách sự kiện...
                  </td>
                </tr>
              ) : paged.length === 0 ? (
                <tr>
                  <td colSpan={5} style={{ textAlign: 'center', padding: 32, color: 'var(--color-text-muted)' }}>
                    Không có sự kiện nào trong mục này.
                  </td>
                </tr>
              ) : (
                paged.map((ev) => {
                  const isLocked = ev.moderation_status === 'locked';
                  const canDelete = Boolean(ev.can_delete);
                  const statusLabel =
                    ev.status === 'ongoing'
                      ? 'Đang diễn ra'
                      : ev.status === 'ended'
                      ? 'Đã kết thúc'
                      : ev.status === 'cancelled'
                      ? 'Đã hủy'
                      : 'Sắp diễn ra';
                  const statusBadge =
                    ev.status === 'ongoing'
                      ? 'badge-primary'
                      : ev.status === 'ended' || ev.status === 'cancelled'
                      ? 'badge-neutral'
                      : 'badge-warning';
                  const compactBtn = { padding: '4px 8px', fontSize: 12 };
                  return (
                    <tr key={ev.id}>
                      <td style={{ maxWidth: 220 }}>
                        <div style={{ fontWeight: 700, lineHeight: 1.35 }}>{ev.title}</div>
                        <div style={{ fontSize: 12, color: 'var(--color-text-muted)', marginTop: 2 }}>
                          {ev.organizer_name || 'Ban Tổ Chức KMA'} • +{ev.drl_points || 5} ĐRL
                        </div>
                      </td>
                      <td style={{ maxWidth: 165 }}>
                        <div style={{ fontSize: 12.5, lineHeight: 1.35 }}>
                          {formatEventTimeRange(ev.start_time, ev.end_time)}
                        </div>
                        <div style={{ fontSize: 12, color: 'var(--color-text-muted)', marginTop: 2 }}>
                          {ev.location_name} (R={ev.radius_meters || 50}m)
                        </div>
                      </td>
                      <td style={{ whiteSpace: 'nowrap', fontSize: 13 }}>
                        <div>
                          ĐK: <strong>{ev.current_seats || 0}</strong>/{ev.max_seats || 100}
                        </div>
                        <div style={{ fontSize: 12, color: 'var(--color-success)' }}>
                          Hợp lệ: {ev.attended_count || 0} SV
                        </div>
                      </td>
                      <td>
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 4, alignItems: 'flex-start' }}>
                          <span className={`badge ${isLocked ? 'badge-error' : 'badge-success'}`}>
                            {isLocked ? 'Tạm khóa' : 'Đang công khai'}
                          </span>
                          <span className={`badge ${statusBadge}`}>{statusLabel}</span>
                        </div>
                      </td>
                      <td style={{ textAlign: 'right', minWidth: 155 }}>
                        <div
                          style={{
                            display: 'inline-flex',
                            gap: 4,
                            flexWrap: 'wrap',
                            justifyContent: 'flex-end',
                            maxWidth: 180,
                          }}
                        >
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            style={compactBtn}
                            onClick={() => setDetailEvent(ev)}
                          >
                            Kiểm tra
                          </button>
                          <button
                            type="button"
                            className="btn btn-outline btn-sm"
                            style={compactBtn}
                            onClick={() => handleToggleLockEvent(ev)}
                          >
                            {isLocked ? 'Mở khóa' : 'Tạm khóa'}
                          </button>
                          <button
                            type="button"
                            className={`btn btn-sm ${canDelete ? 'btn-danger' : 'btn-ghost'}`}
                            style={compactBtn}
                            disabled={!canDelete}
                            title={
                              canDelete
                                ? 'Xóa sự kiện chưa diễn ra / sự kiện demo chưa có điểm danh'
                                : ev.delete_block_reason || 'Không thể xóa sự kiện này'
                            }
                            onClick={() => handleDeleteEvent(ev)}
                          >
                            Xóa
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        <Pagination
          page={page}
          totalItems={filtered.length}
          pageSize={PAGE_SIZE}
          onPageChange={setPage}
          itemLabel="sự kiện"
        />
      </div>

      <Modal
        open={Boolean(detailEvent)}
        onClose={() => setDetailEvent(null)}
        title={detailEvent?.title || 'Chi tiết giám sát sự kiện'}
        subtitle={detailEvent?.organizer_name}
        maxWidth={580}
        footer={
          <>
            {detailEvent?.can_delete && (
              <button
                type="button"
                className="btn btn-danger btn-sm"
                onClick={() => handleDeleteEvent(detailEvent)}
              >
                Xóa sự kiện
              </button>
            )}
            <button type="button" className="btn btn-primary btn-sm" onClick={() => setDetailEvent(null)}>
              Đóng
            </button>
          </>
        }
      >
        {detailEvent && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12, fontSize: 14 }}>
            <div>
              <strong>Địa điểm GPS:</strong> {detailEvent.location_name} ({detailEvent.latitude},{' '}
              {detailEvent.longitude} • R = {detailEvent.radius_meters || 50}m)
            </div>
            <div>
              <strong>Thời gian:</strong> {formatEventTimeRange(detailEvent.start_time, detailEvent.end_time)} •{' '}
              <strong>Điểm RL:</strong> +{detailEvent.drl_points || 5} ĐRL
            </div>
            <div>
              <strong>Quy mô:</strong> {detailEvent.current_seats || 0}/{detailEvent.max_seats || 100} sinh
              viên đăng ký • Đã điểm danh hợp lệ: {detailEvent.attended_count || 0} SV
            </div>
            {!detailEvent.can_delete && detailEvent.delete_block_reason && (
              <div className="notice" style={{ borderLeftColor: 'var(--color-warning)' }}>
                <div className="notice-title">Bảo vệ dữ liệu sự kiện</div>
                <p>{detailEvent.delete_block_reason}</p>
              </div>
            )}
          </div>
        )}
      </Modal>
    </>
  );
}
