import { KmaApi } from '../../core/api.js';
import { formatDateTimeVN } from '../../core/dataStore.js';
import { phaseLabelVN } from '../../core/listUtils.js';
import { useFeedback } from '../../context/FeedbackContext.jsx';
import Modal from '../../components/Modal.jsx';
import ProtectedImage from '../../components/ProtectedImage.jsx';

const DIR_LABELS = {
  LEFT: 'TRÁI',
  RIGHT: 'PHẢI',
};

function formatDirectionLabel(code) {
  return DIR_LABELS[(code || '').toUpperCase()] || code || '';
}

export default function AttendanceReviewModal({
  modalItem,
  eventTitle,
  isEventLocked,
  reviewBusy,
  onClose,
  onApproveLog,
  onRejectLog,
  onReviewMakeup,
}) {
  const { toast } = useFeedback();

  const isLogPending =
    modalItem?.kind === 'log' &&
    (modalItem.data.validation_status === 'PENDING_REVIEW' ||
      modalItem.data.validation_status === 'INVALID');
  const isMakeupPending =
    modalItem?.kind === 'makeup' && modalItem.data.status === 'PENDING_REVIEW';

  const handleClose = () => {
    if (!reviewBusy) onClose?.();
  };

  return (
    <Modal
      open={Boolean(modalItem)}
      onClose={handleClose}
      title={
        modalItem
          ? `${modalItem.kind === 'log' ? 'Hồ sơ điểm danh' : 'Đơn xin điểm danh bù'} · ${
              modalItem.data.student_name
            } (${modalItem.data.student_code})`
          : ''
      }
      subtitle={eventTitle}
      maxWidth={modalItem?.kind === 'log' ? 860 : 760}
      footer={
        isLogPending ? (
          <>
            <button
              type="button"
              className="btn btn-danger btn-sm"
              disabled={isEventLocked || reviewBusy}
              title={isEventLocked ? 'Sự kiện đang bị Admin tạm khóa kiểm duyệt' : undefined}
              onClick={() => onRejectLog?.(modalItem.data)}
            >
              Từ chối
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={isEventLocked || reviewBusy}
              title={isEventLocked ? 'Sự kiện đang bị Admin tạm khóa kiểm duyệt' : undefined}
              onClick={() => onApproveLog?.(modalItem.data)}
            >
              Phê duyệt hợp lệ
            </button>
          </>
        ) : isMakeupPending ? (
          <>
            <button
              type="button"
              className="btn btn-danger btn-sm"
              disabled={isEventLocked || reviewBusy}
              title={isEventLocked ? 'Sự kiện đang bị Admin tạm khóa kiểm duyệt' : undefined}
              onClick={() => onReviewMakeup?.(modalItem.data, 'REJECTED')}
            >
              Từ chối đơn
            </button>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={isEventLocked || reviewBusy}
              title={isEventLocked ? 'Sự kiện đang bị Admin tạm khóa kiểm duyệt' : undefined}
              onClick={() => onReviewMakeup?.(modalItem.data, 'APPROVED')}
            >
              Phê duyệt đơn
            </button>
          </>
        ) : (
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={reviewBusy}
            onClick={handleClose}
          >
            Đóng
          </button>
        )
      }
    >
      {modalItem?.kind === 'log' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 12, fontSize: 14 }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
            <div>
              <strong>Lớp:</strong> {modalItem.data.class_name || '—'}
            </div>
            <div>
              <strong>Lượt:</strong>{' '}
              {phaseLabelVN(modalItem.data.check_type, {
                short: true,
                fallback: modalItem.data.check_type || '—',
              })}{' '}
              ({formatDateTimeVN(modalItem.data.checked_at)})
            </div>
            <div>
              <strong>Chế độ:</strong>{' '}
              <span className="badge badge-neutral">
                {modalItem.data.verification_mode === 'kiosk_qr'
                  ? 'QR hội trường'
                  : modalItem.data.verification_mode === 'makeup'
                  ? 'Điểm danh bù'
                  : 'Định vị GPS'}
              </span>
            </div>
          </div>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 14 }}>
            <div>
              <strong>GPS:</strong>{' '}
              {modalItem.data.distance_meters != null
                ? `${modalItem.data.distance_meters}m / ${modalItem.data.radius_meters}m`
                : modalItem.data.validation_status === 'MANUAL_APPROVED'
                ? 'Duyệt thủ công'
                : '—'}
              {modalItem.data.gps_accuracy != null ? ` (±${Math.round(modalItem.data.gps_accuracy)}m)` : ''}
            </div>
            <div>
              <strong>Độ khớp khuôn mặt:</strong>{' '}
              {modalItem.data.face_match_percent != null
                ? `${modalItem.data.face_match_percent}%`
                : modalItem.data.validation_status === 'MANUAL_APPROVED'
                ? 'Duyệt thủ công'
                : '—'}
            </div>
            <div>
              <strong>Xác thực người thật:</strong>{' '}
              <span
                style={{
                  color: modalItem.data.liveness_passed ? 'var(--color-success)' : 'var(--color-warning)',
                  fontWeight: 700,
                }}
              >
                {modalItem.data.liveness_passed ? 'Đạt' : 'Cần kiểm tra'}
                {modalItem.data.liveness_score != null ? ` (${modalItem.data.liveness_score}%)` : ''}
              </span>
              {modalItem.data.liveness_challenge
                ? ` | Quay ${formatDirectionLabel(modalItem.data.liveness_challenge)}`
                : ''}
            </div>
          </div>
          <div>
            <strong>Ghi chú hệ thống:</strong>
            <p style={{ color: 'var(--color-text-secondary)', marginTop: 4 }}>
              {modalItem.data.note || 'Không có ghi chú.'}
            </p>
          </div>

          {/* Side-by-side Visual Review */}
          {(modalItem.data.reference_face_url ||
            modalItem.data.captured_image_url ||
            modalItem.data.frame2_image_url) && (
            <div>
              <strong style={{ display: 'block', marginBottom: 8 }}>Ảnh đối chiếu:</strong>
              <div className="face-review-grid">
                {[
                  { label: 'Ảnh hồ sơ', url: modalItem.data.reference_face_url },
                  { label: 'Ảnh chính diện', url: modalItem.data.captured_image_url },
                  { label: 'Ảnh quay đầu', url: modalItem.data.frame2_image_url },
                ].map((slot) => (
                  <div
                    key={slot.label}
                    style={{
                      border: '1px solid var(--color-border)',
                      borderRadius: 'var(--radius-md)',
                      padding: 8,
                      background: 'var(--color-bg-muted)',
                      textAlign: 'center',
                    }}
                  >
                    <div
                      style={{
                        fontSize: 12,
                        fontWeight: 700,
                        color: 'var(--color-text-secondary)',
                        marginBottom: 6,
                      }}
                    >
                      {slot.label}
                    </div>
                    {slot.url ? (
                      <div
                        style={{
                          width: '100%',
                          height: 240,
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                          overflow: 'hidden',
                          background: '#ffffff',
                          borderRadius: 8,
                        }}
                      >
                        <ProtectedImage
                          src={slot.url}
                          alt={slot.label}
                          thumbSize={512}
                          style={{
                            maxWidth: '100%',
                            maxHeight: '100%',
                            objectFit: 'contain',
                            display: 'block',
                            margin: '0 auto',
                            cursor: 'pointer',
                          }}
                          onClick={() =>
                            KmaApi.openProtectedMedia(slot.url).catch(() =>
                              toast.error(`Không thể mở ${slot.label}.`)
                            )
                          }
                        />
                      </div>
                    ) : (
                      <div
                        style={{
                          height: 240,
                          display: 'grid',
                          placeItems: 'center',
                          fontSize: 12.5,
                          color: 'var(--color-text-muted)',
                          border: '1px dashed var(--color-border)',
                          borderRadius: 8,
                        }}
                      >
                        Chưa có ảnh
                      </div>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
      {modalItem?.kind === 'makeup' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, fontSize: 14 }}>
          <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
            <div>
              <strong>Lớp:</strong> {modalItem.data.class_name || '—'}
            </div>
            <div>
              <strong>Lượt thiếu:</strong>{' '}
              {phaseLabelVN(modalItem.data.check_type, {
                short: true,
                fallback: modalItem.data.check_type || '—',
              })}
            </div>
            <div>
              <strong>Gửi lúc:</strong> {formatDateTimeVN(modalItem.data.submitted_at)}
            </div>
          </div>
          {modalItem.data.status !== 'PENDING_REVIEW' && (
            <div
              style={{
                border: '1px solid var(--color-border)',
                borderRadius: 'var(--radius-md)',
                padding: '10px 12px',
                background: 'var(--color-bg-muted)',
                display: 'flex',
                flexDirection: 'column',
                gap: 4,
                fontSize: 13.5,
              }}
            >
              <div>
                <strong>Kết quả:</strong>{' '}
                <span
                  className={`badge ${
                    modalItem.data.status === 'APPROVED' ? 'badge-success' : 'badge-error'
                  }`}
                >
                  {modalItem.data.status === 'APPROVED' ? 'Đã phê duyệt' : 'Đã từ chối'}
                </span>
              </div>
              <div>
                <strong>Người duyệt:</strong> {modalItem.data.reviewer_name || '—'}
              </div>
              {modalItem.data.reviewed_at && (
                <div>
                  <strong>Thời gian duyệt:</strong> {formatDateTimeVN(modalItem.data.reviewed_at)}
                </div>
              )}
              {modalItem.data.review_note && (
                <div>
                  <strong>Ghi chú duyệt:</strong>{' '}
                  <span style={{ color: 'var(--color-text-secondary)' }}>
                    {modalItem.data.review_note}
                  </span>
                </div>
              )}
            </div>
          )}
          <div>
            <strong>Lý do giải trình:</strong>
            <p style={{ color: 'var(--color-text-secondary)', marginTop: 4 }}>{modalItem.data.reason}</p>
          </div>
          <div>
            <strong style={{ display: 'block', marginBottom: 8 }}>
              Ảnh đối chiếu (Ảnh hồ sơ &amp; Minh chứng{Array.isArray(modalItem.data.evidences) && modalItem.data.evidences.length > 0 ? ` — ${modalItem.data.evidences.length} ảnh` : ''}):
            </strong>
            <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', justifyContent: 'center' }}>
              <div
                style={{
                  border: '1px solid var(--color-border)',
                  borderRadius: 'var(--radius-md)',
                  padding: 8,
                  background: 'var(--color-bg-muted)',
                  textAlign: 'center',
                  width: 190,
                }}
              >
                <div
                  style={{
                    fontSize: 12,
                    fontWeight: 700,
                    color: 'var(--color-text-secondary)',
                    marginBottom: 6,
                  }}
                >
                  Ảnh hồ sơ
                </div>
                {modalItem.data.reference_face_url ? (
                  <button
                    type="button"
                    onClick={() =>
                      KmaApi.openProtectedMedia(modalItem.data.reference_face_url).catch(() =>
                        toast.error('Không thể mở ảnh hồ sơ.')
                      )
                    }
                    style={{
                      padding: 0,
                      border: 'none',
                      background: '#ffffff',
                      borderRadius: 8,
                      cursor: 'pointer',
                      width: '100%',
                      height: 180,
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'center',
                      overflow: 'hidden',
                    }}
                  >
                    <ProtectedImage
                      src={modalItem.data.reference_face_url}
                      alt="Ảnh hồ sơ"
                      thumbSize={512}
                      style={{
                        maxWidth: '100%',
                        maxHeight: '100%',
                        objectFit: 'contain',
                        display: 'block',
                        margin: '0 auto',
                      }}
                    />
                  </button>
                ) : (
                  <div
                    style={{
                      height: 180,
                      display: 'grid',
                      placeItems: 'center',
                      fontSize: 12.5,
                      color: 'var(--color-text-muted)',
                      border: '1px dashed var(--color-border)',
                      borderRadius: 8,
                    }}
                  >
                    Chưa có ảnh hồ sơ
                  </div>
                )}
              </div>

              {Array.isArray(modalItem.data.evidences) &&
                modalItem.data.evidences.map((img, idx) => (
                  <div
                    key={img.id}
                    style={{
                      border: '1px solid var(--color-border)',
                      borderRadius: 'var(--radius-md)',
                      padding: 8,
                      background: 'var(--color-bg-muted)',
                      textAlign: 'center',
                      width: 190,
                    }}
                  >
                    <div
                      style={{
                        fontSize: 12,
                        fontWeight: 700,
                        color: 'var(--color-text-secondary)',
                        marginBottom: 6,
                      }}
                    >
                      Minh chứng {idx + 1}
                    </div>
                    <button
                      type="button"
                      onClick={() =>
                        KmaApi.openProtectedMedia(img.image_url).catch(() =>
                          toast.error('Không thể mở ảnh minh chứng.')
                        )
                      }
                      style={{
                        padding: 0,
                        border: 'none',
                        background: '#ffffff',
                        borderRadius: 8,
                        cursor: 'pointer',
                        width: '100%',
                        height: 180,
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        overflow: 'hidden',
                      }}
                    >
                      <ProtectedImage
                        src={img.image_url}
                        alt={img.file_name || `Minh chứng ${idx + 1}`}
                        thumbSize={512}
                        style={{
                          maxWidth: '100%',
                          maxHeight: '100%',
                          objectFit: 'contain',
                          display: 'block',
                          margin: '0 auto',
                        }}
                      />
                    </button>
                  </div>
                ))}
            </div>
          </div>
        </div>
      )}
    </Modal>
  );
}
