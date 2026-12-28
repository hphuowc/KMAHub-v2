import { useState, useRef, useEffect } from 'react';
import { useNavigate } from 'react-router-dom';
import { useNotifications, resolveNotificationRoute } from '../context/NotificationContext.jsx';
import { useFeedback } from '../context/FeedbackContext.jsx';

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
  if (type === 'accent') {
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
        <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2" />
      </svg>
    );
  }
  if (type === 'primary') {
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
        <circle cx="12" cy="12" r="10" />
        <line x1="12" y1="16" x2="12" y2="12" />
        <line x1="12" y1="8" x2="12.01" y2="8" />
      </svg>
    );
  }
  return (
    <svg
      width="18"
      height="18"
      viewBox="0 0 24 24"
      fill="none"
      stroke="#1D4ED8"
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
  const [markingAll, setMarkingAll] = useState(false);
  const wrapRef = useRef(null);
  const navigate = useNavigate();
  const {
    getItems,
    markAsRead,
    markAllAsRead,
    deleteNotification,
    deleteAllNotifications,
    refreshNotifications,
  } = useNotifications();
  const { confirm, toast } = useFeedback();

  const items = getItems();
  const unreadCount = items.filter((i) => i.unread).length;
  const visibleItems = filter === 'unread' ? items.filter((i) => i.unread) : items;

  const handleMarkAllAsRead = async () => {
    if (markingAll || unreadCount === 0) return;
    setMarkingAll(true);
    try {
      const ok = await markAllAsRead();
      if (!ok) {
        toast.error('Không thể đánh dấu đã đọc tất cả thông báo. Vui lòng thử lại.');
      }
    } finally {
      setMarkingAll(false);
    }
  };

  const handleDeleteOne = async (e, id) => {
    e.preventDefault();
    e.stopPropagation();
    const ok = await deleteNotification(id);
    if (!ok) {
      toast.error('Không thể xóa thông báo. Vui lòng thử lại.');
    }
  };

  const handleDeleteAll = async () => {
    if (items.length === 0) return;
    setOpen(false);
    const confirmed = await confirm({
      title: 'Xóa toàn bộ thông báo',
      message: (
        <>
          Xóa toàn bộ{' '}
          <strong style={{ color: 'var(--color-text-primary)' }}>{items.length} thông báo</strong>{' '}
          của bạn?
        </>
      ),
      confirmText: 'Xóa tất cả',
      danger: true,
    });
    if (!confirmed) return;
    const ok = await deleteAllNotifications();
    if (ok) {
      toast.success('Đã xóa toàn bộ thông báo.');
    } else {
      toast.error('Không thể xóa thông báo. Vui lòng thử lại.');
    }
  };

  useEffect(() => {
    if (!open) return undefined;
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
  }, [open]);

  const handleItemClick = (item) => {
    markAsRead(item.id);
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
        aria-expanded={open}
        aria-haspopup="dialog"
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          const next = !open;
          setOpen(next);
          if (next) refreshNotifications();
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
          <div className="kma-notif-header-actions">
            {unreadCount > 0 && (
              <button
                type="button"
                className="kma-notif-mark-all"
                disabled={markingAll}
                onClick={handleMarkAllAsRead}
                title="Đánh dấu tất cả đã đọc"
              >
                <svg
                  width="13"
                  height="13"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <polyline points="20 6 9 17 4 12" />
                </svg>
                {markingAll ? 'Đang xử lý...' : 'Đọc hết'}
              </button>
            )}
            {items.length > 0 && (
              <button
                type="button"
                className="kma-notif-clear-all"
                onClick={handleDeleteAll}
                title="Xóa tất cả thông báo"
              >
                <svg
                  width="13"
                  height="13"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                >
                  <polyline points="3 6 5 6 21 6" />
                  <path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6" />
                  <path d="M10 11v6" />
                  <path d="M14 11v6" />
                </svg>
                Xóa tất cả
              </button>
            )}
          </div>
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
              >
                <button
                  type="button"
                  className="kma-notif-item-btn"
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
                </button>
                <div className="kma-notif-item-actions">
                  <button
                    type="button"
                    className="kma-notif-delete-btn"
                    title="Xóa thông báo"
                    aria-label="Xóa thông báo"
                    onClick={(e) => handleDeleteOne(e, item.id)}
                  >
                    <svg
                      width="14"
                      height="14"
                      viewBox="0 0 24 24"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="2.4"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    >
                      <line x1="18" y1="6" x2="6" y2="18" />
                      <line x1="6" y1="6" x2="18" y2="18" />
                    </svg>
                  </button>
                </div>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
}
