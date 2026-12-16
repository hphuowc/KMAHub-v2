"""
KMA Hub — BTC Dashboard & Events CRUD / Bulk Actions Sub-Router
File: backend/app/routers/btc_modules/events.py
"""

from datetime import datetime, timedelta
import time
import uuid
from typing import List, Optional

from fastapi import APIRouter, Depends, File, HTTPException, Query, UploadFile, status
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ...core.database import get_db
from ...core.dependencies import require_role
from ...core.time_utils import to_vn_naive, vn_now
from ...models.models import (
    Attendance,
    Event,
    EventAgenda,
    EventRegistration,
    MakeupRequest,
    Notification,
    User,
)
from ...schemas.schemas import (
    BtcEventsBulkActionRequest,
    BulkActionResponse,
    BulkActionSkippedItem,
    EventCreateRequest,
    EventResponse,
    EventUpdateRequest,
    MessageResponse,
)
from ...services.event_helpers import (
    LOCKED_AFTER_ACTIVITY_FIELDS,
    LOCKED_DURING_LIVE_WINDOW_FIELDS,
    compute_effective_status,
    count_active_registrations,
    format_overlap_time_range,
    perform_event_deletion,
    safe_delete_event_banner,
    serialize_event,
    serialize_events_batch,
)
from ...services.kiosk_qr import generate_kiosk_secret
from ...services.system_config_service import get_runtime_config, record_audit_log
from ...services.uploads import save_uploaded_image
from .common import (
    _EVENT_CREATE_LIMITER,
    _assert_banner_ownership,
    _assert_event_access,
    _assert_event_mutable,
    _enforce_banner_upload_rate_limit,
    _lock_owned_event_for_update,
    _owned_events_query,
    _validate_event_invariants,
)

router = APIRouter()

_NON_NULLABLE_EVENT_UPDATE_FIELDS = (
    "title",
    "category_id",
    "start_time",
    "end_time",
    "registration_deadline",
    "drl_points",
    "max_seats",
    "location_name",
    "latitude",
    "longitude",
    "radius_meters",
    "status",
    "attendance_mode",
    "midcheck_enabled",
    "registration_open",
)

_LOCKED_AFTER_ACTIVITY_FIELDS = LOCKED_AFTER_ACTIVITY_FIELDS

_LOCKED_DURING_LIVE_WINDOW_FIELDS = LOCKED_DURING_LIVE_WINDOW_FIELDS


@router.get("/dashboard")
def get_btc_dashboard(
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Returns real KPI metrics and event list scoped to the BTC organizer (or all for Admin)."""
    events = _owned_events_query(db, current_user).order_by(Event.start_time.desc()).all()
    serialized = serialize_events_batch(db, events, include_agendas=False, include_delete_meta=True)
    event_ids = [ev.id for ev in events]

    ongoing_count = sum(1 for e in serialized if e.status == "ongoing" and e.moderation_status != "locked")
    upcoming_count = sum(1 for e in serialized if e.status == "upcoming" and e.moderation_status != "locked")
    total_registrants = sum(
        e.current_seats
        for e in serialized
        if e.moderation_status != "locked" and e.status != "cancelled"
    )
    valid_attendances = sum(
        e.attended_count
        for e in serialized
        if e.moderation_status != "locked" and e.status != "cancelled"
    )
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
    """Safely uploads an event cover banner to backend/uploads/banners/ (rate-limited)."""
    _enforce_banner_upload_rate_limit(current_user.id)
    url, orig_name = await save_uploaded_image(banner, "banners")
    return {"url": url, "file_name": orig_name}


@router.post("/events", response_model=MessageResponse)
def create_event(
    payload: EventCreateRequest,
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Creates and publishes a new event immediately (moderation_status='approved')."""
    _EVENT_CREATE_LIMITER.consume(
        current_user.id,
        "Bạn tạo sự kiện quá nhanh liên tiếp (tối đa 15 sự kiện / 10 phút). Vui lòng thử lại sau.",
    )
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
    _assert_banner_ownership(db, payload.banner_url, current_user)

    event_id = (payload.id or f"kma_{int(time.time())}_{uuid.uuid4().hex[:4]}").strip()
    if db.query(Event).filter(Event.id == event_id).first():
        raise HTTPException(status_code=400, detail="Mã sự kiện đã tồn tại.")

    now = vn_now()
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
            now,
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
        detail=f"Mã: {event.id} | Địa điểm: {event.location_name} | +{event.drl_points} ĐRL",
        event_id=event.id,
    )
    if event.end_time > now:
        db.add(
            Notification(
                user_id=None,
                event_id=event.id,
                target_role="student",
                title="Sự kiện mới mở đăng ký",
                content=f"{current_user.full_name} vừa mở đăng ký \"{event.title}\" (+{event.drl_points} ĐRL).",
                type="accent",
                link=f"/student/events/{event.id}",
                created_at=now,
            )
        )
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Mã sự kiện đã tồn tại hoặc xung đột dữ liệu.",
        )
    return MessageResponse(
        message=f"Đã xuất bản sự kiện '{event.title}' thành công.",
        data={"event_id": event.id},
    )


@router.post("/events/{event_id}/duplicate", response_model=MessageResponse)
def duplicate_event(
    event_id: str,
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Duplicates an existing event (including agendas) into a fresh upcoming time slot."""
    _EVENT_CREATE_LIMITER.consume(
        current_user.id,
        "Bạn tạo sự kiện quá nhanh liên tiếp (tối đa 15 sự kiện / 10 phút). Vui lòng thử lại sau.",
    )
    ev = _assert_event_access(db, event_id, current_user)
    _assert_event_mutable(ev, current_user)

    now = vn_now()
    raw_duration = (ev.end_time - ev.start_time) if (ev.end_time and ev.start_time) else timedelta(hours=2)
    duration = raw_duration if raw_duration >= timedelta(minutes=30) else timedelta(minutes=30)
    raw_lead = (
        (ev.start_time - ev.registration_deadline)
        if (ev.start_time and ev.registration_deadline)
        else timedelta(hours=1)
    )
    deadline_lead = raw_lead if raw_lead >= timedelta(0) else timedelta(0)

    if ev.start_time > now + timedelta(hours=2):
        new_start = ev.start_time + timedelta(days=7)
    else:
        tomorrow = now.date() + timedelta(days=1)
        new_start = datetime(
            tomorrow.year,
            tomorrow.month,
            tomorrow.day,
            ev.start_time.hour,
            ev.start_time.minute,
        )
    new_end = new_start + duration
    new_deadline = new_start - deadline_lead
    if new_deadline < now:
        new_deadline = min(new_start, max(now + timedelta(hours=1), new_start - timedelta(hours=1)))

    _validate_event_invariants(
        db=db,
        category_id=ev.category_id,
        location_id=ev.location_id,
        start_dt=new_start,
        end_dt=new_end,
        deadline_dt=new_deadline,
        drl_points=ev.drl_points,
    )

    new_event_id = f"kma_{int(time.time())}_{uuid.uuid4().hex[:6]}"
    while db.query(Event.id).filter(Event.id == new_event_id).first() is not None:
        new_event_id = f"kma_{int(time.time())}_{uuid.uuid4().hex[:6]}"

    new_title = f"[Bản sao] {ev.title}"[:250]
    new_ev = Event(
        id=new_event_id,
        title=new_title,
        category_id=ev.category_id,
        organizer_id=ev.organizer_id or current_user.id,
        organizer_name=ev.organizer_name or current_user.full_name,
        target_audience=ev.target_audience,
        location_id=ev.location_id,
        location_name=ev.location_name,
        latitude=ev.latitude,
        longitude=ev.longitude,
        radius_meters=ev.radius_meters,
        start_time=new_start,
        end_time=new_end,
        registration_deadline=new_deadline,
        drl_points=ev.drl_points,
        max_seats=ev.max_seats,
        current_seats=0,
        description=ev.description,
        banner_url=ev.banner_url,
        status="upcoming",
        moderation_status="approved",
        registration_open=True,
        attendance_mode=ev.attendance_mode or "kiosk_qr",
        kiosk_secret=generate_kiosk_secret(),
        midcheck_enabled=bool(ev.midcheck_enabled),
    )
    db.add(new_ev)
    db.flush()

    source_agendas = (
        db.query(EventAgenda)
        .filter(EventAgenda.event_id == ev.id)
        .order_by(EventAgenda.order_index.asc(), EventAgenda.id.asc())
        .all()
    )
    for ag in source_agendas:
        db.add(
            EventAgenda(
                event_id=new_ev.id,
                time_slot=ag.time_slot,
                title=ag.title,
                description=ag.description,
                order_index=ag.order_index,
            )
        )

    record_audit_log(
        db,
        current_user,
        action="Nhân bản sự kiện",
        target=new_ev.title,
        detail=f"Nhân bản từ sự kiện {ev.id} sang {new_ev.id} | Lịch mới: {new_start.strftime('%d/%m/%Y %H:%M')}",
        event_id=new_ev.id,
    )
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Không thể nhân bản sự kiện do xung đột dữ liệu.",
        )

    return MessageResponse(
        message=f"Đã nhân bản sự kiện '{new_ev.title}' thành công.",
        data={"event_id": new_ev.id},
    )


@router.put("/events/{event_id}", response_model=EventResponse)
def update_event(
    event_id: str,
    payload: EventUpdateRequest,
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Updates an existing event and its agenda items in MySQL."""
    # Non-locking ownership pre-check + FOR UPDATE row lock (CLN-03)
    ev = _lock_owned_event_for_update(db, event_id, current_user)
    _assert_event_mutable(ev, current_user)
    update_data = payload.model_dump(exclude_unset=True)
    agendas_payload = update_data.pop("agendas", None)

    # SEC-M04: Reject explicit None on non-nullable fields
    for req_field in _NON_NULLABLE_EVENT_UPDATE_FIELDS:
        if req_field in update_data and update_data[req_field] is None:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Trường '{req_field}' không được phép để trống (null).",
            )

    for dt_field in ("start_time", "end_time", "registration_deadline"):
        if dt_field in update_data and update_data[dt_field] is not None:
            update_data[dt_field] = to_vn_naive(update_data[dt_field])

    now = vn_now()
    eff_status = compute_effective_status(ev, now)

    # AC-09: Disallow setting status="ended" via PUT before event end_time
    next_end_check = update_data.get("end_time", ev.end_time)
    if update_data.get("status") == "ended" and next_end_check and now < next_end_check:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Không thể đặt trạng thái 'đã kết thúc' trước thời gian kết thúc của sự kiện.",
        )

    # Acquire live seat count with shared lock BEFORE Attendance/MakeupRequest FOR UPDATE
    # to strictly uphold global lock order: Event -> EventRegistration -> Attendance -> MakeupRequest
    live_seats = count_active_registrations(db, ev.id, for_update=True)

    # SEC-M04 & AC-09: Block modifying core event/attendance/DRL parameters when ended/cancelled,
    # when activity exists (locking reads under FOR UPDATE), or inside the live check-in/ongoing window.
    if current_user.role == "btc":
        has_activity = (
            db.query(Attendance.id).filter(Attendance.event_id == ev.id).with_for_update().first() is not None
            or db.query(MakeupRequest.id).filter(MakeupRequest.event_id == ev.id).with_for_update().first() is not None
        )
        if eff_status in ("ended", "cancelled") or has_activity:
            for locked_field in _LOCKED_AFTER_ACTIVITY_FIELDS:
                if locked_field not in update_data:
                    continue
                new_val = update_data[locked_field]
                cur_val = getattr(ev, locked_field)
                if locked_field in ("latitude", "longitude"):
                    changed = abs(float(new_val) - float(cur_val)) > 1e-7
                elif locked_field == "midcheck_enabled":
                    changed = bool(new_val) != bool(cur_val)
                elif locked_field in ("title", "location_name"):
                    changed = (new_val or "").strip() != (cur_val or "").strip()
                elif locked_field == "status":
                    changed = new_val != eff_status
                else:
                    changed = new_val != cur_val
                if changed:
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail="Không thể thay đổi thông tin lõi, thông số điểm danh/ĐRL hoặc thời gian khi sự kiện đã kết thúc hoặc đã phát sinh điểm danh.",
                    )
        else:
            cfg_live = get_runtime_config(db)
            checkin_open = (
                ev.start_time - timedelta(minutes=int(cfg_live["checkin_window_before"]))
                if ev.start_time is not None
                else None
            )
            in_live_window = eff_status == "ongoing" or (checkin_open is not None and now >= checkin_open)
            if in_live_window:
                for locked_field in _LOCKED_DURING_LIVE_WINDOW_FIELDS:
                    if locked_field not in update_data:
                        continue
                    new_val = update_data[locked_field]
                    cur_val = getattr(ev, locked_field)
                    changed = (
                        bool(new_val) != bool(cur_val)
                        if locked_field == "midcheck_enabled"
                        else new_val != cur_val
                    )
                    if changed:
                        raise HTTPException(
                            status_code=status.HTTP_400_BAD_REQUEST,
                            detail="Không thể thay đổi thời gian, điểm ĐRL, chế độ điểm danh hoặc giữa giờ khi sự kiện đang diễn ra hoặc đã vào khung Check-in.",
                        )

    if "banner_url" in update_data:
        _assert_banner_ownership(db, update_data["banner_url"], current_user, exclude_event_id=ev.id)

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
        require_active_category=(next_cat_id != ev.category_id),
        require_active_location=(next_loc_id != ev.location_id),
        validate_drl_range=(next_cat_id != ev.category_id or next_drl != ev.drl_points),
    )

    # F-09: Block re-opening registration via PUT on ended, cancelled, or past-deadline events
    if update_data.get("registration_open") is True:
        next_status = update_data.get("status", ev.status)
        next_eff_status = (
            "cancelled"
            if next_status == "cancelled"
            else compute_effective_status(
                Event(start_time=next_start, end_time=next_end, status=next_status),
                now,
            )
        )
        if next_eff_status in ("ended", "cancelled"):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Không thể mở lại đăng ký cho sự kiện đã kết thúc hoặc đã hủy.",
            )
        if next_deadline and now > next_deadline:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Không thể mở lại đăng ký khi đã quá hạn đăng ký của sự kiện.",
            )

    if next_max_seats < live_seats:
        raise HTTPException(
            status_code=400,
            detail=f"Số chỗ tối đa ({next_max_seats}) không thể nhỏ hơn số sinh viên đã đăng ký ({live_seats}).",
        )

    old_status = ev.status
    old_banner_url = ev.banner_url
    old_start_time = ev.start_time
    old_end_time = ev.end_time
    for field, val in update_data.items():
        setattr(ev, field, val)

    # Clear active MIDCHECK manual phase if midcheck_enabled was turned off
    if not bool(ev.midcheck_enabled) and ev.manual_phase == "MIDCHECK":
        ev.manual_phase = None
        ev.manual_phase_expires_at = None

    # Clean up live flags and notify registered students on transition to cancelled
    if old_status != "cancelled" and ev.status == "cancelled":
        ev.registration_open = False
        ev.manual_phase = None
        ev.manual_phase_expires_at = None
        registered_user_ids = [
            row[0]
            for row in db.query(EventRegistration.user_id)
            .filter(
                EventRegistration.event_id == ev.id,
                EventRegistration.status == "registered",
            )
            .distinct()
            .all()
        ]
        for stu_uid in registered_user_ids:
            db.add(
                Notification(
                    user_id=stu_uid,
                    event_id=ev.id,
                    target_role="student",
                    title="Sự kiện đã bị hủy",
                    content=f"Sự kiện \"{ev.title}\" đã bị hủy bởi Ban Tổ Chức.",
                    type="danger",
                    link=f"/student/events/{ev.id}",
                    created_at=now,
                )
            )

    # Recompute event status cleanly when schedule changes on an editable non-cancelled event,
    # keeping DB status as 'ongoing' throughout [start_time, checkout_close] so Kiosk QR is never blocked
    # even when Admin extends a previously DB-'ended' event into (end_time, checkout_close].
    if ("start_time" in update_data or "end_time" in update_data) and ev.status != "cancelled":
        cfg = get_runtime_config(db)
        ref_now = vn_now()
        checkout_close = ev.end_time + timedelta(minutes=int(cfg["checkout_window_after"]))
        if ref_now < ev.start_time:
            ev.status = "upcoming"
        elif ref_now <= checkout_close:
            ev.status = "ongoing"
        else:
            ev.status = "ended"

    schedule_changed = (ev.start_time != old_start_time) or (ev.end_time != old_end_time)
    if (
        schedule_changed
        and ev.status != "cancelled"
        and ev.moderation_status != "locked"
        and ev.start_time is not None
        and ev.end_time is not None
    ):
        rescheduled_user_ids = [
            row[0]
            for row in db.query(EventRegistration.user_id)
            .filter(
                EventRegistration.event_id == ev.id,
                EventRegistration.status == "registered",
            )
            .distinct()
            .all()
        ]
        if rescheduled_user_ids:
            conflict_rows = (
                db.query(EventRegistration.user_id, Event.title, Event.start_time, Event.id)
                .join(Event, Event.id == EventRegistration.event_id)
                .filter(
                    EventRegistration.user_id.in_(rescheduled_user_ids),
                    EventRegistration.status == "registered",
                    Event.id != ev.id,
                    Event.status != "cancelled",
                    Event.moderation_status != "locked",
                    Event.start_time < ev.end_time,
                    Event.end_time > ev.start_time,
                )
                .order_by(Event.start_time.asc(), Event.id.asc())
                .all()
            )
            first_conflict_title_by_user: dict[str, str] = {}
            for stu_uid, other_title, _, _ in conflict_rows:
                if stu_uid not in first_conflict_title_by_user:
                    first_conflict_title_by_user[stu_uid] = other_title

            new_range_str = format_overlap_time_range(ev)
            for stu_uid, other_title in first_conflict_title_by_user.items():
                db.add(
                    Notification(
                        user_id=stu_uid,
                        event_id=ev.id,
                        target_role="student",
                        title="Cảnh báo trùng lịch sự kiện sau khi đổi giờ",
                        content=(
                            f'Sự kiện "{ev.title}" vừa đổi lịch sang {new_range_str}, '
                            f'bị trùng khung giờ với sự kiện "{other_title}" bạn đã đăng ký. '
                            "Hệ thống chỉ ghi nhận điểm danh & ĐRL cho tối đa 1 sự kiện trong khung giờ trùng — "
                            "vui lòng kiểm tra lại tại Sự kiện của tôi."
                        ),
                        type="warning",
                        link="/student/my-events",
                        created_at=now,
                    )
                )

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
        detail=f"Mã: {ev.id} | Địa điểm: {ev.location_name}",
        event_id=ev.id,
    )
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Dữ liệu cập nhật sự kiện bị xung đột ràng buộc. Vui lòng thử lại.",
        )
    db.refresh(ev)
    if "banner_url" in update_data and old_banner_url and old_banner_url != ev.banner_url:
        safe_delete_event_banner(db, old_banner_url)
    return serialize_event(db, ev)


@router.patch("/events/{event_id}/registration-toggle", response_model=MessageResponse)
def toggle_event_registration(
    event_id: str,
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Toggles `registration_open` flag for an event in MySQL (blocks ended/cancelled/past-deadline)."""
    ev = _assert_event_access(db, event_id, current_user)
    _assert_event_mutable(ev, current_user)
    now = vn_now()
    eff_status = compute_effective_status(ev, now)
    if eff_status in ("ended", "cancelled"):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Sự kiện đã kết thúc hoặc đã bị hủy, không thể thay đổi trạng thái đăng ký.",
        )
    if ev.moderation_status == "locked":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Sự kiện đang bị Quản trị viên tạm khóa, không thể thay đổi trạng thái đăng ký.",
        )
    if not bool(ev.registration_open) and ev.registration_deadline and now > ev.registration_deadline:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Đã quá hạn đăng ký sự kiện, không thể mở lại đăng ký.",
        )
    ev.registration_open = not bool(ev.registration_open)
    state_text = "mở lại" if ev.registration_open else "đóng"
    record_audit_log(
        db,
        current_user,
        action="Mở lại đăng ký sự kiện" if ev.registration_open else "Đóng đăng ký sự kiện",
        target=ev.title,
        detail=f"Trạng thái đăng ký hiện tại: {'Đang mở' if ev.registration_open else 'Đã đóng'}.",
        event_id=ev.id,
    )
    db.commit()
    return MessageResponse(
        message=f"Đã {state_text} đăng ký cho '{ev.title}'.",
        data={"registration_open": bool(ev.registration_open)},
    )


@router.post("/events/bulk-action", response_model=BulkActionResponse)
def bulk_action_btc_events(
    payload: BtcEventsBulkActionRequest,
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Performs bulk delete / open_reg / close_reg on BTC-owned events (max 500 IDs)."""
    unique_ids = sorted(set(payload.event_ids))
    succeeded_ids: List[str] = []
    skipped: List[BulkActionSkippedItem] = []
    banners_to_cleanup: List[str] = []
    now = vn_now()

    for eid in unique_ids:
        # LOW-01 / MED-01: Verify existence & ownership BEFORE acquiring FOR UPDATE or reading event title
        meta = db.query(Event.id, Event.organizer_id).filter(Event.id == eid).first()
        if not meta or (current_user.role == "btc" and meta.organizer_id != current_user.id):
            skipped.append(
                BulkActionSkippedItem(
                    id=eid,
                    label=str(eid),
                    reason="Không tìm thấy sự kiện hoặc bạn không có quyền thao tác.",
                )
            )
            continue

        ev = db.query(Event).filter(Event.id == eid).with_for_update().first()
        if not ev or (current_user.role == "btc" and ev.organizer_id != current_user.id):
            skipped.append(
                BulkActionSkippedItem(
                    id=eid,
                    label=str(eid),
                    reason="Không tìm thấy sự kiện hoặc bạn không có quyền thao tác.",
                )
            )
            continue

        if current_user.role == "btc" and ev.moderation_status == "locked":
            skipped.append(
                BulkActionSkippedItem(
                    id=ev.id,
                    label=ev.title,
                    reason="Sự kiện đang bị Quản trị viên tạm khóa hậu kiểm.",
                )
            )
            continue

        if payload.action == "delete":
            try:
                res = perform_event_deletion(db, ev, current_user)
            except HTTPException as exc:
                skipped.append(
                    BulkActionSkippedItem(id=ev.id, label=ev.title, reason=str(exc.detail))
                )
                continue
            if res.get("banner_url"):
                banners_to_cleanup.append(res["banner_url"])
            succeeded_ids.append(ev.id)
        elif payload.action == "open_reg":
            eff_status = compute_effective_status(ev, now)
            if eff_status in ("ended", "cancelled"):
                skipped.append(
                    BulkActionSkippedItem(
                        id=ev.id,
                        label=ev.title,
                        reason="Sự kiện đã kết thúc hoặc đã bị hủy, không thể mở đăng ký.",
                    )
                )
                continue
            if ev.moderation_status == "locked":
                skipped.append(
                    BulkActionSkippedItem(
                        id=ev.id,
                        label=ev.title,
                        reason="Sự kiện đang bị Quản trị viên tạm khóa, không thể mở đăng ký.",
                    )
                )
                continue
            if ev.registration_deadline and now > ev.registration_deadline:
                skipped.append(
                    BulkActionSkippedItem(
                        id=ev.id,
                        label=ev.title,
                        reason="Đã quá hạn đăng ký sự kiện.",
                    )
                )
                continue
            if bool(ev.registration_open):
                skipped.append(
                    BulkActionSkippedItem(
                        id=ev.id,
                        label=ev.title,
                        reason="Sự kiện đang mở đăng ký sẵn.",
                    )
                )
                continue
            ev.registration_open = True
            succeeded_ids.append(ev.id)
        elif payload.action == "close_reg":
            eff_status = compute_effective_status(ev, now)
            if eff_status in ("ended", "cancelled"):
                skipped.append(
                    BulkActionSkippedItem(
                        id=ev.id,
                        label=ev.title,
                        reason="Sự kiện đã kết thúc hoặc đã bị hủy, không thể đóng đăng ký.",
                    )
                )
                continue
            if not bool(ev.registration_open):
                skipped.append(
                    BulkActionSkippedItem(
                        id=ev.id,
                        label=ev.title,
                        reason="Sự kiện đã đóng đăng ký trước đó.",
                    )
                )
                continue
            ev.registration_open = False
            succeeded_ids.append(ev.id)

    action_labels = {
        "delete": ("Xóa sự kiện hàng loạt", "xóa"),
        "open_reg": ("Mở đăng ký sự kiện hàng loạt", "mở đăng ký"),
        "close_reg": ("Đóng đăng ký sự kiện hàng loạt", "đóng đăng ký"),
    }
    audit_action, verb = action_labels[payload.action]
    if succeeded_ids:
        record_audit_log(
            db,
            current_user,
            action=audit_action,
            target=f"{len(succeeded_ids)} sự kiện",
            detail=f"Thành công: {len(succeeded_ids)} | Bỏ qua: {len(skipped)}",
            event_id=(succeeded_ids[0] if payload.action != "delete" and len(succeeded_ids) == 1 else None),
        )
    db.commit()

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


@router.delete("/events/{event_id}", response_model=MessageResponse)
def delete_event(
    event_id: str,
    reason: Optional[str] = Query(None, max_length=300),
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """
    Deletes an event from MySQL and cleans up all orphaned disk files (SEC-10, LOGIC-05).
    Synchronized 100% with Admin deletion policy via `perform_event_deletion`.
    """
    ev = _lock_owned_event_for_update(db, event_id, current_user)
    _assert_event_mutable(ev, current_user, allow_cancelled=True)

    result = perform_event_deletion(db, ev, current_user, reason=reason)
    db.commit()

    if result.get("banner_url"):
        safe_delete_event_banner(db, result["banner_url"])

    return MessageResponse(message=f"Đã xóa sự kiện '{result['title']}' thành công.")
