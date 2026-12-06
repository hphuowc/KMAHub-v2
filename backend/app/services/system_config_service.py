"""
KMA Hub — Runtime System Config Reader & Audit Log Helper
File: backend/app/services/system_config_service.py
"""

from datetime import datetime
import re
from typing import Dict, Any, Optional, Tuple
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

    hk1_start_month = max(1, min(12, as_int("hk1_start_month", 8)))
    hk1_end_month = max(1, min(12, as_int("hk1_end_month", 12)))
    if ((hk1_end_month % 12) + 1) == hk1_start_month:
        hk1_start_month, hk1_end_month = 8, 12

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
        "hk1_start_month": hk1_start_month,
        "hk1_end_month": hk1_end_month,
        "home_banner_url": raw_banner_url,
        "home_banner_mode": raw_banner_mode,
    }


_SEMESTER_RE = re.compile(r"^(HK[12])\s+(\d{4})-(\d{4})$", re.IGNORECASE)


def _first_of_next_month(year: int, month: int) -> datetime:
    if month == 12:
        return datetime(year + 1, 1, 1)
    return datetime(year, month + 1, 1)


def describe_semester_schedule(hk1_start: int = 8, hk1_end: int = 12) -> Dict[str, Any]:
    hk2_start = (hk1_end % 12) + 1
    hk2_end = ((hk1_start - 2) % 12) + 1
    hk1_wrap = " năm sau" if hk1_end < hk1_start else ""
    hk2_wrap = " năm sau" if hk2_end < hk2_start else ""
    return {
        "hk1_start_month": hk1_start,
        "hk1_end_month": hk1_end,
        "hk2_start_month": hk2_start,
        "hk2_end_month": hk2_end,
        "hk1_label": f"Tháng {hk1_start} – Tháng {hk1_end}{hk1_wrap}",
        "hk2_label": f"Tháng {hk2_start} – Tháng {hk2_end}{hk2_wrap}",
    }


def derive_semester_label(dt: Optional[datetime], hk1_start: int = 8, hk1_end: int = 12) -> str:
    """Computes `HK1 YYYY-(YYYY+1)` or `HK2 YYYY-(YYYY+1)` supporting both normal and cross-year HK1."""
    if not dt:
        return ""
    acad_year = dt.year if dt.month >= hk1_start else (dt.year - 1)
    hk1_end_year = acad_year if hk1_end >= hk1_start else (acad_year + 1)
    hk1_end_excl = _first_of_next_month(hk1_end_year, hk1_end)
    term = "HK1" if dt < hk1_end_excl else "HK2"
    return f"{term} {acad_year}-{acad_year + 1}"


def parse_semester_bounds(
    semester: Optional[str],
    hk1_start: int = 8,
    hk1_end: int = 12,
) -> Optional[Tuple[datetime, datetime]]:
    """
    Parses `HK1 YYYY-(YYYY+1)` or `HK2 YYYY-(YYYY+1)` into `(start_inclusive, end_exclusive)`.
    Returns None when semester is empty or 'all'. Raises ValueError on malformed strings.
    """
    cleaned = (semester or "").strip()
    if not cleaned or cleaned.lower() == "all":
        return None
    m = _SEMESTER_RE.match(cleaned)
    if not m:
        raise ValueError("Định dạng học kỳ không hợp lệ (ví dụ hợp lệ: 'HK1 2025-2026' hoặc 'HK2 2025-2026').")
    term = m.group(1).upper()
    start_year = int(m.group(2))
    end_year = int(m.group(3))
    if end_year != start_year + 1:
        raise ValueError("Năm học phải là hai năm liên tiếp (ví dụ: 'HK1 2025-2026').")

    hk1_start_dt = datetime(start_year, hk1_start, 1)
    hk1_end_year = start_year if hk1_end >= hk1_start else (start_year + 1)
    hk1_end_excl = _first_of_next_month(hk1_end_year, hk1_end)
    if term == "HK1":
        return hk1_start_dt, hk1_end_excl
    hk2_end_excl = datetime(start_year + 1, hk1_start, 1)
    return hk1_end_excl, hk2_end_excl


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
