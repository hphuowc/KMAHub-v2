/**
 * KMA Hub — Cấu hình trung tâm & Bộ quy tắc Thời gian thực (Real-time Engine)
 * File: src/core/config.js
 */
export const KMA_CONFIG = Object.freeze({
  APP_NAME: 'KMA Hub',
  API_BASE_URL: import.meta.env.VITE_API_BASE_URL || '/api',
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

const VN_PARTS_FORMATTER = new Intl.DateTimeFormat('en-GB', {
  timeZone: 'Asia/Ho_Chi_Minh',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  weekday: 'short',
  hour12: false,
});

export function normalizeVietnamIso(val) {
  if (typeof val !== 'string') return val;
  const trimmed = val.trim();
  if (NAIVE_ISO_RE.test(trimmed)) {
    return `${trimmed.replace(' ', 'T')}+07:00`;
  }
  return trimmed;
}

export function getVietnamDateParts(isoOrDate) {
  if (isoOrDate === null || isoOrDate === undefined || isoOrDate === '') return null;
  const dt =
    isoOrDate instanceof Date
      ? isoOrDate
      : new Date(typeof isoOrDate === 'string' ? normalizeVietnamIso(isoOrDate) : isoOrDate);
  if (Number.isNaN(dt.getTime())) return null;

  const raw = {};
  for (const part of VN_PARTS_FORMATTER.formatToParts(dt)) {
    if (part.type !== 'literal') {
      raw[part.type] = part.value;
    }
  }
  const hourStr = raw.hour === '24' ? '00' : raw.hour || '00';
  const minuteStr = raw.minute || '00';
  const secondStr = raw.second || '00';
  const dayStr = raw.day || '01';
  const monthStr = raw.month || '01';
  const yearStr = raw.year || '0000';

  return {
    year: Number(yearStr),
    month: Number(monthStr),
    day: Number(dayStr),
    hour: Number(hourStr),
    minute: Number(minuteStr),
    second: Number(secondStr),
    yearStr,
    monthStr,
    dayStr,
    hourStr,
    minuteStr,
    secondStr,
    weekday: raw.weekday || '',
  };
}

function formatClock(d) {
  const p = getVietnamDateParts(d);
  if (!p) return '—';
  return `${p.hourStr}:${p.minuteStr}:${p.secondStr} — ${p.dayStr}/${p.monthStr}/${p.yearStr}`;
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
  let checkinClose = startMs + ciAfter * MIN_MS;
  let checkoutOpen = endMs - coBefore * MIN_MS;
  const checkoutClose = endMs + coAfter * MIN_MS;

  // Prevent CHECKIN / CHECKOUT overlap for short events by splitting at midpoint (aligned with backend time_engine.py)
  let windowsSplit = false;
  if (startMs > 0 && endMs > startMs && checkinClose > checkoutOpen) {
    const midpoint = startMs + (endMs - startMs) / 2;
    checkinClose = Math.min(checkinClose, midpoint);
    checkoutOpen = Math.max(checkoutOpen, midpoint);
    windowsSplit = true;
  }

  const manualPhase = ev?.manual_phase || null;
  const manualExpiresMs = toMs(ev?.manual_phase_expires_at);
  const manualActive =
    (manualPhase === 'CHECKIN' || manualPhase === 'MIDCHECK' || manualPhase === 'CHECKOUT') &&
    manualExpiresMs > 0 &&
    now <= manualExpiresMs;

  let inCheckin = false;
  let inMidcheck = false;
  let inCheckout = false;
  let activePhase = 'CLOSED';

  if (manualActive) {
    inCheckin = manualPhase === 'CHECKIN';
    inMidcheck = manualPhase === 'MIDCHECK';
    inCheckout = manualPhase === 'CHECKOUT';
    activePhase = manualPhase;
  } else {
    inCheckin =
      startMs > 0 &&
      (windowsSplit
        ? now >= checkinOpen && now < checkinClose
        : now >= checkinOpen && now <= checkinClose);
    inMidcheck = false;
    inCheckout = endMs > 0 && now >= checkoutOpen && now <= checkoutClose;
    activePhase = inCheckin ? 'CHECKIN' : inCheckout ? 'CHECKOUT' : 'CLOSED';
  }

  return {
    inCheckin,
    inMidcheck,
    inCheckout,
    manualActive,
    checkinOpen,
    checkinClose,
    checkoutOpen,
    checkoutClose,
    checkinRemainingMs: inCheckin
      ? Math.max(0, manualActive ? manualExpiresMs - now : checkinClose - now)
      : 0,
    midcheckRemainingMs: inMidcheck ? Math.max(0, manualExpiresMs - now) : 0,
    checkoutRemainingMs: inCheckout
      ? Math.max(0, manualActive ? manualExpiresMs - now : checkoutClose - now)
      : 0,
    activePhase,
  };
}

function evaluateMakeupWindow(
  ev,
  nowMs,
  allowedHours = KMA_CONFIG.TIME_WINDOWS.MAKEUP_AFTER_END_HOURS,
  checkoutAfterMin = KMA_CONFIG.TIME_WINDOWS.CHECKOUT_AFTER_END_MIN
) {
  const now = nowMs || Date.now();
  const endMs = toMs(ev?.end_time ?? ev?.endTime);
  if (!endMs) {
    const msg = 'Vui lòng chọn sự kiện hợp lệ.';
    return {
      allowed: false,
      code: 'INVALID_EVENT',
      deadline: 0,
      opensAt: null,
      remainingMs: 0,
      message: msg,
      reason: msg,
    };
  }
  const safeAllowedHours = Number.isFinite(Number(allowedHours))
    ? Math.max(0, Number(allowedHours))
    : KMA_CONFIG.TIME_WINDOWS.MAKEUP_AFTER_END_HOURS;
  const safeCheckoutAfterMin = Number.isFinite(Number(checkoutAfterMin))
    ? Math.max(0, Number(checkoutAfterMin))
    : KMA_CONFIG.TIME_WINDOWS.CHECKOUT_AFTER_END_MIN;
  const checkoutCloseMs = endMs + safeCheckoutAfterMin * MIN_MS;
  const makeupDeadline = endMs + safeAllowedHours * HOUR_MS;

  if (now <= endMs) {
    const msg = 'Chưa đến thời gian điểm danh bù (Sự kiện chưa kết thúc).';
    return {
      allowed: false,
      code: 'EVENT_NOT_ENDED',
      deadline: makeupDeadline,
      opensAt: new Date(checkoutCloseMs),
      remainingMs: 0,
      message: msg,
      reason: msg,
    };
  }

  if (now > makeupDeadline) {
    const msg = `Sự kiện đã quá hạn ${safeAllowedHours} giờ cho phép gửi yêu cầu điểm danh bù.`;
    return {
      allowed: false,
      code: 'EXPIRED_WINDOW',
      deadline: makeupDeadline,
      opensAt: new Date(checkoutCloseMs),
      remainingMs: 0,
      message: msg,
      reason: msg,
    };
  }

  if (now > endMs && now <= checkoutCloseMs) {
    const p = getVietnamDateParts(checkoutCloseMs);
    const opensAtLabel = p ? `${p.hourStr}:${p.minuteStr} ngày ${p.dayStr}/${p.monthStr}/${p.yearStr}` : '';
    const waitLabel = formatDuration(checkoutCloseMs - now);
    const msg = opensAtLabel
      ? `Đang trong thời gian Check-out trực tiếp (còn ${waitLabel}). Vui lòng điểm danh trực tiếp; cổng gửi đơn điểm danh bù sẽ mở lúc ${opensAtLabel}.`
      : `Đang trong thời gian Check-out trực tiếp (còn ${waitLabel}). Vui lòng điểm danh trực tiếp hoặc chờ sau khi đóng cửa sổ Check-out.`;
    return {
      allowed: false,
      code: 'CHECKOUT_WINDOW_ACTIVE',
      deadline: makeupDeadline,
      opensAt: new Date(checkoutCloseMs),
      remainingMs: 0,
      message: msg,
      reason: msg,
    };
  }

  const msg = `Còn ${formatDuration(makeupDeadline - now)} trong khung ${safeAllowedHours} giờ sau kết thúc sự kiện.`;
  return {
    allowed: true,
    code: 'OPEN_WITHIN_WINDOW',
    deadline: makeupDeadline,
    opensAt: new Date(checkoutCloseMs),
    remainingMs: makeupDeadline - now,
    message: msg,
    reason: msg,
  };
}

export const KmaTimeRules = {
  formatClock,
  evaluateAttendanceWindow,
  evaluateMakeupWindow,
};
