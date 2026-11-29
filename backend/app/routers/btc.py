"""
KMA Hub — Ban Tổ Chức (BTC) Management API Router
File: backend/app/routers/btc.py
"""

from datetime import timedelta
from typing import List, Optional
from fastapi import APIRouter, Depends, File, HTTPException, Query, UploadFile, status
from sqlalchemy import func
from sqlalchemy.orm import Session

from ..core.config import settings
from ..core.database import get_db
from ..core.dependencies import require_role
from ..core.time_utils import vn_now, to_vn_naive
from ..models.models import (
    Category,
    Location,
    Event,
    EventAgenda,
    EventRegistration,
    Attendance,
    AttendanceChallenge,
    MakeupRequest,
    MakeupEvidence,
    Notification,
    User,
)
from ..schemas.schemas import (
    EventCreateRequest,
    EventUpdateRequest,
    EventResponse,
    KioskTokenResponse,
    PhaseControlRequest,
    AttendanceLogResponse,
    MakeupResponse,
    MakeupEvidenceResponse,
    MakeupReviewAction,
    MessageResponse,
)
from ..services.event_helpers import (
    serialize_event,
    serialize_events_batch,
    compute_effective_status,
    count_active_registrations,
    evaluate_admin_event_deletable,
)
from ..services.kiosk_qr import (
    generate_kiosk_secret,
    compute_kiosk_slot,
    build_kiosk_qr_payload,
)
from ..services.time_engine import evaluate_attendance_window
from ..services.system_config_service import get_runtime_config, record_audit_log
from ..services.uploads import save_uploaded_image, delete_uploaded_file

router = APIRouter(prefix="/btc", tags=["Ban Tổ Chức (BTC)"])


def _owned_events_query(db: Session, current_user: User):
    query = db.query(Event)
    if current_user.role == "btc":
        query = query.filter(Event.organizer_id == current_user.id)
    return query


def _assert_event_access(db: Session, event_id: str, current_user: User) -> Event:
    ev = db.query(Event).filter(Event.id == event_id).first()
    if not ev:
        raise HTTPException(status_code=404, detail="Không tìm thấy sự kiện.")
    if current_user.role == "btc" and ev.organizer_id != current_user.id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Bạn chỉ có quyền quản lý các sự kiện do đơn vị của mình tạo.",
        )
    return ev


def _assert_event_mutable(ev: Event, current_user: User) -> None:
    """SEC-10: Prevents BTC from editing, re-opening, or deleting an Admin-locked event."""
    if current_user.role == "btc" and ev.moderation_status == "locked":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Sự kiện đang bị Quản trị viên tạm khóa hậu kiểm, BTC không thể chỉnh sửa hoặc xóa.",
        )


def _validate_event_invariants(
    db: Session,
    category_id: int,
    location_id: Optional[int],
    start_dt,
    end_dt,
    deadline_dt,
    drl_points: int,
) -> None:
    """LOGIC-04: Enforces backend domain invariants cleanly with HTTP 400 instead of DB 500."""
    if end_dt <= start_dt:
        raise HTTPException(status_code=400, detail="Thời gian kết thúc phải sau thời gian bắt đầu.")
    if deadline_dt and deadline_dt > start_dt:
        raise HTTPException(
            status_code=400,
            detail="Hạn cuối đăng ký không được muộn hơn thời gian bắt đầu sự kiện.",
        )

    cat = db.query(Category).filter(Category.id == category_id).first()
    if not cat:
        raise HTTPException(status_code=400, detail="Danh mục sự kiện không tồn tại.")
    if drl_points < cat.min_drl or drl_points > cat.max_drl:
        raise HTTPException(
            status_code=400,
            detail=f"Điểm rèn luyện của danh mục '{cat.name}' phải nằm trong khoảng +{cat.min_drl} đến +{cat.max_drl} ĐRL.",
        )

    if location_id is not None:
        loc = db.query(Location).filter(Location.id == location_id).first()
        if not loc:
            raise HTTPException(status_code=400, detail="Địa điểm chuẩn được chọn không tồn tại.")


@router.get("/dashboard")
def get_btc_dashboard(
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Returns real KPI metrics and event list scoped to the BTC organizer (or all for Admin)."""
    events = _owned_events_query(db, current_user).order_by(Event.start_time.desc()).all()
    serialized = serialize_events_batch(db, events, include_delete_meta=True)
    event_ids = [ev.id for ev in events]

    ongoing_count = sum(1 for e in serialized if e.status == "ongoing")
    upcoming_count = sum(1 for e in serialized if e.status == "upcoming")
    total_registrants = sum(e.current_seats for e in serialized)
    valid_attendances = sum(e.attended_count for e in serialized)
    pending_makeups = (
        db.query(MakeupRequest)
        .filter(
            MakeupRequest.event_id.in_(event_ids) if event_ids else False,
            MakeupRequest.status == "PENDING_REVIEW",
        )
        .count()
        if event_ids
        else 0
    )

    return {
        "total_events": len(serialized),
        "ongoing_events": ongoing_count,
        "upcoming_events": upcoming_count,
        "total_registrants": total_registrants,
        "valid_attendances": valid_attendances,
        "pending_makeups": pending_makeups,
        "events": [e.model_dump() for e in serialized],
    }


@router.get("/events", response_model=List[EventResponse])
def get_btc_events(
    status_filter: Optional[str] = Query(None, alias="status"),
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Lists events owned by BTC (or all for Admin) with live batch counts & deletion eligibility."""
    events = _owned_events_query(db, current_user).order_by(Event.start_time.desc()).all()
    serialized = serialize_events_batch(db, events, include_delete_meta=True)
    if status_filter and status_filter != "all":
        return [item for item in serialized if item.status == status_filter]
    return serialized


@router.post("/events/upload-banner")
async def upload_event_banner(
    banner: UploadFile = File(...),
    current_user: User = Depends(require_role(["btc", "admin"])),
):
    """Safely uploads an event cover banner to backend/uploads/banners/."""
    _ = current_user
    url, orig_name = await save_uploaded_image(banner, "banners")
    return {"url": url, "file_name": orig_name}


@router.post("/events", response_model=MessageResponse)
def create_event(
    payload: EventCreateRequest,
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Creates and publishes a new event immediately (DEC-02a Hậu kiểm: moderation_status='approved')."""
    start_dt = to_vn_naive(payload.start_time)
    end_dt = to_vn_naive(payload.end_time)
    deadline_dt = to_vn_naive(payload.registration_deadline)

    _validate_event_invariants(
        db=db,
        category_id=payload.category_id,
        location_id=payload.location_id,
        start_dt=start_dt,
        end_dt=end_dt,
        deadline_dt=deadline_dt,
        drl_points=payload.drl_points,
    )

    event_id = (payload.id or f"kma_{int(vn_now().timestamp())}").strip()
    if db.query(Event).filter(Event.id == event_id).first():
        raise HTTPException(status_code=400, detail="Mã sự kiện đã tồn tại.")

    event = Event(
        id=event_id,
        title=payload.title.strip(),
        category_id=payload.category_id,
        organizer_id=current_user.id,
        organizer_name=current_user.full_name,
        target_audience=(payload.target_audience or "Toàn thể sinh viên Học viện KMA").strip(),
        location_id=payload.location_id,
        location_name=payload.location_name.strip(),
        latitude=payload.latitude,
        longitude=payload.longitude,
        radius_meters=payload.radius_meters,
        start_time=start_dt,
        end_time=end_dt,
        registration_deadline=deadline_dt,
        drl_points=payload.drl_points,
        max_seats=payload.max_seats,
        current_seats=0,
        description=payload.description,
        banner_url=payload.banner_url,
        status=compute_effective_status(
            Event(start_time=start_dt, end_time=end_dt, status="upcoming"),
            vn_now(),
        ),
        moderation_status="approved",  # DEC-02a Hậu kiểm
        registration_open=True,
        attendance_mode=payload.attendance_mode or "kiosk_qr",
        kiosk_secret=generate_kiosk_secret(),
        midcheck_enabled=bool(payload.midcheck_enabled),
    )
    db.add(event)
    db.flush()

    if payload.agendas:
        for idx, ag in enumerate(payload.agendas):
            if not (ag.time_slot.strip() or ag.title.strip()):
                continue
            db.add(
                EventAgenda(
                    event_id=event.id,
                    time_slot=ag.time_slot.strip(),
                    title=ag.title.strip(),
                    description=(ag.description or "").strip() or None,
                    order_index=ag.order_index or (idx + 1),
                )
            )

    record_audit_log(
        db,
        current_user,
        action="Tạo & xuất bản sự kiện",
        target=event.title,
        detail=f"Mã: {event.id} • Địa điểm: {event.location_name} • +{event.drl_points} ĐRL",
    )
    db.add(
        Notification(
            user_id=None,
            target_role="student",
            title="Sự kiện mới mở đăng ký",
            content=f"{current_user.full_name} vừa mở đăng ký \"{event.title}\" (+{event.drl_points} ĐRL).",
            type="accent",
            link=f"/student/events/{event.id}",
            created_at=vn_now(),
        )
    )
    db.commit()
    return MessageResponse(
        message=f"Đã xuất bản sự kiện '{event.title}' thành công.",
        data={"event_id": event.id},
    )


@router.put("/events/{event_id}", response_model=EventResponse)
def update_event(
    event_id: str,
    payload: EventUpdateRequest,
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Updates an existing event and its agenda items in MySQL."""
    ev = _assert_event_access(db, event_id, current_user)
    _assert_event_mutable(ev, current_user)
    update_data = payload.model_dump(exclude_unset=True)
    agendas_payload = update_data.pop("agendas", None)

    for dt_field in ("start_time", "end_time", "registration_deadline"):
        if dt_field in update_data and update_data[dt_field] is not None:
            update_data[dt_field] = to_vn_naive(update_data[dt_field])

    next_start = update_data.get("start_time", ev.start_time)
    next_end = update_data.get("end_time", ev.end_time)
    next_deadline = update_data.get("registration_deadline", ev.registration_deadline)
    next_cat_id = update_data.get("category_id", ev.category_id)
    next_loc_id = update_data.get("location_id", ev.location_id)
    next_drl = update_data.get("drl_points", ev.drl_points)
    next_max_seats = update_data.get("max_seats", ev.max_seats)

    _validate_event_invariants(
        db=db,
        category_id=next_cat_id,
        location_id=next_loc_id,
        start_dt=next_start,
        end_dt=next_end,
        deadline_dt=next_deadline,
        drl_points=next_drl,
    )

    live_seats = count_active_registrations(db, ev.id)
    if next_max_seats < live_seats:
        raise HTTPException(
            status_code=400,
            detail=f"Số chỗ tối đa ({next_max_seats}) không thể nhỏ hơn số sinh viên đã đăng ký ({live_seats}).",
        )

    old_banner_url = ev.banner_url
    for field, val in update_data.items():
        setattr(ev, field, val)

    if agendas_payload is not None:
        db.query(EventAgenda).filter(EventAgenda.event_id == ev.id).delete(synchronize_session=False)
        for idx, ag in enumerate(agendas_payload):
            time_slot = (ag.get("time_slot") or "").strip()
            title = (ag.get("title") or "").strip()
            if not (time_slot or title):
                continue
            db.add(
                EventAgenda(
                    event_id=ev.id,
                    time_slot=time_slot,
                    title=title,
                    description=(ag.get("description") or "").strip() or None,
                    order_index=ag.get("order_index") or (idx + 1),
                )
            )

    record_audit_log(
        db,
        current_user,
        action="Chỉnh sửa sự kiện",
        target=ev.title,
        detail=f"Mã: {ev.id} • Địa điểm: {ev.location_name}",
    )
    db.commit()
    db.refresh(ev)
    if "banner_url" in update_data and old_banner_url and old_banner_url != ev.banner_url:
        delete_uploaded_file(old_banner_url)
    return serialize_event(db, ev)


@router.patch("/events/{event_id}/registration-toggle", response_model=MessageResponse)
def toggle_event_registration(
    event_id: str,
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Toggles `registration_open` flag for an event in MySQL."""
    ev = _assert_event_access(db, event_id, current_user)
    _assert_event_mutable(ev, current_user)
    ev.registration_open = not bool(ev.registration_open)
    state_text = "mở lại" if ev.registration_open else "đóng"
    record_audit_log(
        db,
        current_user,
        action="Mở lại đăng ký sự kiện" if ev.registration_open else "Đóng đăng ký sự kiện",
        target=ev.title,
        detail=f"Trạng thái đăng ký hiện tại: {'Đang mở' if ev.registration_open else 'Đã đóng'}.",
    )
    db.commit()
    return MessageResponse(
        message=f"Đã {state_text} đăng ký cho '{ev.title}'.",
        data={"registration_open": bool(ev.registration_open)},
    )


@router.delete("/events/{event_id}", response_model=MessageResponse)
def delete_event(
    event_id: str,
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """
    Deletes an event from MySQL and cleans up all orphaned disk files (SEC-10, LOGIC-05).
    Synchronized with Admin deletion policy: blocks ongoing events and events with attendance/makeup data.
    """
    ev = _assert_event_access(db, event_id, current_user)
    _assert_event_mutable(ev, current_user)

    can_delete, block_reason = evaluate_admin_event_deletable(db, ev)
    if not can_delete:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=block_reason or "Không thể xóa sự kiện đang diễn ra hoặc đã có dữ liệu điểm danh.",
        )

    title = ev.title
    banner_url = ev.banner_url

    db.query(AttendanceChallenge).filter(AttendanceChallenge.event_id == ev.id).delete(synchronize_session=False)
    db.delete(ev)
    record_audit_log(
        db,
        current_user,
        action="Xóa sự kiện",
        target=title,
        detail=f"Đã xóa sự kiện mã {event_id} khỏi CSDL.",
    )
    db.commit()

    if banner_url:
        delete_uploaded_file(banner_url)

    return MessageResponse(message=f"Đã xóa sự kiện '{title}' thành công.")


@router.get("/events/{event_id}/kiosk-token", response_model=KioskTokenResponse)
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
    if not ev.kiosk_secret:
        ev.kiosk_secret = generate_kiosk_secret()
        db.commit()

    now = vn_now()
    cfg = get_runtime_config(db)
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
    ci_valid = phase_counts.get("CHECKIN", 0)
    mc_valid = phase_counts.get("MIDCHECK", 0)
    co_valid = phase_counts.get("CHECKOUT", 0)
    pending_cnt = int(
        db.query(func.count(Attendance.id))
        .filter(Attendance.event_id == ev.id, Attendance.validation_status == "PENDING_REVIEW")
        .scalar()
        or 0
    )

    return KioskTokenResponse(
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
        checkin_valid_count=ci_valid,
        midcheck_valid_count=mc_valid,
        checkout_valid_count=co_valid,
        pending_review_count=pending_cnt,
        server_time=now,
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
        )
        db.commit()
        return MessageResponse(
            message=f"Đã đóng phiên điểm danh thủ công cho '{ev.title}'.",
            data={"manual_phase": None, "manual_phase_expires_at": None},
        )

    if not payload.phase:
        raise HTTPException(status_code=400, detail="Vui lòng chọn lượt điểm danh (CHECKIN, MIDCHECK hoặc CHECKOUT).")

    expires_at = now + timedelta(minutes=int(payload.duration_minutes))
    ev.manual_phase = payload.phase
    ev.manual_phase_expires_at = expires_at
    if payload.phase == "MIDCHECK":
        ev.midcheck_enabled = True

    phase_vn = (
        "Check-in"
        if payload.phase == "CHECKIN"
        else ("Giữa giờ" if payload.phase == "MIDCHECK" else "Check-out")
    )
    record_audit_log(
        db,
        current_user,
        action=f"Mở nhanh phiên {phase_vn}",
        target=ev.title,
        detail=f"Mở phiên {payload.phase} trong {payload.duration_minutes} phút (đến {expires_at.strftime('%H:%M:%S')}).",
    )
    db.commit()
    return MessageResponse(
        message=f"Đã mở phiên {phase_vn} cho '{ev.title}' trong {payload.duration_minutes} phút.",
        data={
            "manual_phase": ev.manual_phase,
            "manual_phase_expires_at": ev.manual_phase_expires_at.isoformat(),
        },
    )


@router.get("/events/{event_id}/registrants")
def get_event_registrants(
    event_id: str,
    search: Optional[str] = Query(None),
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Returns real registered students for an event enriched with live attendance & makeup status."""
    ev = _assert_event_access(db, event_id, current_user)
    query = (
        db.query(EventRegistration)
        .filter(
            EventRegistration.event_id == ev.id,
            EventRegistration.status == "registered",
        )
        .join(User, EventRegistration.user_id == User.id)
    )
    if search:
        s = f"%{search}%"
        query = query.filter((User.student_code.ilike(s)) | (User.full_name.ilike(s)) | (User.class_name.ilike(s)))

    regs = query.order_by(EventRegistration.registered_at.desc()).all()
    att_rows = db.query(Attendance).filter(Attendance.event_id == ev.id).all()
    makeup_rows = db.query(MakeupRequest).filter(MakeupRequest.event_id == ev.id).all()

    att_by_user = {}
    for a in att_rows:
        att_by_user.setdefault(a.user_id, []).append(a)
    makeup_by_user = {}
    for m in makeup_rows:
        makeup_by_user.setdefault(m.user_id, []).append(m)

    eff_status = compute_effective_status(ev, vn_now())
    results = []
    for r in regs:
        u = r.user
        u_atts = att_by_user.get(u.id, [])
        u_makeups = makeup_by_user.get(u.id, [])
        # LOGIC-02 / R2-DEC-04: Strictly require BOTH valid CHECKIN and valid CHECKOUT (plus MIDCHECK if enabled)
        has_valid_ci = any(a.is_valid and a.check_type == "CHECKIN" for a in u_atts)
        has_valid_mc = (not bool(ev.midcheck_enabled)) or any(a.is_valid and a.check_type == "MIDCHECK" for a in u_atts)
        has_valid_co = any(a.is_valid and a.check_type == "CHECKOUT" for a in u_atts)
        has_full_valid = has_valid_ci and has_valid_mc and has_valid_co
        has_partial_valid = has_valid_ci or has_valid_co or any(a.is_valid and a.check_type == "MIDCHECK" for a in u_atts)
        has_pending = any(a.validation_status == "PENDING_REVIEW" for a in u_atts) or any(
            m.status == "PENDING_REVIEW" for m in u_makeups
        )

        if has_full_valid:
            att_status = "ATTENDED"
            drl_label = f"+{ev.drl_points} ĐRL"
        elif has_pending:
            att_status = "PENDING"
            drl_label = "Chờ duyệt"
        elif eff_status == "ended":
            att_status = "ABSENT"
            drl_label = "0 ĐRL (Thiếu lượt)" if has_partial_valid else "0 ĐRL"
        else:
            att_status = "REGISTERED"
            drl_label = (
                f"Đã xong 1/2 lượt (+{ev.drl_points} ĐRL dự kiến)"
                if has_partial_valid
                else f"+{ev.drl_points} ĐRL (Dự kiến)"
            )

        results.append(
            {
                "registration_id": r.id,
                "student_id": u.student_code or u.username,
                "full_name": u.full_name,
                "email": u.email,
                "class_name": u.class_name or "—",
                "cohort": u.cohort or "",
                "faculty": u.faculty or "",
                "registered_at": r.registered_at,
                "status": att_status,
                "drl_label": drl_label,
            }
        )
    return results


@router.get("/attendance", response_model=List[AttendanceLogResponse])
def get_attendance_monitor(
    event_id: Optional[str] = Query(None),
    status_filter: Optional[str] = Query(None),
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Returns real-time attendance logs scoped to the BTC organizer's events (or all for Admin)."""
    owned_ids = [ev.id for ev in _owned_events_query(db, current_user).all()]
    if not owned_ids:
        return []

    query = db.query(Attendance).filter(Attendance.event_id.in_(owned_ids))
    if event_id:
        if current_user.role == "btc" and event_id not in owned_ids:
            raise HTTPException(status_code=403, detail="Bạn không có quyền xem điểm danh sự kiện này.")
        query = query.filter(Attendance.event_id == event_id)
    if status_filter:
        query = query.filter(Attendance.validation_status == status_filter)

    logs = query.order_by(Attendance.checked_at.desc()).all()
    results = []
    for l in logs:
        ev = l.event
        u = l.user
        ref_url = u.face_profile.image_url if (u and u.face_profile) else None
        results.append(
            AttendanceLogResponse(
                id=l.id,
                event_id=l.event_id,
                event_title=ev.title if ev else l.event_id,
                location_name=ev.location_name if ev else "",
                event_start_time=ev.start_time if ev else l.checked_at,
                drl_points=ev.drl_points if ev else 5,
                radius_meters=ev.radius_meters if ev else 50,
                student_code=(u.student_code or u.username) if u else None,
                student_name=u.full_name if u else None,
                class_name=u.class_name if u else "—",
                check_type=l.check_type,
                checked_at=l.checked_at,
                distance_meters=float(l.distance_meters),
                gps_accuracy=float(l.gps_accuracy) if l.gps_accuracy is not None else None,
                gps_valid=bool(l.gps_valid),
                face_match_percent=float(l.face_match_percent),
                face_valid=bool(l.face_valid),
                liveness_passed=bool(l.liveness_passed),
                liveness_score=float(l.liveness_score) if l.liveness_score is not None else None,
                liveness_challenge=l.liveness_challenge,
                verification_mode=l.verification_mode or "gps_only",
                attempt_count=int(l.attempt_count or 1),
                reference_face_url=ref_url,
                captured_image_url=l.captured_image_url,
                frame2_image_url=l.frame2_image_url,
                is_valid=bool(l.is_valid),
                validation_status=l.validation_status,
                note=l.note,
            )
        )
    return results


@router.post("/attendance/{attendance_id}/approve", response_model=MessageResponse)
def approve_attendance(
    attendance_id: int,
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Manually approves an exception attendance record."""
    att = db.query(Attendance).filter(Attendance.id == attendance_id).first()
    if not att:
        raise HTTPException(status_code=404, detail="Không tìm thấy bản ghi điểm danh.")
    ev = _assert_event_access(db, att.event_id, current_user)
    _assert_event_mutable(ev, current_user)
    if att.validation_status not in ("PENDING_REVIEW", "INVALID"):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Bản ghi điểm danh này đã được xử lý trước đó.",
        )

    now = vn_now()
    att.is_valid = True
    att.validation_status = "MANUAL_APPROVED"
    att.reviewer_id = current_user.id
    att.reviewed_at = now
    att.note = f"Đã phê duyệt thủ công bởi {current_user.full_name}"

    student_label = att.user.full_name if att.user else att.user_id
    record_audit_log(
        db,
        current_user,
        action="Phê duyệt điểm danh ngoại lệ",
        target=f"{att.user.student_code if att.user else att.user_id} — {att.event.title if att.event else att.event_id}",
        detail=f"Duyệt lượt {att.check_type} cho {student_label}.",
    )
    db.add(
        Notification(
            user_id=att.user_id,
            target_role="student",
            title="Điểm danh đã được phê duyệt",
            content=f"Lượt {att.check_type} tại \"{att.event.title if att.event else att.event_id}\" đã được duyệt hợp lệ.",
            type="success",
            link="/student/history",
            created_at=now,
        )
    )
    db.commit()
    return MessageResponse(message=f"Đã phê duyệt lượt điểm danh của {student_label} thành HỢP LỆ.")


@router.post("/attendance/{attendance_id}/reject", response_model=MessageResponse)
def reject_attendance(
    attendance_id: int,
    reason: str = Query("Không đủ bằng chứng có mặt tại sự kiện"),
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Rejects an exception attendance record."""
    att = db.query(Attendance).filter(Attendance.id == attendance_id).first()
    if not att:
        raise HTTPException(status_code=404, detail="Không tìm thấy bản ghi điểm danh.")
    ev = _assert_event_access(db, att.event_id, current_user)
    _assert_event_mutable(ev, current_user)
    if att.validation_status not in ("PENDING_REVIEW", "INVALID"):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Bản ghi điểm danh này đã được xử lý trước đó.",
        )

    now = vn_now()
    att.is_valid = False
    att.validation_status = "REJECTED"
    att.reviewer_id = current_user.id
    att.reviewed_at = now
    att.note = f"Từ chối bởi {current_user.full_name}: {reason}"

    student_label = att.user.full_name if att.user else att.user_id
    record_audit_log(
        db,
        current_user,
        action="Từ chối điểm danh ngoại lệ",
        target=f"{att.user.student_code if att.user else att.user_id} — {att.event.title if att.event else att.event_id}",
        detail=reason,
    )
    db.add(
        Notification(
            user_id=att.user_id,
            target_role="student",
            title="Điểm danh không được phê duyệt",
            content=f"Lượt {att.check_type} tại \"{att.event.title if att.event else att.event_id}\" bị từ chối: {reason}",
            type="danger",
            link="/student/history",
            created_at=now,
        )
    )
    db.commit()
    return MessageResponse(message=f"Đã từ chối lượt điểm danh của {student_label}.")


@router.get("/makeup", response_model=List[MakeupResponse])
def get_btc_makeup_requests(
    event_id: Optional[str] = Query(None),
    status_filter: Optional[str] = Query(None),
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Lists student makeup requests for BTC events (or all for Admin)."""
    owned_ids = [ev.id for ev in _owned_events_query(db, current_user).all()]
    if not owned_ids:
        return []

    query = db.query(MakeupRequest).filter(MakeupRequest.event_id.in_(owned_ids))
    if event_id:
        if current_user.role == "btc" and event_id not in owned_ids:
            raise HTTPException(status_code=403, detail="Bạn không có quyền xem đơn điểm danh bù của sự kiện này.")
        query = query.filter(MakeupRequest.event_id == event_id)
    if status_filter:
        query = query.filter(MakeupRequest.status == status_filter)

    rows = query.order_by(MakeupRequest.submitted_at.desc()).all()
    return [
        MakeupResponse(
            id=r.id,
            event_id=r.event_id,
            event_title=r.event.title if r.event else r.event_id,
            location_name=r.event.location_name if r.event else "",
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
        for r in rows
    ]


@router.post("/makeup/{makeup_id}/review", response_model=MessageResponse)
def review_makeup_request(
    makeup_id: int,
    payload: MakeupReviewAction,
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Reviews (Approves / Rejects) a student's makeup attendance request."""
    makeup = db.query(MakeupRequest).filter(MakeupRequest.id == makeup_id).first()
    if not makeup:
        raise HTTPException(status_code=404, detail="Không tìm thấy đơn xin điểm danh bù.")
    ev = _assert_event_access(db, makeup.event_id, current_user)
    _assert_event_mutable(ev, current_user)
    if makeup.status != "PENDING_REVIEW":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Đơn xin điểm danh bù này đã được xử lý trước đó.",
        )

    now = vn_now()
    makeup.status = payload.status
    makeup.reviewer_id = current_user.id
    makeup.reviewed_at = now
    makeup.review_note = payload.review_note

    if payload.status == "APPROVED":
        phases = ["CHECKIN", "CHECKOUT"] if makeup.check_type == "BOTH" else [makeup.check_type]
        for ph in phases:
            existing_att = (
                db.query(Attendance)
                .filter(
                    Attendance.event_id == makeup.event_id,
                    Attendance.user_id == makeup.user_id,
                    Attendance.check_type == ph,
                )
                .first()
            )
            if existing_att:
                existing_att.is_valid = True
                existing_att.validation_status = "MANUAL_APPROVED"
                existing_att.note = "Duyệt bù qua đơn giải trình"
                existing_att.reviewer_id = current_user.id
                existing_att.reviewed_at = now
            else:
                event_lat = makeup.event.latitude if makeup.event else 20.980833
                event_lng = makeup.event.longitude if makeup.event else 105.795833
                db.add(
                    Attendance(
                        event_id=makeup.event_id,
                        user_id=makeup.user_id,
                        check_type=ph,
                        checked_at=now,
                        user_latitude=event_lat,
                        user_longitude=event_lng,
                        distance_meters=0.0,
                        gps_valid=True,
                        face_match_percent=95.0,
                        face_distance=0.2,
                        face_valid=True,
                        is_valid=True,
                        validation_status="MANUAL_APPROVED",
                        note="Duyệt bù qua đơn giải trình",
                        reviewer_id=current_user.id,
                        reviewed_at=now,
                    )
                )

    verdict = "PHÊ DUYỆT" if payload.status == "APPROVED" else "TỪ CHỐI"
    record_audit_log(
        db,
        current_user,
        action=f"{verdict.capitalize()} đơn điểm danh bù",
        target=f"{makeup.user.student_code if makeup.user else makeup.user_id} — {makeup.event.title if makeup.event else makeup.event_id}",
        detail=payload.review_note or "",
    )
    db.add(
        Notification(
            user_id=makeup.user_id,
            target_role="student",
            title=f"Đơn điểm danh bù đã bị từ chối" if payload.status == "REJECTED" else "Đơn điểm danh bù đã được duyệt",
            content=f"Đơn bổ sung {makeup.check_type} cho \"{makeup.event.title if makeup.event else makeup.event_id}\": {(payload.review_note or verdict).strip().rstrip('.')}.",
            type="success" if payload.status == "APPROVED" else "danger",
            link="/student/makeup",
            created_at=now,
        )
    )
    db.commit()
    return MessageResponse(message=f"Đã {verdict} yêu cầu điểm danh bù thành công.")
