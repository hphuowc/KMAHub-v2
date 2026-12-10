import { useState, useEffect } from 'react';
import { KmaTimeRules } from '../core/config.js';

export function useLiveClock() {
  const [clockText, setClockText] = useState(() => KmaTimeRules.formatClock(new Date()));

  useEffect(() => {
    let timerId = null;

    const updateClock = () => {
      setClockText(KmaTimeRules.formatClock(new Date()));
    };

    const startTimer = () => {
      if (timerId !== null) return;
      timerId = setInterval(updateClock, 1000);
    };

    const stopTimer = () => {
      if (timerId !== null) {
        clearInterval(timerId);
        timerId = null;
      }
    };

    const handleVisibilityChange = () => {
      if (typeof document !== 'undefined' && document.hidden) {
        stopTimer();
      } else {
        updateClock();
        startTimer();
      }
    };

    if (typeof document === 'undefined' || !document.hidden) {
      startTimer();
    }

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }

    return () => {
      stopTimer();
      if (typeof document !== 'undefined') {
        document.removeEventListener('visibilitychange', handleVisibilityChange);
      }
    };
  }, []);

  return clockText;
}
