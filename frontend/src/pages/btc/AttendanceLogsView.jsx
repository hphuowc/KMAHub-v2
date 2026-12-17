import { useEffect, useRef } from 'react';
import { formatTimeOnly } from '../../core/dataStore.js';
import { phaseLabelVN } from '../../core/listUtils.js';

const COMPACT_BTN_STYLE = { padding: '5px 9px', fontSize: 12.5 };

export default function AttendanceLogsView({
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
  onApproveLog,
  onRejectLog,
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
                  aria-label="Chọn tất cả lượt điểm danh trên trang này"
                  checked={allPageSelected}
                  disabled={selectablePageCount === 0}
                  onChange={onToggleSelectPage}
                  style={{ width: 16, height: 16, accentColor: 'var(--color-primary)', cursor: 'pointer' }}
                />
              </th>
              <th>Sinh viên</th>
              <th>Lượt / Giờ</th>
              <th>GPS</th>
              <th>Khuôn mặt</th>
              <th>Trạng thái</th>
              <th style={{ textAlign: 'right' }}>Thao tác</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const isReview =
                row.validation_status === 'PENDING_REVIEW' || row.validation_status === 'INVALID';
              const isValid =
                row.validation_status === 'VALID' || row.validation_status === 'MANUAL_APPROVED';
              const selectable = isRowSelectable(row);
              const checked = selectedIds.has(row.id);
              return (
                <tr key={row.id} className={checked ? 'kma-row-selected' : undefined}>
                  <td style={{ textAlign: 'center' }}>
                    <input
                      type="checkbox"
                      aria-label={`Chọn lượt điểm danh của ${row.student_name}`}
                      checked={checked}
                      disabled={!selectable}
                      title={
                        !selectable
                          ? isEventLocked || row?.locked
                            ? 'Sự kiện đang bị Admin tạm khóa kiểm duyệt'
                            : 'Chỉ có thể chọn hàng loạt các lượt đang Chờ duyệt'
                          : undefined
                      }
                      onChange={() => onToggleSelectRow(row.id)}
                      style={{
                        width: 16,
                        height: 16,
                        accentColor: 'var(--color-primary)',
                        cursor: selectable ? 'pointer' : 'not-allowed',
                      }}
                    />
                  </td>
                  <td>
                    <div style={{ fontWeight: 700 }}>{row.student_name}</div>
                    <div style={{ fontSize: 12.5, color: 'var(--color-text-muted)' }}>
                      {row.student_code} | {row.class_name || '—'}
                    </div>
                  </td>
                  <td style={{ whiteSpace: 'nowrap' }}>
                    <span className="badge badge-neutral">
                      {phaseLabelVN(row.check_type, { short: true, fallback: row.check_type || '—' })}
                    </span>{' '}
                    <span style={{ fontSize: 13, marginLeft: 4 }}>{formatTimeOnly(row.checked_at)}</span>
                  </td>
                  <td style={{ whiteSpace: 'nowrap' }}>
                    <span
                      style={{
                        fontWeight: 600,
                        color:
                          row.distance_meters == null
                            ? 'var(--color-text-muted)'
                            : row.gps_valid
                            ? 'var(--color-success)'
                            : 'var(--color-warning)',
                      }}
                    >
                      {row.distance_meters == null
                        ? row.validation_status === 'MANUAL_APPROVED'
                          ? 'Duyệt thủ công'
                          : '—'
                        : row.gps_valid
                        ? `Trong ${row.distance_meters}m`
                        : `Lệch ${row.distance_meters}m / ${row.radius_meters}m`}
                    </span>
                  </td>
                  <td style={{ whiteSpace: 'nowrap' }}>
                    <span
                      style={{
                        fontWeight: 600,
                        color:
                          row.face_match_percent == null
                            ? 'var(--color-text-muted)'
                            : row.face_valid
                            ? 'var(--color-success)'
                            : 'var(--color-error)',
                      }}
                    >
                      {row.face_match_percent != null
                        ? `${row.face_match_percent}%`
                        : row.validation_status === 'MANUAL_APPROVED'
                        ? 'Duyệt thủ công'
                        : '—'}
                    </span>
                    {row.liveness_score !== null && row.liveness_score !== undefined && (
                      <div
                        style={{
                          fontSize: 11.5,
                          color: row.liveness_passed ? 'var(--color-success)' : 'var(--color-warning)',
                        }}
                      >
                        {row.liveness_passed
                          ? `Người thật ✓ (${row.liveness_score}%)`
                          : `Xác thực thật ${row.liveness_score}%`}
                      </div>
                    )}
                  </td>
                  <td>
                    <span
                      className={`badge ${
                        isValid ? 'badge-success' : isReview ? 'badge-warning' : 'badge-error'
                      }`}
                    >
                      {row.validation_status === 'VALID'
                        ? 'Hợp lệ'
                        : row.validation_status === 'MANUAL_APPROVED'
                        ? 'Đã duyệt bù'
                        : isReview
                        ? 'Chờ duyệt'
                        : 'Đã từ chối'}
                    </span>
                  </td>
                  <td style={{ textAlign: 'right' }}>
                    <div style={{ display: 'inline-flex', gap: 5, flexWrap: 'wrap', justifyContent: 'flex-end' }}>
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        style={COMPACT_BTN_STYLE}
                        onClick={() => onInspectRow(row)}
                      >
                        Chi tiết
                      </button>
                      {isReview && (
                        <>
                          <button
                            type="button"
                            className="btn btn-primary btn-sm"
                            style={COMPACT_BTN_STYLE}
                            disabled={isEventLocked || reviewBusy}
                            title={isEventLocked ? 'Sự kiện đang bị Admin tạm khóa kiểm duyệt' : undefined}
                            onClick={() => onApproveLog(row)}
                          >
                            Duyệt
                          </button>
                          <button
                            type="button"
                            className="btn btn-danger btn-sm"
                            style={COMPACT_BTN_STYLE}
                            disabled={isEventLocked || reviewBusy}
                            title={isEventLocked ? 'Sự kiện đang bị Admin tạm khóa kiểm duyệt' : undefined}
                            onClick={() => onRejectLog(row)}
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
              aria-label="Chọn tất cả lượt điểm danh trên trang này"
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
        {rows.map((row) => {
          const isReview =
            row.validation_status === 'PENDING_REVIEW' || row.validation_status === 'INVALID';
          const isValid =
            row.validation_status === 'VALID' || row.validation_status === 'MANUAL_APPROVED';
          const selectable = isRowSelectable(row);
          const checked = selectedIds.has(row.id);
          return (
            <article
              key={row.id}
              className={`kma-mobile-card${checked ? ' kma-row-selected' : ''}`}
            >
              <div className="kma-mobile-card-head">
                <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, minWidth: 0 }}>
                  <input
                    type="checkbox"
                    aria-label={`Chọn lượt điểm danh của ${row.student_name}`}
                    checked={checked}
                    disabled={!selectable}
                    onChange={() => onToggleSelectRow(row.id)}
                    style={{
                      width: 18,
                      height: 18,
                      marginTop: 2,
                      flexShrink: 0,
                      accentColor: 'var(--color-primary)',
                    }}
                  />
                  <div style={{ minWidth: 0 }}>
                    <div className="kma-mobile-card-title">{row.student_name}</div>
                    <div className="kma-mobile-card-sub">
                      {row.student_code} · {row.class_name || '—'}
                    </div>
                  </div>
                </div>
                <span
                  className={`badge ${
                    isValid ? 'badge-success' : isReview ? 'badge-warning' : 'badge-error'
                  }`}
                >
                  {row.validation_status === 'VALID'
                    ? 'Hợp lệ'
                    : row.validation_status === 'MANUAL_APPROVED'
                    ? 'Đã duyệt bù'
                    : isReview
                    ? 'Chờ duyệt'
                    : 'Đã từ chối'}
                </span>
              </div>

              <div className="kma-mobile-card-kv-grid">
                <div>
                  <span className="kma-mobile-kv-label">Lượt / Giờ</span>
                  <strong>
                    {phaseLabelVN(row.check_type, { short: true, fallback: row.check_type || '—' })} ·{' '}
                    {formatTimeOnly(row.checked_at)}
                  </strong>
                </div>
                <div>
                  <span className="kma-mobile-kv-label">GPS</span>
                  <strong
                    style={{
                      color:
                        row.distance_meters == null
                          ? 'var(--color-text-muted)'
                          : row.gps_valid
                          ? 'var(--color-success)'
                          : 'var(--color-warning)',
                    }}
                  >
                    {row.distance_meters == null
                      ? row.validation_status === 'MANUAL_APPROVED'
                        ? 'Duyệt thủ công'
                        : '—'
                      : row.gps_valid
                      ? `Trong ${row.distance_meters}m`
                      : `Lệch ${row.distance_meters}m / ${row.radius_meters}m`}
                  </strong>
                </div>
                <div>
                  <span className="kma-mobile-kv-label">Khuôn mặt</span>
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                    <strong
                      style={{
                        color:
                          row.face_match_percent == null
                            ? 'var(--color-text-muted)'
                            : row.face_valid
                            ? 'var(--color-success)'
                            : 'var(--color-error)',
                      }}
                    >
                      {row.face_match_percent != null
                        ? `${row.face_match_percent}%`
                        : row.validation_status === 'MANUAL_APPROVED'
                        ? 'Duyệt thủ công'
                        : '—'}
                    </strong>
                    {row.liveness_score !== null && row.liveness_score !== undefined && (
                      <span
                        className={`badge ${row.liveness_passed ? 'badge-success' : 'badge-warning'}`}
                        style={{ fontSize: 11, padding: '2px 7px' }}
                      >
                        {row.liveness_passed
                          ? `Người thật ✓ (${row.liveness_score}%)`
                          : `Xác thực thật ${row.liveness_score}%`}
                      </span>
                    )}
                  </div>
                </div>
              </div>

              <div className="kma-mobile-card-actions">
                <button
                  type="button"
                  className="btn btn-outline btn-sm"
                  onClick={() => onInspectRow(row)}
                >
                  Chi tiết
                </button>
                {isReview && (
                  <>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      disabled={isEventLocked || reviewBusy}
                      onClick={() => onApproveLog(row)}
                    >
                      Duyệt
                    </button>
                    <button
                      type="button"
                      className="btn btn-danger btn-sm"
                      disabled={isEventLocked || reviewBusy}
                      onClick={() => onRejectLog(row)}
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
