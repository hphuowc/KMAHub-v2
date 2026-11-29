"""
KMA Hub — Runtime System Config Reader & Audit Log Helper
File: backend/app/services/system_config_service.py
"""

from typing import Dict, Any, Optional
from sqlalchemy.orm import Session

from ..core.config import settings
from ..core.time_utils import vn_now
from ..models.models import SystemConfig, AuditLog, User


def get_runtime_config(db: Session) -> Dict[str, Any]:
    """Loads live AI, GPS and Time Window configs from MySQL `system_configs`."""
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
    return {
        "ai_model": raw.get("ai_model", "InsightFace ArcFace"),
        "face_threshold_percent": face_threshold,
        "min_face_res": raw.get("min_face_res", "150 x 150 px"),
        "default_radius": as_float("default_radius", settings.DEFAULT_GPS_RADIUS_METERS),
        "max_gps_acc": as_float("max_gps_acc", 100.0),
        "checkin_window_before": as_int("checkin_window_before", settings.CHECKIN_BEFORE_START_MIN),
        "checkin_window_after": as_int("checkin_window_after", settings.CHECKIN_AFTER_START_MIN),
        "checkout_window_before": as_int("checkout_window_before", settings.CHECKOUT_BEFORE_END_MIN),
        "checkout_window_after": as_int("checkout_window_after", settings.CHECKOUT_AFTER_END_MIN),
        "makeup_hours_after_end": as_int("makeup_hours_after_end", settings.MAKEUP_AFTER_END_HOURS),
    }


def record_audit_log(
    db: Session,
    actor: Optional[User],
    action: str,
    target: str,
    detail: str = "",
) -> None:
    """Appends an immutable audit log row into MySQL `audit_logs`."""
    entry = AuditLog(
        actor_id=actor.id if actor else None,
        actor_label=(actor.email or actor.username) if actor else "system",
        actor_role=(actor.role if actor and actor.role in ("student", "btc", "admin") else "system"),
        action=action[:150],
        target=target[:255],
        detail=detail,
        created_at=vn_now(),
    )
    db.add(entry)
