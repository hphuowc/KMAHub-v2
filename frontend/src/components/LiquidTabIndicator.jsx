import { useLayoutEffect, useRef, useState } from 'react';

/**
 * Subtle Liquid Glass sliding pill indicator for horizontal tab/navigation bars.
 * Measures the active tab via useLayoutEffect + ResizeObserver, hides cleanly if
 * the container is hidden, vertical (mobile drawer), or wrapped to multiple rows,
 * and respects prefers-reduced-motion.
 */
export default function LiquidTabIndicator({
  containerRef,
  activeKey,
  measureKey = '',
  activeSelector = '.active',
  itemSelector = 'a, button',
  ignoreSelector = '',
  variant = 'pill',
  padX = 0,
  padY = 0,
}) {
  const [rect, setRect] = useState(null);
  const [animated, setAnimated] = useState(false);
  const [stretching, setStretching] = useState(false);
  const indicatorRef = useRef(null);
  const prevLeftRef = useRef(null);
  const prevActiveKeyRef = useRef(activeKey);
  const stretchTimerRef = useRef(null);

  useLayoutEffect(() => {
    const container = containerRef?.current || indicatorRef.current?.parentElement;
    if (!container) return undefined;

    let cancelled = false;
    let rafId = null;
    let ro = null;
    let observedActiveEl = null;

    const activeKeyChanged = prevActiveKeyRef.current !== activeKey;
    prevActiveKeyRef.current = activeKey;
    let didStretchThisSwitch = false;

    const syncActiveObserver = (el) => {
      if (!ro || observedActiveEl === el) return;
      if (observedActiveEl) ro.unobserve(observedActiveEl);
      observedActiveEl = el || null;
      if (observedActiveEl) ro.observe(observedActiveEl);
    };

    const clearRect = () => {
      syncActiveObserver(null);
      prevLeftRef.current = null;
      setRect(null);
    };

    const measure = () => {
      if (cancelled) return;
      const style = window.getComputedStyle(container);
      if (style.display === 'none' || style.visibility === 'hidden') {
        clearRect();
        return;
      }
      if (style.flexDirection === 'column' || style.flexDirection === 'column-reverse') {
        clearRect();
        return;
      }

      const containerBox = container.getBoundingClientRect();
      if (containerBox.width === 0 || containerBox.height === 0) {
        clearRect();
        return;
      }

      // Detect multi-row wrapping by comparing visible items' bottom edges
      const items = Array.from(container.querySelectorAll(itemSelector)).filter((el) => {
        const s = window.getComputedStyle(el);
        return s.display !== 'none' && s.visibility !== 'hidden' && el.getBoundingClientRect().width > 0;
      });
      if (items.length > 1) {
        const firstBottom = items[0].getBoundingClientRect().bottom;
        const hasWrappedRow = items.some(
          (el) => Math.abs(el.getBoundingClientRect().bottom - firstBottom) > 12
        );
        if (hasWrappedRow) {
          clearRect();
          return;
        }
      }

      const activeEl = container.querySelector(activeSelector);
      if (!activeEl || (ignoreSelector && activeEl.matches(ignoreSelector))) {
        clearRect();
        return;
      }

      syncActiveObserver(activeEl);

      const activeBox = activeEl.getBoundingClientRect();
      if (activeBox.width === 0 || activeBox.height === 0) {
        clearRect();
        return;
      }

      const nextLeft = activeBox.left - containerBox.left + container.scrollLeft - padX;
      const nextWidth = activeBox.width + padX * 2;
      const nextTop = activeBox.top - containerBox.top + container.scrollTop + padY;
      const nextHeight = Math.max(0, activeBox.height - padY * 2);

      const prevLeft = prevLeftRef.current;
      if (prevLeft !== null && Math.abs(prevLeft - nextLeft) > 2) {
        if (activeKeyChanged && !didStretchThisSwitch) {
          didStretchThisSwitch = true;
          setAnimated(true);
          setStretching(true);
          if (stretchTimerRef.current) clearTimeout(stretchTimerRef.current);
          stretchTimerRef.current = setTimeout(() => {
            stretchTimerRef.current = null;
            setStretching(false);
          }, 240);
        }
      } else if (prevLeft === null) {
        setAnimated(false);
      }

      prevLeftRef.current = nextLeft;
      setRect({
        left: nextLeft,
        top: nextTop,
        width: nextWidth,
        height: nextHeight,
      });
    };

    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(measure);
      ro.observe(container);
    }

    measure();
    rafId = window.requestAnimationFrame(measure);

    window.addEventListener('resize', measure);
    if (document.fonts?.ready) {
      document.fonts.ready.then(() => {
        if (!cancelled) measure();
      });
    }

    return () => {
      cancelled = true;
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      if (ro) ro.disconnect();
      window.removeEventListener('resize', measure);
      if (stretchTimerRef.current) {
        clearTimeout(stretchTimerRef.current);
        stretchTimerRef.current = null;
      }
      setStretching(false);
    };
  }, [containerRef, activeKey, measureKey, activeSelector, itemSelector, ignoreSelector, padX, padY]);

  return (
    <span
      ref={indicatorRef}
      aria-hidden="true"
      className={`kma-liquid-indicator kma-liquid-indicator-${variant}${animated ? ' is-animated' : ''}${stretching ? ' is-stretching' : ''}`}
      style={
        rect
          ? {
              width: `${rect.width}px`,
              height: `${rect.height}px`,
              transform: `translate3d(${rect.left}px, ${rect.top}px, 0)`,
            }
          : { display: 'none' }
      }
    >
      <span className="kma-liquid-indicator-glass" />
    </span>
  );
}
