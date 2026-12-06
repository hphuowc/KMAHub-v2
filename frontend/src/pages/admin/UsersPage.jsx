import { useState, useEffect, useMemo, useCallback } from 'react';
import { Link } from 'react-router-dom';
import { KmaApi } from '../../core/api.js';
import { downloadCsv } from '../../core/dataStore.js';
import {
  DEFAULT_PAGE_SIZE,
  extractCohort,
  compareVietnameseNames,
} from '../../core/listUtils.js';
import { useAuth } from '../../context/AuthContext.jsx';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import Modal from '../../components/Modal.jsx';
import Pagination from '../../components/Pagination.jsx';
import BulkSelectionBar from '../../components/BulkSelectionBar.jsx';
import ProtectedImage from '../../components/ProtectedImage.jsx';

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

function mapApiUser(u) {
  const displayId = u.student_code || u.username;
  const cohortVal = extractCohort({
    cohort: u.cohort,
    student_code: u.student_code || (u.role === 'student' ? displayId : ''),
  });
  return {
    dbId: u.id,
    id: displayId,
    student_code: u.student_code || '',
    username: u.username,
    name: u.full_name,
    email: u.email,
    role: (u.role || 'student').toLowerCase(),
    classCode: u.class_name || '',
    cohort: cohortVal,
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
  const [bulkBusy, setBulkBusy] = useState(false);
  const [busyUserId, setBusyUserId] = useState(null);

  const [roleFilter, setRoleFilter] = useState('all');
  const [cohortFilter, setCohortFilter] = useState('all');
  const [classFilter, setClassFilter] = useState('all');
  const [facultyFilter, setFacultyFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState('all');
  const [faceFilter, setFaceFilter] = useState('all');
  const [sortBy, setSortBy] = useState('default');
  const [searchTerm, setSearchTerm] = useState('');
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(DEFAULT_PAGE_SIZE);

  const [selectedIds, setSelectedIds] = useState(() => new Set());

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

  const [credentialModal, setCredentialModal] = useState(null);
  const [copiedCredential, setCopiedCredential] = useState(false);

  const [importModalOpen, setImportModalOpen] = useState(false);
  const [importFile, setImportFile] = useState(null);
  const [importReport, setImportReport] = useState(null);
  const [importCredsSaved, setImportCredsSaved] = useState(false);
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
      toast.error(err.message || 'Không thể tải danh sách tài khoản từ hệ thống.');
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    document.title = 'Quản lý tài khoản & Phân quyền — KMA Hub';
    loadUsersFromBackend();
  }, [loadUsersFromBackend]);

  const isSelfUser = useCallback(
    (u) =>
      Boolean(
        (u.dbId && currentUser.dbUserId && String(u.dbId) === String(currentUser.dbUserId)) ||
          (u.email && currentUser.email && u.email.toLowerCase() === currentUser.email.toLowerCase()) ||
          (u.id && currentUser.userId && u.id.toLowerCase() === currentUser.userId.toLowerCase())
      ),
    [currentUser.dbUserId, currentUser.email, currentUser.userId]
  );

  const roleCounts = useMemo(
    () => ({
      all: users.length,
      student: users.filter((u) => u.role === 'student').length,
      btc: users.filter((u) => u.role === 'btc').length,
      admin: users.filter((u) => u.role === 'admin').length,
    }),
    [users]
  );

  const cohortOptions = useMemo(() => {
    const set = new Set();
    users.forEach((u) => {
      const c = extractCohort(u);
      if (c) set.add(c);
    });
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'vi', { numeric: true }));
  }, [users]);

  const classOptions = useMemo(() => {
    const set = new Set();
    users.forEach((u) => {
      if (u.classCode && u.classCode.trim()) set.add(u.classCode.trim());
    });
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'vi', { numeric: true }));
  }, [users]);

  const facultyOptions = useMemo(() => {
    const set = new Set();
    users.forEach((u) => {
      if (u.department && u.department.trim()) set.add(u.department.trim());
    });
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'vi'));
  }, [users]);

  const visibleUsers = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    const list = users.filter((u) => {
      const roleOk = roleFilter === 'all' || u.role === roleFilter;
      const cohortOk = cohortFilter === 'all' || extractCohort(u) === cohortFilter;
      const classOk = classFilter === 'all' || u.classCode === classFilter;
      const facultyOk = facultyFilter === 'all' || u.department === facultyFilter;
      const stOk = statusFilter === 'all' || (u.status || 'active') === statusFilter;
      const faceOk =
        faceFilter === 'all' ||
        (faceFilter === 'enrolled' && u.faceEnrolled) ||
        (faceFilter === 'missing' && !u.faceEnrolled);
      const qOk =
        !q ||
        (u.id || '').toLowerCase().includes(q) ||
        (u.name || '').toLowerCase().includes(q) ||
        (u.email || '').toLowerCase().includes(q) ||
        (u.classCode || '').toLowerCase().includes(q);
      return roleOk && cohortOk && classOk && facultyOk && stOk && faceOk && qOk;
    });

    if (sortBy === 'name_asc') {
      return [...list].sort((a, b) => compareVietnameseNames(a.name, b.name));
    }
    if (sortBy === 'name_desc') {
      return [...list].sort((a, b) => compareVietnameseNames(b.name, a.name));
    }
    if (sortBy === 'code_asc') {
      return [...list].sort((a, b) =>
        String(a.id || '').localeCompare(String(b.id || ''), 'vi', {
          numeric: true,
          sensitivity: 'base',
        })
      );
    }
    if (sortBy === 'code_desc') {
      return [...list].sort((a, b) =>
        String(b.id || '').localeCompare(String(a.id || ''), 'vi', {
          numeric: true,
          sensitivity: 'base',
        })
      );
    }
    return list;
  }, [
    users,
    roleFilter,
    cohortFilter,
    classFilter,
    facultyFilter,
    statusFilter,
    faceFilter,
    searchTerm,
    sortBy,
  ]);

  const totalPages = Math.max(1, Math.ceil(visibleUsers.length / pageSize));
  useEffect(() => {
    if (page > totalPages) {
      setPage(totalPages);
    }
  }, [page, totalPages]);

  const pagedUsers = useMemo(() => {
    const start = (page - 1) * pageSize;
    return visibleUsers.slice(start, start + pageSize);
  }, [visibleUsers, page, pageSize]);

  // Selection helpers (exclude current admin's own account)
  const selectableFilteredIds = useMemo(
    () => visibleUsers.filter((u) => !isSelfUser(u)).map((u) => u.dbId),
    [visibleUsers, isSelfUser]
  );

  const selectablePageIds = useMemo(
    () => pagedUsers.filter((u) => !isSelfUser(u)).map((u) => u.dbId),
    [pagedUsers, isSelfUser]
  );

  // Prune selection when filter set changes
  useEffect(() => {
    const allowedSet = new Set(selectableFilteredIds);
    setSelectedIds((prev) => {
      let changed = false;
      const next = new Set();
      prev.forEach((id) => {
        if (allowedSet.has(id)) {
          next.add(id);
        } else {
          changed = true;
        }
      });
      return changed ? next : prev;
    });
  }, [selectableFilteredIds]);

  const allPageSelected =
    selectablePageIds.length > 0 && selectablePageIds.every((id) => selectedIds.has(id));
  const somePageSelected = selectablePageIds.some((id) => selectedIds.has(id));
  const allFilteredSelected =
    selectableFilteredIds.length > 0 &&
    selectableFilteredIds.every((id) => selectedIds.has(id));

  const toggleSelectRow = (dbId) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(dbId)) next.delete(dbId);
      else next.add(dbId);
      return next;
    });
  };

  const toggleSelectPage = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allPageSelected) {
        selectablePageIds.forEach((id) => next.delete(id));
      } else {
        selectablePageIds.forEach((id) => next.add(id));
      }
      return next;
    });
  };

  const handleSelectAllFiltered = () => {
    setSelectedIds(new Set(selectableFilteredIds));
  };

  const handleClearSelection = () => {
    setSelectedIds(new Set());
  };

  const handleBulkAction = async (action) => {
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;

    const actionMeta = {
      delete: {
        title: `Xóa ${ids.length} tài khoản đã chọn`,
        message: `Bạn có chắc chắn muốn xóa vĩnh viễn ${ids.length} tài khoản đã chọn khỏi hệ thống? Ảnh khuôn mặt liên kết với các tài khoản này cũng sẽ bị xóa theo.`,
        confirmText: 'Xóa đã chọn',
        danger: true,
        verb: 'xóa',
      },
      lock: {
        title: `Khóa ${ids.length} tài khoản đã chọn`,
        message: `${ids.length} tài khoản đã chọn sẽ bị khóa và không thể đăng nhập hay điểm danh. Bạn muốn tiếp tục?`,
        confirmText: 'Khóa đã chọn',
        danger: true,
        verb: 'khóa',
      },
      unlock: {
        title: `Mở khóa ${ids.length} tài khoản đã chọn`,
        message: `Cho phép ${ids.length} tài khoản đã chọn hoạt động trở lại?`,
        confirmText: 'Mở khóa đã chọn',
        danger: false,
        verb: 'mở khóa',
      },
    }[action];

    const ok = await confirm({
      title: actionMeta.title,
      message: actionMeta.message,
      confirmText: actionMeta.confirmText,
      danger: actionMeta.danger,
    });
    if (!ok) return;

    setBulkBusy(true);
    try {
      let totalSucceeded = 0;
      let totalSkipped = 0;
      const CHUNK = 500;
      for (let i = 0; i < ids.length; i += CHUNK) {
        const chunkIds = ids.slice(i, i + CHUNK);
        const res = await KmaApi.post('/admin/users/bulk-action', {
          action,
          user_ids: chunkIds,
        });
        totalSucceeded += Number(res?.succeeded_count ?? 0);
        totalSkipped += Number(res?.skipped_count ?? 0);
      }

      await loadUsersFromBackend();
      setSelectedIds(new Set());

      if (totalSucceeded > 0 && totalSkipped > 0) {
        toast.warning(
          `Đã ${actionMeta.verb} thành công ${totalSucceeded} tài khoản (bỏ qua ${totalSkipped} tài khoản).`
        );
      } else if (totalSucceeded > 0) {
        toast.success(`Đã ${actionMeta.verb} thành công ${totalSucceeded} tài khoản.`);
      } else {
        toast.warning(`Không có tài khoản nào được ${actionMeta.verb} (bỏ qua ${totalSkipped}).`);
      }
    } catch (err) {
      toast.error(err.message || `Không thể thực hiện thao tác ${actionMeta.verb} hàng loạt.`);
    } finally {
      setBulkBusy(false);
    }
  };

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

  const isEditingSelf = Boolean(editingUser && isSelfUser(editingUser));

  const openOneTimeCredentialModal = ({ username, fullName, email, role, tempPassword, actionTitle }) => {
    setCopiedCredential(false);
    setCredentialModal({
      username,
      fullName: fullName || username,
      email: email || '',
      role: role || 'btc',
      tempPassword,
      actionTitle: actionTitle || 'Mật khẩu tạm thời (chỉ hiển thị 1 lần)',
    });
  };

  const handleCopyCredentialPassword = async () => {
    if (!credentialModal?.tempPassword) return;
    const text = credentialModal.tempPassword;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
      } else {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      setCopiedCredential(true);
      toast.success('Đã sao chép mật khẩu tạm vào bộ nhớ tạm.');
    } catch {
      toast.warning('Không thể tự động sao chép. Vui lòng chọn và sao chép thủ công mật khẩu trên màn hình.');
    }
  };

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
    const effectiveRole = isEditingSelf ? editingUser.role : formState.role;
    const cohort =
      effectiveRole === 'student' ? extractCohort({ student_code: cleanId }) : '';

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
        const mapped = mapApiUser(created);
        setUsers((prev) => [mapped, ...prev.filter((u) => u.dbId !== mapped.dbId)]);
        setUserModalOpen(false);
        const tempPassword = created?.temp_password || created?.data?.temp_password;
        if (tempPassword) {
          openOneTimeCredentialModal({
            username: mapped.id,
            fullName: mapped.name,
            email: mapped.email,
            role: mapped.role,
            tempPassword,
            actionTitle: `Đã tạo tài khoản ${mapped.id}`,
          });
        } else {
          toast.success(
            `Đã tạo tài khoản ${mapped.id} (${mapped.email}) thành công! Mật khẩu mặc định theo MSSV viết hoa (yêu cầu đổi mật khẩu ở lần đăng nhập đầu tiên).`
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
      const mapped = mapApiUser(updated);
      setUsers((prev) => prev.map((u) => (u.dbId === editingUser.dbId ? mapped : u)));
      toast.success(`Đã cập nhật tài khoản ${editingUser.id}.`);
      setUserModalOpen(false);
    } catch (err) {
      toast.error(err.message || 'Không thể cập nhật tài khoản trong hệ thống.');
    } finally {
      setSaving(false);
    }
  };

  const handleToggleLock = async (u) => {
    if (busyUserId === u.dbId) return;
    if (isSelfUser(u)) {
      toast.error('Không thể tự khóa tài khoản đang đăng nhập.');
      return;
    }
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

    setBusyUserId(u.dbId);
    try {
      const updated = await KmaApi.put(`/admin/users/${encodeURIComponent(u.dbId)}`, {
        is_active: isLocked,
      });
      const mapped = mapApiUser(updated);
      setUsers((prev) => prev.map((item) => (item.dbId === u.dbId ? mapped : item)));
      toast.info(isLocked ? `Đã mở khóa tài khoản ${u.id}.` : `Đã khóa tài khoản ${u.id}.`);
    } catch (err) {
      toast.error(err.message || 'Không thể cập nhật trạng thái tài khoản.');
    } finally {
      setBusyUserId(null);
    }
  };

  const handleResetPassword = async (u) => {
    if (busyUserId === u.dbId) return;
    if (isSelfUser(u)) {
      toast.error('Không thể tự đặt lại mật khẩu cho tài khoản đang đăng nhập tại đây. Hãy dùng mục Hồ sơ cá nhân.');
      return;
    }
    const isStudent = u.role === 'student';
    const studentCodePw = (u.student_code || u.id || '').toUpperCase();
    const ok = await confirm({
      title: 'Đặt lại mật khẩu',
      message: isStudent
        ? `Đặt lại mật khẩu cho ${u.id} (${u.name}) về mặc định theo MSSV viết hoa ("${studentCodePw}")? Người dùng sẽ phải đổi mật khẩu khi đăng nhập lần tiếp theo.`
        : `Đặt lại mật khẩu cho ${u.id} (${u.name})? Hệ thống sẽ tự sinh mật khẩu ngẫu nhiên 1 lần và yêu cầu người dùng đổi mật khẩu khi đăng nhập lần tiếp theo.`,
      confirmText: 'Đặt lại mật khẩu',
    });
    if (!ok) return;

    setBusyUserId(u.dbId);
    try {
      const res = await KmaApi.post(`/admin/users/${encodeURIComponent(u.dbId || u.id)}/reset-password`);
      const tempPassword = res?.temp_password || res?.data?.temp_password;
      if (tempPassword) {
        openOneTimeCredentialModal({
          username: u.id,
          fullName: u.name,
          email: u.email,
          role: u.role,
          tempPassword,
          actionTitle: `Đã đặt lại mật khẩu cho ${u.id}`,
        });
      } else {
        toast.success(
          res?.message ||
            `Đã đặt lại mật khẩu cho ${u.id} (yêu cầu đổi mật khẩu khi đăng nhập lần đầu).`
        );
      }
    } catch (err) {
      toast.error(err.message || 'Không thể đặt lại mật khẩu.');
    } finally {
      setBusyUserId(null);
    }
  };

  const handleDeleteUser = async (u) => {
    if (busyUserId === u.dbId) return;
    if (isSelfUser(u)) {
      toast.error('Không thể tự xóa tài khoản đang đăng nhập.');
      return;
    }

    const ok = await confirm({
      title: 'Xóa tài khoản',
      message: u.faceEnrolled
        ? `Xóa vĩnh viễn tài khoản ${u.id} (${u.name}) khỏi hệ thống? Ảnh khuôn mặt xác minh liên kết với tài khoản này cũng sẽ tự động bị xóa theo.`
        : `Xóa vĩnh viễn tài khoản ${u.id} (${u.name}) khỏi hệ thống?`,
      confirmText: 'Xóa tài khoản',
      danger: true,
    });
    if (!ok) return;

    setBusyUserId(u.dbId);
    try {
      const res = await KmaApi.del(`/admin/users/${encodeURIComponent(u.dbId)}`);
      setUsers((prev) => prev.filter((item) => item.dbId !== u.dbId));
      setSelectedIds((prev) => {
        if (!prev.has(u.dbId)) return prev;
        const next = new Set(prev);
        next.delete(u.dbId);
        return next;
      });
      toast.success(res?.message || `Đã xóa tài khoản ${u.id} (${u.name}).`);
    } catch (err) {
      toast.error(err.message || 'Không thể xóa tài khoản khỏi hệ thống.');
    } finally {
      setBusyUserId(null);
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
      e.target.value = '';
      return;
    }
    setImportFile(file);
    setImportReport(null);
    setImportCredsSaved(false);
    e.target.value = '';
  };

  const handleCloseImportModal = async () => {
    if (importing) return;
    const hasUnsavedCreds =
      Array.isArray(importReport?.created_credentials) &&
      importReport.created_credentials.length > 0 &&
      !importCredsSaved;
    if (hasUnsavedCreds) {
      const ok = await confirm({
        title: 'Chưa lưu danh sách mật khẩu tạm thời',
        message: `Có ${importReport.created_credentials.length} tài khoản mới được sinh mật khẩu tạm chỉ hiển thị 1 lần và bạn chưa tải xuống CSV. Bạn có chắc muốn đóng hộp thoại này?`,
        confirmText: 'Vẫn đóng',
        cancelText: 'Quay lại tải CSV',
        danger: true,
      });
      if (!ok) return;
    }
    setImportModalOpen(false);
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
      setImportFile(null);
      setImportCredsSaved(false);
      await loadUsersFromBackend();
      if (report.created_count > 0) {
        toast.success(
          `Đã tạo ${report.created_count}/${report.total_rows} tài khoản vào hệ thống${
            report.skipped_count ? ` (bỏ qua ${report.skipped_count} trùng)` : ''
          }${report.error_count ? ` (${report.error_count} lỗi)` : ''}.`
        );
      } else {
        toast.warning('Không có tài khoản mới nào được tạo (tất cả bị trùng hoặc lỗi dữ liệu).');
      }
    } catch (err) {
      toast.error(err.message || 'Không thể nhập file Excel/CSV vào hệ thống.');
    } finally {
      setImporting(false);
    }
  };

  const compactBtn = { padding: '4px 8px', fontSize: 12, whiteSpace: 'nowrap' };
  const activeSecondaryFilterCount = [
    cohortFilter !== 'all',
    classFilter !== 'all',
    facultyFilter !== 'all',
    statusFilter !== 'all',
    faceFilter !== 'all',
    sortBy !== 'default',
  ].filter(Boolean).length;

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
              setImportCredsSaved(false);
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
        <div className="card-body kma-filter-toolbar">
          <div className="kma-filter-row">
            <div className="filter-tabs">
              {[
                { key: 'all', label: `Tất cả (${roleCounts.all})` },
                { key: 'student', label: `Sinh viên (${roleCounts.student})` },
                { key: 'btc', label: `Ban Tổ Chức (${roleCounts.btc})` },
                { key: 'admin', label: `Admin (${roleCounts.admin})` },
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

            <input
              type="text"
              className="form-input"
              style={{ width: 290, maxWidth: '100%' }}
              placeholder="Tìm theo mã sinh viên, họ tên, email"
              value={searchTerm}
              onChange={(e) => {
                setSearchTerm(e.target.value);
                setPage(1);
              }}
            />
          </div>

          <div>
            <button
              type="button"
              className="btn btn-outline btn-sm kma-mobile-filter-toggle"
              aria-expanded={mobileFiltersOpen}
              onClick={() => setMobileFiltersOpen((prev) => !prev)}
            >
              <span>{mobileFiltersOpen ? 'Ẩn bộ lọc' : 'Bộ lọc'}</span>
              {activeSecondaryFilterCount > 0 && (
                <span className="kma-filter-count-badge">{activeSecondaryFilterCount}</span>
              )}
            </button>

            <div className={`kma-mobile-filter-panel${mobileFiltersOpen ? ' is-open' : ''}`}>
              <select
                className="form-select"
                style={{ width: 135 }}
                aria-label="Lọc theo khóa"
                value={cohortFilter}
                onChange={(e) => {
                  setCohortFilter(e.target.value);
                  setPage(1);
                }}
              >
                <option value="all">Tất cả khóa</option>
                {cohortOptions.map((c) => (
                  <option key={c} value={c}>
                    Khóa {c}
                  </option>
                ))}
              </select>

              <select
                className="form-select"
                style={{ width: 145 }}
                aria-label="Lọc theo lớp"
                value={classFilter}
                onChange={(e) => {
                  setClassFilter(e.target.value);
                  setPage(1);
                }}
              >
                <option value="all">Tất cả lớp</option>
                {classOptions.map((cl) => (
                  <option key={cl} value={cl}>
                    {cl}
                  </option>
                ))}
              </select>

              <select
                className="form-select"
                style={{ width: 180 }}
                aria-label="Lọc theo khoa"
                value={facultyFilter}
                onChange={(e) => {
                  setFacultyFilter(e.target.value);
                  setPage(1);
                }}
              >
                <option value="all">Tất cả khoa / đơn vị</option>
                {facultyOptions.map((fac) => (
                  <option key={fac} value={fac}>
                    {fac}
                  </option>
                ))}
              </select>

              <select
                className="form-select"
                style={{ width: 155 }}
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

              <select
                className="form-select"
                style={{ width: 185, minWidth: 185, whiteSpace: 'nowrap' }}
                aria-label="Lọc trạng thái ảnh khuôn mặt"
                value={faceFilter}
                onChange={(e) => {
                  setFaceFilter(e.target.value);
                  setPage(1);
                }}
              >
                <option value="all">Mọi ảnh khuôn mặt</option>
                <option value="enrolled">Đã có ảnh mặt</option>
                <option value="missing">Chưa có ảnh mặt</option>
              </select>

              <select
                className="form-select"
                style={{ width: 195 }}
                aria-label="Sắp xếp danh sách"
                value={sortBy}
                onChange={(e) => {
                  setSortBy(e.target.value);
                  setPage(1);
                }}
              >
                <option value="default">Sắp xếp: Mặc định</option>
                <option value="name_asc">Tên (A → Z)</option>
                <option value="name_desc">Tên (Z → A)</option>
                <option value="code_asc">Mã sinh viên (Tăng dần)</option>
                <option value="code_desc">Mã sinh viên (Giảm dần)</option>
              </select>
            </div>
          </div>
        </div>
      </div>

      <div className="card">
        <BulkSelectionBar
          selectedCount={selectedIds.size}
          pageSelectableCount={selectablePageIds.length}
          totalFilteredSelectableCount={selectableFilteredIds.length}
          allPageSelected={allPageSelected}
          allFilteredSelected={allFilteredSelected}
          onSelectAllFiltered={handleSelectAllFiltered}
          onClearSelection={handleClearSelection}
          itemLabel="tài khoản"
        >
          <button
            type="button"
            className="btn btn-outline btn-sm"
            disabled={bulkBusy}
            onClick={() => handleBulkAction('lock')}
          >
            Khóa đã chọn
          </button>
          <button
            type="button"
            className="btn btn-outline btn-sm"
            disabled={bulkBusy}
            onClick={() => handleBulkAction('unlock')}
          >
            Mở khóa đã chọn
          </button>
          <button
            type="button"
            className="btn btn-danger btn-sm"
            disabled={bulkBusy}
            onClick={() => handleBulkAction('delete')}
          >
            Xóa đã chọn
          </button>
        </BulkSelectionBar>

        {loading ? (
          <div className="kma-table-empty">Đang tải danh sách tài khoản...</div>
        ) : pagedUsers.length === 0 ? (
          <div className="kma-table-empty">Không tìm thấy tài khoản nào khớp bộ lọc.</div>
        ) : (
          <div className="table-wrapper" style={{ border: 'none', borderRadius: 0 }}>
            <table className="admin-users-table">
              <thead>
                <tr>
                  <th className="kma-checkbox-cell">
                    <input
                      type="checkbox"
                      className="kma-checkbox"
                      aria-label="Chọn tất cả tài khoản trên trang này"
                      checked={allPageSelected}
                      ref={(el) => {
                        if (el) el.indeterminate = !allPageSelected && somePageSelected;
                      }}
                      disabled={selectablePageIds.length === 0}
                      onChange={toggleSelectPage}
                    />
                  </th>
                  <th>Tài khoản / Họ tên</th>
                  <th>Vai trò</th>
                  <th>Trạng thái</th>
                  <th>Ảnh khuôn mặt</th>
                  <th style={{ textAlign: 'right' }}>Thao tác</th>
                </tr>
              </thead>
              <tbody>
                {pagedUsers.map((u) => {
                  const roleInfo = ROLE_LABELS[u.role] || ROLE_LABELS.student;
                  const isLocked = u.status === 'locked';
                  const selfAccount = isSelfUser(u);
                  const isBusy = busyUserId === u.dbId;
                  const isSelected = selectedIds.has(u.dbId);
                  return (
                    <tr key={u.dbId} className={isSelected ? 'kma-row-selected' : undefined}>
                      <td className="kma-checkbox-cell">
                        <input
                          type="checkbox"
                          className="kma-checkbox"
                          aria-label={`Chọn tài khoản ${u.id}`}
                          checked={isSelected}
                          disabled={selfAccount}
                          title={selfAccount ? 'Không thể thao tác hàng loạt trên tài khoản đang đăng nhập' : undefined}
                          onChange={() => toggleSelectRow(u.dbId)}
                        />
                      </td>
                      <td style={{ maxWidth: 230 }}>
                        <div style={{ fontWeight: 700, lineHeight: 1.3 }}>{u.name}</div>
                        <div style={{ fontSize: 12, color: 'var(--color-text-muted)', lineHeight: 1.35 }}>
                          {[u.id, u.classCode, u.department].filter(Boolean).join(' | ')}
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
                      <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                        <div
                          style={{
                            display: 'inline-flex',
                            gap: 4,
                            flexWrap: 'nowrap',
                            justifyContent: 'flex-end',
                            alignItems: 'center',
                          }}
                        >
                          <button
                            type="button"
                            className="btn btn-outline btn-sm"
                            style={compactBtn}
                            disabled={isBusy}
                            onClick={() => openEditModal(u)}
                          >
                            Sửa
                          </button>
                          <button
                            type="button"
                            className="btn btn-outline btn-sm"
                            style={compactBtn}
                            disabled={selfAccount || isBusy}
                            title={selfAccount ? 'Không thể đặt lại mật khẩu tài khoản đang đăng nhập tại đây' : 'Đặt lại mật khẩu'}
                            onClick={() => handleResetPassword(u)}
                          >
                            Đặt lại MK
                          </button>
                          <button
                            type="button"
                            className="btn btn-outline btn-sm"
                            style={compactBtn}
                            disabled={selfAccount || isBusy}
                            title={selfAccount ? 'Không thể tự khóa tài khoản đang đăng nhập' : isLocked ? 'Mở khóa tài khoản' : 'Khóa tài khoản'}
                            onClick={() => handleToggleLock(u)}
                          >
                            {isLocked ? 'Mở khóa' : 'Khóa'}
                          </button>
                          <button
                            type="button"
                            className="btn btn-danger btn-sm"
                            style={compactBtn}
                            disabled={selfAccount || isBusy}
                            title={selfAccount ? 'Không thể tự xóa tài khoản đang đăng nhập' : 'Xóa tài khoản'}
                            onClick={() => handleDeleteUser(u)}
                          >
                            Xóa
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
        <Pagination
          page={page}
          totalItems={visibleUsers.length}
          pageSize={pageSize}
          onPageChange={setPage}
          onPageSizeChange={setPageSize}
          itemLabel="tài khoản"
        />
      </div>

      {/* Modal Cấp / Sửa tài khoản */}
      <Modal
        open={userModalOpen}
        onClose={() => !saving && setUserModalOpen(false)}
        title={editingUser ? `Cập nhật tài khoản — ${editingUser.id}` : 'Cấp tài khoản mới'}
        maxWidth={520}
        footer={
          <>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={saving}
              onClick={() => setUserModalOpen(false)}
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
                disabled={isEditingSelf}
                title={isEditingSelf ? 'Không thể tự thay đổi vai trò của tài khoản đang đăng nhập' : undefined}
                onChange={(e) => setFormState((s) => ({ ...s, role: e.target.value }))}
              >
                <option value="student">Sinh viên</option>
                <option value="btc">Ban Tổ Chức</option>
                <option value="admin">Quản trị viên</option>
              </select>
              {isEditingSelf && (
                <div className="form-hint">Không thể tự thay đổi vai trò tài khoản đang đăng nhập.</div>
              )}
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
                  Chính sách mật khẩu Sinh viên: mặc định theo MSSV viết hoa (
                  <strong>{stripDomain(formState.id).toUpperCase() || 'MSSV viết hoa'}</strong>) — bắt buộc đổi ở lần đăng nhập đầu tiên.
                </>
              ) : (
                <>
                  Chính sách mật khẩu BTC / Admin:{' '}
                  <strong>hệ thống tự sinh mật khẩu ngẫu nhiên 1 lần</strong> và hiển thị sau khi tạo — bắt buộc đổi ở lần đăng nhập đầu tiên.
                </>
              )}
            </div>
          )}
        </form>
      </Modal>

      {/* Modal Hiển thị mật khẩu tạm thời 1 lần (BTC / Admin) */}
      <Modal
        open={Boolean(credentialModal)}
        onClose={() => setCredentialModal(null)}
        title={credentialModal?.actionTitle || 'Mật khẩu tạm thời (chỉ hiển thị 1 lần)'}
        subtitle={credentialModal ? `${credentialModal.fullName}${credentialModal.email ? ` — ${credentialModal.email}` : ''}` : ''}
        maxWidth={480}
        footer={
          <>
            <button
              type="button"
              className="btn btn-outline btn-sm"
              onClick={handleCopyCredentialPassword}
            >
              {copiedCredential ? 'Đã sao chép ✓' : 'Sao chép mật khẩu'}
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => setCredentialModal(null)}
            >
              Đã lưu lại &amp; Đóng
            </button>
          </>
        }
      >
        {credentialModal && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
            <div
              className="notice"
              style={{ margin: 0, borderLeftColor: 'var(--color-warning)', background: 'var(--color-warning-bg)' }}
            >
              <div className="notice-title" style={{ color: 'var(--color-warning)' }}>
                Chỉ hiển thị 1 lần duy nhất
              </div>
              <p style={{ margin: 0 }}>
                Hãy sao chép và bàn giao an toàn cho người dùng ngay bây giờ. Hệ thống không lưu mật khẩu dạng văn bản rõ và người dùng sẽ phải đổi mật khẩu ngay ở lần đăng nhập kế tiếp.
              </p>
            </div>

            <div
              style={{
                background: 'var(--color-bg-muted)',
                border: '1px solid var(--color-border)',
                borderRadius: 'var(--radius-md)',
                padding: '12px 14px',
                display: 'flex',
                flexDirection: 'column',
                gap: 10,
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <span style={{ fontSize: 13, color: 'var(--color-text-muted)', fontWeight: 600 }}>Tên đăng nhập</span>
                <strong style={{ fontSize: 14, fontFamily: 'monospace' }}>{credentialModal.username}</strong>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                <span style={{ fontSize: 13, color: 'var(--color-text-muted)', fontWeight: 600 }}>Mật khẩu tạm thời</span>
                <code
                  style={{
                    fontSize: 16,
                    fontWeight: 800,
                    color: 'var(--color-primary)',
                    background: '#FFFFFF',
                    border: '1px solid var(--color-border-rose)',
                    borderRadius: 'var(--radius-sm)',
                    padding: '4px 10px',
                    letterSpacing: '0.04em',
                    userSelect: 'all',
                  }}
                >
                  {credentialModal.tempPassword}
                </code>
              </div>
            </div>
          </div>
        )}
      </Modal>

      {/* Modal Nhập Excel (.xlsx) / CSV */}
      <Modal
        open={importModalOpen}
        onClose={handleCloseImportModal}
        title="Nhập danh sách tài khoản từ Excel (.xlsx) / CSV"
        maxWidth={680}
        footer={
          <>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={importing}
              onClick={handleCloseImportModal}
            >
              Đóng
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!importFile || importing}
              onClick={handleConfirmImport}
            >
              {importing ? 'Đang xử lý & lưu vào hệ thống...' : 'Nhập danh sách tài khoản'}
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
              <strong>Cột A:</strong> MSSV / Tên đăng nhập (bắt buộc) | <strong>Cột B:</strong> Họ và tên (bắt buộc) |{' '}
              <strong>Cột C:</strong> Lớp niên chế | <strong>Cột D:</strong> Khoa / Đơn vị |{' '}
              <strong>Cột E (tùy chọn):</strong> Vai trò (<code>student</code>, <code>btc</code>; để
              trống mặc định là <code>student</code>, không cho phép tạo <code>admin</code> hàng loạt).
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

              {Array.isArray(importReport.created_credentials) && importReport.created_credentials.length > 0 && (
                <div
                  className="notice"
                  style={{
                    margin: 0,
                    borderLeftColor: 'var(--color-warning)',
                    background: 'var(--color-warning-bg)',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 12,
                    flexWrap: 'wrap',
                  }}
                >
                  <div style={{ flex: 1, minWidth: 220 }}>
                    <div className="notice-title" style={{ color: 'var(--color-warning)' }}>
                      Mật khẩu tạm thời cho {importReport.created_credentials.length} tài khoản mới
                    </div>
                    <p style={{ margin: 0, fontSize: 12.5 }}>
                      Hệ thống đã sinh mật khẩu ngẫu nhiên an toàn và <strong>chỉ hiển thị 1 lần duy nhất</strong>. Hãy tải file CSV ngay để bàn giao cho người dùng.
                    </p>
                  </div>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    onClick={() => {
                      downloadCsv(
                        'mat_khau_tam_tai_khoan_kma.csv',
                        ['Tên đăng nhập', 'Họ và tên', 'Vai trò', 'Mật khẩu tạm thời'],
                        importReport.created_credentials.map((c) => [
                          c.username,
                          c.full_name,
                          c.role,
                          c.temp_password,
                        ])
                      );
                      setImportCredsSaved(true);
                      toast.success(
                        `Đã tải CSV mật khẩu tạm cho ${importReport.created_credentials.length} tài khoản.`
                      );
                    }}
                  >
                    Tải CSV mật khẩu tạm (chỉ hiển thị 1 lần)
                  </button>
                </div>
              )}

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
        title={faceUser ? `Ảnh xác minh — ${faceUser.name || faceUser.id} (${faceUser.id})` : ''}
        maxWidth={520}
        footer={
          <>
            <Link
              to="/admin/system#student-faces"
              className="btn btn-outline btn-sm"
              onClick={() => setFaceUser(null)}
            >
              Quản lý ảnh khuôn mặt
            </Link>
            <button type="button" className="btn btn-primary btn-sm" onClick={() => setFaceUser(null)}>
              Đóng
            </button>
          </>
        }
      >
        {faceUser && (() => {
          const safeName = (faceUser?.name || faceUser?.id || 'S').trim();
          const avatarInitial = (safeName.split(/\s+/).pop() || 'S').charAt(0).toUpperCase();
          return (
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
                {avatarInitial}
              </div>
            )}
            <div style={{ fontWeight: 700, fontSize: 16, marginBottom: 8 }}>{faceUser.name || faceUser.id}</div>
            <div style={{ marginBottom: 10 }}>
              <span className={`badge ${faceUser.faceEnrolled ? 'badge-success' : 'badge-warning'}`}>
                {faceUser.faceEnrolled ? 'Đã xác minh' : 'Chưa xác minh'}
              </span>
            </div>
            <p style={{ fontSize: 13.5, color: 'var(--color-text-muted)', margin: 0 }}>
              {faceUser.classCode || 'Chưa rõ lớp'} | {faceUser.department || 'Học viện KMA'}
            </p>
          </div>
          );
        })()}
      </Modal>
    </>
  );
}
