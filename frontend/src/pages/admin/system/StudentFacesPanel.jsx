import { useState, useEffect, useMemo, useCallback, useRef, useDeferredValue } from 'react';
import { KmaApi, isAbortError } from '../../../core/api.js';
import { formatDateTimeVN } from '../../../core/dataStore.js';
import { extractCohort, compareVietnameseNames } from '../../../core/listUtils.js';
import { useTableSelection } from '../../../hooks/useTableSelection.js';
import { useFeedback } from '../../../context/FeedbackContext.jsx';
import Pagination from '../../../components/Pagination.jsx';
import BulkSelectionBar from '../../../components/BulkSelectionBar.jsx';
import LoadErrorState from '../../../components/LoadErrorState.jsx';
import ProtectedImage from '../../../components/ProtectedImage.jsx';
import FaceUploadModal from './FaceUploadModal.jsx';
import BulkFaceUploadModal from './BulkFaceUploadModal.jsx';

export default function StudentFacesPanel() {
  const { toast, confirm } = useFeedback();

  const [faces, setFaces] = useState([]);
  const [loadingFaces, setLoadingFaces] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [faceSearch, setFaceSearch] = useState('');
  const deferredFaceSearch = useDeferredValue(faceSearch);
  const [faceStatusFilter, setFaceStatusFilter] = useState('all'); // all | enrolled | missing
  const [faceCohortFilter, setFaceCohortFilter] = useState('all');
  const [faceClassFilter, setFaceClassFilter] = useState('all');
  const [faceFacultyFilter, setFaceFacultyFilter] = useState('all');
  const [faceSortBy, setFaceSortBy] = useState('default');
  const [mobileFaceFiltersOpen, setMobileFaceFiltersOpen] = useState(false);
  const [bulkDeletingFaces, setBulkDeletingFaces] = useState(false);
  const [deletingFaceIds, setDeletingFaceIds] = useState(() => new Set());
  const deletingFaceIdsRef = useRef(new Set());
  const reqSeqRef = useRef(0);

  const [uploadTarget, setUploadTarget] = useState(null);
  const [bulkModalOpen, setBulkModalOpen] = useState(false);

  const loadFaces = useCallback(async () => {
    const reqId = ++reqSeqRef.current;
    setLoadingFaces(true);
    setLoadError('');
    try {
      const res = await KmaApi.get('/admin/faces');
      if (reqSeqRef.current !== reqId) return;
      if (Array.isArray(res)) setFaces(res);
    } catch (err) {
      if (isAbortError(err) || reqSeqRef.current !== reqId) return;
      const msg = err.message || 'Không thể tải danh sách ảnh khuôn mặt sinh viên.';
      setLoadError(msg);
      toast.error(msg);
    } finally {
      if (reqSeqRef.current === reqId) setLoadingFaces(false);
    }
  }, [toast]);

  useEffect(() => {
    loadFaces();
  }, [loadFaces]);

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
    const q = deferredFaceSearch.trim().toLowerCase();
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
    deferredFaceSearch,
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

  const handleDeleteStudentFace = async (stu) => {
    if (deletingFaceIdsRef.current.has(stu.user_id)) return;
    const ok = await confirm({
      title: 'Xóa ảnh xác minh khuôn mặt',
      message: (
        <>
          Xóa ảnh xác minh của{' '}
          <strong style={{ color: 'var(--color-text-primary)' }}>{stu.student_code}</strong> (
          <strong style={{ color: 'var(--color-text-primary)' }}>{stu.full_name}</strong>)? Tài
          khoản sinh viên không bị ảnh hưởng.
        </>
      ),
      confirmText: 'Xóa ảnh xác minh',
      danger: true,
    });
    if (!ok) return;
    if (deletingFaceIdsRef.current.has(stu.user_id)) return;

    deletingFaceIdsRef.current.add(stu.user_id);
    setDeletingFaceIds((prev) => {
      const next = new Set(prev);
      next.add(stu.user_id);
      return next;
    });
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
    } finally {
      deletingFaceIdsRef.current.delete(stu.user_id);
      setDeletingFaceIds((prev) => {
        if (!prev.has(stu.user_id)) return prev;
        const next = new Set(prev);
        next.delete(stu.user_id);
        return next;
      });
    }
  };

  const handleBulkDeleteFaces = async () => {
    const ids = Array.from(selectedFaceUserIds);
    if (ids.length === 0) return;

    const ok = await confirm({
      title: `Xóa ảnh xác minh của ${ids.length} sinh viên`,
      message: (
        <>
          Xóa ảnh xác minh của{' '}
          <strong style={{ color: 'var(--color-text-primary)' }}>{ids.length} sinh viên</strong> đã
          chọn? Tài khoản vẫn được giữ nguyên.
        </>
      ),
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
            <button type="button" className="btn btn-primary btn-sm" onClick={() => setBulkModalOpen(true)}>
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
        ) : loadError && faces.length === 0 ? (
          <LoadErrorState message={loadError} onRetry={loadFaces} />
        ) : pagedFaces.length === 0 ? (
          <div className="kma-table-empty">Không tìm thấy sinh viên nào phù hợp.</div>
        ) : (
          <>
          <div className="table-wrapper kma-desktop-table" style={{ border: 'none', borderRadius: 0 }}>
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
                            onClick={() => setUploadTarget(stu)}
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
                            onClick={() => setUploadTarget(stu)}
                          >
                            {stu.has_face_profile ? 'Sửa ảnh' : 'Thêm ảnh'}
                          </button>
                          {stu.has_face_profile && (
                            <button
                              type="button"
                              className="btn btn-danger btn-sm"
                              style={{ padding: '4px 8px', fontSize: 12 }}
                              disabled={deletingFaceIds.has(stu.user_id)}
                              onClick={() => handleDeleteStudentFace(stu)}
                            >
                              {deletingFaceIds.has(stu.user_id) ? 'Đang xóa...' : 'Xóa ảnh'}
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

          {selectablePageFaceIds.length > 0 && (
            <div className="kma-mobile-select-all-bar">
              <label>
                <input
                  type="checkbox"
                  aria-label="Chọn tất cả sinh viên đã có ảnh trên trang này"
                  checked={allFacePageSelected}
                  ref={(el) => {
                    if (el) el.indeterminate = !allFacePageSelected && someFacePageSelected;
                  }}
                  onChange={toggleSelectFacePage}
                />
                <span>Chọn tất cả có ảnh trên trang này ({selectablePageFaceIds.length})</span>
              </label>
              {selectedFaceUserIds.size > 0 && (
                <span style={{ color: 'var(--color-primary)', fontSize: 12.5 }}>
                  Đã chọn {selectedFaceUserIds.size}
                </span>
              )}
            </div>
          )}

          <div className="kma-mobile-card-list">
            {pagedFaces.map((stu) => {
              const isSelected = selectedFaceUserIds.has(stu.user_id);
              return (
                <article
                  key={stu.user_id}
                  className={`kma-mobile-card${isSelected ? ' kma-row-selected' : ''}`}
                >
                  <div className="kma-mobile-card-head">
                    <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
                      <input
                        type="checkbox"
                        className="kma-checkbox"
                        aria-label={`Chọn ảnh khuôn mặt ${stu.student_code}`}
                        checked={isSelected}
                        disabled={!stu.has_face_profile}
                        onChange={() => toggleSelectFaceRow(stu.user_id)}
                        style={{ flexShrink: 0 }}
                      />
                      {stu.has_face_profile && stu.image_url ? (
                        <ProtectedImage
                          src={stu.image_url}
                          alt={`Khuôn mặt ${stu.student_code}`}
                          thumbSize={128}
                          onClick={() => setUploadTarget(stu)}
                          style={{
                            width: 44,
                            height: 44,
                            borderRadius: 'var(--radius-md)',
                            objectFit: 'cover',
                            objectPosition: 'center 22%',
                            border: '1px solid var(--color-border-rose)',
                            cursor: 'pointer',
                            flexShrink: 0,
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
                                flexShrink: 0,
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
                            fontSize: 11,
                            fontWeight: 700,
                            flexShrink: 0,
                          }}
                        >
                          Trống
                        </div>
                      )}
                      <div style={{ minWidth: 0 }}>
                        <div className="kma-mobile-card-title">{stu.full_name}</div>
                        <div className="kma-mobile-card-sub" style={{ color: 'var(--color-primary)', fontWeight: 600 }}>
                          {stu.student_code}
                        </div>
                      </div>
                    </div>
                    <span className={`badge ${stu.has_face_profile ? 'badge-success' : 'badge-warning'}`}>
                      {stu.has_face_profile ? 'Đã xác minh' : 'Chưa xác minh'}
                    </span>
                  </div>

                  <div className="kma-mobile-card-kv-grid">
                    <div>
                      <span className="kma-mobile-kv-label">Lớp / Khoa</span>
                      <strong>{stu.class_name || '—'}</strong>
                      {stu.faculty && (
                        <div style={{ fontSize: 11.5, color: 'var(--color-text-muted)' }}>{stu.faculty}</div>
                      )}
                    </div>
                    <div>
                      <span className="kma-mobile-kv-label">Cập nhật lúc</span>
                      <strong>{stu.updated_at ? formatDateTimeVN(stu.updated_at) : '—'}</strong>
                    </div>
                  </div>

                  <div className="kma-mobile-card-actions">
                    <button
                      type="button"
                      className={`btn btn-sm ${stu.has_face_profile ? 'btn-outline' : 'btn-primary'}`}
                      onClick={() => setUploadTarget(stu)}
                    >
                      {stu.has_face_profile ? 'Sửa ảnh' : 'Thêm ảnh'}
                    </button>
                    {stu.has_face_profile && (
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        disabled={deletingFaceIds.has(stu.user_id)}
                        onClick={() => handleDeleteStudentFace(stu)}
                      >
                        {deletingFaceIds.has(stu.user_id) ? 'Đang xóa...' : 'Xóa ảnh'}
                      </button>
                    )}
                  </div>
                </article>
              );
            })}
          </div>
          </>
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

      <FaceUploadModal
        target={uploadTarget}
        onClose={() => setUploadTarget(null)}
        onUploaded={(updated) =>
          setFaces((prev) =>
            prev.map((item) => (item.user_id === updated.user_id ? updated : item))
          )
        }
      />

      <BulkFaceUploadModal
        open={bulkModalOpen}
        onClose={() => setBulkModalOpen(false)}
        onCompleted={loadFaces}
      />
    </>
  );
}
