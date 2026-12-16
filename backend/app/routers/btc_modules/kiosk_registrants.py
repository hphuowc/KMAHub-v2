"""
KMA Hub — BTC Kiosk QR, Phase Control & Event Registrants Sub-Router
File: backend/app/routers/btc_modules/kiosk_registrants.py
"""

from datetime import datetime, timedelta, timezone
import re
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, status
from fastapi.responses import StreamingResponse
from sqlalchemy import func
from sqlalchemy.orm import Session, contains_eager

from ...core.config import settings
from ...core.database import get_db
from ...core.dependencies import require_role
from ...core.time_utils import vn_now
from ...models.models import Attendance, Event, EventRegistration, MakeupRequest, Notification, User
from ...schemas.schemas import KioskTokenResponse, MessageResponse, PhaseControlRequest, WaitlistEntryResponse
from ...services.event_helpers import (
    compute_effective_status,
    count_active_registrations,
    evaluate_student_event_drl,
    find_overlapping_registered_event,
    flush_post_commit_notifications,
    format_overlap_time_range,
    sync_event_seats,
)
from ...services.excel_report_service import build_event_registrants_workbook
from ...services.kiosk_qr import (
    build_kiosk_qr_payload,
    compute_kiosk_slot,
    generate_kiosk_secret,
)
from ...services.system_config_service import escape_like, get_runtime_config, record_audit_log
from ...services.time_engine import evaluate_attendance_window
from .common import (
    _assert_event_access,
    _assert_event_mutable,
    _assert_kiosk_phase_window,
    _enforce_excel_export_rate_limit,
    phase_label_vn,
)

router = APIRouter()


class KioskTokenSyncResponse(KioskTokenResponse):
    server_time_ms: int
    session_nonce_ttl_seconds: int


@router.get("/events/{event_id}/kiosk-token", response_model=KioskTokenSyncResponse)
def get_event_kiosk_token(
    event_id: str,
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """
    Returns the live rotating 5s HMAC-SHA256 Kiosk QR payload (`eid:slot:hmac8`)
    plus live hall check-in/midcheck/check-out/pending statistics computed via SQL GROUP BY.
    """
    ev = _assert_event_access(db, event_id, current_user)
    _assert_event_mutable(ev, current_user)

    now = vn_now()
    cfg = get_runtime_config(db)
    _assert_kiosk_phase_window(ev, current_user, cfg, now)

    if not ev.kiosk_secret:
        locked_ev = (
            db.query(Event)
            .filter(Event.id == ev.id)
            .populate_existing()
            .with_for_update()
            .first()
        )
        if locked_ev and not locked_ev.kiosk_secret:
            locked_ev.kiosk_secret = generate_kiosk_secret()
            db.commit()
        if locked_ev:
            ev = locked_ev

    win = evaluate_attendance_window(
        start_time=ev.start_time,
        end_time=ev.end_time,
        now=now,
        checkin_before_min=cfg["checkin_window_before"],
        checkin_after_min=cfg["checkin_window_after"],
        checkout_before_min=cfg["checkout_window_before"],
        checkout_after_min=cfg["checkout_window_after"],
        manual_phase=ev.manual_phase,
        manual_phase_expires_at=ev.manual_phase_expires_at,
    )

    step = max(3, int(settings.KIOSK_QR_STEP_SECONDS))
    slot, remaining = compute_kiosk_slot(step_seconds=step)
    qr_payload = build_kiosk_qr_payload(ev.id, ev.kiosk_secret, slot)

    total_reg = count_active_registrations(db, ev.id)
    phase_counts = {
        row[0]: int(row[1] or 0)
        for row in db.query(Attendance.check_type, func.count(func.distinct(Attendance.user_id)))
        .filter(Attendance.event_id == ev.id, Attendance.is_valid == True)  # noqa: E712
        .group_by(Attendance.check_type)
        .all()
    }
    pending_cnt = int(
        db.query(func.count(Attendance.id))
        .filter(Attendance.event_id == ev.id, Attendance.validation_status == "PENDING_REVIEW")
        .scalar()
        or 0
    )

    server_time_ms = int(datetime.now(timezone.utc).timestamp() * 1000)
    session_nonce_ttl = max(15, int(settings.SESSION_NONCE_TTL_SECONDS))

    return KioskTokenSyncResponse(
        event_id=ev.id,
        event_title=ev.title,
        location_name=ev.location_name,
        attendance_mode=ev.attendance_mode or "kiosk_qr",
        midcheck_enabled=bool(ev.midcheck_enabled),
        qr_payload=qr_payload,
        slot=slot,
        step_seconds=step,
        expires_in_seconds=remaining,
        active_phase=win["active_phase"],
        manual_phase=ev.manual_phase if win["manual_active"] else None,
        manual_phase_expires_at=ev.manual_phase_expires_at if win["manual_active"] else None,
        phase_remaining_seconds=win["remaining_seconds"],
        total_registered=total_reg,
        checkin_valid_count=phase_counts.get("CHECKIN", 0),
        midcheck_valid_count=phase_counts.get("MIDCHECK", 0),
        checkout_valid_count=phase_counts.get("CHECKOUT", 0),
        pending_review_count=pending_cnt,
        server_time=now,
        server_time_ms=server_time_ms,
        session_nonce_ttl_seconds=session_nonce_ttl,
    )


@router.post("/events/{event_id}/phase-control", response_model=MessageResponse)
def control_event_phase(
    event_id: str,
    payload: PhaseControlRequest,
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """
    BTC 1-Click Flexible Phase Control (ATT-DEC-04):
    Opens CHECKIN, MIDCHECK (e.g. 3 min), or CHECKOUT (e.g. 5–15 min) immediately on demand,
    or closes an active manual phase early.
    """
    ev = _assert_event_access(db, event_id, current_user)
    _assert_event_mutable(ev, current_user)
    now = vn_now()

    if payload.action == "close":
        ev.manual_phase = None
        ev.manual_phase_expires_at = None
        record_audit_log(
            db,
            current_user,
            action="Đóng phiên điểm danh thủ công",
            target=ev.title,
            detail="BTC đã đóng phiên điểm danh kích hoạt thủ công.",
            event_id=ev.id,
        )
        db.commit()
        return MessageResponse(
            message=f"Đã đóng phiên điểm danh thủ công cho '{ev.title}'.",
            data={"manual_phase": None, "manual_phase_expires_at": None},
        )

    cfg = get_runtime_config(db)
    _, checkout_close = _assert_kiosk_phase_window(ev, current_user, cfg, now)

    if not payload.phase:
        raise HTTPException(
            status_code=400,
            detail="Vui lòng chọn lượt điểm danh (CHECKIN, MIDCHECK hoặc CHECKOUT).",
        )

    if payload.phase == "MIDCHECK" and not bool(ev.midcheck_enabled):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Sự kiện này chưa bật chế độ điểm danh giữa giờ (MIDCHECK). Hãy bật cấu hình giữa giờ trước khi sự kiện diễn ra.",
        )

    requested_expires_at = now + timedelta(minutes=int(payload.duration_minutes))
    expires_at = min(requested_expires_at, checkout_close) if current_user.role == "btc" else requested_expires_at
    actual_minutes = max(1, int(round((expires_at - now).total_seconds() / 60)))
    ev.manual_phase = payload.phase
    ev.manual_phase_expires_at = expires_at

    phase_vn = phase_label_vn(payload.phase)
    record_audit_log(
        db,
        current_user,
        action=f"Mở nhanh phiên {phase_vn}",
        target=ev.title,
        detail=f"Mở phiên {payload.phase} trong {actual_minutes} phút (đến {expires_at.strftime('%H:%M:%S')}).",
        event_id=ev.id,
    )
    db.commit()
    return MessageResponse(
        message=f"Đã mở phiên {phase_vn} cho '{ev.title}' trong {actual_minutes} phút.",
        data={
            "manual_phase": ev.manual_phase,
            "manual_phase_expires_at": ev.manual_phase_expires_at.isoformat(),
            "duration_minutes": actual_minutes,
        },
    )


def _format_registrant_phase_cell(
    u_atts: List[Attendance],
    phase: str,
    enabled: bool = True,
) -> str:
    if not enabled:
        return "Không áp dụng"
    phase_rows = [a for a in u_atts if a.check_type == phase]
    if not phase_rows:
        return "Chưa điểm danh"
    valid_row = next((a for a in phase_rows if a.is_valid), None)
    if valid_row:
        ts = valid_row.checked_at.strftime("%H:%M %d/%m/%Y") if valid_row.checked_at else ""
        return f"Hợp lệ ({ts})" if ts else "Hợp lệ"
    pending_row = next((a for a in phase_rows if a.validation_status == "PENDING_REVIEW"), None)
    if pending_row:
        return "Chờ duyệt"
    return "Không hợp lệ"


def _load_event_registrant_rows(
    db: Session,
    ev: Event,
    search: Optional[str] = None,
) -> List[Dict[str, Any]]:
    """
    Loads registered students for `ev` using a single INNER JOIN (`contains_eager(EventRegistration.user)`),
    enriched with per-student attendance, makeup status, and canonical DRL evaluation.
    """
    query = (
        db.query(EventRegistration)
        .join(EventRegistration.user)
        .options(contains_eager(EventRegistration.user))
        .filter(
            EventRegistration.event_id == ev.id,
            EventRegistration.status == "registered",
        )
    )
    if search and search.strip():
        s = f"%{escape_like(search.strip())}%"
        query = query.filter(
            (User.student_code.ilike(s, escape="\\"))
            | (User.full_name.ilike(s, escape="\\"))
            | (User.class_name.ilike(s, escape="\\"))
        )

    regs = query.order_by(EventRegistration.registered_at.desc()).all()
    matched_user_ids = list({r.user_id for r in regs})
    att_by_user: Dict[str, List[Attendance]] = {}
    makeup_by_user: Dict[str, List[MakeupRequest]] = {}
    if matched_user_ids:
        for a in (
            db.query(Attendance)
            .filter(Attendance.event_id == ev.id, Attendance.user_id.in_(matched_user_ids))
            .all()
        ):
            att_by_user.setdefault(a.user_id, []).append(a)
        for m in (
            db.query(MakeupRequest)
            .filter(MakeupRequest.event_id == ev.id, MakeupRequest.user_id.in_(matched_user_ids))
            .all()
        ):
            makeup_by_user.setdefault(m.user_id, []).append(m)

    eff_status = compute_effective_status(ev, vn_now())
    event_blocked = (ev.moderation_status == "locked") or (eff_status == "cancelled")
    midcheck_enabled = bool(ev.midcheck_enabled)

    enriched: List[Dict[str, Any]] = []
    for r in regs:
        u = r.user
        u_atts = att_by_user.get(u.id, [])
        u_makeups = makeup_by_user.get(u.id, [])
        valid_phases = {a.check_type for a in u_atts if a.is_valid}
        drl_eval = evaluate_student_event_drl(
            valid_phases=valid_phases,
            midcheck_enabled=midcheck_enabled,
            drl_points=ev.drl_points,
            event_blocked=event_blocked,
        )
        completed_count = drl_eval["completed_count"]
        total_required = drl_eval["required_count"]
        has_partial_valid = completed_count > 0
        has_pending = any(a.validation_status == "PENDING_REVIEW" for a in u_atts) or any(
            m.status == "PENDING_REVIEW" for m in u_makeups
        )

        if event_blocked:
            att_status = "ABSENT"
            drl_label = "0 ĐRL (Sự kiện đã khóa/hủy)"
        elif drl_eval["is_completed"]:
            att_status = "ATTENDED"
            drl_label = f"+{drl_eval['drl_earned']} ĐRL"
        elif has_pending:
            att_status = "PENDING"
            drl_label = "Chờ duyệt"
        elif eff_status == "ended":
            att_status = "ABSENT"
            drl_label = "0 ĐRL (Thiếu lượt)" if has_partial_valid else "0 ĐRL"
        else:
            att_status = "REGISTERED"
            drl_label = (
                f"Đã xong {completed_count}/{total_required} lượt (+{ev.drl_points} ĐRL dự kiến)"
                if has_partial_valid
                else f"+{ev.drl_points} ĐRL (Dự kiến)"
            )

        enriched.append(
            {
                "reg": r,
                "user": u,
                "u_atts": u_atts,
                "drl_eval": drl_eval,
                "status": att_status,
                "drl_label": drl_label,
                "midcheck_enabled": midcheck_enabled,
            }
        )
    return enriched


@router.get("/events/{event_id}/registrants")
def get_event_registrants(
    event_id: str,
    search: Optional[str] = Query(None),
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Returns real registered students for an event enriched with live attendance & makeup status."""
    ev = _assert_event_access(db, event_id, current_user)
    rows = _load_event_registrant_rows(db, ev, search)
    return [
        {
            "registration_id": row["reg"].id,
            "student_id": row["user"].student_code or row["user"].username,
            "full_name": row["user"].full_name,
            "email": row["user"].email,
            "class_name": row["user"].class_name or "—",
            "cohort": row["user"].cohort or "",
            "faculty": row["user"].faculty or "",
            "registered_at": row["reg"].registered_at,
            "status": row["status"],
            "drl_label": row["drl_label"],
        }
        for row in rows
    ]


@router.get("/events/{event_id}/registrants/export")
def export_event_registrants_excel(
    event_id: str,
    search: Optional[str] = Query(None),
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Exports an event's registrants and phase attendance summary as an .xlsx workbook."""
    _enforce_excel_export_rate_limit(current_user.id)
    ev = _assert_event_access(db, event_id, current_user)
    rows = _load_event_registrant_rows(db, ev, search)
    export_rows = [
        {
            "student_id": row["user"].student_code or row["user"].username,
            "full_name": row["user"].full_name,
            "class_name": row["user"].class_name or "",
            "cohort": row["user"].cohort or "",
            "faculty": row["user"].faculty or "",
            "status": row["status"],
            "checkin_text": _format_registrant_phase_cell(row["u_atts"], "CHECKIN", enabled=True),
            "midcheck_text": _format_registrant_phase_cell(
                row["u_atts"], "MIDCHECK", enabled=row["midcheck_enabled"]
            ),
            "checkout_text": _format_registrant_phase_cell(row["u_atts"], "CHECKOUT", enabled=True),
            "drl_earned": row["drl_eval"]["drl_earned"],
        }
        for row in rows
    ]

    buf = build_event_registrants_workbook(ev, export_rows)
    safe_eid = re.sub(r"[^A-Za-z0-9_-]", "_", ev.id)[:60] or "event"
    return StreamingResponse(
        buf,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="danh_sach_tham_gia_{safe_eid}.xlsx"'},
    )


@router.get("/events/{event_id}/waitlist", response_model=List[WaitlistEntryResponse])
def get_event_waitlist(
    event_id: str,
    search: Optional[str] = Query(None),
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Lists waitlisted students for an event in FIFO order with live overlap conflict indicators."""
    ev = _assert_event_access(db, event_id, current_user)
    rows = (
        db.query(EventRegistration)
        .join(EventRegistration.user)
        .options(contains_eager(EventRegistration.user))
        .filter(
            EventRegistration.event_id == ev.id,
            EventRegistration.status == "waitlisted",
        )
        .order_by(EventRegistration.waitlisted_at.asc(), EventRegistration.id.asc())
        .all()
    )
    q_norm = (search or "").strip().lower()
    results: List[WaitlistEntryResponse] = []
    for idx, reg in enumerate(rows, start=1):
        u = reg.user
        if not u:
            continue
        if q_norm:
            haystack = " ".join(
                [u.student_code or "", u.username or "", u.full_name or "", u.class_name or ""]
            ).lower()
            if q_norm not in haystack:
                continue
        conflict_ev = find_overlapping_registered_event(db, u.id, ev)
        results.append(
            WaitlistEntryResponse(
                registration_id=reg.id,
                position=idx,
                user_id=u.id,
                student_code=u.student_code or u.username,
                full_name=u.full_name,
                class_name=u.class_name or "—",
                faculty=u.faculty or "",
                waitlisted_at=reg.waitlisted_at or reg.registered_at,
                has_conflict=conflict_ev is not None,
                conflict_event_title=conflict_ev.title if conflict_ev is not None else None,
            )
        )
    return results


@router.post("/events/{event_id}/waitlist/{user_id}/promote", response_model=MessageResponse)
def promote_waitlist_student_manual(
    event_id: str,
    user_id: str,
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Manually promotes a waitlisted student to official `registered` status when seats are available."""
    actor_id = current_user.id
    db.rollback()
    # Global lock order: User (target) -> Event -> EventRegistration
    target_user = (
        db.query(User)
        .filter(User.id == user_id)
        .populate_existing()
        .with_for_update()
        .first()
    )
    if not target_user or not bool(target_user.is_active) or target_user.role != "student":
        raise HTTPException(status_code=400, detail="Tài khoản sinh viên không tồn tại hoặc đã bị khóa.")

    actor = db.query(User).filter(User.id == actor_id).first()
    if not actor or not bool(actor.is_active) or actor.role not in ("btc", "admin"):
        raise HTTPException(status_code=403, detail="Tài khoản không còn quyền thực hiện thao tác này.")

    ev = db.query(Event).filter(Event.id == event_id).populate_existing().with_for_update().first()
    if not ev:
        raise HTTPException(status_code=404, detail="Không tìm thấy sự kiện.")
    _assert_event_mutable(ev, actor)

    now = vn_now()
    eff_status = compute_effective_status(ev, now)
    if eff_status in ("ended", "cancelled"):
        raise HTTPException(status_code=400, detail="Sự kiện đã kết thúc hoặc bị hủy, không thể đôn danh sách chờ.")

    reg = (
        db.query(EventRegistration)
        .filter(
            EventRegistration.event_id == event_id,
            EventRegistration.user_id == user_id,
            EventRegistration.status == "waitlisted",
        )
        .populate_existing()
        .with_for_update()
        .first()
    )
    if not reg:
        raise HTTPException(status_code=404, detail="Sinh viên không còn nằm trong danh sách chờ của sự kiện này.")

    live_count = count_active_registrations(db, event_id, for_update=True)
    if live_count >= int(ev.max_seats or 0):
        raise HTTPException(
            status_code=400,
            detail="Sự kiện đã đủ chỗ tối đa. Hãy tăng số lượng chỗ tối đa trước khi đôn thêm sinh viên.",
        )

    conflict_ev = find_overlapping_registered_event(db, user_id, ev)
    if conflict_ev is not None:
        raise HTTPException(
            status_code=400,
            detail=(
                f'Sinh viên đã đăng ký sự kiện "{conflict_ev.title}" '
                f"({format_overlap_time_range(conflict_ev)}) bị trùng khung giờ nên không thể đôn."
            ),
        )

    reg.status = "registered"
    reg.registered_at = now
    reg.waitlisted_at = None
    db.flush()
    live_seats = sync_event_seats(db, ev, for_update=True)
    stu_label = f"{target_user.student_code or target_user.username} — {target_user.full_name}"
    ev_title = ev.title
    ev_loc = ev.location_name
    record_audit_log(
        db,
        actor,
        action="Đôn sinh viên từ danh sách chờ",
        target=f"{stu_label} | {ev_title}",
        detail=f"Mã SK: {ev.id} | Đã chuyển sang danh sách tham gia chính thức ({live_seats}/{ev.max_seats}).",
        event_id=ev.id,
    )
    db.commit()

    flush_post_commit_notifications(
        db,
        [
            {
                "user_id": user_id,
                "event_id": event_id,
                "target_role": "student",
                "title": "Bạn đã được BTC đôn vào danh sách chính thức",
                "content": f"Ban Tổ Chức đã xác nhận suất tham gia chính thức cho bạn tại sự kiện \"{ev_title}\" ({ev_loc}).",
                "type": "success",
                "link": f"/student/events/{event_id}",
                "created_at": now,
            }
        ],
    )
    return MessageResponse(
        message=f"Đã đôn sinh viên {target_user.full_name} vào danh sách chính thức.",
        data={"current_seats": live_seats},
    )


@router.delete("/events/{event_id}/waitlist/{user_id}", response_model=MessageResponse)
def remove_waitlist_student_manual(
    event_id: str,
    user_id: str,
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Removes a student from an event's waitlist."""
    ev = _assert_event_access(db, event_id, current_user)
    _assert_event_mutable(ev, current_user)

    reg = (
        db.query(EventRegistration)
        .filter(
            EventRegistration.event_id == event_id,
            EventRegistration.user_id == user_id,
            EventRegistration.status == "waitlisted",
        )
        .with_for_update()
        .first()
    )
    if not reg:
        raise HTTPException(status_code=404, detail="Sinh viên không nằm trong danh sách chờ.")

    u = db.query(User).filter(User.id == user_id).first()
    stu_label = f"{(u.student_code or u.username)} — {u.full_name}" if u else user_id
    now = vn_now()
    reg.status = "cancelled"
    reg.waitlisted_at = None
    record_audit_log(
        db,
        current_user,
        action="Gỡ sinh viên khỏi danh sách chờ",
        target=f"{stu_label} | {ev.title}",
        detail=f"Mã SK: {ev.id}",
        event_id=ev.id,
    )
    db.commit()
    flush_post_commit_notifications(
        db,
        [
            {
                "user_id": user_id,
                "event_id": event_id,
                "target_role": "student",
                "title": "Cập nhật danh sách chờ sự kiện",
                "content": f"Ban Tổ Chức đã gỡ tên bạn khỏi danh sách chờ sự kiện \"{ev.title}\".",
                "type": "warning",
                "link": f"/student/events/{event_id}",
                "created_at": now,
            }
        ],
    )
    return MessageResponse(message=f"Đã gỡ {u.full_name if u else user_id} khỏi danh sách chờ.")
