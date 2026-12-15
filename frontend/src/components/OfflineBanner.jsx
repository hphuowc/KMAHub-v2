import { useEffect, useRef, useState } from 'react';

export default function OfflineBanner() {
  const [isOffline, setIsOffline] = useState(() =>
    typeof navigator !== 'undefined' ? navigator.onLine === false : false
  );
  const [reconnected, setReconnected] = useState(false);
  const wasOfflineRef = useRef(isOffline);
  const hideTimerRef = useRef(null);

  useEffect(() => {
    const clearHideTimer = () => {
      if (hideTimerRef.current) {
        clearTimeout(hideTimerRef.current);
        hideTimerRef.current = null;
      }
    };

    const handleOffline = () => {
      clearHideTimer();
      wasOfflineRef.current = true;
      setReconnected(false);
      setIsOffline(true);
    };

    const handleOnline = () => {
      setIsOffline(false);
      if (wasOfflineRef.current) {
        wasOfflineRef.current = false;
        setReconnected(true);
        clearHideTimer();
        hideTimerRef.current = setTimeout(() => {
          hideTimerRef.current = null;
          setReconnected(false);
        }, 3500);
      }
    };

    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);
    return () => {
      clearHideTimer();
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
    };
  }, []);

  if (!isOffline && !reconnected) {
    return null;
  }

  return (
    <div
      className={`kma-offline-banner${isOffline ? ' is-offline' : ' is-online'}`}
      role="status"
      aria-live="polite"
    >
      <div className="kma-offline-banner-inner">
        <span className="kma-offline-banner-dot" aria-hidden="true" />
        <span>
          {isOffline
            ? 'Mất kết nối mạng — Một số thao tác có thể không hoạt động. Hệ thống sẽ tự phục hồi khi có mạng trở lại.'
            : 'Đã khôi phục kết nối mạng'}
        </span>
      </div>
    </div>
  );
}
