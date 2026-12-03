import { PAGE_SIZE_OPTIONS, DEFAULT_PAGE_SIZE } from '../core/listUtils.js';

function buildPageItems(current, total) {
  if (total <= 7) {
    return Array.from({ length: total }, (_, idx) => idx + 1);
  }
  const items = [1];
  const left = Math.max(2, current - 1);
  const right = Math.min(total - 1, current + 1);

  if (left > 2) items.push('left-ellipsis');
  for (let p = left; p <= right; p += 1) {
    items.push(p);
  }
  if (right < total - 1) items.push('right-ellipsis');
  items.push(total);
  return items;
}

export default function Pagination({
  page,
  totalItems,
  pageSize = DEFAULT_PAGE_SIZE,
  onPageChange,
  onPageSizeChange,
  pageSizeOptions = PAGE_SIZE_OPTIONS,
  itemLabel = 'mục',
}) {
  if (!totalItems || totalItems <= 0) {
    return null;
  }

  const safePageSize = Math.max(1, Number(pageSize) || DEFAULT_PAGE_SIZE);
  const totalPages = Math.max(1, Math.ceil(totalItems / safePageSize));
  const safePage = Math.min(Math.max(1, page), totalPages);
  const startIdx = (safePage - 1) * safePageSize + 1;
  const endIdx = Math.min(totalItems, safePage * safePageSize);

  const pageItems = buildPageItems(safePage, totalPages);

  const normalizedOptions = pageSizeOptions.includes(safePageSize)
    ? pageSizeOptions
    : [...pageSizeOptions, safePageSize].sort((a, b) => a - b);

  return (
    <div className="kma-pagination">
      <div className="kma-pagination-left">
        <div className="kma-pagination-info">
          Hiển thị <strong>{startIdx}</strong>–<strong>{endIdx}</strong> trên tổng{' '}
          <strong>{totalItems}</strong> {itemLabel}
        </div>
        {typeof onPageSizeChange === 'function' && (
          <label className="kma-pagination-size">
            <span>Hiển thị:</span>
            <select
              className="form-select kma-pagination-size-select"
              aria-label="Số mục hiển thị mỗi trang"
              value={safePageSize}
              onChange={(e) => {
                const nextSize = Number(e.target.value);
                onPageSizeChange(nextSize);
                if (typeof onPageChange === 'function') {
                  onPageChange(1);
                }
              }}
            >
              {normalizedOptions.map((opt) => (
                <option key={opt} value={opt}>
                  {opt}
                </option>
              ))}
            </select>
            <span>/ trang</span>
          </label>
        )}
      </div>

      {totalPages > 1 && (
        <div className="kma-pagination-controls">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={safePage <= 1}
            onClick={() => onPageChange(safePage - 1)}
            aria-label="Trang trước"
          >
            ← Trước
          </button>
          {pageItems.map((item) =>
            typeof item === 'string' ? (
              <span key={item} className="kma-pagination-ellipsis" aria-hidden="true">
                …
              </span>
            ) : (
              <button
                key={item}
                type="button"
                className={`kma-page-btn${item === safePage ? ' active' : ''}`}
                onClick={() => onPageChange(item)}
                aria-current={item === safePage ? 'page' : undefined}
              >
                {item}
              </button>
            )
          )}
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={safePage >= totalPages}
            onClick={() => onPageChange(safePage + 1)}
            aria-label="Trang sau"
          >
            Sau →
          </button>
        </div>
      )}
    </div>
  );
}
