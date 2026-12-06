import { useState, useEffect } from 'react';
import { KmaApi, isProtectedMediaUrl } from '../core/api.js';
import { KMA_CONFIG } from '../core/config.js';

function resolveNonProtectedSrc(rawSrc) {
  if (!rawSrc || typeof rawSrc !== 'string') return '';
  const trimmed = rawSrc.trim();
  if (trimmed.startsWith('/uploads/')) {
    const apiBase = (KMA_CONFIG.API_BASE_URL || '/api').trim();
    if (apiBase && apiBase !== '/api' && /^https?:\/\//i.test(apiBase)) {
      return `${apiBase.replace(/\/api\/?$/, '')}${trimmed}`;
    }
  }
  return trimmed;
}

const MAX_BLOB_CACHE = 120;
let _cacheEpoch = 0;
const _blobUrlCache = new Map(); // cacheKey -> objectUrl
const _activeRefs = new Map(); // cacheKey -> active mounted ref count
const _inFlightFetches = new Map(); // cacheKey -> Promise<string>
const _inFlightControllers = new Map(); // cacheKey -> AbortController

function safeRevoke(url) {
  if (!url) return;
  try {
    URL.revokeObjectURL(url);
  } catch {
    // ignore revoke errors
  }
}

export function clearProtectedImageCache() {
  _cacheEpoch += 1;
  for (const controller of _inFlightControllers.values()) {
    try {
      controller.abort();
    } catch {
      // ignore abort errors
    }
  }
  _inFlightControllers.clear();
  _inFlightFetches.clear();
  for (const url of _blobUrlCache.values()) {
    safeRevoke(url);
  }
  _blobUrlCache.clear();
  _activeRefs.clear();
}

function retainKey(cacheKey) {
  _activeRefs.set(cacheKey, (_activeRefs.get(cacheKey) || 0) + 1);
}

function releaseKey(cacheKey) {
  const next = (_activeRefs.get(cacheKey) || 0) - 1;
  if (next <= 0) {
    _activeRefs.delete(cacheKey);
  } else {
    _activeRefs.set(cacheKey, next);
  }
}

function evictUnmountedLru() {
  if (_blobUrlCache.size < MAX_BLOB_CACHE) return;
  for (const [key, url] of _blobUrlCache.entries()) {
    if ((_activeRefs.get(key) || 0) === 0) {
      _blobUrlCache.delete(key);
      safeRevoke(url);
      if (_blobUrlCache.size < MAX_BLOB_CACHE) break;
    }
  }
}

function getCachedProtectedUrl(src, thumbSize) {
  const cacheKey = `${src}|${thumbSize ?? ''}`;
  const cached = _blobUrlCache.get(cacheKey);
  if (cached) {
    // Refresh LRU order
    _blobUrlCache.delete(cacheKey);
    _blobUrlCache.set(cacheKey, cached);
    return Promise.resolve(cached);
  }
  if (_inFlightFetches.has(cacheKey)) {
    return _inFlightFetches.get(cacheKey);
  }

  const fetchEpoch = _cacheEpoch;
  const controller = new AbortController();
  _inFlightControllers.set(cacheKey, controller);

  const promise = KmaApi.fetchProtectedBlob(src, controller.signal, thumbSize)
    .then((blob) => {
      const objectUrl = URL.createObjectURL(blob);
      if (fetchEpoch !== _cacheEpoch) {
        safeRevoke(objectUrl);
        throw new Error('Stale protected image fetch discarded');
      }
      evictUnmountedLru();
      _blobUrlCache.set(cacheKey, objectUrl);
      return objectUrl;
    })
    .finally(() => {
      if (_inFlightControllers.get(cacheKey) === controller) {
        _inFlightControllers.delete(cacheKey);
      }
      if (_inFlightFetches.get(cacheKey) === promise) {
        _inFlightFetches.delete(cacheKey);
      }
    });

  _inFlightFetches.set(cacheKey, promise);
  return promise;
}

/**
 * Renders images that may live behind `/api/media/...` (SEC-03) by fetching
 * with the current Bearer JWT and caching scoped Blob URLs (never leaking tokens in URLs,
 * guarded by cacheEpoch against stale cross-account leaks, and ref-counted against premature eviction).
 */
export default function ProtectedImage({
  src,
  alt = '',
  thumbSize = null,
  style,
  className,
  fallback = null,
  onClick,
}) {
  const [resolvedUrl, setResolvedUrl] = useState(() => {
    if (!src) return '';
    if (!isProtectedMediaUrl(src)) return resolveNonProtectedSrc(src);
    return _blobUrlCache.get(`${src}|${thumbSize ?? ''}`) || '';
  });
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    setFailed(false);
    if (!src) {
      setResolvedUrl('');
      return undefined;
    }
    if (!isProtectedMediaUrl(src)) {
      setResolvedUrl(resolveNonProtectedSrc(src));
      return undefined;
    }

    const cacheKey = `${src}|${thumbSize ?? ''}`;
    retainKey(cacheKey);

    const existing = _blobUrlCache.get(cacheKey);
    if (existing) {
      setResolvedUrl(existing);
      return () => {
        releaseKey(cacheKey);
      };
    }

    let cancelled = false;
    getCachedProtectedUrl(src, thumbSize)
      .then((objectUrl) => {
        if (!cancelled) setResolvedUrl(objectUrl);
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });

    return () => {
      cancelled = true;
      releaseKey(cacheKey);
    };
  }, [src, thumbSize]);

  if (!src || failed || !resolvedUrl) {
    return fallback;
  }

  return (
    <img
      src={resolvedUrl}
      alt={alt}
      style={style}
      className={className}
      onClick={onClick}
    />
  );
}
