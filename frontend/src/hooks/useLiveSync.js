import { useEffect, useRef } from 'react';

/**
 * Smart lightweight cross-account live sync hook for shared Admin & BTC workspaces.
 * - Triggers silent refresh on window focus / tab visibility return (throttled by `minFocusGapMs`).
 * - Triggers periodic silent refresh every `intervalMs` while tab is visible and `enabled` is true.
 */
export function useLiveSync(
  onSync,
  { intervalMs = 30000, minFocusGapMs = 6000, enabled = true } = {}
) {
  const onSyncRef = useRef(onSync);
  const lastRunRef = useRef(0);

  useEffect(() => {
    onSyncRef.current = onSync;
  }, [onSync]);

  useEffect(() => {
    if (!enabled || typeof window === 'undefined') return undefined;

    const trigger = (force = false) => {
      if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
        return;
      }
      const now = Date.now();
      if (!force && now - lastRunRef.current < minFocusGapMs) {
        return;
      }
      lastRunRef.current = now;
      try {
        Promise.resolve(onSyncRef.current?.()).catch(() => {});
      } catch {
        // ignore silent background refresh errors
      }
    };

    const handleFocus = () => trigger(false);
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        trigger(false);
      }
    };

    window.addEventListener('focus', handleFocus);
    document.addEventListener('visibilitychange', handleVisibility);

    let timerId = null;
    if (Number.isFinite(intervalMs) && intervalMs >= 5000) {
      timerId = setInterval(() => trigger(true), intervalMs);
    }

    return () => {
      window.removeEventListener('focus', handleFocus);
      document.removeEventListener('visibilitychange', handleVisibility);
      if (timerId !== null) clearInterval(timerId);
    };
  }, [enabled, intervalMs, minFocusGapMs]);
}

export default useLiveSync;
