import { getVietnamDateParts } from '../core/config.js';

function getCurrentVietnamYear() {
  return getVietnamDateParts(new Date())?.year || new Date().getUTCFullYear();
}

export function matchesMonthYear(isoValue, month, year) {
  if (!month && !year) return true;
  if (!isoValue) return false;
  const parts = getVietnamDateParts(isoValue);
  if (!parts) return false;
  if (year && parts.year !== Number(year)) return false;
  if (month && parts.month !== Number(month)) return false;
  return true;
}

export function extractAvailableYears(items, getIsoFn) {
  const years = new Set([getCurrentVietnamYear()]);
  if (Array.isArray(items)) {
    for (const item of items) {
      const val = getIsoFn(item);
      if (!val) continue;
      const parts = getVietnamDateParts(val);
      if (parts) {
        years.add(parts.year);
      }
    }
  }
  return Array.from(years).sort((a, b) => b - a);
}

export default function MonthYearFilter({
  month,
  year,
  years = [],
  onMonthChange,
  onYearChange,
}) {
  const yearList = years.length > 0 ? years : [getCurrentVietnamYear()];
  return (
    <div style={{ display: 'inline-flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
      <select
        className="form-select"
        style={{ width: 142, whiteSpace: 'nowrap' }}
        aria-label="Lọc theo tháng"
        value={month}
        onChange={(e) => onMonthChange(e.target.value)}
      >
        <option value="">Tất cả tháng</option>
        {Array.from({ length: 12 }, (_, idx) => idx + 1).map((m) => (
          <option key={m} value={String(m)}>
            Tháng {m}
          </option>
        ))}
      </select>
      <select
        className="form-select"
        style={{ width: 136, whiteSpace: 'nowrap' }}
        aria-label="Lọc theo năm"
        value={year}
        onChange={(e) => onYearChange(e.target.value)}
      >
        <option value="">Tất cả năm</option>
        {yearList.map((y) => (
          <option key={y} value={String(y)}>
            Năm {y}
          </option>
        ))}
      </select>
    </div>
  );
}
