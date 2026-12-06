import { useMemo } from 'react';
import { useLocation } from 'react-router-dom';
import DashboardSidebarLayout from './DashboardSidebarLayout.jsx';
import { useAuth } from '../context/AuthContext.jsx';

export default function BtcLayout() {
  const { user } = useAuth();
  const location = useLocation();

  const isEventsActive =
    location.pathname.startsWith('/btc/events') ||
    location.pathname.startsWith('/btc/event-create');

  const navItems = useMemo(
    () => [
      {
        to: '/btc/dashboard',
        label: 'Tổng quan',
        icon: (
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="3" width="7" height="7" />
            <rect x="14" y="3" width="7" height="7" />
            <rect x="14" y="14" width="7" height="7" />
            <rect x="3" y="14" width="7" height="7" />
          </svg>
        ),
      },
      {
        to: '/btc/events',
        label: 'Quản lý sự kiện',
        isActiveOverride: isEventsActive,
        icon: (
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <rect x="3" y="4" width="18" height="18" rx="2" ry="2" />
            <line x1="16" y1="2" x2="16" y2="6" />
            <line x1="8" y1="2" x2="8" y2="6" />
            <line x1="3" y1="10" x2="21" y2="10" />
          </svg>
        ),
      },
      {
        to: '/btc/registrants',
        label: 'Danh sách đăng ký',
        icon: (
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M17 21v-2a4 4 0 0 0-4-4H5a4 4 0 0 0-4 4v2" />
            <circle cx="9" cy="7" r="4" />
            <path d="M23 21v-2a4 4 0 0 0-3-3.87" />
            <path d="M16 3.13a4 4 0 0 1 0 7.75" />
          </svg>
        ),
      },
      {
        to: '/btc/attendance',
        label: 'Điểm danh & Duyệt bù',
        icon: (
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
            <polyline points="22 4 12 14.01 9 11.01" />
          </svg>
        ),
      },
      {
        to: '/btc/reports',
        label: 'Thống kê & Báo cáo',
        icon: (
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <line x1="18" y1="20" x2="18" y2="10" />
            <line x1="12" y1="20" x2="12" y2="4" />
            <line x1="6" y1="20" x2="6" y2="14" />
          </svg>
        ),
      },
      {
        to: '/btc/activity-logs',
        label: 'Nhật ký hoạt động',
        icon: (
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
            <polyline points="14 2 14 8 20 8" />
            <line x1="16" y1="13" x2="8" y2="13" />
            <line x1="16" y1="17" x2="8" y2="17" />
          </svg>
        ),
      },
    ],
    [isEventsActive]
  );

  const displayName = user.userName || 'Ban Tổ Chức KMA';
  const displaySub = user.email || user.userId || 'btc_doantruong@actvn.edu.vn';

  return (
    <DashboardSidebarLayout
      role="btc"
      navItems={navItems}
      profileTo="/btc/account"
      profileTitle="Xem hồ sơ Ban Tổ Chức"
      profileAvatar="BTC"
      displayName={displayName}
      displaySub={displaySub}
      topbarTitleDesktop="Ban Tổ Chức sự kiện · KMA Hub"
      topbarTitleMobile="Ban Tổ Chức"
    />
  );
}
