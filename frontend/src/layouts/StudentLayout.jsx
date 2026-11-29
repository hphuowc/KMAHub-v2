import { useState } from 'react';
import { Link, NavLink, Outlet, useNavigate } from 'react-router-dom';
import LiveClock from '../components/LiveClock.jsx';
import NotificationPopover from '../components/NotificationPopover.jsx';
import ProtectedImage from '../components/ProtectedImage.jsx';
import { useAuth } from '../context/AuthContext.jsx';

export default function StudentLayout() {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);
  const { user, logout } = useAuth();
  const navigate = useNavigate();

  const displayName = user.userName || 'Sinh viên KMA';
  const studentId = user.userId || 'AT180123';
  const rawCohort =
    user.cohort || (/^[A-Z]{2}\d{2}/i.test(studentId) ? studentId.slice(0, 4).toUpperCase() : 'KMA');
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
          <Link to="/student/home" className="navbar-brand">
            <img
              src="/images/kma-logo.png"
              alt="Logo Học viện Kỹ thuật Mật mã"
              className="navbar-brand-logo"
            />
            <div>
              KMA <span>Hub</span>
              <div
                style={{
                  fontSize: 11,
                  fontWeight: 500,
                  color: 'var(--color-text-muted)',
                  lineHeight: 1.1,
                }}
              >
                Học viện Kỹ thuật Mật mã
              </div>
            </div>
          </Link>

          <button
            type="button"
            className="mobile-menu-btn"
            onClick={() => setMobileMenuOpen((prev) => !prev)}
            aria-label="Mở trình đơn"
          >
            <svg
              width="22"
              height="22"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
            >
              <line x1="3" y1="6" x2="21" y2="6" />
              <line x1="3" y1="12" x2="21" y2="12" />
              <line x1="3" y1="18" x2="21" y2="18" />
            </svg>
          </button>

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
          </nav>
        </div>

        <div className="navbar-user">
          <LiveClock />
          <NotificationPopover role="student" />
          <NavLink
            to="/student/account"
            className={({ isActive }) => `navbar-profile-link${isActive ? ' active' : ''}`}
            title="Xem thông tin cá nhân"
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
            <div>
              <div style={{ fontSize: 13, fontWeight: 700, lineHeight: 1.25 }}>{displayName}</div>
              <div style={{ fontSize: 12, color: 'var(--color-text-muted)', lineHeight: 1.25 }}>
                {studentId} • {cohortLabel}
              </div>
            </div>
          </NavLink>
          <a href="/login" className="btn btn-ghost btn-sm" onClick={handleLogout}>
            Đăng xuất
          </a>
        </div>
      </header>

      <main className="page-content">
        <Outlet />
      </main>
    </>
  );
}
