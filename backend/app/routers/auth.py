"""
KMA Hub — Authentication API Router (Hardened SEC-05, SEC-11, R2-DEC-02)
File: backend/app/routers/auth.py
"""

from datetime import datetime, timedelta, timezone
import hashlib
import secrets
from typing import List, Optional
from urllib.parse import urlparse
import uuid
from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, status
from fastapi.responses import JSONResponse
from fastapi.security import HTTPAuthorizationCredentials
from sqlalchemy.orm import Session
from sqlalchemy import or_

from ..core.config import settings
from ..core.database import get_db
from ..core.time_utils import apply_year_month_filter
from ..core.security import (
    DUMMY_PASSWORD_HASH,
    verify_password,
    get_password_hash,
    create_access_token,
    decode_access_token,
)
from ..core.dependencies import get_current_user, security_scheme
from ..models.models import AuditLog, Event, LoginHistory, RefreshToken, User
from ..schemas.schemas import (
    AuditLogResponse,
    LoginRequest,
    TokenResponse,
    ChangePasswordRequest,
    MessageResponse,
    UserResponse,
    LoginHistoryResponse,
)
from ..services.event_helpers import serialize_user
from ..services.login_history_service import (
    extract_client_ip,
    normalize_ip_for_rate_limit,
    parse_device_label,
    record_login_event,
)
from ..services.rate_limiter import SlidingWindowLimiter, is_jti_revoked, revoke_jti
from ..services.system_config_service import apply_audit_action_group_filter, escape_like, record_audit_log

router = APIRouter(prefix="/auth", tags=["Authentication"])

# -----------------------------------------------------------------------------
# SEC-11, SEC-02 & F-04: Shared bounded sliding-window login brute-force rate limiters
# - Per IP / IPv6 /64 (100 / 5 min) -> accommodates shared KMA campus Wi-Fi NAT
# - Per (IP, raw_username) and (IP, canonical uid) (6 / 5 min) -> prevents alias doubling
# - Progressive per-account burst limiter across IPs (20 / 5 min) -> mitigates distributed brute force
# -----------------------------------------------------------------------------
_IP_LOGIN_LIMITER = SlidingWindowLimiter(window_seconds=300, max_requests=100, max_keys=25000)
_USER_IP_LOGIN_LIMITER = SlidingWindowLimiter(window_seconds=300, max_requests=6, max_keys=25000)
_ACCOUNT_BURST_LIMITER = SlidingWindowLimiter(window_seconds=300, max_requests=20, max_keys=25000)
_CHANGE_PW_LIMITER = SlidingWindowLimiter(window_seconds=300, max_requests=5, max_keys=25000)
_REFRESH_LIMITER = SlidingWindowLimiter(window_seconds=300, max_requests=60, max_keys=25000)
_LOGOUT_LIMITER = SlidingWindowLimiter(window_seconds=300, max_requests=30, max_keys=25000)
_REFRESH_RACE_GRACE_SECONDS = 5.0

_LOCAL_DEV_HOSTS = {"localhost", "127.0.0.1", "::1", "[::1]", "testserver"}


def _utc_now_naive() -> datetime:
    return datetime.now(timezone.utc).replace(tzinfo=None)


def _hash_refresh_token(raw_token: str) -> str:
    return hashlib.sha256(raw_token.encode("utf-8")).hexdigest()


def _should_use_secure_cookie(request: Request) -> bool:
    """
    Sets `Secure` on HTTPS or non-local production hosts.
    Never sets `Secure=True` on plain HTTP localhost / 127.0.0.1 / testserver so local dev & tests work.
    """
    scheme = (request.url.scheme or "").strip().lower()
    forwarded_proto = (request.headers.get("x-forwarded-proto") or "").split(",", 1)[0].strip().lower()
    if scheme == "https" or forwarded_proto == "https":
        return True

    raw_host = (request.headers.get("host") or request.url.hostname or "").strip().lower()
    if raw_host.startswith("["):
        host_only = raw_host.split("]", 1)[0] + "]"
    else:
        host_only = raw_host.split(":", 1)[0]
    if host_only in _LOCAL_DEV_HOSTS:
        return False

    return (settings.APP_ENV or "").strip().lower() == "production"


def _refresh_cookie_path() -> str:
    return f"{settings.API_PREFIX}/auth"


def _set_refresh_cookie(response: Response, request: Request, raw_token: str, remember_me: bool) -> None:
    kwargs = {
        "key": settings.REFRESH_COOKIE_NAME,
        "value": raw_token,
        "httponly": True,
        "samesite": "lax",
        "secure": _should_use_secure_cookie(request),
        "path": _refresh_cookie_path(),
    }
    if remember_me:
        kwargs["max_age"] = int(settings.REFRESH_TOKEN_EXPIRE_DAYS) * 86400
    if settings.COOKIE_DOMAIN:
        kwargs["domain"] = settings.COOKIE_DOMAIN
    response.set_cookie(**kwargs)


def _clear_refresh_cookie(response: Response, request: Request) -> None:
    kwargs = {
        "key": settings.REFRESH_COOKIE_NAME,
        "httponly": True,
        "samesite": "lax",
        "secure": _should_use_secure_cookie(request),
        "path": _refresh_cookie_path(),
    }
    if settings.COOKIE_DOMAIN:
        kwargs["domain"] = settings.COOKIE_DOMAIN
    response.delete_cookie(**kwargs)


def _create_refresh_token_row(
    db: Session,
    user: User,
    request: Request,
    *,
    remember_me: bool,
    family_id: Optional[str] = None,
) -> tuple[str, RefreshToken]:
    raw_token = secrets.token_urlsafe(48)
    now_utc = _utc_now_naive()
    ttl = (
        timedelta(days=int(settings.REFRESH_TOKEN_EXPIRE_DAYS))
        if remember_me
        else timedelta(hours=int(settings.REFRESH_SESSION_EXPIRE_HOURS))
    )
    row = RefreshToken(
        user_id=user.id,
        token_hash=_hash_refresh_token(raw_token),
        family_id=family_id or str(uuid.uuid4()),
        remember_me=bool(remember_me),
        expires_at=now_utc + ttl,
        ip_address=extract_client_ip(request)[:64],
        user_agent=((request.headers.get("user-agent") or "")[:255] or None),
        created_at=now_utc,
    )
    db.add(row)
    db.flush()
    return raw_token, row


def _verify_refresh_csrf(request: Request) -> None:
    """Verifies CSRF via Origin (or Referer fallback) against CORS_ORIGINS or same Host."""
    origin_hdr = (request.headers.get("origin") or "").strip()
    referer_hdr = (request.headers.get("referer") or "").strip()
    candidate = origin_hdr or referer_hdr

    raw_host = (request.headers.get("host") or request.url.hostname or "").strip().lower()
    host_only = raw_host.split("]", 1)[0] + "]" if raw_host.startswith("[") else raw_host.split(":", 1)[0]
    has_non_local_https_cors = any(
        (urlparse(o).scheme or "").lower() == "https"
        and ((urlparse(o).hostname or "").lower() not in _LOCAL_DEV_HOSTS)
        for o in (settings.CORS_ORIGINS or [])
        if o
    )
    is_non_local_prod = (
        (settings.APP_ENV or "").strip().lower() == "production"
        and host_only != "testserver"
        and (host_only not in _LOCAL_DEV_HOSTS or has_non_local_https_cors)
    )

    if not candidate:
        if is_non_local_prod:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Thiếu header nguồn yêu cầu (CSRF Origin/Referer check failed).",
            )
        return

    parsed = urlparse(candidate)
    scheme = (parsed.scheme or "").lower()
    netloc = (parsed.netloc or "").lower()
    if not scheme or not netloc:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Nguồn yêu cầu không hợp lệ (CSRF origin/referer check failed).",
        )

    cand_host = netloc.split("]", 1)[0] + "]" if netloc.startswith("[") else netloc.split(":", 1)[0]
    if is_non_local_prod and cand_host not in _LOCAL_DEV_HOSTS and scheme != "https":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Yêu cầu làm mới phiên trên môi trường công khai bắt buộc sử dụng HTTPS.",
        )

    normalized_origin = f"{scheme}://{netloc}"
    allowed_origins = {o.rstrip("/").lower() for o in (settings.CORS_ORIGINS or []) if o}
    req_host = (request.headers.get("host") or request.url.netloc or "").strip().lower()
    if normalized_origin in allowed_origins or (req_host and netloc == req_host):
        return

    raise HTTPException(
        status_code=status.HTTP_403_FORBIDDEN,
        detail="Nguồn yêu cầu không được phép làm mới phiên đăng nhập.",
    )


def _canonicalize_login_identifier(raw_user: str) -> str:
    """SEC-04: Normalizes institutional aliases (e.g. `ct090236@actvn.edu.vn` -> `ct090236`) before DB lookup."""
    cleaned = (raw_user or "").strip().lower()
    if cleaned.endswith("@actvn.edu.vn"):
        return cleaned[: -len("@actvn.edu.vn")].strip()
    return cleaned


def _refund_pre_lookup_login_slot(client_ip: str, user_key: str) -> None:
    _IP_LOGIN_LIMITER.refund_one(client_ip)
    if user_key:
        _USER_IP_LOGIN_LIMITER.refund_one((client_ip, user_key))
        _ACCOUNT_BURST_LIMITER.refund_one(user_key)


def _consume_login_rate_limit(client_ip: str, user_key: str) -> None:
    _IP_LOGIN_LIMITER.consume(
        client_ip,
        "Quá nhiều lần đăng nhập thất bại từ thiết bị này. Vui lòng thử lại sau vài phút.",
    )
    if user_key:
        try:
            _USER_IP_LOGIN_LIMITER.consume(
                (client_ip, user_key),
                "Bạn đã nhập sai mật khẩu quá nhiều lần từ thiết bị này. Vui lòng chờ 5 phút rồi thử lại.",
            )
        except HTTPException:
            _IP_LOGIN_LIMITER.refund_one(client_ip)
            raise
        try:
            _ACCOUNT_BURST_LIMITER.consume(
                user_key,
                "Bạn đã nhập sai mật khẩu quá nhiều lần. Vui lòng thử lại sau 5 phút.",
            )
        except HTTPException:
            _USER_IP_LOGIN_LIMITER.refund_one((client_ip, user_key))
            _IP_LOGIN_LIMITER.refund_one(client_ip)
            raise


def _consume_canonical_login_rate_limit(client_ip: str, user_key: str, canonical_key: str) -> None:
    try:
        _USER_IP_LOGIN_LIMITER.consume(
            (client_ip, canonical_key),
            "Bạn đã nhập sai mật khẩu quá nhiều lần từ thiết bị này. Vui lòng chờ 5 phút rồi thử lại.",
        )
    except HTTPException:
        _refund_pre_lookup_login_slot(client_ip, user_key)
        raise
    try:
        _ACCOUNT_BURST_LIMITER.consume(
            canonical_key,
            "Bạn đã nhập sai mật khẩu quá nhiều lần. Vui lòng thử lại sau 5 phút.",
        )
    except HTTPException:
        _USER_IP_LOGIN_LIMITER.refund_one((client_ip, canonical_key))
        _refund_pre_lookup_login_slot(client_ip, user_key)
        raise


def _clear_login_failure(client_ip: str, user_key: str, canonical_key: Optional[str] = None) -> None:
    _IP_LOGIN_LIMITER.refund_one(client_ip)
    if user_key:
        _USER_IP_LOGIN_LIMITER.clear((client_ip, user_key))
        _ACCOUNT_BURST_LIMITER.clear(user_key)
    if canonical_key:
        _USER_IP_LOGIN_LIMITER.clear((client_ip, canonical_key))
        _ACCOUNT_BURST_LIMITER.clear(canonical_key)


def _consume_change_pw_rate_limit(user_id: str) -> None:
    _CHANGE_PW_LIMITER.consume(
        user_id,
        "Bạn đã nhập sai mật khẩu hiện tại quá nhiều lần (tối đa 5 lần / 5 phút). Vui lòng thử lại sau.",
    )


def _refund_change_pw_slot(user_id: str) -> None:
    _CHANGE_PW_LIMITER.refund_one(user_id)


def _clear_change_pw_failure(user_id: str) -> None:
    _CHANGE_PW_LIMITER.clear(user_id)


def _issue_user_token(user: User) -> str:
    return create_access_token(
        {
            "sub": user.id,
            "username": user.username,
            "role": user.role,
            "full_name": user.full_name,
            "tv": int(user.token_version or 1),
        }
    )


@router.post("/login", response_model=TokenResponse)
def login(payload: LoginRequest, request: Request, response: Response, db: Session = Depends(get_db)):
    """
    Login endpoint supporting student code, username, or @actvn.edu.vn email.
    - SEC-11: Rate-limited per IP and (IP, account); password verified BEFORE checking
      `is_active` (with constant-time dummy hash check when user does not exist).
    - SEC-05: Embeds `tv` (`token_version`) claim for server-side JWT revocation.
    """
    raw_user = payload.username.strip()
    user_lower = raw_user.lower()
    pre_lookup_key = _canonicalize_login_identifier(raw_user)
    client_ip = extract_client_ip(request)
    rate_limit_ip = normalize_ip_for_rate_limit(client_ip)

    _consume_login_rate_limit(rate_limit_ip, pre_lookup_key)

    user = (
        db.query(User)
        .filter(
            or_(
                User.username == user_lower,
                User.email == user_lower,
                User.student_code == raw_user.upper(),
            ),
        )
        .first()
    )

    if not user:
        # Constant-time dummy bcrypt check to minimize timing enumeration
        verify_password(payload.password, DUMMY_PASSWORD_HASH)
        record_login_event(
            db,
            user=None,
            username_attempted=raw_user,
            request=request,
            status="FAILED",
            detail="Tài khoản không tồn tại",
        )
        db.commit()
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Tên đăng nhập hoặc mật khẩu không chính xác.",
        )

    canonical_key = f"uid:{user.id}"
    _consume_canonical_login_rate_limit(rate_limit_ip, pre_lookup_key, canonical_key)

    user_id = user.id
    orig_hash = user.password_hash
    orig_tv = int(user.token_version or 1)
    orig_is_active = bool(user.is_active)

    if not verify_password(payload.password, orig_hash):
        record_login_event(
            db,
            user=user,
            username_attempted=user.student_code or user.username,
            request=request,
            status="FAILED",
            detail="Nhập sai mật khẩu",
        )
        db.commit()
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Tên đăng nhập hoặc mật khẩu không chính xác.",
        )

    # Close TOCTOU window during bcrypt verification: lock User row and confirm credentials/version unchanged
    db.rollback()
    user = (
        db.query(User)
        .filter(User.id == user_id)
        .populate_existing()
        .with_for_update()
        .first()
    )
    if (
        not user
        or user.password_hash != orig_hash
        or int(user.token_version or 1) != orig_tv
        or (orig_is_active and not bool(user.is_active))
    ):
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Thông tin xác thực đã thay đổi, vui lòng đăng nhập lại.",
        )

    # Checked ONLY AFTER password succeeds (prevents unauthenticated locked-account enumeration)
    if not user.is_active:
        record_login_event(
            db,
            user=user,
            username_attempted=user.student_code or user.username,
            request=request,
            status="LOCKED",
            detail="Tài khoản đang bị khóa",
        )
        db.commit()
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Tài khoản của bạn hiện đang bị khóa. Vui lòng liên hệ Quản trị viên.",
        )

    _clear_login_failure(rate_limit_ip, pre_lookup_key, canonical_key)
    token = _issue_user_token(user)
    remember_me = bool(payload.remember_me)
    raw_refresh_token, _ = _create_refresh_token_row(
        db,
        user,
        request,
        remember_me=remember_me,
    )
    fp = user.face_profile

    device_label = parse_device_label(request.headers.get("user-agent", ""))
    record_login_event(
        db,
        user=user,
        username_attempted=user.student_code or user.username,
        request=request,
        status="SUCCESS",
        detail="Đăng nhập thành công",
    )
    record_audit_log(
        db,
        user,
        action="Đăng nhập hệ thống",
        target=f"{user.student_code or user.username} ({user.full_name})",
        detail=f"IP: {client_ip} | Thiết bị: {device_label}",
    )
    db.commit()

    response.headers["Cache-Control"] = "no-store"
    _set_refresh_cookie(response, request, raw_refresh_token, remember_me=remember_me)
    return TokenResponse(
        access_token=token,
        token_type="Bearer",
        user_id=user.student_code or user.username,
        db_user_id=user.id,
        username=user.username,
        full_name=user.full_name,
        role=user.role,
        email=user.email,
        student_code=user.student_code,
        class_name=user.class_name,
        cohort=user.cohort,
        faculty=user.faculty,
        avatar_url=(fp.image_url if (user.role == "student" and fp) else user.avatar_url),
        has_face_profile=fp is not None,
        face_updated_at=fp.updated_at if fp else None,
        must_change_password=bool(user.must_change_password),
    )


@router.post("/refresh")
def refresh_access_token(
    request: Request,
    response: Response,
    db: Session = Depends(get_db),
):
    """
    Rotates the HttpOnly refresh cookie and returns a short-lived access JWT.
    - Verifies Origin/Referer CSRF check against CORS_ORIGINS / same Host.
    - Detects refresh-token reuse (`revoked_at is not None`) and immediately revokes the entire token family.
    """
    _verify_refresh_csrf(request)
    client_ip = extract_client_ip(request)
    _REFRESH_LIMITER.consume(
        normalize_ip_for_rate_limit(client_ip),
        "Quá nhiều yêu cầu làm mới phiên đăng nhập. Vui lòng thử lại sau ít phút.",
    )

    raw_cookie = (request.cookies.get(settings.REFRESH_COOKIE_NAME) or "").strip()
    if not raw_cookie:
        err_resp = JSONResponse(
            status_code=status.HTTP_401_UNAUTHORIZED,
            content={"detail": "Không tìm thấy phiên làm mới đăng nhập. Vui lòng đăng nhập lại."},
            headers={"Cache-Control": "no-store"},
        )
        _clear_refresh_cookie(err_resp, request)
        return err_resp

    token_hash = _hash_refresh_token(raw_cookie)
    now_utc = _utc_now_naive()
    token_row = (
        db.query(RefreshToken)
        .filter(RefreshToken.token_hash == token_hash)
        .with_for_update()
        .first()
    )
    if not token_row:
        err_resp = JSONResponse(
            status_code=status.HTTP_401_UNAUTHORIZED,
            content={"detail": "Phiên làm mới không hợp lệ hoặc đã hết hạn. Vui lòng đăng nhập lại."},
            headers={"Cache-Control": "no-store"},
        )
        _clear_refresh_cookie(err_resp, request)
        return err_resp

    # Reuse detection with 5-second same-device multi-tab rotation grace window:
    # If a sibling tab rotated this exact token < 5s ago from the same IP+UA and the replacement is still active,
    # return HTTP 409 without revoking the family or clearing the cookie so the racing tab can adopt the new token.
    if token_row.revoked_at is not None:
        req_ip_trunc = (client_ip or "")[:64]
        req_ua_trunc = (request.headers.get("user-agent") or "")[:255]
        elapsed_since_revoke = (now_utc - token_row.revoked_at).total_seconds()
        # Allow small negative delta (-1.5s) because MySQL DATETIME(0) rounds microseconds >= .5s up
        is_recent_tab_race = (
            token_row.replaced_by_id is not None
            and -1.5 <= elapsed_since_revoke <= _REFRESH_RACE_GRACE_SECONDS
            and (token_row.ip_address or "") == req_ip_trunc
            and (token_row.user_agent or "") == req_ua_trunc
        )
        if is_recent_tab_race:
            replacement_active = (
                db.query(RefreshToken.id)
                .filter(
                    RefreshToken.id == token_row.replaced_by_id,
                    RefreshToken.revoked_at.is_(None),
                    RefreshToken.expires_at > now_utc,
                )
                .first()
                is not None
            )
            if replacement_active:
                return JSONResponse(
                    status_code=status.HTTP_409_CONFLICT,
                    content={
                        "detail": "Phiên đang được làm mới ở tab khác, vui lòng thử lại.",
                        "code": "REFRESH_RACE",
                    },
                    headers={"Cache-Control": "no-store"},
                )

        (
            db.query(RefreshToken)
            .filter(
                RefreshToken.family_id == token_row.family_id,
                RefreshToken.revoked_at.is_(None),
            )
            .update({RefreshToken.revoked_at: now_utc}, synchronize_session=False)
        )
        db.commit()
        err_resp = JSONResponse(
            status_code=status.HTTP_401_UNAUTHORIZED,
            content={
                "detail": "Phát hiện tái sử dụng phiên đăng nhập bất thường. Toàn bộ phiên liên quan đã bị thu hồi."
            },
            headers={"Cache-Control": "no-store"},
        )
        _clear_refresh_cookie(err_resp, request)
        return err_resp

    if token_row.expires_at <= now_utc:
        token_row.revoked_at = now_utc
        db.commit()
        err_resp = JSONResponse(
            status_code=status.HTTP_401_UNAUTHORIZED,
            content={"detail": "Phiên đăng nhập đã hết hạn. Vui lòng đăng nhập lại."},
            headers={"Cache-Control": "no-store"},
        )
        _clear_refresh_cookie(err_resp, request)
        return err_resp

    user = db.query(User).filter(User.id == token_row.user_id).first()
    if not user or not user.is_active:
        token_row.revoked_at = now_utc
        db.commit()
        err_resp = JSONResponse(
            status_code=status.HTTP_401_UNAUTHORIZED,
            content={"detail": "Tài khoản không tồn tại hoặc đã bị vô hiệu hóa."},
            headers={"Cache-Control": "no-store"},
        )
        _clear_refresh_cookie(err_resp, request)
        return err_resp

    # Rotate refresh token atomically inside the same family
    new_raw_token, new_row = _create_refresh_token_row(
        db,
        user,
        request,
        remember_me=bool(token_row.remember_me),
        family_id=token_row.family_id,
    )
    token_row.revoked_at = now_utc
    token_row.replaced_by_id = new_row.id
    db.commit()

    fresh_access = _issue_user_token(user)
    user_payload = serialize_user(user).model_dump(mode="json")
    user_payload["user_id"] = user.student_code or user.username
    user_payload["db_user_id"] = user.id

    response.headers["Cache-Control"] = "no-store"
    _set_refresh_cookie(response, request, new_raw_token, remember_me=bool(token_row.remember_me))
    return {
        "access_token": fresh_access,
        "token_type": "bearer",
        "user": user_payload,
    }


@router.get("/me", response_model=UserResponse)
def get_me(current_user: User = Depends(get_current_user)):
    """Returns the authenticated user profile information including Admin-managed face status."""
    return serialize_user(current_user)


@router.post("/change-password", response_model=MessageResponse)
def change_password(
    payload: ChangePasswordRequest,
    request: Request,
    response: Response,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Changes password for the current authenticated user.
    - SEC-05: Increments `token_version` to revoke all previously issued tokens across devices,
      revokes all active refresh tokens, and issues a fresh access token + refresh cookie.
    - SEC-M01: Per-user sliding-window rate limit (5 failed attempts / 5 min).
    - R2-DEC-02: Clears `must_change_password` and rejects reusing ID/username/email prefix/weak passwords.
    """
    _consume_change_pw_rate_limit(current_user.id)

    if not verify_password(payload.old_password, current_user.password_hash):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Mật khẩu hiện tại không chính xác.",
        )

    _refund_change_pw_slot(current_user.id)

    if payload.new_password == payload.old_password:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Mật khẩu mới không được trùng với mật khẩu hiện tại.",
        )

    new_pw_norm = payload.new_password.strip().lower()
    disallowed_identity_vals = {
        v
        for v in (
            (current_user.student_code or "").strip().lower(),
            (current_user.username or "").strip().lower(),
            (current_user.email or "").split("@", 1)[0].strip().lower(),
        )
        if v
    }
    if new_pw_norm in disallowed_identity_vals:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Mật khẩu mới không được trùng với mã sinh viên, tên đăng nhập hoặc tiền tố email.",
        )

    actor_id = current_user.id
    orig_tv = int(current_user.token_version or 1)
    orig_hash = current_user.password_hash

    new_password_hash = get_password_hash(payload.new_password)
    db.rollback()
    locked_user = (
        db.query(User)
        .filter(User.id == actor_id)
        .populate_existing()
        .with_for_update()
        .first()
    )
    if not locked_user or not locked_user.is_active:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Tài khoản không tồn tại hoặc đã bị vô hiệu hóa.",
        )
    if int(locked_user.token_version or 1) != orig_tv or locked_user.password_hash != orig_hash:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Phiên đăng nhập hoặc mật khẩu đã được thay đổi trước đó. Vui lòng đăng nhập lại.",
        )

    # Preserve remember_me preference if caller currently holds an active refresh cookie
    remember_me = False
    raw_cookie = (request.cookies.get(settings.REFRESH_COOKIE_NAME) or "").strip()
    if raw_cookie:
        existing_rt = (
            db.query(RefreshToken)
            .filter(
                RefreshToken.token_hash == _hash_refresh_token(raw_cookie),
                RefreshToken.user_id == locked_user.id,
            )
            .first()
        )
        if existing_rt is not None:
            remember_me = bool(existing_rt.remember_me)

    now_utc = _utc_now_naive()
    (
        db.query(RefreshToken)
        .filter(
            RefreshToken.user_id == locked_user.id,
            RefreshToken.revoked_at.is_(None),
        )
        .update({RefreshToken.revoked_at: now_utc}, synchronize_session=False)
    )

    _clear_change_pw_failure(locked_user.id)
    locked_user.password_hash = new_password_hash
    locked_user.must_change_password = False
    locked_user.initial_password_enc = None
    locked_user.token_version = int(locked_user.token_version or 1) + 1
    fresh_refresh_raw, _ = _create_refresh_token_row(
        db,
        locked_user,
        request,
        remember_me=remember_me,
    )
    record_audit_log(
        db,
        locked_user,
        action="Đổi mật khẩu tài khoản",
        target=f"{locked_user.student_code or locked_user.username} ({locked_user.full_name})",
        detail="Người dùng tự đổi mật khẩu mới và thu hồi phiên đăng nhập cũ.",
    )
    db.commit()
    db.refresh(locked_user)

    fresh_token = _issue_user_token(locked_user)
    response.headers["Cache-Control"] = "no-store"
    _set_refresh_cookie(response, request, fresh_refresh_raw, remember_me=remember_me)
    return MessageResponse(
        message="Đổi mật khẩu thành công. Các phiên đăng nhập cũ trên thiết bị khác đã được thu hồi.",
        data={
            "access_token": fresh_token,
            "must_change_password": False,
        },
    )


@router.post("/logout", response_model=MessageResponse)
def logout_current_session(
    request: Request,
    response: Response,
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(security_scheme),
    db: Session = Depends(get_db),
):
    """
    F-02 / AUTH-02: Revokes the current session JWT (`jti` denylist) and current HttpOnly refresh cookie.
    Works cleanly even when the Bearer access token is missing or expired so logout ALWAYS revokes the cookie.
    """
    client_ip = extract_client_ip(request)
    _LOGOUT_LIMITER.consume(
        normalize_ip_for_rate_limit(client_ip),
        "Quá nhiều yêu cầu đăng xuất liên tiếp. Vui lòng thử lại sau ít phút.",
    )

    actor: Optional[User] = None
    bearer_payload: Optional[dict] = None
    newly_revoked = False
    if credentials and credentials.credentials:
        bearer_payload = decode_access_token(credentials.credentials)

    raw_cookie = (request.cookies.get(settings.REFRESH_COOKIE_NAME) or "").strip()
    # Security fix: verify CSRF Origin/Referer when logout relies on refresh cookie (no valid Bearer token)
    if raw_cookie and not bearer_payload:
        _verify_refresh_csrf(request)

    if bearer_payload:
        jti = bearer_payload.get("jti")
        uid = bearer_payload.get("sub")
        token_ver = bearer_payload.get("tv")
        if uid:
            actor = db.query(User).filter(User.id == uid).first()
        already_revoked = is_jti_revoked(jti, db=db) if jti else True
        if not already_revoked:
            revoke_jti(jti, bearer_payload.get("exp"), db=db)
            if actor is not None and bool(actor.is_active) and token_ver is not None and not isinstance(token_ver, bool):
                try:
                    if int(token_ver) == int(actor.token_version or 1):
                        newly_revoked = True
                except (TypeError, ValueError):
                    pass

    if raw_cookie:
        now_utc = _utc_now_naive()
        cookie_row = (
            db.query(RefreshToken)
            .filter(RefreshToken.token_hash == _hash_refresh_token(raw_cookie))
            .with_for_update()
            .first()
        )
        if cookie_row:
            if cookie_row.revoked_at is None:
                cookie_row.revoked_at = now_utc
                newly_revoked = True
            if actor is None:
                actor = db.query(User).filter(User.id == cookie_row.user_id).first()

    if actor is not None and newly_revoked:
        record_audit_log(
            db,
            actor,
            action="Đăng xuất hệ thống",
            target=f"{actor.student_code or actor.username} ({actor.full_name})",
            detail="Người dùng đăng xuất và thu hồi phiên hiện tại.",
        )
    db.commit()
    _clear_refresh_cookie(response, request)
    return MessageResponse(message="Đã đăng xuất phiên hiện tại thành công.")


@router.post("/logout-all", response_model=MessageResponse)
def logout_all_sessions(
    request: Request,
    response: Response,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """SEC-05: Revokes ALL active JWT tokens and refresh tokens for the user across all devices."""
    locked_user = (
        db.query(User)
        .filter(User.id == current_user.id)
        .populate_existing()
        .with_for_update()
        .first()
    )
    if not locked_user or not locked_user.is_active:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Tài khoản không tồn tại hoặc đã bị vô hiệu hóa.",
        )
    now_utc = _utc_now_naive()
    (
        db.query(RefreshToken)
        .filter(
            RefreshToken.user_id == locked_user.id,
            RefreshToken.revoked_at.is_(None),
        )
        .update({RefreshToken.revoked_at: now_utc}, synchronize_session=False)
    )
    locked_user.token_version = int(locked_user.token_version or 1) + 1
    record_audit_log(
        db,
        locked_user,
        action="Đăng xuất tất cả thiết bị",
        target=f"{locked_user.student_code or locked_user.username} ({locked_user.full_name})",
        detail="Thu hồi toàn bộ phiên đăng nhập trên mọi thiết bị.",
    )
    db.commit()
    _clear_refresh_cookie(response, request)
    return MessageResponse(
        message="Đã thu hồi toàn bộ phiên đăng nhập trên tất cả thiết bị.",
    )


@router.get("/login-history", response_model=List[LoginHistoryResponse])
def get_my_login_history(
    search: Optional[str] = Query(None),
    status_filter: Optional[str] = Query(None, alias="status"),
    month: Optional[int] = Query(None, ge=1, le=12),
    year: Optional[int] = Query(None, ge=2020, le=2100),
    limit: int = Query(100, ge=1, le=500),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Returns personal login session history (IP, device/browser, timestamp, status) for the current user."""
    query = db.query(LoginHistory).filter(LoginHistory.user_id == current_user.id)
    if status_filter and status_filter != "all":
        query = query.filter(LoginHistory.status == status_filter.upper())
    query = apply_year_month_filter(query, LoginHistory.logged_in_at, year, month)
    if search and search.strip():
        s = f"%{escape_like(search.strip())}%"
        query = query.filter(
            (LoginHistory.ip_address.ilike(s, escape="\\"))
            | (LoginHistory.device_label.ilike(s, escape="\\"))
            | (LoginHistory.detail.ilike(s, escape="\\"))
        )
    rows = query.order_by(LoginHistory.logged_in_at.desc()).limit(limit).all()
    return [
        LoginHistoryResponse(
            id=r.id,
            user_id=r.user_id,
            username_attempted=r.username_attempted,
            full_name=current_user.full_name,
            student_code=current_user.student_code,
            actor_role=r.actor_role,
            ip_address=r.ip_address,
            user_agent=r.user_agent,
            device_label=r.device_label,
            status=r.status,
            detail=r.detail,
            logged_in_at=r.logged_in_at,
        )
        for r in rows
    ]


@router.get("/my-audit-logs", response_model=List[AuditLogResponse])
def get_my_audit_logs(
    action_group: Optional[str] = Query(None),
    month: Optional[int] = Query(None, ge=1, le=12),
    year: Optional[int] = Query(None, ge=2020, le=2100),
    search: Optional[str] = Query(None),
    limit: int = Query(500, ge=1, le=1000),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Returns personal activity audit logs for any authenticated user (Student, BTC, Admin).
    - Student & Admin: scoped strictly to `AuditLog.actor_id == current_user.id`.
    - BTC: includes own actions plus audit logs related to events owned by the BTC.
    """
    query = db.query(AuditLog)
    if current_user.role == "btc":
        # Shared BTC workspace: BTC sees own actions plus all event-related audit history
        query = query.filter(
            or_(
                AuditLog.actor_id == current_user.id,
                AuditLog.event_id.isnot(None),
            )
        )
    else:
        query = query.filter(AuditLog.actor_id == current_user.id)

    query = apply_audit_action_group_filter(query, action_group)
    query = apply_year_month_filter(query, AuditLog.created_at, year, month)
    if search and search.strip():
        s = f"%{escape_like(search.strip())}%"
        query = query.filter(
            (AuditLog.actor_label.ilike(s, escape="\\"))
            | (AuditLog.action.ilike(s, escape="\\"))
            | (AuditLog.target.ilike(s, escape="\\"))
            | (AuditLog.detail.ilike(s, escape="\\"))
        )
    return query.order_by(AuditLog.created_at.desc()).limit(limit).all()
