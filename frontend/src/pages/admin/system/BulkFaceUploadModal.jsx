import { useState, useEffect, useRef } from 'react';
import { KmaApi } from '../../../core/api.js';
import { useFeedback } from '../../../context/FeedbackContext.jsx';
import Modal from '../../../components/Modal.jsx';

export default function BulkFaceUploadModal({ open, onClose, onCompleted }) {
  const { toast } = useFeedback();
  const folderInputRef = useRef(null);

  const [bulkFiles, setBulkFiles] = useState([]);
  const [bulkOverwrite, setBulkOverwrite] = useState(true);
  const [bulkUploading, setBulkUploading] = useState(false);
  const [bulkProgressText, setBulkProgressText] = useState('');
  const [bulkReport, setBulkReport] = useState(null);
  const [bulkFilterStatus, setBulkFilterStatus] = useState('all');

  useEffect(() => {
    if (open) {
      setBulkFiles([]);
      setBulkReport(null);
      setBulkFilterStatus('all');
      setBulkProgressText('');
      if (folderInputRef.current) {
        folderInputRef.current.setAttribute('webkitdirectory', '');
        folderInputRef.current.setAttribute('directory', '');
      }
    }
  }, [open]);

  const handleClose = () => {
    if (bulkUploading) return;
    onClose?.();
  };

  const handlePickBulkFiles = (e) => {
    const MAX_ZIP_BYTES = 500 * 1024 * 1024;
    const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
    const MAX_TOTAL_BYTES = 500 * 1024 * 1024;

    const selected = Array.from(e.target.files || []).filter((f) => {
      const n = (f.name || '').toLowerCase();
      return (
        n.endsWith('.jpg') ||
        n.endsWith('.jpeg') ||
        n.endsWith('.png') ||
        n.endsWith('.webp') ||
        n.endsWith('.zip')
      );
    });
    e.target.value = '';

    if (selected.length === 0) {
      toast.warning('Không tìm thấy tệp ảnh (.jpg/.png/.webp) hoặc tệp nén .zip hợp lệ.');
      return;
    }

    const oversizedZip = selected.find(
      (f) => (f.name || '').toLowerCase().endsWith('.zip') && f.size > MAX_ZIP_BYTES
    );
    if (oversizedZip) {
      toast.error(`Tệp nén "${oversizedZip.name}" vượt quá giới hạn tối đa 500MB.`);
      return;
    }

    const oversizedImages = selected.filter(
      (f) => !(f.name || '').toLowerCase().endsWith('.zip') && f.size > MAX_IMAGE_BYTES
    );
    if (oversizedImages.length > 0) {
      toast.error(
        `Có ${oversizedImages.length} ảnh vượt quá giới hạn 10MB/ảnh (ví dụ: "${oversizedImages[0].name}"). Vui lòng nén hoặc chọn lại.`
      );
      return;
    }

    const totalSize = selected.reduce((sum, f) => sum + (f.size || 0), 0);
    if (totalSize > MAX_TOTAL_BYTES) {
      toast.error('Tổng dung lượng lô ảnh tải lên vượt quá giới hạn 500MB. Hãy chia nhỏ hoặc nén bớt ảnh.');
      return;
    }

    setBulkFiles(selected);
    setBulkReport(null);
  };

  const handleRunBulkFaceUpload = async () => {
    if (bulkFiles.length === 0) {
      toast.warning('Vui lòng chọn danh sách ảnh, thư mục ảnh hoặc file .zip trước khi tải lên.');
      return;
    }
    setBulkUploading(true);
    setBulkProgressText('');
    const merged = {
      total_files: 0,
      success_count: 0,
      skipped_existing_count: 0,
      not_found_count: 0,
      no_face_count: 0,
      error_count: 0,
      items: [],
    };
    try {
      const hasZip = bulkFiles.some((f) => (f.name || '').toLowerCase().endsWith('.zip'));
      const CHUNK_SIZE = 25;
      const chunks = [];
      if (hasZip || bulkFiles.length <= CHUNK_SIZE) {
        chunks.push(bulkFiles);
      } else {
        for (let i = 0; i < bulkFiles.length; i += CHUNK_SIZE) {
          chunks.push(bulkFiles.slice(i, i + CHUNK_SIZE));
        }
      }

      let processed = 0;
      for (let cIdx = 0; cIdx < chunks.length; cIdx += 1) {
        const batch = chunks[cIdx];
        setBulkProgressText(
          hasZip
            ? `Đang giải nén & phân tích tệp ZIP (${batch[0]?.name || ''})...`
            : `Đang xử lý đợt ${cIdx + 1}/${chunks.length} (${processed}/${bulkFiles.length} ảnh)...`
        );
        const fd = new FormData();
        fd.append('overwrite', bulkOverwrite ? 'true' : 'false');
        batch.forEach((f) => {
          fd.append('files', f, f.name);
        });
        const report = await KmaApi.uploadForm('/admin/faces/bulk', fd);
        merged.total_files += report.total_files || 0;
        merged.success_count += report.success_count || 0;
        merged.skipped_existing_count += report.skipped_existing_count || 0;
        merged.not_found_count += report.not_found_count || 0;
        merged.no_face_count += report.no_face_count || 0;
        merged.error_count += report.error_count || 0;
        if (Array.isArray(report.items)) {
          merged.items.push(...report.items);
        }
        processed += batch.length;
      }

      setBulkReport(merged);
      setBulkFiles([]);
      if (onCompleted) {
        await onCompleted();
      }
      if (merged.success_count > 0) {
        toast.success(
          `Đã gán thành công ${merged.success_count}/${merged.total_files} ảnh khuôn mặt sinh viên.`
        );
      } else {
        toast.warning('Hoàn tất quét danh sách ảnh — không có ảnh mới nào được lưu (xem bảng chi tiết).');
      }
    } catch (err) {
      if (merged.items.length > 0) {
        setBulkReport(merged);
        if (onCompleted) {
          await onCompleted();
        }
      }
      toast.error(err.message || 'Không thể xử lý tải ảnh khuôn mặt hàng loạt.');
    } finally {
      setBulkUploading(false);
      setBulkProgressText('');
    }
  };

  return (
    <Modal
      open={open}
      onClose={handleClose}
      title="Nhập hàng loạt ảnh xác minh sinh viên"
      maxWidth={740}
      footer={
        <>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={bulkUploading}
            onClick={handleClose}
          >
            Đóng
          </button>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={bulkFiles.length === 0 || bulkUploading}
            onClick={handleRunBulkFaceUpload}
          >
            {bulkUploading
              ? bulkProgressText || 'Đang đối chiếu & trích xuất khuôn mặt...'
              : `Tải lên & Tự khớp (${bulkFiles.length} tệp)`}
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
            fontSize: 13,
            color: 'var(--color-text-secondary)',
          }}
        >
          <strong>Quy ước tên file:</strong> <code>&lt;MSSV&gt;.jpg</code> / <code>.png</code> /{' '}
          <code>.webp</code> (không phân biệt chữ hoa/thường). Với số lượng lớn (1.000+ sinh viên), khuyên dùng{' '}
          <strong>Chọn cả thư mục</strong> hoặc nén tất cả vào <strong>1 file .zip</strong> để tải lên 1 lần.
        </div>

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <label className="btn btn-outline btn-sm" style={{ cursor: 'pointer' }}>
            Chọn nhiều ảnh (.jpg/.png/.webp)
            <input
              type="file"
              accept="image/jpeg,image/png,image/webp"
              multiple
              style={{ display: 'none' }}
              disabled={bulkUploading}
              onChange={handlePickBulkFiles}
            />
          </label>
          <label className="btn btn-outline btn-sm" style={{ cursor: 'pointer' }}>
            Chọn cả thư mục ảnh
            <input
              ref={folderInputRef}
              type="file"
              multiple
              style={{ display: 'none' }}
              disabled={bulkUploading}
              onChange={handlePickBulkFiles}
            />
          </label>
          <label className="btn btn-primary btn-sm" style={{ cursor: 'pointer' }}>
            Tải 1 file nén (.zip)
            <input
              type="file"
              accept=".zip,application/zip"
              style={{ display: 'none' }}
              disabled={bulkUploading}
              onChange={handlePickBulkFiles}
            />
          </label>
        </div>

        <label style={{ display: 'inline-flex', alignItems: 'center', gap: 8, fontSize: 13.5, cursor: 'pointer' }}>
          <input
            type="checkbox"
            checked={bulkOverwrite}
            disabled={bulkUploading}
            onChange={(e) => setBulkOverwrite(e.target.checked)}
            style={{ width: 16, height: 16, accentColor: 'var(--color-primary)' }}
          />
          <span>Ghi đè ảnh cũ nếu sinh viên đã có ảnh khuôn mặt 1:1</span>
        </label>

        {bulkFiles.length > 0 && !bulkReport && (
          <div style={{ fontSize: 13, color: 'var(--color-primary)', fontWeight: 700 }}>
            Đã chọn {bulkFiles.length} tệp sẵn sàng tải lên:{' '}
            <span style={{ fontWeight: 500, color: 'var(--color-text-muted)' }}>
              {bulkFiles
                .slice(0, 6)
                .map((f) => f.name)
                .join(', ')}
              {bulkFiles.length > 6 ? `, +${bulkFiles.length - 6} tệp khác` : ''}
            </span>
          </div>
        )}

        {bulkReport && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <span className="badge badge-success">Thành công: {bulkReport.success_count}</span>
              <span className="badge badge-neutral">Bỏ qua đã có: {bulkReport.skipped_existing_count}</span>
              <span className="badge badge-warning">Không khớp MSSV: {bulkReport.not_found_count}</span>
              <span className="badge badge-error">Không thấy mặt: {bulkReport.no_face_count}</span>
              {bulkReport.error_count > 0 && (
                <span className="badge badge-error">Lỗi tệp: {bulkReport.error_count}</span>
              )}
            </div>

            <div className="filter-tabs">
              {[
                { key: 'all', label: `Tất cả (${bulkReport.items.length})` },
                { key: 'success', label: 'Thành công' },
                { key: 'not_found', label: 'Không khớp MSSV' },
                { key: 'no_face', label: 'Không thấy mặt' },
                { key: 'skipped_existing', label: 'Đã bỏ qua' },
                { key: 'invalid_file', label: `Lỗi tệp (${bulkReport.error_count || 0})` },
              ].map((t) => (
                <button
                  key={t.key}
                  type="button"
                  className={`filter-tab${bulkFilterStatus === t.key ? ' active' : ''}`}
                  onClick={() => setBulkFilterStatus(t.key)}
                >
                  {t.label}
                </button>
              ))}
            </div>

            <div className="table-wrapper" style={{ maxHeight: 260, overflowY: 'auto' }}>
              <table>
                <thead>
                  <tr>
                    <th>Tên tệp</th>
                    <th>MSSV</th>
                    <th>Kết quả</th>
                    <th>Chi tiết</th>
                  </tr>
                </thead>
                <tbody>
                  {bulkReport.items
                    .filter((it) => {
                      if (bulkFilterStatus === 'all') return true;
                      if (bulkFilterStatus === 'invalid_file') {
                        return !['success', 'skipped_existing', 'not_found', 'no_face'].includes(it.status);
                      }
                      return it.status === bulkFilterStatus;
                    })
                    .map((it, idx) => (
                      <tr key={`${it.file_name}-${idx}`}>
                        <td style={{ fontSize: 12.5 }}>{it.file_name}</td>
                        <td style={{ fontWeight: 700 }}>{it.student_code}</td>
                        <td>
                          <span
                            className={`badge ${
                              it.status === 'success'
                                ? 'badge-success'
                                : it.status === 'skipped_existing'
                                ? 'badge-neutral'
                                : it.status === 'not_found'
                                ? 'badge-warning'
                                : 'badge-error'
                            }`}
                          >
                            {it.status === 'success'
                              ? 'Thành công'
                              : it.status === 'skipped_existing'
                              ? 'Bỏ qua'
                              : it.status === 'not_found'
                              ? 'Không khớp MSSV'
                              : it.status === 'no_face'
                              ? 'Không thấy mặt'
                              : 'Lỗi tệp'}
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
