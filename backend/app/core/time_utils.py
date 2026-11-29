"""
KMA Hub — Unified Vietnam Time (+07:00) helper for MySQL DATETIME columns.
File: backend/app/core/time_utils.py
"""

from datetime import datetime, timedelta, timezone

VN_TZ = timezone(timedelta(hours=7))


def vn_now() -> datetime:
    """Return current Asia/Ho_Chi_Minh (+07:00) timestamp as naive datetime compatible with MySQL DATETIME."""
    return datetime.now(VN_TZ).replace(tzinfo=None)


def to_vn_naive(dt: datetime | None) -> datetime | None:
    """Convert aware datetime to naive Asia/Ho_Chi_Minh (+07:00) datetime; keep naive datetime as VN local."""
    if dt is None:
        return None
    if dt.tzinfo is not None:
        return dt.astimezone(VN_TZ).replace(tzinfo=None)
    return dt


# Backward-compatible alias so all existing models/routers consistently use +07:00
utc_now = vn_now
