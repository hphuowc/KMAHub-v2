import { useState, useEffect, useCallback } from 'react';
import { KmaApi } from '../../core/api.js';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import Modal from '../../components/Modal.jsx';

export default function LocationsPage() {
  const { toast, confirm } = useFeedback();

  const [locations, setLocations] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [modalOpen, setModalOpen] = useState(false);
  const [editingId, setEditingId] = useState(null);
  const [form, setForm] = useState({
    name: '',
    address: 'Học viện Kỹ thuật Mật mã • 141 Chiến Thắng, Hà Nội',
    lat: '20.980833',
    lng: '105.795833',
    radius: '50',
    active: true,
  });

  const loadLocations = useCallback(async () => {
    setLoading(true);
    try {
      const res = await KmaApi.get('/admin/locations');
      if (Array.isArray(res)) setLocations(res);
    } catch (err) {
      toast.error(err.message || 'Không thể tải danh sách địa điểm GPS.');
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
      address: 'Học viện Kỹ thuật Mật mã • 141 Chiến Thắng, Hà Nội',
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
    const latNum = parseFloat(form.lat);
    const lngNum = parseFloat(form.lng);
    const radNum = parseInt(form.radius, 10);
    if (Number.isNaN(latNum) || Number.isNaN(lngNum)) {
      toast.error('Tọa độ vĩ độ / kinh độ không hợp lệ.');
      return;
    }

    const payload = {
      name: form.name.trim(),
      address: form.address.trim() || 'Học viện Kỹ thuật Mật mã, 141 Chiến Thắng, Hà Nội',
      latitude: latNum,
      longitude: lngNum,
      default_radius: radNum || 50,
      is_active: form.active,
    };

    setSaving(true);
    try {
      if (editingId) {
        await KmaApi.put(`/admin/locations/${editingId}`, payload);
        toast.success('Đã cập nhật địa điểm GPS trong CSDL.');
      } else {
        await KmaApi.post('/admin/locations', payload);
        toast.success('Đã thêm địa điểm GPS mới vào CSDL.');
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
    const ok = await confirm({
      title: 'Xóa địa điểm GPS',
      message: `Xóa "${loc.name}" khỏi danh sách địa điểm chuẩn của Học viện?`,
      confirmText: 'Xóa địa điểm',
      danger: true,
    });
    if (!ok) return;

    try {
      const res = await KmaApi.del(`/admin/locations/${loc.id}`);
      setLocations((prev) => prev.filter((l) => l.id !== loc.id));
      toast.success(res?.message || `Đã xóa địa điểm "${loc.name}".`);
    } catch (err) {
      toast.error(err.message || 'Không thể xóa địa điểm GPS.');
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
        <div className="table-wrapper" style={{ border: 'none', borderRadius: 0 }}>
          <table>
            <thead>
              <tr>
                <th>Tên địa điểm</th>
                <th>Địa chỉ / Khu vực</th>
                <th>Tọa độ (Lat, Lng)</th>
                <th>Bán kính hợp lệ</th>
                <th>Trạng thái</th>
                <th style={{ textAlign: 'right' }}>Thao tác</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr>
                  <td colSpan={6} style={{ textAlign: 'center', padding: 32, color: 'var(--color-text-muted)' }}>
                    Đang tải danh sách địa điểm GPS...
                  </td>
                </tr>
              ) : (
                locations.map((loc) => (
                  <tr key={loc.id}>
                    <td style={{ fontWeight: 700 }}>{loc.name}</td>
                    <td style={{ fontSize: 13, color: 'var(--color-text-secondary)' }}>{loc.address}</td>
                    <td style={{ whiteSpace: 'nowrap', fontSize: 13 }}>
                      {loc.latitude}, {loc.longitude}
                    </td>
                    <td>
                      <span className="badge badge-primary">{loc.default_radius} m</span>
                    </td>
                    <td>
                      <span className={`badge ${loc.is_active !== false ? 'badge-success' : 'badge-neutral'}`}>
                        {loc.is_active !== false ? 'Đang dùng' : 'Tạm ẩn'}
                      </span>
                    </td>
                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      <div style={{ display: 'inline-flex', gap: 6 }}>
                        <button type="button" className="btn btn-ghost btn-sm" onClick={() => openEdit(loc)}>
                          Sửa
                        </button>
                        <button
                          type="button"
                          className="btn btn-danger btn-sm"
                          onClick={() => handleDelete(loc)}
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
      </div>

      <Modal
        open={modalOpen}
        onClose={() => setModalOpen(false)}
        title={editingId ? 'Chỉnh sửa địa điểm GPS' : 'Thêm địa điểm GPS mới'}
        maxWidth={500}
      >
        <form onSubmit={handleSave}>
          <div className="form-group">
            <label className="form-label" htmlFor="locName">
              Tên địa điểm <span className="required">*</span>
            </label>
            <input
              id="locName"
              type="text"
              className="form-input"
              placeholder="Ví dụ: Hội trường A1 • Học viện KMA"
              value={form.name}
              onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
              required
            />
          </div>
          <div className="form-group">
            <label className="form-label" htmlFor="locBuilding">
              Địa chỉ / Khu vực
            </label>
            <input
              id="locBuilding"
              type="text"
              className="form-input"
              placeholder="Ví dụ: Tầng 1 Nhà A1 • 141 Chiến Thắng"
              value={form.address}
              onChange={(e) => setForm((f) => ({ ...f, address: e.target.value }))}
            />
          </div>
          <div className="grid grid-cols-3 gap-4">
            <div className="form-group">
              <label className="form-label" htmlFor="locLat">
                Vĩ độ (Lat)
              </label>
              <input
                id="locLat"
                type="text"
                className="form-input"
                value={form.lat}
                onChange={(e) => setForm((f) => ({ ...f, lat: e.target.value }))}
                required
              />
            </div>
            <div className="form-group">
              <label className="form-label" htmlFor="locLng">
                Kinh độ (Lng)
              </label>
              <input
                id="locLng"
                type="text"
                className="form-input"
                value={form.lng}
                onChange={(e) => setForm((f) => ({ ...f, lng: e.target.value }))}
                required
              />
            </div>
            <div className="form-group">
              <label className="form-label" htmlFor="locRad">
                Bán kính (m)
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

          <label style={{ display: 'flex', alignItems: 'center', gap: 8, marginBottom: 16, fontSize: 14 }}>
            <input
              type="checkbox"
              checked={form.active}
              onChange={(e) => setForm((f) => ({ ...f, active: e.target.checked }))}
            />
            Cho phép BTC chọn địa điểm này khi tạo sự kiện
          </label>

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setModalOpen(false)}>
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
