/**
 * KMA Hub — Calendar Export Helpers (.ics RFC 5545 & Google Calendar URL)
 * File: src/core/calendarUtils.js
 */

import { normalizeVietnamIso } from './config.js';

const DEFAULT_DURATION_MS = 2 * 60 * 60 * 1000;

function parseEventDate(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(normalizeVietnamIso(value));
  return Number.isNaN(date.getTime()) ? null : date;
}

function formatUtcIcsDate(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return (
    `${date.getUTCFullYear()}` +
    `${pad(date.getUTCMonth() + 1)}` +
    `${pad(date.getUTCDate())}` +
    'T' +
    `${pad(date.getUTCHours())}` +
    `${pad(date.getUTCMinutes())}` +
    `${pad(date.getUTCSeconds())}` +
    'Z'
  );
}

function escapeIcsText(value) {
  return String(value ?? '')
    .replace(/\\/g, '\\\\')
    .replace(/\r\n|\r|\n/g, '\\n')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,');
}

function foldIcsLine(line) {
  const maxLen = 73;
  if (line.length <= maxLen) return line;
  const chunks = [];
  let remaining = line;
  let first = true;
  while (remaining.length > 0) {
    const limit = first ? maxLen : maxLen - 1;
    chunks.push((first ? '' : ' ') + remaining.slice(0, limit));
    remaining = remaining.slice(limit);
    first = false;
  }
  return chunks.join('\r\n');
}

function resolveEventTimes(event) {
  const start = parseEventDate(event?.start_time ?? event?.startTime);
  if (!start) return null;
  let end = parseEventDate(event?.end_time ?? event?.endTime);
  if (!end || end.getTime() <= start.getTime()) {
    end = new Date(start.getTime() + DEFAULT_DURATION_MS);
  }
  return { start, end };
}

function buildEventDescription(event) {
  const parts = [];
  const organizer = String(event?.organizer_name ?? event?.organizer ?? '').trim();
  if (organizer) parts.push(`Đơn vị tổ chức: ${organizer}`);
  if (event?.drl_points !== undefined && event?.drl_points !== null) {
    parts.push(`Điểm rèn luyện: +${event.drl_points} ĐRL`);
  }
  const desc = String(event?.description ?? '').trim();
  if (desc) parts.push(desc);
  return parts.join('\n');
}

function sanitizeFilenameSlug(title, fallbackId) {
  const base = String(title || fallbackId || 'su-kien-kma')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/đ/g, 'd')
    .replace(/Đ/g, 'D')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return base || 'su-kien-kma';
}

/**
 * Generates a valid RFC 5545 .ics calendar file for an event and triggers a browser download.
 */
export function downloadEventIcs(event) {
  const times = resolveEventTimes(event);
  if (!times) return false;

  const summary = String(event?.title || 'Sự kiện KMA Hub').trim();
  const location = String(event?.location_name || event?.location || '').trim();
  const description = buildEventDescription(event);
  const uidBase = String(event?.id || Date.now()).replace(/[^a-zA-Z0-9._-]/g, '');
  const dtStamp = formatUtcIcsDate(new Date());

  const rawLines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//KMA Hub//Student Events//VI',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'X-WR-TIMEZONE:Asia/Ho_Chi_Minh',
    'BEGIN:VEVENT',
    `UID:kma-hub-${uidBase}@kmahub.edu.vn`,
    `DTSTAMP:${dtStamp}`,
    `DTSTART:${formatUtcIcsDate(times.start)}`,
    `DTEND:${formatUtcIcsDate(times.end)}`,
    `SUMMARY:${escapeIcsText(summary)}`,
  ];

  if (location) {
    rawLines.push(`LOCATION:${escapeIcsText(location)}`);
  }
  if (description) {
    rawLines.push(`DESCRIPTION:${escapeIcsText(description)}`);
  }

  rawLines.push('END:VEVENT', 'END:VCALENDAR');

  const icsContent = `${rawLines.map(foldIcsLine).join('\r\n')}\r\n`;
  const blob = new Blob([icsContent], { type: 'text/calendar;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `${sanitizeFilenameSlug(summary, event?.id)}.ics`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  return true;
}

/**
 * Builds a clean Google Calendar template URL for adding an event.
 */
export function buildGoogleCalendarUrl(event) {
  const times = resolveEventTimes(event);
  if (!times) return '';

  const summary = String(event?.title || 'Sự kiện KMA Hub').trim();
  const location = String(event?.location_name || event?.location || '').trim();
  const description = buildEventDescription(event);

  const params = new URLSearchParams({
    action: 'TEMPLATE',
    text: summary,
    dates: `${formatUtcIcsDate(times.start)}/${formatUtcIcsDate(times.end)}`,
    ctz: 'Asia/Ho_Chi_Minh',
  });

  if (description) {
    params.set('details', description);
  }
  if (location) {
    params.set('location', location);
  }

  return `https://calendar.google.com/calendar/render?${params.toString()}`;
}
