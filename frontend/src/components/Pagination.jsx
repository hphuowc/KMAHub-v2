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
  pageSize = 8,
  onPageChange,
  itemLabel = 'mục',
}) {
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
  const safePage = Math.min(Math.max(1, page), totalPages);
  const startIdx = totalItems === 0 ? 0 : (safePage - 1) * pageSize + 1;
  const endIdx = Math.min(totalItems, safePage * pageSize);

  const pageItems = buildPageItems(safePage, totalPages);

  return (
    <div className="kma-pagination">
      <div className="kma-pagination-info">
        Hiển thị <strong>{startIdx}</strong>–<strong>{endIdx}</strong> trên tổng{' '}
        <strong>{totalItems}</strong> {itemLabel}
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
