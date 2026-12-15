import { Suspense, useEffect, useRef, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import LiveClock from '../components/LiveClock.jsx';
import NotificationPopover from '../components/NotificationPopover.jsx';
import ProtectedImage from '../components/ProtectedImage.jsx';
import LiquidTabIndicator from '../components/LiquidTabIndicator.jsx';
import RouteLoader from '../components/RouteLoader.jsx';
import { useAuth } from '../context/AuthContext.jsx';
import { extractCohort } from '../core/listUtils.js';

export default function StudentLayout() {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const topNavRef = useRef(null);
  const bottomNavRef = useRef(null);
  const { user, logout } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();

  useEffect(() => {
    setMobileMenuOpen(false);
  }, [location.pathname]);

  useEffect(() => {
    const mql = window.matchMedia('(max-width: 1024px)');
    const handleViewportChange = () => {
      if (!mql.matches || window.innerWidth > 1023) {
        setMobileMenuOpen(false);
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
    if (!mobileMenuOpen) return undefined;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') setMobileMenuOpen(false);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [mobileMenuOpen]);

  const displayName = user.userName || 'Sinh viên KMA';
  const studentId = user.userId || '';
  const rawCohort = extractCohort({ cohort: user.cohort, student_code: studentId }) || 'KMA';
  const cohortLabel = String(rawCohort).trim().split(/\s+/)[0] || 'KMA';
  const avatarChar = (displayName.trim().split(/\s+/).pop() || 'S').charAt(0).toUpperCase();

  const isHomeActive =
    location.pathname === '/student/home' ||
    (location.pathname.startsWith('/student/events/') && location.state?.from !== 'my-events');
  const isMyEventsActive =
    location.pathname === '/student/my-events' ||
    (location.pathname.startsWith('/student/events/') && location.state?.from === 'my-events');

  const handleLogout = (e) => {
    e.preventDefault();
    logout();
    navigate('/login');
  };

  const navActiveKey = `${location.pathname}|${location.state?.from || ''}`;

  return (
    <div className="student-shell">
      <header className={`navbar${mobileMenuOpen ? ' open' : ''}`}>
        <div className="navbar-inner">
          <div className="navbar-left">
            <Link to="/student/home" className="navbar-brand" onClick={() => setMobileMenuOpen(false)}>
              <img
                src="/images/kma-logo.webp"
                alt="Logo Học viện Kỹ thuật Mật mã"
                className="navbar-brand-logo"
              />
              <div>
                KMA Hub
                <div className="navbar-brand-sub">Học viện Kỹ thuật Mật mã</div>
              </div>
            </Link>

            <button
              type="button"
              className="mobile-menu-btn"
              onClick={() => setMobileMenuOpen((prev) => !prev)}
              aria-label={mobileMenuOpen ? 'Đóng trình đơn' : 'Mở trình đơn'}
              aria-expanded={mobileMenuOpen}
            >
              <span className="hamburger-lines" aria-hidden="true">
                <span />
                <span />
                <span />
              </span>
            </button>
          </div>

          <nav ref={topNavRef} className="navbar-nav" onClick={() => setMobileMenuOpen(false)}>
            <LiquidTabIndicator
              containerRef={topNavRef}
              activeKey={navActiveKey}
              activeSelector="a.active"
              itemSelector="a"
              variant="navbar"
              padY={11}
            />
            <NavLink to="/student/home" className={() => (isHomeActive ? 'active' : '')}>
              Trang chủ
            </NavLink>
            <NavLink to="/student/my-events" className={() => (isMyEventsActive ? 'active' : '')}>
              Sự kiện của tôi
            </NavLink>
            <NavLink
              to="/student/attendance"
              className={({ isActive }) => (isActive ? 'active' : '')}
            >
              Điểm danh
            </NavLink>
            <NavLink to="/student/history" className={({ isActive }) => (isActive ? 'active' : '')}>
              Lịch sử &amp; ĐRL
            </NavLink>
            <NavLink to="/student/makeup" className={({ isActive }) => (isActive ? 'active' : '')}>
              Điểm danh bù
            </NavLink>
            <button
              type="button"
              className="student-drawer-logout"
              onClick={(e) => {
                setMobileMenuOpen(false);
                handleLogout(e);
              }}
            >
              Đăng xuất
            </button>
          </nav>

          <div className="navbar-user">
            <LiveClock />
            <NotificationPopover role="student" />
            <NavLink
              to="/student/account"
              className={({ isActive }) => `navbar-profile-link${isActive ? ' active' : ''}`}
              title="Xem thông tin cá nhân"
              onClick={() => setMobileMenuOpen(false)}
            >
              <div className="avatar" style={{ overflow: 'hidden' }}>
                {user.avatarUrl ? (
                  <ProtectedImage
                    src={user.avatarUrl}
                    alt={displayName}
                    thumbSize={128}
                    style={{
                      width: '100%',
                      height: '100%',
                      objectFit: 'cover',
                      objectPosition: 'center 22%',
                      display: 'block',
                    }}
                    fallback={<span>{avatarChar}</span>}
                  />
                ) : (
                  avatarChar
                )}
              </div>
              <div className="navbar-profile-info">
                <div style={{ fontSize: 13, fontWeight: 600, lineHeight: 1.25 }}>{displayName}</div>
                <div style={{ fontSize: 12, color: 'var(--color-text-muted)', lineHeight: 1.25 }}>
                  {studentId ? `${studentId} · ${cohortLabel}` : cohortLabel}
                </div>
              </div>
            </NavLink>
            <button
              type="button"
              className="btn btn-ghost btn-sm student-topbar-logout"
              onClick={handleLogout}
            >
              Đăng xuất
            </button>
            <button
              type="button"
              className="student-mobile-logout-icon"
              onClick={handleLogout}
              aria-label="Đăng xuất"
              title="Đăng xuất"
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
                aria-hidden="true"
              >
                <path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4" />
                <polyline points="16 17 21 12 16 7" />
                <line x1="21" y1="12" x2="9" y2="12" />
              </svg>
            </button>
          </div>
        </div>
      </header>

      <main className="page-content">
        <Suspense fallback={<RouteLoader />}>
          <Outlet />
        </Suspense>
      </main>

      <nav ref={bottomNavRef} className="student-bottom-nav" aria-label="Điều hướng di động">
        <LiquidTabIndicator
          containerRef={bottomNavRef}
          activeKey={navActiveKey}
          activeSelector=".student-bottom-nav-item.active"
          itemSelector=".student-bottom-nav-item"
          ignoreSelector=".student-bottom-nav-center"
          variant="bottom-nav"
          padX={-2}
          padY={2}
        />
        <NavLink
          to="/student/home"
          className={() => `student-bottom-nav-item${isHomeActive ? ' active' : ''}`}
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
            <polyline points="9 22 9 12 15 12 15 22" />
          </svg>
          <span>Trang chủ</span>
        </NavLink>

        <NavLink
          to="/student/my-events"
          className={() => `student-bottom-nav-item${isMyEventsActive ? ' active' : ''}`}
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="3" y="4" width="18" height="18" rx="2" ry="2" />
            <line x1="16" y1="2" x2="16" y2="6" />
            <line x1="8" y1="2" x2="8" y2="6" />
            <line x1="3" y1="10" x2="21" y2="10" />
          </svg>
          <span>Sự kiện</span>
        </NavLink>

        <NavLink
          to="/student/attendance"
          className={({ isActive }) =>
            `student-bottom-nav-item student-bottom-nav-center${isActive ? ' active' : ''}`
          }
        >
          <span className="student-bottom-nav-center-btn" aria-hidden="true">
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M3 7V5a2 2 0 0 1 2-2h2" />
              <path d="M17 3h2a2 2 0 0 1 2 2v2" />
              <path d="M21 17v2a2 2 0 0 1-2 2h-2" />
              <path d="M7 21H5a2 2 0 0 1-2-2v-2" />
              <rect x="7" y="7" width="10" height="10" rx="1.5" />
            </svg>
          </span>
          <span>Điểm danh</span>
        </NavLink>

        <NavLink
          to="/student/history"
          className={({ isActive }) => `student-bottom-nav-item${isActive ? ' active' : ''}`}
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="10" />
            <polyline points="12 6 12 12 16 14" />
          </svg>
          <span>Lịch sử</span>
        </NavLink>

        <NavLink
          to="/student/makeup"
          className={({ isActive }) => `student-bottom-nav-item${isActive ? ' active' : ''}`}
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
            <polyline points="14 2 14 8 20 8" />
            <line x1="9" y1="15" x2="15" y2="15" />
            <line x1="12" y1="12" x2="12" y2="18" />
          </svg>
          <span>Bù ĐRL</span>
        </NavLink>
      </nav>
    </div>
  );
}
