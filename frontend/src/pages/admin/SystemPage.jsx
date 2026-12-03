import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { useLocation } from 'react-router-dom';
import { KmaApi } from '../../core/api.js';
import { formatDateTimeVN } from '../../core/dataStore.js';
import {
  DEFAULT_PAGE_SIZE,
  extractCohort,
  compareVietnameseNames,
} from '../../core/listUtils.js';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import Modal from '../../components/Modal.jsx';
import Pagination from '../../components/Pagination.jsx';
import BulkSelectionBar from '../../components/BulkSelectionBar.jsx';
import ProtectedImage from '../../components/ProtectedImage.jsx';

export default function SystemPage() {
  const { toast, confirm } = useFeedback();
  const location = useLocation();
  const loadedCfgRef = useRef({
    default_radius: 50,
    max_gps_acc: 100,
    checkin_window_before: 30,
    checkin_window_after: 30,
    checkout_window_before: 30,
    checkout_window_after: 30,
    makeup_hours_after_end: 24,
  });
  const folderInputRef = useRef(null);

  // 1. Face AI System Config state (MySQL `system_configs`)
  const [loadingCfg, setLoadingCfg] = useState(true);
  const [cfgLoaded, setCfgLoaded] = useState(false);
  const [aiModel, setAiModel] = useState('InsightFace ArcFace');
  const [faceThreshold, setFaceThreshold] = useState(55);
  const [minFaceRes, setMinFaceRes] = useState('150 x 150 px');
  const [saving, setSaving] = useState(false);

  // 2. Student Home Banner state
  const [bannerUrl, setBannerUrl] = useState('');
  const [bannerMode, setBannerMode] = useState('overlay'); // overlay | image_only
  const [savedBannerMode, setSavedBannerMode] = useState('overlay');
  const [bannerFile, setBannerFile] = useState(null);
  const [bannerPreview, setBannerPreview] = useState('');
  const [bannerBusy, setBannerBusy] = useState(false);

  // 3. Admin 1:1 Student Face Photo Management state (MySQL `student_face_profiles`)
  const [faces, setFaces] = useState([]);
  const [loadingFaces, setLoadingFaces] = useState(true);
  const [faceSearch, setFaceSearch] = useState('');
  const [faceStatusFilter, setFaceStatusFilter] = useState('all'); // all | enrolled | missing
  const [faceCohortFilter, setFaceCohortFilter] = useState('all');
  const [faceClassFilter, setFaceClassFilter] = useState('all');
  const [faceFacultyFilter, setFaceFacultyFilter] = useState('all');
  const [faceSortBy, setFaceSortBy] = useState('default');
  const [facePage, setFacePage] = useState(1);
  const [facePageSize, setFacePageSize] = useState(DEFAULT_PAGE_SIZE);
  const [selectedFaceUserIds, setSelectedFaceUserIds] = useState(() => new Set());
  const [bulkDeletingFaces, setBulkDeletingFaces] = useState(false);

  const [uploadTarget, setUploadTarget] = useState(null);
  const [pickedFile, setPickedFile] = useState(null);
  const [pickedPreview, setPickedPreview] = useState('');
  const [uploadingFace, setUploadingFace] = useState(false);

  // 4. Bulk Student Face Photo Upload state (Multiple images / Folder / .zip)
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
        setBannerUrl(cfg.home_banner_url || '');
        const modeVal = cfg.home_banner_mode === 'image_only' ? 'image_only' : 'overlay';
        setBannerMode(modeVal);
        setSavedBannerMode(modeVal);
        loadedCfgRef.current = {
          default_radius: Number(cfg.default_radius ?? 50),
          max_gps_acc: Number(cfg.max_gps_acc ?? 100),
          checkin_window_before: Number(cfg.checkin_window_before ?? 30),
          checkin_window_after: Number(cfg.checkin_window_after ?? cfg.checkin_window_before ?? 30),
          checkout_window_before: Number(cfg.checkout_window_before ?? 30),
          checkout_window_after: Number(cfg.checkout_window_after ?? cfg.checkout_window_before ?? 30),
          makeup_hours_after_end: Number(cfg.makeup_hours_after_end ?? 24),
        };
        setCfgLoaded(true);
      } else {
        setCfgLoaded(false);
      }
    } catch (err) {
      setCfgLoaded(false);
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
    if (location.hash === '#student-faces') {
      const timer = setTimeout(() => {
        document.getElementById('student-faces')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 100);
      return () => clearTimeout(timer);
    }
    return undefined;
  }, [location.hash]);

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

  useEffect(() => {
    return () => {
      if (bannerPreview) URL.revokeObjectURL(bannerPreview);
    };
  }, [bannerPreview]);

  const handleSaveConfig = async (e) => {
    e.preventDefault();
    if (!cfgLoaded) {
      toast.error('Chưa tải được cấu hình hiện tại từ CSDL. Vui lòng tải lại trước khi lưu.');
      return;
    }
    const thresholdNum = Number(faceThreshold);
    if (Number.isNaN(thresholdNum) || thresholdNum < 50 || thresholdNum > 60) {
      toast.error('Ngưỡng tương đồng khuôn mặt phải nằm trong khoảng hiệu chuẩn từ 50% đến 60%.');
      return;
    }

    const preserved = loadedCfgRef.current;
    const payload = {
      ai_model: aiModel,
      face_threshold_percent: thresholdNum,
      min_face_res: minFaceRes.trim() || '150 x 150 px',
      default_radius: preserved.default_radius,
      max_gps_acc: preserved.max_gps_acc,
      checkin_window_before: preserved.checkin_window_before,
      checkin_window_after: preserved.checkin_window_after,
      checkout_window_before: preserved.checkout_window_before,
      checkout_window_after: preserved.checkout_window_after,
      makeup_hours_after_end: preserved.makeup_hours_after_end,
    };

    setSaving(true);
    try {
      const res = await KmaApi.put('/admin/system-config', payload);
      toast.success(res?.message || 'Đã lưu cấu hình thuật toán Face AI vào CSDL thành công!');
    } catch (err) {
      toast.error(err.message || 'Không thể lưu cấu hình hệ thống vào CSDL.');
    } finally {
      setSaving(false);
    }
  };

  // --- Home Banner Management ---
  const handlePickBannerFile = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
      toast.error('Chỉ hỗ trợ ảnh banner định dạng JPG, PNG hoặc WEBP.');
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      toast.error('Dung lượng ảnh banner không được vượt quá 5MB.');
      return;
    }
    if (bannerPreview) URL.revokeObjectURL(bannerPreview);
    setBannerFile(file);
    setBannerPreview(URL.createObjectURL(file));
    e.target.value = '';
  };

  const clearPendingBannerFile = () => {
    if (bannerPreview) URL.revokeObjectURL(bannerPreview);
    setBannerPreview('');
    setBannerFile(null);
  };

  const handleUploadBanner = async () => {
    if (!bannerFile) {
      toast.warning('Vui lòng chọn tệp ảnh banner (JPG/PNG/WEBP) trước.');
      return;
    }
    setBannerBusy(true);
    try {
      const fd = new FormData();
      fd.append('banner', bannerFile, bannerFile.name);
      fd.append('mode', bannerMode);
      const res = await KmaApi.uploadForm('/admin/system-config/home-banner', fd);
      setBannerUrl(res?.home_banner_url || '');
      const nextMode = res?.home_banner_mode === 'image_only' ? 'image_only' : 'overlay';
      setBannerMode(nextMode);
      setSavedBannerMode(nextMode);
      clearPendingBannerFile();
      toast.success(res?.message || 'Đã cập nhật banner trang chủ sinh viên thành công.');
    } catch (err) {
      toast.error(err.message || 'Không thể tải ảnh banner trang chủ lên máy chủ.');
    } finally {
      setBannerBusy(false);
    }
  };

  const handleSaveBannerMode = async () => {
    setBannerBusy(true);
    try {
      const res = await KmaApi.patch('/admin/system-config/home-banner', { mode: bannerMode });
      const nextMode = res?.home_banner_mode === 'image_only' ? 'image_only' : 'overlay';
      setBannerMode(nextMode);
      setSavedBannerMode(nextMode);
      toast.success(res?.message || 'Đã lưu chế độ hiển thị banner trang chủ.');
    } catch (err) {
      toast.error(err.message || 'Không thể cập nhật chế độ hiển thị banner.');
    } finally {
      setBannerBusy(false);
    }
  };

  const handleResetDefaultBanner = async () => {
    const ok = await confirm({
      title: 'Khôi phục banner mặc định',
      message:
        'Gỡ bỏ ảnh banner tùy chỉnh hiện tại và khôi phục giao diện banner KMA mặc định trên Trang chủ Sinh viên?',
      confirmText: 'Khôi phục mặc định',
      danger: true,
    });
    if (!ok) return;

    setBannerBusy(true);
    try {
      const res = await KmaApi.del('/admin/system-config/home-banner');
      setBannerUrl('');
      setBannerMode('overlay');
      setSavedBannerMode('overlay');
      clearPendingBannerFile();
      toast.success(res?.message || 'Đã khôi phục banner mặc định.');
    } catch (err) {
      toast.error(err.message || 'Không thể khôi phục banner mặc định.');
    } finally {
      setBannerBusy(false);
    }
  };

  // --- Single & Bulk Face Photo Management ---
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
      setSelectedFaceUserIds(new Set());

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

  // Dynamic filter options for Student Faces table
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

  const totalFacePages = Math.max(1, Math.ceil(filteredFaces.length / facePageSize));
  useEffect(() => {
    if (facePage > totalFacePages) {
      setFacePage(totalFacePages);
    }
  }, [facePage, totalFacePages]);

  const pagedFaces = useMemo(() => {
    const start = (facePage - 1) * facePageSize;
    return filteredFaces.slice(start, start + facePageSize);
  }, [filteredFaces, facePage, facePageSize]);

  // Selectable faces = only students who currently have an enrolled face profile
  const selectableFilteredFaceIds = useMemo(
    () => filteredFaces.filter((s) => s.has_face_profile).map((s) => s.user_id),
    [filteredFaces]
  );
  const selectablePageFaceIds = useMemo(
    () => pagedFaces.filter((s) => s.has_face_profile).map((s) => s.user_id),
    [pagedFaces]
  );

  useEffect(() => {
    const allowed = new Set(selectableFilteredFaceIds);
    setSelectedFaceUserIds((prev) => {
      let changed = false;
      const next = new Set();
      prev.forEach((id) => {
        if (allowed.has(id)) next.add(id);
        else changed = true;
      });
      return changed ? next : prev;
    });
  }, [selectableFilteredFaceIds]);

  const allFacePageSelected =
    selectablePageFaceIds.length > 0 &&
    selectablePageFaceIds.every((id) => selectedFaceUserIds.has(id));
  const someFacePageSelected = selectablePageFaceIds.some((id) => selectedFaceUserIds.has(id));
  const allFaceFilteredSelected =
    selectableFilteredFaceIds.length > 0 &&
    selectableFilteredFaceIds.every((id) => selectedFaceUserIds.has(id));

  const toggleSelectFaceRow = (userId) => {
    setSelectedFaceUserIds((prev) => {
      const next = new Set(prev);
      if (next.has(userId)) next.delete(userId);
      else next.add(userId);
      return next;
    });
  };

  const toggleSelectFacePage = () => {
    setSelectedFaceUserIds((prev) => {
      const next = new Set(prev);
      if (allFacePageSelected) {
        selectablePageFaceIds.forEach((id) => next.delete(id));
      } else {
        selectablePageFaceIds.forEach((id) => next.add(id));
      }
      return next;
    });
  };

  const enrolledCount = faces.filter((f) => f.has_face_profile).length;
  const missingCount = faces.length - enrolledCount;
  const effectiveBannerSrc = bannerPreview || bannerUrl;

  return (
    <>
      <div style={{ marginBottom: 24 }}>
        <h1 style={{ fontSize: 26, fontWeight: 800, color: 'var(--color-text-primary)', margin: 0 }}>
          Cấu hình AI &amp; Hệ thống
        </h1>
      </div>

      {/* Card 1: Cấu hình thuật toán Face AI */}
      <form onSubmit={handleSaveConfig} style={{ marginBottom: 24 }}>
        <div className="card">
          <div className="card-header">
            <h3 style={{ fontSize: 16, margin: 0, color: 'var(--color-primary)' }}>
              1. Cấu hình thuật toán Face AI
            </h3>
            <button type="submit" className="btn btn-primary btn-sm" disabled={saving || loadingCfg || !cfgLoaded}>
              {saving ? 'Đang lưu...' : 'Lưu cấu hình Face AI'}
            </button>
          </div>
          <div className="card-body">
            {loadingCfg ? (
              <p style={{ color: 'var(--color-text-muted)', fontSize: 14, margin: 0 }}>
                Đang tải cấu hình từ CSDL...
              </p>
            ) : !cfgLoaded ? (
              <div
                className="notice"
                style={{
                  margin: 0,
                  borderLeftColor: 'var(--color-error)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: 12,
                  flexWrap: 'wrap',
                }}
              >
                <div>
                  <div className="notice-title">Không thể tải cấu hình hệ thống hiện tại</div>
                  <p style={{ margin: 0 }}>
                    Nút lưu đã được khóa an toàn để tránh ghi đè các tham số GPS và thời gian điểm danh trong CSDL.
                  </p>
                </div>
                <button type="button" className="btn btn-outline btn-sm" onClick={loadConfig}>
                  Thử tải lại
                </button>
              </div>
            ) : (
              <>
                <div className="grid grid-cols-2 gap-4">
                  <div className="form-group">
                    <label className="form-label">
                      Mô hình nhận diện &amp; Liveness (đang chạy thực tế)
                    </label>
                    <div
                      className="form-input"
                      style={{
                        height: 'auto',
                        minHeight: 40,
                        background: 'var(--color-bg-muted)',
                        color: 'var(--color-text-primary)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        flexWrap: 'wrap',
                        gap: 8,
                        lineHeight: 1.4,
                        fontWeight: 600,
                      }}
                    >
                      <span>InsightFace ONNX — SCRFD 500M + ArcFace 512-D + MiniFASNetV2</span>
                      <span className="badge badge-success">Cố định theo backend</span>
                    </div>
                  </div>
                  <div className="form-group">
                    <label className="form-label" htmlFor="faceThresholdInput">
                      Ngưỡng trùng khớp tối thiểu ({faceThreshold}% — trong khoảng 50%–60%)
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
                      Đối chiếu 1:1 theo MSSV | Admin quản lý ảnh gốc
                    </div>
                  </div>
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label">
                      Độ phân giải khuôn mặt tối thiểu
                    </label>
                    <div
                      className="form-input"
                      style={{
                        height: 'auto',
                        minHeight: 40,
                        background: 'var(--color-bg-muted)',
                        color: 'var(--color-text-secondary)',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        flexWrap: 'wrap',
                        gap: 8,
                        lineHeight: 1.4,
                      }}
                    >
                      <span>150 × 150 px (chuẩn cố định theo mô hình)</span>
                      <span className="badge badge-neutral">Chỉ đọc</span>
                    </div>
                  </div>
                </div>
              </>
            )}
          </div>
        </div>
      </form>

      {/* Card 2: Quản lý Banner Trang chủ Sinh viên */}
      <div className="card" style={{ marginBottom: 24 }}>
        <div className="card-header" style={{ flexWrap: 'wrap', gap: 10 }}>
          <h3 style={{ fontSize: 16, margin: 0, color: 'var(--color-primary)' }}>
            2. Quản lý Banner Trang chủ Sinh viên
          </h3>
          <span className={`badge ${bannerUrl ? 'badge-success' : 'badge-neutral'}`}>
            {bannerUrl ? 'Đang dùng ảnh tùy chỉnh' : 'Đang dùng banner mặc định'}
          </span>
        </div>

        <div className="card-body" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
          {/* Live Preview */}
          <div>
            <div className="form-label" style={{ marginBottom: 8 }}>
              Xem trước trực tiếp trên Trang chủ Sinh viên
            </div>
            {effectiveBannerSrc ? (
              bannerMode === 'image_only' ? (
                <div
                  style={{
                    borderRadius: 'var(--radius-xl)',
                    overflow: 'hidden',
                    border: '1px solid var(--color-border-rose)',
                    background: 'var(--color-bg-muted)',
                  }}
                >
                  {bannerPreview ? (
                    <img
                      src={bannerPreview}
                      alt="Xem trước banner trang chủ"
                      style={{ width: '100%', height: 220, objectFit: 'cover', display: 'block' }}
                    />
                  ) : (
                    <ProtectedImage
                      src={bannerUrl}
                      alt="Banner trang chủ sinh viên"
                      style={{ width: '100%', height: 220, objectFit: 'cover', display: 'block' }}
                    />
                  )}
                </div>
              ) : (
                <div
                  style={{
                    position: 'relative',
                    borderRadius: 'var(--radius-xl)',
                    overflow: 'hidden',
                    border: '1px solid var(--color-border-rose)',
                    minHeight: 220,
                    display: 'flex',
                    alignItems: 'center',
                    padding: '28px 32px',
                    background: 'var(--color-sidebar)',
                    color: '#ffffff',
                  }}
                >
                  {bannerPreview ? (
                    <img
                      src={bannerPreview}
                      alt="Xem trước nền banner"
                      style={{
                        position: 'absolute',
                        inset: 0,
                        width: '100%',
                        height: '100%',
                        objectFit: 'cover',
                        zIndex: 0,
                      }}
                    />
                  ) : (
                    <ProtectedImage
                      src={bannerUrl}
                      alt="Nền banner trang chủ"
                      style={{
                        position: 'absolute',
                        inset: 0,
                        width: '100%',
                        height: '100%',
                        objectFit: 'cover',
                        zIndex: 0,
                      }}
                    />
                  )}
                  <div
                    style={{
                      position: 'absolute',
                      inset: 0,
                      background:
                        'linear-gradient(90deg, rgba(24,12,14,0.82) 0%, rgba(62,14,18,0.6) 58%, rgba(24,12,14,0.3) 100%)',
                      zIndex: 1,
                    }}
                  />
                  <div style={{ position: 'relative', zIndex: 2, maxWidth: 560 }}>
                    <div style={{ fontSize: 28, fontWeight: 800, lineHeight: 1.15, marginBottom: 8 }}>
                      KMA <span style={{ color: 'var(--color-gold)' }}>Hub</span>
                    </div>
                    <div style={{ fontSize: 17, fontWeight: 700, color: 'rgba(255,255,255,0.96)', marginBottom: 8 }}>
                      Truyền cảm hứng – Lan tỏa tri thức
                    </div>
                    <div style={{ fontSize: 13.5, color: 'rgba(255,255,255,0.86)', lineHeight: 1.55, marginBottom: 16 }}>
                      Nền tảng quản lý sự kiện và điểm danh sinh viên thông minh của Học viện Kỹ thuật Mật mã.
                    </div>
                    <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                      <span className="btn btn-primary btn-sm" style={{ pointerEvents: 'none' }}>
                        Khám phá sự kiện
                      </span>
                      <span
                        className="btn btn-outline btn-sm"
                        style={{
                          pointerEvents: 'none',
                          background: '#ffffff',
                        }}
                      >
                        Vào điểm danh ngay
                      </span>
                    </div>
                  </div>
                </div>
              )
            ) : (
              <div
                style={{
                  position: 'relative',
                  borderRadius: 'var(--radius-xl)',
                  padding: '28px 32px',
                  background: 'var(--color-bg-rose)',
                  border: '1px solid var(--color-border-rose)',
                  overflow: 'hidden',
                }}
              >
                <div style={{ position: 'relative', zIndex: 2, maxWidth: 560 }}>
                  <div style={{ fontSize: 28, fontWeight: 800, lineHeight: 1.15, color: 'var(--color-primary)', marginBottom: 8 }}>
                    KMA <span style={{ color: 'var(--color-accent)' }}>Hub</span>
                  </div>
                  <div style={{ fontSize: 17, fontWeight: 700, color: 'var(--color-text-primary)', marginBottom: 8 }}>
                    Truyền cảm hứng – Lan tỏa tri thức
                  </div>
                  <div style={{ fontSize: 13.5, color: 'var(--color-text-secondary)', lineHeight: 1.55, marginBottom: 16 }}>
                    Nền tảng quản lý sự kiện và điểm danh sinh viên thông minh của Học viện Kỹ thuật Mật mã.
                  </div>
                  <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                    <span className="btn btn-primary btn-sm" style={{ pointerEvents: 'none' }}>
                      Khám phá sự kiện
                    </span>
                    <span
                      className="btn btn-outline btn-sm"
                      style={{
                        pointerEvents: 'none',
                        background: '#ffffff',
                      }}
                    >
                      Vào điểm danh ngay
                    </span>
                  </div>
                </div>
                <svg
                  className="hero-wave-graphic"
                  viewBox="0 0 500 250"
                  fill="none"
                  xmlns="http://www.w3.org/2000/svg"
                  style={{ width: 320, height: 175 }}
                >
                  <path
                    d="M50 200 C 150 120, 280 260, 480 140"
                    stroke="#E08A28"
                    strokeWidth="4"
                    strokeLinecap="round"
                  />
                  <path
                    d="M0 160 C 120 80, 260 220, 480 90"
                    stroke="#8B0000"
                    strokeWidth="6"
                    strokeLinecap="round"
                  />
                  <rect
                    x="280"
                    y="20"
                    width="180"
                    height="120"
                    rx="12"
                    fill="none"
                    stroke="rgba(139,0,0,0.15)"
                    strokeWidth="2"
                  />
                  <path
                    d="M260 50 L370 10 L480 50"
                    fill="none"
                    stroke="rgba(139,0,0,0.25)"
                    strokeWidth="2"
                  />
                </svg>
              </div>
            )}
            <div className="form-hint" style={{ marginTop: 6 }}>
              Khuyến nghị ảnh JPG, PNG hoặc WEBP tỉ lệ ngang 16:5, dung lượng ≤ 5MB.
            </div>
          </div>

          <div className="grid grid-cols-2 gap-4" style={{ alignItems: 'end' }}>
            <div className="form-group" style={{ marginBottom: 0 }}>
              <label className="form-label" htmlFor="homeBannerModeSelect">
                Chế độ hiển thị banner
              </label>
              <select
                id="homeBannerModeSelect"
                className="form-select"
                value={bannerMode}
                disabled={bannerBusy}
                onChange={(e) => setBannerMode(e.target.value)}
              >
                <option value="overlay">Hiển thị ảnh kèm tiêu đề &amp; nút thao tác</option>
                <option value="image_only">Chỉ hiển thị ảnh banner thuần</option>
              </select>
            </div>

            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
              <label className="btn btn-outline btn-sm" style={{ cursor: bannerBusy ? 'not-allowed' : 'pointer' }}>
                Chọn ảnh banner (JPG/PNG/WEBP)
                <input
                  type="file"
                  accept="image/jpeg,image/png,image/webp"
                  style={{ display: 'none' }}
                  disabled={bannerBusy}
                  onChange={handlePickBannerFile}
                />
              </label>

              {bannerFile ? (
                <>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={bannerBusy}
                    onClick={clearPendingBannerFile}
                  >
                    Hủy chọn
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={bannerBusy}
                    onClick={handleUploadBanner}
                  >
                    {bannerBusy ? 'Đang tải lên...' : 'Tải lên & Lưu banner'}
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  disabled={bannerBusy || bannerMode === savedBannerMode}
                  onClick={handleSaveBannerMode}
                >
                  {bannerBusy ? 'Đang lưu...' : 'Lưu chế độ hiển thị'}
                </button>
              )}

              {bannerUrl && (
                <button
                  type="button"
                  className="btn btn-danger btn-sm"
                  disabled={bannerBusy}
                  onClick={handleResetDefaultBanner}
                >
                  Khôi phục banner mặc định
                </button>
              )}
            </div>
          </div>

          {bannerFile && (
            <div style={{ fontSize: 12.5, color: 'var(--color-primary)', fontWeight: 600 }}>
              Ảnh đã chọn: {bannerFile.name} ({Math.max(1, Math.round(bannerFile.size / 1024))} KB) — bấm &quot;Tải lên &amp; Lưu banner&quot; để áp dụng.
            </div>
          )}
        </div>
      </div>

      {/* Card 3: Quản lý ảnh khuôn mặt sinh viên */}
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

          <div className="kma-filter-controls">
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

        <BulkSelectionBar
          selectedCount={selectedFaceUserIds.size}
          pageSelectableCount={selectablePageFaceIds.length}
          totalFilteredSelectableCount={selectableFilteredFaceIds.length}
          allPageSelected={allFacePageSelected}
          allFilteredSelected={allFaceFilteredSelected}
          onSelectAllFiltered={() => setSelectedFaceUserIds(new Set(selectableFilteredFaceIds))}
          onClearSelection={() => setSelectedFaceUserIds(new Set())}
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
              {loadingFaces ? (
                <tr>
                  <td colSpan={7} style={{ textAlign: 'center', padding: 32, color: 'var(--color-text-muted)' }}>
                    Đang tải danh sách ảnh khuôn mặt sinh viên...
                  </td>
                </tr>
              ) : pagedFaces.length === 0 ? (
                <tr>
                  <td colSpan={7} style={{ textAlign: 'center', padding: 32, color: 'var(--color-text-muted)' }}>
                    Không tìm thấy sinh viên nào phù hợp.
                  </td>
                </tr>
              ) : (
                pagedFaces.map((stu) => {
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
                })
              )}
            </tbody>
          </table>
        </div>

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
