/**
 * KMA Hub — Shared List & Domain Utilities (Pagination, Cohort, Vietnamese Sort, Event Helpers, Cross-tab Sync)
 * File: src/core/listUtils.js
 */
import { normalizeVietnamIso } from './config.js';

export const PAGE_SIZE_OPTIONS = [10, 20, 50, 100, 200, 500, 1000];

export const DEFAULT_PAGE_SIZE = 10;

const EVENTS_SYNC_KEY = 'kma_events_sync_ts';

const COHORT_PREFIX_RE = /^([A-Z]{2,3}\d{2})/i;

/**
 * Extracts student cohort (e.g. "CT09", "AT18", "DT06") from item.cohort,
 * student_code / student_id, class_name, or id prefix.
 */
export function extractCohort(item) {
  if (!item) return '';
  if (typeof item === 'string') {
    const match = item.trim().match(COHORT_PREFIX_RE);
    return match ? match[1].toUpperCase() : '';
  }
  const direct = String(item?.cohort || '').trim();
  if (direct) return direct;

  const candidates = [
    item?.student_code,
    item?.studentCode,
    item?.student_id,
    item?.studentId,
    item?.class_name,
    item?.className,
    item?.classCode,
    item?.id,
  ];
  for (const raw of candidates) {
    const text = String(raw || '').trim();
    if (!text) continue;
    const match = text.match(COHORT_PREFIX_RE);
    if (match) return match[1].toUpperCase();
  }
  return '';
}

const VI_BASE_COLLATOR = new Intl.Collator('vi', { sensitivity: 'base' });
const VI_NUMERIC_COLLATOR = new Intl.Collator('vi', { numeric: true, sensitivity: 'base' });

/**
 * Compares Vietnamese personal names by given name (last space-separated word) first,
 * then full name as tie-breaker using cached Vietnamese locale collators.
 */
export function compareVietnameseNames(a, b) {
  const fullA = String(a || '').trim();
  const fullB = String(b || '').trim();
  const partsA = fullA ? fullA.split(/\s+/) : [];
  const partsB = fullB ? fullB.split(/\s+/) : [];
  const givenA = partsA.length > 0 ? partsA[partsA.length - 1] : '';
  const givenB = partsB.length > 0 ? partsB[partsB.length - 1] : '';

  const givenCmp = VI_BASE_COLLATOR.compare(givenA, givenB);
  if (givenCmp !== 0) return givenCmp;
  return VI_NUMERIC_COLLATOR.compare(fullA, fullB);
}

/**
 * Replaces legacy bullet separators ("•") with clean pipe separators (" | ").
 */
export function formatMetaSeparator(text) {
  if (text === null || text === undefined) return '';
  return String(text).replace(/\s*•\s*/g, ' | ');
}

function readEventsSyncTs() {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      const raw = Number(window.localStorage.getItem(EVENTS_SYNC_KEY) || 0);
      return Number.isFinite(raw) ? raw : 0;
    }
  } catch {
    // Ignore storage access errors
  }
  return 0;
}

/**
 * Broadcasts to other browser tabs/windows that event data has changed.
 */
export function broadcastEventsChanged() {
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(EVENTS_SYNC_KEY, String(Date.now()));
    }
  } catch {
    // Ignore storage quota or private-mode errors
  }
}

/**
 * Subscribes to cross-tab event updates (storage event, plus focus/visibilitychange
 * only when EVENTS_SYNC_KEY timestamp actually increased) with a lightweight 500ms debounce.
 * Returns an unsubscribe cleanup function.
 */
export function subscribeEventsChanged(callback) {
  if (typeof window === 'undefined' || typeof callback !== 'function') {
    return () => {};
  }

  let timerId = null;
  let lastSeenTs = readEventsSyncTs();

  const scheduleRefresh = () => {
    if (timerId) {
      clearTimeout(timerId);
    }
    timerId = setTimeout(() => {
      timerId = null;
      callback();
    }, 500);
  };

  const syncIfChanged = () => {
    const currentTs = readEventsSyncTs();
    if (currentTs > lastSeenTs) {
      lastSeenTs = currentTs;
      scheduleRefresh();
    }
  };

  const handleStorage = (e) => {
    if (e.key === EVENTS_SYNC_KEY) {
      const nextTs = Number(e.newValue || 0);
      if (Number.isFinite(nextTs) && nextTs > lastSeenTs) {
        lastSeenTs = nextTs;
      } else {
        lastSeenTs = Date.now();
      }
      scheduleRefresh();
    }
  };

  const handleFocus = () => {
    syncIfChanged();
  };

  const handleVisibility = () => {
    if (typeof document !== 'undefined' && !document.hidden) {
      syncIfChanged();
    }
  };

  window.addEventListener('storage', handleStorage);
  window.addEventListener('focus', handleFocus);
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', handleVisibility);
  }

  return () => {
    if (timerId) clearTimeout(timerId);
    window.removeEventListener('storage', handleStorage);
    window.removeEventListener('focus', handleFocus);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleVisibility);
    }
  };
}

const VALID_MANUAL_PHASES = new Set(['CHECKIN', 'MIDCHECK', 'CHECKOUT']);

/**
 * Returns true if BTC's 1-click manual attendance phase is currently active and unexpired.
 * Mirrors backend time_engine.py & config.js (requires valid phase AND unexpired timestamp).
 */
export function isManualPhaseActive(ev) {
  if (!ev?.manual_phase || !VALID_MANUAL_PHASES.has(ev.manual_phase)) return false;
  if (!ev.manual_phase_expires_at) return false;
  const exp = new Date(normalizeVietnamIso(ev.manual_phase_expires_at)).getTime();
  return !Number.isNaN(exp) && exp > Date.now();
}

/**
 * Evaluates whether a student can cancel their event registration.
 * Mirrors backend rule: cannot cancel ongoing, ended, or cancelled events, or after registration closes
 * (except when `hasConflict` is true and the event is still upcoming, per BIZ-05).
 */
export function canCancelRegistration(ev, { hasConflict = false } = {}) {
  if (!ev) return false;
  if (ev.is_registered === false) return false;
  if (ev.status === 'ongoing' || ev.status === 'ended' || ev.status === 'cancelled') return false;
  if (ev.moderation_status === 'locked') return false;
  if (ev.registration_deadline) {
    const dl = new Date(normalizeVietnamIso(ev.registration_deadline)).getTime();
    if (!Number.isNaN(dl) && Date.now() > dl && !hasConflict) return false;
  } else if (!ev.registration_open && !hasConflict) {
    return false;
  }
  return true;
}

function parseEventTimestampMs(iso) {
  if (!iso) return null;
  const ms = new Date(normalizeVietnamIso(iso)).getTime();
  return Number.isNaN(ms) ? null : ms;
}

/**
 * Finds the first active event in `registeredEvents` whose time window strictly overlaps
 * `targetEvent` (`otherStart < targetEnd && otherEnd > targetStart`), excluding `targetEvent` itself.
 * Does not skip already-registered targets (used to detect overlaps among registered events).
 */
export function findConflictingPeerEvent(targetEvent, registeredEvents) {
  if (!targetEvent?.start_time || !targetEvent?.end_time) return null;
  if (!Array.isArray(registeredEvents) || registeredEvents.length === 0) return null;

  const targetStart = parseEventTimestampMs(targetEvent.start_time);
  const targetEnd = parseEventTimestampMs(targetEvent.end_time);
  if (targetStart === null || targetEnd === null) return null;

  const targetId =
    targetEvent.id !== undefined && targetEvent.id !== null ? String(targetEvent.id) : null;

  for (const other of registeredEvents) {
    if (!other || !other.start_time || !other.end_time) continue;
    if (
      targetId !== null &&
      other.id !== undefined &&
      other.id !== null &&
      String(other.id) === targetId
    ) {
      continue;
    }
    if (other.status === 'cancelled' || other.moderation_status === 'locked') continue;

    const otherStart = parseEventTimestampMs(other.start_time);
    const otherEnd = parseEventTimestampMs(other.end_time);
    if (otherStart === null || otherEnd === null) continue;

    if (otherStart < targetEnd && otherEnd > targetStart) {
      return other;
    }
  }
  return null;
}

/**
 * Finds the first active registered event conflicting with an unregistered `targetEvent`.
 * Returns `null` if `targetEvent` is already registered or lacks valid start/end times.
 */
export function findConflictingRegisteredEvent(targetEvent, registeredEvents) {
  if (!targetEvent || targetEvent.is_registered) return null;
  return findConflictingPeerEvent(targetEvent, registeredEvents);
}

/**
 * Formats an attendance phase code into Vietnamese display label.
 * Accepts either a string fallback or an options object `{ short?: boolean, fallback?: string }`.
 */
export function phaseLabelVN(phase, fallbackOrOptions = 'Ngoài giờ điểm danh') {
  const isOptions = fallbackOrOptions !== null && typeof fallbackOrOptions === 'object';
  const short = isOptions ? Boolean(fallbackOrOptions.short) : false;
  const fallback = isOptions
    ? fallbackOrOptions.fallback !== undefined
      ? fallbackOrOptions.fallback
      : 'Ngoài giờ điểm danh'
    : fallbackOrOptions;

  const code = String(phase || '').toUpperCase();
  if (code === 'CHECKIN') return 'Check-in';
  if (code === 'MIDCHECK') return short ? 'Giữa giờ' : 'Điểm danh giữa giờ';
  if (code === 'CHECKOUT') return 'Check-out';
  if (code === 'BOTH') return short ? 'Cả 2 lượt' : 'Cả 2 lượt (Check-in & Check-out)';
  return fallback;
}

export const LOGIN_STATUS_META = Object.freeze({
  SUCCESS: Object.freeze({ label: 'Thành công', badge: 'badge-success' }),
  FAILED: Object.freeze({ label: 'Thất bại', badge: 'badge-error' }),
  LOCKED: Object.freeze({ label: 'Tài khoản khóa', badge: 'badge-warning' }),
});

export const ACTION_GROUP_OPTIONS = Object.freeze([
  Object.freeze({ key: 'all', label: 'Tất cả hành động' }),
  Object.freeze({ key: 'account', label: 'Tài khoản & Phân quyền' }),
  Object.freeze({ key: 'event', label: 'Sự kiện' }),
  Object.freeze({ key: 'attendance', label: 'Điểm danh' }),
  Object.freeze({ key: 'makeup', label: 'Điểm danh bù' }),
  Object.freeze({ key: 'system', label: 'Hệ thống & Cấu hình' }),
]);

/**
 * Classifies an audit log item into a standardized action_group matching backend system_config_service.py.
 */
export function classifyActionGroup(log) {
  if (
    log?.action_group &&
    ['account', 'event', 'attendance', 'makeup', 'system'].includes(log.action_group)
  ) {
    return log.action_group;
  }
  const text = String(log?.action || '').toLowerCase();
  if (text.includes('điểm danh bù') || text.includes('đơn bù') || text.includes('duyệt bù')) {
    return 'makeup';
  }
  if (
    text.includes('điểm danh') ||
    text.includes('check-in') ||
    text.includes('check-out') ||
    text.includes('mở nhanh phiên') ||
    text.includes('đóng phiên') ||
    text.includes('phiên')
  ) {
    return 'attendance';
  }
  if (
    text.includes('tài khoản') ||
    text.includes('mật khẩu') ||
    text.includes('đăng nhập') ||
    text.includes('đăng xuất') ||
    text.includes('phân quyền') ||
    text.includes('khuôn mặt') ||
    text.includes('face')
  ) {
    return 'account';
  }
  if (
    text.includes('cấu hình') ||
    text.includes('banner') ||
    text.includes('danh mục') ||
    text.includes('địa điểm')
  ) {
    return 'system';
  }
  if (text.includes('sự kiện') || text.includes('đăng ký')) {
    return 'event';
  }
  return 'system';
}

/**
 * Normalizes bulk operation counts across admin/btc bulk API responses.
 */
export function extractBulkCounts(res) {
  const data = res?.data || res || {};
  const succeededCount =
    typeof data.succeeded_count === 'number'
      ? data.succeeded_count
      : Array.isArray(data.succeeded)
      ? data.succeeded.length
      : Array.isArray(data.succeeded_ids)
      ? data.succeeded_ids.length
      : 0;
  const skippedCount =
    typeof data.skipped_count === 'number'
      ? data.skipped_count
      : Array.isArray(data.skipped)
      ? data.skipped.length
      : Array.isArray(data.skipped_items)
      ? data.skipped_items.length
      : 0;
  const failedCount =
    typeof data.failed_count === 'number'
      ? data.failed_count
      : Array.isArray(data.failed)
      ? data.failed.length
      : 0;
  return { succeededCount, skippedCount, failedCount };
}

/**
 * Copies text to clipboard using Navigator Clipboard API with a legacy textarea execCommand fallback.
 * Returns true on success, false otherwise.
 */
export async function copyTextToClipboard(text) {
  const value = String(text ?? '');
  if (!value) return false;
  try {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value);
      return true;
    }
  } catch {
    // Fall back to execCommand below
  }
  try {
    if (typeof document === 'undefined') return false;
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    ta.style.pointerEvents = 'none';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, value.length);
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return Boolean(ok);
  } catch {
    return false;
  }
}
