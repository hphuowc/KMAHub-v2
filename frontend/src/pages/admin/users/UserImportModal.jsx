import { useState, useEffect } from 'react';
import { KmaApi } from '../../../core/api.js';
import { downloadCsv } from '../../../core/dataStore.js';
import { useFeedback } from '../../../context/FeedbackContext.jsx';
import Modal from '../../../components/Modal.jsx';

export default function UserImportModal({ open, onClose, onImported }) {
  const { toast, confirm } = useFeedback();

  const [importFile, setImportFile] = useState(null);
  const [importReport, setImportReport] = useState(null);
  const [importFilter, setImportFilter] = useState('all');
  const [importCredsSaved, setImportCredsSaved] = useState(false);
  const [importing, setImporting] = useState(false);

  useEffect(() => {
    if (open) {
      setImportFile(null);
      setImportReport(null);
      setImportFilter('all');
      setImportCredsSaved(false);
    }
  }, [open]);

  const hasUnsavedCreds =
    open &&
    Array.isArray(importReport?.created_credentials) &&
    importReport.created_credentials.length > 0 &&
    !importCredsSaved;

  useEffect(() => {
    if (!hasUnsavedCreds) return undefined;
    const handleBeforeUnload = (e) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [hasUnsavedCreds]);

  const reportItems = Array.isArray(importReport?.items) ? importReport.items : [];
  const failedRows = reportItems.length > 0
    ? reportItems.filter(
        (it) => it.status !== 'created' && it.status !== 'skipped_duplicate'
      )
    : Array.isArray(importReport?.failed_rows)
    ? importReport.failed_rows
    : Array.isArray(importReport?.errors)
    ? importReport.errors
    : [];

  const handleDownloadFailedCsv = () => {
    if (failedRows.length === 0) return;
    downloadCsv(
      'dong_loi_nhap_tai_khoan_kma.csv',
      [
        'Dòng',
        'MSSV / Tên đăng nhập',
        'Họ và tên',
        'Lớp niên chế',
        'Khoa / Đơn vị',
        'Vai trò',
        'Lý do lỗi',
      ],
      failedRows.map((it) => [
        it.row_number ?? '',
        it.student_code ?? it.username ?? '',
        it.full_name ?? '',
        it.class_name ?? '',
        it.faculty ?? it.department ?? '',
        it.role ?? '',
        it.message ?? it.reason ?? 'Lỗi dữ liệu',
      ])
    );
    toast.success(`Đã tải CSV ${failedRows.length} dòng lỗi để chỉnh sửa và nhập lại.`);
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
        message: `Có ${importReport.created_credentials.length} tài khoản mới được sinh mật khẩu tạm và bạn chưa tải xuống CSV. Với tài khoản không phải Admin, bạn vẫn có thể xuất lại qua mục Xuất danh sách → Phiếu bàn giao kèm mật khẩu cho đến khi người dùng tự đổi mật khẩu. Bạn có chắc muốn đóng hộp thoại này?`,
        confirmText: 'Vẫn đóng',
        cancelText: 'Quay lại tải CSV',
        danger: true,
      });
      if (!ok) return;
    }
    onClose();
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
      setImportFilter('all');
      setImportFile(null);
      setImportCredsSaved(false);
      if (onImported) {
        await onImported();
      }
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

  return (
    <Modal
      open={open}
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
            <div
              style={{
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 8,
                flexWrap: 'wrap',
              }}
            >
              <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                <span className="badge badge-success">Tạo mới: {importReport.created_count}</span>
                <span className="badge badge-warning">Trùng bỏ qua: {importReport.skipped_count}</span>
                <span className="badge badge-error">Lỗi dữ liệu: {importReport.error_count}</span>
                <span className="badge badge-neutral">Tổng dòng: {importReport.total_rows}</span>
              </div>
              {failedRows.length > 0 && (
                <button
                  type="button"
                  className="btn btn-outline btn-sm"
                  onClick={handleDownloadFailedCsv}
                >
                  Tải CSV dòng lỗi ({failedRows.length})
                </button>
              )}
            </div>

            {Array.isArray(importReport.created_credentials) && importReport.created_credentials.length > 0 && (
              <div
                className="notice"
                style={{
                  margin: 0,
                  borderColor: '#FDE68A',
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
                    Hệ thống đã sinh mật khẩu dùng 1 lần ngẫu nhiên an toàn. Hãy tải file CSV ngay để bàn giao cho người dùng (với tài khoản không phải Admin, bạn vẫn có thể xuất lại qua mục <strong>Xuất danh sách → Phiếu bàn giao kèm mật khẩu</strong> cho đến khi người dùng tự đổi mật khẩu).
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
                  Tải CSV mật khẩu tạm
                </button>
              </div>
            )}

            <div className="filter-tabs">
              {[
                { key: 'all', label: `Tất cả (${reportItems.length})` },
                { key: 'created', label: `Tạo mới (${importReport.created_count})` },
                { key: 'skipped_duplicate', label: `Trùng (${importReport.skipped_count})` },
                { key: 'error', label: `Lỗi (${importReport.error_count})` },
              ].map((t) => (
                <button
                  key={t.key}
                  type="button"
                  className={`filter-tab${importFilter === t.key ? ' active' : ''}`}
                  onClick={() => setImportFilter(t.key)}
                >
                  {t.label}
                </button>
              ))}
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
                  {reportItems
                    .filter((it) => {
                      if (importFilter === 'all') return true;
                      if (importFilter === 'error') {
                        return it.status !== 'created' && it.status !== 'skipped_duplicate';
                      }
                      return it.status === importFilter;
                    })
                    .map((it) => (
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
  );
}
