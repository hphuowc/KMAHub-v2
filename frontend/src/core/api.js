/**
 * KMA Hub — HTTP Client dùng chung cho toàn bộ Frontend (Hardened SEC-03 & SEC-15)
 * File: src/core/api.js
 */
import { KMA_CONFIG } from './config.js';

function getBaseUrl() {
  return KMA_CONFIG.API_BASE_URL || '/api';
}

function getAuthHeaders(extraHeaders = {}) {
  const tokenKey = KMA_CONFIG.STORAGE_KEYS.TOKEN || 'kma_access_token';
  const token = sessionStorage.getItem(tokenKey) || localStorage.getItem(tokenKey);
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

function dispatchAuthStatusEvents(status, endpoint, msg) {
  if (typeof window === 'undefined') return;
  if (status === 401 && !String(endpoint || '').startsWith('/auth/login')) {
    window.dispatchEvent(new CustomEvent('kma:unauthorized'));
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

async function request(endpoint, options = {}) {
  const isFormData = options.body instanceof FormData;
  const defaultHeaders = isFormData ? {} : { 'Content-Type': 'application/json' };
  const response = await fetch(`${getBaseUrl()}${endpoint}`, {
    method: options.method || 'GET',
    headers: getAuthHeaders({ ...defaultHeaders, ...(options.headers || {}) }),
    body: options.body,
  });

  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const msg = extractErrorMessage(data, `Lỗi kết nối máy chủ (${response.status})`);
    dispatchAuthStatusEvents(response.status, endpoint, msg);
    const err = new Error(msg);
    err.status = response.status;
    err.data = data;
    throw err;
  }
  return data;
}

export const KmaApi = {
  get(endpoint) {
    return request(endpoint, { method: 'GET' });
  },
  post(endpoint, payload = {}) {
    return request(endpoint, { method: 'POST', body: JSON.stringify(payload) });
  },
  put(endpoint, payload = {}) {
    return request(endpoint, { method: 'PUT', body: JSON.stringify(payload) });
  },
  patch(endpoint, payload = {}) {
    return request(endpoint, { method: 'PATCH', body: JSON.stringify(payload) });
  },
  del(endpoint) {
    return request(endpoint, { method: 'DELETE' });
  },
  uploadForm(endpoint, formData) {
    return request(endpoint, { method: 'POST', body: formData });
  },
  async downloadFile(endpoint, fallbackFilename = 'download.xlsx') {
    const response = await fetch(`${getBaseUrl()}${endpoint}`, {
      method: 'GET',
      headers: getAuthHeaders(),
    });
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      const msg = extractErrorMessage(data, `Không thể tải tệp (${response.status}).`);
      dispatchAuthStatusEvents(response.status, endpoint, msg);
      const err = new Error(msg);
      err.status = response.status;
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
  },
  async fetchProtectedBlob(rawUrl, signal, thumbSize = null) {
    const norm = normalizeProtectedMediaUrl(rawUrl);
    if (!norm) throw new Error('Đường dẫn ảnh không hợp lệ.');
    const baseTarget = resolveMediaFetchUrl(norm);
    const targetUrl =
      thumbSize && !baseTarget.includes('?') ? `${baseTarget}?size=${encodeURIComponent(thumbSize)}` : baseTarget;
    const response = await fetch(targetUrl, {
      method: 'GET',
      headers: getAuthHeaders(),
      signal,
    });
    if (!response.ok) {
      if (response.status === 401) {
        dispatchAuthStatusEvents(response.status, norm, '');
      }
      const err = new Error(`Không thể tải ảnh bảo mật (${response.status}).`);
      err.status = response.status;
      throw err;
    }
    return response.blob();
  },
  async openProtectedMedia(rawUrl) {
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
      const blob = await KmaApi.fetchProtectedBlob(trimmed);
      const objectUrl = URL.createObjectURL(blob);
      if (popup && !popup.closed) {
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
      setTimeout(() => URL.revokeObjectURL(objectUrl), 60000);
    } catch (err) {
      if (popup && !popup.closed) {
        popup.close();
      }
      throw err;
    }
  },
};

export default KmaApi;
