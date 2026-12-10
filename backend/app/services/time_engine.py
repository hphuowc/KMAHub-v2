"""
KMA Hub — Real-time Evaluation Engine (+07:00 Vietnam Time)
Supports both scheduled Check-in/Check-out windows AND BTC 1-click flexible phase control
(CHECKIN / MIDCHECK / CHECKOUT).
File: backend/app/services/time_engine.py
"""

from datetime import datetime, timedelta
from typing import Dict, Any, Optional

from ..core.time_utils import vn_now


def evaluate_attendance_window(
    start_time: datetime,
    end_time: datetime,
    now: Optional[datetime] = None,
    checkin_before_min: int = 30,
    checkin_after_min: int = 30,
    checkout_before_min: int = 30,
    checkout_after_min: int = 30,
    manual_phase: Optional[str] = None,
    manual_phase_expires_at: Optional[datetime] = None,
) -> Dict[str, Any]:
    """
    Evaluates active attendance phase (CHECKIN / MIDCHECK / CHECKOUT / CLOSED).
    BTC 1-click `manual_phase` (when unexpired) takes immediate precedence so BTC can
    open Check-in, 3-minute Midcheck, or 5-15 minute Check-out smoothly even if an event ends early.
    """
    if now is None:
        now = vn_now()

    checkin_open = start_time - timedelta(minutes=checkin_before_min)
    checkin_close = start_time + timedelta(minutes=checkin_after_min)
    checkout_open = end_time - timedelta(minutes=checkout_before_min)
    checkout_close = end_time + timedelta(minutes=checkout_after_min)

    # Prevent CHECKIN / CHECKOUT window overlap for short events by splitting at midpoint
    windows_split = False
    if checkin_close > checkout_open and end_time > start_time:
        midpoint = start_time + (end_time - start_time) / 2
        checkin_close = min(checkin_close, midpoint)
        checkout_open = max(checkout_open, midpoint)
        windows_split = True

    manual_active = (
        manual_phase in ("CHECKIN", "MIDCHECK", "CHECKOUT")
        and manual_phase_expires_at is not None
        and now <= manual_phase_expires_at
    )

    if manual_active:
        in_checkin = manual_phase == "CHECKIN"
        in_midcheck = manual_phase == "MIDCHECK"
        in_checkout = manual_phase == "CHECKOUT"
        active_phase = manual_phase
        remaining_sec = max(0, int((manual_phase_expires_at - now).total_seconds()))
    else:
        in_checkin = (
            (checkin_open <= now < checkin_close)
            if windows_split
            else (checkin_open <= now <= checkin_close)
        )
        in_midcheck = False
        in_checkout = checkout_open <= now <= checkout_close
        if in_checkin:
            active_phase = "CHECKIN"
            remaining_sec = max(0, int((checkin_close - now).total_seconds()))
        elif in_checkout:
            active_phase = "CHECKOUT"
            remaining_sec = max(0, int((checkout_close - now).total_seconds()))
        else:
            active_phase = "CLOSED"
            remaining_sec = 0

    return {
        "in_checkin": in_checkin,
        "in_midcheck": in_midcheck,
        "in_checkout": in_checkout,
        "active_phase": active_phase,
        "manual_active": manual_active,
        "remaining_seconds": remaining_sec,
        "checkin_open": checkin_open,
        "checkin_close": checkin_close,
        "checkout_open": checkout_open,
        "checkout_close": checkout_close,
    }


def evaluate_makeup_window(
    end_time: datetime,
    now: Optional[datetime] = None,
    allowed_hours_after_end: int = 24,
    checkout_window_after: int = 30,
) -> Dict[str, Any]:
    """
    Evaluates whether student can submit a makeup attendance request.
    AC-05 isolation: Must be submitted strictly AFTER the direct check-out window closes
    (`end_time + checkout_window_after` minutes) and WITHIN `allowed_hours_after_end` hours.
    """
    if now is None:
        now = vn_now()

    checkout_after_min = max(0, int(checkout_window_after))
    checkout_close = end_time + timedelta(minutes=checkout_after_min)
    deadline = end_time + timedelta(hours=allowed_hours_after_end)

    if now <= end_time:
        return {
            "allowed": False,
            "code": "EVENT_NOT_ENDED",
            "message": "Chưa đến thời gian điểm danh bù (Sự kiện chưa kết thúc).",
            "deadline": deadline,
            "opens_at": checkout_close,
            "remaining_seconds": 0,
        }

    if now > deadline:
        return {
            "allowed": False,
            "code": "EXPIRED_WINDOW",
            "message": f"Sự kiện đã quá hạn {allowed_hours_after_end} giờ cho phép gửi yêu cầu điểm danh bù.",
            "deadline": deadline,
            "opens_at": checkout_close,
            "remaining_seconds": 0,
        }

    if now <= checkout_close:
        return {
            "allowed": False,
            "code": "CHECKOUT_WINDOW_ACTIVE",
            "message": "Đang trong thời gian Check-out trực tiếp, vui lòng điểm danh trực tiếp hoặc chờ sau khi đóng cửa sổ Check-out.",
            "deadline": deadline,
            "opens_at": checkout_close,
            "remaining_seconds": 0,
        }

    remaining_sec = max(0, int((deadline - now).total_seconds()))
    return {
        "allowed": True,
        "code": "OPEN_WITHIN_WINDOW",
        "message": f"Đủ điều kiện gửi đơn (Trong hạn {allowed_hours_after_end} giờ sau khi kết thúc sự kiện).",
        "deadline": deadline,
        "opens_at": checkout_close,
        "remaining_seconds": remaining_sec,
    }
