"""
KMA Hub — Admin Management API Router Aggregator
Composes domain sub-routers under `/admin` while preserving 100% URL compatibility.
File: backend/app/routers/admin.py
"""

from fastapi import APIRouter

from .admin_modules import (
    catalog_system,
    dashboard_logs,
    events,
    faces,
    users,
)

router = APIRouter(prefix="/admin", tags=["Quản trị viên (Admin)"])
router.include_router(dashboard_logs.router)
router.include_router(users.router)
router.include_router(faces.router)
router.include_router(events.router)
router.include_router(catalog_system.router)
