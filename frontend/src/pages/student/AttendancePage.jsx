import { useState, useEffect, useRef, useCallback } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { Html5Qrcode } from 'html5-qrcode';
import { KmaTimeRules } from '../../core/config.js';
import { KmaApi } from '../../core/api.js';
import { haversineMeters, formatDateTimeVN } from '../../core/dataStore.js';
import { useAuth } from '../../context/AuthContext.jsx';
import { useNotifications } from '../../context/NotificationContext.jsx';
import { useFeedback } from '../../context/FeedbackContext.jsx';

const IN_APP_BROWSER_RE = /(zalo|fban|fbav|fb_iab|messenger|instagram|bytedance|tiktok|line\/)/i;

function detectInAppBrowser() {
  if (typeof navigator === 'undefined') return '';
  const ua = navigator.userAgent || '';
  const m = ua.match(IN_APP_BROWSER_RE);
  return m ? m[0] : '';
}

function phaseLabelVN(phase) {
  if (phase === 'CHECKIN') return 'Check-in';
  if (phase === 'MIDCHECK') return 'Điểm danh giữa giờ';
  if (phase === 'CHECKOUT') return 'Check-out';
  return 'Ngoài giờ điểm danh';
}

async function captureCompressedFrame(videoEl, maxDim = 480, quality = 0.82) {
  if (!videoEl || !videoEl.videoWidth || !videoEl.videoHeight) return null;
  const vw = videoEl.videoWidth;
  const vh = videoEl.videoHeight;
  const scale = Math.min(1, maxDim / Math.max(vw, vh));
  const w = Math.max(160, Math.round(vw * scale));
  const h = Math.max(160, Math.round(vh * scale));
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(videoEl, 0, 0, w, h);
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', quality));
}

export default function AttendancePage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const initialEventIdRef = useRef(searchParams.get('event_id') || '');
  const gpsReqSeqRef = useRef(0);
  const { user, refreshProfile } = useAuth();
  const { refreshNotifications } = useNotifications();
  const { toast } = useFeedback();

  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const qrScannerRef = useRef(null);

  const [inAppBrowser] = useState(() => detectInAppBrowser());
  const [events, setEvents] = useState([]);
  const [runtimeCfg, setRuntimeCfg] = useState(null);
  const [loading, setLoading] = useState(true);
  const [currentAttEventId, setCurrentAttEventId] = useState(initialEventIdRef.current);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // GPS state
  const [gpsState, setGpsState] = useState({
    status: 'idle',
    lat: null,
    lng: null,
    accuracy: null,
    distance: null,
    message: 'Đang lấy tọa độ GPS từ trình duyệt...',
  });

  // Step 1: Kiosk QR & Session Nonce state
  const [qrScanning, setQrScanning] = useState(false);
  const [qrError, setQrError] = useState('');
  const [manualQrInput, setManualQrInput] = useState('');
  const [startingSession, setStartingSession] = useState(false);
  const [session, setSession] = useState(null); // { session_nonce, check_type, direction, direction_label, expiresAtMs, ... }
  const [sessionRemainingSec, setSessionRemainingSec] = useState(0);

  // Step 2: Zero-WASM Guided 2-Frame Face Capture state
  const [cameraState, setCameraState] = useState({ active: false, error: '' });
  const [frame1, setFrame1] = useState(null); // { blob, previewUrl }
  const [frame2, setFrame2] = useState(null); // { blob, previewUrl }
  const [attemptNumber, setAttemptNumber] = useState(1);
  const [verifying, setVerifying] = useState(false);
  const [doneState, setDoneState] = useState(null); // { kind: 'VALID' | 'REVIEW' | 'RETRY', title, desc }

  const stopCamera = useCallback(() => {
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    setCameraState((prev) => ({ ...prev, active: false }));
  }, []);

  const stopQrScanner = useCallback(async () => {
    if (qrScannerRef.current) {
      try {
        if (qrScannerRef.current.isScanning) {
          await qrScannerRef.current.stop();
        }
        await qrScannerRef.current.clear();
      } catch {
        // ignore cleanup race
      }
      qrScannerRef.current = null;
    }
    setQrScanning(false);
  }, []);

  const clearCapturedFrames = useCallback(() => {
    setFrame1((prev) => {
      if (prev?.previewUrl) URL.revokeObjectURL(prev.previewUrl);
      return null;
    });
    setFrame2((prev) => {
      if (prev?.previewUrl) URL.revokeObjectURL(prev.previewUrl);
      return null;
    });
  }, []);

  const loadAttendanceContext = useCallback(async () => {
    setLoading(true);
    try {
      const [evRes, cfgRes] = await Promise.all([
        KmaApi.get('/events?registered_only=true'),
        KmaApi.get('/attendance/window-config').catch(() => null),
      ]);
      const list = Array.isArray(evRes) ? evRes : [];
      setEvents(list);
      if (cfgRes) setRuntimeCfg(cfgRes);

      const reqId = initialEventIdRef.current;
      if (reqId && list.some((e) => e.id === reqId)) {
        setCurrentAttEventId(reqId);
      } else {
        const ongoing = list.find((e) => e.status === 'ongoing');
        setCurrentAttEventId(ongoing?.id || list[0]?.id || '');
      }
    } catch (err) {
      toast.error(err.message || 'Không thể tải danh sách sự kiện điểm danh.');
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    document.title = 'Điểm danh sự kiện — KMA Hub';
    loadAttendanceContext();
    refreshProfile();
    const id = setInterval(() => setNowMs(Date.now()), 5000);
    return () => {
      clearInterval(id);
      stopCamera();
      stopQrScanner();
    };
  }, [loadAttendanceContext, refreshProfile, stopCamera, stopQrScanner]);

  // Countdown timer for active 25s session nonce
  useEffect(() => {
    if (!session?.expiresAtMs) {
      setSessionRemainingSec(0);
      return undefined;
    }
    const tick = () => {
      const rem = Math.max(0, Math.ceil((session.expiresAtMs - Date.now()) / 1000));
      setSessionRemainingSec(rem);
      if (rem === 0) {
        setSession(null);
        clearCapturedFrames();
        toast.warning('Phiên xác thực 25 giây đã hết hạn. Vui lòng quét lại mã QR hoặc bắt đầu phiên mới.');
      }
    };
    tick();
    const t = setInterval(tick, 500);
    return () => clearInterval(t);
  }, [session, clearCapturedFrames, toast]);

  const ev = events.find((e) => e.id === currentAttEventId) || events[0] || null;
  const isKioskMode = (ev?.attendance_mode || 'kiosk_qr') === 'kiosk_qr';
  const effectiveRadius = ev
    ? isKioskMode
      ? Math.max(Number(ev.radius_meters || 50), Number(runtimeCfg?.kiosk_campus_gps_radius_meters || 150))
      : Number(ev.radius_meters || 50)
    : 50;

  const requestGps = useCallback(() => {
    if (!ev) return;
    const reqSeq = ++gpsReqSeqRef.current;
    if (!navigator.geolocation) {
      setGpsState({
        status: 'error',
        lat: null,
        lng: null,
        accuracy: null,
        distance: null,
        message: 'Trình duyệt không hỗ trợ định vị GPS.',
      });
      return;
    }
    setGpsState({
      status: 'loading',
      lat: null,
      lng: null,
      accuracy: null,
      distance: null,
      message: 'Đang xác định vị trí GPS của bạn...',
    });
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        if (gpsReqSeqRef.current !== reqSeq) return;
        const lat = pos.coords.latitude;
        const lng = pos.coords.longitude;
        const accuracy = Math.round(pos.coords.accuracy || 0);
        const distance = haversineMeters(lat, lng, Number(ev.latitude), Number(ev.longitude));
        setGpsState({
          status: 'ready',
          lat,
          lng,
          accuracy,
          distance,
          message:
            distance <= effectiveRadius
              ? `Vị trí hợp lệ — cách tâm sự kiện ${distance}m (bán kính ${effectiveRadius}m, sai số ±${accuracy}m)`
              : `Ngoài vùng điểm danh — cách tâm ${distance}m / ${effectiveRadius}m (sai số ±${accuracy}m)`,
        });
      },
      (err) => {
        if (gpsReqSeqRef.current !== reqSeq) return;
        setGpsState({
          status: 'error',
          lat: null,
          lng: null,
          accuracy: null,
          distance: null,
          message: `Không lấy được GPS (${err.message || 'bị từ chối quyền'}). Hãy bật quyền Vị trí trên trình duyệt.`,
        });
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 15000 }
    );
  }, [ev, effectiveRadius]);

  useEffect(() => {
    if (ev) requestGps();
  }, [ev, requestGps]);

  const enableSimulatedCampusGps = () => {
    if (!ev) return;
    const lat = Number(ev.latitude) + 0.00005;
    const lng = Number(ev.longitude) - 0.00004;
    const distance = haversineMeters(lat, lng, Number(ev.latitude), Number(ev.longitude));
    setGpsState({
      status: 'simulated',
      lat,
      lng,
      accuracy: 8,
      distance,
      message: `Chế độ thử nghiệm khuôn viên KMA (DEV) — cách tâm ${distance}m / ${effectiveRadius}m`,
    });
    toast.info('Đã kích hoạt tọa độ thử nghiệm trong khuôn viên KMA (DEV).');
  };

  const startCamera = useCallback(async () => {
    setCameraState({ active: false, error: '' });
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setCameraState({
        active: false,
        error: 'Trình duyệt không hỗ trợ truy cập camera (cần HTTPS hoặc localhost).',
      });
      return;
    }
    try {
      stopCamera();
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 } },
        audio: false,
      });
      streamRef.current = stream;
      setCameraState({ active: true, error: '' });
      setTimeout(() => {
        if (videoRef.current) videoRef.current.srcObject = stream;
      }, 60);
    } catch (err) {
      setCameraState({
        active: false,
        error: `Không mở được camera trước (${err.message || 'bị từ chối quyền'}). Vui lòng cấp quyền Camera.`,
      });
    }
  }, [stopCamera]);

  const beginAttendanceSession = useCallback(
    async (qrPayload = null) => {
      if (!ev) return;
      const curWin = KmaTimeRules.evaluateAttendanceWindow(ev, Date.now(), runtimeCfg);
      if (curWin.activePhase === 'CLOSED') {
        toast.warning('Hiện đang ngoài khung thời gian mở điểm danh của sự kiện.');
        return;
      }
      setStartingSession(true);
      setQrError('');
      try {
        const res = await KmaApi.post('/attendance/session', {
          event_id: ev.id,
          check_type: curWin.activePhase,
          qr_payload: qrPayload,
        });
        await stopQrScanner();
        clearCapturedFrames();
        setAttemptNumber(1);
        setDoneState(null);
        setSession({
          ...res,
          expiresAtMs: Date.now() + (res.ttl_seconds || 25) * 1000,
        });
        toast.success(
          res.qr_verified
            ? `Đã xác nhận mã QR hội trường! Bạn có ${res.ttl_seconds || 25} giây để hoàn tất chụp khuôn mặt.`
            : `Đã mở phiên xác thực khuôn mặt (${res.ttl_seconds || 25} giây).`
        );
        // iOS Safari & Android safe camera switch delay (250ms after releasing rear QR camera)
        setTimeout(() => {
          startCamera();
        }, 260);
      } catch (err) {
        const msg = err.message || 'Không thể khởi tạo phiên điểm danh.';
        setQrError(msg);
        toast.error(msg);
      } finally {
        setStartingSession(false);
      }
    },
    [ev, runtimeCfg, stopQrScanner, clearCapturedFrames, startCamera, toast]
  );

  const startQrScanner = async () => {
    if (!ev) return;
    setQrError('');
    stopCamera();
    await stopQrScanner();
    setQrScanning(true);

    setTimeout(async () => {
      try {
        const scanner = new Html5Qrcode('kma-qr-reader');
        qrScannerRef.current = scanner;
        await scanner.start(
          { facingMode: 'environment' },
          { fps: 10, qrbox: { width: 220, height: 220 } },
          async (decodedText) => {
            await stopQrScanner();
            await beginAttendanceSession(decodedText.trim());
          },
          () => {}
        );
      } catch (err) {
        setQrScanning(false);
        setQrError(
          `Không bật được camera sau để quét QR (${err?.message || 'kiểm tra quyền Camera'}). Bạn có thể nhập mã QR thủ công bên dưới.`
        );
      }
    }, 80);
  };

  const handleCaptureFrame1 = async () => {
    if (!cameraState.active || !videoRef.current) {
      toast.warning('Vui lòng bật camera trước khi chụp.');
      return;
    }
    const blob = await captureCompressedFrame(videoRef.current, 480, 0.82);
    if (!blob) {
      toast.error('Camera chưa sẵn sàng, hãy đợi 1 giây rồi bấm lại.');
      return;
    }
    setFrame1((prev) => {
      if (prev?.previewUrl) URL.revokeObjectURL(prev.previewUrl);
      return { blob, previewUrl: URL.createObjectURL(blob) };
    });
    setDoneState(null);
  };

  const handleCaptureFrame2AndVerify = async () => {
    if (!ev || !session) {
      toast.warning('Chưa có phiên xác thực hợp lệ. Vui lòng quét mã QR hoặc bắt đầu lại.');
      return;
    }
    if (!frame1?.blob) {
      toast.warning('Hãy hoàn tất Bước 1 (chụp chính diện) trước.');
      return;
    }
    if (gpsState.lat === null || gpsState.lng === null) {
      toast.warning('Chưa có tọa độ GPS. Hãy bấm "Làm mới GPS" trước khi gửi.');
      return;
    }
    if (!cameraState.active || !videoRef.current) {
      toast.warning('Camera đang tắt. Hãy bật lại camera để chụp Bước 2.');
      return;
    }

    const blob2 = await captureCompressedFrame(videoRef.current, 480, 0.82);
    if (!blob2) {
      toast.error('Không chụp được ảnh Bước 2, hãy thử lại.');
      return;
    }
    setFrame2((prev) => {
      if (prev?.previewUrl) URL.revokeObjectURL(prev.previewUrl);
      return { blob: blob2, previewUrl: URL.createObjectURL(blob2) };
    });

    setVerifying(true);
    try {
      const formData = new FormData();
      formData.append('event_id', ev.id);
      formData.append('check_type', session.check_type);
      formData.append('user_latitude', String(gpsState.lat));
      formData.append('user_longitude', String(gpsState.lng));
      if (gpsState.accuracy !== null && gpsState.accuracy !== undefined) {
        formData.append('gps_accuracy', String(gpsState.accuracy));
      }
      formData.append('session_nonce', session.session_nonce);
      formData.append('attempt_number', String(attemptNumber));
      formData.append('face_image', frame1.blob, 'frame1_frontal.jpg');
      formData.append('face_image_2', blob2, 'frame2_liveness.jpg');

      const res = await KmaApi.uploadForm('/attendance/verify', formData);
      const checkedTime = formatDateTimeVN(res.checked_at);

      if (res.action === 'RETRY') {
        const nextAttempt = Math.min(3, attemptNumber + 1);
        setAttemptNumber(nextAttempt);
        clearCapturedFrames();
        setDoneState({
          kind: 'RETRY',
          title: `Chưa đạt — Vui lòng thử chụp lại (Lần ${nextAttempt}/3)`,
          desc: res.message,
        });
        toast.warning(res.message);
        return;
      }

      stopCamera();
      setSession(null);

      if (res.is_valid) {
        setDoneState({
          kind: 'VALID',
          title: `✓ ${phaseLabelVN(res.check_type)} hợp lệ`,
          desc: `${res.message} • Lúc ${checkedTime} • GPS ${res.distance_meters}m/${res.radius_meters}m • Face AI ${res.face_match_percent}% • Liveness đạt${res.liveness_score != null ? ` (${res.liveness_score}%)` : ''}.`,
        });
        toast.success(res.message);
      } else {
        setDoneState({
          kind: 'REVIEW',
          title: 'Đã ghi nhận — Chờ BTC kiểm tra',
          desc: `${res.message} • Lúc ${checkedTime}.`,
        });
        toast.warning(res.message);
      }
      refreshNotifications();
    } catch (err) {
      toast.error(err.message || 'Điểm danh thất bại. Vui lòng thử lại.');
    } finally {
      setVerifying(false);
    }
  };

  if (loading) {
    return (
      <div style={{ maxWidth: 960, margin: '0 auto' }}>
        <div className="card">
          <div className="card-body" style={{ textAlign: 'center', padding: 40, color: 'var(--color-text-muted)' }}>
            Đang tải dữ liệu phiên điểm danh...
          </div>
        </div>
      </div>
    );
  }

  if (!ev) {
    return (
      <div style={{ maxWidth: 720, margin: '32px auto' }}>
        <div className="card">
          <div className="card-body" style={{ textAlign: 'center', padding: 40 }}>
            <h2 style={{ marginBottom: 8 }}>Chưa có sự kiện nào đã đăng ký</h2>
            <p style={{ color: 'var(--color-text-muted)', marginBottom: 20 }}>
              Bạn cần đăng ký tham gia sự kiện trước khi vào giao diện điểm danh.
            </p>
            <Link to="/student/home" className="btn btn-primary btn-sm">
              Khám phá &amp; Đăng ký sự kiện
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const win = KmaTimeRules.evaluateAttendanceWindow(ev, nowMs, runtimeCfg);
  const gpsValid =
    (gpsState.status === 'ready' || gpsState.status === 'simulated') &&
    gpsState.distance !== null &&
    gpsState.distance <= effectiveRadius;

  return (
    <div style={{ maxWidth: 960, margin: '0 auto' }}>
      {/* In-App Browser Blocker (Zalo / Facebook / Messenger) */}
      {inAppBrowser && (
        <div
          className="notice"
          style={{
            marginBottom: 20,
            borderLeftColor: 'var(--color-error)',
            background: '#fef2f2',
          }}
        >
          <div className="notice-title" style={{ color: 'var(--color-error)' }}>
            Cảnh báo trình duyệt tích hợp ({inAppBrowser}) — Không hỗ trợ Camera WebRTC ổn định
          </div>
          <p style={{ marginBottom: 10 }}>
            Trình duyệt trong Zalo / Messenger / Facebook thường chặn quyền Camera hoặc GPS. Vui lòng bấm biểu tượng{' '}
            <strong>⋮ / Chia sẻ → Mở bằng Safari (iPhone) hoặc Chrome (Android)</strong> để điểm danh nhanh chóng.
          </p>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={() => {
              navigator.clipboard?.writeText(window.location.href).catch(() => {});
              toast.info('Đã sao chép đường dẫn — hãy dán vào Safari hoặc Chrome.');
            }}
          >
            Sao chép link để mở bằng Chrome / Safari
          </button>
        </div>
      )}

      <div
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          marginBottom: 20,
          flexWrap: 'wrap',
          gap: 12,
        }}
      >
        <div>
          <h1 style={{ fontSize: 24, fontWeight: 800, color: 'var(--color-primary)', margin: 0 }}>
            Điểm danh sự kiện
          </h1>
        </div>

        <select
          className="form-select"
          style={{ maxWidth: 340 }}
          aria-label="Chọn sự kiện điểm danh"
          value={currentAttEventId}
          onChange={(e) => {
            const nextId = e.target.value;
            setCurrentAttEventId(nextId);
            setSearchParams({ event_id: nextId }, { replace: true });
            setSession(null);
            setQrError('');
            setManualQrInput('');
            setAttemptNumber(1);
            clearCapturedFrames();
            setDoneState(null);
            stopCamera();
            stopQrScanner();
          }}
        >
          {events.map((item) => (
            <option key={item.id} value={item.id}>
              {item.title}
            </option>
          ))}
        </select>
      </div>

      {/* Event summary */}
      <div className="attendance-hero-card">
        <div className="event-thumb">KMA</div>
        <div style={{ flex: 1 }}>
          <h2 style={{ fontSize: 18, marginBottom: 4 }}>{ev.title}</h2>
          <div style={{ fontSize: 13.5, color: 'var(--color-text-muted)' }}>
            {ev.location_name} • Chế độ:{' '}
            <strong>{isKioskMode ? 'Kiosk QR 5s + GPS khuôn viên' : 'GPS Geofence ngoài trời'}</strong> (
            {effectiveRadius}m) •{' '}
            <strong style={{ color: 'var(--color-primary)' }}>+{ev.drl_points} ĐRL</strong>
          </div>
        </div>
        <div>
          <span
            className={`badge ${
              win.activePhase !== 'CLOSED' ? 'badge-success' : 'badge-neutral'
            }`}
          >
            {win.activePhase !== 'CLOSED'
              ? `Đang mở ${phaseLabelVN(win.activePhase)}`
              : 'Ngoài giờ điểm danh'}
          </span>
        </div>
      </div>

      {!user.hasFaceProfile && (
        <div className="notice" style={{ marginBottom: 20 }}>
          <div className="notice-title">Chưa xác minh khuôn mặt</div>
          <p>
            Tài khoản của bạn chưa có ảnh xác minh khuôn mặt. Vui lòng liên hệ Phòng Đào tạo / Quản trị viên để bổ sung.
          </p>
        </div>
      )}

      {/* GPS status box */}
      <div
        className="gps-map-box"
        style={{
          background: gpsValid ? 'var(--color-success-bg)' : 'var(--color-warning-bg)',
          borderColor: gpsValid ? '#bbf7d0' : '#fde68a',
          flexWrap: 'wrap',
          gap: 12,
        }}
      >
        <div>
          <div style={{ fontWeight: 700, fontSize: 14, marginBottom: 4 }}>
            Trạng thái định vị GPS:{' '}
            <span style={{ color: gpsValid ? 'var(--color-success)' : 'var(--color-warning)' }}>
              {gpsValid
                ? 'Trong phạm vi hợp lệ'
                : gpsState.status === 'loading'
                ? 'Đang định vị...'
                : 'Cần kiểm tra vị trí'}
            </span>
          </div>
          <div style={{ fontSize: 13, color: 'var(--color-text-secondary)' }}>{gpsState.message}</div>
          {gpsState.lat !== null && gpsState.lng !== null && (
            <div style={{ fontSize: 12.5, color: 'var(--color-text-muted)', marginTop: 4 }}>
              Tọa độ: {gpsState.lat.toFixed(5)}, {gpsState.lng.toFixed(5)}
              {gpsState.accuracy != null ? ` • Sai số ±${gpsState.accuracy}m` : ''}
            </div>
          )}
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button type="button" className="btn btn-outline btn-sm" onClick={requestGps}>
            Làm mới GPS
          </button>
          {import.meta.env.DEV && !gpsValid && (
            <button type="button" className="btn btn-ghost btn-sm" onClick={enableSimulatedCampusGps}>
              Thử tọa độ KMA (DEV)
            </button>
          )}
        </div>
      </div>

      {/* STEP 1: Kiosk QR Scan (or Start Session for GPS-Only) */}
      {!session && win.activePhase === 'CLOSED' && (
        <div className="card" style={{ marginBottom: 20 }}>
          <div className="card-body" style={{ textAlign: 'center', padding: '24px 20px' }}>
            <div style={{ fontSize: 16, fontWeight: 700, color: 'var(--color-text-primary)', marginBottom: 6 }}>
              Hiện đang ngoài khung giờ điểm danh
            </div>
            <p style={{ margin: 0, fontSize: 13.5, color: 'var(--color-text-muted)' }}>
              Vui lòng quay lại khi sự kiện bước vào khung giờ Check-in / Check-out hoặc khi Ban Tổ Chức mở phiên điểm danh.
            </p>
          </div>
        </div>
      )}

      {!session && win.activePhase !== 'CLOSED' && (
        <div className="card" style={{ marginBottom: 20 }}>
          <div className="card-header">
            <h3 style={{ fontSize: 16, margin: 0, color: 'var(--color-primary)' }}>
              {isKioskMode
                ? 'Bước 1/2: Quét mã QR trên màn hình hội trường'
                : 'Bước 1/2: Bắt đầu xác thực khuôn mặt'}
            </h3>
          </div>
          <div className="card-body">
            {qrError && <div className="kma-inline-error" style={{ marginBottom: 14 }}>{qrError}</div>}

            {isKioskMode ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
                <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
                  {!qrScanning ? (
                    <button
                      type="button"
                      className="btn btn-primary"
                      disabled={win.activePhase === 'CLOSED' || startingSession || Boolean(inAppBrowser)}
                      onClick={startQrScanner}
                    >
                      Bật Camera sau quét mã QR hội trường
                    </button>
                  ) : (
                    <button type="button" className="btn btn-ghost" onClick={stopQrScanner}>
                      Dừng quét QR
                    </button>
                  )}
                  <span style={{ fontSize: 13, color: 'var(--color-text-muted)' }}>
                    Mã QR đổi mỗi 5 giây trên màn chiếu — quét thành công sẽ mở khóa phiên chụp mặt 25 giây.
                  </span>
                </div>

                {qrScanning && (
                  <div
                    id="kma-qr-reader"
                    style={{
                      width: '100%',
                      maxWidth: 360,
                      margin: '0 auto',
                      borderRadius: 12,
                      overflow: 'hidden',
                      border: '2px solid var(--color-primary)',
                    }}
                  />
                )}

                <div
                  style={{
                    borderTop: '1px dashed var(--color-border)',
                    paddingTop: 14,
                    display: 'flex',
                    gap: 8,
                    flexWrap: 'wrap',
                    alignItems: 'center',
                  }}
                >
                  <input
                    type="text"
                    className="form-input"
                    style={{ flex: 1, minWidth: 220 }}
                    placeholder="Hoặc dán mã Kiosk QR (eid:slot:hmac8) khi thử trên máy tính..."
                    value={manualQrInput}
                    onChange={(e) => setManualQrInput(e.target.value)}
                  />
                  <button
                    type="button"
                    className="btn btn-outline btn-sm"
                    disabled={!manualQrInput.trim() || startingSession || win.activePhase === 'CLOSED'}
                    onClick={() => beginAttendanceSession(manualQrInput.trim())}
                  >
                    {startingSession ? 'Đang kiểm tra...' : 'Xác nhận mã QR'}
                  </button>
                </div>
              </div>
            ) : (
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
                <p style={{ margin: 0, fontSize: 14, color: 'var(--color-text-secondary)' }}>
                  Sự kiện ngoài trời sử dụng GPS Geofence + Nhận diện khuôn mặt 2 khung hình (Liveness).
                </p>
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={win.activePhase === 'CLOSED' || startingSession || Boolean(inAppBrowser)}
                  onClick={() => beginAttendanceSession(null)}
                >
                  {startingSession ? 'Đang khởi tạo...' : `Bắt đầu ${phaseLabelVN(win.activePhase)}`}
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* STEP 2: Zero-WASM Guided 2-Frame Face Capture + Active Liveness */}
      {session && (
        <div className="card" style={{ marginBottom: 20, border: '1.5px solid var(--color-primary)' }}>
          <div className="card-header" style={{ flexWrap: 'wrap', gap: 10 }}>
            <div>
              <h3 style={{ fontSize: 16, margin: 0, color: 'var(--color-primary)' }}>
                Bước 2/2: Chụp xác thực khuôn mặt &amp; Liveness (Lần thử {attemptNumber}/3)
              </h3>
              <div style={{ fontSize: 12.5, color: 'var(--color-text-muted)', marginTop: 2 }}>
                Phiên: <strong>{phaseLabelVN(session.check_type)}</strong> • Tự động đóng sau{' '}
                <strong style={{ color: sessionRemainingSec <= 8 ? 'var(--color-error)' : 'var(--color-primary)' }}>
                  {sessionRemainingSec}s
                </strong>
              </div>
            </div>
            <div style={{ display: 'flex', gap: 8 }}>
              {!cameraState.active ? (
                <button type="button" className="btn btn-outline btn-sm" onClick={startCamera}>
                  Bật Camera trước
                </button>
              ) : (
                <button type="button" className="btn btn-ghost btn-sm" onClick={stopCamera}>
                  Tắt Camera
                </button>
              )}
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => {
                  stopCamera();
                  setSession(null);
                  clearCapturedFrames();
                }}
              >
                Hủy phiên
              </button>
            </div>
          </div>

          <div className="card-body">
            {cameraState.error && <div className="kma-inline-error" style={{ marginBottom: 14 }}>{cameraState.error}</div>}

            {/* Prominent Step Prompt Banner */}
            <div
              style={{
                padding: '12px 16px',
                borderRadius: 12,
                marginBottom: 16,
                background: frame1 ? '#fef3c7' : '#eff6ff',
                border: `1.5px solid ${frame1 ? '#f59e0b' : '#93c5fd'}`,
                fontWeight: 700,
                fontSize: 15,
                color: frame1 ? '#92400e' : '#1e3a8a',
                textAlign: 'center',
              }}
            >
              {!frame1
                ? '1) Nhìn thẳng chính diện vào khung bầu dục rồi bấm "Chụp chính diện (Bước 1)"'
                : `2) ${session.direction_label} rồi bấm "Chụp Liveness & Gửi điểm danh"`}
            </div>

            <div className="camera-viewport" style={{ marginBottom: 18 }}>
              {cameraState.active ? (
                <video
                  ref={videoRef}
                  autoPlay
                  playsInline
                  muted
                  style={{
                    position: 'absolute',
                    inset: 0,
                    width: '100%',
                    height: '100%',
                    objectFit: 'cover',
                    transform: 'scaleX(-1)',
                  }}
                />
              ) : null}

              <div className="face-oval-frame" style={{ zIndex: 2 }}>
                <div className="face-corner corner-tl" />
                <div className="face-corner corner-tr" />
                <div className="face-corner corner-bl" />
                <div className="face-corner corner-br" />
              </div>

              {!cameraState.active && (
                <div
                  style={{
                    position: 'absolute',
                    bottom: 18,
                    color: 'rgba(255,255,255,0.9)',
                    fontSize: 13.5,
                    textAlign: 'center',
                    padding: '0 16px',
                    zIndex: 2,
                  }}
                >
                  Bấm <strong>“Bật Camera trước”</strong> để đưa khuôn mặt vào khung hình
                </div>
              )}
            </div>

            {/* Thumbnail previews of captured Frame 1 & Frame 2 */}
            {(frame1 || frame2) && (
              <div style={{ display: 'flex', gap: 12, marginBottom: 16, justifyContent: 'center', flexWrap: 'wrap' }}>
                {frame1 && (
                  <div style={{ textAlign: 'center' }}>
                    <img
                      src={frame1.previewUrl}
                      alt="Frame 1 chính diện"
                      style={{ width: 96, height: 96, objectFit: 'cover', borderRadius: 10, border: '2px solid var(--color-success)' }}
                    />
                    <div style={{ fontSize: 12, color: 'var(--color-success)', fontWeight: 700, marginTop: 4 }}>
                      ✓ Bước 1: Chính diện
                    </div>
                  </div>
                )}
                {frame2 && (
                  <div style={{ textAlign: 'center' }}>
                    <img
                      src={frame2.previewUrl}
                      alt="Frame 2 quay đầu"
                      style={{ width: 96, height: 96, objectFit: 'cover', borderRadius: 10, border: '2px solid var(--color-primary)' }}
                    />
                    <div style={{ fontSize: 12, color: 'var(--color-primary)', fontWeight: 700, marginTop: 4 }}>
                      ✓ Bước 2: Quay đầu
                    </div>
                  </div>
                )}
              </div>
            )}

            <div style={{ display: 'flex', justifyContent: 'center', gap: 12, flexWrap: 'wrap' }}>
              {!frame1 ? (
                <button
                  type="button"
                  className="btn btn-primary btn-lg"
                  disabled={!cameraState.active || verifying}
                  onClick={handleCaptureFrame1}
                >
                  Chụp chính diện (Bước 1)
                </button>
              ) : (
                <>
                  <button
                    type="button"
                    className="btn btn-outline"
                    disabled={verifying}
                    onClick={clearCapturedFrames}
                  >
                    Chụp lại Bước 1
                  </button>
                  <button
                    type="button"
                    className="btn btn-primary btn-lg"
                    disabled={!cameraState.active || verifying}
                    onClick={handleCaptureFrame2AndVerify}
                  >
                    {verifying ? 'AI đang xác thực khuôn mặt & Liveness...' : 'Chụp Liveness & Gửi điểm danh'}
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Result Banner (VALID / RETRY / REVIEW) */}
      {doneState && (
        <div
          className="notice"
          style={{
            marginBottom: 20,
            borderLeftColor:
              doneState.kind === 'VALID'
                ? 'var(--color-success)'
                : doneState.kind === 'RETRY'
                ? 'var(--color-error)'
                : 'var(--color-warning)',
            background:
              doneState.kind === 'VALID'
                ? 'var(--color-success-bg)'
                : doneState.kind === 'RETRY'
                ? '#fef2f2'
                : 'var(--color-warning-bg)',
          }}
        >
          <div
            className="notice-title"
            style={{
              color:
                doneState.kind === 'VALID'
                  ? 'var(--color-success)'
                  : doneState.kind === 'RETRY'
                  ? 'var(--color-error)'
                  : 'var(--color-warning)',
            }}
          >
            {doneState.title}
          </div>
          <p>{doneState.desc}</p>
        </div>
      )}

      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10 }}>
        <Link to="/student/makeup" className="action-link" style={{ fontSize: 13.5 }}>
          Gặp sự cố GPS / Camera? Gửi yêu cầu điểm danh bù →
        </Link>
        <Link to="/student/history" className="btn btn-ghost btn-sm">
          Xem lịch sử điểm danh &amp; ĐRL
        </Link>
      </div>
    </div>
  );
}
