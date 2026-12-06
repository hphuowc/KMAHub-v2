import { Suspense, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import LiveClock from '../components/LiveClock.jsx';
import NotificationPopover from '../components/NotificationPopover.jsx';
import ProtectedImage from '../components/ProtectedImage.jsx';
import { useAuth } from '../context/AuthContext.jsx';
import { extractCohort } from '../core/listUtils.js';

export default function StudentLayout() {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const { user, logout } = useAuth();
  const location = useLocation();
  const navigate = useNavigate();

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
    logout(false);
    navigate('/login');
  };

  return (
    <div className="student-shell">
      <div className="student-top-strip">
        <div className="student-top-strip-inner">
          <div className="student-top-strip-brand">
            <span className="student-top-strip-desktop">
              HỌC VIỆN KỸ THUẬT MẬT MÃ · Cổng Sự kiện &amp; Điểm danh Sinh viên
            </span>
            <span className="student-top-strip-mobile">Học viện Kỹ thuật Mật mã</span>
          </div>
          <LiveClock />
        </div>
      </div>

      <header className={`navbar${mobileMenuOpen ? ' open' : ''}`}>
        <div className="navbar-inner">
          <div className="navbar-left">
            <Link to="/student/home" className="navbar-brand" onClick={() => setMobileMenuOpen(false)}>
              <img
                src="/images/kma-logo.png"
                alt="Logo Học viện Kỹ thuật Mật mã"
                className="navbar-brand-logo"
              />
              <div>
                KMA Hub
                <div className="navbar-brand-sub">Cổng Sinh viên</div>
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

          <nav className="navbar-nav" onClick={() => setMobileMenuOpen(false)}>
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
          </div>
        </div>
      </header>

      <main className="page-content">
        <Suspense
          fallback={
            <div className="kma-route-loader" role="status" aria-live="polite">
              <span className="kma-route-spinner" aria-hidden="true" />
              <span>Đang tải...</span>
            </div>
          }
        >
          <Outlet />
        </Suspense>
      </main>
    </div>
  );
}
