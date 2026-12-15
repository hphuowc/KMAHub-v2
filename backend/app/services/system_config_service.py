"""
KMA Hub — Runtime System Config Reader & Audit Log Helper
File: backend/app/services/system_config_service.py
"""

from datetime import datetime
import math
import re
from threading import Lock
import time
from typing import Dict, Any, Optional, Tuple
from sqlalchemy import and_, event, not_, or_
from sqlalchemy.orm import Session

from ..core.config import settings
from ..core.time_utils import vn_now
from ..models.models import SystemConfig, AuditLog, User

_RUNTIME_CONFIG_TTL_SECONDS = 5.0
_RUNTIME_CONFIG_CACHE_MAX_KEYS = 64
_RUNTIME_CONFIG_CACHE_LOCK = Lock()
_RUNTIME_CONFIG_CACHE: Dict[Tuple[int, str], Tuple[float, Dict[str, Any]]] = {}


def invalidate_runtime_config_cache(db: Optional[Session] = None) -> None:
    """Clears the thread-safe runtime config TTL cache immediately after config mutations."""
    with _RUNTIME_CONFIG_CACHE_LOCK:
        if db is None:
            _RUNTIME_CONFIG_CACHE.clear()
            return
        cache_key = _cache_key_for_db(db, check_uncommitted=False)
        if cache_key is None:
            _RUNTIME_CONFIG_CACHE.clear()
        else:
            _RUNTIME_CONFIG_CACHE.pop(cache_key, None)


def _cache_key_for_db(db: Any, check_uncommitted: bool = True) -> Optional[Tuple[int, str]]:
    if not isinstance(db, Session):
        return None
    if check_uncommitted:
        if db.info.get("_system_config_mutated"):
            return None
        if any(isinstance(obj, SystemConfig) for obj in (*db.new, *db.dirty, *db.deleted)):
            return None
    try:
        bind = db.get_bind()
    except Exception:
        return None
    if bind is None:
        return None
    engine_obj = getattr(bind, "engine", bind)
    url_str = str(getattr(engine_obj, "url", ""))
    return (id(engine_obj), url_str)


@event.listens_for(Session, "before_flush")
def _track_system_config_flush(session: Session, flush_context, instances) -> None:
    if any(isinstance(obj, SystemConfig) for obj in (*session.new, *session.dirty, *session.deleted)):
        session.info["_system_config_mutated"] = True


@event.listens_for(Session, "after_commit")
def _invalidate_config_on_commit(session: Session) -> None:
    if session.info.pop("_system_config_mutated", False):
        invalidate_runtime_config_cache(session)


@event.listens_for(Session, "after_rollback")
def _clear_config_mutation_flag(session: Session) -> None:
    session.info.pop("_system_config_mutated", None)


def escape_like(value: str) -> str:
    """SEC-04: Escapes SQL LIKE wildcards (\\, %, _) for safe `.ilike(..., escape='\\\\')`."""
    return (value or "").replace("\\", "\\\\").replace("%", "\\%").replace("_", "\\_")


def get_runtime_config(db: Session) -> Dict[str, Any]:
    """Loads live AI, GPS, Time Window, and Home Banner configs from MySQL `system_configs` (5s TTL cache)."""
    cache_key = _cache_key_for_db(db)
    now_mono = time.monotonic()
    if cache_key is not None:
        with _RUNTIME_CONFIG_CACHE_LOCK:
            cached = _RUNTIME_CONFIG_CACHE.get(cache_key)
            if cached is not None:
                expires_at, cached_cfg = cached
                if now_mono < expires_at:
                    return dict(cached_cfg)
                _RUNTIME_CONFIG_CACHE.pop(cache_key, None)

    rows = db.query(SystemConfig).all()
    raw = {c.config_key: c.config_value for c in rows}

    def as_float(key: str, default: float) -> float:
        try:
            val = float(raw.get(key, default))
            return val if math.isfinite(val) else default
        except (TypeError, ValueError, OverflowError):
            return default

    def as_int(key: str, default: int) -> int:
        try:
            val = float(raw.get(key, default))
            if not math.isfinite(val):
                return default
            return int(val)
        except (TypeError, ValueError, OverflowError):
            return default

    face_threshold = max(0.0, min(100.0, as_float("face_threshold_percent", settings.FACE_MATCH_MIN_PERCENT)))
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

    result = {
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
    if cache_key is not None:
        with _RUNTIME_CONFIG_CACHE_LOCK:
            if len(_RUNTIME_CONFIG_CACHE) >= _RUNTIME_CONFIG_CACHE_MAX_KEYS:
                expired_keys = [
                    k for k, (exp_ts, _) in _RUNTIME_CONFIG_CACHE.items() if exp_ts <= now_mono
                ]
                for k in expired_keys:
                    _RUNTIME_CONFIG_CACHE.pop(k, None)
                if len(_RUNTIME_CONFIG_CACHE) >= _RUNTIME_CONFIG_CACHE_MAX_KEYS:
                    _RUNTIME_CONFIG_CACHE.clear()
            _RUNTIME_CONFIG_CACHE[cache_key] = (
                time.monotonic() + _RUNTIME_CONFIG_TTL_SECONDS,
                dict(result),
            )
    return result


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
