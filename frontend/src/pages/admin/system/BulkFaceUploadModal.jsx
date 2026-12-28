import { useState, useEffect, useRef } from 'react';
import { unzip } from 'fflate';
import { KmaApi, isAbortError } from '../../../core/api.js';
import { downloadCsv } from '../../../core/dataStore.js';
import { useFeedback } from '../../../context/FeedbackContext.jsx';
import Modal from '../../../components/Modal.jsx';

const IMAGE_CHUNK_SIZE = 20;
const MAX_CLIENT_UNZIP_BYTES = 180 * 1024 * 1024;
const MAX_CLIENT_UNZIP_TOTAL_BYTES = 250 * 1024 * 1024;
const MAX_CLIENT_UNZIP_FILES = 5000;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

function isImageFilename(name) {
  const lower = String(name || '').toLowerCase();
  return (
    lower.endsWith('.jpg') ||
    lower.endsWith('.jpeg') ||
    lower.endsWith('.png') ||
    lower.endsWith('.webp')
  );
}

function getImageMimeType(name) {
  const lower = String(name || '').toLowerCase();
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  return 'image/jpeg';
}

function getBaseFilename(entryPath) {
  const normalized = String(entryPath || '').replace(/\\/g, '/');
  const idx = normalized.lastIndexOf('/');
  return idx >= 0 ? normalized.slice(idx + 1) : normalized;
}

function isIgnoredZipEntry(entryPath) {
  const normalized = String(entryPath || '').replace(/\\/g, '/');
  if (!normalized || normalized.endsWith('/')) return true;
  if (normalized.startsWith('__MACOSX/') || normalized.includes('/__MACOSX/')) return true;
  const base = getBaseFilename(normalized);
  if (!base || base.startsWith('.') || base.startsWith('._')) return true;
  return !isImageFilename(base);
}

async function unpackZipToImageFiles(zipFile) {
  if (zipFile.size > MAX_CLIENT_UNZIP_BYTES) {
    return { fallbackToServer: true, files: [], oversizedItems: [], skippedCount: 0 };
  }
  try {
    const arrayBuffer = await zipFile.arrayBuffer();
    const zipBytes = new Uint8Array(arrayBuffer);
    const oversizedItems = [];
    let cumulativeUncompressedBytes = 0;
    let totalEntries = 0;
    let abortedForLimit = false;

    const unzipped = await new Promise((resolve, reject) => {
      unzip(
        zipBytes,
        {
          filter: (entry) => {
            if (abortedForLimit) return false;
            totalEntries += 1;
            if (totalEntries > MAX_CLIENT_UNZIP_FILES) {
              abortedForLimit = true;
              return false;
            }
            if (isIgnoredZipEntry(entry.name)) return false;
            const origSize = Number(entry.originalSize) || 0;
            if (origSize > MAX_IMAGE_BYTES) {
              const baseName = getBaseFilename(entry.name);
              oversizedItems.push({
                file_name: baseName,
                student_code: baseName.replace(/\.[^.]+$/, '').toUpperCase(),
                status: 'invalid_file',
                message: 'Ảnh trong file ZIP vượt quá giới hạn 10MB.',
              });
              return false;
            }
            cumulativeUncompressedBytes += origSize;
            if (cumulativeUncompressedBytes > MAX_CLIENT_UNZIP_TOTAL_BYTES) {
              abortedForLimit = true;
              return false;
            }
            return true;
          },
        },
        (err, data) => {
          if (err) reject(err);
          else resolve(data || {});
        }
      );
    });

    if (abortedForLimit) {
      return { fallbackToServer: true, files: [], oversizedItems: [], skippedCount: 0 };
    }

    const files = [];
    let actualTotalBytes = 0;
    const entries = Object.entries(unzipped);
    for (let i = 0; i < entries.length; i += 1) {
      const [entryPath, bytes] = entries[i];
      if (!bytes || bytes.byteLength === 0) continue;
      const baseName = getBaseFilename(entryPath);
      if (!isImageFilename(baseName)) continue;
      if (bytes.byteLength > MAX_IMAGE_BYTES) {
        oversizedItems.push({
          file_name: baseName,
          student_code: baseName.replace(/\.[^.]+$/, '').toUpperCase(),
          status: 'invalid_file',
          message: 'Ảnh trong file ZIP vượt quá giới hạn 10MB.',
        });
        continue;
      }
      actualTotalBytes += bytes.byteLength;
      if (actualTotalBytes > MAX_CLIENT_UNZIP_TOTAL_BYTES) {
        return { fallbackToServer: true, files: [], oversizedItems: [], skippedCount: 0 };
      }
      files.push(
        new window.File([bytes], baseName, {
          type: getImageMimeType(baseName),
        })
      );
    }
    return { files, oversizedItems, fallbackToServer: false, skippedCount: oversizedItems.length };
  } catch {
    return { fallbackToServer: true, files: [], oversizedItems: [], skippedCount: 0 };
  }
}

function createEmptyReport() {
  return {
    total_files: 0,
    success_count: 0,
    skipped_existing_count: 0,
    not_found_count: 0,
    no_face_count: 0,
    error_count: 0,
    items: [],
  };
}

function mergeReport(base, report) {
  return {
    total_files: base.total_files + (report.total_files || 0),
    success_count: base.success_count + (report.success_count || 0),
    skipped_existing_count: base.skipped_existing_count + (report.skipped_existing_count || 0),
    not_found_count: base.not_found_count + (report.not_found_count || 0),
    no_face_count: base.no_face_count + (report.no_face_count || 0),
    error_count: base.error_count + (report.error_count || 0),
    items: [...base.items, ...(Array.isArray(report.items) ? report.items : [])],
  };
}

function statusLabelVN(status) {
  if (status === 'success') return 'Thành công';
  if (status === 'skipped_existing') return 'Bỏ qua';
  if (status === 'not_found') return 'Không khớp MSSV';
  if (status === 'no_face') return 'Không thấy mặt';
  return 'Lỗi tệp';
}

export default function BulkFaceUploadModal({ open, onClose, onCompleted }) {
  const { toast } = useFeedback();
  const folderInputRef = useRef(null);
  const bulkUploadingRef = useRef(false);
  const uploadAbortRef = useRef(null);
  const mountedRef = useRef(true);

  const [bulkFiles, setBulkFiles] = useState([]);
  const [bulkOverwrite, setBulkOverwrite] = useState(true);
  const [bulkUploading, setBulkUploading] = useState(false);
  const [bulkProgressText, setBulkProgressText] = useState('');
  const [bulkProgressPercent, setBulkProgressPercent] = useState(0);
  const [bulkReport, setBulkReport] = useState(null);
  const [failedChunks, setFailedChunks] = useState([]);
  const [bulkFilterStatus, setBulkFilterStatus] = useState('all');

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (uploadAbortRef.current) {
        try {
          uploadAbortRef.current.abort();
        } catch {
          // ignore abort errors
        }
        uploadAbortRef.current = null;
      }
      bulkUploadingRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (open) {
      setBulkFiles([]);
      setBulkReport(null);
      setFailedChunks([]);
      setBulkFilterStatus('all');
      setBulkProgressText('');
      setBulkProgressPercent(0);
      if (folderInputRef.current) {
        folderInputRef.current.setAttribute('webkitdirectory', '');
        folderInputRef.current.setAttribute('directory', '');
      }
    }
  }, [open]);

  useEffect(() => {
    if (!bulkUploading || typeof window === 'undefined') return undefined;
    const handleBeforeUnload = (e) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [bulkUploading]);

  const handleClose = () => {
    if (bulkUploading) return;
    onClose?.();
  };

  const handlePickBulkFiles = (e) => {
    const MAX_ZIP_BYTES = 500 * 1024 * 1024;
    const MAX_TOTAL_BYTES = 500 * 1024 * 1024;

    const selected = Array.from(e.target.files || []).filter((f) => {
      const n = (f.name || '').toLowerCase();
      return isImageFilename(n) || n.endsWith('.zip');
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
    setFailedChunks([]);
    setBulkProgressPercent(0);
  };

  const executeChunkBatches = async (chunks, initialReport, signal) => {
    let merged = initialReport ? { ...initialReport, items: [...initialReport.items] } : createEmptyReport();
    const nextFailedChunks = [];
    const totalFilesCount = chunks.reduce((sum, b) => sum + b.length, 0);
    let completedFiles = 0;

    for (let cIdx = 0; cIdx < chunks.length; cIdx += 1) {
      if (signal?.aborted || !mountedRef.current) break;
      const batch = chunks[cIdx];
      const isServerZipBatch =
        batch.length === 1 && (batch[0]?.name || '').toLowerCase().endsWith('.zip');
      const pctStart = totalFilesCount > 0 ? Math.round((completedFiles / totalFilesCount) * 100) : 0;
      setBulkProgressPercent(pctStart);
      setBulkProgressText(
        isServerZipBatch
          ? `Đang gửi tệp ZIP lên máy chủ (${batch[0]?.name || ''})...`
          : `Đang xử lý đợt ${cIdx + 1}/${chunks.length} (${completedFiles}/${totalFilesCount} ảnh — ${pctStart}%)...`
      );

      try {
        const fd = new FormData();
        fd.append('overwrite', bulkOverwrite ? 'true' : 'false');
        batch.forEach((f) => {
          fd.append('files', f, f.name);
        });
        const report = await KmaApi.uploadForm('/admin/faces/bulk', fd, { signal });
        if (signal?.aborted || !mountedRef.current) break;
        merged = mergeReport(merged, report);
      } catch (err) {
        if (isAbortError(err) || signal?.aborted || !mountedRef.current) break;
        nextFailedChunks.push({
          chunkIndex: cIdx + 1,
          files: batch,
          error: err?.message || 'Lỗi kết nối mạng hoặc quá thời gian chờ máy chủ.',
        });
      }

      if (signal?.aborted || !mountedRef.current) break;
      completedFiles += batch.length;
      const pctDone = totalFilesCount > 0 ? Math.round((completedFiles / totalFilesCount) * 100) : 100;
      setBulkProgressPercent(pctDone);
      setBulkReport(merged);
    }

    return { merged, nextFailedChunks };
  };

  const handleRunBulkFaceUpload = async () => {
    if (bulkUploadingRef.current) return;
    if (bulkFiles.length === 0) {
      toast.warning('Vui lòng chọn danh sách ảnh, thư mục ảnh hoặc file .zip trước khi tải lên.');
      return;
    }

    bulkUploadingRef.current = true;
    const controller = new AbortController();
    uploadAbortRef.current = controller;
    setBulkUploading(true);
    setFailedChunks([]);
    setBulkProgressPercent(0);
    setBulkProgressText('Đang chuẩn bị danh sách tệp...');

    let initialReport = createEmptyReport();
    try {
      const expandedImages = [];
      const fallbackZipFiles = [];

      for (let i = 0; i < bulkFiles.length; i += 1) {
        if (controller.signal.aborted || !mountedRef.current) return;
        const f = bulkFiles[i];
        if ((f.name || '').toLowerCase().endsWith('.zip')) {
          setBulkProgressText(`Đang giải nén tệp ZIP trên trình duyệt (${f.name})...`);
          const unpacked = await unpackZipToImageFiles(f);
          if (controller.signal.aborted || !mountedRef.current) return;
          if (unpacked.fallbackToServer) {
            fallbackZipFiles.push(f);
          } else {
            expandedImages.push(...unpacked.files);
            if (unpacked.oversizedItems.length > 0) {
              initialReport = mergeReport(initialReport, {
                total_files: unpacked.oversizedItems.length,
                error_count: unpacked.oversizedItems.length,
                items: unpacked.oversizedItems,
              });
            }
          }
        } else {
          expandedImages.push(f);
        }
      }

      if (expandedImages.length === 0 && fallbackZipFiles.length === 0) {
        setBulkReport(initialReport.items.length > 0 ? initialReport : null);
        toast.warning('Không tìm thấy ảnh hợp lệ (.jpg/.png/.webp) bên trong tệp đã chọn.');
        return;
      }

      const chunks = [];
      for (let i = 0; i < expandedImages.length; i += IMAGE_CHUNK_SIZE) {
        chunks.push(expandedImages.slice(i, i + IMAGE_CHUNK_SIZE));
      }
      fallbackZipFiles.forEach((zf) => {
        chunks.push([zf]);
      });

      const { merged, nextFailedChunks } = await executeChunkBatches(
        chunks,
        initialReport,
        controller.signal
      );
      if (controller.signal.aborted || !mountedRef.current) return;
      setBulkReport(merged);
      setFailedChunks(nextFailedChunks);
      setBulkFiles([]);

      if (onCompleted && merged.items.length > 0) {
        await onCompleted();
      }
      if (controller.signal.aborted || !mountedRef.current) return;

      if (nextFailedChunks.length > 0) {
        const failedFileCount = nextFailedChunks.reduce((sum, c) => sum + c.files.length, 0);
        toast.warning(
          `Đã hoàn tất một phần (${merged.success_count} ảnh thành công), còn ${nextFailedChunks.length} đợt (${failedFileCount} tệp) gặp lỗi mạng. Bạn có thể bấm "Thử lại các đợt lỗi".`
        );
      } else if (merged.success_count > 0) {
        toast.success(
          `Đã gán thành công ${merged.success_count}/${merged.total_files} ảnh khuôn mặt sinh viên.`
        );
      } else {
        toast.warning('Hoàn tất quét danh sách ảnh — không có ảnh mới nào được lưu (xem bảng chi tiết).');
      }
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted || !mountedRef.current) return;
      toast.error(err.message || 'Không thể xử lý tải ảnh khuôn mặt hàng loạt.');
    } finally {
      bulkUploadingRef.current = false;
      if (uploadAbortRef.current === controller) {
        uploadAbortRef.current = null;
      }
      if (mountedRef.current) {
        setBulkUploading(false);
        setBulkProgressText('');
      }
    }
  };

  const handleRetryFailedChunks = async () => {
    if (failedChunks.length === 0 || bulkUploadingRef.current) return;
    bulkUploadingRef.current = true;
    const controller = new AbortController();
    uploadAbortRef.current = controller;
    setBulkUploading(true);
    setBulkProgressPercent(0);
    setBulkProgressText('Đang thử lại các đợt gặp lỗi...');
    try {
      const batchesToRetry = failedChunks.map((c) => c.files);
      const { merged, nextFailedChunks } = await executeChunkBatches(
        batchesToRetry,
        bulkReport,
        controller.signal
      );
      if (controller.signal.aborted || !mountedRef.current) return;
      setBulkReport(merged);
      setFailedChunks(nextFailedChunks);

      if (onCompleted) {
        await onCompleted();
      }
      if (controller.signal.aborted || !mountedRef.current) return;

      if (nextFailedChunks.length > 0) {
        const remainingFiles = nextFailedChunks.reduce((sum, c) => sum + c.files.length, 0);
        toast.warning(
          `Vẫn còn ${nextFailedChunks.length} đợt (${remainingFiles} tệp) chưa thể tải lên. Kiểm tra kết nối mạng rồi thử lại.`
        );
      } else {
        toast.success('Đã xử lý lại thành công toàn bộ các đợt gặp lỗi!');
      }
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted || !mountedRef.current) return;
      toast.error(err.message || 'Không thể thử lại các đợt tải lên bị lỗi.');
    } finally {
      bulkUploadingRef.current = false;
      if (uploadAbortRef.current === controller) {
        uploadAbortRef.current = null;
      }
      if (mountedRef.current) {
        setBulkUploading(false);
        setBulkProgressText('');
      }
    }
  };

  const failedReportItems = Array.isArray(bulkReport?.items)
    ? bulkReport.items.filter(
        (it) => it.status !== 'success' && it.status !== 'skipped_existing'
      )
    : [];

  const failedChunkFileRows = failedChunks.flatMap((c) =>
    c.files.map((f) => ({
      file_name: f.name,
      student_code: (f.name || '').replace(/\.[^.]+$/, '').toUpperCase(),
      status: 'network_error',
      message: c.error || 'Lỗi mạng khi tải lên đợt ảnh',
    }))
  );

  const totalFailedExportCount = failedReportItems.length + failedChunkFileRows.length;

  const handleDownloadFailedImagesCsv = () => {
    if (totalFailedExportCount === 0) return;
    const allFailed = [...failedReportItems, ...failedChunkFileRows];
    downloadCsv(
      'anh_loi_khuon_mat_kma.csv',
      ['Tên tệp', 'MSSV', 'Kết quả', 'Chi tiết lỗi'],
      allFailed.map((it) => [
        it.file_name || '',
        it.student_code || '',
        it.status === 'network_error' ? 'Lỗi kết nối' : statusLabelVN(it.status),
        it.message || '',
      ])
    );
    toast.success(`Đã tải CSV ${allFailed.length} ảnh lỗi để kiểm tra và tải lại.`);
  };

  const failedChunkTotalFiles = failedChunks.reduce((sum, c) => sum + c.files.length, 0);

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
          {failedChunks.length > 0 && (
            <button
              type="button"
              className="btn btn-outline btn-sm"
              disabled={bulkUploading}
              onClick={handleRetryFailedChunks}
            >
              Thử lại các đợt lỗi ({failedChunks.length} đợt)
            </button>
          )}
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
          Hỗ trợ chọn nhiều ảnh, thư mục hoặc tệp <code>.zip</code> (đặt tên theo <code>&lt;MSSV&gt;.jpg/.png/.webp</code>).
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
          <span>Ghi đè ảnh cũ nếu sinh viên đã có ảnh khuôn mặt</span>
        </label>

        {bulkUploading && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12.5, fontWeight: 600 }}>
              <span style={{ color: 'var(--color-text-secondary)' }}>
                {bulkProgressText || 'Đang xử lý...'}
              </span>
              <span style={{ color: 'var(--color-primary)' }}>{bulkProgressPercent}%</span>
            </div>
            <div className="progress-bar" role="progressbar" aria-valuenow={bulkProgressPercent} aria-valuemin={0} aria-valuemax={100}>
              <div className="progress-fill" style={{ width: `${bulkProgressPercent}%` }} />
            </div>
          </div>
        )}

        {bulkFiles.length > 0 && !bulkReport && !bulkUploading && (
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

        {failedChunks.length > 0 && !bulkUploading && (
          <div
            className="notice"
            style={{
              margin: 0,
              borderColor: '#FECACA',
              background: '#FEF2F2',
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 12,
              flexWrap: 'wrap',
            }}
          >
            <div style={{ flex: 1, minWidth: 220 }}>
              <div className="notice-title" style={{ color: 'var(--color-error)' }}>
                Có {failedChunks.length} đợt ({failedChunkTotalFiles} tệp) bị gián đoạn khi tải lên
              </div>
              <p style={{ margin: 0, fontSize: 12.5 }}>
                Các đợt thành công đã được lưu. Bấm &quot;Thử lại các đợt lỗi&quot; để tiếp tục mà không cần chọn lại ảnh.
              </p>
            </div>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              onClick={handleRetryFailedChunks}
            >
              Thử lại các đợt lỗi ({failedChunks.length})
            </button>
          </div>
        )}

        {(bulkReport || failedChunkFileRows.length > 0) && (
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
                <span className="badge badge-success">Thành công: {bulkReport?.success_count || 0}</span>
                <span className="badge badge-neutral">
                  Bỏ qua đã có: {bulkReport?.skipped_existing_count || 0}
                </span>
                <span className="badge badge-warning">
                  Không khớp MSSV: {bulkReport?.not_found_count || 0}
                </span>
                <span className="badge badge-error">Không thấy mặt: {bulkReport?.no_face_count || 0}</span>
                {(bulkReport?.error_count || 0) > 0 && (
                  <span className="badge badge-error">Lỗi tệp: {bulkReport.error_count}</span>
                )}
              </div>

              {totalFailedExportCount > 0 && (
                <button
                  type="button"
                  className="btn btn-outline btn-sm"
                  onClick={handleDownloadFailedImagesCsv}
                >
                  Tải CSV ảnh lỗi ({totalFailedExportCount})
                </button>
              )}
            </div>

            {bulkReport && bulkReport.items.length > 0 && (
              <>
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
                            return !['success', 'skipped_existing', 'not_found', 'no_face'].includes(
                              it.status
                            );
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
                                {statusLabelVN(it.status)}
                              </span>
                            </td>
                            <td style={{ fontSize: 12.5, color: 'var(--color-text-secondary)' }}>
                              {it.message}
                            </td>
                          </tr>
                        ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
