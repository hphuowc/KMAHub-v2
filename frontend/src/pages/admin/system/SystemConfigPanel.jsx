import { useState, useEffect } from 'react';
import { KmaApi } from '../../../core/api.js';
import { useFeedback } from '../../../context/FeedbackContext.jsx';

const CONFIG_RULES = [
  { key: 'face_threshold_percent', label: 'Ngưỡng trùng khớp khuôn mặt', min: 50, max: 60, unit: '%' },
  { key: 'default_radius', label: 'Bán kính GPS mặc định', min: 20, max: 500, unit: 'm' },
  { key: 'max_gps_acc', label: 'Sai số GPS tối đa cho phép', min: 10, max: 500, unit: 'm' },
  { key: 'checkin_window_before', label: 'Mở Check-in trước giờ bắt đầu', min: 5, max: 180, unit: 'phút' },
  { key: 'checkin_window_after', label: 'Đóng Check-in sau giờ bắt đầu', min: 5, max: 180, unit: 'phút' },
  { key: 'checkout_window_before', label: 'Mở Check-out trước giờ kết thúc', min: 5, max: 180, unit: 'phút' },
  { key: 'checkout_window_after', label: 'Đóng Check-out sau giờ kết thúc', min: 5, max: 180, unit: 'phút' },
  { key: 'makeup_hours_after_end', label: 'Hạn nộp đơn điểm danh bù sau khi kết thúc', min: 1, max: 168, unit: 'giờ' },
];

export default function SystemConfigPanel({ config, loading, loaded, onRetryLoad, onConfigSaved }) {
  const { toast } = useFeedback();

  const [faceThreshold, setFaceThreshold] = useState(55);
  const [defaultRadius, setDefaultRadius] = useState('50');
  const [maxGpsAcc, setMaxGpsAcc] = useState('100');
  const [checkinBefore, setCheckinBefore] = useState('30');
  const [checkinAfter, setCheckinAfter] = useState('30');
  const [checkoutBefore, setCheckoutBefore] = useState('30');
  const [checkoutAfter, setCheckoutAfter] = useState('30');
  const [makeupHours, setMakeupHours] = useState('24');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!config) return;
    if (config.face_threshold_percent !== undefined) {
      setFaceThreshold(Number(config.face_threshold_percent));
    }
    setDefaultRadius(String(config.default_radius ?? 50));
    setMaxGpsAcc(String(config.max_gps_acc ?? 100));
    setCheckinBefore(String(config.checkin_window_before ?? 30));
    setCheckinAfter(String(config.checkin_window_after ?? config.checkin_window_before ?? 30));
    setCheckoutBefore(String(config.checkout_window_before ?? 30));
    setCheckoutAfter(String(config.checkout_window_after ?? config.checkout_window_before ?? 30));
    setMakeupHours(String(config.makeup_hours_after_end ?? 24));
  }, [config]);

  const handleSaveConfig = async (e) => {
    e.preventDefault();
    if (!loaded) {
      toast.error('Chưa tải được cấu hình hiện tại. Vui lòng tải lại trước khi lưu.');
      return;
    }

    const payload = {
      face_threshold_percent: Number(faceThreshold),
      default_radius: parseInt(defaultRadius, 10),
      max_gps_acc: parseInt(maxGpsAcc, 10),
      checkin_window_before: parseInt(checkinBefore, 10),
      checkin_window_after: parseInt(checkinAfter, 10),
      checkout_window_before: parseInt(checkoutBefore, 10),
      checkout_window_after: parseInt(checkoutAfter, 10),
      makeup_hours_after_end: parseInt(makeupHours, 10),
    };

    for (const rule of CONFIG_RULES) {
      const val = payload[rule.key];
      if (!Number.isFinite(val) || val < rule.min || val > rule.max) {
        toast.error(`${rule.label} phải nằm trong khoảng ${rule.min} đến ${rule.max} ${rule.unit}.`);
        return;
      }
    }

    setSaving(true);
    try {
      const res = await KmaApi.put('/admin/system-config', payload);
      toast.success(res?.message || 'Đã lưu cấu hình xác thực, GPS và khung giờ điểm danh thành công!');
      if (onConfigSaved) {
        onConfigSaved(payload);
      }
    } catch (err) {
      toast.error(err.message || 'Không thể lưu cấu hình hệ thống.');
    } finally {
      setSaving(false);
    }
  };

  return (
    <form onSubmit={handleSaveConfig} style={{ marginBottom: 24 }}>
      <div className="card">
        <div className="card-header">
          <h3 style={{ fontSize: 16, margin: 0, color: 'var(--color-primary)' }}>
            1. Cấu hình xác thực khuôn mặt, GPS &amp; Khung giờ điểm danh
          </h3>
          <button type="submit" className="btn btn-primary btn-sm" disabled={saving || loading || !loaded}>
            {saving ? 'Đang lưu...' : 'Lưu cấu hình'}
          </button>
        </div>
        <div className="card-body">
          {loading ? (
            <p style={{ color: 'var(--color-text-muted)', fontSize: 14, margin: 0 }}>
              Đang tải cấu hình hệ thống...
            </p>
          ) : !loaded ? (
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
                  Nút lưu đã được khóa an toàn để tránh ghi đè các tham số GPS và thời gian điểm danh hiện có.
                </p>
              </div>
              <button type="button" className="btn btn-outline btn-sm" onClick={onRetryLoad}>
                Thử tải lại
              </button>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
              {/* Face threshold */}
              <div className="form-group" style={{ maxWidth: 540, marginBottom: 0 }}>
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
                  Mặc định 55%. Ngưỡng cao hơn yêu cầu độ trùng khớp khuôn mặt chặt hơn khi sinh viên điểm danh.
                </div>
              </div>

              {/* GPS Settings */}
              <div style={{ borderTop: '1px solid var(--color-border)', paddingTop: 16 }}>
                <div style={{ fontWeight: 700, fontSize: 14, color: 'var(--color-text-primary)', marginBottom: 12 }}>
                  Định vị GPS điểm danh
                </div>
                <div className="grid grid-cols-2 gap-4">
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label" htmlFor="cfgDefaultRadius">
                      Bán kính GPS mặc định (mét, 20–500)
                    </label>
                    <input
                      id="cfgDefaultRadius"
                      type="number"
                      min={20}
                      max={500}
                      className="form-input"
                      value={defaultRadius}
                      onChange={(e) => setDefaultRadius(e.target.value)}
                      required
                    />
                    <div className="form-hint">
                      Áp dụng mặc định cho sự kiện mới nếu không cấu hình riêng.
                    </div>
                  </div>
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label" htmlFor="cfgMaxGpsAcc">
                      Sai số GPS tối đa cho phép (mét, 10–500)
                    </label>
                    <input
                      id="cfgMaxGpsAcc"
                      type="number"
                      min={10}
                      max={500}
                      className="form-input"
                      value={maxGpsAcc}
                      onChange={(e) => setMaxGpsAcc(e.target.value)}
                      required
                    />
                    <div className="form-hint">
                      Thiết bị có độ lệch GPS vượt ngưỡng này sẽ bị cảnh báo hoặc chuyển chờ duyệt.
                    </div>
                  </div>
                </div>
              </div>

              {/* Check-in & Check-out Time Windows */}
              <div style={{ borderTop: '1px solid var(--color-border)', paddingTop: 16 }}>
                <div style={{ fontWeight: 700, fontSize: 14, color: 'var(--color-text-primary)', marginBottom: 12 }}>
                  Khung giờ Check-in &amp; Check-out tự động
                </div>
                <div className="grid grid-cols-2 gap-4">
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label" htmlFor="cfgCheckinBefore">
                      Mở Check-in trước giờ bắt đầu (phút, 5–180)
                    </label>
                    <input
                      id="cfgCheckinBefore"
                      type="number"
                      min={5}
                      max={180}
                      className="form-input"
                      value={checkinBefore}
                      onChange={(e) => setCheckinBefore(e.target.value)}
                      required
                    />
                  </div>
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label" htmlFor="cfgCheckinAfter">
                      Đóng Check-in sau giờ bắt đầu (phút, 5–180)
                    </label>
                    <input
                      id="cfgCheckinAfter"
                      type="number"
                      min={5}
                      max={180}
                      className="form-input"
                      value={checkinAfter}
                      onChange={(e) => setCheckinAfter(e.target.value)}
                      required
                    />
                  </div>
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label" htmlFor="cfgCheckoutBefore">
                      Mở Check-out trước giờ kết thúc (phút, 5–180)
                    </label>
                    <input
                      id="cfgCheckoutBefore"
                      type="number"
                      min={5}
                      max={180}
                      className="form-input"
                      value={checkoutBefore}
                      onChange={(e) => setCheckoutBefore(e.target.value)}
                      required
                    />
                  </div>
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label" htmlFor="cfgCheckoutAfter">
                      Đóng Check-out sau giờ kết thúc (phút, 5–180)
                    </label>
                    <input
                      id="cfgCheckoutAfter"
                      type="number"
                      min={5}
                      max={180}
                      className="form-input"
                      value={checkoutAfter}
                      onChange={(e) => setCheckoutAfter(e.target.value)}
                      required
                    />
                  </div>
                </div>
              </div>

              {/* Makeup deadline */}
              <div style={{ borderTop: '1px solid var(--color-border)', paddingTop: 16 }}>
                <div style={{ fontWeight: 700, fontSize: 14, color: 'var(--color-text-primary)', marginBottom: 12 }}>
                  Thời hạn nộp đơn điểm danh bù
                </div>
                <div className="form-group" style={{ maxWidth: 360, marginBottom: 0 }}>
                  <label className="form-label" htmlFor="cfgMakeupHours">
                    Hạn nộp đơn điểm danh bù sau khi kết thúc (giờ, 1–168)
                  </label>
                  <input
                    id="cfgMakeupHours"
                    type="number"
                    min={1}
                    max={168}
                    className="form-input"
                    value={makeupHours}
                    onChange={(e) => setMakeupHours(e.target.value)}
                    required
                  />
                  <div className="form-hint">
                    Sau khoảng thời gian này kể từ lúc sự kiện kết thúc, cổng gửi đơn điểm danh bù tự động đóng.
                  </div>
                </div>
              </div>

              <details className="kma-tech-details" style={{ marginTop: 0 }}>
                <summary>Thông số kỹ thuật mô hình nhận diện</summary>
                <div className="kma-tech-details-body">
                  <div>
                    <div className="kma-tech-details-label">Mô hình nhận diện &amp; chống giả mạo</div>
                    <div>InsightFace ONNX — SCRFD 500M + ArcFace 512-D + MiniFASNetV2</div>
                  </div>
                  <div>
                    <div className="kma-tech-details-label">Chế độ đối chiếu dữ liệu khuôn mặt</div>
                    <div>Đối chiếu 1:1 theo MSSV | Quản trị viên quản lý ảnh gốc</div>
                  </div>
                  <div>
                    <div className="kma-tech-details-label">Độ phân giải khuôn mặt tối thiểu</div>
                    <div>150 × 150 px (chuẩn cố định trên máy chủ)</div>
                  </div>
                </div>
              </details>
            </div>
          )}
        </div>
      </div>
    </form>
  );
}
