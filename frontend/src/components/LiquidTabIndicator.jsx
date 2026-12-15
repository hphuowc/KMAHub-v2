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
  const [isHovering, setIsHovering] = useState(false);
  const indicatorRef = useRef(null);
  const prevLeftRef = useRef(null);
  const prevActiveKeyRef = useRef(activeKey);
  const stretchTimerRef = useRef(null);
  const hoveredElRef = useRef(null);

  useLayoutEffect(() => {
    const container = containerRef?.current || indicatorRef.current?.parentElement;
    if (!container) return undefined;

    let cancelled = false;
    let rafId = null;
    let ro = null;
    let observedTargetEl = null;

    const activeKeyChanged = prevActiveKeyRef.current !== activeKey;
    prevActiveKeyRef.current = activeKey;
    let didStretchThisSwitch = false;

    const syncTargetObserver = (el) => {
      if (!ro || observedTargetEl === el) return;
      if (observedTargetEl) ro.unobserve(observedTargetEl);
      observedTargetEl = el || null;
      if (observedTargetEl) ro.observe(observedTargetEl);
    };

    const clearRect = () => {
      syncTargetObserver(null);
      prevLeftRef.current = null;
      setRect(null);
    };

    const triggerStretch = () => {
      setStretching(true);
      if (stretchTimerRef.current) clearTimeout(stretchTimerRef.current);
      stretchTimerRef.current = setTimeout(() => {
        stretchTimerRef.current = null;
        setStretching(false);
      }, 220);
    };

    const measure = ({ forceAnimate = false, allowStretch = false } = {}) => {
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

      if (hoveredElRef.current && !container.contains(hoveredElRef.current)) {
        hoveredElRef.current = null;
        setIsHovering(false);
      }

      const targetEl = hoveredElRef.current || container.querySelector(activeSelector);
      if (!targetEl || (ignoreSelector && targetEl.matches(ignoreSelector))) {
        clearRect();
        return;
      }

      syncTargetObserver(targetEl);

      const targetBox = targetEl.getBoundingClientRect();
      if (targetBox.width === 0 || targetBox.height === 0) {
        clearRect();
        return;
      }

      const nextLeft = targetBox.left - containerBox.left + container.scrollLeft - padX;
      const nextWidth = targetBox.width + padX * 2;
      const nextTop = targetBox.top - containerBox.top + container.scrollTop + padY;
      const nextHeight = Math.max(0, targetBox.height - padY * 2);

      const prevLeft = prevLeftRef.current;
      const delta = prevLeft !== null ? Math.abs(prevLeft - nextLeft) : 0;
      if (prevLeft !== null && delta > 2) {
        if (forceAnimate) {
          setAnimated(true);
          if (allowStretch && delta > 8) {
            triggerStretch();
          }
        } else if (activeKeyChanged && !didStretchThisSwitch) {
          didStretchThisSwitch = true;
          setAnimated(true);
          triggerStretch();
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

    const isFineMousePointer = (e) => {
      if (e.pointerType && e.pointerType !== 'mouse') return false;
      if (
        typeof window.matchMedia === 'function' &&
        !window.matchMedia('(hover: hover) and (pointer: fine)').matches
      ) {
        return false;
      }
      return true;
    };

    const handlePointerOver = (e) => {
      if (!isFineMousePointer(e)) return;
      const item = e.target?.closest?.(itemSelector);
      if (!item || !container.contains(item)) return;
      if (ignoreSelector && item.matches(ignoreSelector)) return;
      if (hoveredElRef.current === item) return;
      hoveredElRef.current = item;
      setIsHovering(true);
      measure({ forceAnimate: true, allowStretch: true });
    };

    const handlePointerLeave = () => {
      if (!hoveredElRef.current) return;
      hoveredElRef.current = null;
      setIsHovering(false);
      measure({ forceAnimate: true, allowStretch: true });
    };

    const handleResize = () => measure();

    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver(handleResize);
      ro.observe(container);
    }

    measure();
    rafId = window.requestAnimationFrame(() => measure());

    window.addEventListener('resize', handleResize);
    container.addEventListener('pointerover', handlePointerOver);
    container.addEventListener('pointerleave', handlePointerLeave);
    if (document.fonts?.ready) {
      document.fonts.ready.then(() => {
        if (!cancelled) measure();
      });
    }

    return () => {
      cancelled = true;
      if (rafId !== null) window.cancelAnimationFrame(rafId);
      if (ro) ro.disconnect();
      window.removeEventListener('resize', handleResize);
      container.removeEventListener('pointerover', handlePointerOver);
      container.removeEventListener('pointerleave', handlePointerLeave);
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
      className={`kma-liquid-indicator kma-liquid-indicator-${variant}${animated ? ' is-animated' : ''}${stretching ? ' is-stretching' : ''}${isHovering ? ' is-hovering' : ''}`}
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
