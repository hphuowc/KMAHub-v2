import { useState, useEffect, useMemo, useCallback, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import { KmaApi, isAbortError } from '../core/api.js';
import { useFeedback } from '../context/FeedbackContext.jsx';

/**
 * Shared BTC event selector hook.
 * Loads `/btc/events`, exposes loading/error/retry state, and keeps the selected event
 * synchronized with URL `?eventId=` / `?event=` query parameters.
 */
export function useBtcEventSelector({
  errorMessage = 'Không thể tải danh sách sự kiện.',
  showErrorToast = true,
  onError = null,
  onUrlEventSync = null,
} = {}) {
  const [searchParams, setSearchParams] = useSearchParams();
  const queryEventId = searchParams.get('eventId') || searchParams.get('event') || '';
  const { toast } = useFeedback();

  const [events, setEvents] = useState([]);
  const [eventsLoading, setEventsLoading] = useState(true);
  const [eventsLoadError, setEventsLoadError] = useState('');
  const [selectedEventId, setSelectedEventId] = useState(queryEventId);

  const initialQueryEventIdRef = useRef(queryEventId);
  const prevQueryEventIdRef = useRef(queryEventId);
  const selectedEventIdRef = useRef(selectedEventId);
  const reqSeqRef = useRef(0);
  const onErrorRef = useRef(onError);
  const onUrlEventSyncRef = useRef(onUrlEventSync);

  selectedEventIdRef.current = selectedEventId;
  onErrorRef.current = onError;
  onUrlEventSyncRef.current = onUrlEventSync;

  const loadEvents = useCallback(
    async (silent = false) => {
      const reqId = ++reqSeqRef.current;
      const initEventId = initialQueryEventIdRef.current;
      if (!silent) {
        setEventsLoading(true);
        setEventsLoadError('');
      }
      try {
        const res = await KmaApi.get('/btc/events');
        if (reqSeqRef.current !== reqId) return [];
        const list = Array.isArray(res) ? res : [];
        setEvents(list);
        setEventsLoadError('');
        initialQueryEventIdRef.current = '';
        setSelectedEventId((prev) => {
          if (initEventId && list.some((e) => e.id === initEventId)) return initEventId;
          if (prev && list.some((e) => e.id === prev)) return prev;
          return list[0]?.id || '';
        });
        return list;
      } catch (err) {
        if (isAbortError(err) || reqSeqRef.current !== reqId) {
          return [];
        }
        const msg = err.message || errorMessage;
        if (!silent) {
          setEventsLoadError(msg);
          if (showErrorToast) {
            toast.error(msg);
          }
          onErrorRef.current?.(msg, err);
        }
        return [];
      } finally {
        if (!silent && reqSeqRef.current === reqId) {
          setEventsLoading(false);
        }
      }
    },
    [errorMessage, showErrorToast, toast]
  );

  useEffect(() => {
    loadEvents(false);
  }, [loadEvents]);

  useEffect(() => {
    if (!queryEventId) {
      prevQueryEventIdRef.current = '';
      return;
    }
    if (events.length === 0) return;
    if (queryEventId === prevQueryEventIdRef.current) return;
    prevQueryEventIdRef.current = queryEventId;
    if (events.some((e) => e.id === queryEventId) && queryEventId !== selectedEventIdRef.current) {
      setSelectedEventId(queryEventId);
      onUrlEventSyncRef.current?.(queryEventId);
    }
  }, [queryEventId, events]);

  const selectEvent = useCallback(
    (nextId, extraParams = null) => {
      setSelectedEventId(nextId);
      setSearchParams((prev) => {
        const next = new URLSearchParams(prev);
        next.delete('event');
        if (nextId) {
          next.set('eventId', nextId);
        } else {
          next.delete('eventId');
        }
        if (extraParams && typeof extraParams === 'object') {
          Object.entries(extraParams).forEach(([key, value]) => {
            if (value === null || value === undefined || value === '') {
              next.delete(key);
            } else {
              next.set(key, String(value));
            }
          });
        }
        return next;
      });
    },
    [setSearchParams]
  );

  const selectedEvent = useMemo(
    () => events.find((e) => e.id === selectedEventId) || events[0] || null,
    [events, selectedEventId]
  );

  return {
    events,
    setEvents,
    eventsLoading,
    eventsLoadError,
    selectedEventId,
    setSelectedEventId,
    selectedEvent,
    currentEvent: selectedEvent,
    selectEvent,
    loadEvents,
    reloadEvents: loadEvents,
    searchParams,
    setSearchParams,
    queryEventId,
  };
}

export default useBtcEventSelector;
