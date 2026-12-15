import { useState, useEffect, useMemo, useCallback } from 'react';
import { DEFAULT_PAGE_SIZE } from '../core/listUtils.js';

const DEFAULT_GET_ID = (item) => item?.id;
const DEFAULT_IS_SELECTABLE = () => true;

/**
 * Shared client-side pagination + multi-row selection hook.
 * Automatically clamps `page` when the filtered list shrinks and prunes stale IDs from selection.
 */
export function useTableSelection(
  items = [],
  {
    getId = DEFAULT_GET_ID,
    isSelectable = DEFAULT_IS_SELECTABLE,
    initialPageSize = DEFAULT_PAGE_SIZE,
  } = {}
) {
  const [page, setPage] = useState(1);
  const [pageSize, setPageSizeState] = useState(initialPageSize);
  const [selectedIds, setSelectedIds] = useState(() => new Set());

  const safeItems = useMemo(() => (Array.isArray(items) ? items : []), [items]);
  const totalPages = Math.max(1, Math.ceil(safeItems.length / pageSize));
  const safePage = Math.min(page, totalPages);

  useEffect(() => {
    if (page > totalPages) {
      setPage(totalPages);
    }
  }, [page, totalPages]);

  const setPageSize = useCallback((nextSize) => {
    setPageSizeState(nextSize);
    setPage(1);
  }, []);

  const pagedItems = useMemo(() => {
    const start = (safePage - 1) * pageSize;
    return safeItems.slice(start, start + pageSize);
  }, [safeItems, safePage, pageSize]);

  const selectableItems = useMemo(
    () => safeItems.filter((item) => isSelectable(item)),
    [safeItems, isSelectable]
  );
  const selectablePageItems = useMemo(
    () => pagedItems.filter((item) => isSelectable(item)),
    [pagedItems, isSelectable]
  );

  const selectableIds = useMemo(
    () => selectableItems.map((item) => getId(item)),
    [selectableItems, getId]
  );
  const selectablePageIds = useMemo(
    () => selectablePageItems.map((item) => getId(item)),
    [selectablePageItems, getId]
  );

  const selectableIdsSignature = useMemo(
    () => selectableIds.join('\u0001'),
    [selectableIds]
  );

  useEffect(() => {
    const allowed = new Set(selectableIds);
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      const next = new Set();
      prev.forEach((id) => {
        if (allowed.has(id)) {
          next.add(id);
        } else {
          changed = true;
        }
      });
      return changed ? next : prev;
    });
    // Reset selection/page when filter key changes
  }, [selectableIdsSignature]);

  const selectedOnPageCount = selectablePageIds.filter((id) => selectedIds.has(id)).length;
  const allPageSelected =
    selectablePageIds.length > 0 && selectedOnPageCount === selectablePageIds.length;
  const somePageSelected = selectedOnPageCount > 0 && !allPageSelected;
  const allFilteredSelected =
    selectableIds.length > 0 && selectedIds.size === selectableIds.length;

  const toggleSelectRow = useCallback((id) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }, []);

  const toggleSelectPage = () => {
    if (selectablePageIds.length === 0) return;
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allPageSelected) {
        selectablePageIds.forEach((id) => next.delete(id));
      } else {
        selectablePageIds.forEach((id) => next.add(id));
      }
      return next;
    });
  };

  const selectAllFiltered = () => {
    setSelectedIds(new Set(selectableIds));
  };

  const clearSelection = useCallback(() => {
    setSelectedIds(new Set());
  }, []);

  return {
    page: safePage,
    setPage,
    pageSize,
    setPageSize,
    totalPages,
    pagedItems,
    selectedIds,
    setSelectedIds,
    selectableItems,
    selectablePageItems,
    selectableIds,
    selectablePageIds,
    allPageSelected,
    somePageSelected,
    allFilteredSelected,
    toggleSelectPage,
    toggleSelectRow,
    selectAllFiltered,
    clearSelection,
  };
}

export default useTableSelection;
