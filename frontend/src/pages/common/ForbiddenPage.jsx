import { useEffect } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth, getHomePathForRole } from '../../context/AuthContext.jsx';

export default function ForbiddenPage() {
  const { user, logout } = useAuth();
  const navigate = useNavigate();
  const homePath = user.isAuthenticated ? getHomePathForRole(user.role) : '/login';

  useEffect(() => {
    document.title = '403 Không có quyền truy cập — KMA Hub';
  }, []);

  const handleSwitchAccount = () => {
    logout();
    navigate('/login', { replace: true });
  };

  return (
    <div className="auth-page-wrapper">
      <div className="card" style={{ maxWidth: 480, width: '100%', textAlign: 'center' }}>
        <div className="card-body" style={{ padding: '40px 32px' }}>
          <div
            style={{
              fontSize: 42,
              fontWeight: 800,
              color: 'var(--color-primary)',
              lineHeight: 1.1,
              marginBottom: 8,
            }}
          >
            403
          </div>
          <h1 style={{ fontSize: 22, marginBottom: 10 }}>Không có quyền truy cập</h1>
          <p
            style={{
              fontSize: 14,
              color: 'var(--color-text-secondary)',
              marginBottom: 24,
              lineHeight: 1.6,
            }}
          >
            Tài khoản hiện tại không được phân quyền truy cập phân hệ này. Vui lòng quay về trang
            chính đúng với vai trò của bạn.
          </p>
          <div style={{ display: 'flex', justifyContent: 'center', gap: 10, flexWrap: 'wrap' }}>
            <Link to={homePath} className="btn btn-primary">
              {user.isAuthenticated ? 'Về trang của tôi' : 'Về trang đăng nhập'}
            </Link>
            {user.isAuthenticated && (
              <button type="button" className="btn btn-outline" onClick={handleSwitchAccount}>
                Đăng nhập tài khoản khác
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
