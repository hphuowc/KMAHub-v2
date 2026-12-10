/**
 * KMA Hub — Pure Formatting, Safe Banner URL, CSV Export (Anti-Formula Injection) & GPS Helpers
 * File: src/core/dataStore.js
 * (All data storage lives exclusively in MySQL via FastAPI — zero mock fallbacks.)
 */

import { KMA_CONFIG, normalizeVietnamIso, getVietnamDateParts } from './config.js';

const SAFE_BANNER_RE = /^(\/uploads\/banners\/[0-9a-f]{32}\.(jpg|png|webp)|\/images\/[a-zA-Z0-9._-]+)$/;
const VN_WEEKDAYS = {
  Sun: 'Chủ Nhật',
  Mon: 'Thứ Hai',
  Tue: 'Thứ Ba',
  Wed: 'Thứ Tư',
  Thu: 'Thứ Năm',
  Fri: 'Thứ Sáu',
  Sat: 'Thứ Bảy',
};

export function getSafeBannerUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  return SAFE_BANNER_RE.test(trimmed) ? trimmed : '';
}

export function resolvePublicAssetSrc(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('/uploads/')) {
    const apiBase = (KMA_CONFIG.API_BASE_URL || '/api').trim();
    if (apiBase && apiBase !== '/api' && /^https?:\/\//i.test(apiBase)) {
      return `${apiBase.replace(/\/api\/?$/, '')}${trimmed}`;
    }
  }
  return trimmed;
}

export function resolvePublicBannerSrc(rawUrl) {
  const safe = getSafeBannerUrl(rawUrl);
  if (!safe) return '';
  return resolvePublicAssetSrc(safe);
}

function parseServerDate(iso) {
  if (!iso) return null;
  const d = new Date(normalizeVietnamIso(iso));
  return Number.isNaN(d.getTime()) ? null : d;
}

export function isSameCalendarDay(aIso, bIso) {
  const a = getVietnamDateParts(aIso);
  const b = getVietnamDateParts(bIso);
  if (!a || !b) return true;
  return a.year === b.year && a.month === b.month && a.day === b.day;
}

export function formatShortDate(iso) {
  const p = getVietnamDateParts(iso);
  if (!p) return '—';
  return `${p.dayStr}/${p.monthStr}/${p.yearStr}`;
}

export function formatTimeOnly(iso) {
  const p = getVietnamDateParts(iso);
  if (!p) return '—';
  return `${p.hourStr}:${p.minuteStr}`;
}

export function formatDateTimeVN(iso) {
  const p = getVietnamDateParts(iso);
  if (!p) return '—';
  return `${p.dayStr}/${p.monthStr}/${p.yearStr} ${p.hourStr}:${p.minuteStr}`;
}

export function formatEventTimeRange(startIso, endIso) {
  const s = getVietnamDateParts(startIso);
  if (!s) return 'Sắp diễn ra';
  const e = getVietnamDateParts(endIso);
  const datePart = `${s.dayStr}/${s.monthStr}/${s.yearStr}`;
  const startClock = `${s.hourStr}:${s.minuteStr}`;
  if (!e) return `${datePart} | ${startClock}`;
  const sameDay = s.year === e.year && s.month === e.month && s.day === e.day;
  const endClock = `${e.hourStr}:${e.minuteStr}`;
  if (sameDay) {
    return `${datePart} | ${startClock} - ${endClock}`;
  }
  const endDatePart = `${e.dayStr}/${e.monthStr}/${e.yearStr}`;
  return `${datePart} ${startClock} - ${endDatePart} ${endClock}`;
}

export function formatEventDateLabel(startIso) {
  const p = getVietnamDateParts(startIso);
  if (!p) return '';
  const dayLabel = VN_WEEKDAYS[p.weekday] || '';
  const dateStr = `${p.dayStr}/${p.monthStr}/${p.yearStr}`;
  return dayLabel ? `${dayLabel}, ${dateStr}` : dateStr;
}

export function formatRelativeTimeVN(iso) {
  const d = parseServerDate(iso);
  if (!d) return '';
  const diffMin = Math.floor((Date.now() - d.getTime()) / 60000);
  if (diffMin < 1) return 'Vừa xong';
  if (diffMin < 60) return `${diffMin} phút trước`;
  const diffHours = Math.floor(diffMin / 60);
  if (diffHours < 24) return `${diffHours} giờ trước`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays <= 7) return `${diffDays} ngày trước`;
  return formatDateTimeVN(iso);
}

function normalizeSemesterBounds(hk1Start = 8, hk1End = 12) {
  let s = Math.max(1, Math.min(12, Number(hk1Start) || 8));
  let e = Math.max(1, Math.min(12, Number(hk1End) || 12));
  if ((e % 12) + 1 === s) {
    s = 8;
    e = 12;
  }
  return { hk1Start: s, hk1End: e };
}

export function describeSemesterMonths(hk1Start = 8, hk1End = 12) {
  const { hk1Start: s, hk1End: e } = normalizeSemesterBounds(hk1Start, hk1End);
  const hk2Start = (e % 12) + 1;
  const hk2End = ((s - 2 + 12) % 12) + 1;
  const hk1Wrap = e < s ? ' năm sau' : '';
  const hk2Wrap = hk2End < hk2Start ? ' năm sau' : '';
  return {
    hk1Start: s,
    hk1End: e,
    hk2Start,
    hk2End,
    hk1Label: `Tháng ${s} – Tháng ${e}${hk1Wrap}`,
    hk2Label: `Tháng ${hk2Start} – Tháng ${hk2End}${hk2Wrap}`,
  };
}

export function deriveSemester(iso, hk1Start = 8, hk1End = 12) {
  const p = getVietnamDateParts(iso);
  if (!p) return 'Năm học hiện tại';
  const { hk1Start: s, hk1End: e } = normalizeSemesterBounds(hk1Start, hk1End);
  const acadYear = p.month >= s ? p.year : p.year - 1;
  const hk1EndYear = e >= s ? acadYear : acadYear + 1;
  const hk1EndExclYear = e === 12 ? hk1EndYear + 1 : hk1EndYear;
  const hk1EndExclMonth = e === 12 ? 1 : e + 1;
  const isBeforeHk1End =
    p.year < hk1EndExclYear || (p.year === hk1EndExclYear && p.month < hk1EndExclMonth);
  const term = isBeforeHk1End ? 'HK1' : 'HK2';
  return `${term} ${acadYear}-${acadYear + 1}`;
}

export function getEventHeaderClass(ev) {
  const slug = (ev?.category_slug || '').toLowerCase();
  if (slug === 'vanhoa') return 'header-maroon';
  if (slug === 'kynang' || slug === 'tinhnguyen') return 'header-navy';
  return 'header-red';
}

export function downloadCsv(filename, headers, rows) {
  // SEC-09: Neutralize spreadsheet formula injection (=, +, -, @, tab, CR)
  const escapeCell = (val) => {
    let str = String(val ?? '');
    if (/^[\s]*[=+\-@\t\r]/.test(str)) {
      str = `'${str}`;
    }
    if (/[",\n\r]/.test(str)) {
      return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
  };
  const csvLines = [headers.map(escapeCell).join(','), ...rows.map((r) => r.map(escapeCell).join(','))];
  const bom = '\uFEFF';
  const blob = new Blob([bom + csvLines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename.endsWith('.csv') ? filename : `${filename}.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function haversineMeters(lat1, lng1, lat2, lng2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const R = 6371000;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return Math.round(2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}
