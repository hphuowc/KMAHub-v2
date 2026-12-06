"""
KMA Hub — Modular Admin Domain Sub-Routers Package
File: backend/app/routers/admin_modules/__init__.py
"""

from . import catalog_system, dashboard_logs, events, faces, users

__all__ = [
    "catalog_system",
    "dashboard_logs",
    "events",
    "faces",
    "users",
]
