/**
 * KMA Hub — HTTP Client dùng chung cho toàn bộ Frontend (Hardened SEC-03, SEC-15, PUB-01a)
 * Access Token kept strictly in module memory; HttpOnly Refresh Cookie rotates silently on 401.
 * File: src/core/api.js
 */
import { KMA_CONFIG } from './config.js';

let inMemoryAccessToken = null;
let refreshInFlightPromise = null;

export function setAccessToken(token) {
  inMemoryAccessToken = token && typeof token === 'string' && token.trim() ? token.trim() : null;
}

export function getAccessToken() {
  return inMemoryAccessToken || '';
}

export function clearAccessToken() {
  inMemoryAccessToken = null;
}

const LEGACY_AUTH_KEYS = Array.from(
  new Set([
    ...Object.values(KMA_CONFIG.STORAGE_KEYS || {}),
    'kma_access_token',
    'kma_user',
  ])
);

export function clearLegacyAuthStorage() {
  if (typeof window === 'undefined') return;
  for (const type of ['localStorage', 'sessionStorage']) {
    try {
      const store = window[type];
      if (!store) continue;
      for (const key of LEGACY_AUTH_KEYS) {
        store.removeItem(key);
      }
    } catch {
      // ignore restricted storage environments
    }
  }
}

function getBaseUrl() {
  return KMA_CONFIG.API_BASE_URL || '/api';
}

function getAuthHeaders(extraHeaders = {}) {
  const token = getAccessToken();
  const headers = { ...extraHeaders };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

function normalizeProtectedMediaUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (trimmed.startsWith('/api/media/')) {
    return trimmed;
  }
  const legacyMatch = trimmed.match(/^\/uploads\/(faces|evidences|attendance)\/([0-9a-f]{32}\.(jpg|png|webp))$/);
  if (legacyMatch) {
    return `/api/media/${legacyMatch[1]}/${legacyMatch[2]}`;
  }
  return trimmed;
}

export function isProtectedMediaUrl(rawUrl) {
  const norm = normalizeProtectedMediaUrl(rawUrl);
  return norm.startsWith('/api/media/');
}

function isSafeExternalOrRelativeUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  return /^\/(?!\/)/.test(trimmed) || /^https?:\/\//i.test(trimmed);
}

function extractErrorMessage(data, fallback) {
  if (!data) return fallback;
  const raw = data.detail !== undefined ? data.detail : data.message;
  if (typeof raw === 'string' && raw.trim()) return raw.trim();
  if (Array.isArray(raw)) {
    const parts = raw
      .map((item) => {
        if (typeof item === 'string') return item;
        if (item && typeof item === 'object') {
          const msg = item.msg || item.message || '';
          const loc = Array.isArray(item.loc)
            ? item.loc.filter((seg) => seg !== 'body' && seg !== 'query').join('.')
            : '';
          if (loc && msg) return `${loc}: ${msg}`;
          return msg;
        }
        return '';
      })
      .filter(Boolean);
    if (parts.length > 0) return parts.join('; ');
  }
  if (raw && typeof raw === 'object') {
    if (typeof raw.message === 'string' && raw.message.trim()) return raw.message.trim();
    if (typeof raw.detail === 'string' && raw.detail.trim()) return raw.detail.trim();
  }
  return fallback;
}

let lastUnauthorizedDispatchAt = 0;

export function resetUnauthorizedCooldown() {
  lastUnauthorizedDispatchAt = 0;
}

const DEFAULT_JSON_TIMEOUT_MS = 20000;
const DEFAULT_TRANSFER_TIMEOUT_MS = 120000;
const DEFAULT_MEDIA_TIMEOUT_MS = 20000;
const GATEWAY_TUNNEL_ERROR_MSG =
  'Máy chủ đang khởi động lại hoặc kết nối đường hầm tạm gián đoạn. Vui lòng thử lại sau giây lát.';

function isJsonContentType(contentType) {
  const lower = String(contentType || '').toLowerCase();
  return lower.includes('application/json') || lower.includes('+json');
}

function isGatewayOrTunnelStatus(status) {
  return status === 502 || status === 503 || status === 504 || (status >= 520 && status <= 526);
}

function isUnauthorizedExemptEndpoint(endpoint) {
  const path = String(endpoint || '').split('?')[0];
  return (
    path === '/auth/login' ||
    path === '/auth/refresh' ||
    path === '/auth/logout' ||
    path === '/auth/logout-all' ||
    path.startsWith('/events/public/')
  );
}

function isRefreshExemptEndpoint(endpoint) {
  const path = String(endpoint || '').split('?')[0];
  return (
    path === '/auth/login' ||
    path === '/auth/refresh' ||
    path === '/auth/logout' ||
    path === '/auth/logout-all' ||
    path.startsWith('/events/public/')
  );
}

export function isAbortError(err) {
  return Boolean(err && (err.isAbort || err.name === 'AbortError'));
}

function createAbortError() {
  const err = new Error('Yêu cầu đã bị hủy.');
  err.name = 'AbortError';
  err.isAbort = true;
  return err;
}

function createAbortContext(externalSignal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;
  let externalAborted = false;
  let timerId = null;

  const onExternalAbort = () => {
    externalAborted = true;
    controller.abort();
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      externalAborted = true;
      controller.abort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  if (!externalAborted && Number.isFinite(timeoutMs) && timeoutMs > 0) {
    timerId = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
  }

  const cleanup = () => {
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  };

  return {
    signal: controller.signal,
    isTimedOut: () => timedOut,
    isExternalAborted: () => externalAborted || Boolean(externalSignal?.aborted),
    cleanup,
  };
}

function normalizeFetchError(err, abortCtx) {
  if (abortCtx?.isExternalAborted()) {
    return createAbortError();
  }
  if (abortCtx?.isTimedOut()) {
    const timeoutErr = new Error('Kết nối tới máy chủ quá thời gian quy định. Vui lòng thử lại.');
    timeoutErr.isTimeout = true;
    return timeoutErr;
  }
  if (isAbortError(err)) {
    err.isAbort = true;
    return err;
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    const offlineErr = new Error('Thiết bị đang ngoại tuyến. Vui lòng kiểm tra kết nối mạng và thử lại.');
    offlineErr.isOffline = true;
    return offlineErr;
  }
  if (err instanceof TypeError) {
    const netErr = new Error('Không thể kết nối tới máy chủ. Vui lòng kiểm tra mạng và thử lại.');
    netErr.isNetworkError = true;
    return netErr;
  }
  return err instanceof Error ? err : new Error(String(err || 'Lỗi kết nối máy chủ.'));
}

function dispatchAuthStatusEvents(status, endpoint, msg, skipAuthEvents = false) {
  if (skipAuthEvents || typeof window === 'undefined') return;
  if (status === 401 && !isUnauthorizedExemptEndpoint(endpoint)) {
    const now = Date.now();
    if (now - lastUnauthorizedDispatchAt < 2500) return;
    lastUnauthorizedDispatchAt = now;
    window.dispatchEvent(
      new CustomEvent('kma:unauthorized', {
        detail: {
          message: 'Phiên đăng nhập đã hết hạn, vui lòng đăng nhập lại.',
        },
      })
    );
    return;
  }
  if (status === 403) {
    const lower = String(msg || '').toLowerCase();
    if (
      lower.includes('must_change_password') ||
      lower.includes('đổi mật khẩu') ||
      lower.includes('mật khẩu mặc định')
    ) {
      window.dispatchEvent(new CustomEvent('kma:must-change-pw'));
    }
  }
}

function resolveMediaFetchUrl(normUrl) {
  const base = getBaseUrl();
  if (base === '/api') return normUrl;
  return `${base.replace(/\/api\/?$/, '')}${normUrl}`;
}

/**
 * Single-flight silent refresh using the HttpOnly refresh cookie (`POST /api/auth/refresh`).
 * Returns `{ access_token, user }` on success, or `null` when no valid refresh session exists.
 */
export async function refreshAccessToken() {
  if (refreshInFlightPromise) {
    return refreshInFlightPromise;
  }

  refreshInFlightPromise = (async () => {
    const abortCtx = createAbortContext(null, DEFAULT_JSON_TIMEOUT_MS);
    try {
      const response = await fetch(`${getBaseUrl()}/auth/refresh`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        signal: abortCtx.signal,
      });

      const contentType = response.headers.get('content-type') || '';
      const isJson = isJsonContentType(contentType);
      const data = isJson ? await response.json().catch(() => null) : null;

      if (!response.ok || !data?.access_token) {
        if (response.status === 401 || response.status === 403) {
          clearAccessToken();
        }
        return null;
      }

      setAccessToken(data.access_token);
      if (typeof window !== 'undefined') {
        window.dispatchEvent(
          new CustomEvent('kma:token-refreshed', {
            detail: {
              access_token: data.access_token,
              user: data.user || null,
            },
          })
        );
      }
      return {
        access_token: data.access_token,
        user: data.user || null,
      };
    } catch {
      return null;
    } finally {
      abortCtx.cleanup();
      refreshInFlightPromise = null;
    }
  })();

  return refreshInFlightPromise;
}

async function request(endpoint, options = {}, _isRetry = false) {
  const isFormData = options.body instanceof FormData;
  const {
    signal,
    timeoutMs = isFormData ? DEFAULT_TRANSFER_TIMEOUT_MS : DEFAULT_JSON_TIMEOUT_MS,
    skipAuthEvents = false,
    skipRefreshRetry = false,
    method = 'GET',
    headers: extraHeaders,
    body,
  } = options;
  const defaultHeaders = isFormData ? {} : { 'Content-Type': 'application/json' };
  const abortCtx = createAbortContext(signal, timeoutMs);

  let response;
  try {
    response = await fetch(`${getBaseUrl()}${endpoint}`, {
      method,
      credentials: 'include',
      headers: getAuthHeaders({ ...defaultHeaders, ...(extraHeaders || {}) }),
      body,
      signal: abortCtx.signal,
    });

    const contentType = response.headers.get('content-type') || '';
    const isJson = isJsonContentType(contentType);

    if (!response.ok) {
      if (abortCtx.isExternalAborted()) {
        throw createAbortError();
      }
      if (
        response.status === 401 &&
        !_isRetry &&
        !skipRefreshRetry &&
        !isRefreshExemptEndpoint(endpoint)
      ) {
        abortCtx.cleanup();
        const refreshed = await refreshAccessToken();
        if (refreshed?.access_token) {
          return request(endpoint, options, true);
        }
      }

      const data = isJson ? await response.json().catch(() => null) : null;
      if (abortCtx.isExternalAborted()) {
        throw createAbortError();
      }
      const fallbackMsg = isGatewayOrTunnelStatus(response.status)
        ? GATEWAY_TUNNEL_ERROR_MSG
        : `Lỗi kết nối máy chủ (${response.status})`;
      const msg = extractErrorMessage(data, fallbackMsg);
      dispatchAuthStatusEvents(response.status, endpoint, msg, skipAuthEvents);
      const err = new Error(msg);
      err.status = response.status;
      err.data = data;
      throw err;
    }

    if (response.status === 204) {
      return null;
    }

    if (!isJson) {
      const err = new Error(
        'Máy chủ trả về phản hồi không đúng định dạng JSON. Vui lòng kiểm tra kết nối mạng và thử lại.'
      );
      err.status = response.status;
      throw err;
    }

    let data;
    try {
      data = await response.json();
    } catch (parseErr) {
      if (abortCtx.isExternalAborted() || abortCtx.isTimedOut()) {
        throw normalizeFetchError(parseErr, abortCtx);
      }
      const err = new Error('Không thể đọc dữ liệu JSON từ máy chủ. Vui lòng thử lại.');
      err.status = response.status;
      throw err;
    }
    return data;
  } catch (err) {
    if (err && typeof err === 'object' && 'status' in err) {
      throw err;
    }
    throw normalizeFetchError(err, abortCtx);
  } finally {
    abortCtx.cleanup();
  }
}

export const KmaApi = {
  get(endpoint, options = {}) {
    return request(endpoint, { ...options, method: 'GET' });
  },
  post(endpoint, payload = {}, options = {}) {
    return request(endpoint, { ...options, method: 'POST', body: JSON.stringify(payload) });
  },
  put(endpoint, payload = {}, options = {}) {
    return request(endpoint, { ...options, method: 'PUT', body: JSON.stringify(payload) });
  },
  patch(endpoint, payload = {}, options = {}) {
    return request(endpoint, { ...options, method: 'PATCH', body: JSON.stringify(payload) });
  },
  del(endpoint, options = {}) {
    return request(endpoint, { ...options, method: 'DELETE' });
  },
  uploadForm(endpoint, formData, options = {}) {
    return request(endpoint, {
      timeoutMs: DEFAULT_TRANSFER_TIMEOUT_MS,
      ...options,
      method: 'POST',
      body: formData,
    });
  },
  async downloadFile(endpoint, fallbackFilename = 'download.xlsx', options = {}, _isRetry = false) {
    const {
      signal,
      timeoutMs = DEFAULT_TRANSFER_TIMEOUT_MS,
      skipAuthEvents = false,
      skipRefreshRetry = false,
    } = options;
    const abortCtx = createAbortContext(signal, timeoutMs);

    try {
      const response = await fetch(`${getBaseUrl()}${endpoint}`, {
        method: 'GET',
        credentials: 'include',
        headers: getAuthHeaders(),
        signal: abortCtx.signal,
      });
      const contentType = String(response.headers.get('content-type') || '').toLowerCase();
      if (!response.ok) {
        if (abortCtx.isExternalAborted()) {
          throw createAbortError();
        }
        if (
          response.status === 401 &&
          !_isRetry &&
          !skipRefreshRetry &&
          !isRefreshExemptEndpoint(endpoint)
        ) {
          abortCtx.cleanup();
          const refreshed = await refreshAccessToken();
          if (refreshed?.access_token) {
            return KmaApi.downloadFile(endpoint, fallbackFilename, options, true);
          }
        }
        const data = isJsonContentType(contentType) ? await response.json().catch(() => null) : null;
        if (abortCtx.isExternalAborted()) {
          throw createAbortError();
        }
        const fallbackMsg = isGatewayOrTunnelStatus(response.status)
          ? GATEWAY_TUNNEL_ERROR_MSG
          : `Không thể tải tệp (${response.status}).`;
        const msg = extractErrorMessage(data, fallbackMsg);
        dispatchAuthStatusEvents(response.status, endpoint, msg, skipAuthEvents);
        const err = new Error(msg);
        err.status = response.status;
        throw err;
      }
      if (contentType.includes('text/html') || isJsonContentType(contentType)) {
        const data = isJsonContentType(contentType) ? await response.json().catch(() => null) : null;
        const fallbackMsg =
          'Máy chủ trả về phản hồi không phải tệp tải xuống hợp lệ. Vui lòng thử lại hoặc đăng nhập lại.';
        const err = new Error(extractErrorMessage(data, fallbackMsg));
        err.status = response.status;
        err.data = data;
        throw err;
      }
      let filename = fallbackFilename;
      const disposition = response.headers.get('Content-Disposition') || '';
      const utf8Match = disposition.match(/filename\*\s*=\s*UTF-8''([^;\n]+)/i);
      const asciiMatch = disposition.match(/filename\s*=\s*"?([^";\n]+)"?/i);
      if (utf8Match?.[1]) {
        try {
          filename = decodeURIComponent(utf8Match[1].trim());
        } catch {
          filename = utf8Match[1].trim();
        }
      } else if (asciiMatch?.[1]) {
        filename = asciiMatch[1].trim();
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      setTimeout(() => URL.revokeObjectURL(url), 10000);
    } catch (err) {
      if (err && typeof err === 'object' && 'status' in err) {
        throw err;
      }
      throw normalizeFetchError(err, abortCtx);
    } finally {
      abortCtx.cleanup();
    }
  },
  async fetchProtectedBlob(rawUrl, signalOrOptions = null, thumbSizeArg = null, extraOptions = {}, _isRetry = false) {
    const norm = normalizeProtectedMediaUrl(rawUrl);
    if (!norm) throw new Error('Đường dẫn ảnh không hợp lệ.');

    const isPlainOptions =
      Boolean(signalOrOptions) &&
      typeof signalOrOptions === 'object' &&
      !(typeof signalOrOptions.aborted === 'boolean' && typeof signalOrOptions.addEventListener === 'function');
    const opts = isPlainOptions
      ? signalOrOptions
      : { ...(extraOptions || {}), signal: signalOrOptions || extraOptions?.signal };
    const thumbSize = isPlainOptions ? opts.thumbSize ?? thumbSizeArg : thumbSizeArg;
    const {
      signal,
      timeoutMs = DEFAULT_MEDIA_TIMEOUT_MS,
      skipAuthEvents = false,
      skipRefreshRetry = false,
    } = opts;

    const baseTarget = resolveMediaFetchUrl(norm);
    const targetUrl =
      thumbSize && !baseTarget.includes('?') ? `${baseTarget}?size=${encodeURIComponent(thumbSize)}` : baseTarget;
    const abortCtx = createAbortContext(signal, timeoutMs);

    try {
      const response = await fetch(targetUrl, {
        method: 'GET',
        credentials: 'include',
        headers: getAuthHeaders(),
        signal: abortCtx.signal,
      });
      if (!response.ok) {
        if (abortCtx.isExternalAborted()) {
          throw createAbortError();
        }
        if (response.status === 401 && !_isRetry && !skipRefreshRetry) {
          abortCtx.cleanup();
          const refreshed = await refreshAccessToken();
          if (refreshed?.access_token) {
            return KmaApi.fetchProtectedBlob(rawUrl, signalOrOptions, thumbSizeArg, extraOptions, true);
          }
        }
        if (response.status === 401) {
          dispatchAuthStatusEvents(response.status, norm, '', skipAuthEvents);
        }
        const msg = isGatewayOrTunnelStatus(response.status)
          ? GATEWAY_TUNNEL_ERROR_MSG
          : `Không thể tải ảnh bảo mật (${response.status}).`;
        const err = new Error(msg);
        err.status = response.status;
        throw err;
      }
      const contentType = String(response.headers.get('content-type') || '').trim().toLowerCase();
      if (!contentType.startsWith('image/')) {
        const err = new Error('Tệp phản hồi không phải định dạng ảnh hợp lệ.');
        err.status = response.status;
        throw err;
      }
      return await response.blob();
    } catch (err) {
      if (err && typeof err === 'object' && 'status' in err) {
        throw err;
      }
      throw normalizeFetchError(err, abortCtx);
    } finally {
      abortCtx.cleanup();
    }
  },
  async openProtectedMedia(rawUrl, options = {}) {
    if (!rawUrl || typeof rawUrl !== 'string') return;
    const trimmed = rawUrl.trim();
    if (!isProtectedMediaUrl(trimmed)) {
      if (!isSafeExternalOrRelativeUrl(trimmed)) {
        throw new Error('Đường dẫn tài nguyên không hợp lệ hoặc không an toàn.');
      }
      window.open(trimmed, '_blank', 'noopener,noreferrer');
      return;
    }
    // Open blank tab synchronously without 'noopener' feature string (which forces null return per HTML spec)
    const popup = window.open('', '_blank');
    if (popup) {
      try {
        popup.opener = null;
      } catch {
        // ignore cross-context restriction
      }
    }
    try {
      const blob = await KmaApi.fetchProtectedBlob(trimmed, options);
      const objectUrl = URL.createObjectURL(blob);
      let revoked = false;
      const revokeOnce = () => {
        if (revoked) return;
        revoked = true;
        URL.revokeObjectURL(objectUrl);
      };
      const fallbackTimer = setTimeout(revokeOnce, 300000);
      if (popup && !popup.closed) {
        try {
          popup.addEventListener(
            'beforeunload',
            () => {
              clearTimeout(fallbackTimer);
              revokeOnce();
            },
            { once: true }
          );
        } catch {
          // ignore cross-context listener restriction; fallback timeout will clean up
        }
        popup.location.replace(objectUrl);
      } else {
        const a = document.createElement('a');
        a.href = objectUrl;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
      }
    } catch (err) {
      if (popup && !popup.closed) {
        popup.close();
      }
      throw err;
    }
  },
};

export default KmaApi;
