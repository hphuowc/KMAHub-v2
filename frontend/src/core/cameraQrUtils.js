/**
 * KMA Hub — Pure Camera & QR Utilities (extracted from student/AttendancePage)
 * File: src/core/cameraQrUtils.js
 */

const IN_APP_BROWSER_RE = /(zalo|fban|fbav|fb_iab|messenger|instagram|bytedance|tiktok|line\/)/i;

export function detectInAppBrowser() {
  if (typeof navigator === 'undefined') return '';
  const ua = navigator.userAgent || '';
  const m = ua.match(IN_APP_BROWSER_RE);
  return m ? m[0] : '';
}

export function detectMobileOs() {
  if (typeof navigator === 'undefined') return 'other';
  const ua = navigator.userAgent || '';
  if (/iPad|iPhone|iPod/i.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)) {
    return 'ios';
  }
  if (/Android/i.test(ua)) {
    return 'android';
  }
  return 'other';
}

export function getPermissionTroubleshootingText(kind = 'camera') {
  const os = detectMobileOs();
  if (kind === 'gps') {
    if (os === 'ios') {
      return 'Trên iPhone (Safari): Mở Cài đặt (Settings) → Quyền riêng tư & Bảo mật → Dịch vụ định vị → Trang web Safari → chọn "Khi dùng ứng dụng" và bật "Vị trí chính xác", sau đó tải lại trang.';
    }
    if (os === 'android') {
      return 'Trên Android (Chrome): Chạm biểu tượng khóa/cài đặt trên thanh địa chỉ → Quyền (Permissions) → Vị trí (Location) → Cho phép, đồng thời bật Vị trí (GPS) trên thanh trạng thái điện thoại.';
    }
    return 'Hãy bấm biểu tượng khóa/cài đặt trên thanh địa chỉ trình duyệt → Quyền Vị trí (Location) → Cho phép rồi bấm "Làm mới GPS".';
  }
  if (os === 'ios') {
    return 'Trên iPhone (Safari): Chạm biểu tượng "aA" hoặc cài đặt bên trái thanh địa chỉ → Cài đặt trang web → Camera → Cho phép (hoặc Cài đặt máy → Safari → Camera → Cho phép), sau đó tải lại trang.';
  }
  if (os === 'android') {
    return 'Trên Android (Chrome): Chạm biểu tượng khóa/cài đặt trên thanh địa chỉ → Quyền (Permissions) → Camera → Cho phép, rồi thử lại.';
  }
  return 'Hãy bấm biểu tượng khóa/cài đặt trên thanh địa chỉ trình duyệt → Camera → Cho phép rồi thử lại.';
}

export function isCameraSecureContext() {
  if (typeof window === 'undefined') return true;
  if (window.isSecureContext) return true;
  const host = window.location?.hostname || '';
  return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

export function describeCameraError(err, secure) {
  if (!secure || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    return 'Trình duyệt di động khóa quyền Camera trên địa chỉ HTTP (http://...). Hãy mở trang bằng HTTPS (https://...) để hệ thống hỏi quyền Camera.';
  }
  const name = err?.name || '';
  const msg = String(err?.message || err || '');
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || /denied|permission/i.test(msg)) {
    return `Quyền Camera đang bị từ chối. ${getPermissionTroubleshootingText('camera')}`;
  }
  if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
    return 'Không tìm thấy thiết bị Camera khả dụng trên máy.';
  }
  if (name === 'NotReadableError' || name === 'TrackStartError') {
    return 'Camera đang được ứng dụng hoặc tab khác sử dụng. Hãy đóng ứng dụng camera khác rồi bấm thử lại.';
  }
  if (name === 'OverconstrainedError') {
    return 'Không tương thích độ phân giải camera. Vui lòng thử bấm lại nút bật Camera.';
  }
  return `Không mở được Camera (${msg || 'lỗi không xác định'}). Vui lòng kiểm tra quyền Camera trên trình duyệt.`;
}

export async function openFrontCameraStream() {
  const attempts = [
    { video: { facingMode: { ideal: 'user' }, width: { ideal: 960 }, height: { ideal: 720 } }, audio: false },
    { video: { facingMode: { ideal: 'user' }, width: { ideal: 640 }, height: { ideal: 480 } }, audio: false },
    { video: { facingMode: 'user' }, audio: false },
    { video: true, audio: false },
  ];
  let lastErr = null;
  for (const constraints of attempts) {
    try {
      return await navigator.mediaDevices.getUserMedia(constraints);
    } catch (err) {
      lastErr = err;
      const name = err?.name || '';
      if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
        throw err;
      }
    }
  }
  throw lastErr || new Error('Không thể khởi tạo luồng camera.');
}

export function extractQrPayload(raw) {
  const text = String(raw || '').trim();
  if (!text) return '';
  try {
    if (/^https?:\/\//i.test(text)) {
      const url = new URL(text);
      const qParam =
        url.searchParams.get('qr') ||
        url.searchParams.get('qr_payload') ||
        url.searchParams.get('code') ||
        url.searchParams.get('token');
      if (qParam && qParam.trim()) return qParam.trim();
    }
  } catch {
    // Raw event:slot:hmac payload
  }
  return text;
}

export async function captureCompressedFrame(videoEl, maxDim = 720, quality = 0.90) {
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
