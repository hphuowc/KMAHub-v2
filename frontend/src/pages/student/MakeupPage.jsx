import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import { KMA_CONFIG, KmaTimeRules } from '../../core/config.js';
import { KmaApi, isAbortError } from '../../core/api.js';
import { formatDateTimeVN, formatEventTimeRange } from '../../core/dataStore.js';
import { phaseLabelVN, findConflictingPeerEvent } from '../../core/listUtils.js';
import { useClientPagination } from '../../hooks/useClientPagination.js';
import { useAuth } from '../../context/AuthContext.jsx';
import { useNotifications } from '../../context/NotificationContext.jsx';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import LoadErrorState from '../../components/LoadErrorState.jsx';
import Modal from '../../components/Modal.jsx';
import Pagination from '../../components/Pagination.jsx';
import ProtectedImage from '../../components/ProtectedImage.jsx';
import MonthYearFilter, {
  extractAvailableYears,
  matchesMonthYear,
} from '../../components/MonthYearFilter.jsx';

const MAKEUP_DRAFT_KEY_PREFIX = 'kma_draft_makeup_v1';

function readMakeupDraft(key) {
  try {
    const raw = sessionStorage.getItem(key);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function clearMakeupDraft(key) {
  try {
    sessionStorage.removeItem(key);
  } catch {
    // ignore storage errors
  }
}

async function compressEvidenceImage(file, maxDim = 1600, quality = 0.85) {
  if (!file || typeof document === 'undefined' || typeof window === 'undefined' || typeof window.Image === 'undefined') {
    return file;
  }
  // Skip small files (< 350 KB) to keep processing instantaneous
  if (file.size <= 350 * 1024) return file;
  return new Promise((resolve) => {
    const objectUrl = URL.createObjectURL(file);
    const img = new window.Image();
    img.onload = () => {
      try {
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        if (!w || !h) {
          URL.revokeObjectURL(objectUrl);
          resolve(file);
          return;
        }
        const scale = Math.min(1, maxDim / Math.max(w, h));
        const targetW = Math.max(1, Math.round(w * scale));
        const targetH = Math.max(1, Math.round(h * scale));
        const canvas = document.createElement('canvas');
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          URL.revokeObjectURL(objectUrl);
          resolve(file);
          return;
        }
        ctx.drawImage(img, 0, 0, targetW, targetH);
        canvas.toBlob(
          (blob) => {
            URL.revokeObjectURL(objectUrl);
            if (!blob || blob.size >= file.size) {
              resolve(file);
              return;
            }
            const baseName = String(file.name || 'evidence').replace(/\.[^.]+$/, '');
            resolve(new window.File([blob], `${baseName}.jpg`, { type: 'image/jpeg' }));
          },
          'image/jpeg',
          quality
        );
      } catch {
        URL.revokeObjectURL(objectUrl);
        resolve(file);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(objectUrl);
      resolve(file);
    };
    img.src = objectUrl;
  });
}

function mapMakeupRow(r) {
  const statusMap = {
    APPROVED: { label: 'Đã duyệt', badge: 'badge-success' },
    REJECTED: { label: 'Từ chối', badge: 'badge-error' },
    PENDING_REVIEW: { label: 'Chờ duyệt', badge: 'badge-warning' },
  };
  const st = statusMap[r.status] || statusMap.PENDING_REVIEW;
  return {
    id: r.id,
    eventId: r.event_id,
    checkType: r.check_type,
    title: r.event_title || r.event_id,
    location: r.location_name || 'Học viện KMA',
    checkLabel: phaseLabelVN(r.check_type, { short: true, fallback: r.check_type || 'Cả 2 lượt' }),
    submittedAtRaw: r.submitted_at,
    date: formatDateTimeVN(r.submitted_at),
    statusCode: r.status,
    status: st.label,
    statusBadge: st.badge,
    reason: r.reason,
    reviewer: r.reviewer_name || 'Đang chờ BTC xử lý',
    reviewedAt: r.reviewed_at || '',
    reviewNote:
      (r.review_note && String(r.review_note).trim()) ||
      (r.status === 'APPROVED'
        ? 'Ban Tổ Chức đã phê duyệt đơn điểm danh bù.'
        : r.status === 'REJECTED'
        ? 'Đơn điểm danh bù không được phê duyệt.'
        : 'Hồ sơ đang chờ Ban Tổ Chức xem xét.'),
    evidences: Array.isArray(r.evidences) ? r.evidences : [],
  };
}

export default function MakeupPage() {
  const { user } = useAuth();
  const { refreshNotifications } = useNotifications();
  const { toast } = useFeedback();
  const [searchParams, setSearchParams] = useSearchParams();
  const makeupDraftKey = user?.dbUserId
    ? `${MAKEUP_DRAFT_KEY_PREFIX}_${user.dbUserId}`
    : MAKEUP_DRAFT_KEY_PREFIX;
  const initialDraftRef = useRef(readMakeupDraft(makeupDraftKey));

  const [activeTab, setActiveTab] = useState(() =>
    searchParams.get('tab') === 'history' ? 'history' : 'new'
  );
  const [events, setEvents] = useState([]);
  const [completedEventIds, setCompletedEventIds] = useState(() => new Set());
  const [summaryByEventId, setSummaryByEventId] = useState(() => new Map());
  const lastAutoEventIdRef = useRef('');
  const [allowedHours, setAllowedHours] = useState(KMA_CONFIG.TIME_WINDOWS.MAKEUP_AFTER_END_HOURS);
  const [checkoutWindowAfter, setCheckoutWindowAfter] = useState(
    KMA_CONFIG.TIME_WINDOWS.CHECKOUT_AFTER_END_MIN
  );
  const [selectedEventId, setSelectedEventId] = useState(() => initialDraftRef.current?.eventId || '');
  const [checkType, setCheckType] = useState(() => initialDraftRef.current?.checkType || 'CHECKIN');
  const [reasonText, setReasonText] = useState(() => initialDraftRef.current?.reason || '');
  const [files, setFiles] = useState([]);
  const [formErrors, setFormErrors] = useState([]);
  const filesRef = useRef([]);
  const mountedRef = useRef(true);
  const [submitting, setSubmitting] = useState(false);

  filesRef.current = files;

  const [historyRows, setHistoryRows] = useState([]);
  const [historySearch, setHistorySearch] = useState(() => searchParams.get('q') || '');
  const [historyStatus, setHistoryStatus] = useState(() => searchParams.get('status') || 'all');
  const [historyMonth, setHistoryMonth] = useState(() => searchParams.get('month') || '');
  const [historyYear, setHistoryYear] = useState(() => searchParams.get('year') || '');
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [serverOffsetMs, setServerOffsetMs] = useState(0);
  const [submitNetworkUncertain, setSubmitNetworkUncertain] = useState(false);
  const [modalDetail, setModalDetail] = useState(null);
  const lastSyncedSearchRef = useRef(searchParams.toString());
  const loadAbortRef = useRef(null);
  const loadReqSeqRef = useRef(0);

  useEffect(() => {
    const current = searchParams.toString();
    if (current === lastSyncedSearchRef.current) return;
    lastSyncedSearchRef.current = current;
    setActiveTab(searchParams.get('tab') === 'history' ? 'history' : 'new');
    setHistoryStatus(searchParams.get('status') || 'all');
    setHistorySearch(searchParams.get('q') || '');
    setHistoryMonth(searchParams.get('month') || '');
    setHistoryYear(searchParams.get('year') || '');
  }, [searchParams]);

  useEffect(() => {
    const next = new URLSearchParams(lastSyncedSearchRef.current);
    if (activeTab === 'history') next.set('tab', 'history');
    else next.delete('tab');
    if (historyStatus && historyStatus !== 'all') next.set('status', historyStatus);
    else next.delete('status');
    if (historySearch.trim()) next.set('q', historySearch.trim());
    else next.delete('q');
    if (historyMonth) next.set('month', historyMonth);
    else next.delete('month');
    if (historyYear) next.set('year', historyYear);
    else next.delete('year');
    const nextStr = next.toString();
    if (nextStr !== lastSyncedSearchRef.current) {
      lastSyncedSearchRef.current = nextStr;
      setSearchParams(next, { replace: true });
    }
  }, [activeTab, historyStatus, historySearch, historyMonth, historyYear, setSearchParams]);

  const loadData = useCallback(async () => {
    if (loadAbortRef.current) {
      loadAbortRef.current.abort();
    }
    const controller = new AbortController();
    loadAbortRef.current = controller;
    const reqId = ++loadReqSeqRef.current;

    setLoading(true);
    setLoadError('');
    try {
      const [evRes, reqRes, cfgRes, summaryRes] = await Promise.all([
        KmaApi.get('/events?registered_only=true', { signal: controller.signal }),
        KmaApi.get('/makeup/my-requests', { signal: controller.signal }),
        KmaApi.get('/attendance/window-config', { signal: controller.signal }).catch((err) => {
          if (isAbortError(err)) throw err;
          return null;
        }),
        KmaApi.get('/attendance/my-summary', { signal: controller.signal }).catch((err) => {
          if (isAbortError(err)) throw err;
          return [];
        }),
      ]);
      if (loadReqSeqRef.current !== reqId || controller.signal.aborted) return;
      const evList = Array.isArray(evRes) ? evRes : [];
      const summaryList = Array.isArray(summaryRes) ? summaryRes : [];
      const nextSummaryMap = new Map();
      summaryList.forEach((row) => {
        if (row?.event_id) {
          nextSummaryMap.set(row.event_id, row);
        }
      });
      setSummaryByEventId(nextSummaryMap);
      const doneSet = new Set(
        summaryList
          .filter((row) => row && (row.status === 'valid' || Number(row.earned_drl) > 0))
          .map((row) => row.event_id)
      );
      setCompletedEventIds(doneSet);
      const selectableEvents = evList.filter((ev) => !doneSet.has(ev.id));

      const rawHours = Number(cfgRes?.makeup_hours_after_end);
      const hours =
        Number.isFinite(rawHours) && rawHours > 0
          ? rawHours
          : KMA_CONFIG.TIME_WINDOWS.MAKEUP_AFTER_END_HOURS;
      const rawCheckoutAfter = Number(cfgRes?.checkout_window_after);
      const checkoutAfter =
        cfgRes?.checkout_window_after !== undefined &&
        cfgRes?.checkout_window_after !== null &&
        Number.isFinite(rawCheckoutAfter) &&
        rawCheckoutAfter >= 0
          ? rawCheckoutAfter
          : KMA_CONFIG.TIME_WINDOWS.CHECKOUT_AFTER_END_MIN;
      let nextOffset = 0;
      const rawServerMs = Number(cfgRes?.server_time_ms);
      if (Number.isFinite(rawServerMs) && rawServerMs > 0) {
        nextOffset = rawServerMs - Date.now();
      }
      setServerOffsetMs(nextOffset);
      setAllowedHours(hours);
      setCheckoutWindowAfter(checkoutAfter);
      setEvents(evList);
      if (Array.isArray(reqRes)) {
        setHistoryRows(reqRes.map(mapMakeupRow));
      }

      if (selectableEvents.length > 0) {
        const syncedNow = Date.now() + nextOffset;
        const eligible = selectableEvents.find(
          (ev) => KmaTimeRules.evaluateMakeupWindow(ev, syncedNow, hours, checkoutAfter).allowed
        );
        setSelectedEventId((prev) =>
          prev && selectableEvents.some((e) => e.id === prev)
            ? prev
            : eligible?.id || selectableEvents[0].id
        );
      } else {
        setSelectedEventId('');
      }
    } catch (err) {
      if (isAbortError(err) || loadReqSeqRef.current !== reqId) return;
      const msg = err.message || 'Không thể tải dữ liệu điểm danh bù.';
      setLoadError(msg);
      toast.error(msg);
    } finally {
      if (loadReqSeqRef.current === reqId) setLoading(false);
      if (loadAbortRef.current === controller) loadAbortRef.current = null;
    }
  }, [toast]);

  useEffect(() => {
    document.title = 'Yêu cầu điểm danh bù — KMA Hub';
    loadData();
    return () => {
      if (loadAbortRef.current) {
        loadAbortRef.current.abort();
        loadAbortRef.current = null;
      }
    };
  }, [loadData]);

  useEffect(() => {
    let id = null;
    const startTimer = () => {
      if (id !== null) return;
      id = setInterval(() => {
        if (!document.hidden) setNowMs(Date.now());
      }, 30000);
    };
    const stopTimer = () => {
      if (id !== null) {
        clearInterval(id);
        id = null;
      }
    };
    const handleVisibility = () => {
      if (document.hidden) {
        stopTimer();
      } else {
        setNowMs(Date.now());
        startTimer();
      }
    };
    if (!document.hidden) startTimer();
    document.addEventListener('visibilitychange', handleVisibility);
    return () => {
      stopTimer();
      document.removeEventListener('visibilitychange', handleVisibility);
    };
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      filesRef.current.forEach((f) => URL.revokeObjectURL(f.previewUrl));
    };
  }, []);

  // Auto-save form draft to sessionStorage & warn on unload when dirty
  const isDirty = reasonText.trim().length > 0 || files.length > 0;
  useEffect(() => {
    if (loading) return;
    try {
      if (reasonText.trim()) {
        sessionStorage.setItem(
          makeupDraftKey,
          JSON.stringify({
            eventId: selectedEventId,
            checkType,
            reason: reasonText,
          })
        );
      } else {
        clearMakeupDraft(makeupDraftKey);
      }
    } catch {
      // ignore storage errors
    }
  }, [loading, makeupDraftKey, selectedEventId, checkType, reasonText]);

  useEffect(() => {
    if (!isDirty) return undefined;
    const handleBeforeUnload = (e) => {
      e.preventDefault();
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', handleBeforeUnload);
    return () => window.removeEventListener('beforeunload', handleBeforeUnload);
  }, [isDirty]);

  const eligibleEvents = useMemo(
    () => events.filter((e) => !completedEventIds.has(e.id)),
    [events, completedEventIds]
  );
  const completedCount = events.length - eligibleEvents.length;
  const selectedEv = eligibleEvents.find((e) => e.id === selectedEventId) || eligibleEvents[0] || null;
  const isSelectedEventCompleted = Boolean(selectedEv && completedEventIds.has(selectedEv.id));
  const selectedConflictEv = useMemo(() => {
    if (!selectedEv) return null;
    return findConflictingPeerEvent(selectedEv, events);
  }, [selectedEv, events]);

  const selectedEventPhases = useMemo(() => {
    if (!selectedEv) return [];
    const summaryRow = summaryByEventId.get(selectedEv.id) || null;
    const midEnabled = Boolean(selectedEv.midcheck_enabled);
    const phaseDefs = [
      { key: 'CHECKIN', summaryKey: 'checkin', label: 'Check-in' },
      ...(midEnabled ? [{ key: 'MIDCHECK', summaryKey: 'midcheck', label: 'Giữa giờ' }] : []),
      { key: 'CHECKOUT', summaryKey: 'checkout', label: 'Check-out' },
    ];
    return phaseDefs.map((def) => {
      const log = summaryRow?.[def.summaryKey] || null;
      const isLogValid = Boolean(
        log &&
          (log.is_valid ||
            log.validation_status === 'VALID' ||
            log.validation_status === 'MANUAL_APPROVED')
      );
      const isLogPending = Boolean(log && log.validation_status === 'PENDING_REVIEW');
      const hasPendingMakeup = historyRows.some(
        (r) =>
          r.eventId === selectedEv.id &&
          r.statusCode === 'PENDING_REVIEW' &&
          (r.checkType === def.key || r.checkType === 'BOTH')
      );
      const hasApprovedMakeup = historyRows.some(
        (r) =>
          r.eventId === selectedEv.id &&
          r.statusCode === 'APPROVED' &&
          (r.checkType === def.key || r.checkType === 'BOTH')
      );
      if (isLogValid || hasApprovedMakeup) {
        return { ...def, status: 'valid', badge: 'badge-success', statusText: 'Đã hợp lệ' };
      }
      if (isLogPending || hasPendingMakeup) {
        return { ...def, status: 'pending', badge: 'badge-warning', statusText: 'Chờ duyệt' };
      }
      return { ...def, status: 'missing', badge: 'badge-neutral', statusText: 'Chưa có' };
    });
  }, [selectedEv, summaryByEventId, historyRows]);

  useEffect(() => {
    if (!selectedEv?.id) return;
    if (lastAutoEventIdRef.current !== selectedEv.id) {
      lastAutoEventIdRef.current = selectedEv.id;
      const draft = initialDraftRef.current;
      const hasSavedDraftCheckType = Boolean(
        draft && draft.eventId === selectedEv.id && draft.checkType
      );
      if (!hasSavedDraftCheckType) {
        const firstMissing = selectedEventPhases.find((p) => p.status === 'missing');
        if (firstMissing) {
          setCheckType(firstMissing.key);
          return;
        }
      }
    }
    if (!selectedEv.midcheck_enabled && checkType === 'MIDCHECK') {
      const firstMissing = selectedEventPhases.find((p) => p.status === 'missing');
      setCheckType(firstMissing ? firstMissing.key : 'CHECKIN');
    }
  }, [selectedEv?.id, selectedEv?.midcheck_enabled, selectedEventPhases, checkType]);
  const makeupWindow = selectedEv
    ? KmaTimeRules.evaluateMakeupWindow(selectedEv, nowMs + serverOffsetMs, allowedHours, checkoutWindowAfter)
    : {
        allowed: false,
        message:
          completedCount > 0
            ? 'Tất cả sự kiện bạn đã đăng ký đều đã hoàn tất đủ lượt điểm danh và cộng điểm rèn luyện.'
            : 'Bạn chưa có sự kiện đã đăng ký nào để gửi đơn điểm danh bù.',
      };

  const existingMakeupRequest = useMemo(() => {
    if (!selectedEv?.id) return null;
    const midcheckEnabled = Boolean(selectedEv.midcheck_enabled);
    const expandPhases = (type) => {
      if (type === 'BOTH') {
        return midcheckEnabled ? ['CHECKIN', 'MIDCHECK', 'CHECKOUT'] : ['CHECKIN', 'CHECKOUT'];
      }
      return [type];
    };
    const isOverlappingCheckType = (existingType, nextType) => {
      const existingPhases = expandPhases(existingType);
      const nextPhases = expandPhases(nextType);
      return existingPhases.some((phase) => nextPhases.includes(phase));
    };
    return (
      historyRows.find(
        (r) =>
          r.eventId === selectedEv.id &&
          (r.statusCode === 'PENDING_REVIEW' || r.statusCode === 'APPROVED') &&
          isOverlappingCheckType(r.checkType, checkType)
      ) || null
    );
  }, [historyRows, selectedEv?.id, selectedEv?.midcheck_enabled, checkType]);

  const dropzoneDisabled =
    !makeupWindow.allowed || isSelectedEventCompleted || Boolean(existingMakeupRequest) || submitting || files.length >= 3;

  const handleFileChange = async (e) => {
    if (!makeupWindow.allowed || Boolean(existingMakeupRequest) || submitting || filesRef.current.length >= 3) {
      e.target.value = '';
      return;
    }
    const picked = Array.from(e.target.files || []);
    e.target.value = '';
    if (!picked.length) return;

    const validItems = [];
    for (const rawFile of picked) {
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(rawFile.type)) {
        toast.error(`Tệp "${rawFile.name}" không đúng định dạng ảnh (JPG/PNG/WEBP).`);
        continue;
      }
      const compressed = await compressEvidenceImage(rawFile);
      if (!mountedRef.current) {
        validItems.forEach((item) => URL.revokeObjectURL(item.previewUrl));
        return;
      }
      if (compressed.size > 5 * 1024 * 1024) {
        toast.error(`Ảnh "${rawFile.name}" vượt quá giới hạn 5MB kể cả sau khi nén.`);
        continue;
      }
      const previewUrl = URL.createObjectURL(compressed);
      if (!mountedRef.current) {
        URL.revokeObjectURL(previewUrl);
        validItems.forEach((item) => URL.revokeObjectURL(item.previewUrl));
        return;
      }
      validItems.push({
        file: compressed,
        name: compressed.name,
        size: compressed.size,
        previewUrl,
      });
    }

    if (!mountedRef.current) {
      validItems.forEach((item) => URL.revokeObjectURL(item.previewUrl));
      return;
    }

    const prevCount = filesRef.current.length;
    if (prevCount + validItems.length > 3) {
      toast.warning('Chỉ giữ tối đa 3 ảnh minh chứng cho mỗi đơn.');
    }

    setFiles((prev) => {
      const combined = [...prev, ...validItems];
      const kept = combined.slice(0, 3);
      combined.slice(3).forEach((item) => URL.revokeObjectURL(item.previewUrl));
      return kept;
    });
  };

  const removeFile = (idx) => {
    setFiles((prev) => {
      const target = prev[idx];
      if (target) URL.revokeObjectURL(target.previewUrl);
      return prev.filter((_, i) => i !== idx);
    });
  };

  const handleSubmit = async (e) => {
    e.preventDefault();
    if (submitting) return;
    setFormErrors([]);

    if (isSelectedEventCompleted) {
      const msg = 'Sự kiện này bạn đã hoàn tất đủ các lượt điểm danh (+ĐRL), không cần gửi đơn điểm danh bù.';
      setFormErrors([msg]);
      toast.warning(msg);
      return;
    }
    if (existingMakeupRequest) {
      const msg = 'Bạn đã có yêu cầu điểm danh bù cho lượt này.';
      setFormErrors([msg]);
      toast.warning(msg);
      return;
    }
    if (!selectedEv || !makeupWindow.allowed) {
      setFormErrors([makeupWindow.message]);
      toast.warning(makeupWindow.message);
      return;
    }

    const errors = [];
    if (reasonText.trim().length < 10) {
      errors.push('Vui lòng nhập lý do gửi đơn điểm danh bù rõ ràng (tối thiểu 10 ký tự).');
    }
    if (files.length === 0) {
      errors.push('Vui lòng đính kèm ít nhất 1 ảnh minh chứng tham gia sự kiện.');
    }
    if (errors.length > 0) {
      setFormErrors(errors);
      toast.warning(errors[0]);
      return;
    }

    setSubmitting(true);
    setSubmitNetworkUncertain(false);
    try {
      const formData = new FormData();
      formData.append('event_id', selectedEv.id);
      formData.append('check_type', checkType);
      formData.append('reason', reasonText.trim());
      files.forEach((item) => formData.append('evidences', item.file, item.name));

      const res = await KmaApi.uploadForm('/makeup/submit', formData);
      toast.success(res?.message || 'Đã gửi yêu cầu điểm danh bù kèm minh chứng thành công!');

      clearMakeupDraft(makeupDraftKey);
      initialDraftRef.current = null;
      setFormErrors([]);
      setReasonText('');
      files.forEach((f) => URL.revokeObjectURL(f.previewUrl));
      setFiles([]);
      setActiveTab('history');
      setPage(1);
      await loadData();
      refreshNotifications();
    } catch (err) {
      const isUncertainNet = Boolean(
        err?.isTimeout ||
          err?.isNetworkError ||
          err?.isOffline ||
          !('status' in (err || {})) ||
          (Number(err?.status) >= 500 && Number(err?.status) <= 526)
      );
      setSubmitNetworkUncertain(isUncertainNet);
      const msg = err.message || 'Không thể gửi đơn điểm danh bù.';
      setFormErrors([msg]);
      toast.error(msg);
    } finally {
      setSubmitting(false);
    }
  };

  const availableMakeupYears = useMemo(
    () => extractAvailableYears(historyRows, (r) => r.submittedAtRaw),
    [historyRows]
  );

  const filteredHistory = useMemo(() => {
    const q = historySearch.trim().toLowerCase();
    return historyRows.filter((row) => {
      const stOk = historyStatus === 'all' || row.statusCode === historyStatus;
      const dateOk = matchesMonthYear(row.submittedAtRaw, historyMonth, historyYear);
      const qOk =
        !q ||
        (row.title || '').toLowerCase().includes(q) ||
        (row.location || '').toLowerCase().includes(q) ||
        (row.reason || '').toLowerCase().includes(q);
      return stOk && dateOk && qOk;
    });
  }, [historyRows, historyStatus, historyMonth, historyYear, historySearch]);

  const {
    page,
    setPage,
    pageSize,
    setPageSize,
    pagedItems: pagedHistory,
  } = useClientPagination(filteredHistory);

  return (
    <div className="makeup-page" style={{ maxWidth: 960, margin: '0 auto' }}>
      <div style={{ marginBottom: 20 }}>
        <h1 style={{ fontSize: 26, fontWeight: 800, color: 'var(--color-text-primary)', marginBottom: 4 }}>
          Yêu cầu điểm danh bù
        </h1>
        <p style={{ fontSize: 14, color: 'var(--color-text-muted)' }}>
          Gửi ảnh minh chứng bổ sung lượt Check-in / Check-out trong vòng {allowedHours} giờ sau khi sự kiện kết thúc
        </p>
      </div>

      <div className="filter-tabs" style={{ marginBottom: 20 }}>
        <button
          type="button"
          className={`filter-tab${activeTab === 'new' ? ' active' : ''}`}
          onClick={() => setActiveTab('new')}
        >
          + Gửi yêu cầu mới
        </button>
        <button
          type="button"
          className={`filter-tab${activeTab === 'history' ? ' active' : ''}`}
          onClick={() => setActiveTab('history')}
        >
          Lịch sử yêu cầu ({historyRows.length})
        </button>
      </div>

      {loading ? (
        <div className="card">
          <div className="card-body" style={{ textAlign: 'center', padding: 36, color: 'var(--color-text-muted)' }}>
            Đang tải dữ liệu điểm danh bù...
          </div>
        </div>
      ) : loadError && events.length === 0 && historyRows.length === 0 ? (
        <LoadErrorState variant="card" message={loadError} onRetry={loadData} />
      ) : activeTab === 'new' ? (
        <div className="card">
          <div className="card-header">
            <h3 style={{ fontSize: 16, margin: 0 }}>Mẫu đơn yêu cầu điểm danh bù</h3>
          </div>
          <div className="card-body">
            {formErrors.length > 0 && (
              <div className="kma-inline-error" role="alert" style={{ marginBottom: 16 }}>
                {formErrors.length === 1 ? (
                  formErrors[0]
                ) : (
                  <ul style={{ margin: 0, paddingLeft: 18, listStyle: 'disc' }}>
                    {formErrors.map((errMsg) => (
                      <li key={errMsg}>{errMsg}</li>
                    ))}
                  </ul>
                )}
                {submitNetworkUncertain && (
                  <div style={{ marginTop: 10 }}>
                    <button
                      type="button"
                      className="btn btn-outline btn-sm"
                      onClick={async () => {
                        setSubmitNetworkUncertain(false);
                        setFormErrors([]);
                        setActiveTab('history');
                        await loadData();
                      }}
                    >
                      Kiểm tra danh sách đơn đã gửi
                    </button>
                  </div>
                )}
              </div>
            )}

            <form noValidate onSubmit={handleSubmit}>
              <div className="grid grid-cols-2 gap-4">
                <div className="form-group">
                  <label className="form-label" htmlFor="makeupEventSelect">
                    Sự kiện cần điểm danh bù <span className="required">*</span>
                  </label>
                  <select
                    id="makeupEventSelect"
                    className="form-select"
                    value={selectedEventId}
                    onChange={(e) => {
                      setSelectedEventId(e.target.value);
                      if (formErrors.length) setFormErrors([]);
                    }}
                    disabled={eligibleEvents.length === 0}
                  >
                    {eligibleEvents.length === 0 ? (
                      <option value="">
                        {completedCount > 0
                          ? 'Đã hoàn tất điểm danh mọi sự kiện đã đăng ký'
                          : 'Chưa có sự kiện nào đã đăng ký'}
                      </option>
                    ) : (
                      eligibleEvents.map((ev) => (
                        <option key={ev.id} value={ev.id}>
                          {ev.title}
                        </option>
                      ))
                    )}
                  </select>
                </div>

                <div className="form-group">
                  <label className="form-label" htmlFor="makeupTypeSelect">
                    Lượt điểm danh bị thiếu <span className="required">*</span>
                  </label>
                  <select
                    id="makeupTypeSelect"
                    className="form-select"
                    value={checkType}
                    onChange={(e) => setCheckType(e.target.value)}
                    disabled={!makeupWindow.allowed || submitting}
                  >
                    <option value="CHECKIN">Lượt vào (Check-in)</option>
                    {selectedEv?.midcheck_enabled && (
                      <option value="MIDCHECK">Điểm danh giữa giờ</option>
                    )}
                    <option value="CHECKOUT">Lượt ra (Check-out)</option>
                    <option value="BOTH">
                      {selectedEv?.midcheck_enabled
                        ? 'Cả 3 lượt (Check-in, Giữa giờ & Check-out)'
                        : 'Cả 2 lượt (Check-in & Check-out)'}
                    </option>
                  </select>
                </div>
              </div>

              {selectedEv && selectedEventPhases.length > 0 && (
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 8,
                    flexWrap: 'wrap',
                    marginBottom: 16,
                    padding: '10px 12px',
                    borderRadius: 'var(--radius-md)',
                    background: 'var(--color-bg-muted)',
                    border: '1px solid var(--color-border)',
                    fontSize: 12.5,
                  }}
                >
                  <span style={{ fontWeight: 600, color: 'var(--color-text-secondary)' }}>
                    Trạng thái các lượt:
                  </span>
                  {selectedEventPhases.map((p) => (
                    <span
                      key={p.key}
                      className={`badge ${p.badge}`}
                      style={{ fontSize: 12, fontWeight: 600 }}
                    >
                      {p.label}: {p.statusText}
                    </span>
                  ))}
                </div>
              )}

              <div
                className="notice"
                style={{
                  marginBottom: 18,
                  borderColor: makeupWindow.allowed ? 'var(--color-success-border)' : '#FECACA',
                  background: makeupWindow.allowed ? 'var(--color-success-bg)' : 'var(--color-error-bg)',
                }}
              >
                <div
                  className="notice-title"
                  style={{ color: makeupWindow.allowed ? 'var(--color-success)' : 'var(--color-error)' }}
                >
                  {makeupWindow.allowed
                    ? `Đủ điều kiện gửi đơn (Trong hạn ${allowedHours} giờ)`
                    : makeupWindow.code === 'CHECKOUT_WINDOW_ACTIVE'
                    ? 'Đang trong khung Check-out trực tiếp'
                    : 'Không đủ điều kiện thời hạn'}
                </div>
                <p>{makeupWindow.message}</p>
              </div>

              {selectedConflictEv && (
                <div className="notice notice-warning" role="alert" style={{ marginBottom: 18 }}>
                  <div className="notice-title">Lưu ý trùng khung giờ sự kiện</div>
                  <p style={{ margin: 0 }}>
                    Trùng giờ với &ldquo;<strong>{selectedConflictEv.title}</strong>&rdquo; (
                    {formatEventTimeRange(selectedConflictEv.start_time, selectedConflictEv.end_time)}). Đơn sẽ không được
                    duyệt nếu bạn đã điểm danh hoặc gửi đơn cho sự kiện kia.
                  </p>
                </div>
              )}

              {existingMakeupRequest && (
                <div
                  className="notice"
                  style={{
                    marginBottom: 18,
                    borderColor: '#FDE68A',
                    background: 'var(--color-warning-bg)',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    gap: 12,
                    flexWrap: 'wrap',
                  }}
                >
                  <div>
                    <div className="notice-title" style={{ color: 'var(--color-warning)' }}>
                      Đã có yêu cầu điểm danh bù cho lượt này ({existingMakeupRequest.status})
                    </div>
                    <p style={{ margin: 0 }}>
                      Bạn đã gửi đơn cho lượt <strong>{existingMakeupRequest.checkLabel}</strong> của sự kiện này vào{' '}
                      {existingMakeupRequest.date} (trạng thái: <strong>{existingMakeupRequest.status}</strong>).
                    </p>
                  </div>
                  <button
                    type="button"
                    className="btn btn-outline btn-sm"
                    onClick={() => setActiveTab('history')}
                  >
                    Xem lịch sử
                  </button>
                </div>
              )}

              <div className="form-group">
                <label className="form-label" htmlFor="makeupReason">
                  Lý do yêu cầu điểm danh bù <span className="required">*</span>
                </label>
                <textarea
                  id="makeupReason"
                  className="form-input"
                  rows={4}
                  minLength={10}
                  placeholder="Nhập lý do cần điểm danh bù..."
                  value={reasonText}
                  onChange={(e) => {
                    setReasonText(e.target.value);
                    if (formErrors.length) setFormErrors([]);
                  }}
                  disabled={!makeupWindow.allowed || isSelectedEventCompleted || submitting}
                />
                <div className="form-hint">
                  Tối thiểu 10 ký tự ({reasonText.trim().length}/10).
                </div>
              </div>

              <div className="form-group">
                <label className="form-label">
                  Ảnh minh chứng tham gia ({files.length}/3 ảnh · JPG/PNG/WEBP, mỗi ảnh ≤ 5MB){' '}
                  <span className="required">*</span>
                </label>
                <label
                  style={{
                    display: 'block',
                    padding: '20px',
                    border: '1.5px dashed var(--color-border-rose)',
                    borderRadius: 'var(--radius-lg)',
                    background: !dropzoneDisabled ? 'var(--color-bg-rose)' : 'var(--color-bg-muted)',
                    textAlign: 'center',
                    cursor: !dropzoneDisabled ? 'pointer' : 'not-allowed',
                    opacity: !dropzoneDisabled ? 1 : 0.65,
                  }}
                >
                  <div style={{ fontWeight: 700, color: 'var(--color-primary)', marginBottom: 4 }}>
                    {files.length >= 3
                      ? 'Đã đính kèm đủ 3/3 ảnh minh chứng'
                      : `Bấm để chọn ảnh minh chứng từ máy (${files.length}/3)`}
                  </div>
                  <div style={{ fontSize: 13, color: 'var(--color-text-muted)' }}>
                    {files.length >= 3
                      ? 'Xóa bớt ảnh bên dưới nếu bạn muốn chọn ảnh khác'
                      : 'Ảnh chụp tại hội trường, thẻ sinh viên hoặc xác nhận Ban Tổ Chức'}
                  </div>
                  <input
                    type="file"
                    accept="image/jpeg,image/png,image/webp"
                    multiple
                    disabled={dropzoneDisabled}
                    style={{ display: 'none' }}
                    onChange={handleFileChange}
                  />
                </label>

                {files.length > 0 && (
                  <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginTop: 14 }}>
                    {files.map((item, idx) => (
                      <div
                        key={item.previewUrl}
                        style={{
                          position: 'relative',
                          width: 96,
                          height: 96,
                          borderRadius: 'var(--radius-md)',
                          overflow: 'hidden',
                          border: '1px solid var(--color-border)',
                        }}
                      >
                        <img
                          src={item.previewUrl}
                          alt={item.name}
                          style={{ width: '100%', height: '100%', objectFit: 'cover' }}
                        />
                        <button
                          type="button"
                          aria-label={`Xóa ảnh ${item.name}`}
                          disabled={submitting}
                          onClick={() => removeFile(idx)}
                          style={{
                            position: 'absolute',
                            top: 4,
                            right: 4,
                            width: 32,
                            height: 32,
                            borderRadius: '50%',
                            background: 'rgba(24,24,27,0.78)',
                            color: '#FFFFFF',
                            fontSize: 18,
                            lineHeight: 1,
                            display: 'flex',
                            alignItems: 'center',
                            justifyContent: 'center',
                            opacity: submitting ? 0.5 : 1,
                            cursor: submitting ? 'not-allowed' : 'pointer',
                          }}
                        >
                          ×
                        </button>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <button
                  type="submit"
                  className="btn btn-primary"
                  disabled={submitting || !makeupWindow.allowed || Boolean(existingMakeupRequest)}
                >
                  {submitting ? 'Đang gửi hồ sơ...' : 'Gửi yêu cầu điểm danh bù'}
                </button>
              </div>
            </form>
          </div>
        </div>
      ) : (
        <div className="card">
          <div className="card-header" style={{ flexWrap: 'wrap', gap: 10 }}>
            <h3 style={{ fontSize: 16, margin: 0 }}>Lịch sử yêu cầu điểm danh bù</h3>
            <span className="badge badge-neutral">{filteredHistory.length} yêu cầu</span>
          </div>
          <div
            className="card-body"
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              alignItems: 'center',
              gap: 10,
              flexWrap: 'wrap',
              borderBottom: '1px solid var(--color-border)',
            }}
          >
            <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
              <select
                className="form-select"
                style={{ width: 150 }}
                aria-label="Lọc trạng thái đơn bù"
                value={historyStatus}
                onChange={(e) => {
                  setHistoryStatus(e.target.value);
                  setPage(1);
                }}
              >
                <option value="all">Mọi trạng thái</option>
                <option value="APPROVED">Đã duyệt</option>
                <option value="PENDING_REVIEW">Chờ duyệt</option>
                <option value="REJECTED">Từ chối</option>
              </select>
              <MonthYearFilter
                month={historyMonth}
                year={historyYear}
                years={availableMakeupYears}
                onMonthChange={(v) => {
                  setHistoryMonth(v);
                  setPage(1);
                }}
                onYearChange={(v) => {
                  setHistoryYear(v);
                  setPage(1);
                }}
              />
            </div>
            <input
              type="text"
              className="form-input"
              style={{ maxWidth: 250 }}
              placeholder="Tìm theo tên sự kiện, lý do"
              value={historySearch}
              onChange={(e) => {
                setHistorySearch(e.target.value);
                setPage(1);
              }}
            />
          </div>
          {pagedHistory.length === 0 ? (
            <div className="kma-table-empty">
              {historyRows.length === 0
                ? 'Bạn chưa gửi yêu cầu điểm danh bù nào.'
                : 'Không có yêu cầu điểm danh bù nào phù hợp bộ lọc.'}
            </div>
          ) : (
            <>
              <div className="table-wrapper kma-desktop-table" style={{ border: 'none', borderRadius: 0 }}>
                <table>
                  <thead>
                    <tr>
                      <th>Sự kiện</th>
                      <th>Lượt</th>
                      <th>Ngày gửi</th>
                      <th>Trạng thái</th>
                      <th style={{ textAlign: 'right' }}>Thao tác</th>
                    </tr>
                  </thead>
                  <tbody>
                    {pagedHistory.map((row) => (
                      <tr key={row.id}>
                        <td>
                          <div style={{ fontWeight: 700 }}>{row.title}</div>
                          <div style={{ fontSize: 12.5, color: 'var(--color-text-muted)' }}>
                            {row.location}
                          </div>
                        </td>
                        <td>
                          <span className="badge badge-neutral">{row.checkLabel}</span>
                        </td>
                        <td>{row.date}</td>
                        <td>
                          <span className={`badge ${row.statusBadge}`}>{row.status}</span>
                        </td>
                        <td style={{ textAlign: 'right' }}>
                          <button
                            type="button"
                            className="btn btn-ghost btn-sm"
                            onClick={() => setModalDetail(row)}
                          >
                            Xem chi tiết
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <div className="kma-mobile-card-list">
                {pagedHistory.map((row) => (
                  <article key={row.id} className="kma-mobile-card">
                    <div className="kma-mobile-card-head">
                      <div className="kma-mobile-card-title">{row.title}</div>
                      <span className={`badge ${row.statusBadge}`}>{row.status}</span>
                    </div>
                    <div className="kma-mobile-card-meta">
                      <div>{row.location}</div>
                      <div>Ngày gửi: {row.date}</div>
                    </div>
                    <div
                      className="kma-mobile-card-badges"
                      style={{ justifyContent: 'space-between', alignItems: 'center' }}
                    >
                      <span className="badge badge-neutral">{row.checkLabel}</span>
                      <button
                        type="button"
                        className="btn btn-outline btn-sm"
                        onClick={() => setModalDetail(row)}
                      >
                        Xem chi tiết
                      </button>
                    </div>
                  </article>
                ))}
              </div>
            </>
          )}
          <Pagination
            page={page}
            totalItems={filteredHistory.length}
            pageSize={pageSize}
            onPageChange={setPage}
            onPageSizeChange={setPageSize}
            itemLabel="yêu cầu"
          />
        </div>
      )}

      <Modal
        open={Boolean(modalDetail)}
        onClose={() => setModalDetail(null)}
        title={modalDetail?.title || 'Chi tiết yêu cầu'}
        subtitle={modalDetail?.location}
        maxWidth={540}
        footer={
          <button type="button" className="btn btn-primary btn-sm" onClick={() => setModalDetail(null)}>
            Đóng
          </button>
        }
      >
        {modalDetail && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 12, fontSize: 14 }}>
            <div>
              <strong>Lượt thiếu:</strong> {modalDetail.checkLabel} | <strong>Ngày gửi:</strong>{' '}
              {modalDetail.date}
            </div>
            <div>
              <strong>Trạng thái:</strong>{' '}
              <span className={`badge ${modalDetail.statusBadge}`}>{modalDetail.status}</span>
            </div>
            <div>
              <strong>Lý do sinh viên:</strong>
              <p style={{ color: 'var(--color-text-secondary)', marginTop: 4 }}>{modalDetail.reason}</p>
            </div>
            {modalDetail.evidences.length > 0 && (
              <div>
                <strong>Ảnh minh chứng đính kèm ({modalDetail.evidences.length}):</strong>
                <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', justifyContent: 'center', marginTop: 10 }}>
                  {modalDetail.evidences.map((img) => (
                    <button
                      key={img.id}
                      type="button"
                      onClick={() =>
                        KmaApi.openProtectedMedia(img.image_url).catch(() =>
                          toast.error('Không thể mở ảnh minh chứng.')
                        )
                      }
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        padding: 4,
                        background: 'var(--color-bg-muted)',
                        cursor: 'pointer',
                        width: 150,
                        height: 150,
                        borderRadius: 'var(--radius-md)',
                        overflow: 'hidden',
                        border: '1px solid var(--color-border)',
                      }}
                    >
                      <ProtectedImage
                        src={img.image_url}
                        alt={img.file_name || 'Ảnh minh chứng'}
                        thumbSize={512}
                        style={{ maxWidth: '100%', maxHeight: '100%', objectFit: 'contain', display: 'block', margin: '0 auto' }}
                      />
                    </button>
                  ))}
                </div>
              </div>
            )}
            <div>
              <strong>Phản hồi xử lý ({modalDetail.reviewer}):</strong>
              {modalDetail.reviewedAt && (
                <div style={{ fontSize: 12.5, color: 'var(--color-text-muted)', marginTop: 2 }}>
                  Thời gian duyệt: {formatDateTimeVN(modalDetail.reviewedAt)}
                </div>
              )}
              <p style={{ color: 'var(--color-text-secondary)', marginTop: 4 }}>
                {modalDetail.reviewNote}
              </p>
            </div>
          </div>
        )}
      </Modal>
    </div>
  );
}
