"""
KMA Hub — Unified Vietnam Time (+07:00) helper for MySQL DATETIME columns.
File: backend/app/core/time_utils.py
"""

from datetime import datetime, timedelta, timezone
from typing import Optional

from sqlalchemy import extract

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


def apply_year_month_filter(query, col, year: Optional[int], month: Optional[int]):
    """
    Applies index-friendly (sargable) half-open date range bounds `[start_dt, end_dt)`
    whenever `year` is specified; falls back to `extract("month", col)` only when `month`
    is requested without a `year`.
    """
    if year is not None and month is not None:
        start_dt = datetime(year, month, 1)
        end_dt = datetime(year + 1, 1, 1) if month == 12 else datetime(year, month + 1, 1)
        return query.filter(col >= start_dt, col < end_dt)
    if year is not None:
        return query.filter(col >= datetime(year, 1, 1), col < datetime(year + 1, 1, 1))
    if month is not None:
        return query.filter(extract("month", col) == month)
    return query
