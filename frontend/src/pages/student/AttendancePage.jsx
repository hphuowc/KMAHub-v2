import { useState, useEffect, useRef, useCallback } from 'react';
import { Link, useSearchParams } from 'react-router-dom';
import { KmaTimeRules } from '../../core/config.js';
import { KmaApi, isAbortError } from '../../core/api.js';
import { haversineMeters, formatDateTimeVN } from '../../core/dataStore.js';
import { phaseLabelVN } from '../../core/listUtils.js';
import {
  detectInAppBrowser,
  isCameraSecureContext,
  describeCameraError,
  openFrontCameraStream,
  extractQrPayload,
  captureCompressedFrame,
} from '../../core/cameraQrUtils.js';
import { useAuth } from '../../context/AuthContext.jsx';
import { useNotifications } from '../../context/NotificationContext.jsx';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import LoadErrorState from '../../components/LoadErrorState.jsx';

export default function AttendancePage() {
  const [searchParams, setSearchParams] = useSearchParams();
  const queryEventId = searchParams.get('event_id') || searchParams.get('event') || '';
  const initialQueryEventIdRef = useRef(queryEventId);
  const gpsReqSeqRef = useRef(0);
  const cameraReqSeqRef = useRef(0);
  const qrReqSeqRef = useRef(0);
  const eventSeqRef = useRef(0);
  const contextReqSeqRef = useRef(0);
  const beginSessionRef = useRef(null);
  const startingQrRef = useRef(false);
  const mountedRef = useRef(true);
  const cameraStartTimerRef = useRef(null);
  const videoAttachTimerRef = useRef(null);
  const qrHandlingRef = useRef(false);
  const startingSessionRef = useRef(false);
  const verifyingRef = useRef(false);
  const frame1Ref = useRef(null);
  const frame2Ref = useRef(null);
  const { user, refreshProfile } = useAuth();
  const { refreshNotifications } = useNotifications();
  const { toast } = useFeedback();

  const videoRef = useRef(null);
  const streamRef = useRef(null);
  const qrScannerRef = useRef(null);
  const qrReaderRef = useRef(null);

  const [inAppBrowser] = useState(() => detectInAppBrowser());
  const [secureContext] = useState(() => isCameraSecureContext());
  const [cameraPerm, setCameraPerm] = useState(() => (isCameraSecureContext() ? 'unknown' : 'insecure'));
  const [checkingCameraPerm, setCheckingCameraPerm] = useState(false);
  const [events, setEvents] = useState([]);
  const [runtimeCfg, setRuntimeCfg] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [currentAttEventId, setCurrentAttEventId] = useState(queryEventId);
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
  const [showManualQr, setShowManualQr] = useState(false);
  const [startingSession, setStartingSession] = useState(false);
  const [session, setSession] = useState(null); // { session_nonce, check_type, direction, direction_label, expiresAtMs, ... }
  const [sessionRemainingSec, setSessionRemainingSec] = useState(0);

  // Step 2: Zero-WASM Guided 2-Frame Face Capture state
  const [cameraState, setCameraState] = useState({ active: false, error: '' });
  const [frame1, setFrame1] = useState(null); // { blob, previewUrl }
  const [frame2, setFrame2] = useState(null); // { blob, previewUrl }
  const [remainingAttempts, setRemainingAttempts] = useState(3);
  const [verifying, setVerifying] = useState(false);
  const [doneState, setDoneState] = useState(null); // { kind: 'VALID' | 'REVIEW' | 'RETRY', title, desc }

  verifyingRef.current = verifying;
  frame1Ref.current = frame1;
  frame2Ref.current = frame2;

  const stopCamera = useCallback(() => {
    cameraReqSeqRef.current += 1;
    if (cameraStartTimerRef.current) {
      clearTimeout(cameraStartTimerRef.current);
      cameraStartTimerRef.current = null;
    }
    if (videoAttachTimerRef.current) {
      clearTimeout(videoAttachTimerRef.current);
      videoAttachTimerRef.current = null;
    }
    if (streamRef.current) {
      streamRef.current.getTracks().forEach((t) => t.stop());
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
    if (mountedRef.current) {
      setCameraState((prev) => ({ ...prev, active: false }));
    }
  }, []);

  const stopQrScanner = useCallback(async () => {
    qrReqSeqRef.current += 1;
    try {
      if (qrScannerRef.current) {
        const scanner = qrScannerRef.current;
        qrScannerRef.current = null;
        try {
          if (scanner.isScanning) {
            await scanner.stop();
          }
          await scanner.clear();
        } catch {
          // ignore cleanup race
        }
      }
      if (qrReaderRef.current) {
        qrReaderRef.current.style.display = 'none';
      }
      if (mountedRef.current) {
        setQrScanning(false);
      }
    } finally {
      qrHandlingRef.current = false;
    }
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
    const reqId = ++contextReqSeqRef.current;
    setLoading(true);
    setLoadError('');
    try {
      const [evRes, cfgRes] = await Promise.all([
        KmaApi.get('/events?registered_only=true'),
        KmaApi.get('/attendance/window-config').catch(() => null),
      ]);
      if (!mountedRef.current || contextReqSeqRef.current !== reqId) return;
      const list = Array.isArray(evRes) ? evRes : [];
      setEvents(list);
      if (cfgRes) setRuntimeCfg(cfgRes);

      const initId = initialQueryEventIdRef.current;
      setCurrentAttEventId((prev) => {
        if (initId && list.some((e) => e.id === initId)) return initId;
        if (prev && list.some((e) => e.id === prev)) return prev;
        const ongoing = list.find((e) => e.status === 'ongoing');
        return ongoing?.id || list[0]?.id || '';
      });
    } catch (err) {
      if (isAbortError(err) || contextReqSeqRef.current !== reqId) return;
      if (mountedRef.current) {
        const msg = err.message || 'Không thể tải danh sách sự kiện điểm danh.';
        setLoadError(msg);
        toast.error(msg);
      }
    } finally {
      if (mountedRef.current && contextReqSeqRef.current === reqId) setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    if (queryEventId && events.some((e) => e.id === queryEventId) && queryEventId !== currentAttEventId) {
      eventSeqRef.current += 1;
      setCurrentAttEventId(queryEventId);
      setSession(null);
      setQrError('');
      setManualQrInput('');
      setShowManualQr(false);
      setRemainingAttempts(3);
      clearCapturedFrames();
      setDoneState(null);
      stopCamera();
      stopQrScanner();
    }
  }, [queryEventId, events, currentAttEventId, clearCapturedFrames, stopCamera, stopQrScanner]);

  useEffect(() => {
    mountedRef.current = true;
    document.title = 'Điểm danh sự kiện — KMA Hub';
    loadAttendanceContext();
    refreshProfile();
    const id = setInterval(() => setNowMs(Date.now()), 5000);
    return () => {
      mountedRef.current = false;
      clearInterval(id);
      if (frame1Ref.current?.previewUrl) URL.revokeObjectURL(frame1Ref.current.previewUrl);
      if (frame2Ref.current?.previewUrl) URL.revokeObjectURL(frame2Ref.current.previewUrl);
      stopCamera();
      stopQrScanner();
    };
  }, [loadAttendanceContext, refreshProfile, stopCamera, stopQrScanner]);

  // Periodically refresh event list so students see newly opened BTC manual_phase without reload
  useEffect(() => {
    const refreshId = setInterval(async () => {
      if (
        document.visibilityState !== 'visible' ||
        session ||
        qrScanning ||
        verifyingRef.current
      ) {
        return;
      }
      try {
        const evRes = await KmaApi.get('/events?registered_only=true');
        if (mountedRef.current && Array.isArray(evRes)) {
          setEvents(evRes);
        }
      } catch {
        // Silent background poll
      }
    }, 15000);
    return () => clearInterval(refreshId);
  }, [session, qrScanning]);

  // Countdown timer for active session nonce
  useEffect(() => {
    if (!session?.expiresAtMs) {
      setSessionRemainingSec(0);
      return undefined;
    }
    const ttlLabel = Number(session.ttl_seconds || runtimeCfg?.session_nonce_ttl_seconds || 25);
    const tick = () => {
      if (verifyingRef.current) return;
      const rem = Math.max(0, Math.ceil((session.expiresAtMs - Date.now()) / 1000));
      setSessionRemainingSec(rem);
      if (rem === 0) {
        stopCamera();
        setSession(null);
        clearCapturedFrames();
        setDoneState((prev) => (prev?.action === 'RETRY' || prev?.kind === 'RETRY' ? prev : null));
        toast.warning(
          `Phiên xác thực ${ttlLabel} giây đã hết hạn. Vui lòng quét lại mã QR hoặc bắt đầu phiên mới.`
        );
      }
    };
    tick();
    const t = setInterval(tick, 500);
    return () => clearInterval(t);
  }, [session, runtimeCfg?.session_nonce_ttl_seconds, stopCamera, clearCapturedFrames, toast]);

  const ev = events.find((e) => e.id === currentAttEventId) || events[0] || null;
  const evId = ev?.id || '';
  const evLat = ev ? Number(ev.latitude) : null;
  const evLng = ev ? Number(ev.longitude) : null;
  const isKioskMode = (ev?.attendance_mode || 'kiosk_qr') === 'kiosk_qr';
  const eventRadius = Number(ev?.radius_meters || 50);
  const campusFloor = Number(runtimeCfg?.kiosk_campus_gps_radius_meters || 150);
  const effectiveRadius = ev
    ? isKioskMode
      ? Math.max(eventRadius, campusFloor)
      : eventRadius
    : 50;
  const currentActivePhase = ev
    ? KmaTimeRules.evaluateAttendanceWindow(ev, nowMs, runtimeCfg).activePhase
    : 'CLOSED';

  // Release rear QR camera stream automatically if attendance window closes mid-scan
  useEffect(() => {
    if (qrScanning && currentActivePhase === 'CLOSED') {
      stopQrScanner();
    }
  }, [qrScanning, currentActivePhase, stopQrScanner]);

  // Cleanly close Step 2 if attendance window closes while session is open
  useEffect(() => {
    if (session && currentActivePhase === 'CLOSED' && !verifyingRef.current) {
      stopCamera();
      setSession(null);
      clearCapturedFrames();
      setDoneState({
        kind: 'INVALID',
        title: 'Khung giờ điểm danh đã đóng',
        desc: 'Thời gian mở điểm danh của sự kiện đã kết thúc. Phiên xác thực khuôn mặt đã được đóng tự động.',
      });
      toast.warning('Khung giờ điểm danh của sự kiện đã đóng. Phiên xác thực đã kết thúc.');
    }
  }, [session, currentActivePhase, stopCamera, clearCapturedFrames, toast]);

  const requestGps = useCallback(() => {
    if (!evId || !Number.isFinite(evLat) || !Number.isFinite(evLng)) return;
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
    let settled = false;
    const fallbackTimer = setTimeout(() => {
      if (settled || !mountedRef.current || gpsReqSeqRef.current !== reqSeq) return;
      settled = true;
      setGpsState({
        status: 'error',
        lat: null,
        lng: null,
        accuracy: null,
        distance: null,
        message: 'Hết thời gian chờ định vị GPS (12 giây). Hãy bật GPS thiết bị rồi bấm "Làm mới GPS".',
      });
    }, 12000);

    navigator.geolocation.getCurrentPosition(
      (pos) => {
        if (settled) return;
        settled = true;
        clearTimeout(fallbackTimer);
        if (!mountedRef.current || gpsReqSeqRef.current !== reqSeq) return;
        const lat = pos.coords.latitude;
        const lng = pos.coords.longitude;
        if (!Number.isFinite(lat) || !Number.isFinite(lng)) {
          setGpsState({
            status: 'error',
            lat: null,
            lng: null,
            accuracy: null,
            distance: null,
            message: 'Tọa độ GPS trả về không hợp lệ. Hãy bấm "Làm mới GPS".',
          });
          return;
        }
        const rawAcc = Number(pos.coords.accuracy);
        const accuracy = Number.isFinite(rawAcc) && rawAcc > 0 ? Math.max(1, Math.round(rawAcc)) : null;
        const distance = haversineMeters(lat, lng, evLat, evLng);
        setGpsState({
          status: accuracy ? 'ready' : 'error',
          lat,
          lng,
          accuracy,
          distance,
          message: !accuracy
            ? 'Không xác định được độ chính xác GPS hợp lệ. Hãy bật vị trí chính xác rồi bấm "Làm mới GPS".'
            : distance <= effectiveRadius
            ? 'Đã xác nhận trong vùng điểm danh hợp lệ.'
            : 'Bạn đang ở ngoài vùng điểm danh. Vui lòng di chuyển vào khu vực tổ chức sự kiện rồi bấm "Làm mới GPS".',
        });
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(fallbackTimer);
        if (!mountedRef.current || gpsReqSeqRef.current !== reqSeq) return;
        let msg = 'Không lấy được tọa độ GPS. Hãy bật quyền Vị trí trên trình duyệt rồi bấm "Làm mới GPS".';
        if (err?.code === 1) {
          msg = 'Quyền truy cập vị trí (GPS) bị từ chối. Hãy cấp quyền Vị trí trong cài đặt trình duyệt rồi bấm "Làm mới GPS".';
        } else if (err?.code === 2) {
          msg = 'Không thể xác định vị trí GPS hiện tại (tín hiệu yếu hoặc dịch vụ vị trí đang tắt). Hãy bật GPS thiết bị rồi bấm "Làm mới GPS".';
        } else if (err?.code === 3) {
          msg = 'Hết thời gian chờ định vị GPS. Hãy di chuyển ra nơi thoáng sóng và bấm "Làm mới GPS" để thử lại.';
        }
        setGpsState({
          status: 'error',
          lat: null,
          lng: null,
          accuracy: null,
          distance: null,
          message: msg,
        });
      },
      { enableHighAccuracy: true, timeout: 10000, maximumAge: 15000 }
    );
  }, [evId, evLat, evLng, effectiveRadius]);

  useEffect(() => {
    if (evId) requestGps();
  }, [evId, requestGps]);

  // Monitor browser Camera permission state when supported (Chrome/Edge/Android)
  useEffect(() => {
    if (!secureContext || !navigator.permissions?.query) return undefined;
    let permStatus = null;
    let active = true;
    navigator.permissions
      .query({ name: 'camera' })
      .then((status) => {
        if (!active) return;
        permStatus = status;
        setCameraPerm(status.state);
        status.onchange = () => {
          if (mountedRef.current) setCameraPerm(status.state);
        };
      })
      .catch(() => {});
    return () => {
      active = false;
      if (permStatus) permStatus.onchange = null;
    };
  }, [secureContext]);

  const requestCameraPermission = useCallback(async () => {
    if (!secureContext || !navigator.mediaDevices?.getUserMedia) {
      const msg = describeCameraError(null, secureContext);
      setCameraPerm('insecure');
      setCameraState((prev) => ({ ...prev, error: msg }));
      toast.error(msg);
      return false;
    }
    setCheckingCameraPerm(true);
    setQrError('');
    setCameraState((prev) => ({ ...prev, error: '' }));
    try {
      const probeStream = await openFrontCameraStream();
      probeStream.getTracks().forEach((t) => t.stop());
      if (mountedRef.current) {
        setCameraPerm('granted');
        toast.success('Đã cấp quyền Camera thành công, sẵn sàng quét QR và xác thực khuôn mặt!');
      }
      return true;
    } catch (err) {
      if (mountedRef.current) {
        const msg = describeCameraError(err, secureContext);
        if (err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError') {
          setCameraPerm('denied');
        }
        setCameraState((prev) => ({ ...prev, error: msg }));
        toast.error(msg);
      }
      return false;
    } finally {
      if (mountedRef.current) setCheckingCameraPerm(false);
    }
  }, [secureContext, toast]);

  const startCamera = useCallback(async () => {
    setCameraState({ active: false, error: '' });
    if (!secureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      setCameraPerm('insecure');
      setCameraState({
        active: false,
        error: describeCameraError(null, secureContext),
      });
      return;
    }
    stopCamera();
    const camSeq = ++cameraReqSeqRef.current;
    try {
      const stream = await openFrontCameraStream();
      if (!mountedRef.current || cameraReqSeqRef.current !== camSeq) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      streamRef.current = stream;
      setCameraPerm('granted');
      setCameraState({ active: true, error: '' });

      const attachAndPlay = async () => {
        const v = videoRef.current;
        if (!mountedRef.current || !v || streamRef.current !== stream || cameraReqSeqRef.current !== camSeq) return;
        v.srcObject = stream;
        v.muted = true;
        v.playsInline = true;
        try {
          await v.play();
        } catch {
          // Some mobile browsers defer autoplay until metadata is loaded
        }
      };

      await attachAndPlay();
      videoAttachTimerRef.current = setTimeout(() => {
        attachAndPlay();
      }, 80);
    } catch (err) {
      if (!mountedRef.current || cameraReqSeqRef.current !== camSeq) return;
      if (err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError') {
        setCameraPerm('denied');
      }
      setCameraState({
        active: false,
        error: describeCameraError(err, secureContext),
      });
    }
  }, [secureContext, stopCamera]);

  const beginAttendanceSession = useCallback(
    async (qrPayload = null) => {
      if (startingSessionRef.current || !ev || inAppBrowser) return;
      if (gpsState.status !== 'ready') {
        const msg =
          gpsState.status === 'error'
            ? 'Chưa có tọa độ GPS hợp lệ. Vui lòng bật quyền Vị trí và bấm "Làm mới GPS" trước khi bắt đầu điểm danh.'
            : 'Hệ thống đang định vị GPS của bạn. Vui lòng đợi giây lát hoặc bấm "Làm mới GPS" rồi thử lại.';
        setQrError(msg);
        toast.warning(msg);
        return;
      }
      const curWin = KmaTimeRules.evaluateAttendanceWindow(ev, Date.now(), runtimeCfg);
      if (curWin.activePhase === 'CLOSED') {
        toast.warning('Hiện đang ngoài khung thời gian mở điểm danh của sự kiện.');
        return;
      }
      const startEventSeq = eventSeqRef.current;
      startingSessionRef.current = true;
      setStartingSession(true);
      setQrError('');
      try {
        const res = await KmaApi.post('/attendance/session', {
          event_id: ev.id,
          check_type: curWin.activePhase,
          qr_payload: qrPayload,
        });
        if (!mountedRef.current || eventSeqRef.current !== startEventSeq) return;
        await stopQrScanner();
        if (!mountedRef.current || eventSeqRef.current !== startEventSeq) return;
        clearCapturedFrames();
        setShowManualQr(false);
        setRemainingAttempts(typeof res.remaining_attempts === 'number' ? res.remaining_attempts : 3);
        setDoneState(null);
        const ttlSec = Number(res.ttl_seconds || runtimeCfg?.session_nonce_ttl_seconds || 25);
        setSession({
          ...res,
          ttl_seconds: ttlSec,
          expiresAtMs: Date.now() + ttlSec * 1000,
        });
        toast.success(
          res.qr_verified
            ? `Đã xác nhận mã QR hội trường! Bạn có ${ttlSec} giây để hoàn tất chụp khuôn mặt.`
            : `Đã mở phiên xác thực khuôn mặt (${ttlSec} giây).`
        );
        // iOS Safari & Android safe camera switch delay (250ms after releasing rear QR camera)
        if (cameraStartTimerRef.current) {
          clearTimeout(cameraStartTimerRef.current);
          cameraStartTimerRef.current = null;
        }
        cameraStartTimerRef.current = setTimeout(() => {
          cameraStartTimerRef.current = null;
          if (mountedRef.current && eventSeqRef.current === startEventSeq) startCamera();
        }, 260);
      } catch (err) {
        if (!mountedRef.current || eventSeqRef.current !== startEventSeq) return;
        const msg = err.message || 'Không thể khởi tạo phiên điểm danh.';
        setQrError(msg);
        toast.error(msg);
      } finally {
        startingSessionRef.current = false;
        if (mountedRef.current) setStartingSession(false);
      }
    },
    [ev, inAppBrowser, gpsState.status, runtimeCfg, stopQrScanner, clearCapturedFrames, startCamera, toast]
  );

  beginSessionRef.current = beginAttendanceSession;

  const startQrScanner = async () => {
    if (!ev || startingQrRef.current || inAppBrowser) return;
    setQrError('');
    if (!secureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      const msg = describeCameraError(null, secureContext);
      setCameraPerm('insecure');
      setQrError(msg);
      setShowManualQr(true);
      toast.error(msg);
      return;
    }

    startingQrRef.current = true;
    stopCamera();
    if (qrScannerRef.current) {
      await stopQrScanner();
    }
    if (!mountedRef.current) {
      startingQrRef.current = false;
      return;
    }
    const qrSeq = ++qrReqSeqRef.current;

    // Synchronously show container before starting Html5Qrcode so clientWidth > 0 and iOS Safari permits playback inside user gesture
    if (qrReaderRef.current) {
      qrReaderRef.current.style.display = 'block';
    }
    setQrScanning(true);
    qrHandlingRef.current = false;

    const cleanupStaleScanner = async (instance) => {
      if (!instance) return;
      try {
        if (instance.isScanning) {
          await instance.stop();
        }
      } catch {
        // ignore stop race
      }
      try {
        await instance.clear();
      } catch {
        // ignore clear race
      }
      if (qrScannerRef.current === instance) {
        qrScannerRef.current = null;
      }
      if (qrReaderRef.current) {
        qrReaderRef.current.style.display = 'none';
      }
    };

    const onDecode = async (decodedText) => {
      if (qrHandlingRef.current) return;
      const cleanCode = extractQrPayload(decodedText);
      if (!cleanCode) return;
      qrHandlingRef.current = true;
      setManualQrInput(cleanCode);
      await stopQrScanner();
      if (!mountedRef.current) return;
      toast.info('Đã đọc mã QR, đang tự động xác thực phiên điểm danh...');
      await beginSessionRef.current?.(cleanCode);
    };

    try {
      const { Html5Qrcode } = await import('html5-qrcode');
      if (!mountedRef.current || qrReqSeqRef.current !== qrSeq) {
        if (qrReaderRef.current) qrReaderRef.current.style.display = 'none';
        return;
      }
      let activeScanner = new Html5Qrcode('kma-qr-reader');
      qrScannerRef.current = activeScanner;
      const scanConfig = {
        fps: 12,
        aspectRatio: 1.0,
        qrbox: (vw, vh) => {
          const side = Math.max(180, Math.min(260, Math.floor(Math.min(vw, vh) * 0.72)));
          return { width: side, height: side };
        },
      };

      try {
        await activeScanner.start({ facingMode: 'environment' }, scanConfig, onDecode, () => {});
        if (!mountedRef.current || qrReqSeqRef.current !== qrSeq) {
          await cleanupStaleScanner(activeScanner);
          return;
        }
      } catch (firstErr) {
        if (!mountedRef.current || qrReqSeqRef.current !== qrSeq) {
          await cleanupStaleScanner(activeScanner);
          return;
        }
        const name = firstErr?.name || '';
        if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
          throw firstErr;
        }
        await cleanupStaleScanner(activeScanner);
        const cams = await Html5Qrcode.getCameras();
        if (!mountedRef.current || qrReqSeqRef.current !== qrSeq) {
          if (qrReaderRef.current) qrReaderRef.current.style.display = 'none';
          return;
        }
        if (!cams || cams.length === 0) throw firstErr;
        const rear = cams.find((c) => /back|rear|environment/i.test(c.label || '')) || cams[cams.length - 1];
        if (qrReaderRef.current) {
          qrReaderRef.current.style.display = 'block';
        }
        const fallbackScanner = new Html5Qrcode('kma-qr-reader');
        activeScanner = fallbackScanner;
        qrScannerRef.current = fallbackScanner;
        await fallbackScanner.start(rear.id, scanConfig, onDecode, () => {});
        if (!mountedRef.current || qrReqSeqRef.current !== qrSeq) {
          await cleanupStaleScanner(fallbackScanner);
          return;
        }
      }

      if (mountedRef.current && qrReqSeqRef.current === qrSeq) {
        setCameraPerm('granted');
      } else {
        await cleanupStaleScanner(activeScanner);
      }
    } catch (err) {
      if (qrReaderRef.current) {
        qrReaderRef.current.style.display = 'none';
      }
      if (!mountedRef.current || qrReqSeqRef.current !== qrSeq) return;
      qrScannerRef.current = null;
      setQrScanning(false);
      if (err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError') {
        setCameraPerm('denied');
      }
      const msg = `${describeCameraError(err, secureContext)} Bạn có thể dùng mục nhập mã thủ công dự phòng bên dưới.`;
      setQrError(msg);
      setShowManualQr(true);
      toast.error(describeCameraError(err, secureContext));
    } finally {
      startingQrRef.current = false;
    }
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
    if (verifyingRef.current) return;
    if (!ev || !session) {
      toast.warning('Chưa có phiên xác thực hợp lệ. Vui lòng quét mã QR hoặc bắt đầu lại.');
      return;
    }
    if (!frame1?.blob) {
      toast.warning('Hãy hoàn tất Bước 1 (chụp chính diện) trước.');
      return;
    }
    if (!Number.isFinite(gpsState.lat) || !Number.isFinite(gpsState.lng) || !(gpsState.accuracy > 0)) {
      toast.warning('Chưa có tọa độ GPS hợp lệ. Hãy bấm "Làm mới GPS" trước khi gửi.');
      return;
    }
    if (!cameraState.active || !videoRef.current) {
      toast.warning('Camera đang tắt. Hãy bật lại camera để chụp Bước 2.');
      return;
    }

    const verifyEventSeq = eventSeqRef.current;
    verifyingRef.current = true;
    setVerifying(true);
    try {
      const blob2 = await captureCompressedFrame(videoRef.current, 480, 0.82);
      if (!mountedRef.current || eventSeqRef.current !== verifyEventSeq) return;
      if (!blob2) {
        toast.error('Không chụp được ảnh Bước 2, hãy thử lại.');
        return;
      }
      setFrame2((prev) => {
        if (prev?.previewUrl) URL.revokeObjectURL(prev.previewUrl);
        return { blob: blob2, previewUrl: URL.createObjectURL(blob2) };
      });

      const formData = new FormData();
      formData.append('event_id', ev.id);
      formData.append('check_type', session.check_type);
      formData.append('user_latitude', String(gpsState.lat));
      formData.append('user_longitude', String(gpsState.lng));
      formData.append('gps_accuracy', String(gpsState.accuracy));
      formData.append('session_nonce', session.session_nonce);
      formData.append('face_image', frame1.blob, 'frame1_frontal.jpg');
      formData.append('face_image_2', blob2, 'frame2_liveness.jpg');

      const res = await KmaApi.uploadForm('/attendance/verify', formData);
      if (!mountedRef.current || eventSeqRef.current !== verifyEventSeq) return;
      const checkedTime = formatDateTimeVN(res.checked_at);

      if (res.action === 'RETRY') {
        const nextRem =
          typeof res.remaining_attempts === 'number'
            ? Math.max(0, res.remaining_attempts)
            : Math.max(0, remainingAttempts - 1);
        setRemainingAttempts(nextRem);
        clearCapturedFrames();
        if (nextRem === 0) {
          stopCamera();
          setSession(null);
          setDoneState({
            kind: 'INVALID',
            title: 'Đã hết lượt thử trong phiên này',
            desc:
              res.message ||
              'Bạn đã sử dụng hết lượt thử chụp khuôn mặt trong phiên hiện tại. Vui lòng quét lại mã QR hoặc bắt đầu phiên mới.',
          });
          toast.error(res.message || 'Đã hết lượt thử trong phiên này. Vui lòng bắt đầu phiên mới.');
          return;
        }
        const nextAttempt = Math.min(3, Math.max(1, 3 - nextRem + 1));
        setDoneState({
          kind: 'RETRY',
          action: 'RETRY',
          title: `Chưa đạt: vui lòng thử chụp lại (Lần ${nextAttempt}/3, còn ${nextRem} lượt)`,
          desc: res.message,
        });
        toast.warning(res.message);
        return;
      }

      stopCamera();
      clearCapturedFrames();
      setSession(null);

      if (res.is_valid) {
        const gpsPart =
          res.distance_meters != null ? ` | GPS ${res.distance_meters}m/${res.radius_meters}m` : '';
        const facePart = res.face_match_percent != null ? ` | Khớp khuôn mặt ${res.face_match_percent}%` : '';
        const livePart = res.liveness_score != null ? ` (${res.liveness_score}%)` : '';
        setDoneState({
          kind: 'VALID',
          title: `✓ ${phaseLabelVN(res.check_type)} hợp lệ`,
          desc: `${res.message} | Lúc ${checkedTime}${gpsPart}${facePart} | Xác thực người thật đạt${livePart}.`,
        });
        toast.success(res.message);
      } else if (res.status === 'INVALID' || res.action === 'INVALID') {
        setDoneState({
          kind: 'INVALID',
          title: '✕ Điểm danh không hợp lệ',
          desc: `${res.message} | Lúc ${checkedTime}.`,
        });
        toast.error(res.message);
      } else {
        setDoneState({
          kind: 'REVIEW',
          title: 'Đã ghi nhận (Chờ BTC kiểm tra)',
          desc: `${res.message} | Lúc ${checkedTime}.`,
        });
        toast.warning(res.message);
      }
      refreshNotifications();
    } catch (err) {
      if (mountedRef.current && eventSeqRef.current === verifyEventSeq) {
        setFrame2((prev) => {
          if (prev?.previewUrl) URL.revokeObjectURL(prev.previewUrl);
          return null;
        });
        if (session?.expiresAtMs && Date.now() >= session.expiresAtMs - 500) {
          stopCamera();
          setSession(null);
          clearCapturedFrames();
        }
        toast.error(err.message || 'Điểm danh thất bại. Vui lòng thử lại.');
      }
    } finally {
      verifyingRef.current = false;
      if (mountedRef.current) {
        setVerifying(false);
      }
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

  if (loadError && !ev) {
    return (
      <div style={{ maxWidth: 720, margin: '32px auto' }}>
        <LoadErrorState
          variant="card"
          title="Không thể tải dữ liệu điểm danh"
          message={loadError}
          onRetry={loadAttendanceContext}
        />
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
    gpsState.status === 'ready' &&
    gpsState.distance !== null &&
    gpsState.distance <= effectiveRadius;

  return (
    <div style={{ maxWidth: 960, margin: '0 auto' }}>
      {/* Insecure HTTP Context Blocker */}
      {!secureContext && (
        <div
          className="notice"
          style={{
            marginBottom: 20,
            borderColor: '#FECACA',
            background: '#fef2f2',
          }}
        >
          <div className="notice-title" style={{ color: 'var(--color-error)' }}>
            Kết nối chưa bảo mật (HTTPS)
          </div>
          <p style={{ marginBottom: 0 }}>
            Trang web cần được truy cập qua giao thức bảo mật HTTPS để trình duyệt cấp quyền Camera và GPS.
          </p>
        </div>
      )}

      {/* In-App Browser Blocker (Zalo / Facebook / Messenger) */}
      {inAppBrowser && (
        <div
          className="notice"
          style={{
            marginBottom: 20,
            borderColor: '#FECACA',
            background: '#fef2f2',
          }}
        >
          <div className="notice-title" style={{ color: 'var(--color-error)' }}>
            Cảnh báo trình duyệt tích hợp ({inAppBrowser}): không hỗ trợ Camera WebRTC ổn định
          </div>
          <p style={{ marginBottom: 10 }}>
            Trình duyệt trong Zalo / Messenger / Facebook thường chặn quyền Camera hoặc GPS. Vui lòng bấm biểu tượng{' '}
            <strong>⋮ / Chia sẻ → Mở bằng Safari (iPhone) hoặc Chrome (Android)</strong> để điểm danh nhanh chóng.
          </p>
          <input
            type="text"
            className="form-input"
            readOnly
            value={typeof window !== 'undefined' ? window.location.href : ''}
            onFocus={(e) => e.target.select()}
            onClick={(e) => e.target.select()}
            aria-label="Đường dẫn trang điểm danh"
            style={{ marginBottom: 10, fontSize: 12.5, background: '#ffffff' }}
          />
          <button
            type="button"
            className="btn btn-primary btn-sm"
            onClick={async () => {
              const href = window.location.href;
              try {
                if (navigator.clipboard?.writeText) {
                  await navigator.clipboard.writeText(href);
                  toast.info('Đã sao chép đường dẫn, hãy dán vào Safari hoặc Chrome.');
                  return;
                }
              } catch {
                // Fall back to execCommand below
              }
              try {
                const ta = document.createElement('textarea');
                ta.value = href;
                ta.setAttribute('readonly', '');
                ta.style.position = 'fixed';
                ta.style.opacity = '0';
                document.body.appendChild(ta);
                ta.select();
                ta.setSelectionRange(0, href.length);
                const ok = document.execCommand('copy');
                document.body.removeChild(ta);
                if (ok) {
                  toast.info('Đã sao chép đường dẫn, hãy dán vào Safari hoặc Chrome.');
                  return;
                }
              } catch {
                // ignore fallback error
              }
              toast.error('Không thể sao chép tự động, hãy chạm vào ô đường dẫn phía trên để sao chép thủ công.');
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
          disabled={startingSession || verifying}
          onChange={(e) => {
            const nextId = e.target.value;
            eventSeqRef.current += 1;
            setCurrentAttEventId(nextId);
            setSearchParams({ event_id: nextId }, { replace: true });
            setSession(null);
            setQrError('');
            setManualQrInput('');
            setShowManualQr(false);
            setRemainingAttempts(3);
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
            {ev.location_name} | Chế độ:{' '}
            <strong>
              {isKioskMode ? 'Quét mã QR hội trường + Định vị GPS' : 'Định vị GPS ngoài trời'}
            </strong>{' '}
            |{' '}
            <strong style={{ color: 'var(--color-primary)' }}>+{ev.drl_points ?? 0} ĐRL</strong>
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
              {gpsState.accuracy != null ? ` | Sai số ±${gpsState.accuracy}m` : ''}
            </div>
          )}
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          <button
            type="button"
            className="btn btn-outline btn-sm"
            onClick={requestGps}
            disabled={gpsState.status === 'loading'}
          >
            {gpsState.status === 'loading' ? 'Đang định vị...' : 'Làm mới GPS'}
          </button>
          {cameraPerm === 'granted' ? (
            <span className="badge badge-success" style={{ padding: '6px 12px', fontSize: 13 }}>
              Camera đã sẵn sàng
            </span>
          ) : (
            <button
              type="button"
              className="btn btn-sm btn-outline"
              onClick={requestCameraPermission}
              disabled={checkingCameraPerm || Boolean(inAppBrowser)}
            >
              {checkingCameraPerm
                ? 'Đang hỏi quyền Camera...'
                : cameraPerm === 'denied'
                ? 'Camera bị chặn · Thử lại'
                : 'Cấp quyền Camera'}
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
            {qrError && (
              <div
                className="kma-inline-error"
                style={{
                  marginBottom: 14,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 10,
                }}
              >
                <div>{qrError}</div>
                {isKioskMode && !qrScanning && (
                  <div>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm kma-qr-scan-btn"
                      disabled={startingSession || Boolean(inAppBrowser)}
                      onClick={startQrScanner}
                    >
                      Quét lại mã QR ngay
                    </button>
                  </div>
                )}
              </div>
            )}

            {isKioskMode ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
                <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
                  {!qrScanning ? (
                    <button
                      type="button"
                      className="btn btn-primary kma-qr-scan-btn"
                      disabled={win.activePhase === 'CLOSED' || startingSession || Boolean(inAppBrowser)}
                      onClick={startQrScanner}
                    >
                      {startingSession ? 'Đang xác thực mã QR...' : 'Bật Camera sau quét mã QR hội trường'}
                    </button>
                  ) : (
                    <button type="button" className="btn btn-ghost kma-qr-scan-btn" onClick={stopQrScanner}>
                      Dừng quét QR
                    </button>
                  )}
                  <span style={{ fontSize: 13, color: 'var(--color-text-muted)' }}>
                    Mã QR đổi mỗi 5 giây trên màn chiếu. Quét xong hệ thống tự điền mã và mở phiên chụp mặt{' '}
                    {runtimeCfg?.session_nonce_ttl_seconds || 25} giây.
                  </span>
                </div>

                <div
                  id="kma-qr-reader"
                  ref={qrReaderRef}
                  style={{
                    display: qrScanning ? 'block' : 'none',
                    width: '100%',
                    maxWidth: 360,
                    margin: '0 auto',
                    borderRadius: 12,
                    overflow: 'hidden',
                    border: '2px solid var(--color-primary)',
                  }}
                />

                <div
                  style={{
                    borderTop: '1px dashed var(--color-border)',
                    paddingTop: 12,
                  }}
                >
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    style={{ padding: '4px 8px', fontSize: 12.5, color: 'var(--color-text-muted)' }}
                    onClick={() => setShowManualQr((prev) => !prev)}
                  >
                    {showManualQr ? 'Ẩn nhập mã dự phòng' : 'Camera không quét được? Nhập mã thủ công'}
                  </button>
                  {showManualQr && (
                    <div
                      style={{
                        display: 'flex',
                        gap: 8,
                        flexWrap: 'wrap',
                        alignItems: 'center',
                        marginTop: 10,
                      }}
                    >
                      <input
                        type="text"
                        className="form-input"
                        style={{ flex: 1, minWidth: 220 }}
                        placeholder="Nhập mã xác thực QR"
                        value={manualQrInput}
                        disabled={Boolean(inAppBrowser) || startingSession || win.activePhase === 'CLOSED'}
                        onChange={(e) => setManualQrInput(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') {
                            e.preventDefault();
                            if (
                              manualQrInput.trim() &&
                              !inAppBrowser &&
                              !startingSession &&
                              win.activePhase !== 'CLOSED'
                            ) {
                              beginAttendanceSession(extractQrPayload(manualQrInput));
                            }
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="btn btn-outline btn-sm"
                        disabled={
                          Boolean(inAppBrowser) ||
                          !manualQrInput.trim() ||
                          startingSession ||
                          win.activePhase === 'CLOSED'
                        }
                        onClick={() => beginAttendanceSession(extractQrPayload(manualQrInput))}
                      >
                        {startingSession ? 'Đang kiểm tra...' : 'Xác nhận mã QR'}
                      </button>
                    </div>
                  )}
                </div>
              </div>
            ) : (
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 12 }}>
                <p style={{ margin: 0, fontSize: 14, color: 'var(--color-text-secondary)' }}>
                  Sự kiện ngoài trời sử dụng Định vị GPS và Xác thực khuôn mặt 2 khung hình.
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
                Bước 2/2: Chụp xác thực khuôn mặt &amp; Liveness (Còn {remainingAttempts}/3 lượt thử)
              </h3>
              <div style={{ fontSize: 12.5, color: 'var(--color-text-muted)', marginTop: 2 }}>
                Phiên: <strong>{phaseLabelVN(session.check_type)}</strong> | Tự động đóng sau{' '}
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
                  opacity: cameraState.active ? 1 : 0,
                  pointerEvents: cameraState.active ? 'auto' : 'none',
                }}
              />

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
                    inset: 0,
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'center',
                    justifyContent: 'flex-end',
                    gap: 10,
                    padding: '18px 16px',
                    color: 'rgba(255,255,255,0.94)',
                    fontSize: 13.5,
                    textAlign: 'center',
                    zIndex: 3,
                  }}
                >
                  <button type="button" className="btn btn-primary btn-sm" onClick={startCamera}>
                    Bật Camera trước ngay
                  </button>
                  <span>Đưa khuôn mặt vào khung bầu dục để xác thực</span>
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
                    {verifying ? 'Đang xác thực khuôn mặt...' : 'Chụp bước 2 & Gửi điểm danh'}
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
            borderColor:
              doneState.kind === 'VALID'
                ? 'var(--color-success-border)'
                : doneState.kind === 'RETRY' || doneState.kind === 'INVALID'
                ? '#FECACA'
                : '#FDE68A',
            background:
              doneState.kind === 'VALID'
                ? 'var(--color-success-bg)'
                : doneState.kind === 'RETRY' || doneState.kind === 'INVALID'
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
                  : doneState.kind === 'RETRY' || doneState.kind === 'INVALID'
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
