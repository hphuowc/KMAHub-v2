import { useLiveClock } from '../hooks/useLiveClock.js';

export default function LiveClock() {
  const clockText = useLiveClock();
  const formattedClock = String(clockText || '').replace(/\s*—\s*/g, ' · ');

  return (
    <div className="kma-clock-pill" title="Thời gian thực hệ thống">
      <svg
        width="14"
        height="14"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <circle cx="12" cy="12" r="10" />
        <polyline points="12 6 12 12 16 14" />
      </svg>
      <span className="kma-live-clock">{formattedClock}</span>
    </div>
  );
}
