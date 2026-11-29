/**
 * KMA Hub — Pure Formatting, Safe Banner URL, CSV Export (Anti-Formula Injection) & GPS Helpers
 * File: src/core/dataStore.js
 * (All data storage lives exclusively in MySQL via FastAPI — zero mock fallbacks.)
 */

import { normalizeVietnamIso } from './config.js';

const pad = (n) => String(n).padStart(2, '0');
const SAFE_BANNER_RE = /^(\/uploads\/banners\/[0-9a-f]{32}\.(jpg|png|webp)|\/images\/[a-zA-Z0-9._-]+)$/;

export function getSafeBannerUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  return SAFE_BANNER_RE.test(trimmed) ? trimmed : '';
}

export function parseServerDate(iso) {
  if (!iso) return null;
  const d = new Date(normalizeVietnamIso(iso));
  return Number.isNaN(d.getTime()) ? null : d;
}

export function isSameCalendarDay(aIso, bIso) {
  const a = parseServerDate(aIso);
  const b = parseServerDate(bIso);
  if (!a || !b) return true;
  return (
    a.getFullYear() === b.getFullYear() &&
    a.getMonth() === b.getMonth() &&
    a.getDate() === b.getDate()
  );
}

export function formatShortDate(iso) {
  const d = parseServerDate(iso);
  if (!d) return '—';
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()}`;
}

export function formatTimeOnly(iso) {
  const d = parseServerDate(iso);
  if (!d) return '—';
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatDateTimeVN(iso) {
  const d = parseServerDate(iso);
  if (!d) return '—';
  return `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function formatEventTimeRange(startIso, endIso) {
  const s = parseServerDate(startIso);
  if (!s) return 'Sắp diễn ra';
  const e = parseServerDate(endIso);
  const datePart = `${pad(s.getDate())}/${pad(s.getMonth() + 1)}/${s.getFullYear()}`;
  const startClock = `${pad(s.getHours())}:${pad(s.getMinutes())}`;
  if (!e) return `${datePart} • ${startClock}`;
  const sameDay =
    s.getFullYear() === e.getFullYear() &&
    s.getMonth() === e.getMonth() &&
    s.getDate() === e.getDate();
  const endClock = `${pad(e.getHours())}:${pad(e.getMinutes())}`;
  if (sameDay) {
    return `${datePart} • ${startClock} - ${endClock}`;
  }
  const endDatePart = `${pad(e.getDate())}/${pad(e.getMonth() + 1)}/${e.getFullYear()}`;
  return `${datePart} ${startClock} - ${endDatePart} ${endClock}`;
}

export function formatEventDateLabel(startIso) {
  const d = parseServerDate(startIso);
  if (!d) return '';
  const days = ['Chủ Nhật', 'Thứ Hai', 'Thứ Ba', 'Thứ Tư', 'Thứ Năm', 'Thứ Sáu', 'Thứ Bảy'];
  return `${days[d.getDay()]}, ${formatShortDate(startIso)}`;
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

export function deriveSemester(iso) {
  const d = parseServerDate(iso);
  if (!d) return 'Năm học hiện tại';
  const m = d.getMonth() + 1;
  const y = d.getFullYear();
  if (m >= 8) return `HK1 ${y}-${y + 1}`;
  return `HK2 ${y - 1}-${y}`;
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
  URL.revokeObjectURL(url);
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
