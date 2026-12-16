import { useState, useEffect, useCallback, useRef } from 'react';
import { Link } from 'react-router-dom';
import { KmaApi, isAbortError } from '../../core/api.js';
import { formatDateTimeVN } from '../../core/dataStore.js';
import { formatMetaSeparator } from '../../core/listUtils.js';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import { useLiveSync } from '../../hooks/useLiveSync.js';
import LoadErrorState from '../../components/LoadErrorState.jsx';

export default function DashboardPage() {
  const { toast } = useFeedback();
  const [stats, setStats] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const reqSeqRef = useRef(0);

  const loadDashboard = useCallback(async (silent = false) => {
    const isSilent = silent === true;
    const reqId = ++reqSeqRef.current;
    if (!isSilent) {
      setLoading(true);
      setLoadError('');
    }
    try {
      const res = await KmaApi.get('/admin/dashboard');
      if (reqSeqRef.current !== reqId) return;
      setStats(res);
      setLoadError('');
    } catch (err) {
      if (isAbortError(err) || reqSeqRef.current !== reqId) return;
      if (!isSilent) {
        const msg = err.message || 'Không thể tải dữ liệu tổng quan Quản trị.';
        setLoadError(msg);
        toast.error(msg);
      }
    } finally {
      if (!isSilent && reqSeqRef.current === reqId) setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    document.title = 'Tổng quan Quản trị viên — KMA Hub';
    loadDashboard(false);
  }, [loadDashboard]);

  useLiveSync(() => loadDashboard(true));

  const recentLogs = Array.isArray(stats?.recent_logs) ? stats.recent_logs : [];

  return (
    <>
      <div style={{ marginBottom: 20 }}>
        <h1 style={{ fontSize: 23, fontWeight: 700, color: 'var(--color-text-primary)', margin: 0 }}>
          Tổng quan quản trị
        </h1>
      </div>

      {loadError && !stats && !loading && (
        <LoadErrorState
          variant="notice"
          title="Không thể tải dữ liệu tổng quan Quản trị"
          message={loadError}
          onRetry={loadDashboard}
        />
      )}

      <div className="grid grid-cols-4 gap-6" style={{ marginBottom: 28 }}>
        <div className="stat-card">
          <div className="stat-label">Tổng tài khoản hệ thống</div>
          <div className="stat-value">
            {loading ? '—' : (stats?.total_users ?? 0).toLocaleString('vi-VN')}
          </div>
          <div style={{ fontSize: 12.5, color: 'var(--color-text-muted)', marginTop: 4 }}>
            Đang khóa: {loading ? '—' : (stats?.locked_users ?? 0).toLocaleString('vi-VN')} | Ảnh mặt SV:{' '}
            {loading ? '—' : (stats?.total_face_profiles ?? 0).toLocaleString('vi-VN')}
          </div>
        </div>
        <div className="stat-card">
          <div className="stat-label">Sự kiện toàn trường</div>
          <div className="stat-value text-primary">
            {loading ? '—' : (stats?.total_events ?? 0).toLocaleString('vi-VN')}
          </div>
          <div style={{ fontSize: 12.5, color: 'var(--color-warning)', marginTop: 4 }}>
            Đang tạm khóa vi phạm: {loading ? '—' : (stats?.locked_events ?? 0).toLocaleString('vi-VN')}
          </div>
        </div>
        <div className="stat-card">
          <div className="stat-label">Danh mục / Địa điểm GPS</div>
          <div className="stat-value">
            {loading
              ? '—'
              : `${(stats?.total_categories ?? 0).toLocaleString('vi-VN')} / ${(stats?.total_locations ?? 0).toLocaleString('vi-VN')}`}
          </div>
        </div>
        <div className="stat-card">
          <div className="stat-label">Nhật ký hệ thống</div>
          <div className="stat-value" style={{ color: 'var(--color-success)' }}>
            {loading ? '—' : (stats?.total_audit_logs ?? 0).toLocaleString('vi-VN')}
          </div>
        </div>
      </div>

      <div className="split-main-aside">
        <div className="card">
          <div className="card-header">
            <h3 style={{ fontSize: 16, margin: 0 }}>Hoạt động quản trị gần đây</h3>
            <Link to="/admin/audit-logs" className="action-link" style={{ fontSize: 13 }}>
              Xem toàn bộ nhật ký →
            </Link>
          </div>
          {loading ? (
            <div className="kma-table-empty">Đang tải nhật ký hệ thống...</div>
          ) : loadError && recentLogs.length === 0 ? (
            <LoadErrorState message={loadError} onRetry={loadDashboard} />
          ) : recentLogs.length === 0 ? (
            <div className="kma-table-empty">Chưa có nhật ký thao tác nào.</div>
          ) : (
            <div className="table-wrapper" style={{ border: 'none', borderRadius: 0 }}>
              <table>
                <thead>
                  <tr>
                    <th>Thời gian</th>
                    <th>Người thực hiện</th>
                    <th>Hành động</th>
                    <th>Đối tượng</th>
                  </tr>
                </thead>
                <tbody>
                  {recentLogs.map((l) => (
                    <tr key={l.id}>
                      <td style={{ whiteSpace: 'nowrap', fontSize: 13 }}>{formatDateTimeVN(l.created_at)}</td>
                      <td style={{ fontWeight: 600 }}>{formatMetaSeparator(l.actor_label)}</td>
                      <td style={{ color: 'var(--color-primary)', fontWeight: 600 }}>{formatMetaSeparator(l.action)}</td>
                      <td>{formatMetaSeparator(l.target)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        <div className="card">
          <div className="card-header">
            <h3 style={{ fontSize: 16, margin: 0 }}>Lối tắt Quản trị</h3>
          </div>
          <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <Link to="/admin/events" className="btn btn-outline btn-block btn-sm">
              Giám sát sự kiện
            </Link>
            <Link to="/admin/reports" className="btn btn-outline btn-block btn-sm">
              Báo cáo &amp; Tổng hợp ĐRL
            </Link>
            <Link to="/admin/users" className="btn btn-outline btn-block btn-sm">
              Quản lý tài khoản &amp; Phân quyền
            </Link>
            <Link to="/admin/system" className="btn btn-outline btn-block btn-sm">
              Cấu hình hệ thống
            </Link>
            <Link to="/admin/system#student-faces" className="btn btn-outline btn-block btn-sm">
              Quản lý ảnh khuôn mặt sinh viên
            </Link>
            <Link to="/admin/locations" className="btn btn-outline btn-block btn-sm">
              Quản lý Địa điểm &amp; Tọa độ GPS
            </Link>
            <Link to="/admin/categories" className="btn btn-outline btn-block btn-sm">
              Quản lý Danh mục &amp; Khung ĐRL
            </Link>
          </div>
        </div>
      </div>
    </>
  );
}
