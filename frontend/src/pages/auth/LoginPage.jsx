import { useState, useEffect } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import { useAuth, getHomePathForRole } from '../../context/AuthContext.jsx';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import Modal from '../../components/Modal.jsx';

export default function LoginPage() {
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [rememberMe, setRememberMe] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState('');
  const [forgotOpen, setForgotOpen] = useState(false);
  const [resetIdentifier, setResetIdentifier] = useState('');

  const { user, login } = useAuth();
  const { toast } = useFeedback();
  const navigate = useNavigate();
  const location = useLocation();

  useEffect(() => {
    document.title = 'Đăng nhập Hệ thống — KMA Hub';
  }, []);

  useEffect(() => {
    if (user.isAuthenticated) {
      navigate(getHomePathForRole(user.role), { replace: true });
    }
  }, [user.isAuthenticated, user.role, navigate]);

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (submitting) return;
    setErrorMsg('');
    setSubmitting(true);
    try {
      const loggedUser = await login(username, password, rememberMe);
      toast.success(`Chào mừng ${loggedUser.userName || loggedUser.userId} quay trở lại!`);
      const from = location.state?.from;
      if (from && from.startsWith(`/${loggedUser.role}/`)) {
        navigate(from, { replace: true });
      } else {
        navigate(getHomePathForRole(loggedUser.role), { replace: true });
      }
    } catch (err) {
      setErrorMsg(err.message || 'Tên đăng nhập hoặc mật khẩu không chính xác.');
    } finally {
      setSubmitting(false);
    }
  };

  const handleResetRequest = (e) => {
    e.preventDefault();
    if (!resetIdentifier.trim()) return;
    toast.info(
      `Đã ghi nhận yêu cầu cấp lại mật khẩu cho "${resetIdentifier.trim()}". Vui lòng kiểm tra email học viện hoặc liên hệ Phòng Đào tạo (P.201 - Nhà A1).`
    );
    setResetIdentifier('');
    setForgotOpen(false);
  };

  return (
    <div className="auth-page-wrapper">
      <div className="auth-container">
        <div className="auth-banner">
          <div className="auth-crest-wrap">
            <img src="/images/kma-logo.png" alt="Logo Học viện Kỹ thuật Mật mã" />
          </div>
          <div className="auth-academy-name">Học viện Kỹ thuật Mật mã</div>
          <div className="auth-brand-title">
            KMA <span>Hub</span>
          </div>
          <p className="auth-brand-tagline">Cổng quản lý sự kiện và điểm danh trực tuyến</p>
          <div className="auth-banner-footer">© Học viện Kỹ thuật Mật mã</div>
        </div>

        <div className="auth-form-side">
          <div className="auth-header">
            <h1>Đăng nhập</h1>
            <p>Sử dụng tài khoản Học viện để truy cập hệ thống</p>
          </div>

          {errorMsg && (
            <div className="kma-inline-error" role="alert">
              {errorMsg}
            </div>
          )}

          <form id="loginForm" onSubmit={handleSubmit}>
            <div className="form-group">
              <label className="form-label" id="usernameLabel" htmlFor="usernameInput">
                Mã sinh viên / Email
              </label>
              <input
                type="text"
                id="usernameInput"
                className="form-input"
                placeholder="Nhập mã sinh viên hoặc email công vụ"
                value={username}
                onChange={(e) => setUsername(e.target.value)}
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
                  placeholder="Nhập mật khẩu"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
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
        title="Hỗ trợ cấp lại mật khẩu"
        subtitle="Phòng Đào tạo & Công nghệ thông tin — Học viện KMA"
        maxWidth={460}
      >
        <p style={{ fontSize: 14, color: 'var(--color-text-secondary)', marginBottom: 14 }}>
          Nhập MSSV hoặc email học viện để gửi yêu cầu hỗ trợ, hoặc liên hệ trực tiếp{' '}
          <strong>Phòng Đào tạo (P.201 - Nhà A1)</strong> trong giờ hành chính.
        </p>
        <form onSubmit={handleResetRequest}>
          <div className="form-group">
            <label className="form-label" htmlFor="resetIdInput">
              Mã sinh viên / Email công vụ
            </label>
            <input
              id="resetIdInput"
              type="text"
              className="form-input"
              placeholder="Ví dụ: AT180123 hoặc email@actvn.edu.vn"
              value={resetIdentifier}
              onChange={(e) => setResetIdentifier(e.target.value)}
              required
            />
          </div>
          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => setForgotOpen(false)}
            >
              Đóng
            </button>
            <button type="submit" className="btn btn-primary btn-sm">
              Gửi yêu cầu
            </button>
          </div>
        </form>
      </Modal>
    </div>
  );
}
