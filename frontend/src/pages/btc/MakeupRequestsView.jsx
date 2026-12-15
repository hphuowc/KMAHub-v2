import { useEffect, useRef } from 'react';
import { formatDateTimeVN } from '../../core/dataStore.js';
import { phaseLabelVN } from '../../core/listUtils.js';

const COMPACT_BTN_STYLE = { padding: '5px 9px', fontSize: 12.5 };

export default function MakeupRequestsView({
  rows,
  selectedIds,
  allPageSelected,
  somePageSelected,
  selectablePageCount,
  isRowSelectable,
  isEventLocked,
  reviewBusy,
  onToggleSelectPage,
  onToggleSelectRow,
  onInspectRow,
  onReviewMakeup,
}) {
  const selectAllRef = useRef(null);
  const mobileSelectAllRef = useRef(null);

  useEffect(() => {
    if (selectAllRef.current) {
      selectAllRef.current.indeterminate = somePageSelected;
    }
    if (mobileSelectAllRef.current) {
      mobileSelectAllRef.current.indeterminate = somePageSelected;
    }
  }, [somePageSelected]);

  return (
    <>
      <div className="table-wrapper kma-desktop-table" style={{ border: 'none', borderRadius: 0 }}>
        <table>
          <thead>
            <tr>
              <th style={{ width: 40, textAlign: 'center' }}>
                <input
                  ref={selectAllRef}
                  type="checkbox"
                  aria-label="Chọn tất cả đơn điểm danh bù trên trang này"
                  checked={allPageSelected}
                  disabled={selectablePageCount === 0}
                  onChange={onToggleSelectPage}
                  style={{ width: 16, height: 16, accentColor: 'var(--color-primary)', cursor: 'pointer' }}
                />
              </th>
              <th>Sinh viên</th>
              <th>Lượt xin bù</th>
              <th>Thời gian gửi</th>
              <th>Minh chứng</th>
              <th>Trạng thái</th>
              <th style={{ textAlign: 'right' }}>Thao tác</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((mk) => {
              const selectable = isRowSelectable(mk);
              const checked = selectedIds.has(mk.id);
              return (
                <tr key={mk.id} className={checked ? 'kma-row-selected' : undefined}>
                  <td style={{ textAlign: 'center' }}>
                    <input
                      type="checkbox"
                      aria-label={`Chọn đơn điểm danh bù của ${mk.student_name}`}
                      checked={checked}
                      disabled={!selectable}
                      title={
                        !selectable
                          ? isEventLocked
                            ? 'Sự kiện đang bị Admin tạm khóa kiểm duyệt'
                            : 'Chỉ có thể chọn hàng loạt các đơn đang Chờ duyệt'
                          : undefined
                      }
                      onChange={() => onToggleSelectRow(mk.id)}
                      style={{
                        width: 16,
                        height: 16,
                        accentColor: 'var(--color-primary)',
                        cursor: selectable ? 'pointer' : 'not-allowed',
                      }}
                    />
                  </td>
                  <td>
                    <div style={{ fontWeight: 700 }}>{mk.student_name}</div>
                    <div style={{ fontSize: 12.5, color: 'var(--color-text-muted)' }}>
                      {mk.student_code} | {mk.class_name || '—'}
                    </div>
                  </td>
                  <td>
                    <span className="badge badge-neutral">
                      {phaseLabelVN(mk.check_type, { short: true, fallback: mk.check_type || '—' })}
                    </span>
                  </td>
                  <td style={{ whiteSpace: 'nowrap', fontSize: 13 }}>{formatDateTimeVN(mk.submitted_at)}</td>
                  <td>{mk.evidences?.length || 0} ảnh</td>
                  <td>
                    <span
                      className={`badge ${
                        mk.status === 'APPROVED'
                          ? 'badge-success'
                          : mk.status === 'PENDING_REVIEW'
                          ? 'badge-warning'
                          : 'badge-error'
                      }`}
                    >
                      {mk.status === 'APPROVED'
                        ? 'Đã duyệt'
                        : mk.status === 'PENDING_REVIEW'
                        ? 'Chờ duyệt'
                        : 'Từ chối'}
                    </span>
                  </td>
                  <td style={{ textAlign: 'right' }}>
                    <div style={{ display: 'inline-flex', gap: 5, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        style={COMPACT_BTN_STYLE}
                        onClick={() => onInspectRow(mk)}
                      >
                        Xem đơn
                      </button>
                      {mk.status === 'PENDING_REVIEW' && (
                        <>
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            style={COMPACT_BTN_STYLE}
                            disabled={isEventLocked || reviewBusy}
                            title={isEventLocked ? 'Sự kiện đang bị Admin tạm khóa kiểm duyệt' : undefined}
                            onClick={() => onReviewMakeup(mk, 'APPROVED')}
                          >
                            Duyệt
                          </button>
                          <button
                            type="button"
                            className="btn btn-danger btn-sm"
                            style={COMPACT_BTN_STYLE}
                            disabled={isEventLocked || reviewBusy}
                            title={isEventLocked ? 'Sự kiện đang bị Admin tạm khóa kiểm duyệt' : undefined}
                            onClick={() => onReviewMakeup(mk, 'REJECTED')}
                          >
                            Từ chối
                          </button>
                        </>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      {selectablePageCount > 0 && (
        <div className="kma-mobile-select-all-bar">
          <label>
            <input
              ref={mobileSelectAllRef}
              type="checkbox"
              aria-label="Chọn tất cả đơn điểm danh bù trên trang này"
              checked={allPageSelected}
              onChange={onToggleSelectPage}
            />
            <span>Chọn tất cả trên trang này ({selectablePageCount})</span>
          </label>
          {selectedIds.size > 0 && (
            <span style={{ color: 'var(--color-primary)', fontSize: 12.5 }}>
              Đã chọn {selectedIds.size}
            </span>
          )}
        </div>
      )}

      <div className="kma-mobile-card-list">
        {rows.map((mk) => {
          const selectable = isRowSelectable(mk);
          const checked = selectedIds.has(mk.id);
          return (
            <article
              key={mk.id}
              className={`kma-mobile-card${checked ? ' kma-row-selected' : ''}`}
            >
              <div className="kma-mobile-card-head">
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, minWidth: 0 }}>
                  <input
                    type="checkbox"
                    aria-label={`Chọn đơn điểm danh bù của ${mk.student_name}`}
                    checked={checked}
                    disabled={!selectable}
                    onChange={() => onToggleSelectRow(mk.id)}
                    style={{
                      width: 18,
                      height: 18,
                      marginTop: 2,
                      flexShrink: 0,
                      accentColor: 'var(--color-primary)',
                    }}
                  />
                  <div style={{ minWidth: 0 }}>
                    <div className="kma-mobile-card-title">{mk.student_name}</div>
                    <div className="kma-mobile-card-sub">
                      {mk.student_code} · {mk.class_name || '—'}
                    </div>
                  </div>
                </div>
                <span
                  className={`badge ${
                    mk.status === 'APPROVED'
                      ? 'badge-success'
                      : mk.status === 'PENDING_REVIEW'
                      ? 'badge-warning'
                      : 'badge-error'
                  }`}
                >
                  {mk.status === 'APPROVED'
                    ? 'Đã duyệt'
                    : mk.status === 'PENDING_REVIEW'
                    ? 'Chờ duyệt'
                    : 'Từ chối'}
                </span>
              </div>

              <div className="kma-mobile-card-meta">
                <div>
                  Lượt xin bù:{' '}
                  <strong>
                    {phaseLabelVN(mk.check_type, { short: true, fallback: mk.check_type || '—' })}
                  </strong>{' '}
                  · {mk.evidences?.length || 0} ảnh minh chứng
                </div>
                <div>Gửi lúc: {formatDateTimeVN(mk.submitted_at)}</div>
              </div>

              <div className="kma-mobile-card-actions">
                <button
                  type="button"
                  className="btn btn-outline btn-sm"
                  onClick={() => onInspectRow(mk)}
                >
                  Xem đơn
                </button>
                {mk.status === 'PENDING_REVIEW' && (
                  <>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={isEventLocked || reviewBusy}
                      onClick={() => onReviewMakeup(mk, 'APPROVED')}
                    >
                      Duyệt
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      disabled={isEventLocked || reviewBusy}
                      onClick={() => onReviewMakeup(mk, 'REJECTED')}
                    >
                      Từ chối
                    </button>
                  </>
                )}
              </div>
            </article>
          );
        })}
      </div>
    </>
  );
}
