import { useEffect } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth, getHomePathForRole } from '../../context/AuthContext.jsx';

export default function NotFoundPage() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const homePath = user.isAuthenticated ? getHomePathForRole(user.role) : '/login';

  useEffect(() => {
    document.title = 'Không tìm thấy trang (404) — KMA Hub';
  }, []);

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
            404
          </div>
          <h1 style={{ fontSize: 22, marginBottom: 10 }}>Không tìm thấy trang</h1>
          <p
            style={{
              fontSize: 14,
              color: 'var(--color-text-secondary)',
              marginBottom: 24,
              lineHeight: 1.6,
            }}
          >
            Đường dẫn bạn truy cập không tồn tại hoặc đã được thay đổi trong hệ thống KMA Hub.
          </p>
          <div style={{ display: 'flex', justifyContent: 'center', gap: 10, flexWrap: 'wrap' }}>
            <Link to={homePath} className="btn btn-primary">
              {user.isAuthenticated ? 'Quay về trang chính' : 'Về trang đăng nhập'}
            </Link>
            <button type="button" className="btn btn-outline" onClick={() => navigate(-1)}>
              Quay lại trang trước
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
