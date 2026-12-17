import { useState, useEffect } from 'react';
import { KmaApi } from '../../../core/api.js';
import { useFeedback } from '../../../context/FeedbackContext.jsx';
import ProtectedImage from '../../../components/ProtectedImage.jsx';

export default function HomeBannerPanel({
  initialBannerUrl = '',
  initialBannerMode = 'overlay',
  onBannerSaved,
}) {
  const { toast, confirm } = useFeedback();

  const [bannerUrl, setBannerUrl] = useState(initialBannerUrl);
  const [bannerMode, setBannerMode] = useState(initialBannerMode === 'image_only' ? 'image_only' : 'overlay');
  const [savedBannerMode, setSavedBannerMode] = useState(
    initialBannerMode === 'image_only' ? 'image_only' : 'overlay'
  );
  const [bannerFile, setBannerFile] = useState(null);
  const [bannerPreview, setBannerPreview] = useState('');
  const [bannerBusy, setBannerBusy] = useState(false);

  useEffect(() => {
    setBannerUrl(initialBannerUrl || '');
    const modeVal = initialBannerMode === 'image_only' ? 'image_only' : 'overlay';
    setBannerMode(modeVal);
    setSavedBannerMode(modeVal);
  }, [initialBannerUrl, initialBannerMode]);

  useEffect(() => {
    return () => {
      if (bannerPreview) URL.revokeObjectURL(bannerPreview);
    };
  }, [bannerPreview]);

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
    setBannerFile(file);
    setBannerPreview(URL.createObjectURL(file));
    e.target.value = '';
  };

  const clearPendingBannerFile = () => {
    setBannerPreview('');
    setBannerFile(null);
  };

  const handleUploadBanner = async () => {
    if (bannerBusy) return;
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
      const nextUrl = res?.home_banner_url || '';
      setBannerUrl(nextUrl);
      const nextMode = res?.home_banner_mode === 'image_only' ? 'image_only' : 'overlay';
      setBannerMode(nextMode);
      setSavedBannerMode(nextMode);
      onBannerSaved?.({ home_banner_url: nextUrl, home_banner_mode: nextMode });
      clearPendingBannerFile();
      toast.success(res?.message || 'Đã cập nhật banner trang chủ sinh viên thành công.');
    } catch (err) {
      toast.error(err.message || 'Không thể tải ảnh banner trang chủ lên máy chủ.');
    } finally {
      setBannerBusy(false);
    }
  };

  const handleSaveBannerMode = async () => {
    if (bannerBusy) return;
    setBannerBusy(true);
    try {
      const res = await KmaApi.patch('/admin/system-config/home-banner', { mode: bannerMode });
      const nextMode = res?.home_banner_mode === 'image_only' ? 'image_only' : 'overlay';
      setBannerMode(nextMode);
      setSavedBannerMode(nextMode);
      onBannerSaved?.({ home_banner_mode: nextMode });
      toast.success(res?.message || 'Đã lưu chế độ hiển thị banner trang chủ.');
    } catch (err) {
      toast.error(err.message || 'Không thể cập nhật chế độ hiển thị banner.');
    } finally {
      setBannerBusy(false);
    }
  };

  const handleResetDefaultBanner = async () => {
    if (bannerBusy) return;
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
      onBannerSaved?.({ home_banner_url: '', home_banner_mode: 'overlay' });
      clearPendingBannerFile();
      toast.success(res?.message || 'Đã khôi phục banner mặc định.');
    } catch (err) {
      toast.error(err.message || 'Không thể khôi phục banner mặc định.');
    } finally {
      setBannerBusy(false);
    }
  };

  const effectiveBannerSrc = bannerPreview || bannerUrl;

  return (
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
                  <div style={{ fontSize: 12, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.04em', color: 'rgba(255,255,255,0.82)', marginBottom: 4 }}>
                    Học viện Kỹ thuật Mật mã
                  </div>
                  <div style={{ fontSize: 22, fontWeight: 700, lineHeight: 1.25, marginBottom: 6 }}>
                    Sự kiện &amp; Điểm danh sinh viên
                  </div>
                  <div style={{ fontSize: 13, color: 'rgba(255,255,255,0.86)', lineHeight: 1.55, marginBottom: 14 }}>
                    Đăng ký tham gia hoạt động, điểm danh tại hội trường và theo dõi điểm rèn luyện theo học kỳ.
                  </div>
                  <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                    <span
                      className="btn btn-sm"
                      style={{
                        pointerEvents: 'none',
                        background: '#ffffff',
                        color: 'var(--color-primary)',
                        borderColor: '#ffffff',
                      }}
                    >
                      Vào điểm danh
                    </span>
                    <span
                      className="btn btn-sm"
                      style={{
                        pointerEvents: 'none',
                        background: 'rgba(255,255,255,0.1)',
                        color: '#ffffff',
                        borderColor: 'rgba(255,255,255,0.45)',
                      }}
                    >
                      Sự kiện của tôi
                    </span>
                  </div>
                </div>
              </div>
            )
          ) : (
            <div
              style={{
                position: 'relative',
                borderRadius: 'var(--radius-lg)',
                padding: '28px 32px',
                background: 'linear-gradient(130deg, #6E1115 0%, #9B1B1E 100%)',
                border: '1px solid #6E1115',
                color: '#ffffff',
                overflow: 'hidden',
              }}
            >
              <div style={{ position: 'relative', zIndex: 2, maxWidth: 560 }}>
                <div style={{ fontSize: 12, fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.06em', color: 'rgba(255,255,255,0.78)', marginBottom: 4 }}>
                  Học viện Kỹ thuật Mật mã
                </div>
                <div style={{ fontSize: 22, fontWeight: 700, lineHeight: 1.25, color: '#ffffff', marginBottom: 6 }}>
                  Sự kiện &amp; Điểm danh sinh viên
                </div>
                <div style={{ fontSize: 13, color: 'rgba(255,255,255,0.86)', lineHeight: 1.55, marginBottom: 16 }}>
                  Đăng ký tham gia hoạt động, điểm danh tại hội trường và theo dõi điểm rèn luyện theo học kỳ.
                </div>
                <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                  <span
                    className="btn btn-sm"
                    style={{
                      pointerEvents: 'none',
                      background: '#ffffff',
                      color: 'var(--color-primary)',
                      borderColor: '#ffffff',
                    }}
                  >
                    Vào điểm danh
                  </span>
                  <span
                    className="btn btn-sm"
                    style={{
                      pointerEvents: 'none',
                      background: 'rgba(255,255,255,0.1)',
                      color: '#ffffff',
                      borderColor: 'rgba(255,255,255,0.45)',
                    }}
                  >
                    Sự kiện của tôi
                  </span>
                </div>
              </div>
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
  );
}
