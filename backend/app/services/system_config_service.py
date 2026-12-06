"""
KMA Hub — Runtime System Config Reader & Audit Log Helper
File: backend/app/services/system_config_service.py
"""

from typing import Dict, Any, Optional
from sqlalchemy import and_, not_, or_
from sqlalchemy.orm import Session

from ..core.config import settings
from ..core.time_utils import vn_now
from ..models.models import SystemConfig, AuditLog, User


def escape_like(value: str) -> str:
    """SEC-04: Escapes SQL LIKE wildcards (\\, %, _) for safe `.ilike(..., escape='\\\\')`."""
    return (value or "").replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def get_runtime_config(db: Session) -> Dict[str, Any]:
    """Loads live AI, GPS, Time Window, and Home Banner configs from MySQL `system_configs`."""
    rows = db.query(SystemConfig).all()
    raw = {c.config_key: c.config_value for c in rows}

    def as_float(key: str, default: float) -> float:
        try:
            return float(raw.get(key, default))
        except (TypeError, ValueError):
            return default

    def as_int(key: str, default: int) -> int:
        try:
            return int(float(raw.get(key, default)))
        except (TypeError, ValueError):
            return default

    face_threshold = max(50.0, min(60.0, as_float("face_threshold_percent", settings.FACE_MATCH_MIN_PERCENT)))
    default_radius = max(20, min(500, as_int("default_radius", settings.DEFAULT_GPS_RADIUS_METERS)))
    max_gps_acc = max(10.0, min(500.0, as_float("max_gps_acc", 100.0)))
    checkin_window_before = max(5, min(180, as_int("checkin_window_before", settings.CHECKIN_BEFORE_START_MIN)))
    checkin_window_after = max(5, min(180, as_int("checkin_window_after", settings.CHECKIN_AFTER_START_MIN)))
    checkout_window_before = max(5, min(180, as_int("checkout_window_before", settings.CHECKOUT_BEFORE_END_MIN)))
    checkout_window_after = max(5, min(180, as_int("checkout_window_after", settings.CHECKOUT_AFTER_END_MIN)))
    makeup_hours_after_end = max(1, min(168, as_int("makeup_hours_after_end", settings.MAKEUP_AFTER_END_HOURS)))

    raw_banner_url = (raw.get("home_banner_url") or "").strip()
    raw_banner_mode = (raw.get("home_banner_mode") or "overlay").strip().lower()
    if raw_banner_mode not in ("overlay", "image_only"):
        raw_banner_mode = "overlay"

    return {
        "ai_model": raw.get("ai_model", "InsightFace ArcFace"),
        "face_threshold_percent": face_threshold,
        "min_face_res": raw.get("min_face_res", "150 x 150 px"),
        "default_radius": default_radius,
        "max_gps_acc": max_gps_acc,
        "checkin_window_before": checkin_window_before,
        "checkin_window_after": checkin_window_after,
        "checkout_window_before": checkout_window_before,
        "checkout_window_after": checkout_window_after,
        "makeup_hours_after_end": makeup_hours_after_end,
        "home_banner_url": raw_banner_url,
        "home_banner_mode": raw_banner_mode,
    }


def apply_audit_action_group_filter(query, action_group: Optional[str]):
    """Applies standardized action_group keyword filtering on AuditLog.action."""
    group = (action_group or "").strip().lower()
    if not group or group == "all":
        return query

    if group == "account":
        return query.filter(
            or_(
                AuditLog.action.ilike("%đăng nhập%"),
                AuditLog.action.ilike("%đăng xuất%"),
                AuditLog.action.ilike("%mật khẩu%"),
                AuditLog.action.ilike("%tài khoản%"),
                AuditLog.action.ilike("%khuôn mặt%"),
            )
        )
    if group == "event":
        return query.filter(
            and_(
                AuditLog.action.ilike("%sự kiện%"),
                not_(AuditLog.action.ilike("%danh mục%")),
            )
        )
    if group == "makeup":
        return query.filter(
            or_(
                AuditLog.action.ilike("%điểm danh bù%"),
                AuditLog.action.ilike("%đơn bù%"),
            )
        )
    if group == "attendance":
        return query.filter(
            and_(
                or_(
                    AuditLog.action.ilike("%điểm danh%"),
                    AuditLog.action.ilike("%phiên%"),
                ),
                not_(AuditLog.action.ilike("%bù%")),
            )
        )
    if group == "system":
        return query.filter(
            or_(
                AuditLog.action.ilike("%cấu hình%"),
                AuditLog.action.ilike("%banner%"),
                AuditLog.action.ilike("%danh mục%"),
                AuditLog.action.ilike("%địa điểm%"),
            )
        )
    return query


def record_audit_log(
    db: Session,
    actor: Optional[User],
    action: str,
    target: str,
    detail: str = "",
    event_id: Optional[str] = None,
) -> None:
    """Appends an immutable audit log row into MySQL `audit_logs`."""
    entry = AuditLog(
        actor_id=actor.id if actor else None,
        actor_label=(actor.email or actor.username) if actor else "system",
        actor_role=(actor.role if actor and actor.role in ("student", "btc", "admin") else "system"),
        event_id=event_id,
        action=action[:150],
        target=target[:255],
        detail=detail,
        created_at=vn_now(),
    )
    db.add(entry)
