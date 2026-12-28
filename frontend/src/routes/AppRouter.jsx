import { Fragment, lazy, Suspense } from 'react';
import { Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { useAuth, getHomePathForRole, getAccountPathForRole } from '../context/AuthContext.jsx';
import RouteLoader from '../components/RouteLoader.jsx';

import LoginPage from '../pages/auth/LoginPage.jsx';
import ForbiddenPage from '../pages/common/ForbiddenPage.jsx';
import NotFoundPage from '../pages/common/NotFoundPage.jsx';

const StudentLayout = lazy(() => import('../layouts/StudentLayout.jsx'));
const BtcLayout = lazy(() => import('../layouts/BtcLayout.jsx'));
const AdminLayout = lazy(() => import('../layouts/AdminLayout.jsx'));

const AccountInfoPage = lazy(() => import('../pages/common/AccountInfoPage.jsx'));
const ActivityLogsPage = lazy(() => import('../pages/common/ActivityLogsPage.jsx'));
const PublicEventPreviewPage = lazy(() => import('../pages/public/PublicEventPreviewPage.jsx'));

const StudentHomePage = lazy(() => import('../pages/student/HomePage.jsx'));
const StudentMyEventsPage = lazy(() => import('../pages/student/MyEventsPage.jsx'));
const StudentEventDetailPage = lazy(() => import('../pages/student/EventDetailPage.jsx'));
const StudentAttendancePage = lazy(() => import('../pages/student/AttendancePage.jsx'));
const StudentHistoryPage = lazy(() => import('../pages/student/HistoryPage.jsx'));
const StudentMakeupPage = lazy(() => import('../pages/student/MakeupPage.jsx'));

const BtcDashboardPage = lazy(() => import('../pages/btc/DashboardPage.jsx'));
const BtcEventsPage = lazy(() => import('../pages/btc/EventsPage.jsx'));
const BtcEventCreatePage = lazy(() => import('../pages/btc/EventCreatePage.jsx'));
const BtcRegistrantsPage = lazy(() => import('../pages/btc/RegistrantsPage.jsx'));
const BtcAttendancePage = lazy(() => import('../pages/btc/AttendancePage.jsx'));
const BtcKioskQrPage = lazy(() => import('../pages/btc/KioskQrPage.jsx'));
const BtcReportsPage = lazy(() => import('../pages/btc/ReportsPage.jsx'));

const AdminDashboardPage = lazy(() => import('../pages/admin/DashboardPage.jsx'));
const AdminUsersPage = lazy(() => import('../pages/admin/UsersPage.jsx'));
const AdminEventsPage = lazy(() => import('../pages/admin/EventsPage.jsx'));
const AdminCategoriesPage = lazy(() => import('../pages/admin/CategoriesPage.jsx'));
const AdminLocationsPage = lazy(() => import('../pages/admin/LocationsPage.jsx'));
const AdminAuditLogsPage = lazy(() => import('../pages/admin/AuditLogsPage.jsx'));
const AdminSystemPage = lazy(() => import('../pages/admin/SystemPage.jsx'));

function RequireAuth({ allowedRoles, children }) {
  const { user, bootstrapping } = useAuth();
  const location = useLocation();

  if (bootstrapping) {
    return <RouteLoader />;
  }

  if (!user.isAuthenticated) {
    return <Navigate to="/login" state={{ from: location.pathname + location.search }} replace />;
  }

  if (allowedRoles && !allowedRoles.includes(user.role)) {
    return <ForbiddenPage />;
  }

  // R2-DEC-02: Enforce first-login password change for accounts initialized/reset with a one-time temporary password
  const accountPath = getAccountPathForRole(user.role);
  if (user.mustChangePassword && location.pathname !== accountPath) {
    return <Navigate to={accountPath} replace />;
  }

  return <Fragment key={user.dbUserId || 'anon'}>{children}</Fragment>;
}

function RootRedirect() {
  const { user, bootstrapping } = useAuth();
  if (bootstrapping) {
    return <RouteLoader />;
  }
  if (user.isAuthenticated) {
    return <Navigate to={getHomePathForRole(user.role)} replace />;
  }
  return <Navigate to="/login" replace />;
}

function DirectAccountRedirect() {
  const { user, bootstrapping } = useAuth();
  if (bootstrapping) {
    return <RouteLoader />;
  }
  if (!user.isAuthenticated) return <Navigate to="/login" replace />;
  if (user.role === 'btc') return <Navigate to="/btc/account" replace />;
  if (user.role === 'admin') return <Navigate to="/admin/account" replace />;
  return <Navigate to="/student/account" replace />;
}

export default function AppRouter() {
  return (
    <Suspense fallback={<RouteLoader />}>
      <Routes>
      <Route path="/" element={<RootRedirect />} />
      <Route path="/login" element={<LoginPage />} />
      <Route path="/events/:eventId" element={<PublicEventPreviewPage />} />
      <Route path="/403" element={<ForbiddenPage />} />

      {/* Phân hệ Sinh viên */}
      <Route
        path="/student"
        element={
          <RequireAuth allowedRoles={['student']}>
            <StudentLayout />
          </RequireAuth>
        }
      >
        <Route index element={<Navigate to="home" replace />} />
        <Route path="home" element={<StudentHomePage />} />
        <Route path="my-events" element={<StudentMyEventsPage />} />
        <Route path="events/:eventId" element={<StudentEventDetailPage />} />
        <Route path="attendance" element={<StudentAttendancePage />} />
        <Route path="history" element={<StudentHistoryPage />} />
        <Route path="makeup" element={<StudentMakeupPage />} />
        <Route path="activity-logs" element={<ActivityLogsPage roleOverride="student" />} />
        <Route path="account" element={<AccountInfoPage roleOverride="student" />} />
      </Route>

      {/* Màn hình chiếu Kiosk QR toàn màn hình cho Hội trường (BTC / Admin) */}
      <Route
        path="/btc/events/:eventId/kiosk"
        element={
          <RequireAuth allowedRoles={['btc', 'admin']}>
            <BtcKioskQrPage />
          </RequireAuth>
        }
      />

      {/* Phân hệ Ban Tổ Chức */}
      <Route
        path="/btc"
        element={
          <RequireAuth allowedRoles={['btc']}>
            <BtcLayout />
          </RequireAuth>
        }
      >
        <Route index element={<Navigate to="dashboard" replace />} />
        <Route path="dashboard" element={<BtcDashboardPage />} />
        <Route path="events" element={<BtcEventsPage />} />
        <Route path="events/:eventId/edit" element={<BtcEventCreatePage />} />
        <Route path="event-create" element={<BtcEventCreatePage />} />
        <Route path="registrants" element={<BtcRegistrantsPage />} />
        <Route path="attendance" element={<BtcAttendancePage />} />
        <Route path="reports" element={<BtcReportsPage />} />
        <Route path="activity-logs" element={<ActivityLogsPage roleOverride="btc" />} />
        <Route path="account" element={<AccountInfoPage roleOverride="btc" />} />
      </Route>

      {/* Phân hệ Quản trị viên */}
      <Route
        path="/admin"
        element={
          <RequireAuth allowedRoles={['admin']}>
            <AdminLayout />
          </RequireAuth>
        }
      >
        <Route index element={<Navigate to="dashboard" replace />} />
        <Route path="dashboard" element={<AdminDashboardPage />} />
        <Route path="users" element={<AdminUsersPage />} />
        <Route path="events" element={<AdminEventsPage />} />
        <Route path="reports" element={<BtcReportsPage />} />
        <Route path="categories" element={<AdminCategoriesPage />} />
        <Route path="locations" element={<AdminLocationsPage />} />
        <Route path="audit-logs" element={<AdminAuditLogsPage />} />
        <Route path="system" element={<AdminSystemPage />} />
        <Route path="account" element={<AccountInfoPage roleOverride="admin" />} />
      </Route>

      <Route path="/account" element={<DirectAccountRedirect />} />
      <Route path="*" element={<NotFoundPage />} />
      </Routes>
    </Suspense>
  );
}
