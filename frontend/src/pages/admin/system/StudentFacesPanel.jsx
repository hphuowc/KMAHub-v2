import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { KmaApi } from '../../../core/api.js';
import { formatDateTimeVN } from '../../../core/dataStore.js';
import { extractCohort, compareVietnameseNames } from '../../../core/listUtils.js';
import { useTableSelection } from '../../../hooks/useTableSelection.js';
import { useFeedback } from '../../../context/FeedbackContext.jsx';
import Modal from '../../../components/Modal.jsx';
import Pagination from '../../../components/Pagination.jsx';
import BulkSelectionBar from '../../../components/BulkSelectionBar.jsx';
import ProtectedImage from '../../../components/ProtectedImage.jsx';

export default function StudentFacesPanel() {
  const { toast, confirm } = useFeedback();
  const folderInputRef = useRef(null);

  const [faces, setFaces] = useState([]);
  const [loadingFaces, setLoadingFaces] = useState(true);
  const [faceSearch, setFaceSearch] = useState('');
  const [faceStatusFilter, setFaceStatusFilter] = useState('all'); // all | enrolled | missing
  const [faceCohortFilter, setFaceCohortFilter] = useState('all');
  const [faceClassFilter, setFaceClassFilter] = useState('all');
  const [faceFacultyFilter, setFaceFacultyFilter] = useState('all');
  const [faceSortBy, setFaceSortBy] = useState('default');
  const [mobileFaceFiltersOpen, setMobileFaceFiltersOpen] = useState(false);
  const [bulkDeletingFaces, setBulkDeletingFaces] = useState(false);

  const [uploadTarget, setUploadTarget] = useState(null);
  const [pickedFile, setPickedFile] = useState(null);
  const [pickedPreview, setPickedPreview] = useState('');
  const [uploadingFace, setUploadingFace] = useState(false);

  const [bulkModalOpen, setBulkModalOpen] = useState(false);
  const [bulkFiles, setBulkFiles] = useState([]);
  const [bulkOverwrite, setBulkOverwrite] = useState(true);
  const [bulkUploading, setBulkUploading] = useState(false);
  const [bulkProgressText, setBulkProgressText] = useState('');
  const [bulkReport, setBulkReport] = useState(null);
  const [bulkFilterStatus, setBulkFilterStatus] = useState('all');

  const loadFaces = useCallback(async () => {
    setLoadingFaces(true);
    try {
      const res = await KmaApi.get('/admin/faces');
      if (Array.isArray(res)) setFaces(res);
    } catch (err) {
      toast.error(err.message || 'Không thể tải danh sách ảnh khuôn mặt sinh viên.');
    } finally {
      setLoadingFaces(false);
    }
  }, [toast]);

  useEffect(() => {
    loadFaces();
  }, [loadFaces]);

  useEffect(() => {
    if (bulkModalOpen && folderInputRef.current) {
      folderInputRef.current.setAttribute('webkitdirectory', '');
      folderInputRef.current.setAttribute('directory', '');
    }
  }, [bulkModalOpen]);

  useEffect(() => {
    return () => {
      if (pickedPreview) URL.revokeObjectURL(pickedPreview);
    };
  }, [pickedPreview]);

  const faceCohortOptions = useMemo(() => {
    const set = new Set();
    faces.forEach((f) => {
      const c = extractCohort(f);
      if (c) set.add(c);
    });
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'vi', { numeric: true }));
  }, [faces]);

  const faceClassOptions = useMemo(() => {
    const set = new Set();
    faces.forEach((f) => {
      if (f.class_name && f.class_name.trim()) set.add(f.class_name.trim());
    });
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'vi', { numeric: true }));
  }, [faces]);

  const faceFacultyOptions = useMemo(() => {
    const set = new Set();
    faces.forEach((f) => {
      if (f.faculty && f.faculty.trim()) set.add(f.faculty.trim());
    });
    return Array.from(set).sort((a, b) => a.localeCompare(b, 'vi'));
  }, [faces]);

  const filteredFaces = useMemo(() => {
    const q = faceSearch.trim().toLowerCase();
    const list = faces.filter((stu) => {
      const stOk =
        faceStatusFilter === 'all' ||
        (faceStatusFilter === 'enrolled' && stu.has_face_profile) ||
        (faceStatusFilter === 'missing' && !stu.has_face_profile);
      const cohortOk = faceCohortFilter === 'all' || extractCohort(stu) === faceCohortFilter;
      const classOk = faceClassFilter === 'all' || stu.class_name === faceClassFilter;
      const facultyOk = faceFacultyFilter === 'all' || stu.faculty === faceFacultyFilter;
      const qOk =
        !q ||
        (stu.student_code || '').toLowerCase().includes(q) ||
        (stu.full_name || '').toLowerCase().includes(q) ||
        (stu.class_name || '').toLowerCase().includes(q);
      return stOk && cohortOk && classOk && facultyOk && qOk;
    });

    if (faceSortBy === 'name_asc') {
      return [...list].sort((a, b) => compareVietnameseNames(a.full_name, b.full_name));
    }
    if (faceSortBy === 'name_desc') {
      return [...list].sort((a, b) => compareVietnameseNames(b.full_name, a.full_name));
    }
    if (faceSortBy === 'code_asc') {
      return [...list].sort((a, b) =>
        String(a.student_code || '').localeCompare(String(b.student_code || ''), 'vi', {
          numeric: true,
          sensitivity: 'base',
        })
      );
    }
    if (faceSortBy === 'code_desc') {
      return [...list].sort((a, b) =>
        String(b.student_code || '').localeCompare(String(a.student_code || ''), 'vi', {
          numeric: true,
          sensitivity: 'base',
        })
      );
    }
    return list;
  }, [
    faces,
    faceSearch,
    faceStatusFilter,
    faceCohortFilter,
    faceClassFilter,
    faceFacultyFilter,
    faceSortBy,
  ]);

  const {
    page: facePage,
    setPage: setFacePage,
    pageSize: facePageSize,
    setPageSize: setFacePageSize,
    pagedItems: pagedFaces,
    selectedIds: selectedFaceUserIds,
    setSelectedIds: setSelectedFaceUserIds,
    selectableIds: selectableFilteredFaceIds,
    selectablePageIds: selectablePageFaceIds,
    allPageSelected: allFacePageSelected,
    somePageSelected: someFacePageSelected,
    allFilteredSelected: allFaceFilteredSelected,
    toggleSelectPage: toggleSelectFacePage,
    toggleSelectRow: toggleSelectFaceRow,
    selectAllFiltered: selectAllFilteredFaces,
    clearSelection: clearFaceSelection,
  } = useTableSelection(filteredFaces, {
    getId: (s) => s.user_id,
    isSelectable: (s) => Boolean(s.has_face_profile),
  });

  const closeFaceUploadModal = useCallback(() => {
    if (pickedPreview) URL.revokeObjectURL(pickedPreview);
    setPickedPreview('');
    setPickedFile(null);
    setUploadTarget(null);
  }, [pickedPreview]);

  const openFaceUploadModal = (stu) => {
    if (pickedPreview) URL.revokeObjectURL(pickedPreview);
    setPickedFile(null);
    setPickedPreview('');
    setUploadTarget(stu);
  };

  const handlePickFaceFile = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
      toast.error('Chỉ hỗ trợ ảnh định dạng JPG, PNG hoặc WEBP.');
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      toast.error('Dung lượng ảnh không được vượt quá 5MB.');
      return;
    }
    if (pickedPreview) URL.revokeObjectURL(pickedPreview);
    setPickedFile(file);
    setPickedPreview(URL.createObjectURL(file));
    e.target.value = '';
  };

  const handleUploadStudentFace = async () => {
    if (!uploadTarget || !pickedFile) {
      toast.warning('Vui lòng chọn tệp ảnh chân dung rõ mặt của sinh viên.');
      return;
    }
    setUploadingFace(true);
    try {
      const formData = new FormData();
      formData.append('face_image', pickedFile, pickedFile.name);
      const updated = await KmaApi.uploadForm(
        `/admin/faces/${encodeURIComponent(uploadTarget.user_id)}`,
        formData
      );
      setFaces((prev) =>
        prev.map((item) => (item.user_id === updated.user_id ? updated : item))
      );
      toast.success(
        `Đã ${uploadTarget.has_face_profile ? 'cập nhật' : 'thêm'} ảnh xác minh khuôn mặt cho ${updated.student_code} (${updated.full_name}).`
      );
      closeFaceUploadModal();
    } catch (err) {
      toast.error(err.message || 'Không thể lưu ảnh khuôn mặt sinh viên.');
    } finally {
      setUploadingFace(false);
    }
  };

  const handleDeleteStudentFace = async (stu) => {
    const ok = await confirm({
      title: 'Xóa ảnh xác minh khuôn mặt',
      message: `Xóa ảnh xác minh khuôn mặt của ${stu.student_code} (${stu.full_name})? Lưu ý: thao tác này chỉ xóa ảnh xác minh, tài khoản sinh viên vẫn được giữ nguyên.`,
      confirmText: 'Xóa ảnh xác minh',
      danger: true,
    });
    if (!ok) return;

    try {
      const res = await KmaApi.del(`/admin/faces/${encodeURIComponent(stu.user_id)}`);
      setFaces((prev) =>
        prev.map((item) =>
          item.user_id === stu.user_id
            ? { ...item, has_face_profile: false, image_url: null, file_name: null, updated_at: null }
            : item
        )
      );
      setSelectedFaceUserIds((prev) => {
        if (!prev.has(stu.user_id)) return prev;
        const next = new Set(prev);
        next.delete(stu.user_id);
        return next;
      });
      toast.info(res?.message || `Đã xóa ảnh xác minh của ${stu.student_code}.`);
    } catch (err) {
      toast.error(err.message || 'Không thể xóa ảnh khuôn mặt sinh viên.');
    }
  };

  const handleBulkDeleteFaces = async () => {
    const ids = Array.from(selectedFaceUserIds);
    if (ids.length === 0) return;

    const ok = await confirm({
      title: `Xóa ảnh xác minh của ${ids.length} sinh viên`,
      message: `Bạn có chắc chắn muốn xóa ảnh khuôn mặt xác minh của ${ids.length} sinh viên đã chọn? Tài khoản sinh viên vẫn được giữ nguyên.`,
      confirmText: 'Xóa ảnh đã chọn',
      danger: true,
    });
    if (!ok) return;

    setBulkDeletingFaces(true);
    try {
      let totalSucceeded = 0;
      let totalSkipped = 0;
      const CHUNK = 500;
      for (let i = 0; i < ids.length; i += CHUNK) {
        const chunkIds = ids.slice(i, i + CHUNK);
        const res = await KmaApi.post('/admin/faces/bulk-delete', { user_ids: chunkIds });
        totalSucceeded += Number(res?.succeeded_count ?? 0);
        totalSkipped += Number(res?.skipped_count ?? 0);
      }

      await loadFaces();
      clearFaceSelection();

      if (totalSucceeded > 0 && totalSkipped > 0) {
        toast.warning(
          `Đã xóa ảnh xác minh của ${totalSucceeded} sinh viên (bỏ qua ${totalSkipped}).`
        );
      } else if (totalSucceeded > 0) {
        toast.success(`Đã xóa ảnh xác minh của ${totalSucceeded} sinh viên.`);
      } else {
        toast.warning(`Không có ảnh xác minh nào được xóa (bỏ qua ${totalSkipped}).`);
      }
    } catch (err) {
      toast.error(err.message || 'Không thể xóa ảnh khuôn mặt hàng loạt.');
    } finally {
      setBulkDeletingFaces(false);
    }
  };

  const openBulkFaceModal = () => {
    setBulkFiles([]);
    setBulkReport(null);
    setBulkFilterStatus('all');
    setBulkModalOpen(true);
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
      await loadFaces();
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
        await loadFaces();
      }
      toast.error(err.message || 'Không thể xử lý tải ảnh khuôn mặt hàng loạt.');
    } finally {
      setBulkUploading(false);
      setBulkProgressText('');
    }
  };

  const enrolledCount = faces.filter((f) => f.has_face_profile).length;
  const missingCount = faces.length - enrolledCount;
  const activeFaceFilterCount = [
    faceCohortFilter !== 'all',
    faceClassFilter !== 'all',
    faceFacultyFilter !== 'all',
    faceSortBy !== 'default',
  ].filter(Boolean).length;

  return (
    <>
      <div id="student-faces" className="card">
        <div className="card-header" style={{ flexWrap: 'wrap', gap: 12 }}>
          <h3 style={{ fontSize: 16, margin: 0, color: 'var(--color-primary)' }}>
            3. Quản lý ảnh khuôn mặt sinh viên
          </h3>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            <span className="badge badge-success">Đã có ảnh: {enrolledCount}</span>
            <span className="badge badge-warning">Chưa có ảnh: {missingCount}</span>
            <button type="button" className="btn btn-primary btn-sm" onClick={openBulkFaceModal}>
              + Nhập ảnh hàng loạt (&lt;MSSV&gt;)
            </button>
          </div>
        </div>

        <div
          className="card-body kma-filter-toolbar"
          style={{ borderBottom: '1px solid var(--color-border)' }}
        >
          <div className="kma-filter-row">
            <div className="filter-tabs">
              {[
                { key: 'all', label: `Tất cả SV (${faces.length})` },
                { key: 'enrolled', label: `Đã có ảnh (${enrolledCount})` },
                { key: 'missing', label: `Chưa có ảnh (${missingCount})` },
              ].map((t) => (
                <button
                  key={t.key}
                  type="button"
                  className={`filter-tab${faceStatusFilter === t.key ? ' active' : ''}`}
                  onClick={() => {
                    setFaceStatusFilter(t.key);
                    setFacePage(1);
                  }}
                >
                  {t.label}
                </button>
              ))}
            </div>

            <input
              type="text"
              className="form-input"
              style={{ width: 280, maxWidth: '100%' }}
              placeholder="Tìm theo mã sinh viên, họ tên, lớp"
              value={faceSearch}
              onChange={(e) => {
                setFaceSearch(e.target.value);
                setFacePage(1);
              }}
            />
          </div>

          <div>
            <button
              type="button"
              className="btn btn-outline btn-sm kma-mobile-filter-toggle"
              aria-expanded={mobileFaceFiltersOpen}
              onClick={() => setMobileFaceFiltersOpen((prev) => !prev)}
            >
              <span>{mobileFaceFiltersOpen ? 'Ẩn bộ lọc' : 'Bộ lọc'}</span>
              {activeFaceFilterCount > 0 && (
                <span className="kma-filter-count-badge">{activeFaceFilterCount}</span>
              )}
            </button>

            <div className={`kma-mobile-filter-panel${mobileFaceFiltersOpen ? ' is-open' : ''}`}>
              <select
                className="form-select"
                style={{ width: 135 }}
                aria-label="Lọc theo khóa"
                value={faceCohortFilter}
                onChange={(e) => {
                  setFaceCohortFilter(e.target.value);
                  setFacePage(1);
                }}
              >
                <option value="all">Tất cả khóa</option>
                {faceCohortOptions.map((c) => (
                  <option key={c} value={c}>
                    Khóa {c}
                  </option>
                ))}
              </select>

              <select
                className="form-select"
                style={{ width: 145 }}
                aria-label="Lọc theo lớp"
                value={faceClassFilter}
                onChange={(e) => {
                  setFaceClassFilter(e.target.value);
                  setFacePage(1);
                }}
              >
                <option value="all">Tất cả lớp</option>
                {faceClassOptions.map((cl) => (
                  <option key={cl} value={cl}>
                    {cl}
                  </option>
                ))}
              </select>

              <select
                className="form-select"
                style={{ width: 185 }}
                aria-label="Lọc theo khoa"
                value={faceFacultyFilter}
                onChange={(e) => {
                  setFaceFacultyFilter(e.target.value);
                  setFacePage(1);
                }}
              >
                <option value="all">Tất cả khoa</option>
                {faceFacultyOptions.map((fac) => (
                  <option key={fac} value={fac}>
                    {fac}
                  </option>
                ))}
              </select>

              <select
                className="form-select"
                style={{ width: 195 }}
                aria-label="Sắp xếp danh sách sinh viên"
                value={faceSortBy}
                onChange={(e) => {
                  setFaceSortBy(e.target.value);
                  setFacePage(1);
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

        <BulkSelectionBar
          selectedCount={selectedFaceUserIds.size}
          pageSelectableCount={selectablePageFaceIds.length}
          totalFilteredSelectableCount={selectableFilteredFaceIds.length}
          allPageSelected={allFacePageSelected}
          allFilteredSelected={allFaceFilteredSelected}
          onSelectAllFiltered={selectAllFilteredFaces}
          onClearSelection={clearFaceSelection}
          itemLabel="ảnh khuôn mặt"
        >
          <button
            type="button"
            className="btn btn-danger btn-sm"
            disabled={bulkDeletingFaces}
            onClick={handleBulkDeleteFaces}
          >
            {bulkDeletingFaces ? 'Đang xóa...' : 'Xóa ảnh đã chọn'}
          </button>
        </BulkSelectionBar>

        {loadingFaces ? (
          <div className="kma-table-empty">Đang tải danh sách ảnh khuôn mặt sinh viên...</div>
        ) : pagedFaces.length === 0 ? (
          <div className="kma-table-empty">Không tìm thấy sinh viên nào phù hợp.</div>
        ) : (
          <div className="table-wrapper" style={{ border: 'none', borderRadius: 0 }}>
            <table className="admin-compact-table">
              <thead>
                <tr>
                  <th className="kma-checkbox-cell">
                    <input
                      type="checkbox"
                      className="kma-checkbox"
                      aria-label="Chọn tất cả sinh viên đã có ảnh trên trang này"
                      checked={allFacePageSelected}
                      ref={(el) => {
                        if (el) el.indeterminate = !allFacePageSelected && someFacePageSelected;
                      }}
                      disabled={selectablePageFaceIds.length === 0}
                      onChange={toggleSelectFacePage}
                    />
                  </th>
                  <th style={{ width: 56 }}>Ảnh</th>
                  <th>Sinh viên</th>
                  <th>Lớp / Khoa</th>
                  <th>Trạng thái</th>
                  <th>Cập nhật lúc</th>
                  <th style={{ textAlign: 'right' }}>Thao tác</th>
                </tr>
              </thead>
              <tbody>
                {pagedFaces.map((stu) => {
                  const isSelected = selectedFaceUserIds.has(stu.user_id);
                  return (
                    <tr key={stu.user_id} className={isSelected ? 'kma-row-selected' : undefined}>
                      <td className="kma-checkbox-cell">
                        <input
                          type="checkbox"
                          className="kma-checkbox"
                          aria-label={`Chọn ảnh khuôn mặt ${stu.student_code}`}
                          checked={isSelected}
                          disabled={!stu.has_face_profile}
                          title={
                            stu.has_face_profile
                              ? 'Chọn để xóa ảnh xác minh hàng loạt'
                              : 'Sinh viên chưa có ảnh khuôn mặt'
                          }
                          onChange={() => toggleSelectFaceRow(stu.user_id)}
                        />
                      </td>
                      <td>
                        {stu.has_face_profile && stu.image_url ? (
                          <ProtectedImage
                            src={stu.image_url}
                            alt={`Khuôn mặt ${stu.student_code}`}
                            thumbSize={128}
                            onClick={() => openFaceUploadModal(stu)}
                            style={{
                              width: 44,
                              height: 44,
                              borderRadius: 'var(--radius-md)',
                              objectFit: 'cover',
                              objectPosition: 'center 22%',
                              border: '1px solid var(--color-border-rose)',
                              cursor: 'pointer',
                            }}
                            fallback={
                              <div
                                style={{
                                  width: 44,
                                  height: 44,
                                  borderRadius: 'var(--radius-md)',
                                  background: 'var(--color-bg-muted)',
                                  border: '1px solid var(--color-border-rose)',
                                  color: 'var(--color-text-muted)',
                                  display: 'flex',
                                  alignItems: 'center',
                                  justifyContent: 'center',
                                  fontSize: 11,
                                  fontWeight: 700,
                                }}
                              >
                                Ảnh
                              </div>
                            }
                          />
                        ) : (
                          <div
                            style={{
                              width: 44,
                              height: 44,
                              borderRadius: 'var(--radius-md)',
                              background: 'var(--color-bg-muted)',
                              border: '1px dashed var(--color-border)',
                              color: 'var(--color-text-muted)',
                              display: 'flex',
                              alignItems: 'center',
                              justifyContent: 'center',
                              fontSize: 12,
                              fontWeight: 700,
                            }}
                          >
                            Trống
                          </div>
                        )}
                      </td>
                      <td style={{ maxWidth: 175, wordBreak: 'break-word' }}>
                        <div style={{ fontWeight: 700, lineHeight: 1.3 }}>{stu.full_name}</div>
                        <div style={{ fontSize: 12, color: 'var(--color-primary)', fontWeight: 600 }}>
                          {stu.student_code}
                        </div>
                      </td>
                      <td style={{ fontSize: 12.5, maxWidth: 175, wordBreak: 'break-word' }}>
                        <div>{stu.class_name || '—'}</div>
                        <div style={{ fontSize: 11.5, color: 'var(--color-text-muted)' }}>{stu.faculty || '—'}</div>
                      </td>
                      <td style={{ whiteSpace: 'nowrap' }}>
                        <span className={`badge ${stu.has_face_profile ? 'badge-success' : 'badge-warning'}`}>
                          {stu.has_face_profile ? 'Đã xác minh' : 'Chưa xác minh'}
                        </span>
                      </td>
                      <td style={{ whiteSpace: 'nowrap', fontSize: 12 }}>
                        {stu.updated_at ? formatDateTimeVN(stu.updated_at) : '—'}
                      </td>
                      <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                        <div style={{ display: 'inline-flex', gap: 4 }}>
                          <button
                            type="button"
                            className={`btn btn-sm ${stu.has_face_profile ? 'btn-outline' : 'btn-primary'}`}
                            style={{ padding: '4px 8px', fontSize: 12 }}
                            onClick={() => openFaceUploadModal(stu)}
                          >
                            {stu.has_face_profile ? 'Sửa ảnh' : 'Thêm ảnh'}
                          </button>
                          {stu.has_face_profile && (
                            <button
                              type="button"
                              className="btn btn-danger btn-sm"
                              style={{ padding: '4px 8px', fontSize: 12 }}
                              onClick={() => handleDeleteStudentFace(stu)}
                            >
                              Xóa ảnh
                            </button>
                          )}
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
          page={facePage}
          totalItems={filteredFaces.length}
          pageSize={facePageSize}
          onPageChange={setFacePage}
          onPageSizeChange={setFacePageSize}
          itemLabel="sinh viên"
        />
      </div>

      {/* Modal Thêm / Thay ảnh xác minh khuôn mặt 1:1 */}
      <Modal
        open={Boolean(uploadTarget)}
        onClose={closeFaceUploadModal}
        title={
          uploadTarget
            ? `${uploadTarget.has_face_profile ? 'Thay đổi' : 'Thêm'} ảnh xác minh — ${uploadTarget.student_code}`
            : ''
        }
        subtitle={uploadTarget ? uploadTarget.full_name : ''}
        maxWidth={540}
        footer={
          <>
            <button type="button" className="btn btn-ghost btn-sm" onClick={closeFaceUploadModal}>
              Hủy
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={!pickedFile || uploadingFace}
              onClick={handleUploadStudentFace}
            >
              {uploadingFace ? 'Đang tải lên...' : 'Lưu ảnh xác minh'}
            </button>
          </>
        }
      >
        {uploadTarget && (
          <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 14 }}>
            <div
              style={{
                width: '100%',
                height: 340,
                borderRadius: 'var(--radius-lg)',
                background: 'var(--color-bg-muted)',
                border: '1.5px dashed var(--color-border-rose)',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'center',
                overflow: 'hidden',
                padding: 10,
              }}
            >
              {pickedPreview ? (
                <img
                  src={pickedPreview}
                  alt="Ảnh mới chuẩn bị tải lên"
                  style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain', display: 'block', margin: '0 auto', borderRadius: 8 }}
                />
              ) : uploadTarget.image_url ? (
                <ProtectedImage
                  src={uploadTarget.image_url}
                  alt="Ảnh xác minh hiện tại"
                  style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain', display: 'block', margin: '0 auto', borderRadius: 8, cursor: 'pointer' }}
                  onClick={() =>
                    KmaApi.openProtectedMedia(uploadTarget.image_url).catch(() =>
                      toast.error('Không thể mở ảnh kích thước gốc.')
                    )
                  }
                />
              ) : (
                <div style={{ textAlign: 'center', color: 'var(--color-text-muted)', fontSize: 13.5, padding: 16 }}>
                  Chưa có ảnh xác minh. Hãy chọn ảnh chân dung rõ mặt (JPG/PNG/WEBP ≤ 5MB).
                </div>
              )}
            </div>

            <label className="btn btn-outline btn-sm" style={{ cursor: 'pointer' }}>
              Chọn tệp ảnh từ máy
              <input
                type="file"
                accept="image/jpeg,image/png,image/webp"
                style={{ display: 'none' }}
                onChange={handlePickFaceFile}
              />
            </label>
          </div>
        )}
      </Modal>

      {/* Modal Nhập hàng loạt ảnh khuôn mặt sinh viên theo <MSSV>.jpg/png/webp */}
      <Modal
        open={bulkModalOpen}
        onClose={() => !bulkUploading && setBulkModalOpen(false)}
        title="Nhập hàng loạt ảnh xác minh sinh viên"
        maxWidth={740}
        footer={
          <>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={bulkUploading}
              onClick={() => setBulkModalOpen(false)}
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
    </>
  );
}
