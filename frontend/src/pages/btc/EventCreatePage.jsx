import { useState, useEffect, useCallback } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { KmaApi } from '../../core/api.js';
import { useFeedback } from '../../context/FeedbackContext.jsx';

function toDatetimeLocal(iso) {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(
    d.getHours()
  )}:${pad(d.getMinutes())}`;
}

export default function EventCreatePage() {
  const { eventId: paramId } = useParams();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const { toast } = useFeedback();

  const editId = paramId || searchParams.get('id') || '';
  const isEditMode = Boolean(editId);

  const [locations, setLocations] = useState([]);
  const [categories, setCategories] = useState([]);
  const [loadingInit, setLoadingInit] = useState(true);

  const [title, setTitle] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [drlPoints, setDrlPoints] = useState('10');
  const [maxSeats, setMaxSeats] = useState('120');
  const [targetAudience, setTargetAudience] = useState('Toàn thể sinh viên Học viện KMA');
  const [startTimeInput, setStartTimeInput] = useState('');
  const [endTimeInput, setEndTimeInput] = useState('');
  const [deadlineInput, setDeadlineInput] = useState('');
  const [locationIdChoice, setLocationIdChoice] = useState('custom');
  const [lat, setLat] = useState('20.980833');
  const [lng, setLng] = useState('105.795833');
  const [radius, setRadius] = useState('50');
  const [attendanceMode, setAttendanceMode] = useState('kiosk_qr');
  const [midcheckEnabled, setMidcheckEnabled] = useState(false);
  const [customLocationName, setCustomLocationName] = useState('');
  const [description, setDescription] = useState('');
  const [bannerUrl, setBannerUrl] = useState('');
  const [uploadingBanner, setUploadingBanner] = useState(false);
  const [agenda, setAgenda] = useState([{ time_slot: '', title: '', description: '' }]);
  const [submitting, setSubmitting] = useState(false);

  const loadFormData = useCallback(async () => {
    setLoadingInit(true);
    try {
      const catalog = await KmaApi.get('/events/meta/catalog');
      const catList = Array.isArray(catalog?.categories) ? catalog.categories : [];
      const locList = Array.isArray(catalog?.locations) ? catalog.locations : [];
      setCategories(catList);
      setLocations(locList);

      if (isEditMode) {
        const ev = await KmaApi.get(`/events/${encodeURIComponent(editId)}`);
        setTitle(ev.title || '');
        setCategoryId(String(ev.category_id || catList[0]?.id || '1'));
        setDrlPoints(String(ev.drl_points ?? 10));
        setMaxSeats(String(ev.max_seats ?? 120));
        setTargetAudience(ev.target_audience || 'Toàn thể sinh viên Học viện KMA');
        setStartTimeInput(toDatetimeLocal(ev.start_time));
        setEndTimeInput(toDatetimeLocal(ev.end_time));
        setDeadlineInput(toDatetimeLocal(ev.registration_deadline));
        setDescription(String(ev.description || '').replace(/<\/?[^>]+(>|$)/g, ''));
        setBannerUrl(ev.banner_url || '');
        if (Array.isArray(ev.agendas) && ev.agendas.length > 0) {
          setAgenda(
            ev.agendas.map((a) => ({
              time_slot: a.time_slot || '',
              title: a.title || '',
              description: a.description || '',
            }))
          );
        }
        const matchedLoc =
          locList.find((l) => l.id === ev.location_id) ||
          locList.find((l) => l.name === ev.location_name);
        if (matchedLoc) {
          setLocationIdChoice(String(matchedLoc.id));
        } else {
          setLocationIdChoice('custom');
          setCustomLocationName(ev.location_name || '');
        }
        setLat(String(ev.latitude ?? 20.980833));
        setLng(String(ev.longitude ?? 105.795833));
        setRadius(String(ev.radius_meters ?? 50));
        setAttendanceMode(ev.attendance_mode || 'kiosk_qr');
        setMidcheckEnabled(Boolean(ev.midcheck_enabled));
      } else {
        if (catList[0]) {
          setCategoryId(String(catList[0].id));
          setDrlPoints(String(catList[0].min_drl ?? 5));
        }
        if (locList[0]) {
          setLocationIdChoice(String(locList[0].id));
          setLat(String(locList[0].latitude));
          setLng(String(locList[0].longitude));
          setRadius(String(locList[0].default_radius));
        }
      }
    } catch (err) {
      toast.error(err.message || 'Không thể tải dữ liệu biểu mẫu sự kiện.');
    } finally {
      setLoadingInit(false);
    }
  }, [editId, isEditMode, toast]);

  useEffect(() => {
    document.title = isEditMode ? 'Chỉnh sửa sự kiện BTC — KMA Hub' : 'Tạo sự kiện mới BTC — KMA Hub';
    loadFormData();
  }, [isEditMode, loadFormData]);

  const handleLocationSelect = (val) => {
    setLocationIdChoice(val);
    if (val !== 'custom') {
      const loc = locations.find((l) => String(l.id) === val);
      if (loc) {
        setLat(String(loc.latitude));
        setLng(String(loc.longitude));
        setRadius(String(loc.default_radius));
      }
    }
  };

  const handleGetCurrentGps = () => {
    if (!navigator.geolocation) {
      toast.error('Trình duyệt không hỗ trợ lấy tọa độ GPS.');
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        setLocationIdChoice('custom');
        setLat(pos.coords.latitude.toFixed(6));
        setLng(pos.coords.longitude.toFixed(6));
        toast.success('Đã lấy tọa độ GPS hiện tại của thiết bị.');
      },
      (err) => {
        toast.error(`Không lấy được GPS (${err.message || 'bị từ chối quyền'}).`);
      },
      { enableHighAccuracy: true, timeout: 8000 }
    );
  };

  const handleBannerUpload = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
      toast.error('Ảnh bìa chỉ hỗ trợ JPG, PNG hoặc WEBP.');
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      toast.error('Dung lượng ảnh bìa không được vượt quá 5MB.');
      return;
    }
    setUploadingBanner(true);
    try {
      const fd = new FormData();
      fd.append('banner', file, file.name);
      const res = await KmaApi.uploadForm('/btc/events/upload-banner', fd);
      if (res?.url) {
        setBannerUrl(res.url);
        toast.success('Đã tải lên ảnh bìa sự kiện.');
      }
    } catch (err) {
      toast.error(err.message || 'Không thể tải ảnh bìa lên máy chủ.');
    } finally {
      setUploadingBanner(false);
      e.target.value = '';
    }
  };

  const updateAgendaRow = (idx, field, value) => {
    setAgenda((prev) => prev.map((row, i) => (i === idx ? { ...row, [field]: value } : row)));
  };

  const addAgendaRow = () =>
    setAgenda((prev) => [...prev, { time_slot: '', title: '', description: '' }]);

  const removeAgendaRow = (idx) => {
    setAgenda((prev) =>
      prev.length > 1 ? prev.filter((_, i) => i !== idx) : [{ time_slot: '', title: '', description: '' }]
    );
  };

  const handlePublish = async (e) => {
    e.preventDefault();
    if (!title.trim()) {
      toast.error('Vui lòng nhập tên sự kiện.');
      return;
    }
    if (!startTimeInput || !endTimeInput) {
      toast.error('Vui lòng chọn thời gian bắt đầu và kết thúc.');
      return;
    }
    const startDate = new Date(startTimeInput);
    const endDate = new Date(endTimeInput);
    if (endDate <= startDate) {
      toast.error('Thời gian kết thúc phải sau thời gian bắt đầu.');
      return;
    }
    if (deadlineInput && new Date(deadlineInput) > startDate) {
      toast.error('Hạn chót đăng ký không được muộn hơn thời gian bắt đầu sự kiện.');
      return;
    }

    const isCustom = locationIdChoice === 'custom';
    const selectedLoc = isCustom ? null : locations.find((l) => String(l.id) === locationIdChoice);
    const locName = isCustom ? customLocationName.trim() : selectedLoc?.name || '';
    if (!locName) {
      toast.error('Vui lòng chọn hoặc nhập tên địa điểm tổ chức.');
      return;
    }

    const cleanAgendas = agenda
      .filter((a) => a.time_slot.trim() || a.title.trim())
      .map((a, idx) => ({
        time_slot: a.time_slot.trim() || '—',
        title: a.title.trim() || 'Nội dung phiên',
        description: a.description.trim() || null,
        order_index: idx + 1,
      }));

    // Keep Vietnam local datetime string format `YYYY-MM-DDTHH:mm:00` matching backend +07:00
    const payload = {
      title: title.trim(),
      category_id: Number(categoryId) || Number(categories[0]?.id || 1),
      location_id: selectedLoc ? selectedLoc.id : null,
      location_name: locName,
      latitude: parseFloat(lat) || 20.980833,
      longitude: parseFloat(lng) || 105.795833,
      radius_meters: parseInt(radius, 10) || 50,
      start_time: `${startTimeInput}:00`,
      end_time: `${endTimeInput}:00`,
      registration_deadline: deadlineInput ? `${deadlineInput}:00` : `${startTimeInput}:00`,
      drl_points: parseInt(drlPoints, 10) || 5,
      max_seats: parseInt(maxSeats, 10) || 100,
      target_audience: targetAudience.trim() || 'Toàn thể sinh viên Học viện KMA',
      description: description.trim(),
      banner_url: bannerUrl || null,
      attendance_mode: attendanceMode,
      midcheck_enabled: Boolean(midcheckEnabled),
      agendas: cleanAgendas,
    };

    setSubmitting(true);
    try {
      if (isEditMode) {
        await KmaApi.put(`/btc/events/${encodeURIComponent(editId)}`, payload);
        toast.success(`Đã cập nhật sự kiện "${payload.title}" vào CSDL thành công!`);
      } else {
        await KmaApi.post('/btc/events', payload);
        toast.success(`Đã tạo và công khai sự kiện "${payload.title}" thành công!`);
      }
      navigate('/btc/events');
    } catch (err) {
      toast.error(err.message || 'Không thể lưu sự kiện vào CSDL.');
    } finally {
      setSubmitting(false);
    }
  };

  if (loadingInit) {
    return (
      <div className="card" style={{ maxWidth: 920 }}>
        <div className="card-body" style={{ textAlign: 'center', padding: 40, color: 'var(--color-text-muted)' }}>
          Đang tải thông tin sự kiện từ CSDL...
        </div>
      </div>
    );
  }

  return (
    <div style={{ maxWidth: 920 }}>
      <div style={{ marginBottom: 24 }}>
        <Link to="/btc/events" className="action-link" style={{ fontSize: 13 }}>
          ← Quay lại danh sách sự kiện
        </Link>
        <h1 style={{ fontSize: 26, fontWeight: 800, color: 'var(--color-text-primary)', marginTop: 8, marginBottom: 0 }}>
          {isEditMode ? 'Chỉnh sửa sự kiện' : 'Tạo sự kiện mới'}
        </h1>
      </div>

      <form onSubmit={handlePublish}>
        <div className="card" style={{ marginBottom: 24 }}>
          <div className="card-header">
            <h3 style={{ fontSize: 16, margin: 0 }}>1. Thông tin chung &amp; Ảnh bìa</h3>
          </div>
          <div className="card-body">
            <div className="form-group">
              <label className="form-label" htmlFor="evTitle">
                Tên sự kiện <span className="required">*</span>
              </label>
              <input
                id="evTitle"
                type="text"
                className="form-input"
                placeholder="Ví dụ: Hội thảo An toàn Thông tin KMA 2025"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                required
              />
            </div>

            <div className="grid grid-cols-2 gap-4">
              {(() => {
                const selectedCat = categories.find((c) => String(c.id) === String(categoryId));
                const minDrl = selectedCat?.min_drl ?? 1;
                const maxDrl = selectedCat?.max_drl ?? 25;
                return (
                  <>
                    <div className="form-group">
                      <label className="form-label" htmlFor="evCat">
                        Danh mục sự kiện
                      </label>
                      <select
                        id="evCat"
                        className="form-select"
                        value={categoryId}
                        onChange={(e) => {
                          const nextId = e.target.value;
                          setCategoryId(nextId);
                          const nextCat = categories.find((c) => String(c.id) === String(nextId));
                          if (nextCat) {
                            const cur = Number(drlPoints);
                            const clamped = Number.isFinite(cur)
                              ? Math.min(nextCat.max_drl, Math.max(nextCat.min_drl, cur))
                              : nextCat.min_drl;
                            setDrlPoints(String(clamped));
                          }
                        }}
                      >
                        {categories.map((c) => (
                          <option key={c.id} value={String(c.id)}>
                            {c.name}{' '}
                            {c.min_drl === c.max_drl
                              ? `(+${c.min_drl} ĐRL)`
                              : `(+${c.min_drl} đến +${c.max_drl} ĐRL)`}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="form-group">
                      <label className="form-label" htmlFor="evDrl">
                        Điểm rèn luyện <span className="required">*</span>
                      </label>
                      <input
                        id="evDrl"
                        type="number"
                        min={minDrl}
                        max={maxDrl}
                        className="form-input"
                        value={drlPoints}
                        onChange={(e) => setDrlPoints(e.target.value)}
                        required
                      />
                    </div>
                  </>
                );
              })()}
            </div>

            <div className="grid grid-cols-2 gap-4">
              <div className="form-group">
                <label className="form-label" htmlFor="evSeats">
                  Số lượng chỗ tối đa <span className="required">*</span>
                </label>
                <input
                  id="evSeats"
                  type="number"
                  min={1}
                  max={5000}
                  className="form-input"
                  value={maxSeats}
                  onChange={(e) => setMaxSeats(e.target.value)}
                  required
                />
              </div>
              <div className="form-group">
                <label className="form-label" htmlFor="evAudience">
                  Đối tượng tham gia
                </label>
                <input
                  id="evAudience"
                  type="text"
                  className="form-input"
                  placeholder="Ví dụ: Toàn thể sinh viên KMA (AT, CT, DT)"
                  value={targetAudience}
                  onChange={(e) => setTargetAudience(e.target.value)}
                />
              </div>
            </div>

            <div className="grid grid-cols-3 gap-4">
              <div className="form-group">
                <label className="form-label" htmlFor="evStart">
                  Thời gian bắt đầu <span className="required">*</span>
                </label>
                <input
                  id="evStart"
                  type="datetime-local"
                  className="form-input"
                  value={startTimeInput}
                  onChange={(e) => setStartTimeInput(e.target.value)}
                  required
                />
              </div>
              <div className="form-group">
                <label className="form-label" htmlFor="evEnd">
                  Thời gian kết thúc <span className="required">*</span>
                </label>
                <input
                  id="evEnd"
                  type="datetime-local"
                  className="form-input"
                  value={endTimeInput}
                  onChange={(e) => setEndTimeInput(e.target.value)}
                  required
                />
              </div>
              <div className="form-group">
                <label className="form-label" htmlFor="evDeadline">
                  Hạn chót đăng ký
                </label>
                <input
                  id="evDeadline"
                  type="datetime-local"
                  className="form-input"
                  value={deadlineInput}
                  onChange={(e) => setDeadlineInput(e.target.value)}
                />
              </div>
            </div>

            <div className="form-group">
              <label className="form-label">Ảnh bìa sự kiện (Tùy chọn, JPG/PNG/WEBP ≤ 5MB)</label>
              <div style={{ display: 'flex', gap: 14, alignItems: 'center', flexWrap: 'wrap' }}>
                <label className="btn btn-outline btn-sm" style={{ cursor: 'pointer' }}>
                  {uploadingBanner ? 'Đang tải ảnh...' : 'Chọn ảnh bìa'}
                  <input
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    style={{ display: 'none' }}
                    disabled={uploadingBanner}
                    onChange={handleBannerUpload}
                  />
                </label>
                {bannerUrl && (
                  <>
                    <img
                      src={bannerUrl}
                      alt="Xem trước ảnh bìa sự kiện"
                      style={{
                        width: 120,
                        height: 64,
                        objectFit: 'cover',
                        borderRadius: 'var(--radius-md)',
                        border: '1px solid var(--color-border)',
                      }}
                    />
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => setBannerUrl('')}
                    >
                      Xóa ảnh
                    </button>
                  </>
                )}
              </div>
            </div>

            <div className="form-group" style={{ marginBottom: 0 }}>
              <label className="form-label" htmlFor="evDesc">
                Mô tả chi tiết sự kiện
              </label>
              <textarea
                id="evDesc"
                className="form-input"
                rows={4}
                placeholder="Nhập nội dung chương trình, diễn giả, quyền lợi sinh viên..."
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </div>
          </div>
        </div>

        <div className="card" style={{ marginBottom: 24 }}>
          <div className="card-header">
            <h3 style={{ fontSize: 16, margin: 0 }}>2. Địa điểm &amp; Vùng định vị GPS</h3>
            <button type="button" className="btn btn-outline btn-sm" onClick={handleGetCurrentGps}>
              Lấy tọa độ hiện tại
            </button>
          </div>
          <div className="card-body">
            <div className="form-group">
              <label className="form-label" htmlFor="evLoc">
                Chọn địa điểm đã cấu hình
              </label>
              <select
                id="evLoc"
                className="form-select"
                value={locationIdChoice}
                onChange={(e) => handleLocationSelect(e.target.value)}
              >
                {locations.map((loc) => (
                  <option key={loc.id} value={String(loc.id)}>
                    {loc.name} (Bán kính {loc.default_radius}m)
                  </option>
                ))}
                <option value="custom">+ Tự nhập địa điểm &amp; tọa độ khác</option>
              </select>
            </div>

            {locationIdChoice === 'custom' && (
              <div className="form-group">
                <label className="form-label" htmlFor="evCustomLoc">
                  Tên địa điểm tùy chỉnh <span className="required">*</span>
                </label>
                <input
                  id="evCustomLoc"
                  type="text"
                  className="form-input"
                  placeholder="Ví dụ: Hội trường tầng 5 Nhà B"
                  value={customLocationName}
                  onChange={(e) => setCustomLocationName(e.target.value)}
                  required
                />
              </div>
            )}

            <div className="grid grid-cols-3 gap-4">
              <div className="form-group" style={{ marginBottom: 0 }}>
                <label className="form-label" htmlFor="evLat">
                  Vĩ độ (Latitude)
                </label>
                <input
                  id="evLat"
                  type="text"
                  className="form-input"
                  value={lat}
                  onChange={(e) => setLat(e.target.value)}
                />
              </div>
              <div className="form-group" style={{ marginBottom: 0 }}>
                <label className="form-label" htmlFor="evLng">
                  Kinh độ (Longitude)
                </label>
                <input
                  id="evLng"
                  type="text"
                  className="form-input"
                  value={lng}
                  onChange={(e) => setLng(e.target.value)}
                />
              </div>
              <div className="form-group" style={{ marginBottom: 0 }}>
                <label className="form-label" htmlFor="evRad">
                  Bán kính hợp lệ (mét)
                </label>
                <input
                  id="evRad"
                  type="number"
                  min={15}
                  max={500}
                  className="form-input"
                  value={radius}
                  onChange={(e) => setRadius(e.target.value)}
                />
              </div>
            </div>

            <div className="grid grid-cols-2 gap-4" style={{ marginTop: 16 }}>
              <div className="form-group" style={{ marginBottom: 0 }}>
                <label className="form-label" htmlFor="evAttMode">
                  Chế độ điểm danh sự kiện
                </label>
                <select
                  id="evAttMode"
                  className="form-select"
                  value={attendanceMode}
                  onChange={(e) => setAttendanceMode(e.target.value)}
                >
                  <option value="kiosk_qr">
                    Kiosk QR động 5s + GPS khuôn viên (Khuyên dùng trong hội trường)
                  </option>
                  <option value="gps_only">
                    Chỉ dùng GPS Geofence + Face AI (Sự kiện ngoài trời / không máy chiếu)
                  </option>
                </select>
              </div>
              <div className="form-group" style={{ marginBottom: 0, display: 'flex', flexDirection: 'column', justifyContent: 'center' }}>
                <label className="form-label">Chống trốn về sớm (Sự kiện ĐRL cao)</label>
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13.5, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={midcheckEnabled}
                    onChange={(e) => setMidcheckEnabled(e.target.checked)}
                    style={{ width: 16, height: 16, accentColor: 'var(--color-primary)' }}
                  />
                  <span>Bật mốc điểm danh giữa giờ (BTC bấm mở nhanh 3 phút)</span>
                </label>
              </div>
            </div>
          </div>
        </div>

        <div className="card" style={{ marginBottom: 24 }}>
          <div className="card-header">
            <h3 style={{ fontSize: 16, margin: 0 }}>3. Lịch trình chi tiết (Agenda)</h3>
            <button type="button" className="btn btn-outline btn-sm" onClick={addAgendaRow}>
              + Thêm mốc thời gian
            </button>
          </div>
          <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {agenda.map((row, idx) => (
              <div
                key={idx}
                style={{
                  display: 'grid',
                  gridTemplateColumns: '150px 1fr 1.2fr auto',
                  gap: 10,
                  alignItems: 'center',
                }}
              >
                <input
                  type="text"
                  className="form-input"
                  placeholder="08:00 - 08:30"
                  value={row.time_slot}
                  onChange={(e) => updateAgendaRow(idx, 'time_slot', e.target.value)}
                />
                <input
                  type="text"
                  className="form-input"
                  placeholder="Tên phiên / hoạt động"
                  value={row.title}
                  onChange={(e) => updateAgendaRow(idx, 'title', e.target.value)}
                />
                <input
                  type="text"
                  className="form-input"
                  placeholder="Ghi chú diễn giả / nội dung"
                  value={row.description}
                  onChange={(e) => updateAgendaRow(idx, 'description', e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  aria-label="Xóa mốc lịch trình"
                  onClick={() => removeAgendaRow(idx)}
                >
                  Xóa
                </button>
              </div>
            ))}
          </div>
        </div>

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 12 }}>
          <Link to="/btc/events" className="btn btn-ghost">
            Hủy bỏ
          </Link>
          <button type="submit" className="btn btn-primary btn-lg" disabled={submitting}>
            {submitting
              ? 'Đang lưu...'
              : isEditMode
              ? 'Lưu thay đổi sự kiện'
              : 'Xuất bản sự kiện'}
          </button>
        </div>
      </form>
    </div>
  );
}
