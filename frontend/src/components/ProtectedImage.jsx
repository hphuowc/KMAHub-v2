import { useState, useEffect, useRef } from 'react';
import { KmaApi, isProtectedMediaUrl } from '../core/api.js';
import { resolvePublicAssetSrc } from '../core/dataStore.js';

const MAX_BLOB_CACHE = 120;
const MAX_CONCURRENT_MEDIA_FETCHES = 6;
let _cacheEpoch = 0;
let _activeFetchCount = 0;
const _pendingFetchQueue = [];
const _blobUrlCache = new Map(); // cacheKey -> objectUrl
const _activeRefs = new Map(); // cacheKey -> active mounted ref count
const _inFlightFetches = new Map(); // cacheKey -> Promise<string>
const _inFlightControllers = new Map(); // cacheKey -> AbortController
const _observerCallbacks = new Map(); // Element -> () => void
let _sharedObserver = null;

function getSharedObserver() {
  if (typeof window === 'undefined' || typeof window.IntersectionObserver !== 'function') {
    return null;
  }
  if (!_sharedObserver) {
    _sharedObserver = new window.IntersectionObserver(
      (entries) => {
        for (const entry of entries) {
          if (entry.isIntersecting) {
            const cb = _observerCallbacks.get(entry.target);
            if (cb) {
              _observerCallbacks.delete(entry.target);
              _sharedObserver.unobserve(entry.target);
              cb();
            }
          }
        }
      },
      { rootMargin: '200px' }
    );
  }
  return _sharedObserver;
}

function drainFetchQueue() {
  while (_activeFetchCount < MAX_CONCURRENT_MEDIA_FETCHES && _pendingFetchQueue.length > 0) {
    const job = _pendingFetchQueue.shift();
    if (job.epoch !== _cacheEpoch || (_activeRefs.get(job.cacheKey) || 0) === 0) {
      job.reject(new Error('Stale protected image fetch discarded'));
      continue;
    }
    _activeFetchCount += 1;
    job.run();
  }
}

function enqueueProtectedFetch(epoch, cacheKey, taskFn) {
  return new Promise((resolve, reject) => {
    const run = () => {
      if (epoch !== _cacheEpoch || (_activeRefs.get(cacheKey) || 0) === 0) {
        _activeFetchCount = Math.max(0, _activeFetchCount - 1);
        reject(new Error('Stale protected image fetch discarded'));
        drainFetchQueue();
        return;
      }
      Promise.resolve()
        .then(taskFn)
        .then(resolve, reject)
        .finally(() => {
          _activeFetchCount = Math.max(0, _activeFetchCount - 1);
          drainFetchQueue();
        });
    };
    _pendingFetchQueue.push({ run, reject, epoch, cacheKey });
    drainFetchQueue();
  });
}

function safeRevoke(url) {
  if (!url) return;
  try {
    URL.revokeObjectURL(url);
  } catch {
    // ignore revoke errors
  }
}

function evictProtectedCacheKey(cacheKey) {
  const cachedUrl = _blobUrlCache.get(cacheKey);
  if (cachedUrl) {
    _blobUrlCache.delete(cacheKey);
    safeRevoke(cachedUrl);
  }
  const controller = _inFlightControllers.get(cacheKey);
  if (controller) {
    _inFlightControllers.delete(cacheKey);
    try {
      controller.abort();
    } catch {
      // ignore abort errors
    }
  }
  _inFlightFetches.delete(cacheKey);
}

export function clearProtectedImageCache() {
  _cacheEpoch += 1;
  while (_pendingFetchQueue.length > 0) {
    const job = _pendingFetchQueue.shift();
    job.reject(new Error('Protected image cache cleared'));
  }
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
}

function retainKey(cacheKey) {
  _activeRefs.set(cacheKey, (_activeRefs.get(cacheKey) || 0) + 1);
}

function releaseKey(cacheKey) {
  const next = (_activeRefs.get(cacheKey) || 0) - 1;
  if (next <= 0) {
    _activeRefs.delete(cacheKey);
    const controller = _inFlightControllers.get(cacheKey);
    if (controller) {
      _inFlightControllers.delete(cacheKey);
      _inFlightFetches.delete(cacheKey);
      try {
        controller.abort();
      } catch {
        // ignore abort errors
      }
    }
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
  let controller = null;

  const promise = enqueueProtectedFetch(fetchEpoch, cacheKey, () => {
    if (fetchEpoch !== _cacheEpoch || (_activeRefs.get(cacheKey) || 0) === 0) {
      throw new Error('Stale protected image fetch discarded');
    }
    controller = new AbortController();
    _inFlightControllers.set(cacheKey, controller);
    return KmaApi.fetchProtectedBlob(src, controller.signal, thumbSize).then((blob) => {
      const objectUrl = URL.createObjectURL(blob);
      if (fetchEpoch !== _cacheEpoch || controller.signal.aborted) {
        safeRevoke(objectUrl);
        throw new Error('Stale protected image fetch discarded');
      }
      evictUnmountedLru();
      _blobUrlCache.set(cacheKey, objectUrl);
      return objectUrl;
    });
  }).finally(() => {
    if (controller && _inFlightControllers.get(cacheKey) === controller) {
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
 * guarded by cacheEpoch against stale cross-account leaks, ref-counted against premature eviction,
 * lazy-gated with IntersectionObserver, and concurrency-limited via a shared 6-slot queue).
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
  const isProtected = Boolean(src) && isProtectedMediaUrl(src);
  const [resolvedUrl, setResolvedUrl] = useState(() => {
    if (!src) return '';
    if (!isProtectedMediaUrl(src)) return resolvePublicAssetSrc(src);
    return _blobUrlCache.get(`${src}|${thumbSize ?? ''}`) || '';
  });
  const [failed, setFailed] = useState(false);
  const [retryNonce, setRetryNonce] = useState(0);
  const autoRetriedRef = useRef(false);
  const [isVisible, setIsVisible] = useState(() => {
    if (typeof window === 'undefined' || typeof window.IntersectionObserver !== 'function') {
      return true;
    }
    return false;
  });
  const placeholderRef = useRef(null);

  useEffect(() => {
    autoRetriedRef.current = false;
  }, [src, thumbSize]);

  useEffect(() => {
    if (!failed || typeof window === 'undefined') return undefined;
    const handleOnline = () => {
      if (isProtected) {
        evictProtectedCacheKey(`${src}|${thumbSize ?? ''}`);
        setResolvedUrl('');
      }
      setFailed(false);
      setRetryNonce((n) => n + 1);
    };
    window.addEventListener('online', handleOnline);
    return () => window.removeEventListener('online', handleOnline);
  }, [failed, isProtected, src, thumbSize]);

  useEffect(() => {
    if (!src || !isProtectedMediaUrl(src)) return undefined;
    const cacheKey = `${src}|${thumbSize ?? ''}`;
    retainKey(cacheKey);
    return () => {
      releaseKey(cacheKey);
    };
  }, [src, thumbSize]);

  useEffect(() => {
    if (isVisible) return undefined;
    if (!src || !isProtectedMediaUrl(src)) return undefined;
    const cacheKey = `${src}|${thumbSize ?? ''}`;
    if (_blobUrlCache.has(cacheKey)) {
      setIsVisible(true);
      return undefined;
    }
    const el = placeholderRef.current;
    if (!el) return undefined;
    const observer = getSharedObserver();
    if (!observer) {
      setIsVisible(true);
      return undefined;
    }
    _observerCallbacks.set(el, () => setIsVisible(true));
    observer.observe(el);
    return () => {
      _observerCallbacks.delete(el);
      observer.unobserve(el);
    };
  }, [isVisible, src, thumbSize, resolvedUrl, failed]);

  useEffect(() => {
    setFailed(false);
    if (!src) {
      setResolvedUrl('');
      return undefined;
    }
    if (!isProtectedMediaUrl(src)) {
      setResolvedUrl(resolvePublicAssetSrc(src));
      return undefined;
    }

    const cacheKey = `${src}|${thumbSize ?? ''}`;
    const existing = _blobUrlCache.get(cacheKey);
    if (existing) {
      setResolvedUrl(existing);
      return undefined;
    }

    setResolvedUrl('');
    if (!isVisible) {
      return undefined;
    }

    let cancelled = false;
    let retryTimer = null;
    getCachedProtectedUrl(src, thumbSize)
      .then((objectUrl) => {
        if (!cancelled) setResolvedUrl(objectUrl);
      })
      .catch((err) => {
        if (cancelled) return;
        const isTerminal = err?.status === 403 || err?.status === 404;
        if (!isTerminal && !autoRetriedRef.current) {
          autoRetriedRef.current = true;
          retryTimer = setTimeout(() => {
            if (!cancelled) setRetryNonce((n) => n + 1);
          }, 900);
          return;
        }
        setFailed(true);
      });

    return () => {
      cancelled = true;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [src, thumbSize, isVisible, retryNonce]);

  if (!src) {
    return fallback;
  }

  if (failed) {
    if (isProtected) {
      return (
        <span
          role="button"
          tabIndex={0}
          title="Nhấn để tải lại ảnh"
          onClick={(e) => {
            e.stopPropagation();
            evictProtectedCacheKey(`${src}|${thumbSize ?? ''}`);
            autoRetriedRef.current = false;
            setResolvedUrl('');
            setFailed(false);
            setRetryNonce((n) => n + 1);
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              e.stopPropagation();
              evictProtectedCacheKey(`${src}|${thumbSize ?? ''}`);
              autoRetriedRef.current = false;
              setResolvedUrl('');
              setFailed(false);
              setRetryNonce((n) => n + 1);
            }
          }}
          style={{
            display: 'inline-flex',
            alignItems: 'center',
            justifyContent: 'center',
            cursor: 'pointer',
          }}
        >
          {fallback || (
            <span
              className={className}
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                justifyContent: 'center',
                fontSize: 11.5,
                color: 'var(--color-primary)',
                textDecoration: 'underline',
                padding: '4px 8px',
                borderRadius: 6,
                background: 'var(--color-bg-subtle, #F8FAFC)',
                border: '1px dashed var(--color-border)',
                ...style,
              }}
            >
              Tải lại ảnh
            </span>
          )}
        </span>
      );
    }
    return fallback;
  }

  if (!resolvedUrl) {
    if (isProtected) {
      if (fallback) {
        return (
          <span
            ref={placeholderRef}
            style={{ display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}
          >
            {fallback}
          </span>
        );
      }
      return (
        <span
          ref={placeholderRef}
          className={className}
          style={{ display: 'block', minWidth: 1, minHeight: 1, ...style }}
          aria-hidden="true"
        />
      );
    }
    return fallback;
  }

  return (
    <img
      src={resolvedUrl}
      alt={alt}
      style={style}
      className={className}
      loading="lazy"
      decoding="async"
      onClick={onClick}
      onError={() => {
        if (isProtected) {
          evictProtectedCacheKey(`${src}|${thumbSize ?? ''}`);
          setResolvedUrl('');
        }
        setFailed(true);
      }}
    />
  );
}
