import { useState, useEffect } from 'react';
import { KmaApi } from '../../../core/api.js';
import { useFeedback } from '../../../context/FeedbackContext.jsx';
import Modal from '../../../components/Modal.jsx';
import ProtectedImage from '../../../components/ProtectedImage.jsx';

export default function FaceUploadModal({ target, onClose, onUploaded }) {
  const { toast } = useFeedback();

  const [pickedFile, setPickedFile] = useState(null);
  const [pickedPreview, setPickedPreview] = useState('');
  const [uploadingFace, setUploadingFace] = useState(false);

  useEffect(() => {
    setPickedFile(null);
    setPickedPreview('');
  }, [target]);

  useEffect(() => {
    return () => {
      if (pickedPreview) URL.revokeObjectURL(pickedPreview);
    };
  }, [pickedPreview]);

  const handleClose = () => {
    if (uploadingFace) return;
    onClose?.();
  };

  const handlePickFaceFile = (e) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
      toast.error('Chỉ hỗ trợ ảnh định dạng JPG, PNG hoặc WEBP.');
      e.target.value = '';
      return;
    }
    if (file.size > 5 * 1024 * 1024) {
      toast.error('Dung lượng ảnh không được vượt quá 5MB.');
      e.target.value = '';
      return;
    }
    setPickedFile(file);
    setPickedPreview(URL.createObjectURL(file));
    e.target.value = '';
  };

  const handleUploadStudentFace = async () => {
    if (!target || !pickedFile) {
      toast.warning('Vui lòng chọn tệp ảnh chân dung rõ mặt của sinh viên.');
      return;
    }
    setUploadingFace(true);
    try {
      const formData = new FormData();
      formData.append('face_image', pickedFile, pickedFile.name);
      const updated = await KmaApi.uploadForm(
        `/admin/faces/${encodeURIComponent(target.user_id)}`,
        formData
      );
      onUploaded?.(updated);
      toast.success(
        `Đã ${target.has_face_profile ? 'cập nhật' : 'thêm'} ảnh xác minh khuôn mặt cho ${updated.student_code} (${updated.full_name}).`
      );
      onClose?.();
    } catch (err) {
      toast.error(err.message || 'Không thể lưu ảnh khuôn mặt sinh viên.');
    } finally {
      setUploadingFace(false);
    }
  };

  return (
    <Modal
      open={Boolean(target)}
      onClose={handleClose}
      title={
        target
          ? `${target.has_face_profile ? 'Thay đổi' : 'Thêm'} ảnh xác minh — ${target.student_code}`
          : ''
      }
      subtitle={target ? target.full_name : ''}
      maxWidth={540}
      footer={
        <>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={uploadingFace}
            onClick={handleClose}
          >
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
      {target && (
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
                style={{
                  maxWidth: '100%',
                  maxHeight: '100%',
                  objectFit: 'contain',
                  display: 'block',
                  margin: '0 auto',
                  borderRadius: 8,
                }}
              />
            ) : target.image_url ? (
              <ProtectedImage
                src={target.image_url}
                alt="Ảnh xác minh hiện tại"
                thumbSize={512}
                style={{
                  maxWidth: '100%',
                  maxHeight: '100%',
                  objectFit: 'contain',
                  display: 'block',
                  margin: '0 auto',
                  borderRadius: 8,
                  cursor: 'pointer',
                }}
                onClick={() =>
                  KmaApi.openProtectedMedia(target.image_url).catch(() =>
                    toast.error('Không thể mở ảnh kích thước gốc.')
                  )
                }
              />
            ) : (
              <div
                style={{
                  textAlign: 'center',
                  color: 'var(--color-text-muted)',
                  fontSize: 13.5,
                  padding: 16,
                }}
              >
                Chưa có ảnh xác minh. Hãy chọn ảnh chân dung rõ mặt (JPG/PNG/WEBP ≤ 5MB).
              </div>
            )}
          </div>

          <label
            className="btn btn-outline btn-sm"
            style={{
              cursor: uploadingFace ? 'not-allowed' : 'pointer',
              opacity: uploadingFace ? 0.65 : 1,
            }}
          >
            Chọn tệp ảnh từ máy
            <input
              type="file"
              accept="image/jpeg,image/png,image/webp"
              disabled={uploadingFace}
              style={{ display: 'none' }}
              onChange={handlePickFaceFile}
            />
          </label>
        </div>
      )}
    </Modal>
  );
}
