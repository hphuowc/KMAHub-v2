"""
KMA Hub — Shared Event Serialization & Seat/Attendance Count Helpers
File: backend/app/services/event_helpers.py
"""

from collections import defaultdict
from datetime import timedelta
import logging
from typing import Any, Dict, Iterable, List, Optional, Set, Tuple
from fastapi import HTTPException
from sqlalchemy import and_, func, inspect as sa_inspect, or_
from sqlalchemy.orm import Session

logger = logging.getLogger(__name__)

from ..core.time_utils import vn_now
from ..models.models import (
    Category,
    Event,
    EventAgenda,
    EventRegistration,
    Attendance,
    AttendanceChallenge,
    MakeupEvidence,
    MakeupRequest,
    Notification,
    NotificationRead,
    SystemConfig,
    User,
)
from ..schemas.schemas import EventResponse, AgendaItemSchema, UserResponse
from .system_config_service import get_runtime_config, record_audit_log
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


LOCKED_AFTER_ACTIVITY_FIELDS: Tuple[str, ...] = (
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

LOCKED_DURING_LIVE_WINDOW_FIELDS: Tuple[str, ...] = (
    "start_time",
    "end_time",
    "drl_points",
    "midcheck_enabled",
    "attendance_mode",
)


def compute_event_locked_fields(
    event: Event,
    has_attendance_activity: bool,
    effective_status: str,
    *,
    now=None,
    checkin_window_before: int = 30,
) -> List[str]:
    """
    Canonical lock-field calculation matching `btc_modules/events.py` `update_event`:
    - 13 core fields locked when ended/cancelled or any attendance/makeup activity exists.
    - 5 live-window fields locked when ongoing or inside the check-in window.
    """
    if effective_status in ("ended", "cancelled") or bool(has_attendance_activity):
        return list(LOCKED_AFTER_ACTIVITY_FIELDS)

    ref_now = now or vn_now()
    checkin_open = (
        event.start_time - timedelta(minutes=int(checkin_window_before))
        if getattr(event, "start_time", None) is not None
        else None
    )
    in_live_window = effective_status == "ongoing" or (
        checkin_open is not None and ref_now >= checkin_open
    )
    if in_live_window:
        return list(LOCKED_DURING_LIVE_WINDOW_FIELDS)
    return []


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


def _get_live_window_delete_block_reason(
    ev: Event,
    ref_now,
    cfg: Dict[str, Any],
) -> Optional[str]:
    """
    Blocks deleting an active (non-cancelled, non-locked) event while students can still
    attend: inside `[start_time - checkin_window_before, end_time + checkout_window_after]`
    OR while an unexpired `manual_phase` is active.
    """
    if ev.status == "cancelled" or ev.moderation_status == "locked":
        return None

    effective_status = compute_effective_status(ev, ref_now)
    if effective_status == "ongoing":
        return "Không thể xóa sự kiện đang diễn ra (hãy dùng Tạm khóa nếu phát hiện vi phạm)."

    checkin_before = int(cfg.get("checkin_window_before", 30))
    checkout_after = int(cfg.get("checkout_window_after", 30))
    if ev.start_time is not None and ev.end_time is not None:
        window_open = ev.start_time - timedelta(minutes=checkin_before)
        window_close = ev.end_time + timedelta(minutes=checkout_after)
        if window_open <= ref_now <= window_close:
            return "Không thể xóa sự kiện đang trong khung thời gian điểm danh (hãy dùng Tạm khóa nếu phát hiện vi phạm)."

    raw_manual = getattr(ev, "manual_phase", None)
    raw_manual_exp = getattr(ev, "manual_phase_expires_at", None)
    if (
        raw_manual in ("CHECKIN", "MIDCHECK", "CHECKOUT")
        and raw_manual_exp is not None
        and ref_now <= raw_manual_exp
    ):
        return "Không thể xóa sự kiện đang mở phiên điểm danh thủ công (hãy đóng phiên hoặc dùng Tạm khóa trước)."

    return None


def evaluate_admin_event_deletable(
    db: Session,
    ev: Event,
    now=None,
    for_update: bool = False,
) -> Tuple[bool, Optional[str]]:
    """
    Event deletion guard (shared across Admin & BTC):
    - Blocks ongoing events, events inside the live attendance window
      `[start_time - checkin_window_before, end_time + checkout_window_after]`,
      or events with an unexpired `manual_phase` (unless cancelled or Admin-locked).
    - Blocks any event that already has attendance logs or makeup requests (preserves DRL history).
    - Allows deleting unpublished/upcoming events and empty/locked/cancelled events with zero attendance/makeup.
    - LOW-04: When `for_update=True` (after locking Event FOR UPDATE), uses locking reads on
      Attendance and MakeupRequest so REPEATABLE READ cannot miss newly committed rows.
    """
    ref_now = now or vn_now()
    runtime_cfg = get_runtime_config(db)
    window_block_reason = _get_live_window_delete_block_reason(ev, ref_now, runtime_cfg)
    if window_block_reason:
        return False, window_block_reason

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
    force: bool = False,
) -> Dict[str, Any]:
    """
    Unified event deletion helper synchronized between BTC and Admin:
    - Validates deletion eligibility via `evaluate_admin_event_deletable` (with locking reads).
    - Only Admin (`actor.role == "admin"`) may pass `force=True` to force-delete events that
      are ongoing or already have attendance logs / makeup requests (e.g., cleaning up test events).
    - Cleans up old event-linked notifications (`NotificationRead` + `Notification`).
    - Collects all attendance frames & makeup evidence files so caller can delete them after commit.
    - Notifies all registered students, plus BTC organizer (when deleted by Admin) or active Admins (when deleted by BTC).
    - Deletes `AttendanceChallenge` rows, deletes `Event`, and writes an `AuditLog` entry.
    - Caller MUST commit and invoke `safe_delete_event_banner` + `delete_uploaded_file` after commit.
    """
    now = vn_now()
    allow_force = bool(force and actor.role == "admin")
    can_delete, block_reason = evaluate_admin_event_deletable(db, ev, now, for_update=True)
    if not can_delete and not allow_force:
        raise HTTPException(
            status_code=400,
            detail=block_reason or "Sự kiện này không đủ điều kiện để xóa.",
        )

    ev_id = ev.id
    title = ev.title
    organizer_id = ev.organizer_id
    banner_url = ev.banner_url
    clean_reason = (reason or "").strip()[:255]
    if allow_force and not can_delete and not clean_reason:
        raise HTTPException(
            status_code=400,
            detail="Vui lòng nhập lý do khi xóa cưỡng bức sự kiện đã phát sinh dữ liệu.",
        )
    reason_suffix = f" | Lý do: {clean_reason}" if clean_reason else ""

    media_files_to_delete: List[str] = []
    attendance_deleted = 0
    makeup_deleted = 0
    if allow_force:
        att_rows = (
            db.query(Attendance.captured_image_url, Attendance.frame2_image_url)
            .filter(Attendance.event_id == ev_id)
            .with_for_update()
            .all()
        )
        attendance_deleted = len(att_rows)
        for img1, img2 in att_rows:
            if img1:
                media_files_to_delete.append(img1)
            if img2:
                media_files_to_delete.append(img2)

        mk_ids = [
            r[0]
            for r in db.query(MakeupRequest.id)
            .filter(MakeupRequest.event_id == ev_id)
            .with_for_update()
            .all()
        ]
        makeup_deleted = len(mk_ids)
        if mk_ids:
            ev_img_rows = (
                db.query(MakeupEvidence.image_url)
                .filter(MakeupEvidence.makeup_request_id.in_(mk_ids))
                .with_for_update(read=True)
                .all()
            )
            for (img_url,) in ev_img_rows:
                if img_url:
                    media_files_to_delete.append(img_url)

    reg_status_rows = (
        db.query(EventRegistration.user_id, EventRegistration.status)
        .filter(
            EventRegistration.event_id == ev_id,
            EventRegistration.status.in_(["registered", "waitlisted"]),
        )
        .with_for_update(read=True)
        .all()
    )
    registered_user_ids = [uid for uid, st in reg_status_rows if st == "registered"]
    waitlisted_user_ids = [uid for uid, st in reg_status_rows if st == "waitlisted"]

    # OPS-07 / DB-03: Locking read avoids missing notifications committed after snapshot S0
    old_notif_ids = [
        r[0]
        for r in db.query(Notification.id)
        .filter(
            or_(
                Notification.event_id == ev_id,
                and_(
                    Notification.event_id.is_(None),
                    Notification.link.in_(
                        [
                            f"/student/events/{ev_id}",
                            f"/events/{ev_id}",
                            f"/btc/attendance?eventId={ev_id}",
                        ]
                    ),
                ),
            )
        )
        .with_for_update()
        .all()
    ]
    if old_notif_ids:
        db.query(NotificationRead).filter(
            NotificationRead.notification_id.in_(old_notif_ids)
        ).delete(synchronize_session=False)
        db.query(Notification).filter(
            Notification.id.in_(old_notif_ids)
        ).delete(synchronize_session=False)

    # DB-01: Queue student/BTC/admin notifications for post-commit insertion (after Event(X) lock releases)
    # so `fk_notif_user` shared locks on `users` NEVER deadlock AB-BA with User(X)->Event(X/S) flows!
    pending_notifications: List[Dict[str, Any]] = []
    actor_role_label = "Quản trị viên" if actor.role == "admin" else "Ban Tổ Chức"
    for uid in registered_user_ids:
        pending_notifications.append(
            {
                "user_id": uid,
                "target_role": "student",
                "title": "Thông báo hủy sự kiện đã đăng ký",
                "content": f"Sự kiện \"{title}\" bạn đăng ký đã được {actor_role_label} gỡ bỏ khỏi hệ thống.{reason_suffix}",
                "type": "warning",
                "link": "/student/my-events",
                "created_at": now,
            }
        )
    for uid in waitlisted_user_ids:
        pending_notifications.append(
            {
                "user_id": uid,
                "target_role": "student",
                "title": "Thông báo hủy sự kiện trong danh sách chờ",
                "content": f"Sự kiện \"{title}\" bạn đang xếp hàng chờ đã được {actor_role_label} gỡ bỏ khỏi hệ thống.{reason_suffix}",
                "type": "warning",
                "link": "/student/my-events",
                "created_at": now,
            }
        )

    if actor.role == "admin":
        pending_notifications.append(
            {
                "user_id": None,
                "target_role": "btc",
                "title": "Sự kiện đã bị Quản trị viên xóa",
                "content": f"Sự kiện \"{title}\" đã được Quản trị viên xóa khỏi hệ thống.{reason_suffix}",
                "type": "danger",
                "link": "/btc/events",
                "created_at": now,
            }
        )
    elif actor.role == "btc":
        pending_notifications.append(
            {
                "user_id": None,
                "target_role": "admin",
                "title": "BTC đã xóa sự kiện",
                "content": (
                    f"BTC {actor.full_name} đã xóa sự kiện \"{title}\" "
                    f"(Mã SK: {ev_id} | {len(registered_user_ids)} SV đăng ký).{reason_suffix}"
                ),
                "type": "warning",
                "link": "/admin/events",
                "created_at": now,
            }
        )

    db.query(AttendanceChallenge).filter(
        AttendanceChallenge.event_id == ev_id
    ).delete(synchronize_session=False)
    db.delete(ev)

    is_forced_delete = bool(allow_force and not can_delete)
    if is_forced_delete:
        action_name = "Xóa cưỡng bức sự kiện (Admin)"
        detail_msg = (
            f"Mã SK: {ev_id} | Đã xóa {attendance_deleted} bản ghi điểm danh, "
            f"{makeup_deleted} đơn bù | Đã thông báo {len(registered_user_ids)} SV đăng ký{reason_suffix}"
        )
    else:
        action_name = "Xóa sự kiện (Giám sát Admin)" if actor.role == "admin" else "Xóa sự kiện"
        detail_msg = f"Mã SK: {ev_id} | Đã thông báo {len(registered_user_ids)} SV đăng ký{reason_suffix}"

    record_audit_log(
        db,
        actor,
        action=action_name,
        target=title,
        detail=detail_msg,
        event_id=None,
    )

    return {
        "event_id": ev_id,
        "title": title,
        "banner_url": banner_url,
        "media_files_to_delete": media_files_to_delete,
        "pending_notifications": pending_notifications,
        "attendance_deleted": attendance_deleted,
        "makeup_deleted": makeup_deleted,
        "forced": is_forced_delete,
        "notified_students": len(registered_user_ids),
    }


def flush_post_commit_notifications(db: Session, notif_payloads: List[Dict[str, Any]]) -> None:
    """
    DB-01: Persists queued `Notification` payloads in a separate short transaction AFTER the
    primary Event lock has been released, eliminating AB-BA InnoDB deadlocks on `fk_notif_user`.
    """
    if not notif_payloads:
        return
    try:
        # Insert in deterministic user_id order and skip any user concurrently deleted
        user_ids = sorted({p["user_id"] for p in notif_payloads if p.get("user_id")})
        existing_uids = (
            {row[0] for row in db.query(User.id).filter(User.id.in_(user_ids)).all()}
            if user_ids
            else set()
        )
        for p in sorted(notif_payloads, key=lambda item: str(item.get("user_id") or "")):
            uid = p.get("user_id")
            if uid and uid not in existing_uids:
                continue
            db.add(Notification(**p))
        db.commit()
    except Exception:
        db.rollback()


def build_overlap_conflict_notifications(
    db: Session,
    ev: Event,
    now,
    *,
    title: str = "Cảnh báo trùng lịch sự kiện sau khi đổi giờ",
    reason_prefix: str = "vừa đổi lịch sang",
) -> List[Dict[str, Any]]:
    """Builds post-commit conflict notification dicts for registered students overlapping another active event."""
    if not ev or ev.status == "cancelled" or ev.moderation_status == "locked" or not ev.start_time or not ev.end_time:
        return []
    registered_uids = [
        row[0]
        for row in db.query(EventRegistration.user_id)
        .filter(
            EventRegistration.event_id == ev.id,
            EventRegistration.status == "registered",
        )
        .distinct()
        .all()
    ]
    if not registered_uids:
        return []
    conflict_rows = (
        db.query(EventRegistration.user_id, Event.title, Event.start_time, Event.id)
        .join(Event, Event.id == EventRegistration.event_id)
        .filter(
            EventRegistration.user_id.in_(registered_uids),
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
    first_conflict_by_user: Dict[str, str] = {}
    for stu_uid, other_title, _, _ in conflict_rows:
        if stu_uid not in first_conflict_by_user:
            first_conflict_by_user[stu_uid] = other_title
    range_str = format_overlap_time_range(ev)
    return [
        {
            "user_id": stu_uid,
            "event_id": ev.id,
            "target_role": "student",
            "title": title,
            "content": (
                f'Sự kiện "{ev.title}" {reason_prefix} {range_str}, '
                f'bị trùng khung giờ với sự kiện "{other_title}" bạn đã đăng ký. '
                "Hệ thống chỉ ghi nhận điểm danh & ĐRL cho tối đa 1 sự kiện trong khung giờ trùng — "
                "vui lòng kiểm tra lại tại Sự kiện của tôi."
            ),
            "type": "warning",
            "link": "/student/my-events",
            "created_at": now,
        }
        for stu_uid, other_title in first_conflict_by_user.items()
    ]


def count_active_registrations(
    db: Session,
    event_id: str,
    for_update: bool = False,
) -> int:
    """Single source of truth for current_seats: active rows in event_registrations."""
    if for_update:
        rows = (
            db.query(EventRegistration.id)
            .filter(
                EventRegistration.event_id == event_id,
                EventRegistration.status == "registered",
            )
            .with_for_update(read=True)
            .all()
        )
        return len(rows)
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


def sync_event_seats(db: Session, ev: Event, for_update: bool = True) -> int:
    """Keeps events.current_seats column strictly equal to active registrations."""
    live = count_active_registrations(db, ev.id, for_update=for_update)
    ev.current_seats = live
    return live


def format_overlap_time_range(ev: Event) -> str:
    """Formats an event's [start_time, end_time] concisely for overlap warning/error messages."""
    if not ev or ev.start_time is None or ev.end_time is None:
        return ""
    if ev.start_time.date() == ev.end_time.date():
        return f"{ev.start_time.strftime('%H:%M')} - {ev.end_time.strftime('%H:%M %d/%m/%Y')}"
    if ev.start_time.year == ev.end_time.year:
        return f"{ev.start_time.strftime('%H:%M %d/%m')} - {ev.end_time.strftime('%H:%M %d/%m')}"
    return f"{ev.start_time.strftime('%H:%M %d/%m/%Y')} - {ev.end_time.strftime('%H:%M %d/%m/%Y')}"


def find_overlapping_registered_event(
    db: Session,
    user_id: str,
    target_event: Event,
) -> Optional[Event]:
    """
    Layer-1 schedule overlap guard: returns the earliest conflicting active Event (id != target_event.id)
    where `user_id` currently holds a `registered` EventRegistration and
    `other.start_time < target.end_time AND other.end_time > target.start_time`.
    Back-to-back events (end == start), cancelled events, and admin-locked events do NOT overlap.
    """
    if not target_event or target_event.start_time is None or target_event.end_time is None:
        return None
    return (
        db.query(Event)
        .join(EventRegistration, EventRegistration.event_id == Event.id)
        .filter(
            EventRegistration.user_id == user_id,
            EventRegistration.status == "registered",
            Event.id != target_event.id,
            Event.status != "cancelled",
            Event.moderation_status != "locked",
            Event.start_time < target_event.end_time,
            Event.end_time > target_event.start_time,
        )
        .order_by(Event.start_time.asc(), Event.id.asc())
        .first()
    )


def find_overlapping_participated_event(
    db: Session,
    user_id: str,
    target_event: Event,
    *,
    include_pending: bool = True,
) -> Optional[Event]:
    """
    Layer-2 schedule overlap guard: returns the earliest conflicting active Event (id != target_event.id)
    overlapping [target_event.start_time, target_event.end_time] in which `user_id` already has active participation:
    - When `include_pending=True` (student submission): blocks on VALID/MANUAL_APPROVED/PENDING_REVIEW attendance
      or APPROVED/PENDING_REVIEW makeup.
    - When `include_pending=False` (BTC/Admin approval — BIZ-01): blocks ONLY on confirmed
      VALID/MANUAL_APPROVED attendance or APPROVED makeup, preventing mutual cross-BTC approval deadlocks.
    REJECTED / INVALID rows, cancelled events, admin-locked events, and back-to-back events never block.
    """
    if not target_event or target_event.start_time is None or target_event.end_time is None:
        return None

    att_statuses = (
        ["VALID", "MANUAL_APPROVED", "PENDING_REVIEW"]
        if include_pending
        else ["VALID", "MANUAL_APPROVED"]
    )
    mk_statuses = ["APPROVED", "PENDING_REVIEW"] if include_pending else ["APPROVED"]

    att_exists = (
        db.query(Attendance.id)
        .filter(
            Attendance.event_id == Event.id,
            Attendance.user_id == user_id,
            or_(
                Attendance.validation_status.in_(att_statuses),
                Attendance.is_valid == True,  # noqa: E712
            ),
        )
        .exists()
    )
    makeup_exists = (
        db.query(MakeupRequest.id)
        .filter(
            MakeupRequest.event_id == Event.id,
            MakeupRequest.user_id == user_id,
            MakeupRequest.status.in_(mk_statuses),
        )
        .exists()
    )
    return (
        db.query(Event)
        .filter(
            Event.id != target_event.id,
            Event.status != "cancelled",
            Event.moderation_status != "locked",
            Event.start_time < target_event.end_time,
            Event.end_time > target_event.start_time,
            or_(att_exists, makeup_exists),
        )
        .order_by(Event.start_time.asc(), Event.id.asc())
        .first()
    )


def serialize_event(
    db: Session,
    ev: Event,
    current_user_id: Optional[str] = None,
    include_agendas: bool = True,
    include_delete_meta: bool = False,
) -> EventResponse:
    return serialize_events_batch(
        db,
        [ev],
        current_user_id=current_user_id,
        include_agendas=include_agendas,
        include_delete_meta=include_delete_meta,
    )[0]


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

    # 3. OPS-01b: Batch completed attendance counts directly in SQL via GROUP BY + HAVING
    #    (avoids pulling every (event_id, user_id, check_type) row into Python).
    attended_map: Dict[str, int] = {}
    two_phase_ids: List[str] = []
    three_phase_ids: List[str] = []
    for ev in events:
        if ev.moderation_status == "locked" or compute_effective_status(ev, now) == "cancelled":
            continue
        if bool(getattr(ev, "midcheck_enabled", False)):
            three_phase_ids.append(ev.id)
        else:
            two_phase_ids.append(ev.id)

    if two_phase_ids:
        subq_2 = (
            db.query(
                Attendance.event_id.label("event_id"),
                Attendance.user_id.label("user_id"),
            )
            .join(
                EventRegistration,
                and_(
                    EventRegistration.event_id == Attendance.event_id,
                    EventRegistration.user_id == Attendance.user_id,
                    EventRegistration.status == "registered",
                ),
            )
            .filter(
                Attendance.event_id.in_(two_phase_ids),
                Attendance.is_valid == True,  # noqa: E712
                Attendance.check_type.in_(["CHECKIN", "CHECKOUT"]),
            )
            .group_by(Attendance.event_id, Attendance.user_id)
            .having(func.count(func.distinct(Attendance.check_type)) == 2)
            .subquery()
        )
        for eid, cnt in (
            db.query(subq_2.c.event_id, func.count(subq_2.c.user_id))
            .group_by(subq_2.c.event_id)
            .all()
        ):
            attended_map[eid] = int(cnt or 0)

    if three_phase_ids:
        subq_3 = (
            db.query(
                Attendance.event_id.label("event_id"),
                Attendance.user_id.label("user_id"),
            )
            .join(
                EventRegistration,
                and_(
                    EventRegistration.event_id == Attendance.event_id,
                    EventRegistration.user_id == Attendance.user_id,
                    EventRegistration.status == "registered",
                ),
            )
            .filter(
                Attendance.event_id.in_(three_phase_ids),
                Attendance.is_valid == True,  # noqa: E712
                Attendance.check_type.in_(["CHECKIN", "MIDCHECK", "CHECKOUT"]),
            )
            .group_by(Attendance.event_id, Attendance.user_id)
            .having(func.count(func.distinct(Attendance.check_type)) == 3)
            .subquery()
        )
        for eid, cnt in (
            db.query(subq_3.c.event_id, func.count(subq_3.c.user_id))
            .group_by(subq_3.c.event_id)
            .all()
        ):
            attended_map[eid] = int(cnt or 0)

    # 4. Batch current user registration & waitlist membership + total waitlist counts
    waitlist_map: dict[str, int] = {
        eid: int(cnt or 0)
        for eid, cnt in db.query(EventRegistration.event_id, func.count(EventRegistration.id))
        .filter(
            EventRegistration.event_id.in_(event_ids),
            EventRegistration.status == "waitlisted",
        )
        .group_by(EventRegistration.event_id)
        .all()
    }
    user_reg_eids: set[str] = set()
    user_waitlist_pos_map: dict[str, int] = {}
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
        user_wl_eids = {
            row[0]
            for row in db.query(EventRegistration.event_id)
            .filter(
                EventRegistration.event_id.in_(event_ids),
                EventRegistration.user_id == current_user_id,
                EventRegistration.status == "waitlisted",
            )
            .all()
        }
        if user_wl_eids:
            # Compute exact 1-based FIFO position for each waitlisted event the user is in
            wl_rows = (
                db.query(EventRegistration.event_id, EventRegistration.user_id)
                .filter(
                    EventRegistration.event_id.in_(list(user_wl_eids)),
                    EventRegistration.status == "waitlisted",
                )
                .order_by(
                    EventRegistration.event_id.asc(),
                    EventRegistration.waitlisted_at.asc(),
                    EventRegistration.id.asc(),
                )
                .all()
            )
            pos_counter: dict[str, int] = defaultdict(int)
            for eid, uid in wl_rows:
                pos_counter[eid] += 1
                if uid == current_user_id:
                    user_waitlist_pos_map[eid] = pos_counter[eid]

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

    # 6. Batch attendance/makeup activity & runtime config (used by locked_fields and optional delete meta)
    runtime_cfg: Dict[str, Any] = get_runtime_config(db)
    checkin_window_before = int(runtime_cfg.get("checkin_window_before", 30))
    has_att_eids: set[str] = {
        row[0]
        for row in db.query(Attendance.event_id)
        .filter(Attendance.event_id.in_(event_ids))
        .distinct()
        .all()
    }
    has_mk_eids: set[str] = {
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
        ev_disqualified = (ev.moderation_status == "locked") or (effective_status == "cancelled")
        attended = 0 if ev_disqualified else attended_map.get(ev.id, 0)
        has_activity = (ev.id in has_att_eids) or (ev.id in has_mk_eids)
        locked_fields = compute_event_locked_fields(
            ev,
            has_activity,
            effective_status,
            now=now,
            checkin_window_before=checkin_window_before,
        )

        can_delete_val = None
        delete_block_reason_val = None
        if include_delete_meta:
            window_block_reason = _get_live_window_delete_block_reason(ev, now, runtime_cfg)
            if window_block_reason:
                can_delete_val = False
                delete_block_reason_val = window_block_reason
            elif has_activity:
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
                waitlist_count=waitlist_map.get(ev.id, 0),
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
                is_waitlisted=(ev.id in user_waitlist_pos_map),
                waitlist_position=user_waitlist_pos_map.get(ev.id),
                can_delete=can_delete_val,
                delete_block_reason=delete_block_reason_val,
                locked_fields=locked_fields,
                agendas=agendas_by_event.get(ev.id, []) if include_agendas else [],
            )
        )
    return results


def serialize_user(u: User, *, has_initial_password: Optional[bool] = None) -> UserResponse:
    """Serializes User including 1:1 Admin-managed face profile status & password policy flags."""
    fp = u.face_profile
    has_face = fp is not None
    if has_initial_password is None:
        resolved_has_init_pw = False
        try:
            state = sa_inspect(u)
            if "initial_password_enc" not in state.unloaded:
                resolved_has_init_pw = bool(u.initial_password_enc)
        except Exception:
            resolved_has_init_pw = False
    else:
        resolved_has_init_pw = bool(has_initial_password)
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
        has_initial_password=resolved_has_init_pw,
        created_at=u.created_at,
    )


def promote_waitlist_for_events(
    db: Session,
    event_ids: List[str],
) -> List[tuple[str, str]]:
    """
    Post-commit FIFO auto-promotion for waitlisted students when seats open up
    (cancellation, student lock/delete, or max_seats increase).
    Strictly follows global InnoDB lock order `User (FOR UPDATE) -> Event (FOR UPDATE) -> EventRegistration (FOR UPDATE)`
    in independent short transactions per promotion so it NEVER deadlocks AB-BA with concurrent flows.
    Stops automatically once an event is no longer upcoming, locked/cancelled, closed, past deadline, or full.
    """
    promoted_pairs: List[tuple[str, str]] = []
    unique_eids = sorted({eid for eid in (event_ids or []) if eid})
    if not unique_eids:
        return promoted_pairs

    pending_notifs: List[Dict[str, Any]] = []
    for eid in unique_eids:
        try:
            ev_meta = db.query(Event).filter(Event.id == eid).first()
            if not ev_meta:
                continue
            now = vn_now()
            eff_status = compute_effective_status(ev_meta, now)
            if (
                ev_meta.moderation_status == "locked"
                or eff_status != "upcoming"
                or not bool(ev_meta.registration_open)
                or (ev_meta.registration_deadline and now > ev_meta.registration_deadline)
            ):
                continue

            live_seats_snap = count_active_registrations(db, eid)
            if live_seats_snap >= int(ev_meta.max_seats or 0):
                continue

            candidates = (
                db.query(EventRegistration.id, EventRegistration.user_id)
                .filter(
                    EventRegistration.event_id == eid,
                    EventRegistration.status == "waitlisted",
                )
                .order_by(EventRegistration.waitlisted_at.asc(), EventRegistration.id.asc())
                .all()
            )
            if not candidates:
                continue

            for reg_id, cand_uid in candidates:
                db.rollback()
                now = vn_now()
                # Global lock order: User -> Event -> EventRegistration
                cand_user = (
                    db.query(User)
                    .filter(User.id == cand_uid)
                    .populate_existing()
                    .with_for_update()
                    .first()
                )
                if not cand_user or not bool(cand_user.is_active) or cand_user.role != "student":
                    db.rollback()
                    continue

                locked_ev = (
                    db.query(Event)
                    .filter(Event.id == eid)
                    .populate_existing()
                    .with_for_update()
                    .first()
                )
                if not locked_ev:
                    db.rollback()
                    break

                eff_now = compute_effective_status(locked_ev, now)
                if (
                    locked_ev.moderation_status == "locked"
                    or eff_now != "upcoming"
                    or not bool(locked_ev.registration_open)
                    or (locked_ev.registration_deadline and now > locked_ev.registration_deadline)
                ):
                    db.rollback()
                    break

                live_count = count_active_registrations(db, eid, for_update=True)
                if live_count >= int(locked_ev.max_seats or 0):
                    db.rollback()
                    break

                locked_reg = (
                    db.query(EventRegistration)
                    .filter(
                        EventRegistration.id == reg_id,
                        EventRegistration.event_id == eid,
                        EventRegistration.user_id == cand_uid,
                        EventRegistration.status == "waitlisted",
                    )
                    .populate_existing()
                    .with_for_update()
                    .first()
                )
                if not locked_reg:
                    db.rollback()
                    continue

                # Skip waitlisted student if they now have a conflicting registered event
                if find_overlapping_registered_event(db, cand_uid, locked_ev) is not None:
                    db.rollback()
                    continue

                locked_reg.status = "registered"
                locked_reg.registered_at = now
                locked_reg.waitlisted_at = None
                db.flush()
                sync_event_seats(db, locked_ev, for_update=True)
                record_audit_log(
                    db,
                    cand_user,
                    action="Tự động đôn từ danh sách chờ",
                    target=locked_ev.title,
                    detail=f"Mã SK: {locked_ev.id} | Tự động chuyển từ hàng chờ sang đăng ký chính thức khi có chỗ trống.",
                    event_id=locked_ev.id,
                )
                ev_title = locked_ev.title
                ev_loc = locked_ev.location_name
                db.commit()
                promoted_pairs.append((eid, cand_uid))
                pending_notifs.append(
                    {
                        "user_id": cand_uid,
                        "event_id": eid,
                        "target_role": "student",
                        "title": "Bạn đã được đôn vào danh sách chính thức",
                        "content": f"Có chỗ trống tại sự kiện \"{ev_title}\" ({ev_loc}). Hệ thống đã tự động xác nhận đăng ký chính thức cho bạn!",
                        "type": "success",
                        "link": f"/student/events/{eid}",
                        "created_at": now,
                    }
                )
        except Exception as exc:
            logger.warning("Waitlist auto-promotion skipped for event %s: %s", eid, exc)
            try:
                db.rollback()
            except Exception:
                pass

    if pending_notifs:
        flush_post_commit_notifications(db, pending_notifs)
    return promoted_pairs
