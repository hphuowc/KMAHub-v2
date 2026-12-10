import { useState, useEffect, useMemo, useCallback } from 'react';
import { DEFAULT_PAGE_SIZE } from '../core/listUtils.js';

/**
 * Shared client-side pagination hook.
 * Clamps `page` automatically when `items` shrinks and resets `page` to 1 on `setPageSize`.
 */
export function useClientPagination(items = [], initialPageSize = DEFAULT_PAGE_SIZE) {
  const resolvedInitialSize =
    typeof initialPageSize === 'object' && initialPageSize !== null
      ? initialPageSize.initialPageSize ?? DEFAULT_PAGE_SIZE
      : initialPageSize;

  const [page, setPage] = useState(1);
  const [pageSize, setPageSizeState] = useState(resolvedInitialSize);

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

  return {
    page: safePage,
    setPage,
    pageSize,
    setPageSize,
    totalPages,
    pagedItems,
  };
}

export default useClientPagination;
