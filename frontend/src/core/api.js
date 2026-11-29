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
  const token = localStorage.getItem(tokenKey) || sessionStorage.getItem(tokenKey);
  const headers = { ...extraHeaders };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

export function normalizeProtectedMediaUrl(rawUrl) {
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
    const msg =
      (data && (data.detail || data.message)) || `Lỗi kết nối máy chủ (${response.status})`;
    throw new Error(msg);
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
      throw new Error((data && (data.detail || data.message)) || `Không thể tải tệp (${response.status}).`);
    }
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fallbackFilename;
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
      throw new Error(`Không thể tải ảnh bảo mật (${response.status}).`);
    }
    return response.blob();
  },
  async openProtectedMedia(rawUrl) {
    if (!rawUrl) return;
    if (!isProtectedMediaUrl(rawUrl)) {
      window.open(rawUrl, '_blank', 'noopener,noreferrer');
      return;
    }
    const blob = await KmaApi.fetchProtectedBlob(rawUrl);
    const objectUrl = URL.createObjectURL(blob);
    window.open(objectUrl, '_blank', 'noopener,noreferrer');
    setTimeout(() => URL.revokeObjectURL(objectUrl), 60000);
  },
};

export default KmaApi;
