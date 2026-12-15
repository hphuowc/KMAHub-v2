import { useEffect, useRef, useState, useCallback } from 'react';
import * as maplibregl from 'maplibre-gl';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import 'maplibre-gl/dist/maplibre-gl.css';
import { isAbortError } from '../core/api.js';

if (typeof maplibregl.setWorkerUrl === 'function') {
  maplibregl.setWorkerUrl(maplibreWorkerUrl);
}

const DEFAULT_LAT = 20.980833;
const DEFAULT_LNG = 105.795833;

const TRACKASIA_KEY = (import.meta.env.VITE_TRACKASIA_API_KEY || '').trim() || 'public_key';
if (import.meta.env.DEV && !(import.meta.env.VITE_TRACKASIA_API_KEY || '').trim()) {
  console.warn('[TrackAsiaMapPicker] VITE_TRACKASIA_API_KEY chưa được cấu hình, đang dùng public_key mặc định.');
}
const TRACKASIA_BASE = 'https://maps.track-asia.com';

const RADIUS_SOURCE_ID = 'kma-geofence-source';
const RADIUS_FILL_LAYER_ID = 'kma-geofence-fill';
const RADIUS_LINE_LAYER_ID = 'kma-geofence-line';

function buildSatelliteStyle() {
  return {
    version: 8,
    sources: {
      'kma-satellite': {
        type: 'raster',
        tiles: [
          'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
        ],
        tileSize: 256,
        maxzoom: 19,
        attribution: '&copy; Esri World Imagery',
      },
    },
    layers: [
      {
        id: 'kma-satellite-layer',
        type: 'raster',
        source: 'kma-satellite',
      },
    ],
  };
}

function getMapStyle(mode) {
  if (mode === 'satellite') {
    return buildSatelliteStyle();
  }
  return `${TRACKASIA_BASE}/styles/v2/streets.json?key=${encodeURIComponent(TRACKASIA_KEY)}`;
}

/**
 * Generates an accurate 64-vertex GeoJSON circle polygon in meters at given lat/lng.
 */
function createGeofenceGeoJson(lat, lng, radiusMeters) {
  const points = 64;
  const earthRadius = 6378137;
  const latRad = (lat * Math.PI) / 180;
  const dLat = (radiusMeters / earthRadius) * (180 / Math.PI);
  const dLng = (radiusMeters / (earthRadius * Math.cos(latRad))) * (180 / Math.PI);

  const coords = [];
  for (let i = 0; i <= points; i += 1) {
    const theta = (i / points) * 2 * Math.PI;
    coords.push([lng + dLng * Math.cos(theta), lat + dLat * Math.sin(theta)]);
  }

  return {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        geometry: {
          type: 'Polygon',
          coordinates: [coords],
        },
        properties: {},
      },
    ],
  };
}

function createPinElement() {
  const el = document.createElement('div');
  el.className = 'kma-map-pin';
  el.setAttribute('aria-hidden', 'true');
  el.innerHTML = `<svg viewBox="0 0 28 36" width="28" height="36" fill="none" xmlns="http://www.w3.org/2000/svg">
    <path d="M14 0C6.268 0 0 6.268 0 14c0 9.625 14 22 14 22s14-12.375 14-22C28 6.268 21.732 0 14 0Z" fill="#B91C1C"/>
    <circle cx="14" cy="13.5" r="5.5" fill="#FFFFFF"/>
  </svg>`;
  return el;
}

/**
 * Normalizes common Vietnamese address prefixes (e.g. "Số 69 Ngách 97/16..." -> "69 Ngách 97/16...")
 * so TrackAsia v2 house/alley lookup matches exact street numbers reliably.
 */
function normalizeVietnamSearchQuery(raw) {
  return String(raw || '')
    .trim()
    .replace(/^(?:số\s+nhà|so\s+nha|số|so)\s+(?=\d)/i, '')
    .replace(/\s+/g, ' ');
}

function parseCoordsFromInput(raw) {
  const text = String(raw || '').trim();
  if (!text) return null;
  const patterns = [
    /@(-?\d{1,2}\.\d+),\s*(-?\d{1,3}\.\d+)/,
    /!3d(-?\d{1,2}\.\d+)!4d(-?\d{1,3}\.\d+)/,
    /[?&](?:q|ll|query|center)=(-?\d{1,2}\.\d+)(?:%2C|,)\s*(-?\d{1,3}\.\d+)/i,
    /^\s*(-?\d{1,2}\.\d+)\s*[,;\s]\s*(-?\d{1,3}\.\d+)\s*$/,
  ];
  for (const re of patterns) {
    const m = text.match(re);
    if (m) {
      const lat = Number(m[1]);
      const lng = Number(m[2]);
      if (Number.isFinite(lat) && Number.isFinite(lng) && lat >= -90 && lat <= 90 && lng >= -180 && lng <= 180) {
        return { lat, lng };
      }
    }
  }
  return null;
}

export default function TrackAsiaMapPicker({
  lat,
  lng,
  radius = 50,
  onChange,
  onAddressSuggest,
  height = 280,
  readOnly = false,
  statusLabel = '',
}) {
  const safeLat =
    Number.isFinite(Number(lat)) && Number(lat) >= -90 && Number(lat) <= 90 ? Number(lat) : DEFAULT_LAT;
  const safeLng =
    Number.isFinite(Number(lng)) && Number(lng) >= -180 && Number(lng) <= 180 ? Number(lng) : DEFAULT_LNG;
  const safeRadius = Number.isFinite(Number(radius)) ? Math.min(500, Math.max(15, Number(radius))) : 50;

  const containerRef = useRef(null);
  const mapRef = useRef(null);
  const markerRef = useRef(null);
  const latestPointRef = useRef({ lat: safeLat, lng: safeLng, radius: safeRadius });
  const mountedRef = useRef(true);
  const searchTimerRef = useRef(null);
  const searchAbortRef = useRef(null);
  const reverseAbortRef = useRef(null);
  const detailsAbortRef = useRef(null);
  const onChangeRef = useRef(onChange);
  const onAddressSuggestRef = useRef(onAddressSuggest);
  const styleModeInitializedRef = useRef(false);

  useEffect(() => {
    onChangeRef.current = onChange;
  }, [onChange]);

  useEffect(() => {
    onAddressSuggestRef.current = onAddressSuggest;
  }, [onAddressSuggest]);

  useEffect(() => {
    latestPointRef.current = { lat: safeLat, lng: safeLng, radius: safeRadius };
  }, [safeLat, safeLng, safeRadius]);

  const [mapMode, setMapMode] = useState('street');
  const [searchText, setSearchText] = useState('');
  const [searching, setSearching] = useState(false);
  const [results, setResults] = useState([]);
  const [searchError, setSearchError] = useState('');
  const [locating, setLocating] = useState(false);
  const [resolvedAddress, setResolvedAddress] = useState('');

  const syncGeofenceLayer = useCallback((map, cLat, cLng, cRadius) => {
    if (!map) return;
    const data = createGeofenceGeoJson(cLat, cLng, cRadius);
    const existing = map.getSource(RADIUS_SOURCE_ID);
    if (existing) {
      existing.setData(data);
      return;
    }
    if (!map.isStyleLoaded()) return;
    map.addSource(RADIUS_SOURCE_ID, {
      type: 'geojson',
      data,
    });
    map.addLayer({
      id: RADIUS_FILL_LAYER_ID,
      type: 'fill',
      source: RADIUS_SOURCE_ID,
      paint: {
        'fill-color': '#EF4444',
        'fill-opacity': 0.16,
      },
    });
    map.addLayer({
      id: RADIUS_LINE_LAYER_ID,
      type: 'line',
      source: RADIUS_SOURCE_ID,
      paint: {
        'line-color': '#B91C1C',
        'line-width': 2,
      },
    });
  }, []);

  const reverseGeocode = useCallback(async (nextLat, nextLng) => {
    if (reverseAbortRef.current) reverseAbortRef.current.abort();
    const controller = new AbortController();
    reverseAbortRef.current = controller;
    try {
      const params = new URLSearchParams({
        latlng: `${nextLat.toFixed(6)},${nextLng.toFixed(6)}`,
        key: TRACKASIA_KEY,
        new_admin: 'true',
      });
      const res = await fetch(`${TRACKASIA_BASE}/api/v2/geocode/json?${params.toString()}`, {
        signal: controller.signal,
      });
      if (!res.ok) return;
      const data = await res.json();
      if (!mountedRef.current) return;
      const addr = String(data?.results?.[0]?.formatted_address || '').trim();
      if (addr) {
        setResolvedAddress(addr);
        if (onAddressSuggestRef.current) {
          onAddressSuggestRef.current(addr);
        }
      }
    } catch {
      // Ignore abort / temporary reverse-geocode failures
    }
  }, []);

  const commitPoint = useCallback(
    (nextLat, nextLng, { fly = false, zoom, suggestedAddress } = {}) => {
      const fixedLat = Number(nextLat).toFixed(6);
      const fixedLng = Number(nextLng).toFixed(6);
      const curRadius = latestPointRef.current.radius;
      latestPointRef.current = { lat: nextLat, lng: nextLng, radius: curRadius };

      if (markerRef.current) markerRef.current.setLngLat([nextLng, nextLat]);
      if (mapRef.current) {
        syncGeofenceLayer(mapRef.current, nextLat, nextLng, curRadius);
        if (fly) {
          mapRef.current.flyTo({
            center: [nextLng, nextLat],
            zoom: zoom || Math.max(mapRef.current.getZoom(), 17),
            duration: 480,
          });
        }
      }

      if (onChangeRef.current) {
        onChangeRef.current({ lat: fixedLat, lng: fixedLng });
      }

      if (suggestedAddress) {
        setResolvedAddress(suggestedAddress);
        if (onAddressSuggestRef.current) {
          onAddressSuggestRef.current(suggestedAddress);
        }
      } else {
        reverseGeocode(nextLat, nextLng);
      }
    },
    [reverseGeocode, syncGeofenceLayer]
  );

  // Initialize MapLibre GL map with TrackAsia v2 style
  useEffect(() => {
    mountedRef.current = true;
    const el = containerRef.current;
    if (!el || mapRef.current) return undefined;

    const map = new maplibregl.Map({
      container: el,
      style: getMapStyle('street'),
      center: [safeLng, safeLat],
      zoom: 16.5,
      attributionControl: false,
    });

    map.addControl(new maplibregl.NavigationControl({ showCompass: false }), 'top-left');
    map.addControl(new maplibregl.AttributionControl({ compact: true }), 'bottom-right');

    const marker = new maplibregl.Marker({
      element: createPinElement(),
      anchor: 'bottom',
      draggable: !readOnly,
    })
      .setLngLat([safeLng, safeLat])
      .addTo(map);

    let resizeRafId = null;
    const resizeTimers = [];
    let wasHidden = el.clientWidth === 0 || el.clientHeight === 0;

    const triggerSafeResize = (forceCenter = false) => {
      const m = mapRef.current;
      if (!m || !el) return;
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (w === 0 || h === 0) {
        wasHidden = true;
        return;
      }
      const becameVisible = wasHidden;
      wasHidden = false;
      m.resize();
      if (becameVisible || forceCenter) {
        const pt = latestPointRef.current;
        m.jumpTo({ center: [pt.lng, pt.lat] });
        if (typeof m.triggerRepaint === 'function') {
          m.triggerRepaint();
        }
      }
    };

    const scheduleResize = (forceCenter = false) => {
      if (resizeRafId !== null && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(resizeRafId);
      }
      if (typeof window.requestAnimationFrame === 'function') {
        resizeRafId = window.requestAnimationFrame(() => {
          resizeRafId = null;
          triggerSafeResize(forceCenter);
        });
      } else {
        triggerSafeResize(forceCenter);
      }
    };

    map.on('style.load', () => {
      const pt = latestPointRef.current;
      syncGeofenceLayer(map, pt.lat, pt.lng, pt.radius);
      scheduleResize(false);
    });

    map.on('load', () => {
      scheduleResize(true);
    });

    if (!readOnly) {
      map.on('click', (ev) => {
        commitPoint(ev.lngLat.lat, ev.lngLat.lng, { fly: false });
      });

      marker.on('dragend', () => {
        const pos = marker.getLngLat();
        commitPoint(pos.lat, pos.lng, { fly: false });
      });
    }

    mapRef.current = map;
    markerRef.current = marker;
    styleModeInitializedRef.current = false;

    [80, 220, 450].forEach((delay) => {
      resizeTimers.push(window.setTimeout(() => scheduleResize(false), delay));
    });

    let ro;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver((entries) => {
        const rect = entries?.[0]?.contentRect;
        if (rect && (rect.width === 0 || rect.height === 0)) {
          wasHidden = true;
          return;
        }
        scheduleResize(wasHidden);
        resizeTimers.push(window.setTimeout(() => triggerSafeResize(false), 180));
      });
      ro.observe(el);
    }

    let io;
    if (typeof window.IntersectionObserver !== 'undefined') {
      io = new window.IntersectionObserver(
        (entries) => {
          if (entries.some((entry) => entry.isIntersecting)) {
            scheduleResize(true);
            resizeTimers.push(window.setTimeout(() => triggerSafeResize(false), 200));
          }
        },
        { threshold: 0.05 }
      );
      io.observe(el);
    }

    const handleWindowResize = () => scheduleResize(false);
    window.addEventListener('resize', handleWindowResize);

    return () => {
      mountedRef.current = false;
      if (resizeRafId !== null && typeof window.cancelAnimationFrame === 'function') {
        window.cancelAnimationFrame(resizeRafId);
      }
      resizeTimers.forEach((id) => window.clearTimeout(id));
      if (searchTimerRef.current) window.clearTimeout(searchTimerRef.current);
      if (searchAbortRef.current) searchAbortRef.current.abort();
      if (reverseAbortRef.current) reverseAbortRef.current.abort();
      if (detailsAbortRef.current) detailsAbortRef.current.abort();
      window.removeEventListener('resize', handleWindowResize);
      if (ro) ro.disconnect();
      if (io) io.disconnect();
      marker.remove();
      map.remove();
      mapRef.current = null;
      markerRef.current = null;
    };
    // Intentional mount-only map initialization
  }, [readOnly]);

  // Switch Street (TrackAsia) / Satellite (Esri)
  useEffect(() => {
    const map = mapRef.current;
    if (!map) return;
    if (!styleModeInitializedRef.current) {
      styleModeInitializedRef.current = true;
      return;
    }
    map.setStyle(getMapStyle(mapMode));
  }, [mapMode]);

  // Sync external lat/lng & radius updates
  useEffect(() => {
    const map = mapRef.current;
    const marker = markerRef.current;
    if (!map || !marker) return;

    const cur = marker.getLngLat();
    const moved = Math.abs(cur.lat - safeLat) > 1e-6 || Math.abs(cur.lng - safeLng) > 1e-6;
    if (moved) {
      marker.setLngLat([safeLng, safeLat]);
      map.flyTo({
        center: [safeLng, safeLat],
        zoom: Math.max(map.getZoom(), 16.5),
        duration: 450,
      });
    }
    syncGeofenceLayer(map, safeLat, safeLng, safeRadius);
  }, [safeLat, safeLng, safeRadius, syncGeofenceLayer]);

  const runAutocomplete = useCallback(async (rawQuery, { showEmptyMessage = false } = {}) => {
    const q = normalizeVietnamSearchQuery(rawQuery);
    if (q.length < 2) {
      setResults([]);
      return;
    }

    if (searchAbortRef.current) searchAbortRef.current.abort();
    const controller = new AbortController();
    searchAbortRef.current = controller;

    setSearching(true);
    setSearchError('');
    try {
      const pt = latestPointRef.current;
      const params = new URLSearchParams({
        input: q,
        location: `${pt.lat.toFixed(6)},${pt.lng.toFixed(6)}`,
        size: '6',
        key: TRACKASIA_KEY,
        new_admin: 'true',
      });
      const res = await fetch(`${TRACKASIA_BASE}/api/v2/place/autocomplete/json?${params.toString()}`, {
        signal: controller.signal,
      });
      if (!res.ok) throw new Error('Không thể kết nối dịch vụ tìm kiếm TrackAsia.');
      const data = await res.json();
      if (!mountedRef.current) return;

      const preds = (data?.predictions || [])
        .filter((p) => p?.place_id && p?.description)
        .map((p) => {
          const sf = p.structured_formatting || {};
          return {
            place_id: p.place_id,
            title: sf.main_text || p.description.split(',')[0],
            subtitle: sf.secondary_text || p.description,
            description: p.description,
          };
        });

      setResults(preds);
      if (preds.length === 0 && showEmptyMessage) {
        setSearchError('Không tìm thấy địa điểm khớp. Thử rút gọn từ khóa hoặc chấm trực tiếp lên bản đồ.');
      }
    } catch (err) {
      if (!isAbortError(err) && mountedRef.current) {
        setSearchError('Không thể kết nối dịch vụ tìm kiếm bản đồ. Bạn vẫn có thể chấm trực tiếp lên bản đồ.');
      }
    } finally {
      if (searchAbortRef.current === controller) {
        searchAbortRef.current = null;
        if (mountedRef.current && !detailsAbortRef.current) setSearching(false);
      }
    }
  }, []);

  const handleSearch = async (e) => {
    if (e) {
      e.preventDefault();
      e.stopPropagation();
    }
    if (searchTimerRef.current) window.clearTimeout(searchTimerRef.current);
    const q = searchText.trim();
    setSearchError('');
    setResults([]);
    if (!q) return;

    const parsed = parseCoordsFromInput(q);
    if (parsed) {
      commitPoint(parsed.lat, parsed.lng, { fly: true, zoom: 18 });
      setSearchText('');
      return;
    }

    await runAutocomplete(q, { showEmptyMessage: true });
  };

  const handleSearchInputChange = (val) => {
    setSearchText(val);
    if (searchError) setSearchError('');
    if (searchTimerRef.current) window.clearTimeout(searchTimerRef.current);

    const trimmed = val.trim();
    if (trimmed.length < 3 || parseCoordsFromInput(trimmed)) {
      if (trimmed.length < 2) setResults([]);
      return;
    }

    searchTimerRef.current = window.setTimeout(() => {
      runAutocomplete(trimmed, { showEmptyMessage: false });
    }, 350);
  };

  const handleSelectResult = async (item) => {
    setResults([]);
    setSearchError('');
    setSearchText(item.description || item.title || '');
    if (detailsAbortRef.current) detailsAbortRef.current.abort();
    const controller = new AbortController();
    detailsAbortRef.current = controller;
    setSearching(true);
    try {
      const params = new URLSearchParams({
        place_id: item.place_id,
        key: TRACKASIA_KEY,
        new_admin: 'true',
      });
      const res = await fetch(`${TRACKASIA_BASE}/api/v2/place/details/json?${params.toString()}`, {
        signal: controller.signal,
      });
      if (!res.ok) throw new Error('Không lấy được chi tiết tọa độ.');
      const data = await res.json();
      if (!mountedRef.current) return;
      const loc = data?.result?.geometry?.location;
      if (loc && Number.isFinite(Number(loc.lat)) && Number.isFinite(Number(loc.lng))) {
        commitPoint(Number(loc.lat), Number(loc.lng), {
          fly: true,
          zoom: 18,
          suggestedAddress: data?.result?.formatted_address || item.description,
        });
      } else {
        setSearchError('Không tìm thấy tọa độ cho địa điểm đã chọn.');
      }
    } catch (err) {
      if (!isAbortError(err) && mountedRef.current) {
        setSearchError('Không lấy được tọa độ chi tiết địa điểm từ TrackAsia.');
      }
    } finally {
      if (detailsAbortRef.current === controller) {
        detailsAbortRef.current = null;
        if (mountedRef.current && !searchAbortRef.current) setSearching(false);
      }
    }
  };

  const handleUseMyLocation = () => {
    if (readOnly) return;
    if (!navigator.geolocation) {
      setSearchError('Trình duyệt không hỗ trợ định vị GPS.');
      return;
    }
    setLocating(true);
    setSearchError('');
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        if (!mountedRef.current) return;
        setLocating(false);
        commitPoint(pos.coords.latitude, pos.coords.longitude, { fly: true, zoom: 18 });
      },
      (err) => {
        if (!mountedRef.current) return;
        setLocating(false);
        if (err?.code === 1) {
          setSearchError('Trình duyệt chưa được cấp quyền định vị GPS. Vui lòng cho phép truy cập vị trí và thử lại.');
        } else if (err?.code === 2) {
          setSearchError('Không thể xác định vị trí hiện tại do tín hiệu GPS hoặc mạng không khả dụng.');
        } else if (err?.code === 3) {
          setSearchError('Hết thời gian chờ lấy vị trí GPS. Vui lòng thử lại ở nơi có tín hiệu tốt hơn.');
        } else {
          setSearchError('Không lấy được vị trí hiện tại. Vui lòng thử lại hoặc chấm trực tiếp lên bản đồ.');
        }
      },
      { enableHighAccuracy: true, timeout: 8000 }
    );
  };

  return (
    <div className="kma-map-picker">
      {!readOnly && (
        <div className="kma-map-search-wrap">
          <div className="kma-map-search-bar">
            <input
              type="text"
              className="form-input kma-map-search-input"
              placeholder="Tìm kiếm địa điểm hoặc dán tọa độ"
              value={searchText}
              onChange={(e) => handleSearchInputChange(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') {
                  e.preventDefault();
                  e.stopPropagation();
                  handleSearch();
                }
              }}
            />
            <button
              type="button"
              className="btn btn-outline btn-sm"
              onClick={handleSearch}
              disabled={searching}
            >
              {searching ? 'Đang tìm...' : 'Tìm'}
            </button>
          </div>

          {results.length > 0 && (
            <ul className="kma-map-results" role="listbox" aria-label="Kết quả tìm kiếm địa điểm">
              {results.map((item) => (
                <li key={item.place_id}>
                  <button
                    type="button"
                    className="kma-map-result-item"
                    onClick={() => handleSelectResult(item)}
                  >
                    <span className="kma-map-result-title">{item.title}</span>
                    <span className="kma-map-result-sub">{item.subtitle}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}

          {searchError && <div className="kma-map-search-error">{searchError}</div>}
        </div>
      )}

      <div className="kma-map-canvas-shell" style={{ height }}>
        <div ref={containerRef} className="kma-map-canvas" />

        <div className="kma-map-floating-controls">
          <div className="kma-map-layer-toggle" role="group" aria-label="Chế độ hiển thị bản đồ">
            <button
              type="button"
              className={`kma-map-chip ${mapMode === 'street' ? 'active' : ''}`}
              onClick={() => setMapMode('street')}
            >
              Bản đồ
            </button>
            <button
              type="button"
              className={`kma-map-chip ${mapMode === 'satellite' ? 'active' : ''}`}
              onClick={() => setMapMode('satellite')}
            >
              Vệ tinh
            </button>
          </div>

          {!readOnly && (
            <button
              type="button"
              className="kma-map-chip"
              onClick={handleUseMyLocation}
              disabled={locating}
              title="Lấy vị trí GPS hiện tại của thiết bị"
            >
              {locating ? 'Đang định vị...' : 'Vị trí của tôi'}
            </button>
          )}
        </div>
      </div>

      <div className="kma-map-footer-status">
        <span className="badge badge-success">
          ✓ {statusLabel || 'Đã xác nhận vị trí trên bản đồ'}
        </span>
        <span className="kma-map-footer-hint" title={resolvedAddress || undefined}>
          {readOnly
            ? `Vùng điểm danh hiện tại: bán kính ${safeRadius}m`
            : resolvedAddress
              ? `Bán kính ${safeRadius}m | ${resolvedAddress}`
              : `Nhấn hoặc kéo ghim đỏ để chỉnh vị trí | Bán kính ${safeRadius}m`}
        </span>
      </div>
    </div>
  );
}
