"""
KMA Hub — Main Application Entry Point (Hardened SEC-03, SEC-04, SEC-06, SEC-15)
File: backend/app/main.py
"""

import anyio
import logging
import os
from typing import Optional, Set
from fastapi import FastAPI, Depends, Request
from fastapi.encoders import jsonable_encoder
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from sqlalchemy import text
from sqlalchemy.orm import Session

from .core.config import settings
from .core.database import SessionLocal, get_db
from .core.security import decode_access_token
from .models.models import User
from .services.rate_limiter import is_jti_revoked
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

logger = logging.getLogger(__name__)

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

@app.exception_handler(RequestValidationError)
async def sanitized_validation_exception_handler(request: Request, exc: RequestValidationError):
    """Unconditionally strips `input` echoes from 422 Pydantic responses and stringifies Exception ctx values."""
    _ = request
    sanitized_errors = []
    for err in exc.errors():
        err_copy = dict(err)
        err_copy.pop("input", None)
        ctx = err_copy.get("ctx")
        if isinstance(ctx, dict):
            err_copy["ctx"] = {
                k: (
                    str(v)
                    if isinstance(v, BaseException)
                    else (v.decode("utf-8", errors="replace") if isinstance(v, (bytes, bytearray)) else v)
                )
                for k, v in ctx.items()
            }
        sanitized_errors.append(err_copy)
    return JSONResponse(
        status_code=422,
        content={"detail": jsonable_encoder(sanitized_errors)},
        headers={"Cache-Control": "no-store"},
    )


# -----------------------------------------------------------------------------
# SEC-06, SEC-AUD-02 & SEC-H01: Streaming ASGI Body-Size Guard (handles both
# Content-Length and Transfer-Encoding: chunked) + Pre-Auth Gate on >1MB routes
# + Defensive HTTP Security Headers
# -----------------------------------------------------------------------------
MAX_UNAUTH_BODY_BYTES = 64 * 1024  # 64 KB cap for unauthenticated / wrong-role requests
MAX_ELEVATED_THRESHOLD_BYTES = 1024 * 1024  # 1 MB threshold requiring valid Bearer role
MAX_BULK_FACE_BODY_BYTES = 500 * 1024 * 1024  # Bulk student face photos (.zip / folder up to 500MB)
MAX_MAKEUP_BODY_BYTES = 16 * 1024 * 1024  # 3 images x 5MB + multipart overhead
MAX_BULK_IMPORT_BODY_BYTES = 15 * 1024 * 1024  # Excel/CSV up to 10MB + multipart overhead
MAX_ATTENDANCE_BODY_BYTES = 12 * 1024 * 1024  # 2 camera frames x 5MB + overhead
MAX_DEFAULT_UPLOAD_BODY_BYTES = 6 * 1024 * 1024  # 1 image x 5MB + overhead

_SECURITY_HEADERS = [
    (b"x-content-type-options", b"nosniff"),
    (b"x-frame-options", b"DENY"),
    (b"referrer-policy", b"strict-origin-when-cross-origin"),
    (b"permissions-policy", b"camera=(self), geolocation=(self), microphone=()"),
]


def _resolve_body_limit(path: str) -> int:
    norm_path = (path or "").rstrip("/")
    # F-11: Auth JSON endpoints never need >64KB; capping them at 64KB avoids
    # pre-auth DB checks rejecting chunked /auth/change-password during must_change_password.
    if norm_path.startswith(f"{settings.API_PREFIX}/auth"):
        return MAX_UNAUTH_BODY_BYTES
    if norm_path.endswith("/admin/faces/bulk"):
        return MAX_BULK_FACE_BODY_BYTES
    if norm_path.endswith("/admin/users/import"):
        return MAX_BULK_IMPORT_BODY_BYTES
    if norm_path.endswith("/admin/system-config/home-banner"):
        return MAX_DEFAULT_UPLOAD_BODY_BYTES
    if norm_path.endswith("/btc/events/upload-banner"):
        return MAX_DEFAULT_UPLOAD_BODY_BYTES
    if "/admin/faces/" in norm_path and not norm_path.endswith("/bulk-delete"):
        return MAX_DEFAULT_UPLOAD_BODY_BYTES
    if norm_path.endswith("/makeup/submit"):
        return MAX_MAKEUP_BODY_BYTES
    if norm_path.endswith("/attendance/verify"):
        return MAX_ATTENDANCE_BODY_BYTES
    return MAX_ELEVATED_THRESHOLD_BYTES


def _allowed_roles_for_elevated_path(path: str) -> Set[str]:
    norm_path = (path or "").rstrip("/")
    if "/admin/" in norm_path or norm_path.endswith("/admin"):
        return {"admin"}
    if "/btc/" in norm_path or norm_path.endswith("/btc"):
        return {"btc", "admin"}
    if norm_path.endswith("/makeup/submit") or norm_path.endswith("/attendance/verify"):
        return {"student"}
    return {"student", "btc", "admin"}


def _verify_elevated_user_in_db(
    jti: str,
    user_id: str,
    token_version: int,
    allowed_roles: Set[str],
) -> str:
    """F-05: Single-session DB check verifying JTI denylist + active/unlocked user before >64KB limits."""
    db = SessionLocal()
    try:
        if is_jti_revoked(jti, db=db):
            return "unauth"
        row = (
            db.query(User.role, User.is_active, User.token_version, User.must_change_password)
            .filter(User.id == user_id)
            .first()
        )
        if not row:
            return "unauth"
        db_role, db_active, db_tv, db_must_change = row
        if not bool(db_active):
            return "unauth"
        if int(db_tv or 1) != token_version:
            return "unauth"
        if bool(db_must_change):
            return "must_change_password"
        if (db_role or "").strip().lower() not in allowed_roles:
            return "denied"
        return "ok"
    except Exception as exc:
        logger.warning("Pre-auth elevated body-size DB verification failed: %s", exc)
        return "unauth"
    finally:
        db.close()


async def _check_elevated_auth_status(
    raw_headers: dict,
    path: str,
    scope: Optional[dict] = None,
) -> str:
    """
    Returns:
      - 'ok': valid active user allowed on this elevated path (caches verified tuple in scope['state'])
      - 'unauth': Authorization Bearer header present, but expired/revoked/invalid -> return 401 instead of 413
      - 'must_change_password': valid active user gated by first-login password change -> return 403
      - 'denied': missing/malformed header or forbidden role -> clamp to 64KB
    """
    auth_raw: Optional[bytes] = raw_headers.get(b"authorization")
    if not auth_raw:
        return "denied"
    try:
        auth_str = auth_raw.decode("ascii").strip()
    except UnicodeDecodeError:
        return "denied"
    if not auth_str.lower().startswith("bearer "):
        return "denied"
    token = auth_str[7:].strip()
    if not token:
        return "denied"
    payload = decode_access_token(token)
    if not isinstance(payload, dict):
        return "unauth"
    jti = payload.get("jti")
    user_id = payload.get("sub")
    raw_tv = payload.get("tv")
    if not jti or not user_id or raw_tv is None or isinstance(raw_tv, bool) or payload.get("exp") is None:
        return "unauth"
    try:
        token_version = int(raw_tv)
    except (TypeError, ValueError):
        return "unauth"
    role = (payload.get("role") or "").strip().lower()
    allowed_roles = _allowed_roles_for_elevated_path(path)
    if role not in allowed_roles:
        return "denied"
    verdict = await anyio.to_thread.run_sync(
        _verify_elevated_user_in_db,
        str(jti),
        str(user_id),
        token_version,
        allowed_roles,
    )
    _ = scope
    return verdict


def _make_header_sender(send, *, on_start=None, skip_if=None, is_api_path: bool = False):
    """Wraps an ASGI `send` callable to inject defensive security headers (and default no-store on /api/*)."""

    async def _send(message):
        if skip_if is not None and skip_if():
            return
        if message.get("type") == "http.response.start":
            if on_start is not None:
                on_start()
            headers = list(message.get("headers") or [])
            existing_names = {k.lower() for k, _ in headers}
            for h_name, h_val in _SECURITY_HEADERS:
                if h_name not in existing_names:
                    headers.append((h_name, h_val))
            if is_api_path and b"cache-control" not in existing_names:
                headers.append((b"cache-control", b"no-store"))
            message = {**message, "headers": headers}
        await send(message)

    return _send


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
        path = (scope.get("path") or "").rstrip("/")
        is_api_path = path == settings.API_PREFIX or path.startswith(f"{settings.API_PREFIX}/")
        elevated_limit = _resolve_body_limit(path)
        response_started = False
        too_large = False

        def _mark_started():
            nonlocal response_started
            response_started = True

        raw_header_send = _make_header_sender(send, is_api_path=is_api_path)
        send_with_headers = _make_header_sender(
            send,
            on_start=_mark_started,
            skip_if=lambda: too_large,
            is_api_path=is_api_path,
        )

        async def send_json_error(status_code: int, detail: str, extra_headers: Optional[dict] = None):
            resp = JSONResponse(
                status_code=status_code,
                content={"detail": detail},
                headers=extra_headers,
            )
            await resp(scope, receive, raw_header_send)

        async def send_413_response(max_bytes: int):
            if max_bytes >= 1024 * 1024:
                limit_label = f"{max_bytes // (1024 * 1024)}MB"
            else:
                limit_label = f"{max(1, max_bytes // 1024)}KB"
            await send_json_error(
                413,
                f"Kích thước dữ liệu tải lên vượt quá giới hạn cho phép (tối đa {limit_label} cho thao tác này).",
            )

        if method in ("POST", "PUT", "PATCH", "DELETE"):
            raw_headers = dict(
                (k.lower(), v) for k, v in (scope.get("headers") or [])
            )
            cl_raw = raw_headers.get(b"content-length")
            cl_val: Optional[int] = None
            if cl_raw is not None:
                try:
                    cl_val = int(cl_raw.decode("ascii").strip())
                except (ValueError, UnicodeDecodeError):
                    await send_413_response(MAX_UNAUTH_BODY_BYTES)
                    return
                if cl_val < 0:
                    await send_413_response(MAX_UNAUTH_BODY_BYTES)
                    return

            if cl_val is not None and cl_val <= MAX_UNAUTH_BODY_BYTES:
                # Fast-path: small payloads (<=64KB) never need elevated DB pre-auth
                limit = MAX_UNAUTH_BODY_BYTES
            elif elevated_limit > MAX_UNAUTH_BODY_BYTES:
                auth_state = await _check_elevated_auth_status(raw_headers, path, scope=scope)
                if auth_state == "unauth":
                    await send_json_error(
                        401,
                        "Phiên làm việc hết hạn hoặc đã bị thu hồi. Vui lòng đăng nhập lại.",
                        extra_headers={"WWW-Authenticate": "Bearer"},
                    )
                    return
                if auth_state == "must_change_password":
                    await send_json_error(
                        403,
                        "Bạn cần đổi mật khẩu tạm thời ở lần đăng nhập đầu tiên trước khi sử dụng các chức năng khác.",
                    )
                    return
                limit = elevated_limit if auth_state == "ok" else MAX_UNAUTH_BODY_BYTES
            else:
                limit = elevated_limit

            if cl_val is not None and cl_val > limit:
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
    """Checks API availability and real MySQL database connectivity (OPS-02: HTTP 503 when degraded)."""
    try:
        db.execute(text("SELECT 1"))
        return {
            "status": "healthy",
            "environment": settings.APP_ENV,
            "database": "connected",
        }
    except Exception as exc:
        logger.warning("Database health check failed: %s", exc)
        return JSONResponse(
            status_code=503,
            content={
                "status": "degraded",
                "environment": settings.APP_ENV,
                "database": "disconnected",
            },
        )


if __name__ == "__main__":
    import uvicorn

    uvicorn.run(
        "app.main:app",
        host="0.0.0.0",
        port=settings.APP_PORT,
        reload=is_dev,
    )
