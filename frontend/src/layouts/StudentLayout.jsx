import { useMemo } from 'react';
import { useLocation } from 'react-router-dom';
import DashboardSidebarLayout from './DashboardSidebarLayout.jsx';
import ProtectedImage from '../components/ProtectedImage.jsx';
import { useAuth } from '../context/AuthContext.jsx';
import { extractCohort } from '../core/listUtils.js';

export default function StudentLayout() {
  const { user } = useAuth();
  const location = useLocation();

  const isHomeActive =
    location.pathname === '/student/home' ||
    (location.pathname.startsWith('/student/events/') && location.state?.from !== 'my-events');
  const isMyEventsActive =
    location.pathname === '/student/my-events' ||
    (location.pathname.startsWith('/student/events/') && location.state?.from === 'my-events');

  const navItems = useMemo(
    () => [
      {
        to: '/student/home',
        label: 'Trang chủ',
        isActiveOverride: isHomeActive,
        icon: (
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M3 9l9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z" />
            <polyline points="9 22 9 12 15 12 15 22" />
          </svg>
        ),
      },
      {
        to: '/student/my-events',
        label: 'Sự kiện của tôi',
        isActiveOverride: isMyEventsActive,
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
        to: '/student/attendance',
        label: 'Điểm danh',
        icon: (
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M22 11.08V12a10 10 0 1 1-5.93-9.14" />
            <polyline points="22 4 12 14.01 9 11.01" />
          </svg>
        ),
      },
      {
        to: '/student/history',
        label: 'Lịch sử & ĐRL',
        icon: (
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="10" />
            <polyline points="12 6 12 12 16 14" />
          </svg>
        ),
      },
      {
        to: '/student/makeup',
        label: 'Điểm danh bù',
        icon: (
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
            <polyline points="14 2 14 8 20 8" />
            <line x1="12" y1="18" x2="12" y2="12" />
            <line x1="9" y1="15" x2="15" y2="15" />
          </svg>
        ),
      },
      {
        to: '/student/activity-logs',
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
    [isHomeActive, isMyEventsActive]
  );

  const displayName = user.userName || 'Sinh viên KMA';
  const studentId = user.userId || '';
  const rawCohort = extractCohort({ cohort: user.cohort, student_code: studentId }) || 'KMA';
  const cohortLabel = String(rawCohort).trim().split(/\s+/)[0] || 'KMA';
  const displaySub = studentId ? `${studentId} · ${cohortLabel}` : cohortLabel;
  const avatarChar = (displayName.trim().split(/\s+/).pop() || 'S').charAt(0).toUpperCase();

  const profileAvatar = user.avatarUrl ? (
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
  );

  return (
    <DashboardSidebarLayout
      role="student"
      navItems={navItems}
      profileTo="/student/account"
      profileTitle="Xem thông tin cá nhân"
      profileAvatar={profileAvatar}
      displayName={displayName}
      displaySub={displaySub}
      topbarTitleDesktop="Cổng Sinh viên · KMA Hub"
      topbarTitleMobile="Sinh viên KMA"
    />
  );
}
