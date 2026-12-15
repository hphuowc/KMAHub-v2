import { Suspense, useEffect, useState } from 'react';
import { NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import LiveClock from '../components/LiveClock.jsx';
import NotificationPopover from '../components/NotificationPopover.jsx';
import RouteLoader from '../components/RouteLoader.jsx';
import { useAuth } from '../context/AuthContext.jsx';

export default function DashboardSidebarLayout({
  role,
  navItems,
  profileTo,
  profileTitle,
  profileAvatar,
  displayName,
  displaySub,
  topbarTitleDesktop,
  topbarTitleMobile,
}) {
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const { logout } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();

  useEffect(() => {
    setSidebarOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    const mql = window.matchMedia('(max-width: 1024px)');
    const handleViewportChange = () => {
      if (!mql.matches || window.innerWidth > 768) {
        setSidebarOpen(false);
      }
    };
    if (typeof mql.addEventListener === 'function') {
      mql.addEventListener('change', handleViewportChange);
    } else if (typeof mql.addListener === 'function') {
      mql.addListener(handleViewportChange);
    }
    window.addEventListener('resize', handleViewportChange);
    return () => {
      if (typeof mql.removeEventListener === 'function') {
        mql.removeEventListener('change', handleViewportChange);
      } else if (typeof mql.removeListener === 'function') {
        mql.removeListener(handleViewportChange);
      }
      window.removeEventListener('resize', handleViewportChange);
    };
  }, []);

  useEffect(() => {
    if (!sidebarOpen) return undefined;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') setSidebarOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [sidebarOpen]);

  const handleLogout = (e) => {
    e.preventDefault();
    logout();
    navigate('/login');
  };

  return (
    <div className="layout-btc">
      <div
        className={`mobile-overlay${sidebarOpen ? ' open' : ''}`}
        onClick={() => setSidebarOpen(false)}
        aria-hidden="true"
      />
      <aside className={`sidebar${sidebarOpen ? ' open' : ''}`}>
        <div className="sidebar-brand">
          <img
            src="/images/kma-logo.webp"
            alt="Logo Học viện Kỹ thuật Mật mã"
            className="sidebar-brand-logo"
          />
          <div>
            <h2>KMA Hub</h2>
            <p>Học viện Kỹ thuật Mật mã</p>
          </div>
        </div>

        <nav className="sidebar-nav" onClick={() => setSidebarOpen(false)}>
          {navItems.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              className={({ isActive }) => {
                const active =
                  typeof item.isActiveOverride === 'boolean' ? item.isActiveOverride : isActive;
                return `sidebar-link${active ? ' active' : ''}`;
              }}
            >
              <span className="icon">{item.icon}</span>
              <span>{item.label}</span>
            </NavLink>
          ))}
        </nav>

        <div className="sidebar-footer">
          <NavLink
            to={profileTo}
            className={({ isActive }) => `sidebar-profile-card${isActive ? ' active' : ''}`}
            title={profileTitle}
            onClick={() => setSidebarOpen(false)}
          >
            <div className="sidebar-profile-avatar">{profileAvatar}</div>
            <div className="sidebar-profile-info">
              <div className="sidebar-profile-name">{displayName}</div>
              <div className="sidebar-profile-sub">{displaySub}</div>
            </div>
          </NavLink>

          <button
            type="button"
            className="sidebar-link sidebar-logout-btn"
            style={{ color: 'rgba(255, 255, 255, 0.82)' }}
            onClick={(e) => {
              setSidebarOpen(false);
              handleLogout(e);
            }}
          >
            <span className="icon">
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
                <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
                <polyline points="16 17 21 12 16 7" />
                <line x1="21" y1="12" x2="9" y2="12" />
              </svg>
            </span>
            <span>Đăng xuất</span>
          </button>
        </div>
      </aside>

      <div className="btc-main">
        <div className="btc-topbar">
          <div style={{ display: 'flex', alignItems: 'center', gap: 14, minWidth: 0 }}>
            <button
              type="button"
              className="mobile-menu-btn"
              onClick={() => setSidebarOpen((prev) => !prev)}
              aria-label="Mở thanh điều hướng"
              aria-expanded={sidebarOpen}
            >
              <svg
                width="22"
                height="22"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
              >
                <line x1="3" y1="12" x2="21" y2="12" />
                <line x1="3" y1="6" x2="21" y2="6" />
                <line x1="3" y1="18" x2="21" y2="18" />
              </svg>
            </button>
            <div
              style={{
                fontSize: 14,
                fontWeight: 700,
                color: 'var(--color-text-primary)',
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                minWidth: 0,
                whiteSpace: 'nowrap',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
              }}
            >
              <span className="topbar-title-desktop" style={{ overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {topbarTitleDesktop}
              </span>
              <span className="topbar-title-mobile">{topbarTitleMobile}</span>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 12, flexShrink: 0 }}>
            <LiveClock />
            <NotificationPopover role={role} />
          </div>
        </div>

        <div className="btc-content">
          <Suspense fallback={<RouteLoader />}>
            <Outlet />
          </Suspense>
        </div>
      </div>
    </div>
  );
}
