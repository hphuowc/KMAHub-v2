/**
 * KMA Hub — Cấu hình trung tâm & Bộ quy tắc Thời gian thực (Real-time Engine)
 * File: src/core/config.js
 */
export const KMA_CONFIG = Object.freeze({
  APP_NAME: 'KMA Hub',
  API_BASE_URL:
    import.meta.env.VITE_API_BASE_URL ||
    (import.meta.env.DEV ? '/api' : 'http://127.0.0.1:8000/api'),
  FACE_MATCH_MIN_PERCENT: 55,
  FACE_MATCH_THRESHOLD_DISTANCE: 0.45,
  DEFAULT_GPS_RADIUS_METERS: 50,
  TIME_WINDOWS: Object.freeze({
    CHECKIN_BEFORE_START_MIN: 30,
    CHECKIN_AFTER_START_MIN: 30,
    CHECKOUT_BEFORE_END_MIN: 30,
    CHECKOUT_AFTER_END_MIN: 30,
    MAKEUP_AFTER_END_HOURS: 24,
  }),
  STORAGE_KEYS: Object.freeze({
    TOKEN: 'kma_access_token',
    USER_DB_ID: 'kma_user_db_id',
    USER_ID: 'kma_user_id',
    USER_NAME: 'kma_user_name',
    USER_ROLE: 'kma_user_role',
    USER_EMAIL: 'kma_user_email',
    USER_CLASS: 'kma_user_class',
    USER_COHORT: 'kma_user_cohort',
    USER_DEPT: 'kma_user_dept',
    USER_AVATAR: 'kma_user_avatar',
    USER_HAS_FACE: 'kma_user_has_face',
    USER_FACE_UPDATED_AT: 'kma_user_face_updated_at',
    USER_MUST_CHANGE_PW: 'kma_user_must_change_pw',
  }),
});

const MIN_MS = 60 * 1000;
const HOUR_MS = 60 * MIN_MS;
const NAIVE_ISO_RE = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/;

export function normalizeVietnamIso(val) {
  if (typeof val !== 'string') return val;
  const trimmed = val.trim();
  if (NAIVE_ISO_RE.test(trimmed)) {
    return `${trimmed.replace(' ', 'T')}+07:00`;
  }
  return trimmed;
}

function pad(n) {
  return String(n).padStart(2, '0');
}

function formatDateTime(d) {
  const dt = d instanceof Date ? d : new Date(normalizeVietnamIso(d));
  return `${pad(dt.getHours())}:${pad(dt.getMinutes())} • ${pad(dt.getDate())}/${pad(
    dt.getMonth() + 1
  )}/${dt.getFullYear()}`;
}

function formatClock(d) {
  const dt = d instanceof Date ? d : new Date(normalizeVietnamIso(d));
  return `${pad(dt.getHours())}:${pad(dt.getMinutes())}:${pad(dt.getSeconds())} — ${pad(
    dt.getDate()
  )}/${pad(dt.getMonth() + 1)}/${dt.getFullYear()}`;
}

function formatDuration(ms) {
  if (ms <= 0) return '0 phút';
  const totalMin = Math.ceil(ms / MIN_MS);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h > 0 && m > 0) return `${h} giờ ${m} phút`;
  if (h > 0) return `${h} giờ`;
  return `${m} phút`;
}

function toMs(val) {
  if (typeof val === 'number') return val;
  if (!val) return 0;
  const parsed = new Date(normalizeVietnamIso(val)).getTime();
  return Number.isNaN(parsed) ? 0 : parsed;
}

function evaluateAttendanceWindow(ev, nowMs, runtimeCfg = null) {
  const now = nowMs || Date.now();
  const startMs = toMs(ev?.start_time ?? ev?.startTime);
  const endMs = toMs(ev?.end_time ?? ev?.endTime);
  const ciBefore = Number(runtimeCfg?.checkin_window_before ?? KMA_CONFIG.TIME_WINDOWS.CHECKIN_BEFORE_START_MIN);
  const ciAfter = Number(runtimeCfg?.checkin_window_after ?? KMA_CONFIG.TIME_WINDOWS.CHECKIN_AFTER_START_MIN);
  const coBefore = Number(runtimeCfg?.checkout_window_before ?? KMA_CONFIG.TIME_WINDOWS.CHECKOUT_BEFORE_END_MIN);
  const coAfter = Number(runtimeCfg?.checkout_window_after ?? KMA_CONFIG.TIME_WINDOWS.CHECKOUT_AFTER_END_MIN);

  const checkinOpen = startMs - ciBefore * MIN_MS;
  const checkinClose = startMs + ciAfter * MIN_MS;
  const checkoutOpen = endMs - coBefore * MIN_MS;
  const checkoutClose = endMs + coAfter * MIN_MS;

  const manualPhase = ev?.manual_phase || null;
  const manualExpiresMs = toMs(ev?.manual_phase_expires_at);
  const manualActive =
    (manualPhase === 'CHECKIN' || manualPhase === 'MIDCHECK' || manualPhase === 'CHECKOUT') &&
    manualExpiresMs > 0 &&
    now <= manualExpiresMs;

  const inCheckin = (startMs > 0 && now >= checkinOpen && now <= checkinClose) || (manualActive && manualPhase === 'CHECKIN');
  const inMidcheck = Boolean(manualActive && manualPhase === 'MIDCHECK');
  const inCheckout = (endMs > 0 && now >= checkoutOpen && now <= checkoutClose) || (manualActive && manualPhase === 'CHECKOUT');

  const activePhase = manualActive
    ? manualPhase
    : inCheckin
    ? 'CHECKIN'
    : inCheckout
    ? 'CHECKOUT'
    : 'CLOSED';

  return {
    inCheckin,
    inMidcheck,
    inCheckout,
    manualActive,
    checkinOpen,
    checkinClose,
    checkoutOpen,
    checkoutClose,
    checkinRemainingMs: inCheckin ? Math.max(checkinClose - now, manualActive && manualPhase === 'CHECKIN' ? manualExpiresMs - now : 0) : 0,
    midcheckRemainingMs: inMidcheck ? Math.max(0, manualExpiresMs - now) : 0,
    checkoutRemainingMs: inCheckout ? Math.max(checkoutClose - now, manualActive && manualPhase === 'CHECKOUT' ? manualExpiresMs - now : 0) : 0,
    activePhase,
  };
}

function evaluateMakeupWindow(ev, nowMs, allowedHours = KMA_CONFIG.TIME_WINDOWS.MAKEUP_AFTER_END_HOURS) {
  const now = nowMs || Date.now();
  const endMs = toMs(ev?.end_time ?? ev?.endTime);
  if (!endMs) {
    return {
      allowed: false,
      code: 'INVALID_EVENT',
      deadline: 0,
      remainingMs: 0,
      message: 'Vui lòng chọn sự kiện hợp lệ.',
    };
  }
  const makeupDeadline = endMs + allowedHours * HOUR_MS;

  if (now <= endMs) {
    return {
      allowed: false,
      code: 'EVENT_NOT_ENDED',
      deadline: makeupDeadline,
      remainingMs: 0,
      message: 'Chưa đến thời gian điểm danh bù (Sự kiện chưa kết thúc).',
    };
  }

  if (now > makeupDeadline) {
    return {
      allowed: false,
      code: 'EXPIRED_WINDOW',
      deadline: makeupDeadline,
      remainingMs: 0,
      message: `Sự kiện đã quá hạn ${allowedHours} giờ cho phép gửi yêu cầu điểm danh bù.`,
    };
  }

  return {
    allowed: true,
    code: 'OPEN_WITHIN_WINDOW',
    deadline: makeupDeadline,
    remainingMs: makeupDeadline - now,
    message: `Còn ${formatDuration(makeupDeadline - now)} trong khung ${allowedHours} giờ sau kết thúc sự kiện.`,
  };
}

export const KmaTimeRules = {
  formatDateTime,
  formatClock,
  formatDuration,
  evaluateAttendanceWindow,
  evaluateMakeupWindow,
};
