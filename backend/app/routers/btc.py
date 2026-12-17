"""
KMA Hub — Ban Tổ Chức (BTC) Management API Router Aggregator
Composes domain sub-routers under `/btc` while preserving 100% URL & symbol compatibility.
File: backend/app/routers/btc.py
"""

from fastapi import APIRouter

from .btc_modules import (
    events,
    kiosk_registrants,
    reports,
    reviews,
)
from .btc_modules.common import (  # Re-exported for tests & backward compatibility
    _BANNER_UPLOAD_LIMITER,
    _EVENT_CREATE_LIMITER,
    _EVENT_NOTIFY_LIMITER,
    _assert_event_access,
    _assert_event_mutable,
    _assert_kiosk_phase_window,
    _owned_events_query,
    _validate_event_invariants,
    phase_label_vn,
)

router = APIRouter(prefix="/btc", tags=["Ban Tổ Chức (BTC)"])
router.include_router(events.router)
router.include_router(kiosk_registrants.router)
router.include_router(reviews.router)
router.include_router(reports.router)

__all__ = [
    "router",
    "_BANNER_UPLOAD_LIMITER",
    "_EVENT_CREATE_LIMITER",
    "_EVENT_NOTIFY_LIMITER",
    "_assert_event_access",
    "_assert_event_mutable",
    "_assert_kiosk_phase_window",
    "_owned_events_query",
    "_validate_event_invariants",
    "phase_label_vn",
]
