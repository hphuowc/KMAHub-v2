import { useState, useEffect, useMemo, useRef } from 'react';
import { KmaApi } from '../../../core/api.js';
import { useFeedback } from '../../../context/FeedbackContext.jsx';
import Modal from '../../../components/Modal.jsx';

const MAX_RESET_HANDOVER_USERS = 500;
const MAX_EXPLICIT_USER_IDS = 2000;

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

  const [mode, setMode] = useState('handover_initial'); // 'handover_initial' | 'reset_handover'
  const [format, setFormat] = useState('xlsx'); // 'xlsx' | 'csv'
  const [confirmReset, setConfirmReset] = useState(false);
  const [skipActivated, setSkipActivated] = useState(true);
  const [exporting, setExporting] = useState(false);

  const statusBreakdown = useMemo(() => {
    let readyInitialCount = 0;
    let activatedCount = 0;
    let legacyMissingCount = 0;
    for (let i = 0; i < targetUsers.length; i += 1) {
      const u = targetUsers[i];
      if (u.role === 'admin') {
        continue;
      }
      if (u.hasInitialPassword) {
        readyInitialCount += 1;
      } else if (u.mustChangePassword) {
        legacyMissingCount += 1;
      } else {
        activatedCount += 1;
      }
    }
    return { readyInitialCount, activatedCount, legacyMissingCount };
  }, [targetUsers]);

  const { readyInitialCount, activatedCount, legacyMissingCount } = statusBreakdown;
  const activatedCountRef = useRef(activatedCount);
  activatedCountRef.current = activatedCount;
  const affectedResetCount = skipActivated
    ? Math.max(0, targetUsers.length - activatedCount)
    : targetUsers.length;
  const selectedExceedsLimit = scope === 'selected' && targetUsers.length > MAX_EXPLICIT_USER_IDS;
  const resetHasNoAffectedUsers = mode === 'reset_handover' && affectedResetCount === 0;

  const resetDisabledReason = useMemo(() => {
    if (targetUsers.length === 0) {
      return 'Không có tài khoản nào trong phạm vi xuất.';
    }
    if (targetUsers.length > MAX_RESET_HANDOVER_USERS) {
      return `Chế độ cấp lại mật khẩu chỉ hỗ trợ tối đa ${MAX_RESET_HANDOVER_USERS} tài khoản mỗi lần (hiện có ${targetUsers.length}). Hãy lọc theo lớp/khóa nhỏ hơn.`;
    }
    if (targetUsers.some((u) => u.role === 'admin')) {
      return 'Phạm vi xuất có chứa tài khoản Quản trị viên (Admin). Vui lòng bỏ chọn hoặc lọc riêng Sinh viên / Ban Tổ Chức để cấp lại mật khẩu hàng loạt.';
    }
    if (isSelfUser && targetUsers.some((u) => isSelfUser(u))) {
      return 'Phạm vi xuất có chứa tài khoản đang đăng nhập nên không thể cấp lại mật khẩu hàng loạt.';
    }
    return '';
  }, [targetUsers, isSelfUser]);

  const canUseResetMode = !resetDisabledReason;

  useEffect(() => {
    if (open) {
      setMode('handover_initial');
      setFormat('xlsx');
      setConfirmReset(false);
      setSkipActivated(activatedCountRef.current > 0);
    }
  }, [open, scope]);

  useEffect(() => {
    if (!canUseResetMode && mode === 'reset_handover') {
      setMode('handover_initial');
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
    if (exporting || targetUsers.length === 0 || selectedExceedsLimit) return;
    if (mode === 'reset_handover' && (!canUseResetMode || !confirmReset || resetHasNoAffectedUsers)) return;

    const useExplicitIds =
      (scope === 'selected' ||
        mode === 'reset_handover' ||
        (Boolean(filters.cohort) && filters.cohort !== 'all')) &&
      targetUsers.length <= MAX_EXPLICIT_USER_IDS;
    const payload = {
      mode,
      format,
      confirm_reset: mode === 'reset_handover' && confirmReset,
      skip_activated: mode === 'reset_handover' ? Boolean(skipActivated) : false,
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
    const fallbackName = `phieu_ban_giao_tai_khoan_kma.${ext}`;

    setExporting(true);
    try {
      await KmaApi.downloadPostFile('/admin/users/export', payload, fallbackName);
      if (mode === 'reset_handover') {
        toast.success(
          skipActivated && activatedCount > 0
            ? `Đã cấp lại mật khẩu tạm cho ${affectedResetCount} tài khoản và xuất phiếu bàn giao (${targetUsers.length} tài khoản).`
            : `Đã cấp lại mật khẩu tạm mới và xuất phiếu bàn giao cho ${targetUsers.length} tài khoản.`
        );
        if (onResetCompleted) {
          await onResetCompleted();
        }
      } else {
        toast.success(
          `Đã xuất phiếu bàn giao kèm mật khẩu cho ${targetUsers.length} tài khoản (${ext.toUpperCase()}).`
        );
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
    selectedExceedsLimit ||
    (mode === 'reset_handover' && (!canUseResetMode || !confirmReset || resetHasNoAffectedUsers));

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
              ? `Cấp lại MK & Xuất (${targetUsers.length})`
              : `Xuất phiếu bàn giao (${targetUsers.length})`}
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
          {targetUsers.length > 0 && (
            <div
              style={{
                marginTop: 6,
                fontSize: 12,
                color: 'var(--color-text-secondary)',
                display: 'flex',
                flexWrap: 'wrap',
                gap: 6,
                alignItems: 'center',
              }}
            >
              <span>
                Chưa kích hoạt (xuất kèm MK):{' '}
                <strong style={{ color: 'var(--color-success)' }}>{readyInitialCount + legacyMissingCount}</strong>
              </span>
              <span aria-hidden="true">·</span>
              <span>
                Đã tự đổi mật khẩu:{' '}
                <strong style={{ color: 'var(--color-text-primary)' }}>{activatedCount}</strong>
              </span>
            </div>
          )}
          {activeFilterTags.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 8 }}>
              {activeFilterTags.map((tag) => (
                <span key={tag} className="badge badge-neutral" style={{ fontSize: 11.5 }}>
                  {tag}
                </span>
              ))}
            </div>
          )}
          {selectedExceedsLimit && (
            <div
              style={{
                marginTop: 8,
                padding: '8px 10px',
                borderRadius: 'var(--radius-sm, 6px)',
                background: 'var(--color-error-bg)',
                border: '1px solid #FECACA',
                fontSize: 12.5,
                fontWeight: 600,
                color: 'var(--color-error)',
                lineHeight: 1.45,
              }}
            >
              Chỉ hỗ trợ xuất trực tiếp tối đa 2.000 tài khoản đã chọn cùng lúc (hiện đang chọn{' '}
              {targetUsers.length.toLocaleString('vi-VN')}). Vui lòng giảm số tài khoản chọn hoặc xuất theo bộ lọc.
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
                mode === 'handover_initial' ? 'var(--color-primary)' : 'var(--color-border)'
              }`,
              background: mode === 'handover_initial' ? 'var(--color-bg-rose)' : '#FFFFFF',
              cursor: exporting ? 'not-allowed' : 'pointer',
            }}
          >
            <input
              type="radio"
              name="exportMode"
              value="handover_initial"
              checked={mode === 'handover_initial'}
              disabled={exporting}
              onChange={() => {
                setMode('handover_initial');
                setConfirmReset(false);
              }}
              style={{ marginTop: 3, accentColor: 'var(--color-primary)' }}
            />
            <div>
              <div style={{ fontWeight: 700, fontSize: 13.5, color: 'var(--color-text-primary)' }}>
                Phiếu bàn giao kèm mật khẩu (Mặc định — An toàn)
              </div>
              <div style={{ fontSize: 12.5, color: 'var(--color-text-secondary)', marginTop: 2, lineHeight: 1.45 }}>
                Xuất gọn 7 cột (<strong>STT, Họ và tên, Mã sinh viên, Khoa, Lớp, Vai trò, Mật khẩu</strong>) kèm mật khẩu dùng 1 lần cho mọi tài khoản chưa kích hoạt; không làm gián đoạn tài khoản đã tự đổi mật khẩu riêng.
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
                Cấp lại mật khẩu tạm mới &amp; xuất phiếu bàn giao
              </div>
              <div style={{ fontSize: 12.5, color: 'var(--color-text-secondary)', marginTop: 2, lineHeight: 1.45 }}>
                Sinh mật khẩu dùng 1 lần mới (12 ký tự), ép đổi ở lần đăng nhập kế tiếp, thu hồi phiên cũ và kèm cột mật khẩu trong tệp xuất.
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

        {/* Smart skip-activated option & explicit confirmation for reset_handover */}
        {mode === 'reset_handover' && canUseResetMode && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <label
              style={{
                display: 'flex',
                alignItems: 'flex-start',
                gap: 8,
                padding: '10px 12px',
                borderRadius: 'var(--radius-md)',
                background: 'var(--color-bg-muted)',
                border: '1px solid var(--color-border)',
                fontSize: 13,
                color: 'var(--color-text-primary)',
                fontWeight: 600,
                cursor: exporting ? 'not-allowed' : 'pointer',
              }}
            >
              <input
                type="checkbox"
                checked={skipActivated}
                disabled={exporting}
                onChange={(e) => setSkipActivated(e.target.checked)}
                style={{ marginTop: 2, width: 16, height: 16, accentColor: 'var(--color-primary)', flexShrink: 0 }}
              />
              <span>
                Bỏ qua tài khoản đã tự đổi mật khẩu (chỉ cấp lại cho tài khoản chưa kích hoạt / tài khoản cũ)
              </span>
            </label>

            {resetHasNoAffectedUsers && (
              <div
                style={{
                  padding: '9px 12px',
                  borderRadius: 'var(--radius-md)',
                  background: 'var(--color-bg-muted)',
                  border: '1px solid var(--color-border)',
                  fontSize: 12.5,
                  color: 'var(--color-text-secondary)',
                  lineHeight: 1.45,
                }}
              >
                Tất cả tài khoản trong phạm vi này đều đã tự đổi mật khẩu nên không có tài khoản nào cần cấp lại. Bạn có thể bỏ chọn &ldquo;Bỏ qua tài khoản đã tự đổi mật khẩu&rdquo; hoặc chuyển sang chế độ <strong>Phiếu bàn giao kèm mật khẩu (Mặc định)</strong>.
              </div>
            )}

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
                {skipActivated && activatedCount > 0
                  ? `Tôi xác nhận cấp lại mật khẩu tạm mới và đăng xuất phiên hiện có của ${affectedResetCount} tài khoản chưa kích hoạt (giữ nguyên ${activatedCount} tài khoản đã tự đổi mật khẩu).`
                  : `Tôi xác nhận cấp lại mật khẩu tạm mới và đăng xuất các phiên hiện có của ${targetUsers.length} tài khoản trong danh sách này.`}
              </span>
            </label>
          </div>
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
