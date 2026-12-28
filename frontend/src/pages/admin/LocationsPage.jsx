import { lazy, Suspense, useState, useEffect, useCallback } from 'react';
import { KmaApi } from '../../core/api.js';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import Modal from '../../components/Modal.jsx';
import LoadErrorState from '../../components/LoadErrorState.jsx';

const TrackAsiaMapPicker = lazy(() => import('../../components/TrackAsiaMapPicker.jsx'));

export default function LocationsPage() {
  const { toast, confirm } = useFeedback();

  const [locations, setLocations] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [form, setForm] = useState({
    name: '',
    address: '',
    lat: '20.980833',
    lng: '105.795833',
    radius: '50',
    active: true,
  });

  const loadLocations = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const res = await KmaApi.get('/admin/locations');
      if (Array.isArray(res)) setLocations(res);
    } catch (err) {
      const msg = err.message || 'Không thể tải danh sách địa điểm GPS.';
      setLoadError(msg);
      toast.error(msg);
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    document.title = 'Quản lý Địa điểm GPS — KMA Hub';
    loadLocations();
  }, [loadLocations]);

  const openCreate = () => {
    setEditingId(null);
    setForm({
      name: '',
      address: '',
      lat: '20.980833',
      lng: '105.795833',
      radius: '50',
      active: true,
    });
    setModalOpen(true);
  };

  const openEdit = (loc) => {
    setEditingId(loc.id);
    setForm({
      name: loc.name,
      address: loc.address || '',
      lat: String(loc.latitude),
      lng: String(loc.longitude),
      radius: String(loc.default_radius),
      active: loc.is_active !== false,
    });
    setModalOpen(true);
  };

  const handleSave = async (e) => {
    e.preventDefault();
    if (saving) return;
    const cleanName = form.name.trim();
    if (!cleanName) {
      toast.error('Vui lòng nhập tên địa điểm GPS (không chỉ chứa khoảng trắng).');
      return;
    }
    const latNum = Number(form.lat);
    const lngNum = Number(form.lng);
    const radNum = parseInt(form.radius, 10);
    if (!Number.isFinite(latNum) || latNum < -90 || latNum > 90) {
      toast.error('Vĩ độ (Lat) không hợp lệ (phải nằm trong khoảng -90 đến 90).');
      return;
    }
    if (!Number.isFinite(lngNum) || lngNum < -180 || lngNum > 180) {
      toast.error('Kinh độ (Lng) không hợp lệ (phải nằm trong khoảng -180 đến 180).');
      return;
    }
    if (!Number.isFinite(radNum) || radNum < 15 || radNum > 500) {
      toast.error('Bán kính GPS hợp lệ phải từ 15 đến 500 mét.');
      return;
    }

    const payload = {
      name: form.name.trim(),
      address: form.address.trim() || 'Học viện Kỹ thuật Mật mã, 141 Chiến Thắng, Hà Nội',
      latitude: latNum,
      longitude: lngNum,
      default_radius: radNum,
      is_active: form.active,
    };

    setSaving(true);
    try {
      if (editingId) {
        await KmaApi.put(`/admin/locations/${editingId}`, payload);
        toast.success('Đã cập nhật địa điểm GPS trong hệ thống.');
      } else {
        await KmaApi.post('/admin/locations', payload);
        toast.success('Đã thêm địa điểm GPS mới vào hệ thống.');
      }
      setModalOpen(false);
      await loadLocations();
    } catch (err) {
      toast.error(err.message || 'Không thể lưu địa điểm GPS.');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (loc) => {
    if (deletingId === loc.id) return;
    const eventCount = Number(loc.event_count || 0);
    const inUse = Boolean(loc.is_in_use) || eventCount > 0;
    if (inUse) {
      toast.warning(
        `Không thể xóa địa điểm "${loc.name}" vì đang có ${eventCount || 1} sự kiện sử dụng.`
      );
      return;
    }
    const ok = await confirm({
      title: 'Xóa địa điểm GPS',
      message: (
        <>
          Xóa &quot;<strong style={{ color: 'var(--color-text-primary)' }}>{loc.name}</strong>&quot;
          khỏi danh sách địa điểm chuẩn của Học viện?
        </>
      ),
      confirmText: 'Xóa địa điểm',
      danger: true,
    });
    if (!ok) return;

    setDeletingId(loc.id);
    try {
      const res = await KmaApi.del(`/admin/locations/${loc.id}`);
      setLocations((prev) => prev.filter((l) => l.id !== loc.id));
      toast.success(res?.message || `Đã xóa địa điểm "${loc.name}".`);
    } catch (err) {
      toast.error(err.message || 'Không thể xóa địa điểm GPS.');
    } finally {
      setDeletingId(null);
    }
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
          Quản lý Địa điểm &amp; Tọa độ GPS
        </h1>
        <button type="button" className="btn btn-primary btn-sm" onClick={openCreate}>
          + Thêm địa điểm GPS
        </button>
      </div>

      <div className="card">
        {loading ? (
          <div className="kma-table-empty">Đang tải danh sách địa điểm GPS...</div>
        ) : loadError && locations.length === 0 ? (
          <LoadErrorState message={loadError} onRetry={loadLocations} />
        ) : locations.length === 0 ? (
          <div className="kma-table-empty">Chưa có địa điểm GPS nào được cấu hình.</div>
        ) : (
          <>
          <div className="table-wrapper kma-desktop-table" style={{ border: 'none', borderRadius: 0 }}>
            <table className="admin-compact-table">
              <thead>
                <tr>
                  <th>Tên địa điểm</th>
                  <th>Địa chỉ / Khu vực</th>
                  <th>Tọa độ (Lat, Lng)</th>
                  <th>Bán kính</th>
                  <th>Sự kiện</th>
                  <th>Trạng thái</th>
                  <th style={{ textAlign: 'right' }}>Thao tác</th>
                </tr>
              </thead>
              <tbody>
                {locations.map((loc) => {
                  const eventCount = Number(loc.event_count || 0);
                  const inUse = Boolean(loc.is_in_use) || eventCount > 0;
                  return (
                    <tr key={loc.id}>
                      <td style={{ fontWeight: 700, maxWidth: 190, wordBreak: 'break-word' }}>{loc.name}</td>
                      <td style={{ fontSize: 12.5, color: 'var(--color-text-secondary)', maxWidth: 250, wordBreak: 'break-word' }}>{loc.address}</td>
                      <td style={{ whiteSpace: 'nowrap', fontSize: 12, fontFamily: 'monospace' }}>
                        {loc.latitude}, {loc.longitude}
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        <span className="badge badge-primary">{loc.default_radius} m</span>
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        <span
                          className={`badge ${inUse ? 'badge-warning' : 'badge-neutral'}`}
                          title={
                            inUse
                              ? `Địa điểm đang được ${eventCount} sự kiện sử dụng (không thể xóa)`
                              : 'Chưa có sự kiện nào gắn địa điểm này'
                          }
                        >
                          {eventCount} sự kiện
                        </span>
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        <span className={`badge ${loc.is_active !== false ? 'badge-success' : 'badge-neutral'}`}>
                          {loc.is_active !== false ? 'Đang dùng' : 'Tạm ẩn'}
                        </span>
                      </td>
                      <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                        <div style={{ display: 'inline-flex', gap: 4 }}>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            style={{ padding: '4px 9px', fontSize: 12 }}
                            onClick={() => openEdit(loc)}
                          >
                            Sửa
                          </button>
                          <button
                            type="button"
                            className={`btn btn-sm ${inUse ? 'btn-ghost' : 'btn-danger'}`}
                            style={{ padding: '4px 9px', fontSize: 12 }}
                            disabled={inUse || deletingId === loc.id}
                            title={
                              inUse
                                ? `Không thể xóa địa điểm đang có ${eventCount} sự kiện sử dụng`
                                : 'Xóa địa điểm'
                            }
                            onClick={() => handleDelete(loc)}
                          >
                            {deletingId === loc.id ? 'Đang xóa...' : 'Xóa'}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          <div className="kma-mobile-card-list">
            {locations.map((loc) => {
              const eventCount = Number(loc.event_count || 0);
              const inUse = Boolean(loc.is_in_use) || eventCount > 0;
              return (
                <article key={loc.id} className="kma-mobile-card">
                  <div className="kma-mobile-card-head">
                    <div style={{ minWidth: 0 }}>
                      <div className="kma-mobile-card-title">{loc.name}</div>
                      <div className="kma-mobile-card-sub">{loc.address || '—'}</div>
                    </div>
                    <span className={`badge ${loc.is_active !== false ? 'badge-success' : 'badge-neutral'}`}>
                      {loc.is_active !== false ? 'Đang dùng' : 'Tạm ẩn'}
                    </span>
                  </div>

                  <div className="kma-mobile-card-kv-grid">
                    <div>
                      <span className="kma-mobile-kv-label">Bán kính GPS</span>
                      <span className="badge badge-primary">{loc.default_radius} m</span>
                    </div>
                    <div>
                      <span className="kma-mobile-kv-label">Sự kiện đang dùng</span>
                      <span className={`badge ${inUse ? 'badge-warning' : 'badge-neutral'}`}>
                        {eventCount} sự kiện
                      </span>
                    </div>
                    <div>
                      <span className="kma-mobile-kv-label">Tọa độ (Lat, Lng)</span>
                      <strong style={{ fontFamily: 'monospace', fontSize: 12 }}>
                        {loc.latitude}, {loc.longitude}
                      </strong>
                    </div>
                  </div>

                  <div className="kma-mobile-card-actions">
                    <button
                      type="button"
                      className="btn btn-outline btn-sm"
                      onClick={() => openEdit(loc)}
                    >
                      Sửa
                    </button>
                    <button
                      type="button"
                      className={`btn btn-sm ${inUse ? 'btn-ghost' : 'btn-danger'}`}
                      disabled={inUse || deletingId === loc.id}
                      title={
                        inUse
                          ? `Không thể xóa địa điểm đang có ${eventCount} sự kiện sử dụng`
                          : 'Xóa địa điểm'
                      }
                      onClick={() => handleDelete(loc)}
                    >
                      {deletingId === loc.id ? 'Đang xóa...' : 'Xóa'}
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
          </>
        )}
      </div>

      <Modal
        open={modalOpen}
        onClose={() => !saving && setModalOpen(false)}
        title={editingId ? 'Chỉnh sửa địa điểm GPS' : 'Thêm địa điểm GPS mới'}
        maxWidth={680}
      >
        <form onSubmit={handleSave}>
          <div className="kma-location-radius-grid compact">
            <div className="form-group">
              <label className="form-label" htmlFor="locName">
                Tên địa điểm <span className="required">*</span>
              </label>
              <input
                id="locName"
                type="text"
                className="form-input"
                placeholder="Nhập tên địa điểm"
                value={form.name}
                onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
                required
              />
            </div>
            <div className="form-group">
              <label className="form-label" htmlFor="locRad">
                Bán kính (m) <span className="required">*</span>
              </label>
              <input
                id="locRad"
                type="number"
                min={15}
                max={500}
                className="form-input"
                value={form.radius}
                onChange={(e) => setForm((f) => ({ ...f, radius: e.target.value }))}
                required
              />
            </div>
          </div>

          <div className="form-group">
            <label className="form-label" htmlFor="locBuilding">
              Địa chỉ / Khu vực
            </label>
            <input
              id="locBuilding"
              type="text"
              className="form-input"
              placeholder="Nhập địa chỉ hoặc khu vực"
              value={form.address}
              onChange={(e) => setForm((f) => ({ ...f, address: e.target.value }))}
            />
          </div>

          <div className="form-group">
            <label className="form-label">
              Chọn vị trí trên bản đồ <span className="required">*</span>
            </label>
            {modalOpen && (
              <Suspense
                fallback={
                  <div style={{ padding: 20, textAlign: 'center', color: 'var(--color-text-muted)' }}>
                    Đang tải bản đồ...
                  </div>
                }
              >
                <TrackAsiaMapPicker
                  lat={form.lat}
                  lng={form.lng}
                  radius={Number(form.radius) || 50}
                  height={270}
                  onChange={({ lat: nextLat, lng: nextLng }) =>
                    setForm((f) => ({ ...f, lat: nextLat, lng: nextLng }))
                  }
                  onAddressSuggest={(addr) => {
                    if (addr) {
                      setForm((f) => (f.address.trim() ? f : { ...f, address: addr }));
                    }
                  }}
                />
              </Suspense>
            )}
          </div>

          <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 16, fontSize: 14 }}>
            <input
              type="checkbox"
              checked={form.active}
              onChange={(e) => setForm((f) => ({ ...f, active: e.target.checked }))}
            />
            Cho phép BTC chọn địa điểm này khi tạo sự kiện
          </label>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={saving}
              onClick={() => setModalOpen(false)}
            >
              Hủy
            </button>
            <button type="submit" className="btn btn-primary btn-sm" disabled={saving}>
              {saving ? 'Đang lưu...' : editingId ? 'Lưu cập nhật' : 'Thêm địa điểm'}
            </button>
          </div>
        </form>
      </Modal>
    </>
  );
}
