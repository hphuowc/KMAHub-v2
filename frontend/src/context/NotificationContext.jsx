import { createContext, useContext, useState, useCallback, useEffect, useMemo, useRef } from 'react';
import { KmaApi, isAbortError } from '../core/api.js';
import { formatRelativeTimeVN } from '../core/dataStore.js';
import { useAuth } from './AuthContext.jsx';

const NotificationContext = createContext(null);

const DEFAULT_ROUTE_BY_ROLE = {
  student: '/student/makeup',
  btc: '/btc/attendance',
  admin: '/admin/events',
};

const ALLOWED_ROUTE_PREFIXES_BY_ROLE = {
  student: ['/student/'],
  btc: ['/btc/'],
  admin: ['/admin/'],
};

const ADMIN_KIOSK_ROUTE_RE = /^\/btc\/events\/[^/?#]+\/kiosk(?:[?#]|$)/;

export function resolveNotificationRoute(rawRoute, role) {
  const fallback = DEFAULT_ROUTE_BY_ROLE[role] || '/student/home';
  if (!rawRoute || typeof rawRoute !== 'string') return fallback;
  const trimmed = rawRoute.trim();
  if (
    !trimmed ||
    trimmed.includes('\\') ||
    /^\/\//.test(trimmed) ||
    /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)
  ) {
    return fallback;
  }
  let cleaned = trimmed
    .replace(/^(\.\.\/)+/, '')
    .replace(/\.html(?=\?|$)/, '');
  if (!cleaned.startsWith('/')) {
    cleaned = '/' + cleaned;
  }
  if (/^\/\//.test(cleaned) || cleaned.includes('\\')) {
    return fallback;
  }
  const pathname = cleaned.split(/[?#]/)[0];
  const allowedPrefixes = ALLOWED_ROUTE_PREFIXES_BY_ROLE[role];
  const isAllowedPrefix = Boolean(
    allowedPrefixes && allowedPrefixes.some((prefix) => pathname.startsWith(prefix))
  );
  const isAdminKiosk = role === 'admin' && ADMIN_KIOSK_ROUTE_RE.test(cleaned);
  if (!isAllowedPrefix && !isAdminKiosk) {
    return fallback;
  }
  return cleaned;
}

function mapApiNotification(n, role) {
  return {
    id: n.id,
    type: n.type === 'danger' ? 'error' : n.type || 'info',
    title: n.title || 'Thông báo',
    desc: String(n.content || ''),
    time: formatRelativeTimeVN(n.created_at),
    unread: !n.is_read,
    targetRoute: resolveNotificationRoute(n.link, role),
  };
}

export function NotificationProvider({ children }) {
  const { user } = useAuth();
  const [items, setItems] = useState([]);
  const reqSeqRef = useRef(0);
  const abortRef = useRef(null);

  const abortInFlight = useCallback(() => {
    reqSeqRef.current += 1;
    if (abortRef.current) {
      try {
        abortRef.current.abort();
      } catch {
        // ignore abort errors
      }
      abortRef.current = null;
    }
  }, []);

  const refreshNotifications = useCallback(async () => {
    abortInFlight();
    if (!user?.isAuthenticated || user?.mustChangePassword) {
      setItems([]);
      return;
    }
    const reqId = reqSeqRef.current;
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const res = await KmaApi.get('/notifications', { signal: controller.signal });
      if (reqSeqRef.current !== reqId) return;
      if (Array.isArray(res)) {
        setItems(res.map((n) => mapApiNotification(n, user.role)));
      }
    } catch (err) {
      if (isAbortError(err) || reqSeqRef.current !== reqId) {
        return;
      }
      // Giữ trạng thái hiện tại nếu lỗi mạng tạm thời
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
    }
  }, [user?.isAuthenticated, user?.role, user?.dbUserId, user?.mustChangePassword, abortInFlight]);

  useEffect(() => {
    abortInFlight();
    setItems([]);
    if (user?.isAuthenticated && !user?.mustChangePassword) {
      refreshNotifications();
    }
    return () => {
      abortInFlight();
    };
  }, [user?.dbUserId, user?.isAuthenticated, user?.mustChangePassword, refreshNotifications, abortInFlight]);

  useEffect(() => {
    if (!user?.isAuthenticated || user?.mustChangePassword) return undefined;
    const pollId = setInterval(() => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        refreshNotifications();
      }
    }, 60000);
    const handleVisibility = () => {
      if (document.visibilityState === 'visible') {
        refreshNotifications();
      }
    };
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      clearInterval(pollId);
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, [user?.isAuthenticated, user?.mustChangePassword, refreshNotifications]);

  const getItems = useCallback(() => items, [items]);

  const markAsRead = useCallback(
    async (idOrRole, maybeId) => {
      const id = maybeId !== undefined ? maybeId : idOrRole;
      if (!id) return;
      setItems((prev) => prev.map((i) => (i.id === id ? { ...i, unread: false } : i)));
      try {
        await KmaApi.post(`/notifications/${id}/read`);
      } catch {
        await refreshNotifications();
      }
    },
    [refreshNotifications]
  );

  const markAllAsRead = useCallback(async () => {
    setItems((prev) => prev.map((i) => ({ ...i, unread: false })));
    try {
      await KmaApi.post('/notifications/read-all');
      return true;
    } catch {
      await refreshNotifications();
      return false;
    }
  }, [refreshNotifications]);

  const deleteNotification = useCallback(
    async (id) => {
      if (!id) return false;
      setItems((prev) => prev.filter((i) => i.id !== id));
      try {
        await KmaApi.del(`/notifications/${id}`);
        return true;
      } catch {
        await refreshNotifications();
        return false;
      }
    },
    [refreshNotifications]
  );

  const deleteAllNotifications = useCallback(async () => {
    setItems([]);
    try {
      await KmaApi.del('/notifications');
      return true;
    } catch {
      await refreshNotifications();
      return false;
    }
  }, [refreshNotifications]);

  const contextValue = useMemo(
    () => ({
      getItems,
      markAsRead,
      markAllAsRead,
      deleteNotification,
      deleteAllNotifications,
      refreshNotifications,
    }),
    [
      getItems,
      markAsRead,
      markAllAsRead,
      deleteNotification,
      deleteAllNotifications,
      refreshNotifications,
    ]
  );

  return (
    <NotificationContext.Provider value={contextValue}>
      {children}
    </NotificationContext.Provider>
  );
}

export function useNotifications() {
  const ctx = useContext(NotificationContext);
  if (!ctx) throw new Error('useNotifications must be used inside NotificationProvider');
  return ctx;
}
