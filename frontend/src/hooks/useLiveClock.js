import { useState, useEffect } from 'react';
import { KmaTimeRules } from '../core/config.js';

export function useLiveClock() {
  const [clockText, setClockText] = useState(() => KmaTimeRules.formatClock(new Date()));

  useEffect(() => {
    const id = setInterval(() => {
      setClockText(KmaTimeRules.formatClock(new Date()));
    }, 1000);
    return () => clearInterval(id);
  }, []);

  return clockText;
}
