import { useState, useEffect, useMemo, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { KmaApi } from '../../core/api.js';
import { downloadCsv } from '../../core/dataStore.js';
import { useAuth } from '../../context/AuthContext.jsx';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import Modal from '../../components/Modal.jsx';
import Pagination from '../../components/Pagination.jsx';
import ProtectedImage from '../../components/ProtectedImage.jsx';

const PAGE_SIZE = 6;

const ROLE_LABELS = {
  student: { label: 'Sinh viên', badge: 'badge-neutral' },
  btc: { label: 'Ban tổ chức', badge: 'badge-primary' },
  admin: { label: 'Quản trị viên', badge: 'badge-warning' },
};

const FACULTY_OPTIONS = [
  'An toàn thông tin',
  'Công nghệ thông tin',
  'Điện tử viễn thông',
  'Khác',
];

function stripDomain(raw) {
  return (raw || '')
    .trim()
    .replace(/@actvn\.edu\.vn$/i, '')
    .replace(/\s+/g, '');
}

function buildAcademyEmail(rawId) {
  const base = stripDomain(rawId).toLowerCase();
  return base ? `${base}@actvn.edu.vn` : '';
}

function resolveFacultyChoice(dept) {
  const normalized = (dept || '').trim().toLowerCase();
  const matched = FACULTY_OPTIONS.slice(0, 3).find((opt) => opt.toLowerCase() === normalized);
  if (matched) return { choice: matched, custom: '' };
  if (!normalized) return { choice: FACULTY_OPTIONS[0], custom: '' };
  return { choice: 'Khác', custom: (dept || '').trim() };
}

function mapApiUser(u) {
  const displayId = u.student_code || u.username;
  return {
    dbId: u.id,
    id: displayId,
    username: u.username,
    name: u.full_name,
    email: u.email,
    role: (u.role || 'student').toLowerCase(),
    classCode: u.class_name || '',
    cohort: u.cohort || '',
    department: u.faculty || '',
    faceEnrolled: Boolean(u.has_face_profile),
    faceImageUrl: u.face_image_url || '',
    status: u.is_active === false ? 'locked' : 'active',
  };
}

export default function UsersPage() {
  const { user: currentUser } = useAuth();
  const { toast, confirm } = useFeedback();

  const [users, setUsers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [roleFilter, setRoleFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [searchTerm, setSearchTerm] = useState('');
  const [page, setPage] = useState(1);

  const [userModalOpen, setUserModalOpen] = useState(false);
  const [editingUser, setEditingUser] = useState(null);
  const [formState, setFormState] = useState({
    id: '',
    name: '',
    role: 'student',
    classCode: '',
    facultyChoice: FACULTY_OPTIONS[0],
    customFaculty: '',
  });

  const [importModalOpen, setImportModalOpen] = useState(false);
  const [importFile, setImportFile] = useState(null);
  const [importReport, setImportReport] = useState(null);
  const [importing, setImporting] = useState(false);

  const [faceUser, setFaceUser] = useState(null);

  const loadUsersFromBackend = useCallback(async () => {
    setLoading(true);
    try {
      const res = await KmaApi.get('/admin/users');
      if (Array.isArray(res)) {
        setUsers(res.map(mapApiUser));
      }
    } catch (err) {
      toast.error(err.message || 'Không thể tải danh sách tài khoản từ CSDL.');
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    document.title = 'Quản lý tài khoản & Phân quyền — KMA Hub';
    loadUsersFromBackend();
  }, [loadUsersFromBackend]);

  const visibleUsers = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    return users.filter((u) => {
      const roleOk = roleFilter === 'all' || u.role === roleFilter;
      const stOk = statusFilter === 'all' || (u.status || 'active') === statusFilter;
      const qOk =
        !q ||
        u.id.toLowerCase().includes(q) ||
        u.name.toLowerCase().includes(q) ||
        (u.email || '').toLowerCase().includes(q);
      return roleOk && stOk && qOk;
    });
  }, [users, roleFilter, statusFilter, searchTerm]);

  const totalPages = Math.max(1, Math.ceil(visibleUsers.length / PAGE_SIZE));
  useEffect(() => {
    if (page > totalPages) {
      setPage(totalPages);
    }
  }, [page, totalPages]);

  const pagedUsers = useMemo(() => {
    const start = (page - 1) * PAGE_SIZE;
    return visibleUsers.slice(start, start + PAGE_SIZE);
  }, [visibleUsers, page]);

  const openCreateModal = () => {
    setEditingUser(null);
    setFormState({
      id: '',
      name: '',
      role: 'student',
      classCode: '',
      facultyChoice: FACULTY_OPTIONS[0],
      customFaculty: '',
    });
    setUserModalOpen(true);
  };

  const openEditModal = (u) => {
    const { choice, custom } = resolveFacultyChoice(u.department);
    setEditingUser(u);
    setFormState({
      id: u.id,
      name: u.name,
      role: u.role,
      classCode: u.classCode || '',
      facultyChoice: choice,
      customFaculty: custom,
    });
    setUserModalOpen(true);
  };

  const generatedEmail = editingUser
    ? editingUser.email || buildAcademyEmail(formState.id)
    : buildAcademyEmail(formState.id);

  const handleSaveUser = async (e) => {
    e.preventDefault();
    const cleanId = stripDomain(formState.id);
    const nameVal = formState.name.trim();
    const facultyVal =
      formState.facultyChoice === 'Khác'
        ? formState.customFaculty.trim()
        : formState.facultyChoice;

    if (!cleanId || !nameVal) {
      toast.error('Vui lòng nhập đầy đủ mã sinh viên / tên đăng nhập và họ tên.');
      return;
    }
    if (formState.facultyChoice === 'Khác' && !facultyVal) {
      toast.error('Vui lòng nhập tên Khoa / Đơn vị công tác.');
      return;
    }

    const emailVal = generatedEmail;
    const cohort =
      formState.role === 'student' && /^[A-Z]{2}\d{2}/i.test(cleanId)
        ? cleanId.slice(0, 4).toUpperCase()
        : '';

    if (!editingUser) {
      const defaultPassword = formState.role === 'student' ? cleanId.toUpperCase() : cleanId;
      setSaving(true);
      try {
        const created = await KmaApi.post('/admin/users', {
          username: cleanId.toLowerCase(),
          email: emailVal,
          password: defaultPassword,
          full_name: nameVal,
          role: formState.role,
          student_code: formState.role === 'student' ? cleanId.toUpperCase() : null,
          class_name: formState.classCode.trim() || null,
          cohort: cohort || null,
          faculty: facultyVal || null,
          is_active: true,
        });
        const mapped = mapApiUser(created);
        setUsers((prev) => [mapped, ...prev.filter((u) => u.dbId !== mapped.dbId)]);
        toast.success(
          `Đã tạo tài khoản ${mapped.id} (${mapped.email}) vào CSDL thành công! Mật khẩu mặc định: ${defaultPassword}`
        );
        setUserModalOpen(false);
      } catch (err) {
        toast.error(err.message || 'Không thể lưu tài khoản mới vào CSDL.');
      } finally {
        setSaving(false);
      }
      return;
    }

    setSaving(true);
    try {
      const updated = await KmaApi.put(`/admin/users/${encodeURIComponent(editingUser.dbId)}`, {
        full_name: nameVal,
        role: formState.role,
        student_code: formState.role === 'student' ? (editingUser.id || cleanId).toUpperCase() : null,
        class_name: formState.classCode.trim() || null,
        cohort: cohort || null,
        faculty: facultyVal || null,
      });
      const mapped = mapApiUser(updated);
      setUsers((prev) => prev.map((u) => (u.dbId === editingUser.dbId ? mapped : u)));
      toast.success(`Đã cập nhật tài khoản ${editingUser.id}.`);
      setUserModalOpen(false);
    } catch (err) {
      toast.error(err.message || 'Không thể cập nhật tài khoản trong CSDL.');
    } finally {
      setSaving(false);
    }
  };

  const handleToggleLock = async (u) => {
    const isLocked = u.status === 'locked';
    const ok = await confirm({
      title: isLocked ? 'Mở khóa tài khoản' : 'Khóa tài khoản',
      message: isLocked
        ? `Cho phép tài khoản ${u.id} (${u.name}) đăng nhập lại vào hệ thống?`
        : `Tài khoản ${u.id} (${u.name}) sẽ không thể đăng nhập hay điểm danh. Bạn chắc chắn muốn khóa?`,
      confirmText: isLocked ? 'Mở khóa' : 'Khóa tài khoản',
      danger: !isLocked,
    });
    if (!ok) return;

    try {
      const updated = await KmaApi.put(`/admin/users/${encodeURIComponent(u.dbId)}`, {
        is_active: isLocked,
      });
      const mapped = mapApiUser(updated);
      setUsers((prev) => prev.map((item) => (item.dbId === u.dbId ? mapped : item)));
      toast.info(isLocked ? `Đã mở khóa tài khoản ${u.id}.` : `Đã khóa tài khoản ${u.id}.`);
    } catch (err) {
      toast.error(err.message || 'Không thể cập nhật trạng thái tài khoản.');
    }
  };

  const handleResetPassword = async (u) => {
    const defaultPw = u.id;
    const ok = await confirm({
      title: 'Đặt lại mật khẩu mặc định',
      message: `Đặt lại mật khẩu cho ${u.id} (${u.name})?`,
      confirmText: 'Đặt lại mật khẩu',
    });
    if (!ok) return;

    try {
      await KmaApi.put(`/admin/users/${encodeURIComponent(u.dbId)}`, {
        password: defaultPw,
      });
      toast.success(`Đã đặt lại mật khẩu về "${defaultPw}" cho ${u.id}.`);
    } catch (err) {
      toast.error(err.message || 'Không thể đặt lại mật khẩu trong CSDL.');
    }
  };

  const handleDeleteUser = async (u) => {
    const isSelf =
      (u.email && currentUser.email && u.email.toLowerCase() === currentUser.email.toLowerCase()) ||
      (u.id && currentUser.userId && u.id.toLowerCase() === currentUser.userId.toLowerCase());
    if (isSelf) {
      toast.error('Không thể tự xóa tài khoản đang đăng nhập.');
      return;
    }

    const ok = await confirm({
      title: 'Xóa tài khoản',
      message: u.faceEnrolled
        ? `Xóa vĩnh viễn tài khoản ${u.id} (${u.name}) khỏi cơ sở dữ liệu? Ảnh khuôn mặt xác minh liên kết với tài khoản này cũng sẽ tự động bị xóa theo.`
        : `Xóa vĩnh viễn tài khoản ${u.id} (${u.name}) khỏi cơ sở dữ liệu?`,
      confirmText: 'Xóa tài khoản',
      danger: true,
    });
    if (!ok) return;

    try {
      const res = await KmaApi.del(`/admin/users/${encodeURIComponent(u.dbId)}`);
      setUsers((prev) => prev.filter((item) => item.dbId !== u.dbId));
      toast.success(res?.message || `Đã xóa tài khoản ${u.id} (${u.name}).`);
    } catch (err) {
      toast.error(err.message || 'Không thể xóa tài khoản khỏi CSDL.');
    }
  };

  const handleDownloadExcelTemplate = async () => {
    try {
      await KmaApi.downloadFile('/admin/users/import-template', 'mau_nhap_tai_khoan_kma.xlsx');
      toast.info('Đã tải xuống file mẫu Excel (.xlsx) nhập tài khoản hàng loạt.');
    } catch (err) {
      toast.error(err.message || 'Không thể tải file mẫu Excel.');
    }
  };

  const handleDownloadCsvTemplate = () => {
    downloadCsv(
      'mau_nhap_tai_khoan_kma.csv',
      ['MSSV / Tên đăng nhập', 'Họ và tên', 'Lớp niên chế', 'Khoa / Đơn vị', 'Vai trò (tùy chọn)'],
      [
        ['AT200101', 'Trần Minh Quân', 'AT20A', 'An toàn thông tin', 'student'],
        ['CT070215', 'Lê Thị Thu Hà', 'CT7B', 'Công nghệ thông tin', 'student'],
      ]
    );
    toast.info('Đã tải xuống file mẫu CSV nhập tài khoản.');
  };

  const handlePickImportFile = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const lower = (file.name || '').toLowerCase();
    if (!lower.endsWith('.xlsx') && !lower.endsWith('.csv')) {
      toast.error('Chỉ hỗ trợ tệp Excel (.xlsx) hoặc CSV (.csv).');
      return;
    }
    setImportFile(file);
    setImportReport(null);
    e.target.value = '';
  };

  const handleConfirmImport = async () => {
    if (!importFile) {
      toast.warning('Vui lòng chọn file Excel (.xlsx) hoặc CSV (.csv) trước.');
      return;
    }
    setImporting(true);
    try {
      const fd = new FormData();
      fd.append('file', importFile, importFile.name);
      const report = await KmaApi.uploadForm('/admin/users/import', fd);
      setImportReport(report);
      await loadUsersFromBackend();
      if (report.created_count > 0) {
        toast.success(
          `Đã tạo ${report.created_count}/${report.total_rows} tài khoản vào CSDL${
            report.skipped_count ? ` (bỏ qua ${report.skipped_count} trùng)` : ''
          }${report.error_count ? ` (${report.error_count} lỗi)` : ''}.`
        );
      } else {
        toast.warning('Không có tài khoản mới nào được tạo (tất cả bị trùng hoặc lỗi dữ liệu).');
      }
    } catch (err) {
      toast.error(err.message || 'Không thể nhập file Excel/CSV vào CSDL.');
    } finally {
      setImporting(false);
    }
  };

  const compactBtn = { padding: '4px 7px', fontSize: 12 };

  return (
    <>
      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'flex-start',
          marginBottom: 24,
          flexWrap: 'wrap',
          gap: 12,
        }}
      >
        <div>
          <h1 style={{ fontSize: 26, fontWeight: 800, color: 'var(--color-text-primary)', margin: 0 }}>
            Quản lý tài khoản &amp; Phân quyền
          </h1>
        </div>
        <div style={{ display: 'flex', gap: 10 }}>
          <button
            type="button"
            className="btn btn-outline btn-sm"
            onClick={() => {
              setImportFile(null);
              setImportReport(null);
              setImportModalOpen(true);
            }}
          >
            Nhập từ Excel / CSV
          </button>
          <button type="button" className="btn btn-primary btn-sm" onClick={openCreateModal}>
            + Cấp tài khoản mới
          </button>
        </div>
      </div>

      <div className="card" style={{ marginBottom: 20 }}>
        <div
          className="card-body"
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 12,
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
            <div className="filter-tabs">
              {[
                { key: 'all', label: `Tất cả (${users.length})` },
                { key: 'student', label: 'Sinh viên' },
                { key: 'btc', label: 'Ban Tổ Chức' },
                { key: 'admin', label: 'Admin' },
              ].map((t) => (
                <button
                  key={t.key}
                  type="button"
                  className={`filter-tab${roleFilter === t.key ? ' active' : ''}`}
                  onClick={() => {
                    setRoleFilter(t.key);
                    setPage(1);
                  }}
                >
                  {t.label}
                </button>
              ))}
            </div>
            <select
              className="form-select"
              style={{ width: 165 }}
              aria-label="Lọc trạng thái tài khoản"
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value);
                setPage(1);
              }}
            >
              <option value="all">Mọi trạng thái</option>
              <option value="active">Đang hoạt động</option>
              <option value="locked">Đã khóa</option>
            </select>
          </div>

          <input
            type="text"
            className="form-input"
            style={{ maxWidth: 260 }}
            placeholder="Tìm MSSV, họ tên, email..."
            value={searchTerm}
            onChange={(e) => {
              setSearchTerm(e.target.value);
              setPage(1);
            }}
          />
        </div>
      </div>

      <div className="card">
        <div className="table-wrapper" style={{ border: 'none', borderRadius: 0 }}>
          <table className="admin-users-table">
            <thead>
              <tr>
                <th>Tài khoản / Họ tên</th>
                <th>Vai trò</th>
                <th>Trạng thái</th>
                <th>Ảnh khuôn mặt</th>
                <th style={{ textAlign: 'right' }}>Thao tác</th>
              </tr>
            </thead>
            <tbody>
              {loading ? (
                <tr>
                  <td colSpan={5} style={{ textAlign: 'center', padding: 28, color: 'var(--color-text-muted)' }}>
                    Đang tải danh sách tài khoản...
                  </td>
                </tr>
              ) : pagedUsers.length === 0 ? (
                <tr>
                  <td colSpan={5} style={{ textAlign: 'center', padding: 32, color: 'var(--color-text-muted)' }}>
                    Không tìm thấy tài khoản nào khớp bộ lọc.
                  </td>
                </tr>
              ) : (
                pagedUsers.map((u) => {
                  const roleInfo = ROLE_LABELS[u.role] || ROLE_LABELS.student;
                  const isLocked = u.status === 'locked';
                  return (
                    <tr key={u.dbId}>
                      <td style={{ maxWidth: 210 }}>
                        <div style={{ fontWeight: 700, lineHeight: 1.3 }}>{u.name}</div>
                        <div style={{ fontSize: 12, color: 'var(--color-text-muted)', lineHeight: 1.35 }}>
                          {u.id} {u.classCode ? `• ${u.classCode}` : ''}
                        </div>
                        <div
                          title={u.email}
                          style={{
                            fontSize: 11.5,
                            color: 'var(--color-text-secondary)',
                            overflow: 'hidden',
                            textOverflow: 'ellipsis',
                            whiteSpace: 'nowrap',
                          }}
                        >
                          {u.email}
                        </div>
                      </td>
                      <td>
                        <span className={`badge ${roleInfo.badge}`}>{roleInfo.label}</span>
                      </td>
                      <td>
                        <span className={`badge ${isLocked ? 'badge-error' : 'badge-success'}`}>
                          {isLocked ? 'Đã khóa' : 'Hoạt động'}
                        </span>
                      </td>
                      <td>
                        {u.role === 'student' ? (
                          <button
                            type="button"
                            className="action-link"
                            style={{ background: 'none', border: 'none', fontSize: 12.5, textAlign: 'left', padding: 0 }}
                            onClick={() => setFaceUser(u)}
                          >
                            {u.faceEnrolled ? 'Đã có ảnh (Xem)' : 'Chưa có ảnh'}
                          </button>
                        ) : (
                          <span style={{ fontSize: 12.5, color: 'var(--color-text-muted)' }}>—</span>
                        )}
                      </td>
                      <td style={{ textAlign: 'right', minWidth: 145 }}>
                        <div
                          style={{
                            display: 'inline-flex',
                            gap: 4,
                            flexWrap: 'wrap',
                            justifyContent: 'flex-end',
                            maxWidth: 165,
                          }}
                        >
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            style={compactBtn}
                            onClick={() => openEditModal(u)}
                          >
                            Sửa
                          </button>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            style={compactBtn}
                            onClick={() => handleResetPassword(u)}
                          >
                            Reset MK
                          </button>
                          <button
                            type="button"
                            className="btn btn-outline btn-sm"
                            style={compactBtn}
                            onClick={() => handleToggleLock(u)}
                          >
                            {isLocked ? 'Mở khóa' : 'Khóa'}
                          </button>
                          <button
                            type="button"
                            className="btn btn-danger btn-sm"
                            style={compactBtn}
                            onClick={() => handleDeleteUser(u)}
                          >
                            Xóa
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        <Pagination
          page={page}
          totalItems={visibleUsers.length}
          pageSize={PAGE_SIZE}
          onPageChange={setPage}
          itemLabel="tài khoản"
        />
      </div>

      {/* Modal Cấp / Sửa tài khoản (Giữ nguyên 100% thiết kế không placeholder theo yêu cầu) */}
      <Modal
        open={userModalOpen}
        onClose={() => setUserModalOpen(false)}
        title={editingUser ? `Cập nhật tài khoản — ${editingUser.id}` : 'Cấp tài khoản mới'}
        maxWidth={520}
      >
        <form onSubmit={handleSaveUser}>
          <div className="grid grid-cols-2 gap-4">
            <div className="form-group">
              <label className="form-label" htmlFor="uId">
                MSSV / Tên đăng nhập <span className="required">*</span>
              </label>
              <input
                id="uId"
                type="text"
                className="form-input"
                value={formState.id}
                disabled={Boolean(editingUser)}
                onChange={(e) => setFormState((s) => ({ ...s, id: e.target.value }))}
                required
              />
            </div>
            <div className="form-group">
              <label className="form-label" htmlFor="uRole">
                Vai trò phân quyền
              </label>
              <select
                id="uRole"
                className="form-select"
                value={formState.role}
                onChange={(e) => setFormState((s) => ({ ...s, role: e.target.value }))}
              >
                <option value="student">Sinh viên</option>
                <option value="btc">Ban Tổ Chức</option>
                <option value="admin">Quản trị viên</option>
              </select>
            </div>
          </div>

          <div className="form-group">
            <label className="form-label" htmlFor="uName">
              Họ và tên / Tên đơn vị <span className="required">*</span>
            </label>
            <input
              id="uName"
              type="text"
              className="form-input"
              value={formState.name}
              onChange={(e) => setFormState((s) => ({ ...s, name: e.target.value }))}
              required
            />
          </div>

          <div className="grid grid-cols-2 gap-4">
            <div className="form-group">
              <label className="form-label" htmlFor="uEmail">
                Email học viện
              </label>
              <input
                id="uEmail"
                type="email"
                className="form-input"
                value={generatedEmail}
                readOnly
                disabled
                style={{ background: 'var(--color-bg-muted)', cursor: 'not-allowed' }}
              />
            </div>
            <div className="form-group">
              <label className="form-label" htmlFor="uClass">
                Lớp niên chế
              </label>
              <input
                id="uClass"
                type="text"
                className="form-input"
                value={formState.classCode}
                onChange={(e) => setFormState((s) => ({ ...s, classCode: e.target.value }))}
              />
            </div>
          </div>

          <div className="form-group">
            <label className="form-label" htmlFor="uDeptSelect">
              Khoa / Đơn vị công tác
            </label>
            <select
              id="uDeptSelect"
              className="form-select"
              value={formState.facultyChoice}
              onChange={(e) => setFormState((s) => ({ ...s, facultyChoice: e.target.value }))}
            >
              {FACULTY_OPTIONS.map((opt) => (
                <option key={opt} value={opt}>
                  {opt}
                </option>
              ))}
            </select>
          </div>

          {formState.facultyChoice === 'Khác' && (
            <div className="form-group">
              <label className="form-label" htmlFor="uCustomDept">
                Nhập tên Khoa / Đơn vị công tác <span className="required">*</span>
              </label>
              <input
                id="uCustomDept"
                type="text"
                className="form-input"
                value={formState.customFaculty}
                onChange={(e) => setFormState((s) => ({ ...s, customFaculty: e.target.value }))}
                required
              />
            </div>
          )}

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setUserModalOpen(false)}>
              Hủy
            </button>
            <button type="submit" className="btn btn-primary btn-sm" disabled={saving}>
              {saving ? 'Đang lưu...' : editingUser ? 'Lưu cập nhật' : 'Tạo tài khoản'}
            </button>
          </div>
        </form>
      </Modal>

      {/* Modal Nhập Excel (.xlsx) / CSV */}
      <Modal
        open={importModalOpen}
        onClose={() => !importing && setImportModalOpen(false)}
        title="Nhập danh sách tài khoản từ Excel (.xlsx) / CSV"
        maxWidth={680}
        footer={
          <>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={importing}
              onClick={() => setImportModalOpen(false)}
            >
              Đóng
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!importFile || importing}
              onClick={handleConfirmImport}
            >
              {importing ? 'Đang xử lý & lưu vào CSDL...' : 'Nhập tài khoản vào CSDL'}
            </button>
          </>
        }
      >
        <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div
            style={{
              background: 'var(--color-bg-muted)',
              borderRadius: 10,
              padding: '10px 14px',
              fontSize: 12.5,
              color: 'var(--color-text-secondary)',
            }}
          >
            <div style={{ fontWeight: 700, marginBottom: 6, color: 'var(--color-primary)' }}>
              Cấu trúc cột chuẩn trong file Excel (.xlsx) / CSV (dòng 1 là tiêu đề):
            </div>
            <div>
              <strong>Cột A:</strong> MSSV / Tên đăng nhập (bắt buộc) • <strong>Cột B:</strong> Họ và tên (bắt buộc) •{' '}
              <strong>Cột C:</strong> Lớp niên chế • <strong>Cột D:</strong> Khoa / Đơn vị •{' '}
              <strong>Cột E (tùy chọn):</strong> Vai trò (<code>student</code>, <code>btc</code>, <code>admin</code>; để
              trống mặc định là <code>student</code>).
            </div>
          </div>

          <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
            <button type="button" className="btn btn-outline btn-sm" onClick={handleDownloadExcelTemplate}>
              Tải file mẫu Excel (.xlsx)
            </button>
            <button type="button" className="btn btn-outline btn-sm" onClick={handleDownloadCsvTemplate}>
              Tải file mẫu CSV
            </button>
            <label className="btn btn-primary btn-sm" style={{ cursor: 'pointer' }}>
              Chọn file .xlsx / .csv từ máy
              <input
                type="file"
                accept=".xlsx,.csv,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
                style={{ display: 'none' }}
                disabled={importing}
                onChange={handlePickImportFile}
              />
            </label>
          </div>

          {importFile && !importReport && (
            <div style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--color-primary)' }}>
              Tệp đã chọn: {importFile.name}{' '}
              <span style={{ fontWeight: 500, color: 'var(--color-text-muted)' }}>
                ({Math.max(1, Math.round(importFile.size / 1024))} KB)
              </span>
            </div>
          )}

          {importReport && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <span className="badge badge-success">Tạo mới: {importReport.created_count}</span>
                <span className="badge badge-warning">Trùng bỏ qua: {importReport.skipped_count}</span>
                <span className="badge badge-error">Lỗi dữ liệu: {importReport.error_count}</span>
                <span className="badge badge-neutral">Tổng dòng: {importReport.total_rows}</span>
              </div>

              <div className="table-wrapper" style={{ maxHeight: 240, overflowY: 'auto' }}>
                <table>
                  <thead>
                    <tr>
                      <th>Dòng</th>
                      <th>MSSV / TK</th>
                      <th>Họ tên</th>
                      <th>Kết quả</th>
                      <th>Chi tiết</th>
                    </tr>
                  </thead>
                  <tbody>
                    {importReport.items.map((it) => (
                      <tr key={`${it.row_number}-${it.student_code}`}>
                        <td>{it.row_number}</td>
                        <td style={{ fontWeight: 700 }}>{it.student_code}</td>
                        <td>{it.full_name}</td>
                        <td>
                          <span
                            className={`badge ${
                              it.status === 'created'
                                ? 'badge-success'
                                : it.status === 'skipped_duplicate'
                                ? 'badge-warning'
                                : 'badge-error'
                            }`}
                          >
                            {it.status === 'created'
                              ? 'Tạo mới'
                              : it.status === 'skipped_duplicate'
                              ? 'Trùng'
                              : 'Lỗi'}
                          </span>
                        </td>
                        <td style={{ fontSize: 12.5, color: 'var(--color-text-secondary)' }}>{it.message}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      </Modal>

      {/* Modal Xem hồ sơ ảnh khuôn mặt */}
      <Modal
        open={Boolean(faceUser)}
        onClose={() => setFaceUser(null)}
        title={faceUser ? `Ảnh xác minh — ${faceUser.name} (${faceUser.id})` : ''}
        maxWidth={520}
        footer={
          <>
            <Link
              to="/admin/system#student-faces"
              className="btn btn-outline btn-sm"
              onClick={() => setFaceUser(null)}
            >
              Quản lý ảnh tại mục AI
            </Link>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => setFaceUser(null)}>
              Đóng
            </button>
          </>
        }
      >
        {faceUser && (
          <div
            style={{
              display: 'flex',
              flexDirection: 'column',
              alignItems: 'center',
              textAlign: 'center',
              padding: '8px 0',
            }}
          >
            {faceUser.faceImageUrl ? (
              <div
                style={{
                  width: '100%',
                  maxWidth: 320,
                  height: 340,
                  borderRadius: 'var(--radius-lg)',
                  background: 'var(--color-bg-muted)',
                  border: '1.5px solid var(--color-border-rose)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  overflow: 'hidden',
                  padding: 8,
                  marginBottom: 14,
                }}
              >
                <ProtectedImage
                  src={faceUser.faceImageUrl}
                  alt={`Ảnh xác minh ${faceUser.id}`}
                  style={{
                    maxWidth: '100%',
                    maxHeight: '100%',
                    width: 'auto',
                    height: 'auto',
                    borderRadius: 'var(--radius-md)',
                    objectFit: 'contain',
                    display: 'block',
                    margin: '0 auto',
                    cursor: 'pointer',
                  }}
                  onClick={() =>
                    KmaApi.openProtectedMedia(faceUser.faceImageUrl).catch(() =>
                      toast.error('Không thể mở ảnh kích thước gốc.')
                    )
                  }
                />
              </div>
            ) : (
              <div
                style={{
                  width: 120,
                  height: 120,
                  borderRadius: '50%',
                  background: 'var(--color-sidebar)',
                  color: '#FFFFFF',
                  fontSize: 40,
                  fontWeight: 800,
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  marginBottom: 14,
                }}
              >
                {faceUser.name.trim().split(/\s+/).pop()?.charAt(0).toUpperCase() || 'S'}
              </div>
            )}
            <div style={{ fontWeight: 700, fontSize: 16, marginBottom: 8 }}>{faceUser.name}</div>
            <div style={{ marginBottom: 10 }}>
              <span className={`badge ${faceUser.faceEnrolled ? 'badge-success' : 'badge-warning'}`}>
                {faceUser.faceEnrolled ? 'Đã xác minh' : 'Chưa xác minh'}
              </span>
            </div>
            <p style={{ fontSize: 13.5, color: 'var(--color-text-muted)', margin: 0 }}>
              {faceUser.classCode || 'Chưa rõ lớp'} • {faceUser.department || 'Học viện KMA'}
            </p>
          </div>
        )}
      </Modal>
    </>
  );
}
