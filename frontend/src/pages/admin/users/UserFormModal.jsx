import { useState, useEffect } from 'react';
import { KmaApi } from '../../../core/api.js';
import { extractCohort } from '../../../core/listUtils.js';
import { useFeedback } from '../../../context/FeedbackContext.jsx';
import Modal from '../../../components/Modal.jsx';

const FACULTY_OPTIONS = [
  'An toàn thông tin',
  'Công nghệ thông tin',
  'Điện tử viễn thông',
  'Khác',
];

function stripDomain(raw) {
  return (raw || '')
    .trim()
    .split('@')[0]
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

export default function UserFormModal({
  open,
  editingUser,
  isEditingSelf,
  isLastActiveBtc = false,
  onClose,
  onSaved,
  onShowCredential,
}) {
  const { toast } = useFeedback();
  const [saving, setSaving] = useState(false);
  const [formState, setFormState] = useState({
    id: '',
    name: '',
    role: 'student',
    classCode: '',
    facultyChoice: FACULTY_OPTIONS[0],
    customFaculty: '',
  });

  useEffect(() => {
    if (!open) return;
    if (editingUser) {
      const { choice, custom } = resolveFacultyChoice(editingUser.department);
      setFormState({
        id: editingUser.id,
        name: editingUser.name,
        role: editingUser.role,
        classCode: editingUser.classCode || '',
        facultyChoice: choice,
        customFaculty: custom,
      });
    } else {
      setFormState({
        id: '',
        name: '',
        role: 'student',
        classCode: '',
        facultyChoice: FACULTY_OPTIONS[0],
        customFaculty: '',
      });
    }
  }, [open, editingUser]);

  const generatedEmail = editingUser
    ? editingUser.email || buildAcademyEmail(formState.id)
    : buildAcademyEmail(formState.id);

  const handleSaveUser = async (e) => {
    e.preventDefault();
    if (saving) return;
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
    const effectiveRole = isEditingSelf || isLastActiveBtc ? editingUser.role : formState.role;
    const cohort = effectiveRole === 'student' ? extractCohort({ student_code: cleanId }) : '';

    if (!editingUser) {
      const payload = {
        username: cleanId.toLowerCase(),
        email: emailVal,
        full_name: nameVal,
        role: effectiveRole,
        student_code: effectiveRole === 'student' ? cleanId.toUpperCase() : null,
        class_name: formState.classCode.trim() || null,
        cohort: cohort || null,
        faculty: facultyVal || null,
        is_active: true,
      };
      if (effectiveRole === 'student') {
        payload.password = cleanId.toUpperCase();
      }
      setSaving(true);
      try {
        const created = await KmaApi.post('/admin/users', payload);
        onSaved({ mode: 'create', rawUser: created });
        onClose();
        const tempPassword = created?.temp_password || created?.data?.temp_password;
        if (tempPassword && onShowCredential) {
          onShowCredential({
            username: created.student_code || created.username,
            fullName: created.full_name,
            email: created.email,
            role: (created.role || effectiveRole).toLowerCase(),
            tempPassword,
            actionTitle: `Đã tạo tài khoản ${created.student_code || created.username}`,
          });
        } else {
          const displayId = created.student_code || created.username;
          toast.success(
            `Đã tạo tài khoản ${displayId} (${created.email}) thành công! Mật khẩu mặc định theo MSSV viết hoa (yêu cầu đổi mật khẩu ở lần đăng nhập đầu tiên).`
          );
        }
      } catch (err) {
        toast.error(err.message || 'Không thể lưu tài khoản mới vào hệ thống.');
      } finally {
        setSaving(false);
      }
      return;
    }

    setSaving(true);
    try {
      const updated = await KmaApi.put(`/admin/users/${encodeURIComponent(editingUser.dbId)}`, {
        full_name: nameVal,
        role: effectiveRole,
        student_code: effectiveRole === 'student' ? (editingUser.id || cleanId).toUpperCase() : null,
        class_name: formState.classCode.trim() || null,
        cohort: cohort || null,
        faculty: facultyVal || null,
      });
      onSaved({ mode: 'edit', rawUser: updated });
      toast.success(`Đã cập nhật tài khoản ${editingUser.id}.`);
      onClose();
    } catch (err) {
      toast.error(err.message || 'Không thể cập nhật tài khoản trong hệ thống.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={() => !saving && onClose()}
      title={editingUser ? `Cập nhật tài khoản — ${editingUser.id}` : 'Cấp tài khoản mới'}
      maxWidth={520}
      footer={
        <>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={saving}
            onClick={onClose}
          >
            Hủy
          </button>
          <button type="submit" form="adminUserForm" className="btn btn-primary btn-sm" disabled={saving}>
            {saving ? 'Đang lưu...' : editingUser ? 'Lưu cập nhật' : 'Tạo tài khoản'}
          </button>
        </>
      }
    >
      <form id="adminUserForm" onSubmit={handleSaveUser}>
        <div className="grid grid-cols-2 gap-4">
          <div className="form-group">
            <label className="form-label" htmlFor="uId">
              MSSV / Tên đăng nhập <span className="required">*</span>
            </label>
            <input
              id="uId"
              type="text"
              className="form-input"
              placeholder="MSSV hoặc tên đăng nhập"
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
              disabled={isEditingSelf || isLastActiveBtc}
              title={
                isEditingSelf
                  ? 'Không thể tự thay đổi vai trò của tài khoản đang đăng nhập'
                  : isLastActiveBtc
                  ? 'Đây là tài khoản BTC hoạt động cuối cùng, không thể đổi vai trò hoặc khóa.'
                  : undefined
              }
              onChange={(e) => setFormState((s) => ({ ...s, role: e.target.value }))}
            >
              <option value="student">Sinh viên</option>
              <option value="btc">Ban Tổ Chức</option>
              <option value="admin">Quản trị viên</option>
            </select>
            {isEditingSelf ? (
              <div className="form-hint">Không thể tự thay đổi vai trò tài khoản đang đăng nhập.</div>
            ) : isLastActiveBtc ? (
              <div className="form-hint">
                Đây là tài khoản BTC hoạt động cuối cùng, không thể đổi vai trò hoặc khóa.
              </div>
            ) : null}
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
            placeholder="Nhập họ và tên"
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
              placeholder="Nhập email học viện"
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
              placeholder="Nhập lớp niên chế"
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
              placeholder="Nhập khoa / đơn vị"
              value={formState.customFaculty}
              onChange={(e) => setFormState((s) => ({ ...s, customFaculty: e.target.value }))}
              required
            />
          </div>
        )}

        {!editingUser && (
          <div className="form-hint" style={{ marginBottom: 4 }}>
            {formState.role === 'student' ? (
              <>
                Mật khẩu mặc định theo <strong>{stripDomain(formState.id).toUpperCase() || 'MSSV viết hoa'}</strong>, bắt buộc đổi ở lần đăng nhập đầu tiên.
              </>
            ) : (
              <>
                Hệ thống tự sinh mật khẩu tạm 1 lần, bắt buộc đổi ở lần đăng nhập đầu tiên.
              </>
            )}
          </div>
        )}
      </form>
    </Modal>
  );
}
