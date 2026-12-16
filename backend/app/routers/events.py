"""
KMA Hub — Events API Router (Single Source of Truth = MySQL, Hardened SEC-05/13/14/15 & LOGIC-04)
File: backend/app/routers/events.py
"""

from typing import List, Optional
from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy import and_, or_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from ..core.database import get_db
from ..core.dependencies import get_current_user
from ..core.time_utils import vn_now
from ..models.models import Attendance, Event, EventAgenda, EventRegistration, Category, Location, Notification, User
from ..schemas.schemas import (
    AgendaItemSchema,
    EventResponse,
    PublicEventResponse,
    MessageResponse,
    CategoryResponse,
    LocationResponse,
)
from ..services.event_helpers import (
    serialize_event,
    serialize_events_batch,
    sync_event_seats,
    compute_effective_status,
    count_active_registrations,
    find_overlapping_registered_event,
    format_overlap_time_range,
)
from ..services.system_config_service import get_runtime_config, record_audit_log

router = APIRouter(prefix="/events", tags=["Events"])


@router.get("/meta/catalog")
def get_events_catalog(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Returns active categories, GPS locations, and Student Home hero banner settings."""
    _ = current_user
    cats = db.query(Category).filter(Category.is_active == True).order_by(Category.id.asc()).all()  # noqa: E712
    locs = db.query(Location).filter(Location.is_active == True).order_by(Location.id.asc()).all()  # noqa: E712
    cfg = get_runtime_config(db)
    return {
        "categories": [
            CategoryResponse(
                id=c.id,
                code=c.code,
                slug=c.slug or "hoithao",
                name=c.name,
                description=c.description,
                min_drl=c.min_drl,
                max_drl=c.max_drl,
                is_active=bool(c.is_active),
                event_count=0,
            ).model_dump()
            for c in cats
        ],
        "locations": [
            LocationResponse(
                id=l.id,
                name=l.name,
                address=l.address,
                latitude=float(l.latitude),
                longitude=float(l.longitude),
                default_radius=l.default_radius,
                is_active=bool(l.is_active),
            ).model_dump()
            for l in locs
        ],
        "home_banner_url": cfg["home_banner_url"] or None,
        "home_banner_mode": cfg["home_banner_mode"] or "overlay",
        "hk1_start_month": cfg["hk1_start_month"],
        "hk1_end_month": cfg["hk1_end_month"],
    }


@router.get("", response_model=List[EventResponse])
def get_events(
    category_id: Optional[int] = Query(None),
    category_slug: Optional[str] = Query(None),
    status_filter: Optional[str] = Query(None, alias="status"),
    registered_only: bool = Query(False),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Lists visible events with live COUNT(*) seats and student registration status.
    - SEC-05 & SEC-15: Requires authenticated active user verified against MySQL.
    - SEC-13: BTC sees public events OR their own locked/cancelled events (never another BTC's locked/cancelled events).
    """
    query = db.query(Event)
    if current_user.role == "admin":
        pass
    elif current_user.role == "btc":
        query = query.filter(
            or_(
                and_(Event.moderation_status != "locked", Event.status != "cancelled"),
                Event.organizer_id == current_user.id,
            )
        )
    else:
        query = query.filter(Event.moderation_status != "locked", Event.status != "cancelled")

    if category_id:
        query = query.filter(Event.category_id == category_id)
    if category_slug and category_slug != "all":
        query = query.join(Category, Event.category_id == Category.id).filter(Category.slug == category_slug)

    events = query.order_by(Event.start_time.asc()).all()
    serialized = serialize_events_batch(db, events, current_user_id=current_user.id, include_agendas=False)
    results: List[EventResponse] = []
    for item in serialized:
        if status_filter and status_filter != "all" and item.status != status_filter:
            continue
        if registered_only and not item.is_registered:
            continue
        results.append(item)
    return results


@router.get("/public/{event_id}", response_model=PublicEventResponse)
def get_public_event_preview(
    event_id: str,
    db: Session = Depends(get_db),
):
    """
    Unauthenticated public event preview for shared links/posters.
    Returns 404 for missing or Admin-locked events and strictly omits lat/lng, kiosk_secret,
    organizer_id, and registrant PII.
    """
    ev = db.query(Event).filter(Event.id == event_id).first()
    if not ev or ev.moderation_status == "locked":
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Không tìm thấy sự kiện yêu cầu.",
        )

    cat = db.query(Category.slug, Category.name).filter(Category.id == ev.category_id).first()
    cat_slug = (cat.slug if cat and cat.slug else "hoithao")
    cat_name = (cat.name if cat and cat.name else "Sự kiện KMA")
    live_seats = count_active_registrations(db, ev.id)
    eff_status = compute_effective_status(ev, vn_now())
    agendas = [
        AgendaItemSchema(
            time_slot=ag.time_slot,
            title=ag.title,
            description=ag.description,
            order_index=ag.order_index,
        )
        for ag in db.query(EventAgenda)
        .filter(EventAgenda.event_id == ev.id)
        .order_by(EventAgenda.order_index.asc(), EventAgenda.id.asc())
        .all()
    ]

    return PublicEventResponse(
        id=ev.id,
        title=ev.title,
        category_id=ev.category_id,
        category_name=cat_name,
        category_slug=cat_slug,
        organizer_name=ev.organizer_name,
        description=ev.description,
        banner_url=ev.banner_url,
        location_name=ev.location_name,
        start_time=ev.start_time,
        end_time=ev.end_time,
        registration_deadline=ev.registration_deadline,
        max_seats=ev.max_seats,
        current_seats=live_seats,
        drl_points=ev.drl_points,
        target_audience=ev.target_audience,
        status=ev.status,
        effective_status=eff_status,
        attendance_mode=getattr(ev, "attendance_mode", None) or "kiosk_qr",
        midcheck_enabled=bool(getattr(ev, "midcheck_enabled", False)),
        agendas=agendas,
    )


@router.get("/{event_id}", response_model=EventResponse)
def get_event_detail(
    event_id: str,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Retrieves full event details for authenticated users with strict locked/cancelled isolation (SEC-13)."""
    ev = db.query(Event).filter(Event.id == event_id).first()
    if not ev:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Không tìm thấy sự kiện yêu cầu.",
        )

    is_admin = current_user.role == "admin"
    is_owner_btc = current_user.role == "btc" and ev.organizer_id == current_user.id

    if ev.moderation_status == "locked" and not (is_admin or is_owner_btc):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Sự kiện này hiện đang bị tạm khóa bởi Quản trị viên.",
        )
    if ev.status == "cancelled" and not (is_admin or is_owner_btc):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Sự kiện này đã bị hủy.",
        )

    return serialize_event(db, ev, current_user_id=current_user.id, include_agendas=True)


@router.post("/{event_id}/register", response_model=MessageResponse)
def register_event(
    event_id: str,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Allows a student to register for an open event (SEC-14: row-locked with FOR UPDATE)."""
    if current_user.role != "student":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Chỉ tài khoản Sinh viên mới có thể đăng ký tham gia sự kiện.",
        )

    # Global lock order: User (FOR UPDATE) -> Event (FOR UPDATE) -> EventRegistration (FOR UPDATE)
    # Serializes concurrent registrations per student to prevent 2-tab double-registration across
    # overlapping events and closes cancelled->registered re-registration race vs delete_user.
    student_id = current_user.id
    db.rollback()
    locked_user = (
        db.query(User)
        .filter(User.id == student_id, User.is_active == True)  # noqa: E712
        .populate_existing()
        .with_for_update()
        .first()
    )
    if not locked_user:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Tài khoản không tồn tại hoặc đã bị vô hiệu hóa.",
        )
    if locked_user.role != "student":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Chỉ tài khoản Sinh viên mới có thể đăng ký tham gia sự kiện.",
        )
    current_user = locked_user

    ev = db.query(Event).filter(Event.id == event_id).with_for_update().first()
    if not ev:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Sự kiện không tồn tại.")

    now = vn_now()
    eff_status = compute_effective_status(ev, now)

    if ev.moderation_status == "locked" or eff_status == "cancelled":
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Sự kiện hiện đang bị khóa hoặc đã hủy.")

    if eff_status == "ended" or not ev.registration_open:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Sự kiện này đã đóng đăng ký.")

    if ev.registration_deadline and now > ev.registration_deadline:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Đã hết hạn đăng ký tham gia sự kiện này.")

    existing = (
        db.query(EventRegistration)
        .filter(
            EventRegistration.event_id == event_id,
            EventRegistration.user_id == current_user.id,
        )
        .populate_existing()
        .with_for_update()
        .first()
    )

    if existing and existing.status == "registered":
        live_seats = sync_event_seats(db, ev, for_update=True)
        db.commit()
        return MessageResponse(
            message="Bạn đã đăng ký tham gia sự kiện này rồi.",
            data={"is_registered": True, "current_seats": live_seats},
        )

    conflict_ev = find_overlapping_registered_event(db, current_user.id, ev)
    if conflict_ev is not None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=(
                f'Bạn đã đăng ký sự kiện "{conflict_ev.title}" '
                f"({format_overlap_time_range(conflict_ev)}) bị trùng khung giờ với sự kiện này. "
                "Vui lòng hủy đăng ký sự kiện cũ nếu muốn đổi."
            ),
        )

    live_count = count_active_registrations(db, ev.id, for_update=True)
    if live_count >= ev.max_seats:
        raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail="Sự kiện đã đủ số lượng sinh viên tham gia.")

    if existing:
        existing.status = "registered"
        existing.registered_at = now
    else:
        db.add(
            EventRegistration(
                event_id=event_id,
                user_id=current_user.id,
                status="registered",
                registered_at=now,
            )
        )

    try:
        db.flush()
        live_seats = sync_event_seats(db, ev, for_update=True)
        reg_link = f"/student/events/{ev.id}"
        reg_notif = (
            db.query(Notification)
            .filter(
                Notification.user_id == current_user.id,
                Notification.link == reg_link,
                Notification.title == "Đăng ký sự kiện thành công",
            )
            .order_by(Notification.created_at.desc())
            .first()
        )
        if reg_notif:
            reg_notif.event_id = ev.id
            reg_notif.content = f"Bạn đã đăng ký tham gia \"{ev.title}\" tại {ev.location_name}."
            reg_notif.is_read = False
            reg_notif.created_at = now
        else:
            db.add(
                Notification(
                    user_id=current_user.id,
                    event_id=ev.id,
                    target_role="student",
                    title="Đăng ký sự kiện thành công",
                    content=f"Bạn đã đăng ký tham gia \"{ev.title}\" tại {ev.location_name}.",
                    type="primary",
                    link=reg_link,
                    created_at=now,
                )
            )
        record_audit_log(
            db,
            current_user,
            action="Đăng ký tham gia sự kiện",
            target=ev.title,
            detail=f"Mã SK: {ev.id} | Địa điểm: {ev.location_name} | +{ev.drl_points} ĐRL",
            event_id=ev.id,
        )
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Bạn đã đăng ký sự kiện này rồi.",
        )

    return MessageResponse(
        message=f"Đăng ký tham gia '{ev.title}' thành công.",
        data={"is_registered": True, "current_seats": live_seats},
    )


@router.delete("/{event_id}/register", response_model=MessageResponse)
def cancel_event_registration(
    event_id: str,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Allows a student to cancel their registration before start_time & registration_deadline (DEC-02b, LOGIC-04, SEC-14).
    """
    if current_user.role != "student":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Chỉ tài khoản Sinh viên mới có thể hủy đăng ký sự kiện.",
        )

    # Global lock order: User (FOR UPDATE) -> Event (FOR UPDATE) -> EventRegistration (FOR UPDATE)
    student_id = current_user.id
    db.rollback()
    locked_user = (
        db.query(User)
        .filter(User.id == student_id, User.is_active == True)  # noqa: E712
        .populate_existing()
        .with_for_update()
        .first()
    )
    if not locked_user:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Tài khoản không tồn tại hoặc đã bị vô hiệu hóa.",
        )
    if locked_user.role != "student":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Chỉ tài khoản Sinh viên mới có thể hủy đăng ký sự kiện.",
        )
    current_user = locked_user

    ev = db.query(Event).filter(Event.id == event_id).with_for_update().first()
    if not ev:
        raise HTTPException(status_code=status.HTTP_404_NOT_FOUND, detail="Sự kiện không tồn tại.")

    now = vn_now()
    eff_status = compute_effective_status(ev, now)

    if ev.moderation_status == "locked":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Sự kiện hiện đang bị khóa kiểm duyệt, không thể hủy đăng ký.",
        )

    if eff_status in ("ongoing", "ended", "cancelled"):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Sự kiện đang diễn ra, đã kết thúc hoặc bị hủy nên không thể hủy đăng ký.",
        )

    if ev.registration_deadline and now > ev.registration_deadline:
        # BIZ-05: Allow cancelling past registration_deadline (still before start_time & 0 attendance)
        # specifically when the event conflicts with another registered event (e.g., after BTC reschedule / unlock).
        conflict_ev = find_overlapping_registered_event(db, current_user.id, ev)
        if conflict_ev is None:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Đã quá hạn đăng ký (registration_deadline), không thể hủy đăng ký sự kiện này.",
            )

    existing = (
        db.query(EventRegistration)
        .filter(
            EventRegistration.event_id == event_id,
            EventRegistration.user_id == current_user.id,
            EventRegistration.status == "registered",
        )
        .with_for_update()
        .first()
    )

    if not existing:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Bạn chưa đăng ký tham gia sự kiện này.",
        )

    has_att = (
        db.query(Attendance.id)
        .filter(Attendance.event_id == event_id, Attendance.user_id == current_user.id)
        .with_for_update()
        .first()
    )
    if has_att:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Bạn đã có lịch sử điểm danh tại sự kiện này nên không thể hủy đăng ký.",
        )

    existing.status = "cancelled"
    db.flush()
    live_seats = sync_event_seats(db, ev)
    record_audit_log(
        db,
        current_user,
        action="Hủy đăng ký sự kiện",
        target=ev.title,
        detail=f"Mã SK: {ev.id} | Sinh viên tự hủy trước hạn đăng ký.",
        event_id=ev.id,
    )
    db.commit()

    return MessageResponse(
        message=f"Đã hủy đăng ký tham gia '{ev.title}'.",
        data={"is_registered": False, "current_seats": live_seats},
    )
