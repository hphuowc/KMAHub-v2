import { useState, useEffect } from 'react';
import { KmaApi, isProtectedMediaUrl } from '../core/api.js';

const MAX_BLOB_CACHE = 120;
const _blobUrlCache = new Map(); // cacheKey -> objectUrl
const _inFlightFetches = new Map(); // cacheKey -> Promise<string>

export function clearProtectedImageCache() {
  for (const url of _blobUrlCache.values()) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // ignore revoke errors
    }
  }
  _blobUrlCache.clear();
  _inFlightFetches.clear();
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

  const promise = KmaApi.fetchProtectedBlob(src, undefined, thumbSize)
    .then((blob) => {
      const objectUrl = URL.createObjectURL(blob);
      if (_blobUrlCache.size >= MAX_BLOB_CACHE) {
        const oldestKey = _blobUrlCache.keys().next().value;
        if (oldestKey !== undefined) {
          const oldUrl = _blobUrlCache.get(oldestKey);
          _blobUrlCache.delete(oldestKey);
          if (oldUrl) {
            try {
              URL.revokeObjectURL(oldUrl);
            } catch {
              // ignore
            }
          }
        }
      }
      _blobUrlCache.set(cacheKey, objectUrl);
      return objectUrl;
    })
    .finally(() => {
      _inFlightFetches.delete(cacheKey);
    });

  _inFlightFetches.set(cacheKey, promise);
  return promise;
}

/**
 * Renders images that may live behind `/api/media/...` (SEC-03) by fetching
 * with the current Bearer JWT and caching scoped Blob URLs (never leaking tokens in URLs,
 * and avoiding StrictMode double-mount abort noise).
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
    if (!isProtectedMediaUrl(src)) return src;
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
      setResolvedUrl(src);
      return undefined;
    }

    const cacheKey = `${src}|${thumbSize ?? ''}`;
    const existing = _blobUrlCache.get(cacheKey);
    if (existing) {
      setResolvedUrl(existing);
      return undefined;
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
