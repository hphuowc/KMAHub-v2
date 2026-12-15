import { useState, useEffect, useRef } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import {
  useAuth,
  getHomePathForRole,
  getAccountPathForRole,
  SESSION_EXPIRED_NOTICE_KEY,
} from '../../context/AuthContext.jsx';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import Modal from '../../components/Modal.jsx';

function isAllowedReturnPath(from, role) {
  if (typeof from !== 'string' || !from.startsWith('/')) return false;
  if (from.startsWith(`/${role}/`)) return true;
  if (role === 'admin' && /^\/btc\/events\/[^/]+\/kiosk(\?.*)?$/.test(from)) return true;
  return false;
}

export default function LoginPage() {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [rememberMe, setRememberMe] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [sessionNotice, setSessionNotice] = useState(() => {
    try {
      return sessionStorage.getItem(SESSION_EXPIRED_NOTICE_KEY) || '';
    } catch {
      return '';
    }
  });
  const [forgotOpen, setForgotOpen] = useState(false);

  const { user, bootstrapping, login } = useAuth();
  const { toast } = useFeedback();
  const navigate = useNavigate();
  const location = useLocation();
  const loginInFlightRef = useRef(false);

  useEffect(() => {
    document.title = 'Đăng nhập Hệ thống — KMA Hub';
    try {
      if (sessionStorage.getItem(SESSION_EXPIRED_NOTICE_KEY)) {
        sessionStorage.removeItem(SESSION_EXPIRED_NOTICE_KEY);
      }
    } catch {
      // ignore storage errors
    }
  }, []);

  useEffect(() => {
    if (!bootstrapping && user.isAuthenticated && !loginInFlightRef.current) {
      if (user.mustChangePassword) {
        navigate(getAccountPathForRole(user.role), { replace: true });
        return;
      }
      const from = location.state?.from;
      if (isAllowedReturnPath(from, user.role)) {
        navigate(from, { replace: true });
      } else {
        navigate(getHomePathForRole(user.role), { replace: true });
      }
    }
  }, [bootstrapping, user.isAuthenticated, user.role, user.mustChangePassword, location.state, navigate]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (submitting) return;
    if (!username.trim()) {
      setErrorMsg('Vui lòng nhập mã sinh viên hoặc email.');
      return;
    }
    if (!password) {
      setErrorMsg('Vui lòng nhập mật khẩu.');
      return;
    }
    setErrorMsg('');
    setSessionNotice('');
    setSubmitting(true);
    loginInFlightRef.current = true;
    try {
      const loggedUser = await login(username.trim(), password, rememberMe);
      if (!loggedUser) return;
      toast.success(`Chào mừng ${loggedUser.userName || loggedUser.userId} quay trở lại!`);
      if (loggedUser.mustChangePassword) {
        navigate(getAccountPathForRole(loggedUser.role), { replace: true });
        return;
      }
      const from = location.state?.from;
      if (isAllowedReturnPath(from, loggedUser.role)) {
        navigate(from, { replace: true });
      } else {
        navigate(getHomePathForRole(loggedUser.role), { replace: true });
      }
    } catch (err) {
      setErrorMsg(err.message || 'Tên đăng nhập hoặc mật khẩu không chính xác.');
    } finally {
      loginInFlightRef.current = false;
      setSubmitting(false);
    }
  };

  return (
    <div className="auth-page-wrapper">
      <div className="auth-container">
        <div className="auth-banner">
          <div className="auth-crest-wrap">
            <img src="/images/kma-logo.webp" alt="Logo Học viện Kỹ thuật Mật mã" />
          </div>
          <div className="auth-academy-name">Học viện Kỹ thuật Mật mã</div>
          <div className="auth-brand-title">KMA Hub</div>
          <p className="auth-brand-tagline">Hệ thống quản lý sự kiện và điểm danh sinh viên</p>
          <div className="auth-banner-footer">© Học viện Kỹ thuật Mật mã</div>
        </div>

        <div className="auth-form-side">
          <div className="auth-header">
            <h1>Đăng nhập</h1>
            <p>Sử dụng tài khoản Học viện để truy cập hệ thống</p>
          </div>

          {sessionNotice && !errorMsg && (
            <div
              role="status"
              style={{
                padding: '10px 14px',
                borderRadius: 'var(--radius-md)',
                background: 'var(--color-warning-bg)',
                border: '1px solid #FDE68A',
                color: 'var(--color-warning)',
                fontSize: 13,
                fontWeight: 500,
                marginBottom: 16,
                lineHeight: 1.5,
              }}
            >
              {sessionNotice}
            </div>
          )}

          {errorMsg && (
            <div className="kma-inline-error" role="alert">
              {errorMsg}
            </div>
          )}

          <form id="loginForm" noValidate onSubmit={handleSubmit}>
            <div className="form-group">
              <label className="form-label" id="usernameLabel" htmlFor="usernameInput">
                Mã sinh viên / Email
              </label>
              <input
                type="text"
                id="usernameInput"
                className="form-input"
                autoComplete="username"
                autoFocus
                placeholder="Email hoặc mã sinh viên"
                value={username}
                onChange={(e) => {
                  setUsername(e.target.value);
                  if (errorMsg) setErrorMsg('');
                }}
                disabled={submitting}
                required
              />
            </div>

            <div className="form-group">
              <label className="form-label" htmlFor="passwordInput">
                Mật khẩu
              </label>
              <div className="password-input-wrap">
                <input
                  type={showPassword ? 'text' : 'password'}
                  id="passwordInput"
                  className="form-input"
                  autoComplete="current-password"
                  placeholder="Mật khẩu"
                  value={password}
                  onChange={(e) => {
                    setPassword(e.target.value);
                    if (errorMsg) setErrorMsg('');
                  }}
                  disabled={submitting}
                  required
                />
                <button
                  type="button"
                  className="password-toggle-btn"
                  id="togglePasswordBtn"
                  onClick={() => setShowPassword((prev) => !prev)}
                  aria-label={showPassword ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'}
                  title={showPassword ? 'Ẩn mật khẩu' : 'Hiện mật khẩu'}
                >
                  {showPassword ? (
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
                      <path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94" />
                      <path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19" />
                      <path d="M14.12 14.12a3 3 0 1 1-4.24-4.24" />
                      <line x1="1" y1="1" x2="23" y2="23" />
                    </svg>
                  ) : (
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
                      <path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z" />
                      <circle cx="12" cy="12" r="3" />
                    </svg>
                  )}
                </button>
              </div>
            </div>

            <div className="auth-options">
              <label className="auth-remember">
                <input
                  type="checkbox"
                  checked={rememberMe}
                  onChange={(e) => setRememberMe(e.target.checked)}
                  style={{ accentColor: 'var(--color-primary)' }}
                />
                <span>Ghi nhớ đăng nhập</span>
              </label>
              <button
                type="button"
                className="action-link"
                style={{
                  background: 'transparent',
                  border: 'none',
                  cursor: 'pointer',
                  fontSize: 13,
                }}
                onClick={() => setForgotOpen(true)}
              >
                Quên mật khẩu?
              </button>
            </div>

            <button
              type="submit"
              className="btn btn-primary btn-block btn-lg"
              disabled={submitting}
            >
              {submitting ? 'Đang đăng nhập...' : 'Đăng nhập'}
            </button>
          </form>
        </div>
      </div>

      <Modal
        open={forgotOpen}
        onClose={() => setForgotOpen(false)}
        title="Cấp lại mật khẩu"
        subtitle="Phòng Đào tạo · Học viện Kỹ thuật Mật mã"
        maxWidth={440}
        footer={
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => setForgotOpen(false)}
          >
            Đóng
          </button>
        }
      >
        <p style={{ fontSize: 13.5, color: 'var(--color-text-secondary)', lineHeight: 1.6, marginBottom: 12 }}>
          Hệ thống không hỗ trợ tự đặt lại mật khẩu trực tuyến. Vui lòng liên hệ theo đúng đối tượng:
        </p>
        <div
          style={{
            padding: '12px 14px',
            borderRadius: 'var(--radius-md)',
            background: 'var(--color-bg-muted)',
            border: '1px solid var(--color-border)',
            fontSize: 13.5,
            lineHeight: 1.65,
            color: 'var(--color-text-primary)',
          }}
        >
          <ul style={{ margin: 0, paddingLeft: 18 }}>
            <li>
              <strong>Sinh viên:</strong> Mang thẻ sinh viên liên hệ <strong>Phòng Đào tạo (P.201 - Nhà A1)</strong> trong giờ hành chính.
            </li>
            <li>
              <strong>Ban Tổ chức / Cán bộ:</strong> Liên hệ trực tiếp <strong>Quản trị viên hệ thống (Admin)</strong> để được cấp lại mật khẩu tạm thời.
            </li>
          </ul>
        </div>
      </Modal>
    </div>
  );
}
