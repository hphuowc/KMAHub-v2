import { lazy, Suspense, useState, useEffect, useCallback, useRef } from 'react';
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { KmaApi, isAbortError } from '../../core/api.js';
import { getVietnamDateParts, normalizeVietnamIso } from '../../core/config.js';
import { getSafeBannerUrl, resolvePublicBannerSrc } from '../../core/dataStore.js';
import { broadcastEventsChanged } from '../../core/listUtils.js';
import { useAuth } from '../../context/AuthContext.jsx';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import BtcEventContextBar from '../../components/BtcEventContextBar.jsx';
import LoadErrorState from '../../components/LoadErrorState.jsx';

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
  const p = getVietnamDateParts(iso);
  if (!p) return '';
  return `${p.yearStr}-${p.monthStr}-${p.dayStr}T${p.hourStr}:${p.minuteStr}`;
}

function formatDatetimeLocalVN(val) {
  if (!val || typeof val !== 'string') return '';
  const m = val.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
  if (!m) return '';
  return `${m[3]}/${m[2]}/${m[1]} ${m[4]}:${m[5]}`;
}

function serializeEventFormSnapshot(state) {
  return JSON.stringify({
    title: state.title || '',
    categoryId: String(state.categoryId || ''),
    drlPoints: String(state.drlPoints || ''),
    maxSeats: String(state.maxSeats || ''),
    targetAudience: state.targetAudience || '',
    startTimeInput: state.startTimeInput || '',
    endTimeInput: state.endTimeInput || '',
    deadlineInput: state.deadlineInput || '',
    locationIdChoice: String(state.locationIdChoice || 'custom'),
    customLocationName: state.customLocationName || '',
    lat: String(state.lat || ''),
    lng: String(state.lng || ''),
    radius: String(state.radius || ''),
    attendanceMode: state.attendanceMode || 'kiosk_qr',
    hasMidcheck: Boolean(state.hasMidcheck),
    description: state.description || '',
    bannerUrl: state.bannerUrl || '',
    agenda: (Array.isArray(state.agenda) ? state.agenda : []).map((a) => ({
      time_slot: a.time_slot || '',
      title: a.title || '',
      description: a.description || '',
    })),
  });
}

const EVENT_DRAFT_PREFIX = 'kma_draft_event_v1_';

const LOCKED_FIELD_LABELS = {
  title: 'Tên sự kiện',
  category_id: 'Danh mục sự kiện',
  drl_points: 'Điểm rèn luyện',
  max_seats: 'Số lượng chỗ tối đa',
  start_time: 'Thời gian bắt đầu',
  end_time: 'Thời gian kết thúc',
  registration_deadline: 'Hạn chót đăng ký',
  location_id: 'Địa điểm tổ chức',
  location_name: 'Tên địa điểm',
  latitude: 'Tọa độ GPS (Vĩ độ)',
  longitude: 'Tọa độ GPS (Kinh độ)',
  radius_meters: 'Bán kính GPS',
  attendance_mode: 'Chế độ điểm danh',
  midcheck_enabled: 'Mốc điểm danh giữa giờ',
};

function readEventDraft(key) {
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function clearEventDraft(key) {
  try {
    sessionStorage.removeItem(key);
  } catch {
    // ignore storage errors
  }
}

export default function EventCreatePage() {
  const { eventId: paramId } = useParams();
  const [searchParams] = useSearchParams();
  const navigate = useNavigate();
  const { user } = useAuth();
  const { toast, confirm } = useFeedback();

  const editId = paramId || searchParams.get('edit') || searchParams.get('id') || '';
  const isEditMode = Boolean(editId);
  const userDraftScope = user?.dbUserId ? `${user.dbUserId}_` : '';
  const draftKey = `${EVENT_DRAFT_PREFIX}${userDraftScope}${isEditMode ? `edit_${editId}` : 'create'}`;

  const [locations, setLocations] = useState([]);
  const [categories, setCategories] = useState([]);
  const [loadingInit, setLoadingInit] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [isLockedEvent, setIsLockedEvent] = useState(false);
  const [eventStatus, setEventStatus] = useState('');
  const [lockedFields, setLockedFields] = useState([]);
  const [hasAttendanceActivity, setHasAttendanceActivity] = useState(false);
  const [currentSeats, setCurrentSeats] = useState(0);
  const [formErrors, setFormErrors] = useState([]);
  const [draftRestored, setDraftRestored] = useState(false);
  const initialSnapshotRef = useRef('');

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
  const [showMapPicker, setShowMapPicker] = useState(false);
  const formErrorRef = useRef(null);
  const reqSeqRef = useRef(0);
  const loadAbortRef = useRef(null);

  const loadFormData = useCallback(async () => {
    if (loadAbortRef.current) {
      loadAbortRef.current.abort();
    }
    const controller = new AbortController();
    loadAbortRef.current = controller;
    const reqId = ++reqSeqRef.current;

    setLoadingInit(true);
    setLoadError('');
    setFormErrors([]);
    setShowMapPicker(false);
    setIsLockedEvent(false);
    setEventStatus('');
    setLockedFields([]);
    setHasAttendanceActivity(false);
    setCurrentSeats(0);
    setDraftRestored(false);
    try {
      let catalog;
      let ev = null;
      if (isEditMode) {
        [catalog, ev] = await Promise.all([
          KmaApi.get('/events/meta/catalog', { signal: controller.signal }),
          KmaApi.get(`/events/${encodeURIComponent(editId)}`, { signal: controller.signal }),
        ]);
      } else {
        catalog = await KmaApi.get('/events/meta/catalog', { signal: controller.signal });
      }
      if (reqSeqRef.current !== reqId) return;

      const catList = Array.isArray(catalog?.categories) ? catalog.categories : [];
      const locList = Array.isArray(catalog?.locations) ? catalog.locations : [];
      setCategories(catList);
      setLocations(locList);

      const savedDraft = readEventDraft(draftKey);

      if (isEditMode && ev) {
        setIsLockedEvent(ev.moderation_status === 'locked');
        setEventStatus(String(ev.status || '').toLowerCase());
        const lf = Array.isArray(ev.locked_fields) ? ev.locked_fields : [];
        setLockedFields(lf);
        setHasAttendanceActivity(
          Boolean(ev.has_attendance_activity || (ev.attended_count ?? 0) > 0)
        );
        setCurrentSeats(Number(ev.current_seats ?? 0) || 0);
        const resolvedCatId = String(ev.category_id || catList[0]?.id || '');
        const resolvedCat = catList.find((c) => String(c.id) === resolvedCatId);
        const rawDrl = Number(ev.drl_points ?? resolvedCat?.min_drl ?? 5);
        const clampedDrl = resolvedCat
          ? Math.min(resolvedCat.max_drl, Math.max(resolvedCat.min_drl, Number.isFinite(rawDrl) ? rawDrl : resolvedCat.min_drl))
          : rawDrl;
        const matchedLoc =
          locList.find((l) => l.id === ev.location_id) ||
          locList.find((l) => l.name === ev.location_name);

        const baseState = {
          title: ev.title || '',
          categoryId: resolvedCatId,
          drlPoints: String(clampedDrl),
          maxSeats: String(ev.max_seats ?? 120),
          targetAudience: ev.target_audience || 'Toàn thể sinh viên Học viện KMA',
          startTimeInput: toDatetimeLocal(ev.start_time),
          endTimeInput: toDatetimeLocal(ev.end_time),
          deadlineInput: toDatetimeLocal(ev.registration_deadline),
          description: String(ev.description || ''),
          bannerUrl: ev.banner_url || '',
          locationIdChoice: matchedLoc ? String(matchedLoc.id) : 'custom',
          customLocationName: matchedLoc ? '' : ev.location_name || '',
          lat: String(ev.latitude ?? 20.980833),
          lng: String(ev.longitude ?? 105.795833),
          radius: String(ev.radius_meters ?? 50),
          attendanceMode: ev.attendance_mode || 'kiosk_qr',
          hasMidcheck: Boolean(ev.midcheck_enabled),
        };
        const isLockedKey = (k) => ev.moderation_status === 'locked' || lf.includes(k);
        const merged = savedDraft
          ? {
              ...baseState,
              ...(!isLockedKey('title') && savedDraft.title !== undefined ? { title: savedDraft.title } : {}),
              ...(!isLockedKey('category_id') && savedDraft.categoryId !== undefined ? { categoryId: savedDraft.categoryId } : {}),
              ...(!isLockedKey('drl_points') && savedDraft.drlPoints !== undefined ? { drlPoints: savedDraft.drlPoints } : {}),
              ...(!isLockedKey('max_seats') && savedDraft.maxSeats !== undefined ? { maxSeats: savedDraft.maxSeats } : {}),
              ...(savedDraft.targetAudience !== undefined ? { targetAudience: savedDraft.targetAudience } : {}),
              ...(!isLockedKey('start_time') && savedDraft.startTimeInput !== undefined ? { startTimeInput: savedDraft.startTimeInput } : {}),
              ...(!isLockedKey('end_time') && savedDraft.endTimeInput !== undefined ? { endTimeInput: savedDraft.endTimeInput } : {}),
              ...(!isLockedKey('registration_deadline') && savedDraft.deadlineInput !== undefined ? { deadlineInput: savedDraft.deadlineInput } : {}),
              ...(!isLockedKey('location_id') && savedDraft.locationIdChoice !== undefined ? { locationIdChoice: savedDraft.locationIdChoice } : {}),
              ...(!isLockedKey('location_name') && savedDraft.customLocationName !== undefined ? { customLocationName: savedDraft.customLocationName } : {}),
              ...(!isLockedKey('latitude') && savedDraft.lat !== undefined ? { lat: savedDraft.lat } : {}),
              ...(!isLockedKey('longitude') && savedDraft.lng !== undefined ? { lng: savedDraft.lng } : {}),
              ...(!isLockedKey('radius_meters') && savedDraft.radius !== undefined ? { radius: savedDraft.radius } : {}),
              ...(!isLockedKey('attendance_mode') && savedDraft.attendanceMode !== undefined ? { attendanceMode: savedDraft.attendanceMode } : {}),
              ...(!isLockedKey('midcheck_enabled') && savedDraft.hasMidcheck !== undefined ? { hasMidcheck: Boolean(savedDraft.hasMidcheck) } : {}),
              ...(savedDraft.description !== undefined ? { description: savedDraft.description } : {}),
              ...(savedDraft.bannerUrl !== undefined ? { bannerUrl: savedDraft.bannerUrl } : {}),
            }
          : baseState;

        setTitle(merged.title);
        setCategoryId(merged.categoryId);
        setDrlPoints(merged.drlPoints);
        setMaxSeats(merged.maxSeats);
        setTargetAudience(merged.targetAudience);
        setStartTimeInput(merged.startTimeInput);
        setEndTimeInput(merged.endTimeInput);
        setDeadlineInput(merged.deadlineInput);
        setDescription(merged.description);
        setBannerUrl(merged.bannerUrl);
        setLocationIdChoice(merged.locationIdChoice);
        setCustomLocationName(merged.customLocationName);
        setLat(merged.lat);
        setLng(merged.lng);
        setRadius(merged.radius);
        setAttendanceMode(merged.attendanceMode);
        setHasMidcheck(merged.hasMidcheck);
        if (savedDraft) setDraftRestored(true);

        const serverAgenda =
          Array.isArray(ev.agendas) && ev.agendas.length > 0
            ? ev.agendas.map((a) =>
                createAgendaRow({
                  time_slot: a.time_slot || '',
                  title: a.title || '',
                  description: a.description || '',
                })
              )
            : [createAgendaRow()];
        const initialAgenda =
          Array.isArray(savedDraft?.agenda) && savedDraft.agenda.length > 0
            ? savedDraft.agenda.map((a) => createAgendaRow(a))
            : serverAgenda;
        setAgenda(initialAgenda);
        initialSnapshotRef.current = serializeEventFormSnapshot({
          ...baseState,
          agenda: serverAgenda,
        });
      } else {
        const defaultCatId = catList[0] ? String(catList[0].id) : '';
        const defaultDrl = catList[0] ? String(catList[0].min_drl ?? 5) : '10';
        const defaultLocId = locList[0] ? String(locList[0].id) : 'custom';
        const defaultLat = locList[0] ? String(locList[0].latitude) : '20.980833';
        const defaultLng = locList[0] ? String(locList[0].longitude) : '105.795833';
        const defaultRadius = locList[0] ? String(locList[0].default_radius) : '50';
        const blankAgenda = [createAgendaRow()];
        const baseCreateState = {
          title: '',
          categoryId: defaultCatId,
          drlPoints: defaultDrl,
          maxSeats: '120',
          targetAudience: '',
          startTimeInput: '',
          endTimeInput: '',
          deadlineInput: '',
          locationIdChoice: defaultLocId,
          customLocationName: '',
          lat: defaultLat,
          lng: defaultLng,
          radius: defaultRadius,
          attendanceMode: 'kiosk_qr',
          hasMidcheck: false,
          description: '',
          bannerUrl: '',
          agenda: blankAgenda,
        };

        if (savedDraft) {
          setTitle(savedDraft.title || '');
          setCategoryId(savedDraft.categoryId || defaultCatId);
          setDrlPoints(savedDraft.drlPoints || defaultDrl);
          setMaxSeats(savedDraft.maxSeats || '120');
          setTargetAudience(savedDraft.targetAudience || '');
          setStartTimeInput(savedDraft.startTimeInput || '');
          setEndTimeInput(savedDraft.endTimeInput || '');
          setDeadlineInput(savedDraft.deadlineInput || '');
          setLocationIdChoice(savedDraft.locationIdChoice || defaultLocId);
          setCustomLocationName(savedDraft.customLocationName || '');
          setLat(savedDraft.lat || defaultLat);
          setLng(savedDraft.lng || defaultLng);
          setRadius(savedDraft.radius || defaultRadius);
          setDescription(savedDraft.description || '');
          setBannerUrl(savedDraft.bannerUrl || '');
          setAttendanceMode(savedDraft.attendanceMode || 'kiosk_qr');
          setHasMidcheck(Boolean(savedDraft.hasMidcheck));
          setAgenda(
            Array.isArray(savedDraft.agenda) && savedDraft.agenda.length > 0
              ? savedDraft.agenda.map((a) => createAgendaRow(a))
              : blankAgenda
          );
          setDraftRestored(true);
        } else {
          setTitle(baseCreateState.title);
          setMaxSeats(baseCreateState.maxSeats);
          setTargetAudience(baseCreateState.targetAudience);
          setStartTimeInput(baseCreateState.startTimeInput);
          setEndTimeInput(baseCreateState.endTimeInput);
          setDeadlineInput(baseCreateState.deadlineInput);
          setCustomLocationName(baseCreateState.customLocationName);
          setDescription(baseCreateState.description);
          setBannerUrl(baseCreateState.bannerUrl);
          setAttendanceMode(baseCreateState.attendanceMode);
          setHasMidcheck(baseCreateState.hasMidcheck);
          setAgenda(blankAgenda);
          setCategoryId(defaultCatId);
          setDrlPoints(defaultDrl);
          setLocationIdChoice(defaultLocId);
          setLat(defaultLat);
          setLng(defaultLng);
          setRadius(defaultRadius);
        }
        setShowMapPicker(false);
        setFormErrors([]);
        initialSnapshotRef.current = serializeEventFormSnapshot(baseCreateState);
      }
    } catch (err) {
      if (isAbortError(err) || reqSeqRef.current !== reqId) return;
      const msg = err.message || 'Không thể tải dữ liệu biểu mẫu sự kiện.';
      setLoadError(msg);
      toast.error(msg);
    } finally {
      if (reqSeqRef.current === reqId) {
        setLoadingInit(false);
      }
      if (loadAbortRef.current === controller) {
        loadAbortRef.current = null;
      }
    }
  }, [editId, isEditMode, draftKey, toast]);

  const isFieldLocked = useCallback(
    (field) => isLockedEvent || lockedFields.includes(field),
    [isLockedEvent, lockedFields]
  );

  const currentSnapshot = serializeEventFormSnapshot({
    title,
    categoryId,
    drlPoints,
    maxSeats,
    targetAudience,
    startTimeInput,
    endTimeInput,
    deadlineInput,
    locationIdChoice,
    customLocationName,
    lat,
    lng,
    radius,
    attendanceMode,
    hasMidcheck,
    description,
    bannerUrl,
    agenda,
  });

  // Auto-save draft to sessionStorage ONLY when form is dirty (never overwrite server data just by opening Edit)
  const isDirty =
    !loadingInit &&
    !isLockedEvent &&
    Boolean(initialSnapshotRef.current) &&
    currentSnapshot !== initialSnapshotRef.current;

  useEffect(() => {
    if (loadingInit || isLockedEvent || !isDirty) return;
    try {
      sessionStorage.setItem(draftKey, currentSnapshot);
    } catch {
      // ignore storage errors
    }
  }, [loadingInit, isLockedEvent, isDirty, draftKey, currentSnapshot]);

  useEffect(() => {
    if (!isDirty) return undefined;
    const handleBeforeUnload = (e) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [isDirty]);

  useEffect(() => {
    document.title = isEditMode ? 'Chỉnh sửa sự kiện BTC — KMA Hub' : 'Tạo sự kiện mới BTC — KMA Hub';
    loadFormData();
    return () => {
      if (loadAbortRef.current) {
        loadAbortRef.current.abort();
        loadAbortRef.current = null;
      }
    };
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

  const showValidationErrors = (errors) => {
    setFormErrors(errors);
    window.requestAnimationFrame(() => {
      formErrorRef.current?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  };

  const handlePublish = async (e) => {
    e.preventDefault();
    if (submitting) return;
    setFormErrors([]);
    if (isLockedEvent) {
      showValidationErrors(['Sự kiện đang bị Quản trị viên tạm khóa kiểm duyệt, không thể chỉnh sửa.']);
      return;
    }

    const errors = [];
    if (categories.length === 0) {
      errors.push('Hệ thống chưa có danh mục sự kiện nào đang hoạt động. Vui lòng liên hệ Quản trị viên cấu hình danh mục trước.');
    }
    if (!title.trim()) {
      errors.push('Vui lòng nhập tên sự kiện.');
    }

    let startDate = null;
    let endDate = null;
    if (!startTimeInput || !endTimeInput) {
      errors.push('Vui lòng chọn đầy đủ thời gian bắt đầu và thời gian kết thúc.');
    } else {
      startDate = new Date(normalizeVietnamIso(`${startTimeInput}:00`));
      endDate = new Date(normalizeVietnamIso(`${endTimeInput}:00`));
      if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime()) || endDate <= startDate) {
        errors.push('Thời gian kết thúc phải sau thời gian bắt đầu.');
      } else {
        const durMin = (endDate.getTime() - startDate.getTime()) / 60000;
        const minDur = hasMidcheck ? 30 : 15;
        if (durMin < minDur) {
          errors.push(`Thời lượng sự kiện phải tối thiểu ${minDur} phút.`);
        } else if (durMin > 72 * 60) {
          errors.push('Thời lượng sự kiện không được vượt quá 72 giờ (3 ngày).');
        }
        if (!isEditMode && endDate.getTime() <= Date.now()) {
          errors.push('Không thể tạo mới sự kiện đã kết thúc trong quá khứ.');
        }
      }
    }
    if (deadlineInput && startDate && !Number.isNaN(startDate.getTime())) {
      const deadlineDate = new Date(normalizeVietnamIso(`${deadlineInput}:00`));
      if (!Number.isNaN(deadlineDate.getTime()) && deadlineDate > startDate) {
        errors.push('Hạn chót đăng ký không được muộn hơn thời gian bắt đầu sự kiện.');
      }
    }

    const isCustom = locationIdChoice === 'custom';
    const selectedLoc = isCustom ? null : locations.find((l) => String(l.id) === locationIdChoice);
    const locName = isCustom ? customLocationName.trim() : selectedLoc?.name || '';
    if (!locName) {
      errors.push('Vui lòng chọn hoặc nhập tên địa điểm tổ chức.');
    }

    const parsedLat = Number(lat);
    const parsedLng = Number(lng);
    if (!Number.isFinite(parsedLat) || parsedLat < -90 || parsedLat > 90) {
      errors.push('Vĩ độ không hợp lệ (phải nằm trong khoảng -90 đến 90).');
    }
    if (!Number.isFinite(parsedLng) || parsedLng < -180 || parsedLng > 180) {
      errors.push('Kinh độ không hợp lệ (phải nằm trong khoảng -180 đến 180).');
    }

    const parsedRadius = parseInt(radius, 10);
    if (!Number.isFinite(parsedRadius) || parsedRadius < 15 || parsedRadius > 500) {
      errors.push('Bán kính GPS phải từ 15 đến 500 mét.');
    }

    const parsedDrl = parseInt(drlPoints, 10);
    const selectedCat = categories.find((c) => String(c.id) === String(categoryId));
    const minDrl = selectedCat?.min_drl ?? 0;
    const maxDrl = selectedCat?.max_drl ?? 25;
    if (!Number.isFinite(parsedDrl) || parsedDrl < minDrl || parsedDrl > maxDrl) {
      errors.push(`Điểm rèn luyện phải nằm trong khung ${minDrl} đến ${maxDrl} ĐRL của danh mục đã chọn.`);
    }

    const parsedSeats = parseInt(maxSeats, 10);
    if (!Number.isFinite(parsedSeats) || parsedSeats < 1 || parsedSeats > 5000) {
      errors.push('Số lượng chỗ tối đa phải từ 1 đến 5.000.');
    } else if (isEditMode && currentSeats > 0 && parsedSeats < currentSeats) {
      errors.push(`Số lượng chỗ tối đa không thể nhỏ hơn số sinh viên đã đăng ký (${currentSeats}).`);
    }

    if (errors.length > 0) {
      showValidationErrors(errors);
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
      clearEventDraft(draftKey);
      broadcastEventsChanged();
      navigate('/btc/events');
    } catch (err) {
      const msg = err.message || 'Không thể lưu sự kiện.';
      showValidationErrors([msg]);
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

  if (loadError) {
    return (
      <div style={{ maxWidth: 920 }}>
        <div style={{ marginBottom: 12 }}>
          <Link to="/btc/events" className="action-link" style={{ fontSize: 13 }}>
            ← Quay lại danh sách sự kiện
          </Link>
        </div>
        <LoadErrorState
          variant="card"
          title={isEditMode ? 'Không tải được thông tin sự kiện' : 'Không tải được danh mục biểu mẫu'}
          message={loadError}
          onRetry={loadFormData}
        />
      </div>
    );
  }

  const handleBackToEvents = async (e) => {
    if (!isDirty) {
      clearEventDraft(draftKey);
      return;
    }
    e.preventDefault();
    const ok = await confirm({
      title: 'Rời khỏi biểu mẫu sự kiện?',
      message:
        'Bạn có thay đổi chưa lưu. Nếu rời khỏi trang, bản nháp chưa lưu sẽ bị hủy — bạn có muốn quay lại danh sách sự kiện?',
      confirmText: 'Quay lại danh sách',
      cancelText: 'Ở lại chỉnh sửa',
      danger: true,
    });
    if (ok) {
      clearEventDraft(draftKey);
      navigate('/btc/events');
    }
  };

  const liveTimeSummary = (() => {
    if (!startTimeInput || !endTimeInput) return null;
    const s = new Date(normalizeVietnamIso(`${startTimeInput}:00`));
    const e = new Date(normalizeVietnamIso(`${endTimeInput}:00`));
    if (Number.isNaN(s.getTime()) || Number.isNaN(e.getTime())) return null;
    const durMin = Math.round((e.getTime() - s.getTime()) / 60000);
    const warnings = [];
    if (durMin > 12 * 60 && durMin <= 72 * 60) {
      warnings.push(`Sự kiện kéo dài ${(durMin / 60).toFixed(1)} giờ (> 12 giờ) — hãy kiểm tra kỹ ngày kết thúc.`);
    }
    if (!isEditMode && s.getTime() < Date.now() && e.getTime() > Date.now()) {
      warnings.push('Giờ bắt đầu nằm trong quá khứ — sự kiện sẽ chuyển sang "Đang diễn ra" ngay khi công khai.');
    }
    return {
      text: `${formatDatetimeLocalVN(startTimeInput)} → ${formatDatetimeLocalVN(endTimeInput)}`,
      durMin,
      warnings,
    };
  })();

  return (
    <div style={{ maxWidth: 920 }}>
      <div style={{ marginBottom: 16 }}>
        <Link
          to="/btc/events"
          className="action-link"
          style={{ fontSize: 13 }}
          onClick={handleBackToEvents}
        >
          ← Quay lại danh sách sự kiện
        </Link>
        <h1 style={{ fontSize: 26, fontWeight: 800, color: 'var(--color-text-primary)', marginTop: 8, marginBottom: 0 }}>
          {isEditMode ? 'Chỉnh sửa sự kiện' : 'Tạo sự kiện mới'}
        </h1>
      </div>

      {categories.length === 0 && (
        <div
          className="notice"
          role="alert"
          style={{
            marginBottom: 18,
            borderColor: '#FECACA',
            background: 'var(--color-error-bg)',
          }}
        >
          <div className="notice-title" style={{ color: 'var(--color-error)' }}>
            Chưa có danh mục sự kiện khả dụng
          </div>
          <p style={{ margin: 0 }}>
            Hệ thống hiện chưa có danh mục sự kiện nào đang hoạt động. Vui lòng liên hệ Quản trị viên tạo ít nhất 1 danh
            mục trong mục Hệ thống trước khi tạo sự kiện mới.
          </p>
        </div>
      )}

      {isEditMode && editId && (
        <BtcEventContextBar
          eventId={editId}
          eventTitle={title}
          activeTab="edit"
          showKiosk={
            attendanceMode !== 'gps_only' &&
            !isLockedEvent &&
            eventStatus !== 'ended' &&
            eventStatus !== 'cancelled'
          }
          canEdit={!isLockedEvent}
        />
      )}

      {isLockedEvent && (
        <div
          className="notice"
          style={{
            marginBottom: 20,
            borderColor: '#FECACA',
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

      {!isLockedEvent && lockedFields.length > 0 && (
        <div
          className="notice"
          style={{
            marginBottom: 18,
            borderColor: '#FDE68A',
            background: 'var(--color-warning-bg)',
          }}
        >
          <div className="notice-title" style={{ color: 'var(--color-warning)' }}>
            Một số trường thông tin đang được khóa để bảo toàn dữ liệu điểm danh
          </div>
          <p style={{ marginBottom: 0 }}>
            Sự kiện đã bước vào khung giờ diễn ra hoặc đã phát sinh lượt điểm danh nên các mục sau không thể thay đổi:{' '}
            <strong>
              {lockedFields
                .map((f) => LOCKED_FIELD_LABELS[f] || f)
                .filter((v, idx, arr) => arr.indexOf(v) === idx)
                .join(', ')}
            </strong>
            . Bạn vẫn có thể cập nhật mô tả, ảnh bìa, số lượng chỗ (tăng thêm) và lịch trình.
          </p>
        </div>
      )}

      {draftRestored && !isLockedEvent && (
        <div
          className="notice"
          style={{
            marginBottom: 16,
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 12,
            flexWrap: 'wrap',
          }}
        >
          <div style={{ fontSize: 13 }}>
            Đã tự động khôi phục bản nháp chưa lưu từ phiên làm việc trước.
          </div>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={() => {
              clearEventDraft(draftKey);
              setDraftRestored(false);
              loadFormData();
            }}
          >
            Hủy bản nháp
          </button>
        </div>
      )}

      {formErrors.length > 0 && (
        <div
          ref={formErrorRef}
          className="kma-inline-error"
          role="alert"
          style={{ marginBottom: 16, scrollMarginTop: 84 }}
        >
          {formErrors.length === 1 ? (
            formErrors[0]
          ) : (
            <div>
              <div style={{ fontWeight: 700, marginBottom: 6 }}>
                Vui lòng kiểm tra lại các thông tin sau ({formErrors.length} mục):
              </div>
              <ul style={{ margin: 0, paddingLeft: 18, listStyle: 'disc', display: 'flex', flexDirection: 'column', gap: 3 }}>
                {formErrors.map((errMsg) => (
                  <li key={errMsg}>{errMsg}</li>
                ))}
              </ul>
            </div>
          )}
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
                disabled={isFieldLocked('title')}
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
                const drlDisabled =
                  !selectedCat || isFieldLocked('drl_points') || (isEditMode && hasAttendanceActivity);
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
                        disabled={isFieldLocked('category_id') || (isEditMode && hasAttendanceActivity)}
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
                              : `(+${c.min_drl}–${c.max_drl} ĐRL)`}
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
                  min={isEditMode && currentSeats > 0 ? currentSeats : 1}
                  max={5000}
                  className="form-input"
                  value={maxSeats}
                  onChange={(e) => setMaxSeats(e.target.value)}
                  disabled={isFieldLocked('max_seats')}
                  required
                />
                {isEditMode && currentSeats > 0 && (
                  <div className="form-hint">Đã có {currentSeats} sinh viên đăng ký (tối thiểu {currentSeats}).</div>
                )}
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
                  disabled={isLockedEvent}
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
                  disabled={isFieldLocked('start_time')}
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
                  min={startTimeInput || undefined}
                  value={endTimeInput}
                  onChange={(e) => setEndTimeInput(e.target.value)}
                  disabled={isFieldLocked('end_time')}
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
                  max={startTimeInput || undefined}
                  value={deadlineInput}
                  onChange={(e) => setDeadlineInput(e.target.value)}
                  disabled={isFieldLocked('registration_deadline')}
                />
              </div>
            </div>

            {liveTimeSummary && (
              <div
                style={{
                  marginTop: -6,
                  marginBottom: 16,
                  padding: '8px 12px',
                  borderRadius: 8,
                  background: liveTimeSummary.warnings.length > 0 ? 'var(--color-warning-bg)' : 'var(--color-bg-subtle, #F8FAFC)',
                  border: `1px solid ${liveTimeSummary.warnings.length > 0 ? '#FDE68A' : 'var(--color-border)'}`,
                  fontSize: 12.5,
                  color: 'var(--color-text-secondary)',
                }}
              >
                <div>
                  <strong>Lịch diễn ra (VN):</strong> {liveTimeSummary.text}
                  {liveTimeSummary.durMin > 0 && (
                    <span>
                      {' '}
                      (
                      {liveTimeSummary.durMin >= 60
                        ? `${Math.floor(liveTimeSummary.durMin / 60)} giờ ${liveTimeSummary.durMin % 60 ? `${liveTimeSummary.durMin % 60} phút` : ''}`.trim()
                        : `${liveTimeSummary.durMin} phút`}
                      )
                    </span>
                  )}
                </div>
                {liveTimeSummary.warnings.map((w) => (
                  <div key={w} style={{ color: 'var(--color-warning)', fontWeight: 600, marginTop: 4 }}>
                    {w}
                  </div>
                ))}
              </div>
            )}

            <div className="form-group">
              <label className="form-label">Ảnh bìa sự kiện (Tùy chọn, JPG/PNG/WEBP ≤ 5MB)</label>
              <div style={{ display: 'flex', gap: 14, alignItems: 'center', flexWrap: 'wrap' }}>
                <label
                  className="btn btn-outline btn-sm"
                  style={{
                    cursor: isLockedEvent || uploadingBanner || submitting ? 'not-allowed' : 'pointer',
                    opacity: isLockedEvent || uploadingBanner || submitting ? 0.6 : 1,
                  }}
                >
                  {uploadingBanner ? 'Đang tải ảnh...' : 'Chọn ảnh bìa'}
                  <input
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    style={{ display: 'none' }}
                    disabled={isLockedEvent || uploadingBanner || submitting}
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
                      disabled={isLockedEvent || uploadingBanner || submitting}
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
                disabled={isLockedEvent}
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
                  disabled={
                    isFieldLocked('location_id') ||
                    isFieldLocked('location_name') ||
                    isFieldLocked('latitude') ||
                    isFieldLocked('longitude')
                  }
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
                  disabled={isFieldLocked('radius_meters')}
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
                  disabled={isFieldLocked('location_name')}
                  required
                />
              </div>
            )}

            <div className="form-group" style={{ marginBottom: 0 }}>
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 10,
                  flexWrap: 'wrap',
                  marginBottom: 8,
                }}
              >
                <label className="form-label" style={{ marginBottom: 0 }}>
                  Vị trí &amp; vùng phủ sóng điểm danh trên bản đồ
                </label>
                {locationIdChoice !== 'custom' && showMapPicker && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={isLockedEvent}
                    onClick={() => setShowMapPicker(false)}
                  >
                    Thu gọn bản đồ
                  </button>
                )}
              </div>
              {locationIdChoice === 'custom' || showMapPicker ? (
                <Suspense
                  fallback={
                    <div style={{ padding: 20, textAlign: 'center', color: 'var(--color-text-muted)' }}>
                      Đang tải bản đồ...
                    </div>
                  }
                >
                  <TrackAsiaMapPicker
                    lat={lat}
                    lng={lng}
                    radius={Number(radius) || 50}
                    height={280}
                    readOnly={isFieldLocked('latitude') || isFieldLocked('longitude')}
                    onChange={({ lat: nextLat, lng: nextLng }) => {
                      if (locationIdChoice !== 'custom') {
                        const prevPreset = locations.find((l) => String(l.id) === locationIdChoice);
                        if (prevPreset?.name) {
                          setCustomLocationName((prev) => (prev.trim() ? prev : prevPreset.name));
                        }
                        setLocationIdChoice('custom');
                      }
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
              ) : (
                (() => {
                  const presetLoc = locations.find((l) => String(l.id) === locationIdChoice);
                  return (
                    <div
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        gap: 12,
                        flexWrap: 'wrap',
                        padding: '12px 14px',
                        borderRadius: 'var(--radius-md)',
                        border: '1px solid var(--color-border)',
                        background: 'var(--color-bg-muted)',
                      }}
                    >
                      <div style={{ fontSize: 13, lineHeight: 1.55 }}>
                        <div style={{ fontWeight: 600, color: 'var(--color-text-primary)' }}>
                          {presetLoc?.name || 'Địa điểm đã cấu hình'}
                        </div>
                        <div style={{ color: 'var(--color-text-secondary)', fontSize: 12.5 }}>
                          Tọa độ GPS: <span style={{ fontFamily: 'monospace' }}>{lat}, {lng}</span> · Bán kính{' '}
                          <strong>{Number(radius) || 50}m</strong>
                        </div>
                      </div>
                      <button
                        type="button"
                        className="btn btn-outline btn-sm"
                        disabled={isFieldLocked('latitude') || isFieldLocked('longitude')}
                        onClick={() => setShowMapPicker(true)}
                      >
                        Mở bản đồ chỉnh tọa độ
                      </button>
                    </div>
                  );
                })()
              )}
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
                  disabled={isFieldLocked('attendance_mode')}
                >
                  <option value="kiosk_qr">
                    QR hội trường + GPS khuôn viên
                  </option>
                  <option value="gps_only">
                    Định vị GPS + Xác thực khuôn mặt (Ngoài trời)
                  </option>
                </select>
              </div>
              <div className="form-group" style={{ marginBottom: 0, display: 'flex', flexDirection: 'column', justifyContent: 'center' }}>
                <label className="form-label">Điểm danh giữa giờ</label>
                <label
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    fontSize: 13.5,
                    cursor: isFieldLocked('midcheck_enabled') ? 'not-allowed' : 'pointer',
                    opacity: isFieldLocked('midcheck_enabled') ? 0.65 : 1,
                  }}
                >
                  <input
                    type="checkbox"
                    checked={hasMidcheck}
                    onChange={(e) => setHasMidcheck(e.target.checked)}
                    disabled={isFieldLocked('midcheck_enabled')}
                    style={{ width: 16, height: 16, accentColor: 'var(--color-primary)' }}
                  />
                  <span>Bật lượt điểm danh giữa giờ</span>
                </label>
              </div>
            </div>
          </div>
        </div>

        <div className="card" style={{ marginBottom: 24 }}>
          <div className="card-header">
            <h3 style={{ fontSize: 16, margin: 0 }}>3. Lịch trình chi tiết</h3>
            <button
              type="button"
              className="btn btn-outline btn-sm"
              disabled={isLockedEvent}
              onClick={addAgendaRow}
            >
              + Thêm mốc thời gian
            </button>
          </div>
          <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
            {agenda.map((row) => (
              <div key={row.id} className="agenda-edit-row">
                <input
                  type="text"
                  className="form-input"
                  placeholder="08:00 - 08:30"
                  value={row.time_slot}
                  onChange={(e) => updateAgendaRow(row.id, 'time_slot', e.target.value)}
                  disabled={isLockedEvent}
                />
                <input
                  type="text"
                  className="form-input"
                  placeholder="Tiêu đề mốc lịch trình"
                  value={row.title}
                  onChange={(e) => updateAgendaRow(row.id, 'title', e.target.value)}
                  disabled={isLockedEvent}
                />
                <input
                  type="text"
                  className="form-input"
                  placeholder="Mô tả ngắn (tùy chọn)"
                  value={row.description}
                  onChange={(e) => updateAgendaRow(row.id, 'description', e.target.value)}
                  disabled={isLockedEvent}
                />
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  aria-label="Xóa mốc lịch trình"
                  disabled={isLockedEvent}
                  onClick={() => removeAgendaRow(row.id)}
                >
                  Xóa
                </button>
              </div>
            ))}
          </div>
        </div>

        <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 12 }}>
          <Link to="/btc/events" className="btn btn-ghost" onClick={handleBackToEvents}>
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
