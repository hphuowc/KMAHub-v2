import { useState, useEffect, useMemo } from 'react';
import { KmaApi } from '../../../core/api.js';
import { useFeedback } from '../../../context/FeedbackContext.jsx';
import Modal from '../../../components/Modal.jsx';

const MAX_RESET_HANDOVER_USERS = 500;

const ROLE_LABELS = {
  student: 'Sinh viên',
  btc: 'Ban Tổ Chức',
  admin: 'Quản trị viên',
};

export default function UserExportModal({
  open,
  scope = 'filtered', // 'filtered' | 'selected'
  targetUsers = [],
  filters = {},
  isSelfUser,
  onClose,
  onResetCompleted,
}) {
  const { toast } = useFeedback();

  const [mode, setMode] = useState('directory'); // 'directory' | 'reset_handover'
  const [format, setFormat] = useState('xlsx'); // 'xlsx' | 'csv'
  const [confirmReset, setConfirmReset] = useState(false);
  const [exporting, setExporting] = useState(false);

  const resetDisabledReason = useMemo(() => {
    if (targetUsers.length === 0) {
      return 'Không có tài khoản nào trong phạm vi xuất.';
    }
    if (targetUsers.length > MAX_RESET_HANDOVER_USERS) {
      return `Chế độ đặt lại mật khẩu chỉ hỗ trợ tối đa ${MAX_RESET_HANDOVER_USERS} tài khoản mỗi lần (hiện có ${targetUsers.length}). Hãy lọc theo lớp/khóa nhỏ hơn.`;
    }
    if (targetUsers.some((u) => u.role === 'admin')) {
      return 'Phạm vi xuất có chứa tài khoản Quản trị viên (Admin). Vui lòng bỏ chọn hoặc lọc riêng Sinh viên / Ban Tổ Chức để đặt lại mật khẩu hàng loạt.';
    }
    if (isSelfUser && targetUsers.some((u) => isSelfUser(u))) {
      return 'Phạm vi xuất có chứa tài khoản đang đăng nhập nên không thể đặt lại mật khẩu hàng loạt.';
    }
    return '';
  }, [targetUsers, isSelfUser]);

  const canUseResetMode = !resetDisabledReason;

  useEffect(() => {
    if (open) {
      setMode('directory');
      setFormat('xlsx');
      setConfirmReset(false);
    }
  }, [open, scope]);

  useEffect(() => {
    if (!canUseResetMode && mode === 'reset_handover') {
      setMode('directory');
      setConfirmReset(false);
    }
  }, [canUseResetMode, mode]);

  const activeFilterTags = useMemo(() => {
    if (scope !== 'filtered') return [];
    const tags = [];
    if (filters.role && filters.role !== 'all') {
      tags.push(`Vai trò: ${ROLE_LABELS[filters.role] || filters.role}`);
    }
    if (filters.cohort && filters.cohort !== 'all') {
      tags.push(`Khóa ${filters.cohort}`);
    }
    if (filters.className && filters.className !== 'all') {
      tags.push(`Lớp: ${filters.className}`);
    }
    if (filters.faculty && filters.faculty !== 'all') {
      tags.push(`Khoa: ${filters.faculty}`);
    }
    if (filters.status && filters.status !== 'all') {
      tags.push(filters.status === 'active' ? 'Đang hoạt động' : 'Đã khóa');
    }
    if (filters.face && filters.face !== 'all') {
      tags.push(filters.face === 'enrolled' ? 'Đã có ảnh mặt' : 'Chưa có ảnh mặt');
    }
    if (filters.search && filters.search.trim()) {
      tags.push(`Từ khóa: "${filters.search.trim()}"`);
    }
    return tags;
  }, [scope, filters]);

  const handleExport = async () => {
    if (exporting || targetUsers.length === 0) return;
    if (mode === 'reset_handover' && (!canUseResetMode || !confirmReset)) return;

    const useExplicitIds = scope === 'selected' || mode === 'reset_handover';
    const payload = {
      mode,
      format,
      confirm_reset: mode === 'reset_handover' && confirmReset,
      user_ids: useExplicitIds ? targetUsers.map((u) => u.dbId) : null,
      role: !useExplicitIds && filters.role && filters.role !== 'all' ? filters.role : null,
      cohort: !useExplicitIds && filters.cohort && filters.cohort !== 'all' ? filters.cohort : null,
      class_name:
        !useExplicitIds && filters.className && filters.className !== 'all'
          ? filters.className
          : null,
      faculty:
        !useExplicitIds && filters.faculty && filters.faculty !== 'all' ? filters.faculty : null,
      is_active:
        !useExplicitIds && filters.status === 'active'
          ? true
          : !useExplicitIds && filters.status === 'locked'
          ? false
          : null,
      has_face:
        !useExplicitIds && filters.face === 'enrolled'
          ? true
          : !useExplicitIds && filters.face === 'missing'
          ? false
          : null,
      search: !useExplicitIds && filters.search?.trim() ? filters.search.trim() : null,
      sort_by:
        filters.sortBy && filters.sortBy !== 'default' ? filters.sortBy : null,
    };

    const ext = format === 'csv' ? 'csv' : 'xlsx';
    const fallbackName =
      mode === 'reset_handover'
        ? `phieu_ban_giao_tai_khoan_kma.${ext}`
        : `danh_sach_tai_khoan_kma.${ext}`;

    setExporting(true);
    try {
      await KmaApi.downloadPostFile('/admin/users/export', payload, fallbackName);
      if (mode === 'reset_handover') {
        toast.success(
          `Đã đặt lại mật khẩu và xuất phiếu bàn giao cho ${targetUsers.length} tài khoản.`
        );
        if (onResetCompleted) {
          await onResetCompleted();
        }
      } else {
        toast.success(`Đã xuất danh sách ${targetUsers.length} tài khoản (${ext.toUpperCase()}).`);
      }
      onClose?.();
    } catch (err) {
      toast.error(err.message || 'Không thể xuất danh sách tài khoản.');
    } finally {
      setExporting(false);
    }
  };

  const submitDisabled =
    exporting ||
    targetUsers.length === 0 ||
    (mode === 'reset_handover' && (!canUseResetMode || !confirmReset));

  return (
    <Modal
      open={open}
      onClose={() => !exporting && onClose?.()}
      title="Xuất danh sách tài khoản"
      maxWidth={560}
      footer={
        <>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={exporting}
            onClick={onClose}
          >
            Hủy
          </button>
          <button
            type="button"
            className={`btn btn-sm ${mode === 'reset_handover' ? 'btn-danger' : 'btn-primary'}`}
            disabled={submitDisabled}
            onClick={handleExport}
          >
            {exporting
              ? 'Đang tạo tệp...'
              : mode === 'reset_handover'
              ? `Đặt lại MK & Xuất (${targetUsers.length})`
              : `Xuất danh sách (${targetUsers.length})`}
          </button>
        </>
      }
    >
      <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
        {/* Scope Summary */}
        <div
          style={{
            background: 'var(--color-bg-muted)',
            border: '1px solid var(--color-border)',
            borderRadius: 'var(--radius-md)',
            padding: '10px 14px',
          }}
        >
          <div style={{ fontSize: 13.5, fontWeight: 700, color: 'var(--color-text-primary)' }}>
            {scope === 'selected'
              ? `Theo danh sách đã chọn (${targetUsers.length} tài khoản)`
              : `Theo bộ lọc hiện tại (${targetUsers.length} tài khoản)`}
          </div>
          {activeFilterTags.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
              {activeFilterTags.map((tag) => (
                <span key={tag} className="badge badge-neutral" style={{ fontSize: 11.5 }}>
                  {tag}
                </span>
              ))}
            </div>
          )}
        </div>

        {/* Mode Selector */}
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div className="form-label" style={{ marginBottom: 0 }}>
            Chế độ xuất dữ liệu
          </div>

          <label
            style={{
              display: 'flex',
              alignItems: 'flex-start',
              gap: 10,
              padding: '12px 14px',
              borderRadius: 'var(--radius-md)',
              border: `1.5px solid ${
                mode === 'directory' ? 'var(--color-primary)' : 'var(--color-border)'
              }`,
              background: mode === 'directory' ? 'var(--color-bg-rose)' : '#FFFFFF',
              cursor: exporting ? 'not-allowed' : 'pointer',
            }}
          >
            <input
              type="radio"
              name="exportMode"
              value="directory"
              checked={mode === 'directory'}
              disabled={exporting}
              onChange={() => {
                setMode('directory');
                setConfirmReset(false);
              }}
              style={{ marginTop: 3, accentColor: 'var(--color-primary)' }}
            />
            <div>
              <div style={{ fontWeight: 700, fontSize: 13.5, color: 'var(--color-text-primary)' }}>
                Xuất danh sách lớp (Mặc định — An toàn)
              </div>
              <div style={{ fontSize: 12.5, color: 'var(--color-text-secondary)', marginTop: 2, lineHeight: 1.45 }}>
                Xuất thông tin tài khoản (MSSV, Họ tên, Email, Lớp, Khóa, Khoa, trạng thái tài khoản &amp; ảnh khuôn mặt). Không thay đổi mật khẩu.
              </div>
            </div>
          </label>

          <label
            style={{
              display: 'flex',
              alignItems: 'flex-start',
              gap: 10,
              padding: '12px 14px',
              borderRadius: 'var(--radius-md)',
              border: `1.5px solid ${
                mode === 'reset_handover' ? 'var(--color-error)' : 'var(--color-border)'
              }`,
              background:
                mode === 'reset_handover'
                  ? 'var(--color-error-bg)'
                  : !canUseResetMode
                  ? 'var(--color-bg-muted)'
                  : '#FFFFFF',
              opacity: !canUseResetMode ? 0.72 : 1,
              cursor: !canUseResetMode || exporting ? 'not-allowed' : 'pointer',
            }}
          >
            <input
              type="radio"
              name="exportMode"
              value="reset_handover"
              checked={mode === 'reset_handover'}
              disabled={!canUseResetMode || exporting}
              onChange={() => setMode('reset_handover')}
              style={{ marginTop: 3, accentColor: 'var(--color-error)' }}
            />
            <div>
              <div style={{ fontWeight: 700, fontSize: 13.5, color: 'var(--color-text-primary)' }}>
                Đặt lại mật khẩu &amp; xuất phiếu bàn giao (1 lần)
              </div>
              <div style={{ fontSize: 12.5, color: 'var(--color-text-secondary)', marginTop: 2, lineHeight: 1.45 }}>
                Đặt lại mật khẩu (SV = MSSV, BTC = mật khẩu tạm), bắt buộc đổi ở lần đăng nhập kế tiếp, thu hồi phiên cũ và kèm cột mật khẩu trong file xuất.
              </div>
              {resetDisabledReason && (
                <div
                  style={{
                    marginTop: 6,
                    fontSize: 12,
                    fontWeight: 600,
                    color: 'var(--color-warning)',
                    lineHeight: 1.4,
                  }}
                >
                  {resetDisabledReason}
                </div>
              )}
            </div>
          </label>
        </div>

        {/* Explicit confirmation checkbox for reset_handover */}
        {mode === 'reset_handover' && canUseResetMode && (
          <label
            style={{
              display: 'flex',
              alignItems: 'flex-start',
              gap: 8,
              padding: '10px 12px',
              borderRadius: 'var(--radius-md)',
              background: 'var(--color-warning-bg)',
              border: '1px solid #FDE68A',
              fontSize: 13,
              color: '#92400E',
              fontWeight: 600,
              cursor: exporting ? 'not-allowed' : 'pointer',
            }}
          >
            <input
              type="checkbox"
              checked={confirmReset}
              disabled={exporting}
              onChange={(e) => setConfirmReset(e.target.checked)}
              style={{ marginTop: 2, width: 16, height: 16, accentColor: 'var(--color-error)', flexShrink: 0 }}
            />
            <span>
              Tôi xác nhận đặt lại mật khẩu và đăng xuất các phiên hiện có của {targetUsers.length} tài khoản trong danh sách này.
            </span>
          </label>
        )}

        {/* Format Selector */}
        <div>
          <div className="form-label" style={{ marginBottom: 8 }}>
            Định dạng tệp tải xuống
          </div>
          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            {[
              { key: 'xlsx', label: 'Excel (.xlsx)' },
              { key: 'csv', label: 'CSV (.csv)' },
            ].map((opt) => (
              <label
                key={opt.key}
                style={{
                  display: 'inline-flex',
                  alignItems: 'center',
                  gap: 8,
                  padding: '8px 14px',
                  borderRadius: 'var(--radius-md)',
                  border: `1.5px solid ${
                    format === opt.key ? 'var(--color-primary)' : 'var(--color-border)'
                  }`,
                  background: format === opt.key ? 'var(--color-bg-rose)' : '#FFFFFF',
                  fontSize: 13.5,
                  fontWeight: 600,
                  cursor: exporting ? 'not-allowed' : 'pointer',
                }}
              >
                <input
                  type="radio"
                  name="exportFormat"
                  value={opt.key}
                  checked={format === opt.key}
                  disabled={exporting}
                  onChange={() => setFormat(opt.key)}
                  style={{ accentColor: 'var(--color-primary)' }}
                />
                <span>{opt.label}</span>
              </label>
            ))}
          </div>
        </div>
      </div>
    </Modal>
  );
}
