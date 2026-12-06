"""
KMA Hub — Ban Tổ Chức (BTC) Management API Router
File: backend/app/routers/btc.py
"""

from datetime import datetime, timedelta
import re
import time
import uuid
from typing import Any, Dict, List, Optional
from fastapi import APIRouter, Body, Depends, File, HTTPException, Query, UploadFile, status
from fastapi.responses import StreamingResponse
from sqlalchemy import extract, func, or_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, joinedload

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
    MakeupRequest,
    Notification,
    SystemConfig,
    User,
)
from ..schemas.schemas import (
    ActionReasonRequest,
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
    BulkActionResponse,
    BulkActionSkippedItem,
    BtcEventsBulkActionRequest,
    BtcAttendanceBulkReviewRequest,
    BtcMakeupBulkReviewRequest,
)
from ..services.event_helpers import (
    serialize_event,
    serialize_events_batch,
    compute_effective_status,
    count_active_registrations,
    evaluate_student_event_drl,
    perform_event_deletion,
    safe_delete_event_banner,
)
from ..services.excel_report_service import (
    build_drl_summary_workbook,
    build_events_report_workbook,
    build_event_registrants_workbook,
)
from ..services.kiosk_qr import (
    generate_kiosk_secret,
    compute_kiosk_slot,
    build_kiosk_qr_payload,
)
from ..services.rate_limiter import SlidingWindowLimiter
from ..services.time_engine import evaluate_attendance_window
from ..services.system_config_service import (
    derive_semester_label,
    describe_semester_schedule,
    escape_like,
    get_runtime_config,
    parse_semester_bounds,
    record_audit_log,
)
from ..services.uploads import save_uploaded_image

router = APIRouter(prefix="/btc", tags=["Ban Tổ Chức (BTC)"])

# SEC-L03, F-04 & F-09: Shared per-user sliding-window rate limiters
_BANNER_UPLOAD_LIMITER = SlidingWindowLimiter(window_seconds=300, max_requests=20, max_keys=2000)
_EVENT_CREATE_LIMITER = SlidingWindowLimiter(window_seconds=600, max_requests=15, max_keys=2000)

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

_LOCKED_AFTER_ACTIVITY_FIELDS = (
    "title",
    "category_id",
    "location_name",
    "registration_deadline",
    "drl_points",
    "start_time",
    "end_time",
    "midcheck_enabled",
    "attendance_mode",
    "latitude",
    "longitude",
    "radius_meters",
    "status",
)


def _enforce_banner_upload_rate_limit(user_id: str) -> None:
    _BANNER_UPLOAD_LIMITER.consume(
        user_id,
        "Bạn tải ảnh bìa quá nhiều lần liên tiếp (tối đa 20 lần / 5 phút). Vui lòng thử lại sau.",
    )


def _assert_banner_ownership(
    db: Session,
    banner_url: Optional[str],
    current_user: User,
    exclude_event_id: Optional[str] = None,
) -> None:
    """SEC-H03 / LOW-02: Reject referencing Admin's home_banner_url or another organizer's uploaded banner."""
    normalized_url = (banner_url or "").strip()
    if not normalized_url:
        return

    if current_user.role != "admin":
        home_banner_row = (
            db.query(SystemConfig.config_value)
            .filter(SystemConfig.config_key == "home_banner_url")
            .first()
        )
        home_banner_url = (home_banner_row[0] or "").strip() if home_banner_row else ""
        if home_banner_url and normalized_url == home_banner_url:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Không được sử dụng ảnh banner hệ thống của trang chủ.",
            )

    if not normalized_url.startswith("/uploads/banners/"):
        return

    q = db.query(Event.id).filter(
        Event.banner_url == normalized_url,
        Event.organizer_id != current_user.id,
    )
    if exclude_event_id:
        q = q.filter(Event.id != exclude_event_id)
    if q.first() is not None:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Không được sử dụng đường dẫn ảnh bìa thuộc sự kiện của đơn vị khác.",
        )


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


def _assert_event_mutable(ev: Event, current_user: User, *, allow_cancelled: bool = False) -> None:
    """SEC-10 & F-06: Prevents mutating an Admin-locked event (for BTC) or a cancelled event."""
    if current_user.role == "btc" and ev.moderation_status == "locked":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Sự kiện đang bị Quản trị viên tạm khóa kiểm duyệt, BTC không thể chỉnh sửa hoặc xóa.",
        )
    if not allow_cancelled and ev.status == "cancelled":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Sự kiện đã bị hủy, không thể tiếp tục chỉnh sửa hoặc duyệt bổ sung.",
        )


def _validate_event_invariants(
    db: Session,
    category_id: int,
    location_id: Optional[int],
    start_dt,
    end_dt,
    deadline_dt,
    drl_points: int,
    *,
    require_active_category: bool = True,
    require_active_location: bool = True,
) -> None:
    """LOGIC-04 & F-09: Enforces backend domain invariants cleanly with HTTP 400 instead of DB 500."""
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
    if require_active_category and not bool(cat.is_active):
        raise HTTPException(status_code=400, detail="Danh mục sự kiện này hiện đã bị vô hiệu hóa.")
    if drl_points < cat.min_drl or drl_points > cat.max_drl:
        raise HTTPException(
            status_code=400,
            detail=f"Điểm rèn luyện của danh mục '{cat.name}' phải nằm trong khoảng +{cat.min_drl} đến +{cat.max_drl} ĐRL.",
        )

    if location_id is not None:
        loc = db.query(Location).filter(Location.id == location_id).first()
        if not loc:
            raise HTTPException(status_code=400, detail="Địa điểm chuẩn được chọn không tồn tại.")
        if require_active_location and not bool(loc.is_active):
            raise HTTPException(status_code=400, detail="Địa điểm chuẩn được chọn hiện đã bị vô hiệu hóa.")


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
    total_registrants = sum(e.current_seats for e in serialized)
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
        detail=f"Mã: {event.id} | Địa điểm: {event.location_name} | +{event.drl_points} ĐRL",
        event_id=event.id,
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
        new_end = new_start + duration
        new_deadline = new_start - deadline_lead
        if new_deadline < now:
            new_deadline = min(new_start, max(now + timedelta(hours=1), new_start - timedelta(hours=1)))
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
    # Lock Event row FOR UPDATE to prevent race conditions when updating max_seats
    ev = db.query(Event).filter(Event.id == event_id).with_for_update().first()
    if not ev:
        raise HTTPException(status_code=404, detail="Không tìm thấy sự kiện.")
    if current_user.role == "btc" and ev.organizer_id != current_user.id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Bạn chỉ có quyền quản lý các sự kiện do đơn vị của mình tạo.",
        )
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

    # AC-09: Disallow setting status="ended" via PUT before event start_time
    next_start_check = update_data.get("start_time", ev.start_time)
    if update_data.get("status") == "ended" and next_start_check and now < next_start_check:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Không thể đặt trạng thái 'đã kết thúc' khi sự kiện chưa đến thời gian bắt đầu.",
        )

    # SEC-M04 & AC-09: Block modifying core event/attendance/DRL parameters when ended/cancelled or ongoing+activity
    if current_user.role == "btc":
        has_activity = (
            db.query(Attendance.id).filter(Attendance.event_id == ev.id).first() is not None
            or db.query(MakeupRequest.id).filter(MakeupRequest.event_id == ev.id).first() is not None
        )
        if eff_status in ("ended", "cancelled") or (eff_status == "ongoing" and has_activity) or has_activity:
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
                else:
                    changed = new_val != cur_val
                if changed:
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail="Không thể thay đổi thông tin lõi, thông số điểm danh/ĐRL hoặc thời gian khi sự kiện đã kết thúc hoặc đã phát sinh điểm danh.",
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

    live_seats = count_active_registrations(db, ev.id)
    if next_max_seats < live_seats:
        raise HTTPException(
            status_code=400,
            detail=f"Số chỗ tối đa ({next_max_seats}) không thể nhỏ hơn số sinh viên đã đăng ký ({live_seats}).",
        )

    old_banner_url = ev.banner_url
    for field, val in update_data.items():
        setattr(ev, field, val)

    # Recompute event status cleanly when schedule changes on an editable non-cancelled event
    if ("start_time" in update_data or "end_time" in update_data) and ev.status != "cancelled":
        ev.status = compute_effective_status(
            Event(start_time=ev.start_time, end_time=ev.end_time, status="upcoming"),
            vn_now(),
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
    db.commit()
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
    meta = db.query(Event.id, Event.organizer_id).filter(Event.id == event_id).first()
    if not meta:
        raise HTTPException(status_code=404, detail="Không tìm thấy sự kiện.")
    if current_user.role == "btc" and meta.organizer_id != current_user.id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Bạn chỉ có quyền quản lý các sự kiện do đơn vị của mình tạo.",
        )

    ev = db.query(Event).filter(Event.id == event_id).with_for_update().first()
    if not ev:
        raise HTTPException(status_code=404, detail="Không tìm thấy sự kiện.")
    if current_user.role == "btc" and ev.organizer_id != current_user.id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Bạn chỉ có quyền quản lý các sự kiện do đơn vị của mình tạo.",
        )
    _assert_event_mutable(ev, current_user, allow_cancelled=True)

    result = perform_event_deletion(db, ev, current_user, reason=reason)
    db.commit()

    if result.get("banner_url"):
        safe_delete_event_banner(db, result["banner_url"])

    return MessageResponse(message=f"Đã xóa sự kiện '{result['title']}' thành công.")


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
    if ev.status == "cancelled":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Sự kiện đã bị hủy, không thể tạo mã Kiosk QR.",
        )

    now = vn_now()
    cfg = get_runtime_config(db)
    earliest_open = ev.start_time - timedelta(minutes=int(cfg["checkin_window_before"]))
    checkout_close = ev.end_time + timedelta(minutes=int(cfg["checkout_window_after"]))
    if current_user.role == "btc":
        if now < earliest_open:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Chưa đến thời điểm mở phiên điểm danh của sự kiện.",
            )
        if now > checkout_close or ev.status == "ended":
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Sự kiện đã kết thúc khung điểm danh — Ban Tổ Chức không thể mở lại phiên hoặc tạo mã QR.",
            )

    if not ev.kiosk_secret:
        ev.kiosk_secret = generate_kiosk_secret()
        db.commit()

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
    if ev.status == "cancelled":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Sự kiện đã bị hủy, không thể điều khiển phiên điểm danh.",
        )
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
    earliest_open = ev.start_time - timedelta(minutes=int(cfg["checkin_window_before"]))
    checkout_close = ev.end_time + timedelta(minutes=int(cfg["checkout_window_after"]))
    if current_user.role == "btc":
        if now < earliest_open:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Chưa đến thời điểm mở phiên điểm danh của sự kiện.",
            )
        if now > checkout_close or ev.status == "ended":
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Sự kiện đã kết thúc khung điểm danh — Ban Tổ Chức không thể mở lại phiên hoặc tạo mã QR.",
            )

    if not payload.phase:
        raise HTTPException(status_code=400, detail="Vui lòng chọn lượt điểm danh (CHECKIN, MIDCHECK hoặc CHECKOUT).")

    if payload.phase == "MIDCHECK" and not bool(ev.midcheck_enabled):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Sự kiện này chưa bật chế độ điểm danh giữa giờ (MIDCHECK). Hãy bật cấu hình giữa giờ trước khi sự kiện diễn ra.",
        )

    requested_expires_at = now + timedelta(minutes=int(payload.duration_minutes))
    expires_at = min(requested_expires_at, checkout_close) if current_user.role == "btc" else requested_expires_at
    ev.manual_phase = payload.phase
    ev.manual_phase_expires_at = expires_at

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
        event_id=ev.id,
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
        .options(joinedload(EventRegistration.user))
        .filter(
            EventRegistration.event_id == ev.id,
            EventRegistration.status == "registered",
        )
        .join(User, EventRegistration.user_id == User.id)
    )
    if search and search.strip():
        s = f"%{escape_like(search.strip())}%"
        query = query.filter(
            (User.student_code.ilike(s, escape="\\"))
            | (User.full_name.ilike(s, escape="\\"))
            | (User.class_name.ilike(s, escape="\\"))
        )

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
    event_blocked = (ev.moderation_status == "locked") or (eff_status == "cancelled")
    results = []
    for r in regs:
        u = r.user
        u_atts = att_by_user.get(u.id, [])
        u_makeups = makeup_by_user.get(u.id, [])
        valid_phases = {a.check_type for a in u_atts if a.is_valid}
        drl_eval = evaluate_student_event_drl(
            valid_phases=valid_phases,
            midcheck_enabled=bool(ev.midcheck_enabled),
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


@router.get("/events/{event_id}/registrants/export")
def export_event_registrants_excel(
    event_id: str,
    search: Optional[str] = Query(None),
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Exports an event's registrants and phase attendance summary as an .xlsx workbook."""
    ev = _assert_event_access(db, event_id, current_user)
    query = (
        db.query(EventRegistration)
        .options(joinedload(EventRegistration.user))
        .filter(
            EventRegistration.event_id == ev.id,
            EventRegistration.status == "registered",
        )
        .join(User, EventRegistration.user_id == User.id)
    )
    if search and search.strip():
        s = f"%{escape_like(search.strip())}%"
        query = query.filter(
            (User.student_code.ilike(s, escape="\\"))
            | (User.full_name.ilike(s, escape="\\"))
            | (User.class_name.ilike(s, escape="\\"))
        )

    regs = query.order_by(EventRegistration.registered_at.desc()).all()
    att_rows = db.query(Attendance).filter(Attendance.event_id == ev.id).all()
    makeup_rows = db.query(MakeupRequest).filter(MakeupRequest.event_id == ev.id).all()

    att_by_user: Dict[str, List[Attendance]] = {}
    for a in att_rows:
        att_by_user.setdefault(a.user_id, []).append(a)
    makeup_by_user: Dict[str, List[MakeupRequest]] = {}
    for m in makeup_rows:
        makeup_by_user.setdefault(m.user_id, []).append(m)

    eff_status = compute_effective_status(ev, vn_now())
    event_blocked = (ev.moderation_status == "locked") or (eff_status == "cancelled")
    midcheck_enabled = bool(ev.midcheck_enabled)

    export_rows: List[Dict[str, Any]] = []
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
        has_pending = any(a.validation_status == "PENDING_REVIEW" for a in u_atts) or any(
            m.status == "PENDING_REVIEW" for m in u_makeups
        )

        if event_blocked:
            att_status = "ABSENT"
        elif drl_eval["is_completed"]:
            att_status = "ATTENDED"
        elif has_pending:
            att_status = "PENDING"
        elif eff_status == "ended":
            att_status = "ABSENT"
        else:
            att_status = "REGISTERED"

        export_rows.append(
            {
                "student_id": u.student_code or u.username,
                "full_name": u.full_name,
                "class_name": u.class_name or "",
                "cohort": u.cohort or "",
                "faculty": u.faculty or "",
                "status": att_status,
                "checkin_text": _format_registrant_phase_cell(u_atts, "CHECKIN", enabled=True),
                "midcheck_text": _format_registrant_phase_cell(u_atts, "MIDCHECK", enabled=midcheck_enabled),
                "checkout_text": _format_registrant_phase_cell(u_atts, "CHECKOUT", enabled=True),
                "drl_earned": drl_eval["drl_earned"],
            }
        )

    buf = build_event_registrants_workbook(ev, export_rows)
    safe_eid = re.sub(r"[^A-Za-z0-9_-]", "_", ev.id)[:60] or "event"
    return StreamingResponse(
        buf,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="danh_sach_tham_gia_{safe_eid}.xlsx"'},
    )


@router.get("/attendance", response_model=List[AttendanceLogResponse])
def get_attendance_monitor(
    event_id: Optional[str] = Query(None),
    status_filter: Optional[str] = Query(None, alias="status"),
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Returns real-time attendance logs scoped to the BTC organizer's events (or all for Admin)."""
    owned_ids = [ev.id for ev in _owned_events_query(db, current_user).all()]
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
                distance_meters=float(l.distance_meters) if l.distance_meters is not None else None,
                gps_accuracy=float(l.gps_accuracy) if l.gps_accuracy is not None else None,
                gps_valid=bool(l.gps_valid),
                face_match_percent=float(l.face_match_percent) if l.face_match_percent is not None else None,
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
    clean_reason = (payload.reason or "Không đủ bằng chứng có mặt tại sự kiện").strip()[:200]
    approve_note_suffix = (
        f": {payload.reason.strip()}" if payload.reason and payload.reason.strip() else ""
    )

    # Pre-check ownership for all IDs without locking, then sort targets by (event_id, user_id, aid)
    # so EventRegistration FOR UPDATE locks are acquired in a strict deterministic order (no deadlocks).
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
        if not meta or meta.organizer_id is None or (current_user.role == "btc" and meta.organizer_id != current_user.id):
            skipped.append(
                BulkActionSkippedItem(
                    id=aid,
                    label=f"#{aid}",
                    reason="Không tìm thấy bản ghi hoặc không thuộc sự kiện bạn quản lý.",
                )
            )
            continue
        authorized_targets.append(meta)

    authorized_targets.sort(key=lambda m: (str(m.event_id), str(m.user_id), int(m.id)))

    for meta in authorized_targets:
        aid = meta.id
        # LOW-03: Lock EventRegistration BEFORE Attendance on approve (consistent with attendance.py)
        if payload.action == "approve":
            (
                db.query(EventRegistration.id)
                .filter(
                    EventRegistration.event_id == meta.event_id,
                    EventRegistration.user_id == meta.user_id,
                )
                .with_for_update()
                .first()
            )

        att = (
            db.query(Attendance)
            .options(joinedload(Attendance.user))
            .filter(Attendance.id == aid)
            .with_for_update()
            .first()
        )
        if not att:
            skipped.append(
                BulkActionSkippedItem(
                    id=aid,
                    label=f"#{aid}",
                    reason="Không tìm thấy bản ghi hoặc không thuộc sự kiện bạn quản lý.",
                )
            )
            continue

        ev = db.query(Event).filter(Event.id == att.event_id).first()
        if not ev or (current_user.role == "btc" and ev.organizer_id != current_user.id):
            skipped.append(
                BulkActionSkippedItem(
                    id=aid,
                    label=f"#{aid}",
                    reason="Không tìm thấy bản ghi hoặc không thuộc sự kiện bạn quản lý.",
                )
            )
            continue

        student_code = att.user.student_code if att.user else None
        student_name = att.user.full_name if att.user else att.user_id
        label = f"{student_code or student_name} | {att.check_type}"

        if current_user.role == "btc" and ev.moderation_status == "locked":
            skipped.append(
                BulkActionSkippedItem(
                    id=aid,
                    label=label,
                    reason="Sự kiện đang bị Quản trị viên tạm khóa kiểm duyệt.",
                )
            )
            continue

        if ev.status == "cancelled":
            skipped.append(
                BulkActionSkippedItem(
                    id=aid,
                    label=label,
                    reason="Sự kiện đã bị hủy, không thể duyệt bổ sung.",
                )
            )
            continue

        if att.validation_status not in ("PENDING_REVIEW", "INVALID"):
            skipped.append(
                BulkActionSkippedItem(
                    id=aid,
                    label=label,
                    reason="Bản ghi điểm danh này đã được xử lý trước đó.",
                )
            )
            continue

        if payload.action == "approve" and att.validation_status == "INVALID" and current_user.role != "admin":
            skipped.append(
                BulkActionSkippedItem(
                    id=aid,
                    label=label,
                    reason="Bản ghi vi phạm chống gian lận (INVALID) chỉ Quản trị viên mới có quyền duyệt ngoại lệ.",
                )
            )
            continue

        if payload.action == "approve":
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
                skipped.append(
                    BulkActionSkippedItem(
                        id=aid,
                        label=label,
                        reason=f"Sinh viên đã có bản ghi hợp lệ cho lượt {att.check_type} trước đó.",
                    )
                )
                continue

            att.is_valid = True
            att.validation_status = "MANUAL_APPROVED"
            att.reviewer_id = current_user.id
            att.reviewed_at = now
            att.note = f"Đã phê duyệt thủ công bởi {current_user.full_name}{approve_note_suffix}"[:255]
            db.flush()

            db.add(
                Notification(
                    user_id=att.user_id,
                    target_role="student",
                    title="Điểm danh đã được phê duyệt",
                    content=f"Lượt {att.check_type} tại \"{ev.title}\" đã được duyệt hợp lệ.",
                    type="success",
                    link="/student/history",
                    created_at=now,
                )
            )
            succeeded_ids.append(att.id)
            succeeded_event_ids.add(att.event_id)
        else:
            att.is_valid = False
            att.validation_status = "REJECTED"
            att.reviewer_id = current_user.id
            att.reviewed_at = now
            att.note = f"Từ chối bởi {current_user.full_name}: {clean_reason}"[:255]

            db.add(
                Notification(
                    user_id=att.user_id,
                    target_role="student",
                    title="Điểm danh không được phê duyệt",
                    content=f"Lượt {att.check_type} tại \"{ev.title}\" bị từ chối: {clean_reason}",
                    type="danger",
                    link="/student/history",
                    created_at=now,
                )
            )
            succeeded_ids.append(att.id)
            succeeded_event_ids.add(att.event_id)

    is_approve = payload.action == "approve"
    if succeeded_ids:
        detail = f"Thành công: {len(succeeded_ids)} | Bỏ qua: {len(skipped)}"
        if not is_approve:
            detail += f" | Lý do: {clean_reason}"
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
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Manually approves an exception attendance record (locked FOR UPDATE — SEC-M02, LOW-03)."""
    meta = (
        db.query(Attendance.id, Attendance.event_id, Attendance.user_id, Event.organizer_id)
        .outerjoin(Event, Event.id == Attendance.event_id)
        .filter(Attendance.id == attendance_id)
        .first()
    )
    if not meta:
        raise HTTPException(status_code=404, detail="Không tìm thấy bản ghi điểm danh.")
    if meta.organizer_id is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy sự kiện.")
    if current_user.role == "btc" and meta.organizer_id != current_user.id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Bạn chỉ có quyền quản lý các sự kiện do đơn vị của mình tạo.",
        )

    # LOW-03: Lock EventRegistration BEFORE Attendance to serialize concurrent VALID approvals
    (
        db.query(EventRegistration.id)
        .filter(
            EventRegistration.event_id == meta.event_id,
            EventRegistration.user_id == meta.user_id,
        )
        .with_for_update()
        .first()
    )

    att = db.query(Attendance).filter(Attendance.id == attendance_id).with_for_update().first()
    if not att:
        raise HTTPException(status_code=404, detail="Không tìm thấy bản ghi điểm danh.")
    ev = _assert_event_access(db, att.event_id, current_user)
    _assert_event_mutable(ev, current_user)
    if att.validation_status not in ("PENDING_REVIEW", "INVALID"):
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Bản ghi điểm danh này đã được xử lý trước đó.",
        )
    if att.validation_status == "INVALID" and current_user.role != "admin":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Bản ghi đã bị hệ thống chống gian lận đánh dấu KHÔNG HỢP LỆ (INVALID). Chỉ Quản trị viên mới có quyền duyệt ngoại lệ.",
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

    now = vn_now()
    att.is_valid = True
    att.validation_status = "MANUAL_APPROVED"
    att.reviewer_id = current_user.id
    att.reviewed_at = now
    att.note = f"Đã phê duyệt thủ công bởi {current_user.full_name}"[:255]

    student_label = att.user.full_name if att.user else att.user_id
    record_audit_log(
        db,
        current_user,
        action="Phê duyệt điểm danh ngoại lệ",
        target=f"{att.user.student_code if att.user else att.user_id} — {att.event.title if att.event else att.event_id}",
        detail=f"Duyệt lượt {att.check_type} cho {student_label}.",
        event_id=ev.id,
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
    payload: Optional[ActionReasonRequest] = Body(None),
    reason: Optional[str] = Query(None, max_length=300),
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Rejects an exception attendance record (locked FOR UPDATE — SEC-M02; accepts JSON body or query)."""
    clean_reason = (
        (payload.reason if payload and payload.reason else None)
        or reason
        or "Không đủ bằng chứng có mặt tại sự kiện"
    ).strip()[:300] or "Không đủ bằng chứng có mặt tại sự kiện"
    meta = (
        db.query(Attendance.id, Attendance.event_id, Event.organizer_id)
        .outerjoin(Event, Event.id == Attendance.event_id)
        .filter(Attendance.id == attendance_id)
        .first()
    )
    if not meta:
        raise HTTPException(status_code=404, detail="Không tìm thấy bản ghi điểm danh.")
    if meta.organizer_id is None:
        raise HTTPException(status_code=404, detail="Không tìm thấy sự kiện.")
    if current_user.role == "btc" and meta.organizer_id != current_user.id:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Bạn chỉ có quyền quản lý các sự kiện do đơn vị của mình tạo.",
        )

    att = db.query(Attendance).filter(Attendance.id == attendance_id).with_for_update().first()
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
    att.note = f"Từ chối bởi {current_user.full_name}: {clean_reason}"[:255]

    student_label = att.user.full_name if att.user else att.user_id
    record_audit_log(
        db,
        current_user,
        action="Từ chối điểm danh ngoại lệ",
        target=f"{att.user.student_code if att.user else att.user_id} — {att.event.title if att.event else att.event_id}",
        detail=clean_reason,
        event_id=ev.id,
    )
    db.add(
        Notification(
            user_id=att.user_id,
            target_role="student",
            title="Điểm danh không được phê duyệt",
            content=f"Lượt {att.check_type} tại \"{att.event.title if att.event else att.event_id}\" bị từ chối: {clean_reason}",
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
    status_filter: Optional[str] = Query(None, alias="status"),
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Lists student makeup requests for BTC events (or all for Admin)."""
    owned_ids = [ev.id for ev in _owned_events_query(db, current_user).all()]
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
    verdict = "PHÊ DUYỆT" if is_approve else "TỪ CHỐI"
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
        if not meta or meta.organizer_id is None or (current_user.role == "btc" and meta.organizer_id != current_user.id):
            skipped.append(
                BulkActionSkippedItem(
                    id=mid,
                    label=f"#{mid}",
                    reason="Không tìm thấy đơn điểm danh bù hoặc không thuộc sự kiện bạn quản lý.",
                )
            )
            continue
        authorized_targets.append(meta)

    authorized_targets.sort(key=lambda m: (str(m.event_id), str(m.user_id), int(m.id)))

    for meta in authorized_targets:
        mid = meta.id
        # Consistent lock ordering: EventRegistration -> MakeupRequest
        (
            db.query(EventRegistration.id)
            .filter(
                EventRegistration.event_id == meta.event_id,
                EventRegistration.user_id == meta.user_id,
            )
            .with_for_update()
            .first()
        )
        makeup = (
            db.query(MakeupRequest)
            .options(joinedload(MakeupRequest.user), joinedload(MakeupRequest.event))
            .filter(MakeupRequest.id == mid)
            .with_for_update()
            .first()
        )
        if not makeup:
            skipped.append(
                BulkActionSkippedItem(
                    id=mid,
                    label=f"#{mid}",
                    reason="Không tìm thấy đơn điểm danh bù hoặc không thuộc sự kiện bạn quản lý.",
                )
            )
            continue

        ev = makeup.event or db.query(Event).filter(Event.id == makeup.event_id).first()
        if not ev or (current_user.role == "btc" and ev.organizer_id != current_user.id):
            skipped.append(
                BulkActionSkippedItem(
                    id=mid,
                    label=f"#{mid}",
                    reason="Không tìm thấy đơn điểm danh bù hoặc không thuộc sự kiện bạn quản lý.",
                )
            )
            continue

        stu_code = makeup.user.student_code if makeup.user else None
        stu_name = makeup.user.full_name if makeup.user else makeup.user_id
        label = f"{stu_code or stu_name} | {makeup.check_type}"

        if current_user.role == "btc" and ev.moderation_status == "locked":
            skipped.append(
                BulkActionSkippedItem(
                    id=mid,
                    label=label,
                    reason="Sự kiện đang bị Quản trị viên tạm khóa kiểm duyệt.",
                )
            )
            continue

        if ev.status == "cancelled":
            skipped.append(
                BulkActionSkippedItem(
                    id=mid,
                    label=label,
                    reason="Sự kiện đã bị hủy, không thể duyệt bổ sung.",
                )
            )
            continue

        if makeup.status != "PENDING_REVIEW":
            skipped.append(
                BulkActionSkippedItem(
                    id=mid,
                    label=label,
                    reason="Đơn xin điểm danh bù này đã được xử lý trước đó.",
                )
            )
            continue

        if is_approve:
            if makeup.check_type == "BOTH":
                phases = ["CHECKIN", "MIDCHECK", "CHECKOUT"] if bool(ev.midcheck_enabled) else ["CHECKIN", "CHECKOUT"]
            else:
                phases = [makeup.check_type]

            phase_actions = []
            conflict_reason: Optional[str] = None
            for ph in phases:
                if ph not in ("CHECKIN", "MIDCHECK", "CHECKOUT"):
                    continue
                already_valid = (
                    db.query(Attendance.id)
                    .filter(
                        Attendance.event_id == makeup.event_id,
                        Attendance.user_id == makeup.user_id,
                        Attendance.check_type == ph,
                        Attendance.validation_status.in_(["VALID", "MANUAL_APPROVED"]),
                    )
                    .with_for_update()
                    .first()
                )
                if already_valid:
                    continue

                existing_att = (
                    db.query(Attendance)
                    .filter(
                        Attendance.event_id == makeup.event_id,
                        Attendance.user_id == makeup.user_id,
                        Attendance.check_type == ph,
                    )
                    .order_by(Attendance.id.desc())
                    .with_for_update()
                    .first()
                )
                if existing_att and existing_att.validation_status in ("REJECTED", "INVALID"):
                    conflict_reason = (
                        f"Lượt {ph} đã có bản ghi bị từ chối hoặc không hợp lệ, không thể ghi đè qua đơn điểm danh bù."
                    )
                    break
                phase_actions.append((ph, existing_att))

            if conflict_reason:
                skipped.append(
                    BulkActionSkippedItem(
                        id=mid,
                        label=label,
                        reason=conflict_reason,
                    )
                )
                continue

            for ph, existing_att in phase_actions:
                if existing_att:
                    existing_att.is_valid = True
                    existing_att.validation_status = "MANUAL_APPROVED"
                    existing_att.note = "Duyệt bù qua đơn giải trình"
                    existing_att.reviewer_id = current_user.id
                    existing_att.reviewed_at = now
                else:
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
                            is_valid=True,
                            validation_status="MANUAL_APPROVED",
                            note="Duyệt bù qua đơn giải trình",
                            reviewer_id=current_user.id,
                            reviewed_at=now,
                        )
                    )

        makeup.status = target_status
        makeup.reviewer_id = current_user.id
        makeup.reviewed_at = now
        makeup.review_note = clean_reason

        db.add(
            Notification(
                user_id=makeup.user_id,
                target_role="student",
                title="Đơn điểm danh bù đã bị từ chối" if not is_approve else "Đơn điểm danh bù đã được duyệt",
                content=(
                    f"Đơn bổ sung {makeup.check_type} cho \"{ev.title}\": "
                    f"{(clean_reason or verdict).strip().rstrip('.')}."
                ),
                type="success" if is_approve else "danger",
                link="/student/makeup",
                created_at=now,
            )
        )
        succeeded_ids.append(makeup.id)
        succeeded_event_ids.add(ev.id)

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
        db.query(MakeupRequest.event_id, MakeupRequest.user_id, Event.organizer_id)
        .join(Event, MakeupRequest.event_id == Event.id)
        .filter(MakeupRequest.id == makeup_id)
        .first()
    )
    if not precheck:
        raise HTTPException(status_code=404, detail="Không tìm thấy đơn điểm danh bù.")
    ev_id, stu_id, organizer_id = precheck
    if current_user.role != "admin" and organizer_id != current_user.id:
        raise HTTPException(status_code=404, detail="Không tìm thấy đơn điểm danh bù.")

    # 2. Consistent lock ordering: EventRegistration -> MakeupRequest (avoids deadlock with attendance.verify)
    (
        db.query(EventRegistration)
        .filter(
            EventRegistration.event_id == ev_id,
            EventRegistration.user_id == stu_id,
        )
        .with_for_update()
        .first()
    )
    makeup = db.query(MakeupRequest).filter(MakeupRequest.id == makeup_id).with_for_update().first()
    if not makeup:
        raise HTTPException(status_code=404, detail="Không tìm thấy đơn điểm danh bù.")

    ev = db.query(Event).filter(Event.id == makeup.event_id).first()
    if not ev or (current_user.role != "admin" and ev.organizer_id != current_user.id):
        raise HTTPException(status_code=404, detail="Không tìm thấy đơn điểm danh bù.")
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
        if makeup.check_type == "BOTH":
            phases = ["CHECKIN", "MIDCHECK", "CHECKOUT"] if bool(ev.midcheck_enabled) else ["CHECKIN", "CHECKOUT"]
        else:
            phases = [makeup.check_type]
        for ph in phases:
            if ph not in ("CHECKIN", "MIDCHECK", "CHECKOUT"):
                continue
            already_valid = (
                db.query(Attendance.id)
                .filter(
                    Attendance.event_id == makeup.event_id,
                    Attendance.user_id == makeup.user_id,
                    Attendance.check_type == ph,
                    Attendance.validation_status.in_(["VALID", "MANUAL_APPROVED"]),
                )
                .with_for_update()
                .first()
            )
            if already_valid:
                continue

            existing_att = (
                db.query(Attendance)
                .filter(
                    Attendance.event_id == makeup.event_id,
                    Attendance.user_id == makeup.user_id,
                    Attendance.check_type == ph,
                )
                .order_by(Attendance.id.desc())
                .with_for_update()
                .first()
            )
            if existing_att:
                if existing_att.validation_status in ("REJECTED", "INVALID"):
                    raise HTTPException(
                        status_code=status.HTTP_409_CONFLICT,
                        detail=f"Lượt {ph} đã có bản ghi bị từ chối hoặc không hợp lệ, không thể ghi đè qua đơn điểm danh bù.",
                    )
                existing_att.is_valid = True
                existing_att.validation_status = "MANUAL_APPROVED"
                existing_att.note = "Duyệt bù qua đơn giải trình"
                existing_att.reviewer_id = current_user.id
                existing_att.reviewed_at = now
            else:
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
        event_id=ev.id,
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


# ----------------------------------------------------------------------------
# Student DRL Summary Report & Excel (.xlsx) Exports
# ----------------------------------------------------------------------------
def _semester_sort_key(label: str) -> tuple:
    parts = (label or "").split()
    term = 2 if parts and parts[0].upper() == "HK2" else 1
    year = 0
    if len(parts) > 1:
        try:
            year = int(parts[1].split("-")[0])
        except (ValueError, IndexError):
            year = 0
    return (year, term)


def _normalize_semester_display(semester: Optional[str]) -> Optional[str]:
    cleaned = (semester or "").strip()
    if not cleaned or cleaned.lower() == "all":
        return None
    parts = cleaned.split()
    if len(parts) == 2:
        return f"{parts[0].upper()} {parts[1]}"
    return cleaned


def _semester_filename_slug(semester: Optional[str]) -> str:
    norm = _normalize_semester_display(semester)
    if not norm:
        return "kma"
    slug = re.sub(r"[^A-Za-z0-9_-]+", "_", norm).strip("_")
    return slug or "kma"


def _compute_drl_summary(
    db: Session,
    current_user: User,
    search: Optional[str] = None,
    cohort: Optional[str] = None,
    class_name: Optional[str] = None,
    semester: Optional[str] = None,
    month: Optional[int] = None,
    year: Optional[int] = None,
) -> Dict[str, Any]:
    """Aggregates per-student DRL points across owned valid events using canonical `evaluate_student_event_drl`."""
    cfg = get_runtime_config(db)
    hk1_start = cfg["hk1_start_month"]
    hk1_end = cfg["hk1_end_month"]
    semester_config = describe_semester_schedule(hk1_start, hk1_end)

    base_ev_query = _owned_events_query(db, current_user).filter(
        Event.status != "cancelled",
        Event.moderation_status != "locked",
    )

    sem_set: set[str] = set()
    current_sem = derive_semester_label(vn_now(), hk1_start, hk1_end)
    if current_sem:
        sem_set.add(current_sem)
    for (ev_start,) in base_ev_query.with_entities(Event.start_time).all():
        lbl = derive_semester_label(ev_start, hk1_start, hk1_end)
        if lbl:
            sem_set.add(lbl)
    available_semesters = sorted(sem_set, key=_semester_sort_key, reverse=True)

    try:
        sem_bounds = parse_semester_bounds(semester, hk1_start, hk1_end)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    ev_query = base_ev_query
    if sem_bounds:
        sem_start, sem_end = sem_bounds
        ev_query = ev_query.filter(Event.start_time >= sem_start, Event.start_time < sem_end)
    if year:
        ev_query = ev_query.filter(extract("year", Event.start_time) == year)
    if month:
        ev_query = ev_query.filter(extract("month", Event.start_time) == month)

    events = ev_query.order_by(Event.start_time.desc()).all()
    if not events:
        return {
            "total_students": 0,
            "total_drl_awarded": 0,
            "total_completed_participations": 0,
            "cohorts": [],
            "classes": [],
            "semesters": available_semesters,
            "semester_config": semester_config,
            "items": [],
        }

    event_by_id = {ev.id: ev for ev in events}
    event_ids = list(event_by_id.keys())

    regs = (
        db.query(EventRegistration)
        .options(joinedload(EventRegistration.user))
        .filter(
            EventRegistration.event_id.in_(event_ids),
            EventRegistration.status == "registered",
        )
        .all()
    )

    valid_phases_by_pair: Dict[tuple, set[str]] = {}
    for eid, uid, ctype in (
        db.query(Attendance.event_id, Attendance.user_id, Attendance.check_type)
        .filter(
            Attendance.event_id.in_(event_ids),
            Attendance.is_valid == True,  # noqa: E712
        )
        .group_by(Attendance.event_id, Attendance.user_id, Attendance.check_type)
        .all()
    ):
        valid_phases_by_pair.setdefault((eid, uid), set()).add(ctype)

    cohorts_set: set[str] = set()
    classes_set: set[str] = set()
    student_agg: Dict[str, Dict[str, Any]] = {}

    clean_cohort = (cohort or "").strip()
    clean_class = (class_name or "").strip()
    clean_search = (search or "").strip().lower()

    for reg in regs:
        u = reg.user
        ev = event_by_id.get(reg.event_id)
        if not u or not ev:
            continue

        if u.cohort:
            cohorts_set.add(u.cohort)
        if u.class_name:
            classes_set.add(u.class_name)

        if clean_cohort and clean_cohort.lower() != "all" and (u.cohort or "") != clean_cohort:
            continue
        if clean_class and clean_class.lower() != "all" and (u.class_name or "") != clean_class:
            continue
        if clean_search:
            haystack = " ".join(
                [
                    u.student_code or "",
                    u.username or "",
                    u.full_name or "",
                    u.class_name or "",
                    u.cohort or "",
                    u.faculty or "",
                ]
            ).lower()
            if clean_search not in haystack:
                continue

        entry = student_agg.get(u.id)
        if entry is None:
            entry = {
                "user_id": u.id,
                "student_code": u.student_code or u.username,
                "full_name": u.full_name,
                "class_name": u.class_name or "",
                "cohort": u.cohort or "",
                "department": u.faculty or "",
                "completed_events": 0,
                "registered_events": 0,
                "total_drl": 0,
                "event_titles": [],
            }
            student_agg[u.id] = entry

        entry["registered_events"] += 1
        phases = valid_phases_by_pair.get((ev.id, u.id), set())
        drl_eval = evaluate_student_event_drl(
            valid_phases=phases,
            midcheck_enabled=bool(ev.midcheck_enabled),
            drl_points=ev.drl_points,
            event_blocked=(ev.moderation_status == "locked" or ev.status == "cancelled"),
        )
        if drl_eval["is_completed"]:
            entry["completed_events"] += 1
            entry["total_drl"] += drl_eval["drl_earned"]
            entry["event_titles"].append(ev.title)

    items = sorted(
        student_agg.values(),
        key=lambda x: (-x["total_drl"], -x["completed_events"], x["student_code"] or x["full_name"]),
    )
    return {
        "total_students": len(items),
        "total_drl_awarded": sum(i["total_drl"] for i in items),
        "total_completed_participations": sum(i["completed_events"] for i in items),
        "cohorts": sorted(cohorts_set),
        "classes": sorted(classes_set),
        "semesters": available_semesters,
        "semester_config": semester_config,
        "items": items,
    }


@router.get("/reports/drl-summary")
def get_btc_drl_summary_report(
    search: Optional[str] = Query(None),
    cohort: Optional[str] = Query(None),
    class_name: Optional[str] = Query(None),
    semester: Optional[str] = Query(None),
    month: Optional[int] = Query(None, ge=1, le=12),
    year: Optional[int] = Query(None, ge=2020, le=2100),
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Returns per-student DRL summary across BTC-owned (or all Admin) valid events."""
    return _compute_drl_summary(
        db=db,
        current_user=current_user,
        search=search,
        cohort=cohort,
        class_name=class_name,
        semester=semester,
        month=month,
        year=year,
    )


@router.get("/reports/drl-summary/export")
def export_btc_drl_summary_excel(
    search: Optional[str] = Query(None),
    cohort: Optional[str] = Query(None),
    class_name: Optional[str] = Query(None),
    semester: Optional[str] = Query(None),
    month: Optional[int] = Query(None, ge=1, le=12),
    year: Optional[int] = Query(None, ge=2020, le=2100),
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Exports the Student DRL Summary report as a styled .xlsx workbook."""
    summary = _compute_drl_summary(
        db=db,
        current_user=current_user,
        search=search,
        cohort=cohort,
        class_name=class_name,
        semester=semester,
        month=month,
        year=year,
    )
    sem_cfg = summary["semester_config"]
    sem_display = _normalize_semester_display(semester) or "Tất cả học kỳ"
    meta = {
        "Người xuất báo cáo": f"{current_user.full_name} ({current_user.role.upper()})",
        "Thời điểm xuất": vn_now().strftime("%d/%m/%Y %H:%M"),
        "Học kỳ": sem_display,
        "Mốc học kỳ cấu hình": f"HK1: {sem_cfg['hk1_label']} | HK2: {sem_cfg['hk2_label']}",
        "Bộ lọc Khóa": cohort or "Tất cả",
        "Bộ lọc Lớp": class_name or "Tất cả",
        "Tháng / Năm": f"{month or 'Tất cả'} / {year or 'Tất cả'}",
        "Tổng sinh viên": summary["total_students"],
        "Tổng lượt hoàn thành": summary["total_completed_participations"],
        "Tổng điểm rèn luyện": summary["total_drl_awarded"],
    }
    buf = build_drl_summary_workbook(summary["items"], meta=meta)
    slug = _semester_filename_slug(semester)
    return StreamingResponse(
        buf,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="tong_hop_drl_{slug}.xlsx"'},
    )


@router.get("/reports/events/export")
def export_btc_events_report_excel(
    search: Optional[str] = Query(None),
    semester: Optional[str] = Query(None),
    category_id: Optional[int] = Query(None),
    month: Optional[int] = Query(None, ge=1, le=12),
    year: Optional[int] = Query(None, ge=2020, le=2100),
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Exports BTC-owned (or all Admin) events report as a styled .xlsx workbook."""
    cfg = get_runtime_config(db)
    hk1_start = cfg["hk1_start_month"]
    hk1_end = cfg["hk1_end_month"]
    sem_cfg = describe_semester_schedule(hk1_start, hk1_end)

    try:
        sem_bounds = parse_semester_bounds(semester, hk1_start, hk1_end)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    query = _owned_events_query(db, current_user)
    if sem_bounds:
        sem_start, sem_end = sem_bounds
        query = query.filter(Event.start_time >= sem_start, Event.start_time < sem_end)
    if category_id:
        query = query.filter(Event.category_id == category_id)
    if year:
        query = query.filter(extract("year", Event.start_time) == year)
    if month:
        query = query.filter(extract("month", Event.start_time) == month)
    if search and search.strip():
        s = f"%{escape_like(search.strip())}%"
        query = query.filter(
            or_(
                Event.id.ilike(s, escape="\\"),
                Event.title.ilike(s, escape="\\"),
                Event.location_name.ilike(s, escape="\\"),
                Event.organizer_name.ilike(s, escape="\\"),
            )
        )
    events = query.order_by(Event.start_time.desc()).all()
    serialized = serialize_events_batch(db, events, include_agendas=False)
    sem_display = _normalize_semester_display(semester) or "Tất cả học kỳ"
    meta = {
        "Người xuất báo cáo": f"{current_user.full_name} ({current_user.role.upper()})",
        "Thời điểm xuất": vn_now().strftime("%d/%m/%Y %H:%M"),
        "Học kỳ": sem_display,
        "Mốc học kỳ cấu hình": f"HK1: {sem_cfg['hk1_label']} | HK2: {sem_cfg['hk2_label']}",
        "Tháng / Năm": f"{month or 'Tất cả'} / {year or 'Tất cả'}",
        "Tổng số sự kiện": len(serialized),
    }
    buf = build_events_report_workbook(serialized, meta=meta)
    slug = _semester_filename_slug(semester)
    return StreamingResponse(
        buf,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="bao_cao_su_kien_{slug}.xlsx"'},
    )
