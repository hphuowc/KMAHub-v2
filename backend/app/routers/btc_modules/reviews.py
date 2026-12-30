"""
KMA Hub — BTC Attendance Monitor, Exception Reviews & Makeup Reviews Sub-Router
File: backend/app/routers/btc_modules/reviews.py
"""

from datetime import datetime, timedelta
from typing import Dict, List, Optional, Tuple

from fastapi import APIRouter, Body, Depends, HTTPException, Query, status
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, joinedload

from ...core.database import get_db
from ...core.dependencies import require_role
from ...core.time_utils import vn_now
from ...models.models import (
    Attendance,
    Event,
    EventRegistration,
    MakeupRequest,
    Notification,
    StudentFaceProfile,
    User,
)
from ...schemas.schemas import (
    ActionReasonRequest,
    AttendanceLogResponse,
    BtcAttendanceBulkReviewRequest,
    BtcMakeupBulkReviewRequest,
    BulkActionResponse,
    BulkActionSkippedItem,
    MakeupEvidenceResponse,
    MakeupResponse,
    MakeupReviewAction,
    MessageResponse,
)
from ...services.event_helpers import (
    find_overlapping_participated_event,
    format_overlap_time_range,
)
from ...services.system_config_service import record_audit_log
from .common import _assert_event_access, _assert_event_mutable, _owned_events_query

router = APIRouter()


def _reload_and_verify_actor(db: Session, actor_id: str) -> User:
    """DB-02: Re-fetches and verifies the acting BTC/Admin after `db.rollback()` so ORM expiration cannot 500 or bypass revocations."""
    actor = db.query(User).filter(User.id == actor_id).first()
    if not actor or not bool(actor.is_active):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Tài khoản không tồn tại hoặc đã bị vô hiệu hóa.",
        )
    if actor.role not in ("btc", "admin"):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Bạn không còn quyền xử lý nghiệp vụ này.",
        )
    return actor


@router.get("/attendance", response_model=List[AttendanceLogResponse])
def get_attendance_monitor(
    event_id: Optional[str] = Query(None),
    status_filter: Optional[str] = Query(None, alias="status"),
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Returns real-time attendance logs scoped to the BTC organizer's events (or all for Admin)."""
    owned_ids = [row[0] for row in _owned_events_query(db, current_user).with_entities(Event.id).all()]
    if not owned_ids:
        return []

    query = (
        db.query(Attendance)
        .options(
            joinedload(Attendance.event),
            joinedload(Attendance.user).joinedload(User.face_profile),
        )
        .filter(Attendance.event_id.in_(owned_ids))
    )
    if event_id:
        if current_user.role == "btc" and event_id not in owned_ids:
            raise HTTPException(status_code=403, detail="Bạn không có quyền xem điểm danh sự kiện này.")
        query = query.filter(Attendance.event_id == event_id)
    if status_filter:
        query = query.filter(Attendance.validation_status == status_filter)

    logs = query.order_by(Attendance.checked_at.desc()).all()
    recent_cutoff = vn_now() - timedelta(days=90)
    results = []
    for log_row in logs:
        ev = log_row.event
        u = log_row.user
        ref_url = u.face_profile.image_url if (u and u.face_profile) else None
        # Sync with media.py 90-day RBAC window: preserve ref_url for PENDING_REVIEW rows even if older than 90d
        if current_user.role != "admin":
            if (
                not ev
                or ev.moderation_status == "locked"
                or ev.status == "cancelled"
                or (
                    log_row.validation_status != "PENDING_REVIEW"
                    and ev.end_time is not None
                    and ev.end_time < recent_cutoff
                )
            ):
                ref_url = None
        results.append(
            AttendanceLogResponse(
                id=log_row.id,
                event_id=log_row.event_id,
                event_title=ev.title if ev else log_row.event_id,
                location_name=ev.location_name if ev else "",
                event_start_time=ev.start_time if ev else log_row.checked_at,
                drl_points=ev.drl_points if ev else 5,
                radius_meters=ev.radius_meters if ev else 50,
                student_code=(u.student_code or u.username) if u else None,
                student_name=u.full_name if u else None,
                class_name=u.class_name if u else "—",
                check_type=log_row.check_type,
                checked_at=log_row.checked_at,
                distance_meters=float(log_row.distance_meters) if log_row.distance_meters is not None else None,
                gps_accuracy=float(log_row.gps_accuracy) if log_row.gps_accuracy is not None else None,
                gps_valid=bool(log_row.gps_valid),
                face_match_percent=(
                    float(log_row.face_match_percent) if log_row.face_match_percent is not None else None
                ),
                face_valid=bool(log_row.face_valid),
                liveness_passed=bool(log_row.liveness_passed),
                liveness_score=float(log_row.liveness_score) if log_row.liveness_score is not None else None,
                liveness_challenge=log_row.liveness_challenge,
                verification_mode=log_row.verification_mode or "gps_only",
                attempt_count=int(log_row.attempt_count or 1),
                reference_face_url=ref_url,
                captured_image_url=log_row.captured_image_url,
                frame2_image_url=log_row.frame2_image_url,
                is_valid=bool(log_row.is_valid),
                validation_status=log_row.validation_status,
                note=log_row.note,
            )
        )
    return results


def _apply_attendance_review(
    db: Session,
    *,
    att_id: int,
    event_id: str,
    user_id: str,
    action: str,
    current_user: User,
    now: datetime,
    reason: Optional[str] = None,
    ev: Optional[Event] = None,
    user_info_map: Optional[Dict[str, Tuple[Optional[str], str]]] = None,
    label_out: Optional[Dict[str, str]] = None,
) -> Tuple[Attendance, Event]:
    """
    Unified single & bulk attendance exception review helper enforcing global lock order
    `EventRegistration -> Attendance` (never locking `User` via joinedload+FOR UPDATE),
    role/mutability/anti-cheat INVALID guards, duplicate valid-phase protection,
    and student notification creation.
    """
    locked_reg: Optional[EventRegistration] = None
    if action == "approve":
        locked_reg = (
            db.query(EventRegistration)
            .filter(
                EventRegistration.event_id == event_id,
                EventRegistration.user_id == user_id,
            )
            .populate_existing()
            .with_for_update()
            .first()
        )

    att = (
        db.query(Attendance)
        .filter(Attendance.id == att_id)
        .populate_existing()
        .with_for_update()
        .first()
    )
    if not att:
        raise HTTPException(status_code=404, detail="Không tìm thấy bản ghi điểm danh.")

    if ev is None:
        ev = _assert_event_access(db, att.event_id, current_user)

    if user_info_map is not None and att.user_id in user_info_map:
        student_code, student_name = user_info_map[att.user_id]
    else:
        u_row = (
            db.query(User.student_code, User.full_name)
            .filter(User.id == att.user_id)
            .first()
        )
        student_code = u_row.student_code if u_row else None
        student_name = (u_row.full_name if u_row else None) or att.user_id
    if label_out is not None:
        label_out["label"] = f"{student_code or student_name} | {att.check_type}"

    _assert_event_mutable(ev, current_user, block_locked_for_all=(action == "approve"))

    if action == "reject":
        if att.validation_status == "INVALID":
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Bản ghi đã bị hệ thống chống gian lận đánh dấu KHÔNG HỢP LỆ (INVALID), không thể chuyển sang Từ chối.",
            )
        if att.validation_status != "PENDING_REVIEW":
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Bản ghi điểm danh này đã được xử lý trước đó.",
            )
    else:
        allowed_approve_statuses = ("PENDING_REVIEW", "INVALID", "REJECTED") if current_user.role == "admin" else ("PENDING_REVIEW", "INVALID")
        if att.validation_status not in allowed_approve_statuses:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Bản ghi điểm danh này đã được xử lý trước đó.",
            )
        if att.validation_status == "INVALID" and current_user.role != "admin":
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Bản ghi đã bị hệ thống chống gian lận đánh dấu KHÔNG HỢP LỆ (INVALID). Chỉ Quản trị viên mới có quyền duyệt ngoại lệ.",
            )
        if att.validation_status == "REJECTED" and not (reason and reason.strip()):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Quản trị viên cần nhập lý do cụ thể khi ghi đè phê duyệt bản ghi đã bị từ chối.",
            )

        target_role = db.query(User.role).filter(User.id == att.user_id).scalar()
        if target_role != "student":
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Tài khoản này không còn là Sinh viên nên không thể phê duyệt điểm danh.",
            )
        if not locked_reg or locked_reg.status != "registered":
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Sinh viên không còn trạng thái đăng ký hợp lệ cho sự kiện này nên không thể phê duyệt điểm danh.",
            )

        dup_valid = (
            db.query(Attendance.id)
            .filter(
                Attendance.event_id == att.event_id,
                Attendance.user_id == att.user_id,
                Attendance.check_type == att.check_type,
                Attendance.id != att.id,
                Attendance.validation_status.in_(["VALID", "MANUAL_APPROVED"]),
            )
            .with_for_update()
            .first()
        )
        if dup_valid:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Sinh viên đã có bản ghi hợp lệ cho lượt {att.check_type} trước đó.",
            )

        # BIZ-01: At approval time, block ONLY against confirmed attendance/makeup (`include_pending=False`)
        # so two PENDING_REVIEW items on overlapping events never mutually deadlock each other!
        conflict_ev = find_overlapping_participated_event(db, att.user_id, ev, include_pending=False)
        if conflict_ev is not None:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=(
                    f'Sinh viên đã có lượt điểm danh/đơn bù tại sự kiện "{conflict_ev.title}" '
                    f"({format_overlap_time_range(conflict_ev)}) trùng khung giờ. "
                    "Hệ thống chỉ ghi nhận tối đa 1 sự kiện trong cùng khung giờ."
                ),
            )

    if action == "approve":
        approve_note_suffix = f": {reason.strip()}" if reason and reason.strip() else ""
        att.is_valid = True
        att.validation_status = "MANUAL_APPROVED"
        att.reviewer_id = current_user.id
        att.reviewed_at = now
        att.note = f"Đã phê duyệt thủ công bởi {current_user.full_name}{approve_note_suffix}"[:255]
        db.flush()

        db.add(
            Notification(
                user_id=att.user_id,
                event_id=ev.id,
                target_role="student",
                title="Điểm danh đã được phê duyệt",
                content=f"Lượt {att.check_type} tại \"{ev.title}\" đã được duyệt hợp lệ.",
                type="success",
                link="/student/history",
                created_at=now,
            )
        )
    else:
        clean_reason = (reason or "Không đủ bằng chứng có mặt tại sự kiện").strip() or "Không đủ bằng chứng có mặt tại sự kiện"
        att.is_valid = False
        att.validation_status = "REJECTED"
        att.reviewer_id = current_user.id
        att.reviewed_at = now
        att.note = f"Từ chối bởi {current_user.full_name}: {clean_reason}"[:255]

        db.add(
            Notification(
                user_id=att.user_id,
                event_id=ev.id,
                target_role="student",
                title="Điểm danh không được phê duyệt",
                content=f"Lượt {att.check_type} tại \"{ev.title}\" bị từ chối: {clean_reason}",
                type="danger",
                link="/student/history",
                created_at=now,
            )
        )

    return att, ev


@router.post("/attendance/bulk-review", response_model=BulkActionResponse)
def bulk_review_attendance(
    payload: BtcAttendanceBulkReviewRequest,
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Bulk approves or rejects exception attendance records (sorted FOR UPDATE per row, max 500 IDs)."""
    unique_ids = sorted(set(payload.attendance_ids))
    succeeded_ids: List[int] = []
    succeeded_event_ids: set[str] = set()
    skipped: List[BulkActionSkippedItem] = []
    now = vn_now()
    clean_reject_reason = (
        (payload.reason or "").strip()[:200]
        or "Không đủ bằng chứng có mặt tại sự kiện"
    )
    clean_approve_reason = (payload.reason or "").strip()[:200] or None
    review_reason = clean_approve_reason if payload.action == "approve" else clean_reject_reason

    # Pre-check ownership without locking, then sort deterministically by (event_id, user_id, aid)
    meta_rows = (
        db.query(Attendance.id, Attendance.event_id, Attendance.user_id, Event.organizer_id)
        .outerjoin(Event, Event.id == Attendance.event_id)
        .filter(Attendance.id.in_(unique_ids))
        .all()
    )
    meta_by_id = {row.id: row for row in meta_rows}
    authorized_targets = []
    for aid in unique_ids:
        meta = meta_by_id.get(aid)
        if not meta or meta.organizer_id is None:
            skipped.append(
                BulkActionSkippedItem(
                    id=aid,
                    label=f"#{aid}",
                    reason="Không tìm thấy bản ghi điểm danh hoặc sự kiện liên quan.",
                )
            )
            continue
        authorized_targets.append(meta)

    authorized_targets.sort(key=lambda m: (str(m.event_id), str(m.user_id), int(m.id)))
    sorted_event_ids = sorted({m.event_id for m in authorized_targets if m.event_id})
    sorted_user_ids = sorted({m.user_id for m in authorized_targets if m.user_id})
    # DB-01 & DB-02: Enforce global lock order `User (sorted ASC) -> Event (shared) -> child` on BOTH approve & reject,
    # and reload+verify actor after db.rollback()!
    actor_id = current_user.id
    if sorted_user_ids:
        db.rollback()
        current_user = _reload_and_verify_actor(db, actor_id)
        (
            db.query(User.id)
            .filter(User.id.in_(sorted_user_ids))
            .order_by(User.id.asc())
            .with_for_update()
            .all()
        )
    events_by_id = (
        {
            ev.id: ev
            for ev in db.query(Event)
            .filter(Event.id.in_(sorted_event_ids))
            .order_by(Event.id.asc())
            .populate_existing()
            .with_for_update(read=True)
            .all()
        }
        if sorted_event_ids
        else {}
    )
    target_user_ids = set(sorted_user_ids)
    user_info_map: Dict[str, Tuple[Optional[str], str]] = (
        {
            row.id: (row.student_code, row.full_name or row.id)
            for row in db.query(User.id, User.student_code, User.full_name)
            .filter(User.id.in_(target_user_ids))
            .all()
        }
        if target_user_ids
        else {}
    )

    for meta in authorized_targets:
        aid = meta.id
        label_holder: Dict[str, str] = {"label": f"#{aid}"}
        try:
            with db.begin_nested():
                att, ev = _apply_attendance_review(
                    db,
                    att_id=aid,
                    event_id=meta.event_id,
                    user_id=meta.user_id,
                    action=payload.action,
                    current_user=current_user,
                    now=now,
                    reason=review_reason,
                    ev=events_by_id.get(meta.event_id),
                    user_info_map=user_info_map,
                    label_out=label_holder,
                )
            succeeded_ids.append(att.id)
            succeeded_event_ids.add(ev.id)
        except HTTPException as exc:
            skipped.append(
                BulkActionSkippedItem(
                    id=aid,
                    label=label_holder["label"],
                    reason=str(exc.detail),
                )
            )
        except IntegrityError:
            skipped.append(
                BulkActionSkippedItem(
                    id=aid,
                    label=label_holder["label"],
                    reason="Xung đột dữ liệu khi xử lý bản ghi điểm danh (có thể đã được xử lý đồng thời).",
                )
            )

    is_approve = payload.action == "approve"
    if succeeded_ids:
        detail = f"Thành công: {len(succeeded_ids)} | Bỏ qua: {len(skipped)}"
        if not is_approve:
            detail += f" | Lý do: {clean_reject_reason}"
        record_audit_log(
            db,
            current_user,
            action="Phê duyệt điểm danh hàng loạt" if is_approve else "Từ chối điểm danh hàng loạt",
            target=f"{len(succeeded_ids)} bản ghi điểm danh",
            detail=detail,
            event_id=(next(iter(succeeded_event_ids)) if len(succeeded_event_ids) == 1 else None),
        )
    db.commit()

    verb = "phê duyệt" if is_approve else "từ chối"
    return BulkActionResponse(
        message=f"Đã {verb} {len(succeeded_ids)} bản ghi điểm danh"
        + (f" (bỏ qua {len(skipped)} bản ghi)." if skipped else "."),
        succeeded_count=len(succeeded_ids),
        skipped_count=len(skipped),
        succeeded_ids=succeeded_ids,
        skipped=skipped,
    )


@router.post("/attendance/{attendance_id}/approve", response_model=MessageResponse)
def approve_attendance(
    attendance_id: int,
    payload: Optional[ActionReasonRequest] = Body(None),
    reason: Optional[str] = Query(None, max_length=300),
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Manually approves an exception attendance record (Admin may also override REJECTED with a mandatory reason)."""
    approve_reason = (
        (payload.reason.strip() if (payload and payload.reason) else "")
        or (reason.strip() if reason else "")
    )[:300] or None
    meta = (
        db.query(
            Attendance.id,
            Attendance.event_id,
            Attendance.user_id,
            Event.organizer_id,
            User.student_code,
            User.full_name,
        )
        .outerjoin(Event, Event.id == Attendance.event_id)
        .outerjoin(User, User.id == Attendance.user_id)
        .filter(Attendance.id == attendance_id)
        .first()
    )
    if not meta:
        raise HTTPException(status_code=404, detail="Không tìm thấy bản ghi điểm danh.")
    if meta.organizer_id is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy sự kiện.")

    actor_id = current_user.id
    ev_id = meta.event_id
    stu_id = meta.user_id
    stu_code = meta.student_code
    stu_name = meta.full_name

    try:
        # Global lock order: User (FOR UPDATE) -> Event (shared) -> EventRegistration -> Attendance
        db.rollback()
        current_user = _reload_and_verify_actor(db, actor_id)
        db.query(User.id).filter(User.id == stu_id).with_for_update().first()
        locked_ev = (
            db.query(Event)
            .filter(Event.id == ev_id)
            .populate_existing()
            .with_for_update(read=True)
            .first()
        )
        if not locked_ev:
            raise HTTPException(status_code=404, detail="Không tìm thấy sự kiện.")

        att, ev = _apply_attendance_review(
            db,
            att_id=attendance_id,
            event_id=ev_id,
            user_id=stu_id,
            action="approve",
            current_user=current_user,
            now=vn_now(),
            reason=approve_reason,
            ev=locked_ev,
            user_info_map={stu_id: (stu_code, stu_name or stu_id)},
        )

        student_label = stu_name or att.user_id
        record_audit_log(
            db,
            current_user,
            action="Phê duyệt điểm danh ngoại lệ",
            target=f"{stu_code or att.user_id} — {ev.title}",
            detail=f"Duyệt lượt {att.check_type} cho {student_label}." + (f" Lý do: {approve_reason}" if approve_reason else ""),
            event_id=ev.id,
        )
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Xung đột dữ liệu khi phê duyệt bản ghi điểm danh (có thể đã được xử lý đồng thời).",
        )
    return MessageResponse(message=f"Đã phê duyệt lượt điểm danh của {student_label} thành HỢP LỆ.")


@router.post("/attendance/{attendance_id}/reject", response_model=MessageResponse)
def reject_attendance(
    attendance_id: int,
    payload: Optional[ActionReasonRequest] = Body(None),
    reason: Optional[str] = Query(None, max_length=300),
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Rejects an exception attendance record (locked FOR UPDATE — SEC-M02; accepts JSON body or query)."""
    body_reason = payload.reason.strip() if (payload and payload.reason) else ""
    query_reason = reason.strip() if reason else ""
    clean_reason = (
        body_reason
        or query_reason
        or "Không đủ bằng chứng có mặt tại sự kiện"
    )[:300] or "Không đủ bằng chứng có mặt tại sự kiện"
    meta = (
        db.query(
            Attendance.id,
            Attendance.event_id,
            Attendance.user_id,
            Event.organizer_id,
            User.student_code,
            User.full_name,
        )
        .outerjoin(Event, Event.id == Attendance.event_id)
        .outerjoin(User, User.id == Attendance.user_id)
        .filter(Attendance.id == attendance_id)
        .first()
    )
    if not meta:
        raise HTTPException(status_code=404, detail="Không tìm thấy bản ghi điểm danh.")
    if meta.organizer_id is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy sự kiện.")

    actor_id = current_user.id
    ev_id = meta.event_id
    stu_id = meta.user_id
    stu_code = meta.student_code
    stu_name = meta.full_name

    try:
        # DB-01 & DB-02: Enforce global lock order User (FOR UPDATE) -> Event (shared) -> Attendance on reject too
        db.rollback()
        current_user = _reload_and_verify_actor(db, actor_id)
        db.query(User.id).filter(User.id == stu_id).with_for_update().first()
        locked_ev = (
            db.query(Event)
            .filter(Event.id == ev_id)
            .populate_existing()
            .with_for_update(read=True)
            .first()
        )
        if not locked_ev:
            raise HTTPException(status_code=404, detail="Không tìm thấy sự kiện.")

        att, ev = _apply_attendance_review(
            db,
            att_id=attendance_id,
            event_id=ev_id,
            user_id=stu_id,
            action="reject",
            current_user=current_user,
            now=vn_now(),
            reason=clean_reason,
            ev=locked_ev,
            user_info_map={stu_id: (stu_code, stu_name or stu_id)},
        )

        student_label = stu_name or att.user_id
        record_audit_log(
            db,
            current_user,
            action="Từ chối điểm danh ngoại lệ",
            target=f"{stu_code or att.user_id} — {ev.title}",
            detail=clean_reason,
            event_id=ev.id,
        )
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Xung đột dữ liệu khi từ chối bản ghi điểm danh (có thể đã được xử lý đồng thời).",
        )
    return MessageResponse(message=f"Đã từ chối lượt điểm danh của {student_label}.")


@router.get("/makeup", response_model=List[MakeupResponse])
def get_btc_makeup_requests(
    event_id: Optional[str] = Query(None),
    status_filter: Optional[str] = Query(None, alias="status"),
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Lists student makeup requests for BTC events (or all for Admin)."""
    owned_ids = [row[0] for row in _owned_events_query(db, current_user).with_entities(Event.id).all()]
    if not owned_ids:
        return []

    query = (
        db.query(MakeupRequest)
        .options(
            joinedload(MakeupRequest.event),
            joinedload(MakeupRequest.user),
            joinedload(MakeupRequest.reviewer),
            joinedload(MakeupRequest.evidences),
        )
        .filter(MakeupRequest.event_id.in_(owned_ids))
    )
    if event_id:
        if current_user.role == "btc" and event_id not in owned_ids:
            raise HTTPException(status_code=403, detail="Bạn không có quyền xem đơn điểm danh bù của sự kiện này.")
        query = query.filter(MakeupRequest.event_id == event_id)
    if status_filter:
        query = query.filter(MakeupRequest.status == status_filter)

    rows = query.order_by(MakeupRequest.submitted_at.desc()).all()
    student_uids = {r.user_id for r in rows if r.user_id}
    face_map: Dict[str, str] = {}
    if student_uids:
        face_map = {
            uid: img_url
            for uid, img_url in db.query(StudentFaceProfile.user_id, StudentFaceProfile.image_url)
            .filter(StudentFaceProfile.user_id.in_(student_uids))
            .all()
            if img_url
        }
    recent_cutoff = vn_now() - timedelta(days=90)
    results: List[MakeupResponse] = []
    for r in rows:
        ev = r.event
        ref_url = face_map.get(r.user_id)
        # Sync with media.py 90-day RBAC window: hide ref_url for non-admin BTC on locked/cancelled or >90d non-pending events
        if current_user.role != "admin":
            if (
                not ev
                or ev.moderation_status == "locked"
                or ev.status == "cancelled"
                or (
                    r.status != "PENDING_REVIEW"
                    and ev.end_time is not None
                    and ev.end_time < recent_cutoff
                )
            ):
                ref_url = None
        results.append(
            MakeupResponse(
                id=r.id,
                event_id=r.event_id,
                event_title=ev.title if ev else r.event_id,
                location_name=ev.location_name if ev else "",
                student_code=(r.user.student_code or r.user.username) if r.user else None,
                student_name=r.user.full_name if r.user else None,
                class_name=r.user.class_name if r.user else "—",
                check_type=r.check_type,
                reason=r.reason,
                status=r.status,
                submitted_at=r.submitted_at,
                reviewed_at=r.reviewed_at,
                reviewer_name=r.reviewer.full_name if r.reviewer else None,
                review_note=r.review_note,
                reference_face_url=ref_url,
                evidences=[
                    MakeupEvidenceResponse(
                        id=e.id,
                        image_url=e.image_url,
                        file_name=e.file_name,
                        image_order=e.image_order,
                    )
                    for e in r.evidences
                ],
            )
        )
    return results


def _apply_makeup_review(
    db: Session,
    *,
    makeup_id: int,
    event_id: str,
    user_id: str,
    target_status: str,
    current_user: User,
    now: datetime,
    review_note: Optional[str] = None,
    ev: Optional[Event] = None,
    user_info_map: Optional[Dict[str, Tuple[Optional[str], str]]] = None,
    label_out: Optional[Dict[str, str]] = None,
) -> Tuple[MakeupRequest, Event]:
    """
    Unified single & bulk makeup review helper enforcing global cycle-free lock order:
    `EventRegistration -> Attendance -> MakeupRequest` (never locking `User` via joinedload+FOR UPDATE;
    eliminates AB-BA deadlock with `makeup.submit`, `attendance.verify`, and `admin.users`).
    """
    is_approve = target_status == "APPROVED"
    clean_review_note = (review_note or "").strip() or None

    # Step 1: Lock EventRegistration
    locked_reg = (
        db.query(EventRegistration)
        .filter(
            EventRegistration.event_id == event_id,
            EventRegistration.user_id == user_id,
        )
        .populate_existing()
        .with_for_update()
        .first()
    )

    # Step 2: On approve, lock all Attendance rows for (event_id, user_id) BEFORE MakeupRequest
    locked_atts: List[Attendance] = []
    if is_approve:
        locked_atts = (
            db.query(Attendance)
            .filter(
                Attendance.event_id == event_id,
                Attendance.user_id == user_id,
            )
            .order_by(Attendance.id.desc())
            .with_for_update()
            .all()
        )

    # Step 3: Lock MakeupRequest (without joinedload(User) so InnoDB never locks users row after children)
    makeup = (
        db.query(MakeupRequest)
        .filter(MakeupRequest.id == makeup_id)
        .populate_existing()
        .with_for_update()
        .first()
    )
    if not makeup:
        raise HTTPException(status_code=404, detail="Không tìm thấy đơn điểm danh bù.")

    if ev is None:
        ev = db.query(Event).filter(Event.id == makeup.event_id).first()
    if not ev:
        raise HTTPException(status_code=404, detail="Không tìm thấy đơn điểm danh bù.")

    if user_info_map is not None and makeup.user_id in user_info_map:
        stu_code, stu_name = user_info_map[makeup.user_id]
    else:
        u_row = (
            db.query(User.student_code, User.full_name)
            .filter(User.id == makeup.user_id)
            .first()
        )
        stu_code = u_row.student_code if u_row else None
        stu_name = (u_row.full_name if u_row else None) or makeup.user_id
    if label_out is not None:
        label_out["label"] = f"{stu_code or stu_name} | {makeup.check_type}"

    _assert_event_mutable(ev, current_user, block_locked_for_all=is_approve)
    if makeup.status != "PENDING_REVIEW":
        if is_approve and makeup.status == "REJECTED" and current_user.role == "admin":
            if not clean_review_note:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Quản trị viên cần nhập lý do cụ thể khi ghi đè phê duyệt đơn điểm danh bù đã bị từ chối.",
                )
        else:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Đơn xin điểm danh bù này đã được xử lý trước đó.",
            )

    # Verify target user is still a student & EventRegistration is still "registered" before approving
    if is_approve:
        target_role = db.query(User.role).filter(User.id == makeup.user_id).scalar()
        if target_role != "student":
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Tài khoản này không còn là Sinh viên nên không thể phê duyệt điểm danh bù.",
            )
    if is_approve and (not locked_reg or locked_reg.status != "registered"):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Sinh viên không còn trạng thái đăng ký hợp lệ cho sự kiện này nên không thể phê duyệt điểm danh bù.",
        )

    if is_approve:
        # BIZ-01: Only block against confirmed overlapping attendance/makeup at approval time
        conflict_ev = find_overlapping_participated_event(db, makeup.user_id, ev, include_pending=False)
        if conflict_ev is not None:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=(
                    f'Sinh viên đã có lượt điểm danh/đơn bù tại sự kiện "{conflict_ev.title}" '
                    f"({format_overlap_time_range(conflict_ev)}) trùng khung giờ. "
                    "Hệ thống chỉ ghi nhận tối đa 1 sự kiện trong cùng khung giờ."
                ),
            )

    phases_to_insert: List[str] = []
    if is_approve:
        if makeup.check_type == "BOTH":
            phases = ["CHECKIN", "MIDCHECK", "CHECKOUT"] if bool(ev.midcheck_enabled) else ["CHECKIN", "CHECKOUT"]
        else:
            phases = [makeup.check_type]

        for ph in phases:
            if ph not in ("CHECKIN", "MIDCHECK", "CHECKOUT"):
                continue
            phase_atts = [a for a in locked_atts if a.check_type == ph]
            if any(a.validation_status in ("VALID", "MANUAL_APPROVED") for a in phase_atts):
                continue
            if phase_atts:
                latest_att = phase_atts[0]  # locked_atts ordered by Attendance.id DESC
                if latest_att.validation_status == "PENDING_REVIEW":
                    raise HTTPException(
                        status_code=status.HTTP_409_CONFLICT,
                        detail="Lượt này đã có bản ghi điểm danh trực tiếp đang Chờ duyệt, vui lòng duyệt tại mục Điểm danh.",
                    )
                raise HTTPException(
                    status_code=status.HTTP_409_CONFLICT,
                    detail=f"Lượt {ph} đã có bản ghi bị từ chối hoặc không hợp lệ, không thể ghi đè qua đơn điểm danh bù.",
                )
            phases_to_insert.append(ph)

    makeup.status = target_status
    makeup.reviewer_id = current_user.id
    makeup.reviewed_at = now
    makeup.review_note = clean_review_note

    for ph in phases_to_insert:
        db.add(
            Attendance(
                event_id=makeup.event_id,
                user_id=makeup.user_id,
                check_type=ph,
                checked_at=now,
                user_latitude=None,
                user_longitude=None,
                distance_meters=None,
                gps_valid=False,
                face_match_percent=None,
                face_distance=None,
                face_valid=False,
                liveness_passed=False,
                verification_mode="makeup",
                is_valid=True,
                validation_status="MANUAL_APPROVED",
                note="Duyệt bù qua đơn giải trình",
                reviewer_id=current_user.id,
                reviewed_at=now,
            )
        )
    db.flush()

    verdict = "PHÊ DUYỆT" if is_approve else "TỪ CHỐI"
    note_text = (clean_review_note or verdict).strip().rstrip(".") or verdict
    db.add(
        Notification(
            user_id=makeup.user_id,
            event_id=ev.id,
            target_role="student",
            title="Đơn điểm danh bù đã bị từ chối" if not is_approve else "Đơn điểm danh bù đã được duyệt",
            content=f"Đơn bổ sung {makeup.check_type} cho \"{ev.title}\": {note_text}.",
            type="success" if is_approve else "danger",
            link="/student/makeup",
            created_at=now,
        )
    )
    return makeup, ev


@router.post("/makeup/bulk-review", response_model=BulkActionResponse)
def bulk_review_makeup_requests(
    payload: BtcMakeupBulkReviewRequest,
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Bulk approves or rejects pending makeup attendance requests (sorted FOR UPDATE, max 200 IDs)."""
    unique_ids = sorted(set(payload.makeup_ids))
    succeeded_ids: List[int] = []
    succeeded_event_ids: set[str] = set()
    skipped: List[BulkActionSkippedItem] = []
    now = vn_now()
    is_approve = payload.action == "approve"
    target_status = "APPROVED" if is_approve else "REJECTED"
    clean_reason = (payload.reason or "").strip() or None

    # 1. Pre-check ownership without locking, then sort deterministically by (event_id, user_id, mid)
    meta_rows = (
        db.query(MakeupRequest.id, MakeupRequest.event_id, MakeupRequest.user_id, Event.organizer_id)
        .outerjoin(Event, Event.id == MakeupRequest.event_id)
        .filter(MakeupRequest.id.in_(unique_ids))
        .all()
    )
    meta_by_id = {row.id: row for row in meta_rows}
    authorized_targets = []
    for mid in unique_ids:
        meta = meta_by_id.get(mid)
        if not meta or meta.organizer_id is None:
            skipped.append(
                BulkActionSkippedItem(
                    id=mid,
                    label=f"#{mid}",
                    reason="Không tìm thấy đơn điểm danh bù hoặc sự kiện liên quan.",
                )
            )
            continue
        authorized_targets.append(meta)

    authorized_targets.sort(key=lambda m: (str(m.event_id), str(m.user_id), int(m.id)))
    sorted_event_ids = sorted({m.event_id for m in authorized_targets if m.event_id})
    sorted_user_ids = sorted({m.user_id for m in authorized_targets if m.user_id})
    # DB-01 & DB-02: Enforce global lock order User (sorted ASC) -> Event (shared) -> child on BOTH approve & reject
    actor_id = current_user.id
    if sorted_user_ids:
        db.rollback()
        current_user = _reload_and_verify_actor(db, actor_id)
        (
            db.query(User.id)
            .filter(User.id.in_(sorted_user_ids))
            .order_by(User.id.asc())
            .with_for_update()
            .all()
        )
    events_by_id = (
        {
            ev.id: ev
            for ev in db.query(Event)
            .filter(Event.id.in_(sorted_event_ids))
            .order_by(Event.id.asc())
            .populate_existing()
            .with_for_update(read=True)
            .all()
        }
        if sorted_event_ids
        else {}
    )
    target_user_ids = set(sorted_user_ids)
    user_info_map: Dict[str, Tuple[Optional[str], str]] = (
        {
            row.id: (row.student_code, row.full_name or row.id)
            for row in db.query(User.id, User.student_code, User.full_name)
            .filter(User.id.in_(target_user_ids))
            .all()
        }
        if target_user_ids
        else {}
    )

    for meta in authorized_targets:
        mid = meta.id
        label_holder: Dict[str, str] = {"label": f"#{mid}"}
        try:
            with db.begin_nested():
                makeup, ev = _apply_makeup_review(
                    db,
                    makeup_id=mid,
                    event_id=meta.event_id,
                    user_id=meta.user_id,
                    target_status=target_status,
                    current_user=current_user,
                    now=now,
                    review_note=clean_reason,
                    ev=events_by_id.get(meta.event_id),
                    user_info_map=user_info_map,
                    label_out=label_holder,
                )
            succeeded_ids.append(makeup.id)
            succeeded_event_ids.add(ev.id)
        except HTTPException as exc:
            skipped.append(
                BulkActionSkippedItem(
                    id=mid,
                    label=label_holder["label"],
                    reason=str(exc.detail),
                )
            )
        except IntegrityError:
            skipped.append(
                BulkActionSkippedItem(
                    id=mid,
                    label=label_holder["label"],
                    reason="Xung đột dữ liệu khi xử lý đơn điểm danh bù (có thể đã được xử lý đồng thời).",
                )
            )

    if succeeded_ids:
        detail = f"Thành công: {len(succeeded_ids)} | Bỏ qua: {len(skipped)}"
        if clean_reason:
            detail += f" | Ghi chú: {clean_reason}"
        record_audit_log(
            db,
            current_user,
            action="Phê duyệt đơn điểm danh bù hàng loạt" if is_approve else "Từ chối đơn điểm danh bù hàng loạt",
            target=f"{len(succeeded_ids)} đơn điểm danh bù",
            detail=detail,
            event_id=(next(iter(succeeded_event_ids)) if len(succeeded_event_ids) == 1 else None),
        )
    db.commit()

    verb = "phê duyệt" if is_approve else "từ chối"
    return BulkActionResponse(
        message=f"Đã {verb} {len(succeeded_ids)} đơn điểm danh bù"
        + (f" (bỏ qua {len(skipped)} đơn)." if skipped else "."),
        succeeded_count=len(succeeded_ids),
        skipped_count=len(skipped),
        succeeded_ids=succeeded_ids,
        skipped=skipped,
    )


@router.post("/makeup/{makeup_id}/review", response_model=MessageResponse)
def review_makeup_request(
    makeup_id: int,
    payload: MakeupReviewAction,
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Reviews (Approves / Rejects) a student's makeup attendance request (F-06 auth-first + lock order)."""
    # 1. Lightweight non-locking pre-check (existence + ownership) returning uniform 404
    precheck = (
        db.query(
            MakeupRequest.event_id,
            MakeupRequest.user_id,
            Event.organizer_id,
            User.student_code,
            User.full_name,
        )
        .join(Event, MakeupRequest.event_id == Event.id)
        .outerjoin(User, MakeupRequest.user_id == User.id)
        .filter(MakeupRequest.id == makeup_id)
        .first()
    )
    if not precheck:
        raise HTTPException(status_code=404, detail="Không tìm thấy đơn điểm danh bù.")
    ev_id, stu_id, _, stu_code, stu_name = precheck

    actor_id = current_user.id
    clean_note = (payload.review_note or "").strip() or None
    verdict = "PHÊ DUYỆT" if payload.status == "APPROVED" else "TỪ CHỐI"
    try:
        # DB-01 & DB-02: Always lock User (FOR UPDATE) -> Event (shared) and reload+verify actor on BOTH approve & reject
        db.rollback()
        current_user = _reload_and_verify_actor(db, actor_id)
        db.query(User.id).filter(User.id == stu_id).with_for_update().first()
        locked_ev = (
            db.query(Event)
            .filter(Event.id == ev_id)
            .populate_existing()
            .with_for_update(read=True)
            .first()
        )
        if not locked_ev:
            raise HTTPException(status_code=404, detail="Không tìm thấy đơn điểm danh bù.")

        makeup, ev = _apply_makeup_review(
            db,
            makeup_id=makeup_id,
            event_id=ev_id,
            user_id=stu_id,
            target_status=payload.status,
            current_user=current_user,
            now=vn_now(),
            review_note=clean_note,
            ev=locked_ev,
            user_info_map={stu_id: (stu_code, stu_name or stu_id)},
        )

        record_audit_log(
            db,
            current_user,
            action=f"{verdict.capitalize()} đơn điểm danh bù",
            target=f"{stu_code or makeup.user_id} — {ev.title}",
            detail=clean_note or "",
            event_id=ev.id,
        )
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Xung đột dữ liệu khi xử lý đơn điểm danh bù (có thể đã được xử lý đồng thời).",
        )
    return MessageResponse(message=f"Đã {verdict} yêu cầu điểm danh bù thành công.")
