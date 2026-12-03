export default function BulkSelectionBar({
  selectedCount,
  pageSelectableCount,
  totalFilteredSelectableCount,
  allPageSelected,
  allFilteredSelected,
  onSelectAllFiltered,
  onClearSelection,
  itemLabel = 'mục',
  children,
}) {
  if (!selectedCount || selectedCount <= 0) {
    return null;
  }

  const canSelectAllFiltered =
    Boolean(allPageSelected) &&
    !allFilteredSelected &&
    Number(totalFilteredSelectableCount) > selectedCount &&
    typeof onSelectAllFiltered === 'function';

  return (
    <div className="kma-bulk-bar" role="region" aria-label="Thao tác hàng loạt">
      <div className="kma-bulk-bar-info">
        <span className="kma-bulk-count">
          Đã chọn <strong>{selectedCount}</strong> {itemLabel}
        </span>
        {canSelectAllFiltered && (
          <button
            type="button"
            className="kma-bulk-select-all-btn"
            onClick={onSelectAllFiltered}
          >
            Chọn toàn bộ {totalFilteredSelectableCount} {itemLabel} khớp bộ lọc
          </button>
        )}
        {allFilteredSelected && totalFilteredSelectableCount > (pageSelectableCount || 0) && (
          <span className="kma-bulk-all-badge">
            Đang chọn toàn bộ {totalFilteredSelectableCount} {itemLabel} khớp bộ lọc
          </span>
        )}
        {typeof onClearSelection === 'function' && (
          <button
            type="button"
            className="btn btn-ghost btn-sm kma-bulk-clear-btn"
            onClick={onClearSelection}
          >
            Bỏ chọn
          </button>
        )}
      </div>

      {children && <div className="kma-bulk-bar-actions">{children}</div>}
    </div>
  );
}
