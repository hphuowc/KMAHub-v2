"""
KMA Hub — Main Application Entry Point (Hardened SEC-03, SEC-04, SEC-06, SEC-15)
File: backend/app/main.py
"""

import os
from fastapi import FastAPI, Depends, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from sqlalchemy import text
from sqlalchemy.orm import Session

from .core.config import settings
from .core.database import get_db
from .services.uploads import UPLOAD_ROOT, ensure_upload_dirs
from .routers import (
    auth,
    events,
    attendance,
    makeup,
    btc,
    admin,
    notifications,
    media,
)

is_dev = settings.APP_ENV.strip().lower() == "development"

app = FastAPI(
    title="KMA Hub — Hệ thống Quản lý Sự kiện & Điểm danh Sinh viên",
    description="Backend API phục vụ Hệ thống KMA Hub (Học viện Kỹ thuật Mật mã) kết hợp Face AI & GPS Geofencing",
    version="2.1.0",
    # SEC-15: Only expose interactive API docs in development
    docs_url="/api/docs" if is_dev else None,
    redoc_url="/api/redoc" if is_dev else None,
    openapi_url="/api/openapi.json" if is_dev else None,
)

# -----------------------------------------------------------------------------
# SEC-06 & SEC-AUD-02: Streaming ASGI Body-Size Guard (handles both Content-Length
# and Transfer-Encoding: chunked) + Defensive HTTP Security Headers
# -----------------------------------------------------------------------------
MAX_BULK_FACE_BODY_BYTES = 500 * 1024 * 1024  # Bulk student face photos (.zip / folder up to 500MB)
MAX_MAKEUP_BODY_BYTES = 16 * 1024 * 1024  # 3 images x 5MB + multipart overhead
MAX_BULK_IMPORT_BODY_BYTES = 15 * 1024 * 1024  # Excel/CSV up to 10MB + multipart overhead
MAX_ATTENDANCE_BODY_BYTES = 12 * 1024 * 1024  # 2 camera frames x 5MB + overhead
MAX_DEFAULT_UPLOAD_BODY_BYTES = 6 * 1024 * 1024  # 1 image x 5MB + overhead

_SECURITY_HEADERS = [
    (b"x-content-type-options", b"nosniff"),
    (b"x-frame-options", b"DENY"),
    (b"referrer-policy", b"strict-origin-when-cross-origin"),
]


def _resolve_body_limit(path: str) -> int:
    if path.endswith("/admin/faces/bulk"):
        return MAX_BULK_FACE_BODY_BYTES
    if path.endswith("/admin/users/import"):
        return MAX_BULK_IMPORT_BODY_BYTES
    if path.endswith("/makeup/submit"):
        return MAX_MAKEUP_BODY_BYTES
    if path.endswith("/attendance/verify"):
        return MAX_ATTENDANCE_BODY_BYTES
    return MAX_DEFAULT_UPLOAD_BODY_BYTES


class _PayloadTooLargeError(Exception):
    def __init__(self, limit: int):
        self.limit = limit


class SecurityAndSizeGuardMiddleware:
    """Pure ASGI middleware enforcing streaming request body limits & security headers."""

    def __init__(self, app_asgi):
        self.app = app_asgi

    async def __call__(self, scope, receive, send):
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return

        method = (scope.get("method") or "GET").upper()
        path = scope.get("path") or ""
        limit = _resolve_body_limit(path)
        response_started = False
        too_large = False

        async def send_with_headers(message):
            nonlocal response_started
            if too_large:
                return
            if message.get("type") == "http.response.start":
                response_started = True
                headers = list(message.get("headers") or [])
                existing_names = {k.lower() for k, _ in headers}
                for h_name, h_val in _SECURITY_HEADERS:
                    if h_name not in existing_names:
                        headers.append((h_name, h_val))
                message = {**message, "headers": headers}
            await send(message)

        async def send_413_response(max_bytes: int):
            limit_mb = max(1, max_bytes // (1024 * 1024))
            resp = JSONResponse(
                status_code=413,
                content={
                    "detail": f"Kích thước dữ liệu tải lên vượt quá giới hạn cho phép (tối đa {limit_mb}MB cho thao tác này)."
                },
            )
            async def _raw_send_with_headers(message):
                if message.get("type") == "http.response.start":
                    headers = list(message.get("headers") or [])
                    existing_names = {k.lower() for k, _ in headers}
                    for h_name, h_val in _SECURITY_HEADERS:
                        if h_name not in existing_names:
                            headers.append((h_name, h_val))
                    message = {**message, "headers": headers}
                await send(message)
            await resp(scope, receive, _raw_send_with_headers)

        if method in ("POST", "PUT", "PATCH"):
            raw_headers = dict(
                (k.lower(), v) for k, v in (scope.get("headers") or [])
            )
            cl_raw = raw_headers.get(b"content-length")
            if cl_raw is not None:
                try:
                    cl_val = int(cl_raw.decode("ascii").strip())
                except (ValueError, UnicodeDecodeError):
                    cl_val = -1
                if cl_val < 0 or cl_val > limit:
                    await send_413_response(limit)
                    return

            received_bytes = 0

            async def limited_receive():
                nonlocal received_bytes, too_large
                message = await receive()
                if message.get("type") == "http.request":
                    body = message.get("body") or b""
                    received_bytes += len(body)
                    if received_bytes > limit:
                        too_large = True
                        raise _PayloadTooLargeError(limit)
                return message

            try:
                await self.app(scope, limited_receive, send_with_headers)
            except _PayloadTooLargeError:
                too_large = True

            if too_large and not response_started:
                await send_413_response(limit)
            return

        await self.app(scope, receive, send_with_headers)


# Register body-size guard BEFORE CORS so CORSMiddleware stays outermost (413 still gets CORS headers)
app.add_middleware(SecurityAndSizeGuardMiddleware)

# -----------------------------------------------------------------------------
# CORS Middleware (SEC-04: Explicit origins only, wildcard "*" blocked in config.py)
# -----------------------------------------------------------------------------
app.add_middleware(
    CORSMiddleware,
    allow_origins=settings.CORS_ORIGINS,
    allow_credentials=True,
    allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type", "Accept"],
)


# -----------------------------------------------------------------------------
# SEC-03: Public static serving ONLY for event cover banners (/uploads/banners)
# Sensitive images (faces, evidences, attendance) are gated by /api/media/{cat}/{file}
# -----------------------------------------------------------------------------
ensure_upload_dirs()
banners_dir = os.path.join(UPLOAD_ROOT, "banners")
app.mount("/uploads/banners", StaticFiles(directory=banners_dir), name="uploads_banners")

# -----------------------------------------------------------------------------
# API Routers Mounting under settings.API_PREFIX (/api)
# -----------------------------------------------------------------------------
app.include_router(auth.router, prefix=settings.API_PREFIX)
app.include_router(events.router, prefix=settings.API_PREFIX)
app.include_router(attendance.router, prefix=settings.API_PREFIX)
app.include_router(makeup.router, prefix=settings.API_PREFIX)
app.include_router(btc.router, prefix=settings.API_PREFIX)
app.include_router(admin.router, prefix=settings.API_PREFIX)
app.include_router(notifications.router, prefix=settings.API_PREFIX)
app.include_router(media.router, prefix=settings.API_PREFIX)


@app.get("/")
def root():
    return {
        "app": settings.APP_NAME,
        "status": "online",
        "school": "Học viện Kỹ thuật Mật mã (KMA)",
        "docs": "/api/docs" if is_dev else None,
    }


@app.get(f"{settings.API_PREFIX}/health")
def health_check(db: Session = Depends(get_db)):
    """Checks API availability and real MySQL database connectivity."""
    try:
        db.execute(text("SELECT 1"))
        db_status = "connected"
        api_status = "healthy"
    except Exception:
        db_status = "disconnected"
        api_status = "degraded"

    return {
        "status": api_status,
        "environment": settings.APP_ENV,
        "database": db_status,
    }


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(
        "app.main:app",
        host="0.0.0.0",
        port=settings.APP_PORT,
        reload=is_dev,
    )
