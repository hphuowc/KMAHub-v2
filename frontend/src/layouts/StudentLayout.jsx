import { Suspense, useState } from 'react';
import { Link, NavLink, Outlet, useNavigate } from 'react-router-dom';
import LiveClock from '../components/LiveClock.jsx';
import NotificationPopover from '../components/NotificationPopover.jsx';
import ProtectedImage from '../components/ProtectedImage.jsx';
import { useAuth } from '../context/AuthContext.jsx';
import { extractCohort } from '../core/listUtils.js';

export default function StudentLayout() {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const { user, logout } = useAuth();
  const navigate = useNavigate();

  const displayName = user.userName || 'Sinh viên KMA';
  const studentId = user.userId || '';
  const rawCohort = extractCohort({ cohort: user.cohort, student_code: studentId }) || 'KMA';
  const cohortLabel = String(rawCohort).trim().split(/\s+/)[0] || 'KMA';
  const avatarChar = (displayName.trim().split(/\s+/).pop() || 'S').charAt(0).toUpperCase();

  const handleLogout = (e) => {
    e.preventDefault();
    logout(false);
    navigate('/login');
  };

  return (
    <>
      <header className={`navbar${mobileMenuOpen ? ' open' : ''}`}>
        <div className="navbar-left">
          <Link to="/student/home" className="navbar-brand" onClick={() => setMobileMenuOpen(false)}>
            <img
              src="/images/kma-logo.png"
              alt="Logo Học viện Kỹ thuật Mật mã"
              className="navbar-brand-logo"
            />
            <div>
              KMA <span>Hub</span>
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

        <nav className="navbar-nav" onClick={() => setMobileMenuOpen(false)}>
          <NavLink to="/student/home" className={({ isActive }) => (isActive ? 'active' : '')}>
            Trang chủ
          </NavLink>
          <NavLink
            to="/student/my-events"
            className={({ isActive }) => (isActive ? 'active' : '')}
          >
            Sự kiện của tôi
          </NavLink>
          <NavLink
            to="/student/attendance"
            className={({ isActive }) => (isActive ? 'active' : '')}
          >
            Điểm danh
          </NavLink>
          <NavLink to="/student/history" className={({ isActive }) => (isActive ? 'active' : '')}>
            Lịch sử
          </NavLink>
          <NavLink to="/student/makeup" className={({ isActive }) => (isActive ? 'active' : '')}>
            Điểm danh bù
          </NavLink>
          <NavLink
            to="/student/activity-logs"
            className={({ isActive }) => (isActive ? 'active' : '')}
          >
            Nhật ký hoạt động
          </NavLink>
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
                  style={{ width: '100%', height: '100%', objectFit: 'cover', objectPosition: 'center 22%', display: 'block' }}
                  fallback={<span>{avatarChar}</span>}
                />
              ) : (
                avatarChar
              )}
            </div>
            <div className="navbar-profile-info">
              <div style={{ fontSize: 13, fontWeight: 700, lineHeight: 1.25 }}>{displayName}</div>
              <div style={{ fontSize: 12, color: 'var(--color-text-muted)', lineHeight: 1.25 }}>
                {studentId ? `${studentId} | ${cohortLabel}` : cohortLabel}
              </div>
            </div>
          </NavLink>
          <button type="button" className="btn btn-ghost btn-sm" onClick={handleLogout}>
            Đăng xuất
          </button>
        </div>
      </header>

      <main className="page-content">
        <Suspense
          fallback={
            <div
              style={{
                minHeight: '40vh',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                color: 'var(--color-text-muted)',
                fontSize: 14,
                fontWeight: 600,
              }}
            >
              Đang tải trang...
            </div>
          }
        >
          <Outlet />
        </Suspense>
      </main>
    </>
  );
}
