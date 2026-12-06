"""
KMA Hub — Shared Event Serialization & Seat/Attendance Count Helpers
File: backend/app/services/event_helpers.py
"""

from collections import defaultdict
from typing import Any, Dict, Iterable, List, Optional, Set, Tuple
from fastapi import HTTPException
from sqlalchemy import func, or_
from sqlalchemy.orm import Session

from ..core.time_utils import vn_now
from ..models.models import (
    Category,
    Event,
    EventAgenda,
    EventRegistration,
    Attendance,
    AttendanceChallenge,
    MakeupRequest,
    Notification,
    NotificationRead,
    SystemConfig,
    User,
)
from ..schemas.schemas import EventResponse, AgendaItemSchema, UserResponse
from .system_config_service import record_audit_log
from .uploads import delete_uploaded_file


def safe_delete_event_banner(db: Session, banner_url: Optional[str]) -> None:
    """SEC-H03: Deletes an uploaded banner ONLY when no Event or home_banner_url still references it."""
    if not banner_url or not banner_url.startswith("/uploads/banners/"):
        return
    still_referenced_event = db.query(Event.id).filter(Event.banner_url == banner_url).first() is not None
    if still_referenced_event:
        return
    still_referenced_home = (
        db.query(SystemConfig.id)
        .filter(
            SystemConfig.config_key == "home_banner_url",
            SystemConfig.config_value == banner_url,
        )
        .first()
        is not None
    )
    if not still_referenced_home:
        delete_uploaded_file(banner_url)


def compute_effective_status(ev: Event, now=None) -> str:
    """Computes live status (upcoming / ongoing / ended / cancelled) based on Vietnam time (+07:00)."""
    if ev.status == "cancelled":
        return "cancelled"
    ref = now or vn_now()
    if ref < ev.start_time:
        return "upcoming"
    if ev.start_time <= ref <= ev.end_time:
        return "ongoing"
    return "ended"


def evaluate_admin_event_deletable(
    db: Session,
    ev: Event,
    now=None,
    for_update: bool = False,
) -> Tuple[bool, Optional[str]]:
    """
    Event deletion guard (shared across Admin & BTC):
    - Blocks ongoing events (Admin must lock violating live events instead of deleting).
    - Blocks any event that already has attendance logs or makeup requests (preserves DRL history).
    - Allows deleting unpublished/upcoming events and empty/locked events with zero attendance/makeup.
    - LOW-04: When `for_update=True` (after locking Event FOR UPDATE), uses locking reads on
      Attendance and MakeupRequest so REPEATABLE READ cannot miss newly committed rows.
    """
    effective_status = compute_effective_status(ev, now or vn_now())
    if effective_status == "ongoing":
        return False, "Không thể xóa sự kiện đang diễn ra (hãy dùng Tạm khóa nếu phát hiện vi phạm)."

    att_q = db.query(Attendance.id).filter(Attendance.event_id == ev.id)
    mk_q = db.query(MakeupRequest.id).filter(MakeupRequest.event_id == ev.id)
    if for_update:
        att_q = att_q.with_for_update()
        mk_q = mk_q.with_for_update()

    has_attendance = att_q.first() is not None
    has_makeup = mk_q.first() is not None
    if has_attendance or has_makeup:
        return False, "Không thể xóa sự kiện đã phát sinh dữ liệu điểm danh hoặc đơn điểm danh bù (bảo toàn lịch sử ĐRL)."

    return True, None


def perform_event_deletion(
    db: Session,
    ev: Event,
    actor: User,
    reason: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Unified event deletion helper synchronized between BTC and Admin:
    - Validates deletion eligibility via `evaluate_admin_event_deletable` (with locking reads).
    - Cleans up old event-linked notifications (`NotificationRead` + `Notification`).
    - Notifies all registered students, plus BTC organizer (when deleted by Admin) or active Admins (when deleted by BTC).
    - Deletes `AttendanceChallenge` rows, deletes `Event`, and writes an `AuditLog` entry.
    - Caller MUST commit and invoke `safe_delete_event_banner(db, result["banner_url"])` after commit.
    """
    now = vn_now()
    can_delete, block_reason = evaluate_admin_event_deletable(db, ev, now, for_update=True)
    if not can_delete:
        raise HTTPException(
            status_code=400,
            detail=block_reason or "Sự kiện này không đủ điều kiện để xóa.",
        )

    ev_id = ev.id
    title = ev.title
    organizer_id = ev.organizer_id
    banner_url = ev.banner_url
    clean_reason = (reason or "").strip()[:255]
    reason_suffix = f" | Lý do: {clean_reason}" if clean_reason else ""

    registered_user_ids = [
        r[0]
        for r in db.query(EventRegistration.user_id)
        .filter(
            EventRegistration.event_id == ev_id,
            EventRegistration.status == "registered",
        )
        .all()
    ]

    # MED-02: Escape SQL LIKE wildcards (\, %, _) before matching stale event notifications
    escaped_id = ev_id.replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")
    old_notif_ids = [
        r[0]
        for r in db.query(Notification.id)
        .filter(
            or_(
                Notification.link == f"/student/events/{ev_id}",
                Notification.link == f"/events/{ev_id}",
                Notification.link.like(f"%/events/{escaped_id}", escape="\\"),
                Notification.link.like(f"%/events/{escaped_id}?%", escape="\\"),
                Notification.link.like(f"%/events/{escaped_id}/%", escape="\\"),
                Notification.link.like(f"%?event={escaped_id}", escape="\\"),
                Notification.link.like(f"%?event={escaped_id}&%", escape="\\"),
                Notification.link.like(f"%&event={escaped_id}", escape="\\"),
                Notification.link.like(f"%&event={escaped_id}&%", escape="\\"),
                Notification.link.like(f"%?eventId={escaped_id}", escape="\\"),
                Notification.link.like(f"%?eventId={escaped_id}&%", escape="\\"),
                Notification.link.like(f"%&eventId={escaped_id}", escape="\\"),
                Notification.link.like(f"%&eventId={escaped_id}&%", escape="\\"),
            )
        )
        .all()
    ]
    if old_notif_ids:
        db.query(NotificationRead).filter(
            NotificationRead.notification_id.in_(old_notif_ids)
        ).delete(synchronize_session=False)
        db.query(Notification).filter(
            Notification.id.in_(old_notif_ids)
        ).delete(synchronize_session=False)

    actor_role_label = "Quản trị viên" if actor.role == "admin" else "Ban Tổ Chức"
    for uid in registered_user_ids:
        db.add(
            Notification(
                user_id=uid,
                target_role="student",
                title="Thông báo hủy sự kiện đã đăng ký",
                content=f"Sự kiện \"{title}\" bạn đăng ký đã được {actor_role_label} gỡ bỏ khỏi hệ thống.{reason_suffix}",
                type="warning",
                link="/student/my-events",
                created_at=now,
            )
        )

    if actor.role == "admin" and organizer_id:
        db.add(
            Notification(
                user_id=organizer_id,
                target_role="btc",
                title="Sự kiện đã bị Quản trị viên xóa",
                content=f"Sự kiện \"{title}\" đã được Quản trị viên xóa khỏi hệ thống.{reason_suffix}",
                type="danger",
                link="/btc/events",
                created_at=now,
            )
        )
    elif actor.role == "btc":
        active_admin_ids = [
            r[0]
            for r in db.query(User.id)
            .filter(User.role == "admin", User.is_active == True)  # noqa: E712
            .all()
        ]
        for admin_id in active_admin_ids:
            db.add(
                Notification(
                    user_id=admin_id,
                    target_role="admin",
                    title="BTC đã xóa sự kiện",
                    content=(
                        f"BTC {actor.full_name} đã xóa sự kiện \"{title}\" "
                        f"(Mã SK: {ev_id} | {len(registered_user_ids)} SV đăng ký).{reason_suffix}"
                    ),
                    type="warning",
                    link="/admin/events",
                    created_at=now,
                )
            )

    db.query(AttendanceChallenge).filter(
        AttendanceChallenge.event_id == ev_id
    ).delete(synchronize_session=False)
    db.delete(ev)

    action_name = "Xóa sự kiện (Giám sát Admin)" if actor.role == "admin" else "Xóa sự kiện"
    record_audit_log(
        db,
        actor,
        action=action_name,
        target=title,
        detail=f"Mã SK: {ev_id} | Đã thông báo {len(registered_user_ids)} SV đăng ký{reason_suffix}",
        event_id=None,
    )

    return {
        "event_id": ev_id,
        "title": title,
        "banner_url": banner_url,
        "notified_students": len(registered_user_ids),
    }


def count_active_registrations(db: Session, event_id: str) -> int:
    """Single source of truth for current_seats: COUNT(*) active rows in event_registrations."""
    return (
        db.query(func.count(EventRegistration.id))
        .filter(
            EventRegistration.event_id == event_id,
            EventRegistration.status == "registered",
        )
        .scalar()
        or 0
    )


def evaluate_student_event_drl(
    valid_phases: Iterable[str],
    midcheck_enabled: bool,
    drl_points: int,
    event_blocked: bool = False,
) -> Dict[str, Any]:
    """
    Canonical single source of truth for student DRL completion on an event.
    - 2-phase mode: requires CHECKIN + CHECKOUT.
    - 3-phase mode (`midcheck_enabled=True`): requires CHECKIN + MIDCHECK + CHECKOUT.
    - Blocked events (`moderation_status == "locked"` or `status == "cancelled"`):
      always yield `is_completed=False` and `drl_earned=0`.
    """
    phase_set: Set[str] = set(valid_phases or ())
    required_phases = (
        ["CHECKIN", "MIDCHECK", "CHECKOUT"]
        if bool(midcheck_enabled)
        else ["CHECKIN", "CHECKOUT"]
    )
    completed_phases = [ph for ph in required_phases if ph in phase_set]
    completed_count = len(completed_phases)
    required_count = len(required_phases)
    all_required_done = completed_count == required_count
    if event_blocked:
        is_completed = False
        drl_earned = 0
    else:
        is_completed = all_required_done
        drl_earned = int(drl_points or 0) if all_required_done else 0
    return {
        "required_phases": required_phases,
        "completed_phases": completed_phases,
        "completed_count": completed_count,
        "required_count": required_count,
        "is_completed": is_completed,
        "drl_earned": drl_earned,
    }


def count_valid_attendees(db: Session, event_id: str, midcheck_enabled: bool = False) -> int:
    """
    LOGIC-02 / R2-DEC-04: Counts distinct students who completed BOTH valid CHECKIN
    AND valid CHECKOUT (plus MIDCHECK if event has `midcheck_enabled=True`).
    """
    required_phases = ["CHECKIN", "MIDCHECK", "CHECKOUT"] if midcheck_enabled else ["CHECKIN", "CHECKOUT"]
    subq = (
        db.query(Attendance.user_id)
        .filter(
            Attendance.event_id == event_id,
            Attendance.is_valid == True,  # noqa: E712
            Attendance.check_type.in_(required_phases),
        )
        .group_by(Attendance.user_id)
        .having(func.count(func.distinct(Attendance.check_type)) == len(required_phases))
        .subquery()
    )
    return db.query(func.count()).select_from(subq).scalar() or 0


def sync_event_seats(db: Session, ev: Event) -> int:
    """Keeps events.current_seats column strictly equal to COUNT(*) active registrations."""
    live = count_active_registrations(db, ev.id)
    ev.current_seats = live
    return live


def serialize_event(
    db: Session,
    ev: Event,
    current_user_id: Optional[str] = None,
    include_agendas: bool = True,
    include_delete_meta: bool = False,
) -> EventResponse:
    now = vn_now()
    effective_status = compute_effective_status(ev, now)
    live_seats = count_active_registrations(db, ev.id)
    ev_disqualified = (ev.moderation_status == "locked") or (effective_status == "cancelled")
    attended = (
        0
        if ev_disqualified
        else count_valid_attendees(db, ev.id, bool(getattr(ev, "midcheck_enabled", False)))
    )

    can_delete_val = None
    delete_block_reason_val = None
    if include_delete_meta:
        can_delete_val, delete_block_reason_val = evaluate_admin_event_deletable(db, ev, now)

    is_reg = False
    if current_user_id:
        is_reg = (
            db.query(EventRegistration.id)
            .filter(
                EventRegistration.event_id == ev.id,
                EventRegistration.user_id == current_user_id,
                EventRegistration.status == "registered",
            )
            .first()
            is not None
        )

    agendas = []
    if include_agendas:
        agendas = [
            AgendaItemSchema(
                time_slot=a.time_slot,
                title=a.title,
                description=a.description,
                order_index=a.order_index,
            )
            for a in ev.agendas
        ]

    reg_open = (
        bool(ev.registration_open)
        and (ev.moderation_status != "locked")
        and (effective_status != "ended")
        and (effective_status != "cancelled")
    )
    if ev.registration_deadline and now > ev.registration_deadline:
        reg_open = False

    raw_manual = getattr(ev, "manual_phase", None)
    raw_manual_exp = getattr(ev, "manual_phase_expires_at", None)
    if raw_manual and raw_manual_exp and raw_manual_exp < now:
        raw_manual = None
        raw_manual_exp = None

    return EventResponse(
        id=ev.id,
        title=ev.title,
        category_id=ev.category_id,
        category_slug=ev.category.slug if ev.category and ev.category.slug else "hoithao",
        category_name=ev.category.name if ev.category else "Sự kiện KMA",
        organizer_id=ev.organizer_id,
        organizer_name=ev.organizer_name,
        target_audience=ev.target_audience,
        location_id=ev.location_id,
        location_name=ev.location_name,
        latitude=float(ev.latitude),
        longitude=float(ev.longitude),
        radius_meters=ev.radius_meters,
        start_time=ev.start_time,
        end_time=ev.end_time,
        registration_deadline=ev.registration_deadline,
        drl_points=ev.drl_points,
        max_seats=ev.max_seats,
        current_seats=live_seats,
        attended_count=attended,
        description=ev.description,
        banner_url=ev.banner_url,
        status=effective_status,
        moderation_status=ev.moderation_status or "approved",
        registration_open=reg_open,
        attendance_mode=getattr(ev, "attendance_mode", None) or "kiosk_qr",
        midcheck_enabled=bool(getattr(ev, "midcheck_enabled", False)),
        manual_phase=raw_manual,
        manual_phase_expires_at=raw_manual_exp,
        is_registered=is_reg,
        can_delete=can_delete_val,
        delete_block_reason=delete_block_reason_val,
        agendas=agendas,
    )


def serialize_events_batch(
    db: Session,
    events: List[Event],
    current_user_id: Optional[str] = None,
    include_agendas: bool = True,
    include_delete_meta: bool = False,
) -> List[EventResponse]:
    """
    Batch-serializes a list of Event rows using O(1) grouped SQL queries instead of
    O(7N) per-row N+1 queries (saves >90% DB round-trips at scale).
    """
    if not events:
        return []

    now = vn_now()
    event_ids = [ev.id for ev in events]
    cat_ids = list({ev.category_id for ev in events if ev.category_id is not None})

    # 1. Batch category lookup
    cat_map = {}
    if cat_ids:
        for c in db.query(Category.id, Category.slug, Category.name).filter(Category.id.in_(cat_ids)).all():
            cat_map[c[0]] = (c[1] or "hoithao", c[2] or "Sự kiện KMA")

    # 2. Batch active registration counts
    seat_map = {
        row[0]: int(row[1] or 0)
        for row in db.query(EventRegistration.event_id, func.count(EventRegistration.id))
        .filter(
            EventRegistration.event_id.in_(event_ids),
            EventRegistration.status == "registered",
        )
        .group_by(EventRegistration.event_id)
        .all()
    }

    # 3. Batch valid attendance phase sets per (event_id, user_id) via SQL GROUP BY
    valid_phases_by_event_user: dict[str, dict[str, set[str]]] = defaultdict(lambda: defaultdict(set))
    for eid, uid, ctype in (
        db.query(Attendance.event_id, Attendance.user_id, Attendance.check_type)
        .filter(
            Attendance.event_id.in_(event_ids),
            Attendance.is_valid == True,  # noqa: E712
        )
        .group_by(Attendance.event_id, Attendance.user_id, Attendance.check_type)
        .all()
    ):
        valid_phases_by_event_user[eid][uid].add(ctype)

    # 4. Batch current user registration membership
    user_reg_eids: set[str] = set()
    if current_user_id:
        user_reg_eids = {
            row[0]
            for row in db.query(EventRegistration.event_id)
            .filter(
                EventRegistration.event_id.in_(event_ids),
                EventRegistration.user_id == current_user_id,
                EventRegistration.status == "registered",
            )
            .all()
        }

    # 5. Batch agendas
    agendas_by_event: dict[str, List[AgendaItemSchema]] = defaultdict(list)
    if include_agendas:
        for ag in (
            db.query(EventAgenda)
            .filter(EventAgenda.event_id.in_(event_ids))
            .order_by(EventAgenda.order_index.asc(), EventAgenda.id.asc())
            .all()
        ):
            agendas_by_event[ag.event_id].append(
                AgendaItemSchema(
                    time_slot=ag.time_slot,
                    title=ag.title,
                    description=ag.description,
                    order_index=ag.order_index,
                )
            )

    # 6. Optional batch delete eligibility checks
    has_att_eids: set[str] = set()
    has_mk_eids: set[str] = set()
    if include_delete_meta:
        has_att_eids = {
            row[0]
            for row in db.query(Attendance.event_id)
            .filter(Attendance.event_id.in_(event_ids))
            .distinct()
            .all()
        }
        has_mk_eids = {
            row[0]
            for row in db.query(MakeupRequest.event_id)
            .filter(MakeupRequest.event_id.in_(event_ids))
            .distinct()
            .all()
        }

    results: List[EventResponse] = []
    for ev in events:
        effective_status = compute_effective_status(ev, now)
        live_seats = seat_map.get(ev.id, 0)
        midcheck = bool(getattr(ev, "midcheck_enabled", False))
        required = {"CHECKIN", "MIDCHECK", "CHECKOUT"} if midcheck else {"CHECKIN", "CHECKOUT"}
        user_phases = valid_phases_by_event_user.get(ev.id)
        ev_disqualified = (ev.moderation_status == "locked") or (effective_status == "cancelled")
        attended = (
            0
            if ev_disqualified
            else (
                sum(1 for phases in user_phases.values() if required.issubset(phases))
                if user_phases
                else 0
            )
        )

        can_delete_val = None
        delete_block_reason_val = None
        if include_delete_meta:
            if effective_status == "ongoing":
                can_delete_val = False
                delete_block_reason_val = (
                    "Không thể xóa sự kiện đang diễn ra (hãy dùng Tạm khóa nếu phát hiện vi phạm)."
                )
            elif ev.id in has_att_eids or ev.id in has_mk_eids:
                can_delete_val = False
                delete_block_reason_val = (
                    "Không thể xóa sự kiện đã phát sinh dữ liệu điểm danh hoặc đơn điểm danh bù (bảo toàn lịch sử ĐRL)."
                )
            else:
                can_delete_val = True

        reg_open = (
            bool(ev.registration_open)
            and (ev.moderation_status != "locked")
            and (effective_status != "ended")
            and (effective_status != "cancelled")
        )
        if ev.registration_deadline and now > ev.registration_deadline:
            reg_open = False

        raw_manual = getattr(ev, "manual_phase", None)
        raw_manual_exp = getattr(ev, "manual_phase_expires_at", None)
        if raw_manual and raw_manual_exp and raw_manual_exp < now:
            raw_manual = None
            raw_manual_exp = None

        cat_slug, cat_name = cat_map.get(ev.category_id, ("hoithao", "Sự kiện KMA"))

        results.append(
            EventResponse(
                id=ev.id,
                title=ev.title,
                category_id=ev.category_id,
                category_slug=cat_slug,
                category_name=cat_name,
                organizer_id=ev.organizer_id,
                organizer_name=ev.organizer_name,
                target_audience=ev.target_audience,
                location_id=ev.location_id,
                location_name=ev.location_name,
                latitude=float(ev.latitude),
                longitude=float(ev.longitude),
                radius_meters=ev.radius_meters,
                start_time=ev.start_time,
                end_time=ev.end_time,
                registration_deadline=ev.registration_deadline,
                drl_points=ev.drl_points,
                max_seats=ev.max_seats,
                current_seats=live_seats,
                attended_count=attended,
                description=ev.description,
                banner_url=ev.banner_url,
                status=effective_status,
                moderation_status=ev.moderation_status or "approved",
                registration_open=reg_open,
                attendance_mode=getattr(ev, "attendance_mode", None) or "kiosk_qr",
                midcheck_enabled=midcheck,
                manual_phase=raw_manual,
                manual_phase_expires_at=raw_manual_exp,
                is_registered=(ev.id in user_reg_eids),
                can_delete=can_delete_val,
                delete_block_reason=delete_block_reason_val,
                agendas=agendas_by_event.get(ev.id, []) if include_agendas else [],
            )
        )
    return results


def serialize_user(u: User) -> UserResponse:
    """Serializes User including 1:1 Admin-managed face profile status & password policy flag."""
    fp = u.face_profile
    has_face = fp is not None
    return UserResponse(
        id=u.id,
        username=u.username,
        email=u.email,
        full_name=u.full_name,
        role=u.role,
        phone=u.phone,
        avatar_url=(fp.image_url if (u.role == "student" and fp) else u.avatar_url),
        student_code=u.student_code,
        class_name=u.class_name,
        cohort=u.cohort,
        faculty=u.faculty,
        birth_date=u.birth_date,
        unit_code=u.unit_code,
        management_scope=u.management_scope,
        is_active=bool(u.is_active),
        has_face_profile=has_face,
        face_image_url=fp.image_url if fp else None,
        face_updated_at=fp.updated_at if fp else u.face_registered_at,
        must_change_password=bool(u.must_change_password),
        created_at=u.created_at,
    )
