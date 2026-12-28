"""
KMA Hub — Admin Events Supervision Sub-Router (DEC-02a Hậu kiểm)
File: backend/app/routers/admin_modules/events.py
"""

import re
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy.orm import Session

from ...core.database import get_db
from ...core.dependencies import require_role
from ...core.time_utils import vn_now
from ...models.models import Event, EventRegistration, Notification, User
from ...schemas.schemas import (
    AdminEventsBulkActionRequest,
    BulkActionResponse,
    BulkActionSkippedItem,
    EventModerationRequest,
    EventResponse,
    MessageResponse,
)
from ...services.event_helpers import (
    build_overlap_conflict_notifications,
    compute_effective_status,
    count_active_registrations,
    flush_post_commit_notifications,
    perform_event_deletion,
    promote_waitlist_for_events,
    safe_delete_event_banner,
    serialize_event,
    serialize_events_batch,
)
from ...services.system_config_service import record_audit_log
from ...services.uploads import delete_uploaded_file

router = APIRouter()


@router.get("/events", response_model=List[EventResponse])
def list_all_events_admin(
    moderation_status: Optional[str] = Query(None),
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """Lists all school-wide events with live registration, attendance & admin deletion eligibility."""
    _ = current_user
    query = db.query(Event)
    if moderation_status and moderation_status != "all":
        query = query.filter(Event.moderation_status == moderation_status)
    events = query.order_by(Event.start_time.desc()).all()
    return serialize_events_batch(db, events, include_delete_meta=True)


@router.post("/events/bulk-action", response_model=BulkActionResponse)
def bulk_action_events_admin(
    payload: AdminEventsBulkActionRequest,
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """Admin Event Supervision bulk action: delete / lock / unlock up to 500 events (sorted FOR UPDATE)."""
    unique_ids = sorted(set(payload.event_ids))
    succeeded_ids: List[str] = []
    skipped: List[BulkActionSkippedItem] = []
    banners_to_cleanup: List[str] = []
    pending_notifs: List[Dict[str, Any]] = []
    now = vn_now()
    clean_reason = (payload.reason or "").strip()[:255] or None

    for eid in unique_ids:
        ev = db.query(Event).filter(Event.id == eid).with_for_update().first()
        if not ev:
            skipped.append(
                BulkActionSkippedItem(id=eid, label=str(eid), reason="Không tìm thấy sự kiện.")
            )
            continue

        if payload.action == "delete":
            try:
                res = perform_event_deletion(db, ev, current_user, reason=clean_reason)
            except HTTPException as exc:
                skipped.append(
                    BulkActionSkippedItem(id=ev.id, label=ev.title, reason=str(exc.detail))
                )
                continue
            if res.get("banner_url"):
                banners_to_cleanup.append(res["banner_url"])
            pending_notifs.extend(res.get("pending_notifications") or [])
            succeeded_ids.append(ev.id)
        elif payload.action == "lock":
            if ev.moderation_status == "locked":
                skipped.append(
                    BulkActionSkippedItem(
                        id=ev.id,
                        label=ev.title,
                        reason="Sự kiện đã ở trạng thái tạm khóa.",
                    )
                )
                continue
            ev.moderation_status = "locked"
            ev.registration_open = False
            ev.manual_phase = None
            ev.manual_phase_expires_at = None
            detail_msg = clean_reason or "Khóa bởi Quản trị viên."
            pending_notifs.append(
                {
                    "user_id": None,
                    "event_id": ev.id,
                    "target_role": "btc",
                    "title": "Tạm khóa sự kiện vi phạm",
                    "content": f"Sự kiện \"{ev.title}\": {detail_msg}",
                    "type": "danger",
                    "link": "/btc/events",
                    "created_at": now,
                }
            )
            affected_student_ids = [
                r[0]
                for r in db.query(EventRegistration.user_id)
                .filter(
                    EventRegistration.event_id == ev.id,
                    EventRegistration.status.in_(["registered", "waitlisted"]),
                )
                .distinct()
                .all()
            ]
            for stu_uid in affected_student_ids:
                pending_notifs.append(
                    {
                        "user_id": stu_uid,
                        "event_id": ev.id,
                        "target_role": "student",
                        "title": "Sự kiện tạm khóa kiểm duyệt",
                        "content": f"Sự kiện \"{ev.title}\" hiện đang bị Quản trị viên tạm khóa kiểm duyệt: {detail_msg}",
                        "type": "warning",
                        "link": "/student/my-events",
                        "created_at": now,
                    }
                )
            succeeded_ids.append(ev.id)
        elif payload.action == "unlock":
            if ev.moderation_status == "approved":
                skipped.append(
                    BulkActionSkippedItem(
                        id=ev.id,
                        label=ev.title,
                        reason="Sự kiện đang ở trạng thái hiển thị bình thường.",
                    )
                )
                continue
            ev.moderation_status = "approved"
            eff_status = compute_effective_status(ev, now)
            past_deadline = bool(ev.registration_deadline and now > ev.registration_deadline)
            live_seats = count_active_registrations(db, ev.id, for_update=True)
            if eff_status not in ("ended", "cancelled") and not past_deadline and live_seats < ev.max_seats:
                ev.registration_open = True
            detail_msg = clean_reason or "Khôi phục trạng thái hiển thị công khai."
            pending_notifs.append(
                {
                    "user_id": None,
                    "event_id": ev.id,
                    "target_role": "btc",
                    "title": "Mở khóa sự kiện",
                    "content": f"Sự kiện \"{ev.title}\": {detail_msg}",
                    "type": "success",
                    "link": "/btc/events",
                    "created_at": now,
                }
            )
            pending_notifs.extend(
                build_overlap_conflict_notifications(
                    db,
                    ev,
                    now,
                    title="Cảnh báo trùng lịch sau khi mở khóa sự kiện",
                    reason_prefix="vừa được Quản trị viên mở khóa trở lại vào khung giờ",
                )
            )
            succeeded_ids.append(ev.id)

    action_meta = {
        "delete": ("Xóa sự kiện hàng loạt (Giám sát Admin)", "xóa"),
        "lock": ("Tạm khóa sự kiện hàng loạt", "tạm khóa"),
        "unlock": ("Mở khóa sự kiện hàng loạt", "mở khóa"),
    }
    audit_action, verb = action_meta[payload.action]
    if succeeded_ids:
        detail_str = f"Thành công: {len(succeeded_ids)} | Bỏ qua: {len(skipped)}"
        if clean_reason:
            detail_str += f" | Lý do: {clean_reason}"
        record_audit_log(
            db,
            current_user,
            action=audit_action,
            target=f"{len(succeeded_ids)} sự kiện",
            detail=detail_str,
            event_id=(succeeded_ids[0] if payload.action != "delete" and len(succeeded_ids) == 1 else None),
        )
    db.commit()
    flush_post_commit_notifications(db, pending_notifs)
    if payload.action == "unlock" and succeeded_ids:
        promote_waitlist_for_events(db, succeeded_ids)

    for b_url in banners_to_cleanup:
        safe_delete_event_banner(db, b_url)

    return BulkActionResponse(
        message=f"Đã {verb} {len(succeeded_ids)} sự kiện"
        + (f" (bỏ qua {len(skipped)} sự kiện)." if skipped else "."),
        succeeded_count=len(succeeded_ids),
        skipped_count=len(skipped),
        succeeded_ids=succeeded_ids,
        skipped=skipped,
    )


@router.patch("/events/{event_id}/moderation", response_model=EventResponse)
def update_event_moderation(
    event_id: str,
    payload: EventModerationRequest,
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """Hậu kiểm Admin: locks violating events or restores them to approved."""
    ev = db.query(Event).filter(Event.id == event_id).with_for_update().first()
    if not ev:
        raise HTTPException(status_code=404, detail="Không tìm thấy sự kiện.")

    if ev.moderation_status == payload.moderation_status:
        serialized = serialize_event(db, ev, include_delete_meta=True)
        db.commit()
        return serialized

    now = vn_now()
    ev.moderation_status = payload.moderation_status
    pending_notifs: List[Dict[str, Any]] = []
    if payload.moderation_status == "locked":
        ev.registration_open = False
        ev.manual_phase = None
        ev.manual_phase_expires_at = None
    else:
        eff_status = compute_effective_status(ev, now)
        past_deadline = bool(ev.registration_deadline and now > ev.registration_deadline)
        live_seats = count_active_registrations(db, ev.id, for_update=True)
        if eff_status not in ("ended", "cancelled") and not past_deadline and live_seats < ev.max_seats:
            ev.registration_open = True

    action = "Tạm khóa sự kiện vi phạm" if payload.moderation_status == "locked" else "Mở khóa sự kiện"
    detail = payload.reason or ("Khôi phục trạng thái hiển thị công khai." if payload.moderation_status == "approved" else "Khóa bởi Quản trị viên.")
    record_audit_log(db, current_user, action=action, target=ev.title, detail=detail, event_id=ev.id)

    pending_notifs.append(
        {
            "user_id": None,
            "event_id": ev.id,
            "target_role": "btc",
            "title": action,
            "content": f"Sự kiện \"{ev.title}\": {detail}",
            "type": "danger" if payload.moderation_status == "locked" else "success",
            "link": "/btc/events",
            "created_at": now,
        }
    )
    if payload.moderation_status == "locked":
        affected_student_ids = [
            r[0]
            for r in db.query(EventRegistration.user_id)
            .filter(
                EventRegistration.event_id == ev.id,
                EventRegistration.status.in_(["registered", "waitlisted"]),
            )
            .distinct()
            .all()
        ]
        for stu_uid in affected_student_ids:
            pending_notifs.append(
                {
                    "user_id": stu_uid,
                    "event_id": ev.id,
                    "target_role": "student",
                    "title": "Sự kiện tạm khóa kiểm duyệt",
                    "content": f"Sự kiện \"{ev.title}\" hiện đang bị Quản trị viên tạm khóa kiểm duyệt: {detail}",
                    "type": "warning",
                    "link": "/student/my-events",
                    "created_at": now,
                }
            )
    else:
        pending_notifs.extend(
            build_overlap_conflict_notifications(
                db,
                ev,
                now,
                title="Cảnh báo trùng lịch sau khi mở khóa sự kiện",
                reason_prefix="vừa được Quản trị viên mở khóa trở lại vào khung giờ",
            )
        )
    ev_id = ev.id
    db.commit()
    flush_post_commit_notifications(db, pending_notifs)
    if payload.moderation_status == "approved":
        promote_waitlist_for_events(db, [ev_id])
    db.refresh(ev)
    return serialize_event(db, ev, include_delete_meta=True)


@router.delete("/events/{event_id}", response_model=MessageResponse)
def delete_event_admin(
    event_id: str,
    reason: Optional[str] = Query(None, max_length=255),
    force: bool = Query(False),
    confirm_title: Optional[str] = Query(None, max_length=255),
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """
    Admin Event Supervision deletion (DB-01/DB-03/FE-03 hardened):
    - Refreshes REPEATABLE READ snapshot and re-verifies active Admin before locking Event.
    - Normalizes consecutive whitespace on `confirm_title` vs `ev.title` for force deletion.
    - Flushes notifications post-commit to eliminate AB-BA InnoDB deadlocks.
    """
    actor_id = current_user.id
    db.rollback()
    actor = db.query(User).filter(User.id == actor_id).first()
    if not actor or not bool(actor.is_active) or actor.role != "admin":
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Tài khoản quản trị viên không còn hợp lệ.")

    ev = db.query(Event).filter(Event.id == event_id).populate_existing().with_for_update().first()
    if not ev:
        raise HTTPException(status_code=404, detail="Không tìm thấy sự kiện.")

    if force:
        norm_confirm = re.sub(r"\s+", " ", (confirm_title or "").strip())
        norm_expected = re.sub(r"\s+", " ", (ev.title or "").strip())
        if norm_confirm != norm_expected:
            raise HTTPException(
                status_code=400,
                detail="Tên sự kiện xác nhận không khớp. Vui lòng nhập chính xác tên sự kiện để xóa cưỡng bức.",
            )
        if not (reason or "").strip():
            raise HTTPException(
                status_code=400,
                detail="Vui lòng nhập lý do xóa cưỡng bức sự kiện.",
            )

    result = perform_event_deletion(db, ev, actor, reason=reason, force=force)
    db.commit()
    flush_post_commit_notifications(db, result.get("pending_notifications") or [])

    if result.get("banner_url"):
        safe_delete_event_banner(db, result["banner_url"])
    for media_url in result.get("media_files_to_delete") or []:
        delete_uploaded_file(media_url)

    if result.get("forced"):
        return MessageResponse(
            message=(
                f"Đã xóa cưỡng bức sự kiện '{result['title']}' "
                f"(gồm {result['attendance_deleted']} bản ghi điểm danh, {result['makeup_deleted']} đơn bù)."
            )
        )
    return MessageResponse(message=f"Đã xóa sự kiện '{result['title']}' thành công.")
