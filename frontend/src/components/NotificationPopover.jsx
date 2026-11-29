import { useState, useRef, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useNotifications, resolveNotificationRoute } from '../context/NotificationContext.jsx';

function NotifTypeIcon({ type }) {
  if (type === 'success') {
    return (
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="#15803D"
        strokeWidth="2.5"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <polyline points="20 6 9 17 4 12" />
      </svg>
    );
  }
  if (type === 'warning') {
    return (
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="#B45309"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <circle cx="12" cy="12" r="10" />
        <polyline points="12 6 12 12 16 14" />
      </svg>
    );
  }
  if (type === 'error' || type === 'danger') {
    return (
      <svg
        width="18"
        height="18"
        viewBox="0 0 24 24"
        fill="none"
        stroke="#B91C1C"
        strokeWidth="2"
        strokeLinecap="round"
        strokeLinejoin="round"
      >
        <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z" />
        <line x1="12" y1="8" x2="12" y2="12" />
        <line x1="12" y1="16" x2="12.01" y2="16" />
      </svg>
    );
  }
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="#9B1B1E"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
      <path d="M13.73 21a2 2 0 0 1-3.46 0" />
    </svg>
  );
}

export default function NotificationPopover({ role = 'student' }) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState('all');
  const wrapRef = useRef(null);
  const navigate = useNavigate();
  const { getItems, markAsRead, markAllAsRead, refreshNotifications } = useNotifications();

  const items = getItems(role);
  const unreadCount = items.filter((i) => i.unread).length;
  const visibleItems = filter === 'unread' ? items.filter((i) => i.unread) : items;

  useEffect(() => {
    const handleOutsideClick = (e) => {
      if (wrapRef.current && !wrapRef.current.contains(e.target)) {
        setOpen(false);
      }
    };
    const handleKeyDown = (e) => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('pointerdown', handleOutsideClick);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handleOutsideClick);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

  const handleItemClick = (item) => {
    markAsRead(role, item.id);
    setOpen(false);
    const target = resolveNotificationRoute(item.targetRoute, role);
    navigate(target);
  };

  return (
    <div ref={wrapRef} className={`kma-notif-wrap${open ? ' open' : ''}`} data-notif-role={role}>
      <button
        type="button"
        className="navbar-bell"
        title="Thông báo"
        aria-label="Thông báo"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setOpen((prev) => {
            const next = !prev;
            if (next) refreshNotifications();
            return next;
          });
        }}
      >
        <svg
          width="18"
          height="18"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9" />
          <path d="M13.73 21a2 2 0 0 1-3.46 0" />
        </svg>
        <span
          className="kma-notif-badge"
          style={{ display: unreadCount > 0 ? 'inline-flex' : 'none' }}
        >
          {unreadCount > 9 ? '9+' : unreadCount}
        </span>
      </button>

      <div className="kma-notif-popover" onClick={(e) => e.stopPropagation()}>
        <div className="kma-notif-header">
          <div className="kma-notif-heading">Thông báo</div>
          <button type="button" className="kma-notif-mark-all" onClick={() => markAllAsRead(role)}>
            <svg
              width="14"
              height="14"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.5"
              strokeLinecap="round"
              strokeLinejoin="round"
            >
              <polyline points="20 6 9 17 4 12" />
            </svg>
            Đánh dấu đã đọc
          </button>
        </div>

        <div className="kma-notif-tabs">
          <button
            type="button"
            className={`kma-notif-tab${filter === 'all' ? ' active' : ''}`}
            onClick={() => setFilter('all')}
          >
            Tất cả
          </button>
          <button
            type="button"
            className={`kma-notif-tab${filter === 'unread' ? ' active' : ''}`}
            onClick={() => setFilter('unread')}
          >
            Chưa đọc ({unreadCount})
          </button>
        </div>

        <div className="kma-notif-list">
          {visibleItems.length === 0 ? (
            <div className="kma-notif-empty">Không có thông báo nào.</div>
          ) : (
            visibleItems.map((item) => (
              <div
                key={item.id}
                className={`kma-notif-item${item.unread ? ' unread' : ''}`}
                onClick={() => handleItemClick(item)}
              >
                <div className={`kma-notif-avatar ${item.type}`}>
                  <NotifTypeIcon type={item.type} />
                </div>
                <div className="kma-notif-body">
                  <div className="kma-notif-title">{item.title}</div>
                  <div className="kma-notif-desc">{item.desc}</div>
                  <div className="kma-notif-time">{item.time}</div>
                </div>
                {item.unread && <span className="kma-notif-unread-dot" title="Chưa đọc" />}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
