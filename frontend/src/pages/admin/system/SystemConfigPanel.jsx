import { useState, useEffect } from 'react';
import { KmaApi } from '../../../core/api.js';
import { describeSemesterMonths } from '../../../core/dataStore.js';
import { useFeedback } from '../../../context/FeedbackContext.jsx';
import LoadErrorState from '../../../components/LoadErrorState.jsx';

const MONTH_OPTIONS = Array.from({ length: 12 }, (_, idx) => idx + 1);

const CONFIG_RULES = [
  { key: 'face_threshold_percent', label: 'Ngưỡng trùng khớp khuôn mặt', min: 0, max: 100, unit: '%' },
  { key: 'default_radius', label: 'Bán kính GPS mặc định', min: 20, max: 500, unit: 'm' },
  { key: 'max_gps_acc', label: 'Sai số GPS tối đa cho phép', min: 10, max: 500, unit: 'm' },
  { key: 'checkin_window_before', label: 'Mở Check-in trước giờ bắt đầu', min: 5, max: 180, unit: 'phút' },
  { key: 'checkin_window_after', label: 'Đóng Check-in sau giờ bắt đầu', min: 5, max: 180, unit: 'phút' },
  { key: 'checkout_window_before', label: 'Mở Check-out trước giờ kết thúc', min: 5, max: 180, unit: 'phút' },
  { key: 'checkout_window_after', label: 'Đóng Check-out sau giờ kết thúc', min: 5, max: 180, unit: 'phút' },
  { key: 'makeup_hours_after_end', label: 'Hạn nộp đơn điểm danh bù sau khi kết thúc', min: 1, max: 168, unit: 'giờ' },
];

export default function SystemConfigPanel({ config, loading, loaded, onRetryLoad, onConfigSaved }) {
  const { toast, confirm } = useFeedback();

  const [faceThreshold, setFaceThreshold] = useState(55);
  const [defaultRadius, setDefaultRadius] = useState('50');
  const [maxGpsAcc, setMaxGpsAcc] = useState('100');
  const [checkinBefore, setCheckinBefore] = useState('30');
  const [checkinAfter, setCheckinAfter] = useState('30');
  const [checkoutBefore, setCheckoutBefore] = useState('30');
  const [checkoutAfter, setCheckoutAfter] = useState('30');
  const [makeupHours, setMakeupHours] = useState('24');
  const [hk1StartMonth, setHk1StartMonth] = useState('8');
  const [hk1EndMonth, setHk1EndMonth] = useState('12');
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
    setHk1StartMonth(String(config.hk1_start_month ?? 8));
    setHk1EndMonth(String(config.hk1_end_month ?? 12));
  }, [config]);

  const parsedHk1Start = parseInt(hk1StartMonth, 10);
  const parsedHk1End = parseInt(hk1EndMonth, 10);
  const isHk1FullYear =
    Number.isFinite(parsedHk1Start) &&
    Number.isFinite(parsedHk1End) &&
    (parsedHk1End % 12) + 1 === parsedHk1Start;
  const semesterPreview = !isHk1FullYear
    ? describeSemesterMonths(parsedHk1Start, parsedHk1End)
    : null;

  const handleSaveConfig = async (e) => {
    e.preventDefault();
    if (saving) return;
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
      hk1_start_month: parsedHk1Start,
      hk1_end_month: parsedHk1End,
    };

    for (const rule of CONFIG_RULES) {
      const val = payload[rule.key];
      if (!Number.isFinite(val) || val < rule.min || val > rule.max) {
        toast.error(`${rule.label} phải nằm trong khoảng ${rule.min} đến ${rule.max} ${rule.unit}.`);
        return;
      }
    }

    if (
      !Number.isFinite(payload.hk1_start_month) ||
      payload.hk1_start_month < 1 ||
      payload.hk1_start_month > 12 ||
      !Number.isFinite(payload.hk1_end_month) ||
      payload.hk1_end_month < 1 ||
      payload.hk1_end_month > 12
    ) {
      toast.error('Tháng bắt đầu và kết thúc Học kỳ 1 phải nằm trong khoảng từ 1 đến 12.');
      return;
    }

    if ((payload.hk1_end_month % 12) + 1 === payload.hk1_start_month) {
      toast.error('Học kỳ 1 không được bao phủ cả 12 tháng — vui lòng chừa ít nhất 1 tháng cho Học kỳ 2.');
      return;
    }

    if (payload.face_threshold_percent < 35 || payload.face_threshold_percent > 75) {
      const thresholdWarnMsg =
        payload.face_threshold_percent < 35
          ? `Bạn đang đặt ngưỡng trùng khớp khuôn mặt ở mức rất thấp (${payload.face_threshold_percent}%). Mức dưới 35% có nguy cơ cao cho phép người khác điểm danh hộ. Bạn có chắc chắn muốn lưu cấu hình này không?`
          : `Bạn đang đặt ngưỡng trùng khớp khuôn mặt ở mức rất cao (${payload.face_threshold_percent}%). Với chuẩn ArcFace, mức trên 75% có thể khiến nhiều sinh viên bị từ chối nhận diện khi đổi góc/ánh sáng. Bạn có chắc chắn muốn lưu cấu hình này không?`;
      const proceed = await confirm({
        title: 'Cảnh báo ngưỡng nhận diện khuôn mặt',
        message: thresholdWarnMsg,
        confirmText: `Vẫn lưu (${payload.face_threshold_percent}%)`,
        cancelText: 'Quay lại chỉnh',
        danger: payload.face_threshold_percent < 35,
      });
      if (!proceed) return;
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
            1. Cấu hình xác thực khuôn mặt, GPS, khung giờ &amp; học kỳ
          </h3>
          <button
            type="submit"
            className="btn btn-primary btn-sm"
            disabled={saving || loading || !loaded || isHk1FullYear}
          >
            {saving ? 'Đang lưu...' : 'Lưu cấu hình'}
          </button>
        </div>
        <div className="card-body">
          {loading ? (
            <p style={{ color: 'var(--color-text-muted)', fontSize: 14, margin: 0 }}>
              Đang tải cấu hình hệ thống...
            </p>
          ) : !loaded ? (
            <LoadErrorState
              variant="notice"
              title="Không thể tải cấu hình hệ thống hiện tại"
              message="Nút lưu đã được khóa an toàn để tránh ghi đè các tham số GPS và thời gian điểm danh hiện có."
              onRetry={onRetryLoad}
              retryLabel="Thử tải lại"
              style={{ margin: 0, background: 'var(--color-error-bg)' }}
            />
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 20 }}>
              {/* Face threshold */}
              <div className="form-group" style={{ maxWidth: 540, marginBottom: 0 }}>
                <label className="form-label" htmlFor="faceThresholdInput">
                  Ngưỡng trùng khớp tối thiểu ({faceThreshold}%)
                </label>
                <div style={{ display: 'flex', alignItems: 'center', gap: 12 }}>
                  <input
                    id="faceThresholdInput"
                    type="range"
                    min={0}
                    max={100}
                    step={1}
                    value={faceThreshold}
                    onChange={(e) => setFaceThreshold(Number(e.target.value))}
                    style={{ flex: 1, accentColor: 'var(--color-primary)' }}
                  />
                  <span className="badge badge-primary" style={{ minWidth: 56, justifyContent: 'center' }}>
                    {faceThreshold}%
                  </span>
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

              {/* Semester schedule */}
              <div style={{ borderTop: '1px solid var(--color-border)', paddingTop: 16 }}>
                <div style={{ fontWeight: 700, fontSize: 14, color: 'var(--color-text-primary)', marginBottom: 12 }}>
                  Mốc thời gian Học kỳ (Tổng hợp &amp; xuất ĐRL theo kỳ)
                </div>
                <div className="grid grid-cols-2 gap-4" style={{ maxWidth: 560 }}>
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label" htmlFor="cfgHk1StartMonth">
                      Học kỳ 1 bắt đầu từ
                    </label>
                    <select
                      id="cfgHk1StartMonth"
                      className="form-select"
                      value={hk1StartMonth}
                      onChange={(e) => setHk1StartMonth(e.target.value)}
                    >
                      {MONTH_OPTIONS.map((m) => (
                        <option key={m} value={String(m)}>
                          Tháng {m}
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="form-group" style={{ marginBottom: 0 }}>
                    <label className="form-label" htmlFor="cfgHk1EndMonth">
                      Học kỳ 1 kết thúc hết
                    </label>
                    <select
                      id="cfgHk1EndMonth"
                      className="form-select"
                      value={hk1EndMonth}
                      onChange={(e) => setHk1EndMonth(e.target.value)}
                    >
                      {MONTH_OPTIONS.map((m) => (
                        <option key={m} value={String(m)}>
                          Tháng {m}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
                {isHk1FullYear ? (
                  <div
                    className="form-hint"
                    style={{ color: 'var(--color-error)', fontWeight: 600, marginTop: 10 }}
                  >
                    Học kỳ 1 đang bao phủ cả 12 tháng. Vui lòng chừa ít nhất 1 tháng cho Học kỳ 2.
                  </div>
                ) : (
                  <div
                    style={{
                      display: 'flex',
                      flexWrap: 'wrap',
                      alignItems: 'center',
                      gap: 8,
                      marginTop: 12,
                      fontSize: 13,
                    }}
                  >
                    <span className="badge badge-primary">
                      HK1: {semesterPreview?.hk1Label}
                    </span>
                    <span className="badge badge-neutral">
                      HK2 (tự động): {semesterPreview?.hk2Label}
                    </span>
                  </div>
                )}
                <div className="form-hint" style={{ marginTop: 6 }}>
                  Mặc định HK1 từ Tháng 8 – Tháng 12, HK2 từ Tháng 1 – Tháng 7. Hỗ trợ cả HK1 vắt sang đầu năm sau (ví dụ Tháng 9 – Tháng 1).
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
