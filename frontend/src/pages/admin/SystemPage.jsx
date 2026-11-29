import { useState, useEffect, useMemo, useCallback } from 'react';
import { KmaApi } from '../../core/api.js';
import { formatDateTimeVN } from '../../core/dataStore.js';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import Modal from '../../components/Modal.jsx';
import Pagination from '../../components/Pagination.jsx';
import ProtectedImage from '../../components/ProtectedImage.jsx';

const FACE_PAGE_SIZE = 6;

export default function SystemPage() {
  const { toast, confirm } = useFeedback();

  // 1. System Config state (MySQL `system_configs`)
  const [loadingCfg, setLoadingCfg] = useState(true);
  const [aiModel, setAiModel] = useState('InsightFace ArcFace');
  const [faceThreshold, setFaceThreshold] = useState(55);
  const [minFaceRes, setMinFaceRes] = useState('150 x 150 px');
  const [defaultRadius, setDefaultRadius] = useState(50);
  const [maxGpsAcc, setMaxGpsAcc] = useState(100);
  const [checkinWindow, setCheckinWindow] = useState(30);
  const [checkoutWindow, setCheckoutWindow] = useState(30);
  const [makeupHours, setMakeupHours] = useState(24);
  const [saving, setSaving] = useState(false);

  // 2. Admin 1:1 Student Face Photo Management state (MySQL `student_face_profiles`)
  const [faces, setFaces] = useState([]);
  const [loadingFaces, setLoadingFaces] = useState(true);
  const [faceSearch, setFaceSearch] = useState('');
  const [faceStatusFilter, setFaceStatusFilter] = useState('all'); // all | enrolled | missing
  const [facePage, setFacePage] = useState(1);

  const [uploadTarget, setUploadTarget] = useState(null);
  const [pickedFile, setPickedFile] = useState(null);
  const [pickedPreview, setPickedPreview] = useState('');
  const [uploadingFace, setUploadingFace] = useState(false);

  // 3. Bulk Student Face Photo Upload state (Multiple images / Folder / .zip)
  const [bulkModalOpen, setBulkModalOpen] = useState(false);
  const [bulkFiles, setBulkFiles] = useState([]);
  const [bulkOverwrite, setBulkOverwrite] = useState(true);
  const [bulkUploading, setBulkUploading] = useState(false);
  const [bulkProgressText, setBulkProgressText] = useState('');
  const [bulkReport, setBulkReport] = useState(null);
  const [bulkFilterStatus, setBulkFilterStatus] = useState('all');

  const loadConfig = useCallback(async () => {
    setLoadingCfg(true);
    try {
      const cfg = await KmaApi.get('/admin/system-config');
      if (cfg) {
        if (cfg.ai_model) setAiModel(cfg.ai_model);
        if (cfg.face_threshold_percent !== undefined) setFaceThreshold(Number(cfg.face_threshold_percent));
        if (cfg.min_face_res) setMinFaceRes(cfg.min_face_res);
        if (cfg.default_radius !== undefined) setDefaultRadius(Number(cfg.default_radius));
        if (cfg.max_gps_acc !== undefined) setMaxGpsAcc(Number(cfg.max_gps_acc));
        if (cfg.checkin_window_before !== undefined) setCheckinWindow(Number(cfg.checkin_window_before));
        if (cfg.checkout_window_before !== undefined) setCheckoutWindow(Number(cfg.checkout_window_before));
        if (cfg.makeup_hours_after_end !== undefined) setMakeupHours(Number(cfg.makeup_hours_after_end));
      }
    } catch (err) {
      toast.error(err.message || 'Không thể tải cấu hình hệ thống từ CSDL.');
    } finally {
      setLoadingCfg(false);
    }
  }, [toast]);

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
    document.title = 'Cấu hình AI & Hệ thống — KMA Hub';
    loadConfig();
    loadFaces();
  }, [loadConfig, loadFaces]);

  useEffect(() => {
    return () => {
      if (pickedPreview) URL.revokeObjectURL(pickedPreview);
    };
  }, [pickedPreview]);

  const handleSaveConfig = async (e) => {
    e.preventDefault();
    const thresholdNum = Number(faceThreshold);
    if (Number.isNaN(thresholdNum) || thresholdNum < 50 || thresholdNum > 60) {
      toast.error('Ngưỡng tương đồng khuôn mặt phải nằm trong khoảng hiệu chuẩn từ 50% đến 60%.');
      return;
    }

    const ciNum = Number(checkinWindow) || 30;
    const coNum = Number(checkoutWindow) || 30;
    const payload = {
      ai_model: aiModel,
      face_threshold_percent: thresholdNum,
      min_face_res: minFaceRes.trim() || '150 x 150 px',
      default_radius: Number(defaultRadius) || 50,
      max_gps_acc: Number(maxGpsAcc) || 100,
      checkin_window_before: ciNum,
      checkin_window_after: ciNum,
      checkout_window_before: coNum,
      checkout_window_after: coNum,
      makeup_hours_after_end: Number(makeupHours) || 24,
    };

    setSaving(true);
    try {
      const res = await KmaApi.put('/admin/system-config', payload);
      toast.success(res?.message || 'Đã lưu cấu hình AI & Hệ thống vào CSDL thành công!');
    } catch (err) {
      toast.error(err.message || 'Không thể lưu cấu hình hệ thống vào CSDL.');
    } finally {
      setSaving(false);
    }
  };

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
      setUploadTarget(null);
      setPickedFile(null);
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
      toast.info(res?.message || `Đã xóa ảnh xác minh của ${stu.student_code}.`);
    } catch (err) {
      toast.error(err.message || 'Không thể xóa ảnh khuôn mặt sinh viên.');
    }
  };

  const openBulkFaceModal = () => {
    setBulkFiles([]);
    setBulkReport(null);
    setBulkFilterStatus('all');
    setBulkModalOpen(true);
  };

  const handlePickBulkFiles = (e) => {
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
    if (selected.length === 0) {
      toast.warning('Không tìm thấy tệp ảnh (.jpg/.png/.webp) hoặc tệp nén .zip hợp lệ.');
      return;
    }
    setBulkFiles(selected);
    setBulkReport(null);
    e.target.value = '';
  };

  const handleRunBulkFaceUpload = async () => {
    if (bulkFiles.length === 0) {
      toast.warning('Vui lòng chọn danh sách ảnh, thư mục ảnh hoặc file .zip trước khi tải lên.');
      return;
    }
    setBulkUploading(true);
    setBulkProgressText('');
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

      const merged = {
        total_files: 0,
        success_count: 0,
        skipped_existing_count: 0,
        not_found_count: 0,
        no_face_count: 0,
        error_count: 0,
        items: [],
      };

      let processed = 0;
      for (let cIdx = 0; cIdx < chunks.length; cIdx += 1) {
        const batch = chunks[cIdx];
        setBulkProgressText(
          hasZip
            ? `Đang giải nén & phân tích AI tệp ZIP (${batch[0]?.name || ''})...`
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
      await loadFaces();
      if (merged.success_count > 0) {
        toast.success(
          `Đã gán thành công ${merged.success_count}/${merged.total_files} ảnh khuôn mặt sinh viên.`
        );
      } else {
        toast.warning('Hoàn tất quét danh sách ảnh — không có ảnh mới nào được lưu (xem bảng chi tiết).');
      }
    } catch (err) {
      toast.error(err.message || 'Không thể xử lý tải ảnh khuôn mặt hàng loạt.');
    } finally {
      setBulkUploading(false);
      setBulkProgressText('');
    }
  };

  const filteredFaces = useMemo(() => {
    const q = faceSearch.trim().toLowerCase();
    return faces.filter((stu) => {
      const stOk =
        faceStatusFilter === 'all' ||
        (faceStatusFilter === 'enrolled' && stu.has_face_profile) ||
        (faceStatusFilter === 'missing' && !stu.has_face_profile);
      const qOk =
        !q ||
        (stu.student_code || '').toLowerCase().includes(q) ||
        (stu.full_name || '').toLowerCase().includes(q) ||
        (stu.class_name || '').toLowerCase().includes(q);
      return stOk && qOk;
    });
  }, [faces, faceSearch, faceStatusFilter]);

  const totalFacePages = Math.max(1, Math.ceil(filteredFaces.length / FACE_PAGE_SIZE));
  useEffect(() => {
    if (facePage > totalFacePages) {
      setFacePage(totalFacePages);
    }
  }, [facePage, totalFacePages]);

  const pagedFaces = useMemo(() => {
    const start = (facePage - 1) * FACE_PAGE_SIZE;
    return filteredFaces.slice(start, start + FACE_PAGE_SIZE);
  }, [filteredFaces, facePage]);

  const enrolledCount = faces.filter((f) => f.has_face_profile).length;
  const missingCount = faces.length - enrolledCount;

  return (
    <>
      <div style={{ marginBottom: 24 }}>
        <h1 style={{ fontSize: 26, fontWeight: 800, color: 'var(--color-text-primary)', margin: 0 }}>
          Cấu hình AI &amp; Hệ thống
        </h1>
      </div>

      <form onSubmit={handleSaveConfig} style={{ marginBottom: 28 }}>
        <div className="card" style={{ marginBottom: 24 }}>
          <div className="card-body">
            <h3 style={{ fontSize: 16, marginBottom: 16, color: 'var(--color-primary)' }}>
              1. Cấu hình nhận diện khuôn mặt (Face AI)
            </h3>

            {loadingCfg ? (
              <p style={{ color: 'var(--color-text-muted)', fontSize: 14 }}>Đang tải cấu hình từ CSDL...</p>
            ) : (
              <>
                <div className="grid grid-cols-2 gap-4">
                  <div className="form-group">
                    <label className="form-label" htmlFor="aiModelSelect">
                      Mô hình nhận diện
                    </label>
                    <select
                      className="form-select"
                      id="aiModelSelect"
                      value={aiModel}
                      onChange={(e) => setAiModel(e.target.value)}
                    >
                      <option value="InsightFace ArcFace">InsightFace ArcFace (Khuyên dùng)</option>
                      <option value="Dlib ResNet-34">Dlib ResNet-34</option>
                      <option value="FaceNet Inception-ResNet">FaceNet Inception-ResNet</option>
                    </select>
                  </div>
                  <div className="form-group">
                    <label className="form-label" htmlFor="faceThresholdInput">
                      Ngưỡng tương đồng tối thiểu ({faceThreshold}% — trong khoảng 50%–60%)
                    </label>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                      <input
                        id="faceThresholdInput"
                        type="range"
                        min={50}
                        max={60}
                        step={1}
                        value={faceThreshold}
                        onChange={(e) => setFaceThreshold(Number(e.target.value))}
                        style={{ flex: 1, accentColor: 'var(--color-primary)' }}
                      />
                      <span className="badge badge-primary" style={{ minWidth: 56, justifyContent: 'center' }}>
                        {faceThreshold}%
                      </span>
                    </div>
                    <div className="form-hint">
                      Mặc định 55%. Ngưỡng cao hơn yêu cầu độ trùng khớp chặt hơn.
                    </div>
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-4">
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label">Chế độ đối chiếu &amp; quản lý dữ liệu mặt</label>
                    <div
                      className="form-input"
                      style={{
                        height: 'auto',
                        minHeight: 40,
                        background: 'var(--color-bg-muted)',
                        color: 'var(--color-text-secondary)',
                        display: 'flex',
                        alignItems: 'center',
                        lineHeight: 1.4,
                      }}
                    >
                      Đối chiếu 1:1 theo MSSV • Admin quản lý ảnh gốc
                    </div>
                  </div>
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label" htmlFor="minFaceResInput">
                      Độ phân giải khuôn mặt tối thiểu
                    </label>
                    <input
                      type="text"
                      className="form-input"
                      id="minFaceResInput"
                      value={minFaceRes}
                      onChange={(e) => setMinFaceRes(e.target.value)}
                    />
                  </div>
                </div>
              </>
            )}
          </div>
        </div>

        <div className="card" style={{ marginBottom: 20 }}>
          <div className="card-body">
            <h3 style={{ fontSize: 16, marginBottom: 16, color: 'var(--color-primary)' }}>
              2. Cấu hình định vị GPS &amp; Khung thời gian (Giờ VN +07:00)
            </h3>

            <div className="grid grid-cols-2 gap-4">
              <div className="form-group">
                <label className="form-label" htmlFor="radInput">
                  Bán kính GPS mặc định (mét)
                </label>
                <input
                  id="radInput"
                  type="number"
                  min={15}
                  max={300}
                  className="form-input"
                  value={defaultRadius}
                  onChange={(e) => setDefaultRadius(e.target.value)}
                />
              </div>
              <div className="form-group">
                <label className="form-label" htmlFor="accInput">
                  Sai số GPS tối đa cho phép (mét)
                </label>
                <input
                  id="accInput"
                  type="number"
                  min={10}
                  max={250}
                  className="form-input"
                  value={maxGpsAcc}
                  onChange={(e) => setMaxGpsAcc(e.target.value)}
                />
              </div>
            </div>

            <div className="grid grid-cols-3 gap-4">
              <div className="form-group" style={{ marginBottom: 0 }}>
                <label className="form-label" htmlFor="ciWin">
                  Cửa sổ Check-in (± phút)
                </label>
                <input
                  id="ciWin"
                  type="number"
                  min={5}
                  max={120}
                  className="form-input"
                  value={checkinWindow}
                  onChange={(e) => setCheckinWindow(e.target.value)}
                />
              </div>
              <div className="form-group" style={{ marginBottom: 0 }}>
                <label className="form-label" htmlFor="coWin">
                  Cửa sổ Check-out (± phút)
                </label>
                <input
                  id="coWin"
                  type="number"
                  min={5}
                  max={120}
                  className="form-input"
                  value={checkoutWindow}
                  onChange={(e) => setCheckoutWindow(e.target.value)}
                />
              </div>
              <div className="form-group" style={{ marginBottom: 0 }}>
                <label className="form-label" htmlFor="makeupH">
                  Hạn gửi điểm danh bù (giờ)
                </label>
                <input
                  id="makeupH"
                  type="number"
                  min={6}
                  max={72}
                  className="form-input"
                  value={makeupHours}
                  onChange={(e) => setMakeupHours(e.target.value)}
                />
              </div>
            </div>
          </div>
        </div>

        <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
          <button type="submit" className="btn btn-primary btn-lg" disabled={saving || loadingCfg}>
            {saving ? 'Đang lưu cấu hình...' : 'Lưu cấu hình hệ thống'}
          </button>
        </div>
      </form>

      {/* 3. Quản lý ảnh khuôn mặt xác minh 1:1 của Sinh viên (Admin-only, xóa 1 chiều) */}
      <div id="student-faces" className="card">
        <div className="card-header" style={{ flexWrap: 'wrap', gap: 12 }}>
          <h3 style={{ fontSize: 16, margin: 0, color: 'var(--color-primary)' }}>
            3. Quản lý ảnh xác minh sinh viên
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
          className="card-body"
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            gap: 12,
            flexWrap: 'wrap',
            borderBottom: '1px solid var(--color-border)',
          }}
        >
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
            style={{ maxWidth: 260 }}
            placeholder="Tìm MSSV, họ tên, lớp..."
            value={faceSearch}
            onChange={(e) => {
              setFaceSearch(e.target.value);
              setFacePage(1);
            }}
          />
        </div>

        <div className="table-wrapper" style={{ border: 'none', borderRadius: 0 }}>
          <table>
            <thead>
              <tr>
                <th>Ảnh xác minh</th>
                <th>Sinh viên</th>
                <th>Lớp / Khoa</th>
                <th>Trạng thái</th>
                <th>Cập nhật lúc</th>
                <th style={{ textAlign: 'right' }}>Thao tác</th>
              </tr>
            </thead>
            <tbody>
              {loadingFaces ? (
                <tr>
                  <td colSpan={6} style={{ textAlign: 'center', padding: 32, color: 'var(--color-text-muted)' }}>
                    Đang tải danh sách ảnh khuôn mặt sinh viên...
                  </td>
                </tr>
              ) : pagedFaces.length === 0 ? (
                <tr>
                  <td colSpan={6} style={{ textAlign: 'center', padding: 32, color: 'var(--color-text-muted)' }}>
                    Không tìm thấy sinh viên nào phù hợp.
                  </td>
                </tr>
              ) : (
                pagedFaces.map((stu) => (
                  <tr key={stu.user_id}>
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
                    <td>
                      <div style={{ fontWeight: 700 }}>{stu.full_name}</div>
                      <div style={{ fontSize: 12.5, color: 'var(--color-primary)', fontWeight: 600 }}>
                        {stu.student_code}
                      </div>
                    </td>
                    <td style={{ fontSize: 13 }}>
                      <div>{stu.class_name || '—'}</div>
                      <div style={{ fontSize: 12, color: 'var(--color-text-muted)' }}>{stu.faculty || '—'}</div>
                    </td>
                    <td>
                      <span className={`badge ${stu.has_face_profile ? 'badge-success' : 'badge-warning'}`}>
                        {stu.has_face_profile ? 'Đã xác minh' : 'Chưa xác minh'}
                      </span>
                    </td>
                    <td style={{ whiteSpace: 'nowrap', fontSize: 13 }}>
                      {stu.updated_at ? formatDateTimeVN(stu.updated_at) : '—'}
                    </td>
                    <td style={{ textAlign: 'right', whiteSpace: 'nowrap' }}>
                      <div style={{ display: 'inline-flex', gap: 6 }}>
                        <button
                          type="button"
                          className={`btn btn-sm ${stu.has_face_profile ? 'btn-outline' : 'btn-primary'}`}
                          onClick={() => openFaceUploadModal(stu)}
                        >
                          {stu.has_face_profile ? 'Sửa ảnh' : 'Thêm ảnh'}
                        </button>
                        {stu.has_face_profile && (
                          <button
                            type="button"
                            className="btn btn-danger btn-sm"
                            onClick={() => handleDeleteStudentFace(stu)}
                          >
                            Xóa ảnh
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>

        <Pagination
          page={facePage}
          totalItems={filteredFaces.length}
          pageSize={FACE_PAGE_SIZE}
          onPageChange={setFacePage}
          itemLabel="sinh viên"
        />
      </div>

      {/* Modal Thêm / Thay ảnh xác minh khuôn mặt 1:1 */}
      <Modal
        open={Boolean(uploadTarget)}
        onClose={() => setUploadTarget(null)}
        title={
          uploadTarget
            ? `${uploadTarget.has_face_profile ? 'Thay đổi' : 'Thêm'} ảnh xác minh — ${uploadTarget.student_code}`
            : ''
        }
        subtitle={uploadTarget ? uploadTarget.full_name : ''}
        maxWidth={540}
        footer={
          <>
            <button type="button" className="btn btn-ghost btn-sm" onClick={() => setUploadTarget(null)}>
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
                ? bulkProgressText || 'AI đang đối chiếu & trích xuất khuôn mặt...'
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
                type="file"
                webkitdirectory=""
                directory=""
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
                      .filter((it) => bulkFilterStatus === 'all' || it.status === bulkFilterStatus)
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
