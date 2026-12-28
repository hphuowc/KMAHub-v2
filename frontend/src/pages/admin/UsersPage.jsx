import { useState, useEffect, useMemo, useCallback, useRef, useDeferredValue } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { KmaApi, isAbortError } from '../../core/api.js';
import { extractCohort, compareVietnameseNames, copyTextToClipboard } from '../../core/listUtils.js';
import { useTableSelection } from '../../hooks/useTableSelection.js';
import { useLiveSync } from '../../hooks/useLiveSync.js';
import { useAuth } from '../../context/AuthContext.jsx';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import Modal from '../../components/Modal.jsx';
import Pagination from '../../components/Pagination.jsx';
import BulkSelectionBar from '../../components/BulkSelectionBar.jsx';
import LoadErrorState from '../../components/LoadErrorState.jsx';
import ProtectedImage from '../../components/ProtectedImage.jsx';
import UserFormModal from './users/UserFormModal.jsx';
import UserImportModal from './users/UserImportModal.jsx';
import UserExportModal from './users/UserExportModal.jsx';
import FaceUploadModal from './system/FaceUploadModal.jsx';

const ROLE_LABELS = {
  student: { label: 'Sinh viên', badge: 'badge-neutral' },
  btc: { label: 'Ban tổ chức', badge: 'badge-primary' },
  admin: { label: 'Quản trị viên', badge: 'badge-warning' },
};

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
    hasInitialPassword: Boolean(u.has_initial_password),
    mustChangePassword: Boolean(u.must_change_password),
  };
}

export default function UsersPage() {
  const { user: currentUser, refreshProfile } = useAuth();
  const { toast, confirm } = useFeedback();
  const [searchParams, setSearchParams] = useSearchParams();

  const [users, setUsers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [bulkBusy, setBulkBusy] = useState(false);
  const [busyUserIds, setBusyUserIds] = useState(() => new Set());
  const reqSeqRef = useRef(0);
  const mobileSelectAllRef = useRef(null);

  const addBusyUser = useCallback((id) => {
    setBusyUserIds((prev) => {
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  }, []);

  const removeBusyUser = useCallback((id) => {
    setBusyUserIds((prev) => {
      if (!prev.has(id)) return prev;
      const next = new Set(prev);
      next.delete(id);
      return next;
    });
  }, []);

  const [roleFilter, setRoleFilter] = useState(() => {
    const raw = searchParams.get('role') || 'all';
    return ['all', 'student', 'btc', 'admin'].includes(raw) ? raw : 'all';
  });
  const [cohortFilter, setCohortFilter] = useState(() => searchParams.get('cohort') || 'all');
  const [classFilter, setClassFilter] = useState(() => searchParams.get('class') || 'all');
  const [facultyFilter, setFacultyFilter] = useState(() => searchParams.get('faculty') || 'all');
  const [statusFilter, setStatusFilter] = useState(() => {
    const raw = searchParams.get('status') || 'all';
    return ['all', 'active', 'locked'].includes(raw) ? raw : 'all';
  });
  const [faceFilter, setFaceFilter] = useState(() => {
    const raw = searchParams.get('face') || 'all';
    return ['all', 'enrolled', 'missing'].includes(raw) ? raw : 'all';
  });
  const [sortBy, setSortBy] = useState(() => searchParams.get('sort') || 'default');
  const [searchTerm, setSearchTerm] = useState(() => searchParams.get('q') || '');
  const deferredSearchTerm = useDeferredValue(searchTerm);
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);

  const [userModalOpen, setUserModalOpen] = useState(false);
  const [editingUser, setEditingUser] = useState(null);
  const [importModalOpen, setImportModalOpen] = useState(false);
  const [exportModalState, setExportModalState] = useState(null); // null | { scope: 'filtered' | 'selected' }

  const [credentialModal, setCredentialModal] = useState(null);
  const [copiedCredential, setCopiedCredential] = useState(false);
  const [faceUser, setFaceUser] = useState(null);
  const [faceUploadTarget, setFaceUploadTarget] = useState(null);

  const initialUrlPageRef = useRef(Math.max(1, parseInt(searchParams.get('page') || '1', 10) || 1));
  const urlPageAppliedRef = useRef(false);

  const loadUsersFromBackend = useCallback(async (silent = false) => {
    const isSilent = silent === true;
    const reqId = ++reqSeqRef.current;
    if (!isSilent) {
      setLoading(true);
      setLoadError('');
    }
    try {
      const res = await KmaApi.get('/admin/users');
      if (reqSeqRef.current !== reqId) return;
      if (Array.isArray(res)) {
        setUsers(res.map(mapApiUser));
      }
      setLoadError('');
    } catch (err) {
      if (isAbortError(err) || reqSeqRef.current !== reqId) return;
      if (!isSilent) {
        const msg = err.message || 'Không thể tải danh sách tài khoản từ hệ thống.';
        setLoadError(msg);
        toast.error(msg);
      }
    } finally {
      if (!isSilent && reqSeqRef.current === reqId) setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    document.title = 'Quản lý tài khoản & Phân quyền — KMA Hub';
    loadUsersFromBackend(false);
  }, [loadUsersFromBackend]);

  useLiveSync(() => loadUsersFromBackend(true), {
    enabled:
      !userModalOpen &&
      !importModalOpen &&
      !exportModalState &&
      !credentialModal &&
      !faceUser &&
      !faceUploadTarget &&
      !bulkBusy &&
      busyUserIds.size === 0,
  });

  const isSelfUser = useCallback(
    (u) =>
      Boolean(
        (u.dbId && currentUser.dbUserId && String(u.dbId) === String(currentUser.dbUserId)) ||
          (u.email && currentUser.email && u.email.toLowerCase() === currentUser.email.toLowerCase()) ||
          (u.id && currentUser.userId && u.id.toLowerCase() === currentUser.userId.toLowerCase())
      ),
    [currentUser.dbUserId, currentUser.email, currentUser.userId]
  );

  const activeBtcCount = useMemo(
    () => users.filter((u) => u.role === 'btc' && u.status === 'active').length,
    [users]
  );

  const isLastActiveBtc = useCallback(
    (u) => Boolean(u && u.role === 'btc' && u.status === 'active' && activeBtcCount <= 1),
    [activeBtcCount]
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
    const q = deferredSearchTerm.trim().toLowerCase();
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
    deferredSearchTerm,
    sortBy,
  ]);

  const {
    page,
    setPage,
    pageSize,
    setPageSize,
    pagedItems: pagedUsers,
    selectedIds,
    setSelectedIds,
    selectableIds: selectableFilteredIds,
    selectablePageIds,
    allPageSelected,
    somePageSelected,
    allFilteredSelected,
    toggleSelectPage,
    toggleSelectRow,
    selectAllFiltered: handleSelectAllFiltered,
    clearSelection: handleClearSelection,
  } = useTableSelection(visibleUsers, {
    getId: (u) => u.dbId,
    isSelectable: (u) => !isSelfUser(u),
  });

  useEffect(() => {
    if (!loading && !urlPageAppliedRef.current) {
      urlPageAppliedRef.current = true;
      if (initialUrlPageRef.current > 1) {
        setPage(initialUrlPageRef.current);
      }
    }
  }, [loading, setPage]);

  const lastSyncedSearchRef = useRef(searchParams.toString());

  useEffect(() => {
    const current = searchParams.toString();
    if (current === lastSyncedSearchRef.current) return;
    lastSyncedSearchRef.current = current;
    const rawRole = searchParams.get('role') || 'all';
    const rawStatus = searchParams.get('status') || 'all';
    const rawFace = searchParams.get('face') || 'all';
    setRoleFilter(['all', 'student', 'btc', 'admin'].includes(rawRole) ? rawRole : 'all');
    setSearchTerm(searchParams.get('q') || '');
    setStatusFilter(['all', 'active', 'locked'].includes(rawStatus) ? rawStatus : 'all');
    setFaceFilter(['all', 'enrolled', 'missing'].includes(rawFace) ? rawFace : 'all');
    setCohortFilter(searchParams.get('cohort') || 'all');
    setClassFilter(searchParams.get('class') || 'all');
    setFacultyFilter(searchParams.get('faculty') || 'all');
    setSortBy(searchParams.get('sort') || 'default');
    setPage(Math.max(1, parseInt(searchParams.get('page') || '1', 10) || 1));
  }, [searchParams, setPage]);

  useEffect(() => {
    const next = new URLSearchParams(lastSyncedSearchRef.current);
    if (roleFilter !== 'all') next.set('role', roleFilter);
    else next.delete('role');
    if (searchTerm.trim()) next.set('q', searchTerm.trim());
    else next.delete('q');
    if (statusFilter !== 'all') next.set('status', statusFilter);
    else next.delete('status');
    if (faceFilter !== 'all') next.set('face', faceFilter);
    else next.delete('face');
    if (cohortFilter !== 'all') next.set('cohort', cohortFilter);
    else next.delete('cohort');
    if (classFilter !== 'all') next.set('class', classFilter);
    else next.delete('class');
    if (facultyFilter !== 'all') next.set('faculty', facultyFilter);
    else next.delete('faculty');
    if (sortBy !== 'default') next.set('sort', sortBy);
    else next.delete('sort');
    if (urlPageAppliedRef.current) {
      if (page > 1) next.set('page', String(page));
      else next.delete('page');
    }
    const nextStr = next.toString();
    if (nextStr !== lastSyncedSearchRef.current) {
      lastSyncedSearchRef.current = nextStr;
      setSearchParams(next, { replace: true });
    }
  }, [
    roleFilter,
    searchTerm,
    statusFilter,
    faceFilter,
    cohortFilter,
    classFilter,
    facultyFilter,
    sortBy,
    page,
    setSearchParams,
  ]);

  useEffect(() => {
    if (mobileSelectAllRef.current) {
      mobileSelectAllRef.current.indeterminate = !allPageSelected && somePageSelected;
    }
  }, [allPageSelected, somePageSelected]);

  const handleBulkAction = async (action) => {
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;

    const selectedActiveBtcCount = users.filter(
      (u) => selectedIds.has(u.dbId) && u.role === 'btc' && u.status === 'active'
    ).length;
    const willRetainLastBtc =
      (action === 'lock' || action === 'delete') &&
      activeBtcCount > 0 &&
      selectedActiveBtcCount >= activeBtcCount;
    const btcRetentionNote = willRetainLastBtc
      ? ' Hệ thống sẽ tự động giữ lại 1 tài khoản Ban Tổ Chức đang hoạt động.'
      : '';

    const actionMeta = {
      delete: {
        title: `Xóa ${ids.length} tài khoản đã chọn`,
        message: (
          <>
            Xóa vĩnh viễn{' '}
            <strong style={{ color: 'var(--color-text-primary)' }}>
              {ids.length} tài khoản
            </strong>{' '}
            đã chọn cùng dữ liệu khuôn mặt liên quan?{btcRetentionNote}
          </>
        ),
        confirmText: 'Xóa đã chọn',
        danger: true,
        verb: 'xóa',
      },
      lock: {
        title: `Khóa ${ids.length} tài khoản đã chọn`,
        message: (
          <>
            <strong style={{ color: 'var(--color-text-primary)' }}>
              {ids.length} tài khoản
            </strong>{' '}
            đã chọn sẽ bị khóa và không thể đăng nhập hay điểm danh.{btcRetentionNote} Bạn muốn
            tiếp tục?
          </>
        ),
        confirmText: 'Khóa đã chọn',
        danger: true,
        verb: 'khóa',
      },
      unlock: {
        title: `Mở khóa ${ids.length} tài khoản đã chọn`,
        message: (
          <>
            Cho phép{' '}
            <strong style={{ color: 'var(--color-text-primary)' }}>
              {ids.length} tài khoản
            </strong>{' '}
            đã chọn hoạt động trở lại?
          </>
        ),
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
    let totalSucceeded = 0;
    let totalSkipped = 0;
    const skippedReasons = new Set();
    try {
      const CHUNK = 500;
      for (let i = 0; i < ids.length; i += CHUNK) {
        const chunkIds = ids.slice(i, i + CHUNK);
        const res = await KmaApi.post('/admin/users/bulk-action', {
          action,
          user_ids: chunkIds,
        });
        totalSucceeded += Number(res?.succeeded_count ?? 0);
        totalSkipped += Number(res?.skipped_count ?? 0);
        if (Array.isArray(res?.skipped)) {
          res.skipped.forEach((item) => {
            const reason = item?.reason || item?.message;
            if (reason && typeof reason === 'string') skippedReasons.add(reason.trim());
          });
        }
      }

      await loadUsersFromBackend();
      handleClearSelection();

      const reasonDetail =
        skippedReasons.size > 0 ? ` (${Array.from(skippedReasons).slice(0, 2).join('; ')})` : '';

      if (totalSucceeded > 0 && totalSkipped > 0) {
        toast.warning(
          `Đã ${actionMeta.verb} thành công ${totalSucceeded} tài khoản (bỏ qua ${totalSkipped} tài khoản)${reasonDetail}.`
        );
      } else if (totalSucceeded > 0) {
        toast.success(`Đã ${actionMeta.verb} thành công ${totalSucceeded} tài khoản.`);
      } else {
        toast.warning(
          `Không có tài khoản nào được ${actionMeta.verb} (bỏ qua ${totalSkipped})${reasonDetail}.`
        );
      }
    } catch (err) {
      if (totalSucceeded > 0) {
        await loadUsersFromBackend();
      }
      toast.error(err.message || `Không thể thực hiện thao tác ${actionMeta.verb} hàng loạt.`);
    } finally {
      setBulkBusy(false);
    }
  };

  const openCreateModal = () => {
    setEditingUser(null);
    setUserModalOpen(true);
  };

  const openEditModal = (u) => {
    setEditingUser(u);
    setUserModalOpen(true);
  };

  const openOneTimeCredentialModal = ({ username, fullName, email, role, tempPassword, actionTitle }) => {
    setCopiedCredential(false);
    setCredentialModal({
      username,
      fullName: fullName || username,
      email: email || '',
      role: role || 'student',
      tempPassword,
      actionTitle: actionTitle || 'Mật khẩu tạm thời (dùng 1 lần)',
    });
  };

  const handleCopyCredentialPassword = async () => {
    if (!credentialModal?.tempPassword) return;
    const ok = await copyTextToClipboard(credentialModal.tempPassword);
    if (ok) {
      setCopiedCredential(true);
      toast.success('Đã sao chép mật khẩu tạm vào bộ nhớ tạm.');
    } else {
      toast.warning('Không thể tự động sao chép. Vui lòng chọn và sao chép thủ công mật khẩu trên màn hình.');
    }
  };

  const handleUserSaved = ({ mode, rawUser }) => {
    const mapped = mapApiUser(rawUser);
    if (mode === 'create') {
      setUsers((prev) => [mapped, ...prev.filter((u) => u.dbId !== mapped.dbId)]);
    } else {
      setUsers((prev) => prev.map((u) => (u.dbId === mapped.dbId ? mapped : u)));
      if (isSelfUser(mapped)) {
        refreshProfile();
      }
    }
  };

  const handleToggleLock = async (u) => {
    if (busyUserIds.has(u.dbId)) return;
    if (isSelfUser(u)) {
      toast.error('Không thể tự khóa tài khoản đang đăng nhập.');
      return;
    }
    const isLocked = u.status === 'locked';
    if (!isLocked && isLastActiveBtc(u)) {
      toast.warning('Cần giữ lại ít nhất 1 tài khoản Ban Tổ Chức đang hoạt động.');
      return;
    }
    const ok = await confirm({
      title: isLocked ? 'Mở khóa tài khoản' : 'Khóa tài khoản',
      message: isLocked ? (
        <>
          Cho phép tài khoản{' '}
          <strong style={{ color: 'var(--color-text-primary)' }}>{u.id}</strong> (
          <strong style={{ color: 'var(--color-text-primary)' }}>{u.name}</strong>) đăng nhập lại
          vào hệ thống?
        </>
      ) : (
        <>
          Tài khoản <strong style={{ color: 'var(--color-text-primary)' }}>{u.id}</strong> (
          <strong style={{ color: 'var(--color-text-primary)' }}>{u.name}</strong>) sẽ không thể
          đăng nhập hay điểm danh. Bạn chắc chắn muốn khóa?
        </>
      ),
      confirmText: isLocked ? 'Mở khóa' : 'Khóa tài khoản',
      danger: !isLocked,
    });
    if (!ok) return;

    addBusyUser(u.dbId);
    try {
      const updated = await KmaApi.put(`/admin/users/${encodeURIComponent(u.dbId)}`, {
        is_active: isLocked,
      });
      const mapped = mapApiUser(updated);
      setUsers((prev) => prev.map((item) => (item.dbId === u.dbId ? mapped : item)));
      toast.info(isLocked ? `Đã mở khóa tài khoản ${u.id}.` : `Đã khóa tài khoản ${u.id}.`);
    } catch (err) {
      toast.error(err.message || 'Không thể cập nhật trạng thái tài khoản.');
      if (err?.status === 404 || err?.status === 409) {
        loadUsersFromBackend(true);
      }
    } finally {
      removeBusyUser(u.dbId);
    }
  };

  const handleResetPassword = async (u) => {
    if (busyUserIds.has(u.dbId)) return;
    if (isSelfUser(u)) {
      toast.error('Không thể tự đặt lại mật khẩu cho tài khoản đang đăng nhập tại đây. Hãy dùng mục Hồ sơ cá nhân.');
      return;
    }
    const ok = await confirm({
      title: 'Đặt lại mật khẩu',
      message: (
        <>
          Đặt lại mật khẩu cho{' '}
          <strong style={{ color: 'var(--color-text-primary)' }}>{u.id}</strong> (
          <strong style={{ color: 'var(--color-text-primary)' }}>{u.name}</strong>)?
        </>
      ),
      confirmText: 'Đặt lại mật khẩu',
    });
    if (!ok) return;

    addBusyUser(u.dbId);
    try {
      const res = await KmaApi.post(`/admin/users/${encodeURIComponent(u.dbId || u.id)}/reset-password`);
      const tempPassword = res?.temp_password || res?.data?.temp_password;
      setUsers((prev) =>
        prev.map((item) =>
          item.dbId === u.dbId
            ? {
                ...item,
                hasInitialPassword: Boolean(
                  res?.data?.has_initial_password ?? (u.role !== 'admin')
                ),
                mustChangePassword: true,
              }
            : item
        )
      );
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
            `Đã đặt lại mật khẩu cho ${u.id} (yêu cầu đổi mật khẩu khi đăng nhập lần kế tiếp).`
        );
      }
    } catch (err) {
      toast.error(err.message || 'Không thể đặt lại mật khẩu.');
      if (err?.status === 404 || err?.status === 409) {
        loadUsersFromBackend(true);
      }
    } finally {
      removeBusyUser(u.dbId);
    }
  };

  const handleDeleteUser = async (u) => {
    if (busyUserIds.has(u.dbId)) return;
    if (isSelfUser(u)) {
      toast.error('Không thể tự xóa tài khoản đang đăng nhập.');
      return;
    }
    if (isLastActiveBtc(u)) {
      toast.warning('Cần giữ lại ít nhất 1 tài khoản Ban Tổ Chức đang hoạt động.');
      return;
    }

    const ok = await confirm({
      title: 'Xóa tài khoản',
      message: u.faceEnrolled ? (
        <>
          Xóa vĩnh viễn tài khoản{' '}
          <strong style={{ color: 'var(--color-text-primary)' }}>{u.id}</strong> (
          <strong style={{ color: 'var(--color-text-primary)' }}>{u.name}</strong>) và ảnh xác minh
          liên quan?
        </>
      ) : (
        <>
          Xóa vĩnh viễn tài khoản{' '}
          <strong style={{ color: 'var(--color-text-primary)' }}>{u.id}</strong> (
          <strong style={{ color: 'var(--color-text-primary)' }}>{u.name}</strong>)?
        </>
      ),
      confirmText: 'Xóa tài khoản',
      danger: true,
    });
    if (!ok) return;

    addBusyUser(u.dbId);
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
      if (err?.status === 404 || err?.status === 409) {
        loadUsersFromBackend(true);
      }
    } finally {
      removeBusyUser(u.dbId);
    }
  };

  const exportTargetUsers = useMemo(
    () =>
      exportModalState?.scope === 'selected'
        ? visibleUsers.filter((u) => selectedIds.has(u.dbId))
        : visibleUsers,
    [exportModalState?.scope, visibleUsers, selectedIds]
  );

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
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="btn btn-outline btn-sm"
            disabled={visibleUsers.length === 0}
            onClick={() => setExportModalState({ scope: 'filtered' })}
          >
            Xuất danh sách
          </button>
          <button
            type="button"
            className="btn btn-outline btn-sm"
            onClick={() => setImportModalOpen(true)}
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
            className="btn btn-primary btn-sm"
            disabled={bulkBusy}
            onClick={() => setExportModalState({ scope: 'selected' })}
          >
            Xuất đã chọn
          </button>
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
        ) : loadError && users.length === 0 ? (
          <LoadErrorState message={loadError} onRetry={loadUsersFromBackend} />
        ) : pagedUsers.length === 0 ? (
          <div className="kma-table-empty">Không tìm thấy tài khoản nào khớp bộ lọc.</div>
        ) : (
          <>
          <div className="table-wrapper kma-desktop-table" style={{ border: 'none', borderRadius: 0 }}>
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
                  const lastActiveBtc = isLastActiveBtc(u);
                  const isBusy = busyUserIds.has(u.dbId);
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
                            flexWrap: 'wrap',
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
                            disabled={selfAccount || isBusy || (!isLocked && lastActiveBtc)}
                            title={
                              selfAccount
                                ? 'Không thể tự khóa tài khoản đang đăng nhập'
                                : !isLocked && lastActiveBtc
                                ? 'Cần giữ lại ít nhất 1 tài khoản Ban Tổ Chức đang hoạt động'
                                : isLocked
                                ? 'Mở khóa tài khoản'
                                : 'Khóa tài khoản'
                            }
                            onClick={() => handleToggleLock(u)}
                          >
                            {isLocked ? 'Mở khóa' : 'Khóa'}
                          </button>
                          <button
                            type="button"
                            className="btn btn-danger btn-sm"
                            style={compactBtn}
                            disabled={selfAccount || isBusy || lastActiveBtc}
                            title={
                              selfAccount
                                ? 'Không thể tự xóa tài khoản đang đăng nhập'
                                : lastActiveBtc
                                ? 'Cần giữ lại ít nhất 1 tài khoản Ban Tổ Chức đang hoạt động'
                                : 'Xóa tài khoản'
                            }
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

          <div className="kma-mobile-select-all-bar">
            <label>
              <input
                ref={mobileSelectAllRef}
                type="checkbox"
                aria-label="Chọn tất cả tài khoản trên trang này"
                checked={allPageSelected}
                disabled={selectablePageIds.length === 0}
                onChange={toggleSelectPage}
              />
              <span>Chọn tất cả trên trang này ({selectablePageIds.length})</span>
            </label>
            {selectedIds.size > 0 && (
              <span style={{ color: 'var(--color-primary)', fontSize: 12.5 }}>
                Đã chọn {selectedIds.size}
              </span>
            )}
          </div>

          <div className="kma-mobile-card-list">
            {pagedUsers.map((u) => {
              const roleInfo = ROLE_LABELS[u.role] || ROLE_LABELS.student;
              const isLocked = u.status === 'locked';
              const selfAccount = isSelfUser(u);
              const lastActiveBtc = isLastActiveBtc(u);
              const isBusy = busyUserIds.has(u.dbId);
              const isSelected = selectedIds.has(u.dbId);
              return (
                <article
                  key={u.dbId}
                  className={`kma-mobile-card${isSelected ? ' kma-row-selected' : ''}`}
                >
                  <div className="kma-mobile-card-head">
                    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, minWidth: 0 }}>
                      <input
                        type="checkbox"
                        className="kma-checkbox"
                        aria-label={`Chọn tài khoản ${u.id}`}
                        checked={isSelected}
                        disabled={selfAccount}
                        onChange={() => toggleSelectRow(u.dbId)}
                        style={{ marginTop: 3, flexShrink: 0 }}
                      />
                      <div style={{ minWidth: 0 }}>
                        <div className="kma-mobile-card-title">{u.name}</div>
                        <div style={{ fontSize: 12, color: 'var(--color-text-muted)' }}>
                          {[u.id, u.classCode, u.department].filter(Boolean).join(' | ')}
                        </div>
                      </div>
                    </div>
                    <span className={`badge ${isLocked ? 'badge-error' : 'badge-success'}`}>
                      {isLocked ? 'Đã khóa' : 'Hoạt động'}
                    </span>
                  </div>
                  <div className="kma-mobile-card-meta">
                    <div style={{ wordBreak: 'break-all' }}>{u.email}</div>
                  </div>
                  <div className="kma-mobile-card-badges" style={{ alignItems: 'center' }}>
                    <span className={`badge ${roleInfo.badge}`}>{roleInfo.label}</span>
                    {u.role === 'student' && (
                      <button
                        type="button"
                        className="action-link"
                        style={{ background: 'none', border: 'none', fontSize: 12.5, padding: 0 }}
                        onClick={() => setFaceUser(u)}
                      >
                        {u.faceEnrolled ? 'Ảnh mặt: Đã có (Xem)' : 'Ảnh mặt: Chưa có'}
                      </button>
                    )}
                  </div>
                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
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
                      onClick={() => handleResetPassword(u)}
                    >
                      Đặt lại MK
                    </button>
                    <button
                      type="button"
                      className="btn btn-outline btn-sm"
                      style={compactBtn}
                      disabled={selfAccount || isBusy || (!isLocked && lastActiveBtc)}
                      title={
                        selfAccount
                          ? 'Không thể tự khóa tài khoản đang đăng nhập'
                          : !isLocked && lastActiveBtc
                          ? 'Cần giữ lại ít nhất 1 tài khoản Ban Tổ Chức đang hoạt động'
                          : isLocked
                          ? 'Mở khóa tài khoản'
                          : 'Khóa tài khoản'
                      }
                      onClick={() => handleToggleLock(u)}
                    >
                      {isLocked ? 'Mở khóa' : 'Khóa'}
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      style={compactBtn}
                      disabled={selfAccount || isBusy || lastActiveBtc}
                      title={
                        selfAccount
                          ? 'Không thể tự xóa tài khoản đang đăng nhập'
                          : lastActiveBtc
                          ? 'Cần giữ lại ít nhất 1 tài khoản Ban Tổ Chức đang hoạt động'
                          : 'Xóa tài khoản'
                      }
                      onClick={() => handleDeleteUser(u)}
                    >
                      Xóa
                    </button>
                  </div>
                </article>
              );
            })}
          </div>
          </>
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
      <UserFormModal
        open={userModalOpen}
        editingUser={editingUser}
        isEditingSelf={Boolean(editingUser && isSelfUser(editingUser))}
        isLastActiveBtc={Boolean(editingUser && isLastActiveBtc(editingUser))}
        onClose={() => setUserModalOpen(false)}
        onSaved={handleUserSaved}
        onShowCredential={openOneTimeCredentialModal}
      />

      {/* Modal Xuất danh sách / Phiếu bàn giao */}
      <UserExportModal
        open={Boolean(exportModalState)}
        scope={exportModalState?.scope || 'filtered'}
        targetUsers={exportTargetUsers}
        filters={{
          role: roleFilter,
          cohort: cohortFilter,
          className: classFilter,
          faculty: facultyFilter,
          status: statusFilter,
          face: faceFilter,
          search: searchTerm,
          sortBy,
        }}
        isSelfUser={isSelfUser}
        onClose={() => setExportModalState(null)}
        onResetCompleted={() => loadUsersFromBackend(true)}
      />

      {/* Modal Nhập Excel (.xlsx) / CSV */}
      <UserImportModal
        open={importModalOpen}
        onClose={() => setImportModalOpen(false)}
        onImported={loadUsersFromBackend}
      />

      {/* Modal Hiển thị mật khẩu tạm thời 1 lần (mọi vai trò) */}
      <Modal
        open={Boolean(credentialModal)}
        onClose={() => setCredentialModal(null)}
        title={credentialModal?.actionTitle || 'Mật khẩu tạm thời (dùng 1 lần)'}
        subtitle={
          credentialModal
            ? `${credentialModal.fullName}${credentialModal.email ? ` — ${credentialModal.email}` : ''}`
            : ''
        }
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
              style={{ margin: 0, borderColor: '#FDE68A', background: 'var(--color-warning-bg)' }}
            >
              <div className="notice-title" style={{ color: 'var(--color-warning)' }}>
                Mật khẩu tạm thời dùng 1 lần
              </div>
              <p style={{ margin: 0 }}>
                Sao chép và gửi cho người dùng (bắt buộc đổi khi đăng nhập).{' '}
                {credentialModal.role === 'admin' ? (
                  <>Mật khẩu Admin chỉ hiển thị một lần tại đây.</>
                ) : (
                  <>Có thể xuất lại trong mục Xuất danh sách cho đến khi người dùng đổi mật khẩu.</>
                )}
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

      {/* Modal Xem hồ sơ ảnh khuôn mặt */}
      <Modal
        open={Boolean(faceUser)}
        onClose={() => setFaceUser(null)}
        title={faceUser ? `Ảnh xác minh — ${faceUser.name || faceUser.id} (${faceUser.id})` : ''}
        maxWidth={520}
        footer={
          <>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={() => {
                if (!faceUser) return;
                const target = {
                  user_id: faceUser.dbId,
                  student_code: faceUser.student_code || faceUser.id,
                  full_name: faceUser.name,
                  has_face_profile: faceUser.faceEnrolled,
                  image_url: faceUser.faceImageUrl || '',
                };
                setFaceUser(null);
                setFaceUploadTarget(target);
              }}
            >
              Tải / Sửa ảnh mặt
            </button>
            <Link
              to="/admin/system?tab=faces"
              className="btn btn-outline btn-sm"
              onClick={() => setFaceUser(null)}
            >
              Danh sách ảnh SV
            </Link>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setFaceUser(null)}>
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
                    thumbSize={512}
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

      {/* Modal Tải / Cập nhật trực tiếp ảnh khuôn mặt SV */}
      <FaceUploadModal
        target={faceUploadTarget}
        onClose={() => setFaceUploadTarget(null)}
        onUploaded={(updated) => {
          if (!updated?.user_id) return;
          setUsers((prev) =>
            prev.map((u) =>
              String(u.dbId) === String(updated.user_id)
                ? {
                    ...u,
                    faceEnrolled: true,
                    faceImageUrl: updated.image_url || u.faceImageUrl,
                  }
                : u
            )
          );
        }}
      />
    </>
  );
}
