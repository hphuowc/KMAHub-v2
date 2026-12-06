import { lazy, Suspense, useState, useEffect, useCallback } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { KmaApi } from '../../core/api.js';
import { normalizeVietnamIso } from '../../core/config.js';
import { getSafeBannerUrl, resolvePublicBannerSrc } from '../../core/dataStore.js';
import { broadcastEventsChanged } from '../../core/listUtils.js';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import BtcEventContextBar from '../../components/BtcEventContextBar.jsx';

const TrackAsiaMapPicker = lazy(() => import('../../components/TrackAsiaMapPicker.jsx'));

let _agendaKeySeq = 1;
function createAgendaRow(initial = {}) {
  return {
    id: `ag_${_agendaKeySeq++}`,
    time_slot: initial.time_slot || '',
    title: initial.title || '',
    description: initial.description || '',
  };
}

function toDatetimeLocal(iso) {
  if (!iso) return '';
  const d = new Date(normalizeVietnamIso(iso));
  if (Number.isNaN(d.getTime())) return '';
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Ho_Chi_Minh',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(d);
  const map = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  const hour = map.hour === '24' ? '00' : map.hour;
  return `${map.year}-${map.month}-${map.day}T${hour}:${map.minute}`;
}

export default function EventCreatePage() {
  const { eventId: paramId } = useParams();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const { toast } = useFeedback();

  const editId = paramId || searchParams.get('edit') || searchParams.get('id') || '';
  const isEditMode = Boolean(editId);

  const [locations, setLocations] = useState([]);
  const [categories, setCategories] = useState([]);
  const [loadingInit, setLoadingInit] = useState(true);
  const [editError, setEditError] = useState('');
  const [isLockedEvent, setIsLockedEvent] = useState(false);
  const [hasAttendanceActivity, setHasAttendanceActivity] = useState(false);
  const [formError, setFormError] = useState('');

  const [title, setTitle] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [drlPoints, setDrlPoints] = useState('10');
  const [maxSeats, setMaxSeats] = useState('120');
  const [targetAudience, setTargetAudience] = useState('');
  const [startTimeInput, setStartTimeInput] = useState('');
  const [endTimeInput, setEndTimeInput] = useState('');
  const [deadlineInput, setDeadlineInput] = useState('');
  const [locationIdChoice, setLocationIdChoice] = useState('custom');
  const [lat, setLat] = useState('20.980833');
  const [lng, setLng] = useState('105.795833');
  const [radius, setRadius] = useState('50');
  const [attendanceMode, setAttendanceMode] = useState('kiosk_qr');
  const [hasMidcheck, setHasMidcheck] = useState(false);
  const [customLocationName, setCustomLocationName] = useState('');
  const [description, setDescription] = useState('');
  const [bannerUrl, setBannerUrl] = useState('');
  const [uploadingBanner, setUploadingBanner] = useState(false);
  const [agenda, setAgenda] = useState(() => [createAgendaRow()]);
  const [submitting, setSubmitting] = useState(false);

  const loadFormData = useCallback(async () => {
    setLoadingInit(true);
    setEditError('');
    setIsLockedEvent(false);
    setHasAttendanceActivity(false);
    try {
      const catalog = await KmaApi.get('/events/meta/catalog');
      const catList = Array.isArray(catalog?.categories) ? catalog.categories : [];
      const locList = Array.isArray(catalog?.locations) ? catalog.locations : [];
      setCategories(catList);
      setLocations(locList);

      if (isEditMode) {
        const ev = await KmaApi.get(`/events/${encodeURIComponent(editId)}`);
        setIsLockedEvent(ev.moderation_status === 'locked');
        setHasAttendanceActivity(
          Boolean(ev.has_attendance_activity || (ev.attended_count ?? 0) > 0)
        );
        setTitle(ev.title || '');
        const resolvedCatId = String(ev.category_id || catList[0]?.id || '');
        const resolvedCat = catList.find((c) => String(c.id) === resolvedCatId);
        setCategoryId(resolvedCatId);
        const rawDrl = Number(ev.drl_points ?? resolvedCat?.min_drl ?? 5);
        const clampedDrl = resolvedCat
          ? Math.min(resolvedCat.max_drl, Math.max(resolvedCat.min_drl, Number.isFinite(rawDrl) ? rawDrl : resolvedCat.min_drl))
          : rawDrl;
        setDrlPoints(String(clampedDrl));
        setMaxSeats(String(ev.max_seats ?? 120));
        setTargetAudience(ev.target_audience || 'Toàn thể sinh viên Học viện KMA');
        setStartTimeInput(toDatetimeLocal(ev.start_time));
        setEndTimeInput(toDatetimeLocal(ev.end_time));
        setDeadlineInput(toDatetimeLocal(ev.registration_deadline));
        setDescription(String(ev.description || '').replace(/<\/?[^>]+(>|$)/g, ''));
        setBannerUrl(ev.banner_url || '');
        if (Array.isArray(ev.agendas) && ev.agendas.length > 0) {
          setAgenda(
            ev.agendas.map((a) =>
              createAgendaRow({
                time_slot: a.time_slot || '',
                title: a.title || '',
                description: a.description || '',
              })
            )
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
        setHasMidcheck(Boolean(ev.midcheck_enabled));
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
      const msg = err.message || 'Không thể tải dữ liệu biểu mẫu sự kiện.';
      if (isEditMode) setEditError(msg);
      toast.error(msg);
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

  const updateAgendaRow = (rowId, field, value) => {
    setAgenda((prev) => prev.map((row) => (row.id === rowId ? { ...row, [field]: value } : row)));
  };

  const addAgendaRow = () => setAgenda((prev) => [...prev, createAgendaRow()]);

  const removeAgendaRow = (rowId) => {
    setAgenda((prev) => (prev.length > 1 ? prev.filter((r) => r.id !== rowId) : [createAgendaRow()]));
  };

  const failValidation = (msg) => {
    setFormError(msg);
    toast.error(msg);
  };

  const handlePublish = async (e) => {
    e.preventDefault();
    setFormError('');
    if (isLockedEvent) {
      failValidation('Sự kiện đang bị Quản trị viên tạm khóa kiểm duyệt, không thể chỉnh sửa.');
      return;
    }
    if (!title.trim()) {
      failValidation('Vui lòng nhập tên sự kiện.');
      return;
    }
    if (!startTimeInput || !endTimeInput) {
      failValidation('Vui lòng chọn thời gian bắt đầu và kết thúc.');
      return;
    }
    const startDate = new Date(normalizeVietnamIso(`${startTimeInput}:00`));
    const endDate = new Date(normalizeVietnamIso(`${endTimeInput}:00`));
    if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime()) || endDate <= startDate) {
      failValidation('Thời gian kết thúc phải sau thời gian bắt đầu.');
      return;
    }
    if (deadlineInput) {
      const deadlineDate = new Date(normalizeVietnamIso(`${deadlineInput}:00`));
      if (!Number.isNaN(deadlineDate.getTime()) && deadlineDate > startDate) {
        failValidation('Hạn chót đăng ký không được muộn hơn thời gian bắt đầu sự kiện.');
        return;
      }
    }

    const isCustom = locationIdChoice === 'custom';
    const selectedLoc = isCustom ? null : locations.find((l) => String(l.id) === locationIdChoice);
    const locName = isCustom ? customLocationName.trim() : selectedLoc?.name || '';
    if (!locName) {
      failValidation('Vui lòng chọn hoặc nhập tên địa điểm tổ chức.');
      return;
    }

    const parsedLat = Number(lat);
    const parsedLng = Number(lng);
    if (!Number.isFinite(parsedLat) || parsedLat < -90 || parsedLat > 90) {
      failValidation('Vĩ độ (Latitude) không hợp lệ (phải nằm trong khoảng -90 đến 90).');
      return;
    }
    if (!Number.isFinite(parsedLng) || parsedLng < -180 || parsedLng > 180) {
      failValidation('Kinh độ (Longitude) không hợp lệ (phải nằm trong khoảng -180 đến 180).');
      return;
    }

    const parsedRadius = parseInt(radius, 10);
    if (!Number.isFinite(parsedRadius) || parsedRadius < 15 || parsedRadius > 500) {
      failValidation('Bán kính GPS phải từ 15 đến 500 mét.');
      return;
    }

    const parsedDrl = parseInt(drlPoints, 10);
    const selectedCat = categories.find((c) => String(c.id) === String(categoryId));
    const minDrl = selectedCat?.min_drl ?? 0;
    const maxDrl = selectedCat?.max_drl ?? 25;
    if (!Number.isFinite(parsedDrl) || parsedDrl < minDrl || parsedDrl > maxDrl) {
      failValidation(`Điểm rèn luyện phải nằm trong khung ${minDrl} đến ${maxDrl} ĐRL của danh mục đã chọn.`);
      return;
    }

    const parsedSeats = parseInt(maxSeats, 10);
    if (!Number.isFinite(parsedSeats) || parsedSeats < 1 || parsedSeats > 5000) {
      failValidation('Số lượng chỗ tối đa phải từ 1 đến 5.000.');
      return;
    }
    const safeBanner = getSafeBannerUrl(bannerUrl);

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
      latitude: parsedLat,
      longitude: parsedLng,
      radius_meters: parsedRadius,
      start_time: `${startTimeInput}:00`,
      end_time: `${endTimeInput}:00`,
      registration_deadline: deadlineInput ? `${deadlineInput}:00` : `${startTimeInput}:00`,
      drl_points: parsedDrl,
      max_seats: parsedSeats,
      target_audience: targetAudience.trim() || 'Toàn thể sinh viên Học viện KMA',
      description: description.trim(),
      banner_url: safeBanner || null,
      attendance_mode: attendanceMode,
      midcheck_enabled: Boolean(hasMidcheck),
      agendas: cleanAgendas,
    };

    setSubmitting(true);
    try {
      if (isEditMode) {
        await KmaApi.put(`/btc/events/${encodeURIComponent(editId)}`, payload);
        toast.success(`Đã cập nhật sự kiện "${payload.title}" thành công!`);
      } else {
        await KmaApi.post('/btc/events', payload);
        toast.success(`Đã tạo và công khai sự kiện "${payload.title}" thành công!`);
      }
      broadcastEventsChanged();
      navigate('/btc/events');
    } catch (err) {
      const msg = err.message || 'Không thể lưu sự kiện.';
      setFormError(msg);
      toast.error(msg);
    } finally {
      setSubmitting(false);
    }
  };

  if (loadingInit) {
    return (
      <div className="card" style={{ maxWidth: 920 }}>
        <div className="card-body" style={{ textAlign: 'center', padding: 40, color: 'var(--color-text-muted)' }}>
          Đang tải biểu mẫu sự kiện...
        </div>
      </div>
    );
  }

  if (isEditMode && editError) {
    return (
      <div className="card" style={{ maxWidth: 920 }}>
        <div className="card-body" style={{ textAlign: 'center', padding: 40 }}>
          <h2 style={{ marginBottom: 8 }}>Không tải được thông tin sự kiện</h2>
          <p style={{ color: 'var(--color-text-muted)', marginBottom: 20 }}>{editError}</p>
          <div style={{ display: 'inline-flex', gap: 10 }}>
            <Link to="/btc/events" className="btn btn-outline btn-sm">
              ← Quay lại danh sách
            </Link>
            <button type="button" className="btn btn-primary btn-sm" onClick={loadFormData}>
              Thử lại
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div style={{ maxWidth: 920 }}>
      <div style={{ marginBottom: 16 }}>
        <Link to="/btc/events" className="action-link" style={{ fontSize: 13 }}>
          ← Quay lại danh sách sự kiện
        </Link>
        <h1 style={{ fontSize: 26, fontWeight: 800, color: 'var(--color-text-primary)', marginTop: 8, marginBottom: 0 }}>
          {isEditMode ? 'Chỉnh sửa sự kiện' : 'Tạo sự kiện mới'}
        </h1>
      </div>

      {isEditMode && editId && (
        <BtcEventContextBar
          eventId={editId}
          eventTitle={title}
          activeTab="edit"
          showKiosk={attendanceMode !== 'gps_only' && !isLockedEvent}
          canEdit={!isLockedEvent}
        />
      )}

      {isLockedEvent && (
        <div
          className="notice"
          style={{
            marginBottom: 20,
            borderLeftColor: 'var(--color-error)',
            background: '#fef2f2',
          }}
        >
          <div className="notice-title" style={{ color: 'var(--color-error)' }}>
            Sự kiện đang bị Admin tạm khóa (Chỉ xem)
          </div>
          <p>
            Quản trị viên đang tạm khóa kiểm duyệt sự kiện này nên Ban Tổ Chức không thể lưu thay đổi cho đến khi được mở khóa.
          </p>
        </div>
      )}

      {formError && (
        <div className="kma-inline-error" role="alert" style={{ marginBottom: 16 }}>
          {formError}
        </div>
      )}

      <form noValidate onSubmit={handlePublish}>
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
                placeholder="Nhập tên sự kiện"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                required
              />
            </div>

            <div className="grid grid-cols-2 gap-4">
              {(() => {
                const selectedCat = categories.find((c) => String(c.id) === String(categoryId));
                const minDrl = selectedCat ? Number(selectedCat.min_drl) : null;
                const maxDrl = selectedCat ? Number(selectedCat.max_drl) : null;
                const drlOptions = [];
                if (selectedCat && Number.isFinite(minDrl) && Number.isFinite(maxDrl) && maxDrl >= minDrl) {
                  for (let pts = minDrl; pts <= maxDrl; pts += 1) {
                    drlOptions.push(pts);
                  }
                }
                const drlDisabled = !selectedCat || isLockedEvent || (isEditMode && hasAttendanceActivity);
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
                        disabled={isLockedEvent || (isEditMode && hasAttendanceActivity)}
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
                        {categories.length === 0 && <option value="">Chọn danh mục</option>}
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
                      <select
                        id="evDrl"
                        className="form-select"
                        value={selectedCat ? drlPoints : ''}
                        disabled={drlDisabled}
                        title={
                          !selectedCat
                            ? 'Vui lòng chọn danh mục sự kiện trước'
                            : isEditMode && hasAttendanceActivity
                            ? 'Không thể thay đổi điểm rèn luyện khi sự kiện đã phát sinh lượt điểm danh'
                            : undefined
                        }
                        onChange={(e) => setDrlPoints(e.target.value)}
                        required
                      >
                        {!selectedCat ? (
                          <option value="">Chọn danh mục trước</option>
                        ) : (
                          drlOptions.map((pts) => (
                            <option key={pts} value={String(pts)}>
                              +{pts} điểm rèn luyện
                            </option>
                          ))
                        )}
                      </select>
                      {isEditMode && hasAttendanceActivity && (
                        <div className="form-hint">
                          Khóa chỉnh sửa ĐRL vì sự kiện đã phát sinh dữ liệu điểm danh.
                        </div>
                      )}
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
                  placeholder="Nhập đối tượng tham gia"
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
                {resolvePublicBannerSrc(bannerUrl) && (
                  <>
                    <img
                      src={resolvePublicBannerSrc(bannerUrl)}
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
                placeholder="Nhập mô tả chi tiết sự kiện"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
              />
            </div>
          </div>
        </div>

        <div className="card" style={{ marginBottom: 24 }}>
          <div className="card-header">
            <h3 style={{ fontSize: 16, margin: 0 }}>2. Địa điểm &amp; Vùng định vị GPS</h3>
          </div>
          <div className="card-body">
            <div className="kma-location-radius-grid">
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
                  <option value="custom">+ Tự chọn địa điểm khác trên bản đồ</option>
                </select>
              </div>

              <div className="form-group">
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

            {locationIdChoice === 'custom' && (
              <div className="form-group">
                <label className="form-label" htmlFor="evCustomLoc">
                  Tên địa điểm tùy chỉnh <span className="required">*</span>
                </label>
                <input
                  id="evCustomLoc"
                  type="text"
                  className="form-input"
                  placeholder="Nhập tên địa điểm tổ chức"
                  value={customLocationName}
                  onChange={(e) => setCustomLocationName(e.target.value)}
                  required
                />
              </div>
            )}

            <div className="form-group" style={{ marginBottom: 0 }}>
              <label className="form-label">Vị trí &amp; vùng phủ sóng điểm danh trên bản đồ</label>
              <Suspense
                fallback={
                  <div style={{ padding: 20, textAlign: 'center', color: 'var(--color-text-muted)' }}>
                    Đang tải bản đồ TrackAsia...
                  </div>
                }
              >
                <TrackAsiaMapPicker
                  lat={lat}
                  lng={lng}
                  radius={Number(radius) || 50}
                  height={280}
                  readOnly={isLockedEvent}
                  onChange={({ lat: nextLat, lng: nextLng }) => {
                    setLocationIdChoice('custom');
                    setLat(nextLat);
                    setLng(nextLng);
                  }}
                  onAddressSuggest={(addr) => {
                    if (addr) {
                      setCustomLocationName((prev) => (prev.trim() ? prev : addr));
                    }
                  }}
                />
              </Suspense>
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
                    Kiosk QR động 5s + GPS khuôn viên (Hội trường)
                  </option>
                  <option value="gps_only">
                    Định vị GPS + Xác thực khuôn mặt (Ngoài trời / không máy chiếu)
                  </option>
                </select>
              </div>
              <div className="form-group" style={{ marginBottom: 0, display: 'flex', flexDirection: 'column', justifyContent: 'center' }}>
                <label className="form-label">Chống trốn về sớm (Sự kiện ĐRL cao)</label>
                <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 13.5, cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={hasMidcheck}
                    onChange={(e) => setHasMidcheck(e.target.checked)}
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
            {agenda.map((row) => (
              <div key={row.id} className="agenda-edit-row">
                <input
                  type="text"
                  className="form-input"
                  placeholder="Khung giờ"
                  value={row.time_slot}
                  onChange={(e) => updateAgendaRow(row.id, 'time_slot', e.target.value)}
                />
                <input
                  type="text"
                  className="form-input"
                  placeholder="Tên hoạt động"
                  value={row.title}
                  onChange={(e) => updateAgendaRow(row.id, 'title', e.target.value)}
                />
                <input
                  type="text"
                  className="form-input"
                  placeholder="Mô tả ngắn"
                  value={row.description}
                  onChange={(e) => updateAgendaRow(row.id, 'description', e.target.value)}
                />
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  aria-label="Xóa mốc lịch trình"
                  onClick={() => removeAgendaRow(row.id)}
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
          <button type="submit" className="btn btn-primary btn-lg" disabled={submitting || isLockedEvent}>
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
