import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth, getHomePathForRole } from '../../context/AuthContext.jsx';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import { KmaApi, isAbortError } from '../../core/api.js';
import { formatDateTimeVN } from '../../core/dataStore.js';
import { LOGIN_STATUS_META, formatMetaSeparator } from '../../core/listUtils.js';
import { useClientPagination } from '../../hooks/useClientPagination.js';
import Modal from '../../components/Modal.jsx';
import Pagination from '../../components/Pagination.jsx';
import LoadErrorState from '../../components/LoadErrorState.jsx';
import ProtectedImage from '../../components/ProtectedImage.jsx';
import MonthYearFilter, {
  extractAvailableYears,
  matchesMonthYear,
} from '../../components/MonthYearFilter.jsx';

export default function AccountInfoPage({ roleOverride }) {
  const { user, logoutAll, refreshProfile, updateSessionToken } = useAuth();
  const { toast, confirm } = useFeedback();
  const navigate = useNavigate();

  const role = roleOverride || user.role || 'student';
  const isStudentMode = role === 'student';

  const [passwordModalOpen, setPasswordModalOpen] = useState(false);
  const [oldPassword, setOldPassword] = useState('');
  const [newPassword, setNewPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showOldPw, setShowOldPw] = useState(false);
  const [showNewPw, setShowNewPw] = useState(false);
  const [showConfirmPw, setShowConfirmPw] = useState(false);
  const [pwError, setPwError] = useState('');
  const [savingPw, setSavingPw] = useState(false);

  // Personal Login Session History (IP, device, timestamp, status)
  const [loginHistory, setLoginHistory] = useState([]);
  const [loadingLogins, setLoadingLogins] = useState(true);
  const [loginLoadError, setLoginLoadError] = useState('');
  const [loginSearch, setLoginSearch] = useState('');
  const [loginMonth, setLoginMonth] = useState('');
  const [loginYear, setLoginYear] = useState('');
  const loginReqSeqRef = useRef(0);
  const loginAbortRef = useRef(null);

  const loadLoginHistory = useCallback(async () => {
    if (loginAbortRef.current) loginAbortRef.current.abort();
    const controller = new AbortController();
    loginAbortRef.current = controller;
    const reqId = ++loginReqSeqRef.current;
    setLoadingLogins(true);
    setLoginLoadError('');
    try {
      const res = await KmaApi.get('/auth/login-history?limit=200', {
        signal: controller.signal,
      });
      if (loginReqSeqRef.current !== reqId) return;
      if (Array.isArray(res)) setLoginHistory(res);
    } catch (err) {
      if (isAbortError(err) || loginReqSeqRef.current !== reqId) return;
      const msg = err?.message || 'Không thể tải lịch sử phiên đăng nhập.';
      setLoginLoadError(msg);
      toast.error(msg);
    } finally {
      if (loginReqSeqRef.current === reqId) setLoadingLogins(false);
      if (loginAbortRef.current === controller) loginAbortRef.current = null;
    }
  }, [toast]);

  useEffect(() => {
    if (role === 'btc') document.title = 'Hồ sơ Ban Tổ Chức — KMA Hub';
    else if (role === 'admin') document.title = 'Hồ sơ Quản trị viên — KMA Hub';
    else document.title = 'Thông tin sinh viên — KMA Hub';
    refreshProfile();
  }, [role, refreshProfile]);

  useEffect(() => {
    if (user.mustChangePassword) {
      setLoadingLogins(false);
      return undefined;
    }
    loadLoginHistory();
    return () => {
      if (loginAbortRef.current) {
        loginAbortRef.current.abort();
        loginAbortRef.current = null;
      }
    };
  }, [user.mustChangePassword, loadLoginHistory]);

  const loginYears = useMemo(
    () => extractAvailableYears(loginHistory, (r) => r.logged_in_at),
    [loginHistory]
  );

  const filteredLogins = useMemo(() => {
    const q = loginSearch.trim().toLowerCase();
    return loginHistory.filter((r) => {
      const dateOk = matchesMonthYear(r.logged_in_at, loginMonth, loginYear);
      const qOk =
        !q ||
        (r.ip_address || '').toLowerCase().includes(q) ||
        formatMetaSeparator(r.device_label || '').toLowerCase().includes(q) ||
        formatMetaSeparator(r.detail || '').toLowerCase().includes(q);
      return dateOk && qOk;
    });
  }, [loginHistory, loginMonth, loginYear, loginSearch]);

  const {
    page: loginPage,
    setPage: setLoginPage,
    pageSize: loginPageSize,
    setPageSize: setLoginPageSize,
    pagedItems: pagedLogins,
  } = useClientPagination(filteredLogins);

  useEffect(() => {
    if (user.mustChangePassword) {
      setPasswordModalOpen(true);
    }
  }, [user.mustChangePassword]);

  const closePasswordModal = useCallback(() => {
    if (savingPw) return;
    setPasswordModalOpen(false);
    setOldPassword('');
    setNewPassword('');
    setConfirmPassword('');
    setShowOldPw(false);
    setShowNewPw(false);
    setShowConfirmPw(false);
    setPwError('');
  }, [savingPw]);

  const handlePasswordSubmit = async (e) => {
    e.preventDefault();
    if (savingPw) return;
    setPwError('');
    if (!oldPassword) {
      const msg = 'Vui lòng nhập mật khẩu hiện tại.';
      setPwError(msg);
      toast.error(msg);
      return;
    }
    if (newPassword.length < 6) {
      const msg = 'Mật khẩu mới phải có ít nhất 6 ký tự.';
      setPwError(msg);
      toast.error(msg);
      return;
    }
    if (newPassword === oldPassword) {
      const msg = 'Mật khẩu mới phải khác mật khẩu hiện tại.';
      setPwError(msg);
      toast.error(msg);
      return;
    }
    if (newPassword !== confirmPassword) {
      const msg = 'Mật khẩu mới và xác nhận mật khẩu không khớp.';
      setPwError(msg);
      toast.error(msg);
      return;
    }
    const wasMustChange = Boolean(user.mustChangePassword);
    setSavingPw(true);
    try {
      const res = await KmaApi.post('/auth/change-password', {
        old_password: oldPassword,
        new_password: newPassword,
      });
      if (res?.data?.access_token) {
        updateSessionToken(res.data.access_token, false);
      }
      await refreshProfile();
      toast.success(res?.message || 'Đổi mật khẩu thành công.');
      closePasswordModal();
      if (wasMustChange) {
        navigate(getHomePathForRole(role), { replace: true });
      }
    } catch (err) {
      const msg = err.message || 'Không thể đổi mật khẩu.';
      setPwError(msg);
      toast.error(msg);
    } finally {
      setSavingPw(false);
    }
  };

  const handleLogoutAll = async () => {
    const ok = await confirm({
      title: 'Đăng xuất trên tất cả thiết bị',
      message:
        'Toàn bộ phiên đăng nhập của tài khoản này trên mọi thiết bị và trình duyệt sẽ bị thu hồi ngay lập tức. Bạn muốn tiếp tục?',
      confirmText: 'Đăng xuất tất cả',
      danger: true,
    });
    if (!ok) return;
    await logoutAll();
    toast.info('Đã thu hồi toàn bộ phiên đăng nhập trên mọi thiết bị.');
    navigate('/login');
  };

  const displayName =
    user.userName ||
    (role === 'btc' ? 'Ban Tổ Chức KMA' : role === 'admin' ? 'Quản trị viên Hệ thống' : 'Sinh viên KMA');
  const userId = user.userId || '';
  const email = user.email || '';
  const cohort = user.cohort || 'Chưa cập nhật';
  const classCode = user.classCode || 'Chưa cập nhật';
  const department =
    user.department ||
    (role === 'btc' ? 'Đoàn Thanh Niên Học viện KMA' : role === 'admin' ? 'Phòng Đào tạo & CNTT' : 'Chưa cập nhật');
  const avatarChar =
    role === 'btc'
      ? 'BTC'
      : role === 'admin'
      ? 'AD'
      : (displayName.trim().split(/\s+/).pop() || 'S').charAt(0).toUpperCase();

  const cfg =
    role === 'btc'
      ? {
          pageTitle: 'Hồ sơ Ban Tổ Chức',
          backTo: '/btc/dashboard',
          backLabel: 'Về Tổng quan',
          badges: [
            { cls: 'badge badge-primary', text: 'Ban Tổ Chức' },
            { cls: 'badge badge-success', text: 'Đang hoạt động' },
          ],
          heroCode: `Tài khoản: ${userId}`,
          infoTitle: 'Thông tin đơn vị',
          infoItems: [
            { label: 'Tên đơn vị', val: displayName },
            { label: 'Đơn vị chủ quản', val: department },
            { label: 'Email công vụ', val: email, primary: true },
            { label: 'Trạng thái tài khoản', val: 'Đã xác thực', success: true },
            { label: 'Phạm vi quản lý', val: 'Tổ chức sự kiện, quản lý đăng ký & điểm danh' },
          ],
        }
      : role === 'admin'
      ? {
          pageTitle: 'Hồ sơ Quản trị hệ thống',
          backTo: '/admin/dashboard',
          backLabel: 'Về Tổng quan',
          badges: [
            { cls: 'badge badge-primary', text: 'Quản trị hệ thống' },
            { cls: 'badge badge-success', text: 'Toàn quyền' },
          ],
          heroCode: `Tài khoản: ${email}`,
          infoTitle: 'Thông tin Quản trị viên',
          infoItems: [
            { label: 'Họ và tên / Chức danh', val: displayName },
            { label: 'Đơn vị phụ trách', val: department },
            { label: 'Email quản trị', val: email, primary: true },
            { label: 'Cấp độ phân quyền', val: 'Quản trị viên Hệ thống', success: true },
          ],
        }
      : {
          pageTitle: 'Thông tin tài khoản sinh viên',
          backTo: '/student/history',
          backLabel: 'Xem lịch sử điểm danh',
          badges: [
            { cls: 'badge badge-primary', text: 'Sinh viên' },
            { cls: 'badge badge-success', text: 'Chính quy KMA' },
          ],
          heroCode: `MSSV: ${userId}`,
          infoTitle: 'Thông tin sinh viên',
          infoItems: [
            { label: 'Họ và tên', val: displayName },
            { label: 'Mã số sinh viên', val: userId, primary: true },
            { label: 'Email học viện', val: email },
            { label: 'Lớp niên chế', val: classCode },
            { label: 'Khóa đào tạo', val: cohort },
            { label: 'Khoa chuyên môn', val: department },
            {
              label: 'Dữ liệu khuôn mặt điểm danh',
              val: user.hasFaceProfile ? 'Đã xác minh' : 'Chưa xác minh',
              success: user.hasFaceProfile,
              warning: !user.hasFaceProfile,
            },
          ],
        };

  return (
    <div className="account-page">
      <div className={`account-container${isStudentMode ? ' student-mode' : ''}`}>
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            marginBottom: 20,
            flexWrap: 'wrap',
            gap: 12,
          }}
        >
          <div>
            <h1 style={{ fontSize: 26, fontWeight: 800, color: 'var(--color-text-primary)', margin: 0 }}>
              {cfg.pageTitle}
            </h1>
          </div>
          {!user.mustChangePassword && (
            <Link to={cfg.backTo} className="btn btn-outline btn-sm">
              ← {cfg.backLabel}
            </Link>
          )}
        </div>

        {user.mustChangePassword && (
          <div
            className="notice"
            style={{
              marginBottom: 20,
              borderColor: '#FDE68A',
              background: 'var(--color-warning-bg)',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 12,
              flexWrap: 'wrap',
            }}
          >
            <div>
              <div className="notice-title" style={{ color: 'var(--color-warning)' }}>
                Yêu cầu đổi mật khẩu lần đầu
              </div>
              <p>
                Tài khoản đang sử dụng mật khẩu mặc định ban đầu (hoặc vừa được đặt lại). Vui lòng đổi
                mật khẩu mới khác mã đăng nhập để mở khóa toàn bộ chức năng hệ thống.
              </p>
            </div>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => setPasswordModalOpen(true)}
            >
              Đổi mật khẩu ngay
            </button>
          </div>
        )}

        <div className="profile-hero-card">
          <div className="profile-avatar-large" style={{ overflow: 'hidden' }}>
            {isStudentMode && user.avatarUrl ? (
              <ProtectedImage
                src={user.avatarUrl}
                alt={displayName}
                thumbSize={256}
                style={{ width: '100%', height: '100%', objectFit: 'cover', objectPosition: 'center 22%', display: 'block' }}
                fallback={<span>{avatarChar}</span>}
              />
            ) : (
              avatarChar
            )}
          </div>
          <h2 style={{ fontSize: 22, fontWeight: 800, marginBottom: 8 }}>{displayName}</h2>
          <div style={{ display: 'flex', justifyContent: 'center', gap: 8, marginBottom: 10, flexWrap: 'wrap' }}>
            {cfg.badges.map((b) => (
              <span key={b.text} className={b.cls}>
                {b.text}
              </span>
            ))}
          </div>
          <div style={{ fontSize: 13.5, color: 'var(--color-text-muted)', fontWeight: 600 }}>
            {cfg.heroCode}
          </div>
        </div>

        <div className="card" style={{ marginBottom: 24 }}>
          <div className="card-header">
            <h3 style={{ fontSize: 16, margin: 0 }}>{cfg.infoTitle}</h3>
          </div>
          <div className="card-body">
            <div className="info-grid">
              {cfg.infoItems.map((item) => (
                <div key={item.label} className="info-item">
                  <span style={{ fontSize: 12, color: 'var(--color-text-muted)', fontWeight: 600 }}>
                    {item.label}
                  </span>
                  <span
                    style={{
                      fontSize: 14,
                      fontWeight: 700,
                      color: item.primary
                        ? 'var(--color-primary)'
                        : item.success
                        ? 'var(--color-success)'
                        : item.warning
                        ? 'var(--color-warning)'
                        : 'var(--color-text-primary)',
                    }}
                  >
                    {item.val}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>

        <div className="card">
          <div className="card-header">
            <h3 style={{ fontSize: 16, margin: 0 }}>Bảo mật tài khoản</h3>
          </div>
          <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
                paddingBottom: 14,
                borderBottom: '1px solid var(--color-border)',
                flexWrap: 'wrap',
              }}
            >
              <div>
                <div style={{ fontWeight: 700, fontSize: 14 }}>Mật khẩu đăng nhập</div>
              </div>
              <button
                type="button"
                className="btn btn-outline btn-sm"
                onClick={() => setPasswordModalOpen(true)}
              >
                Đổi mật khẩu
              </button>
            </div>

            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
                flexWrap: 'wrap',
              }}
            >
              <div>
                <div style={{ fontWeight: 700, fontSize: 14 }}>Phiên làm việc hiện tại</div>
                <div style={{ fontSize: 13, color: 'var(--color-text-muted)' }}>
                  Thu hồi toàn bộ phiên đăng nhập trên các thiết bị khác
                </div>
              </div>
              <button type="button" className="btn btn-danger btn-sm" onClick={handleLogoutAll}>
                Đăng xuất tất cả
              </button>
            </div>
          </div>
        </div>

        {isStudentMode && !user.mustChangePassword && (
          <div className="card" style={{ marginTop: 24 }}>
            <div className="card-header">
              <h3 style={{ fontSize: 16, margin: 0 }}>Nhật ký hoạt động</h3>
            </div>
            <div
              className="card-body"
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
                flexWrap: 'wrap',
              }}
            >
              <div>
                <div style={{ fontWeight: 700, fontSize: 14 }}>Nhật ký thao tác cá nhân</div>
                <div style={{ fontSize: 13, color: 'var(--color-text-muted)' }}>
                  Tra cứu lịch sử đăng ký sự kiện, điểm danh và gửi yêu cầu điểm danh bù của bạn
                </div>
              </div>
              <Link to="/student/activity-logs" className="btn btn-outline btn-sm">
                Xem nhật ký hoạt động cá nhân
              </Link>
            </div>
          </div>
        )}

        {/* Lịch sử phiên đăng nhập cá nhân (Sinh viên, BTC & Admin) */}
        <div className="card" style={{ marginTop: 24 }}>
          <div className="card-header" style={{ flexWrap: 'wrap', gap: 10 }}>
            <h3 style={{ fontSize: 16, margin: 0 }}>Lịch sử phiên đăng nhập</h3>
            <span className="badge badge-neutral">{filteredLogins.length} phiên</span>
          </div>
          <div
            className="card-body"
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 10,
              flexWrap: 'wrap',
              borderBottom: '1px solid var(--color-border)',
            }}
          >
            <MonthYearFilter
              month={loginMonth}
              year={loginYear}
              years={loginYears}
              onMonthChange={(v) => {
                setLoginMonth(v);
                setLoginPage(1);
              }}
              onYearChange={(v) => {
                setLoginYear(v);
                setLoginPage(1);
              }}
            />
            <input
              type="text"
              className="form-input"
              style={{ maxWidth: 270 }}
              placeholder="Tìm theo địa chỉ IP, thiết bị"
              value={loginSearch}
              onChange={(e) => {
                setLoginSearch(e.target.value);
                setLoginPage(1);
              }}
            />
          </div>
          {loadingLogins ? (
            <div className="kma-table-empty">Đang tải lịch sử phiên đăng nhập...</div>
          ) : loginLoadError && loginHistory.length === 0 ? (
            <LoadErrorState message={loginLoadError} onRetry={loadLoginHistory} />
          ) : pagedLogins.length === 0 ? (
            <div className="kma-table-empty">Chưa có lịch sử đăng nhập nào khớp bộ lọc.</div>
          ) : (
            <>
              <div className="table-wrapper kma-desktop-table" style={{ border: 'none', borderRadius: 0 }}>
                <table>
                  <thead>
                    <tr>
                      <th>Thời gian</th>
                      <th>Địa chỉ IP</th>
                      <th>Thiết bị / Trình duyệt</th>
                      <th>Trạng thái</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pagedLogins.map((row) => {
                      const sm = LOGIN_STATUS_META[row.status] || LOGIN_STATUS_META.FAILED;
                      return (
                        <tr key={row.id}>
                          <td style={{ whiteSpace: 'nowrap', fontSize: 13 }}>{formatDateTimeVN(row.logged_in_at)}</td>
                          <td style={{ fontFamily: 'monospace', fontWeight: 600, fontSize: 13 }}>{row.ip_address}</td>
                          <td style={{ fontSize: 13 }}>{formatMetaSeparator(row.device_label) || '—'}</td>
                          <td>
                            <span className={`badge ${sm.badge}`}>{sm.label}</span>
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <div className="kma-mobile-card-list">
                {pagedLogins.map((row) => {
                  const sm = LOGIN_STATUS_META[row.status] || LOGIN_STATUS_META.FAILED;
                  return (
                    <article key={row.id} className="kma-mobile-card">
                      <div className="kma-mobile-card-head">
                        <div className="kma-mobile-card-title" style={{ fontSize: 13.5 }}>
                          {formatDateTimeVN(row.logged_in_at)}
                        </div>
                        <span className={`badge ${sm.badge}`}>{sm.label}</span>
                      </div>
                      <div className="kma-mobile-card-meta">
                        <div style={{ fontFamily: 'monospace', fontWeight: 600, wordBreak: 'break-all' }}>
                          IP: {row.ip_address || '—'}
                        </div>
                        <div>{formatMetaSeparator(row.device_label) || '—'}</div>
                      </div>
                    </article>
                  );
                })}
              </div>
            </>
          )}
          <Pagination
            page={loginPage}
            totalItems={filteredLogins.length}
            pageSize={loginPageSize}
            onPageChange={setLoginPage}
            onPageSizeChange={setLoginPageSize}
            itemLabel="phiên đăng nhập"
          />
        </div>
      </div>

      {/* Modal Đổi mật khẩu */}
      <Modal
        open={passwordModalOpen}
        onClose={closePasswordModal}
        title="Đổi mật khẩu tài khoản"
        subtitle="Mật khẩu mới cần tối thiểu 6 ký tự"
        maxWidth={460}
      >
        <form noValidate onSubmit={handlePasswordSubmit}>
          {pwError && (
            <div className="kma-inline-error" role="alert" style={{ marginBottom: 14 }}>
              {pwError}
            </div>
          )}
          <div className="form-group">
            <label className="form-label" htmlFor="oldPw">
              Mật khẩu hiện tại
            </label>
            <div className="password-input-wrap">
              <input
                id="oldPw"
                type={showOldPw ? 'text' : 'password'}
                className="form-input"
                autoComplete="current-password"
                placeholder="Nhập mật khẩu hiện tại"
                value={oldPassword}
                onChange={(e) => setOldPassword(e.target.value)}
                required
              />
              <button
                type="button"
                className="password-toggle-btn"
                onClick={() => setShowOldPw((prev) => !prev)}
                aria-label={showOldPw ? 'Ẩn mật khẩu hiện tại' : 'Hiện mật khẩu hiện tại'}
              >
                {showOldPw ? 'Ẩn' : 'Hiện'}
              </button>
            </div>
          </div>
          <div className="form-group">
            <label className="form-label" htmlFor="newPw">
              Mật khẩu mới
            </label>
            <div className="password-input-wrap">
              <input
                id="newPw"
                type={showNewPw ? 'text' : 'password'}
                className="form-input"
                autoComplete="new-password"
                placeholder="Nhập mật khẩu mới"
                minLength={6}
                value={newPassword}
                onChange={(e) => setNewPassword(e.target.value)}
                required
              />
              <button
                type="button"
                className="password-toggle-btn"
                onClick={() => setShowNewPw((prev) => !prev)}
                aria-label={showNewPw ? 'Ẩn mật khẩu mới' : 'Hiện mật khẩu mới'}
              >
                {showNewPw ? 'Ẩn' : 'Hiện'}
              </button>
            </div>
          </div>
          <div className="form-group">
            <label className="form-label" htmlFor="confirmPw">
              Xác nhận mật khẩu mới
            </label>
            <div className="password-input-wrap">
              <input
                id="confirmPw"
                type={showConfirmPw ? 'text' : 'password'}
                className="form-input"
                autoComplete="new-password"
                placeholder="Xác nhận mật khẩu mới"
                minLength={6}
                value={confirmPassword}
                onChange={(e) => setConfirmPassword(e.target.value)}
                required
              />
              <button
                type="button"
                className="password-toggle-btn"
                onClick={() => setShowConfirmPw((prev) => !prev)}
                aria-label={showConfirmPw ? 'Ẩn xác nhận mật khẩu' : 'Hiện xác nhận mật khẩu'}
              >
                {showConfirmPw ? 'Ẩn' : 'Hiện'}
              </button>
            </div>
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={savingPw}
              onClick={closePasswordModal}
            >
              Hủy
            </button>
            <button type="submit" className="btn btn-primary btn-sm" disabled={savingPw}>
              {savingPw ? 'Đang cập nhật...' : 'Cập nhật mật khẩu'}
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
