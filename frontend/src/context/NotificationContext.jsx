import { createContext, useContext, useState, useCallback, useEffect } from 'react';
import { KmaApi } from '../core/api.js';
import { formatRelativeTimeVN } from '../core/dataStore.js';
import { useAuth } from './AuthContext.jsx';

const NotificationContext = createContext(null);

const DEFAULT_ROUTE_BY_ROLE = {
  student: '/student/makeup',
  btc: '/btc/attendance',
  admin: '/admin/events',
};

export function resolveNotificationRoute(rawRoute, role) {
  const fallback = DEFAULT_ROUTE_BY_ROLE[role] || '/student/home';
  if (!rawRoute) return fallback;
  let cleaned = String(rawRoute)
    .replace(/^(\.\.\/)+/, '')
    .replace(/\.html(?=\?|$)/, '');
  if (!cleaned.startsWith('/')) {
    cleaned = '/' + cleaned;
  }
  return cleaned;
}

function mapApiNotification(n, role) {
  return {
    id: n.id,
    type: n.type === 'danger' ? 'error' : n.type || 'info',
    title: n.title || 'Thông báo',
    desc: String(n.content || '').replace(/<\/?[^>]+(>|$)/g, ''),
    time: formatRelativeTimeVN(n.created_at),
    unread: !n.is_read,
    targetRoute: resolveNotificationRoute(n.link, role),
  };
}

export function NotificationProvider({ children }) {
  const { user } = useAuth();
  const [items, setItems] = useState([]);

  const refreshNotifications = useCallback(async () => {
    if (!user?.isAuthenticated) {
      setItems([]);
      return;
    }
    try {
      const res = await KmaApi.get('/notifications');
      if (Array.isArray(res)) {
        setItems(res.map((n) => mapApiNotification(n, user.role)));
      }
    } catch {
      // Giữ trạng thái hiện tại nếu lỗi mạng tạm thời
    }
  }, [user?.isAuthenticated, user?.role]);

  useEffect(() => {
    refreshNotifications();
  }, [refreshNotifications]);

  const getItems = useCallback(() => items, [items]);

  const markAsRead = useCallback(async (_role, id) => {
    setItems((prev) => prev.map((i) => (i.id === id ? { ...i, unread: false } : i)));
    try {
      await KmaApi.post(`/notifications/${id}/read`);
    } catch {
      // Ignore silent failure
    }
  }, []);

  const markAllAsRead = useCallback(async () => {
    setItems((prev) => prev.map((i) => ({ ...i, unread: false })));
    try {
      await KmaApi.post('/notifications/read-all');
    } catch {
      // Ignore silent failure
    }
  }, []);

  return (
    <NotificationContext.Provider
      value={{ getItems, markAsRead, markAllAsRead, refreshNotifications }}
    >
      {children}
    </NotificationContext.Provider>
  );
}

export function useNotifications() {
  const ctx = useContext(NotificationContext);
  if (!ctx) throw new Error('useNotifications must be used inside NotificationProvider');
  return ctx;
}
