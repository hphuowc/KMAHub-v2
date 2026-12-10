"""
KMA Hub — Authentication API Router (Hardened SEC-05, SEC-11, R2-DEC-02)
File: backend/app/routers/auth.py
"""

from typing import List, Optional
from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from fastapi.security import HTTPAuthorizationCredentials
from sqlalchemy.orm import Session
from sqlalchemy import extract, or_

from ..core.database import get_db
from ..core.security import (
    DUMMY_PASSWORD_HASH,
    verify_password,
    get_password_hash,
    create_access_token,
    decode_access_token,
)
from ..core.dependencies import get_current_user, security_scheme
from ..models.models import AuditLog, Event, LoginHistory, User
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
from ..services.login_history_service import extract_client_ip, parse_device_label, record_login_event
from ..services.rate_limiter import SlidingWindowLimiter, revoke_jti
from ..services.system_config_service import apply_audit_action_group_filter, escape_like, record_audit_log

router = APIRouter(prefix="/auth", tags=["Authentication"])

# -----------------------------------------------------------------------------
# SEC-11, SEC-02 & F-04: Shared bounded sliding-window login brute-force rate limiters
# - Per IP (20 / 5 min)
# - Per (IP, raw_username) and (IP, canonical uid) (8 / 5 min) -> prevents username/email/MSSV alias doubling
# - Progressive per-account burst limiter across IPs (20 / 5 min) -> mitigates distributed brute force
# -----------------------------------------------------------------------------
_IP_LOGIN_LIMITER = SlidingWindowLimiter(window_seconds=300, max_requests=20, max_keys=5000)
_USER_IP_LOGIN_LIMITER = SlidingWindowLimiter(window_seconds=300, max_requests=8, max_keys=5000)
_ACCOUNT_BURST_LIMITER = SlidingWindowLimiter(window_seconds=300, max_requests=20, max_keys=5000)
_CHANGE_PW_LIMITER = SlidingWindowLimiter(window_seconds=300, max_requests=5, max_keys=5000)


def _canonicalize_login_identifier(raw_user: str) -> str:
    """SEC-04: Normalizes institutional aliases (e.g. `ct090236@actvn.edu.vn` -> `ct090236`) before DB lookup."""
    cleaned = (raw_user or "").strip().lower()
    if cleaned.endswith("@actvn.edu.vn"):
        return cleaned[: -len("@actvn.edu.vn")].strip()
    return cleaned


def _check_login_rate_limit(client_ip: str, user_key: str) -> None:
    _IP_LOGIN_LIMITER.check(
        client_ip,
        "Quá nhiều lần đăng nhập thất bại từ thiết bị này. Vui lòng thử lại sau vài phút.",
    )
    _USER_IP_LOGIN_LIMITER.check(
        (client_ip, user_key),
        "Bạn đã nhập sai mật khẩu quá nhiều lần từ thiết bị này. Vui lòng chờ 5 phút rồi thử lại.",
    )
    _ACCOUNT_BURST_LIMITER.check(
        user_key,
        "Bạn đã nhập sai mật khẩu quá nhiều lần. Vui lòng thử lại sau 5 phút.",
    )


def _check_canonical_login_rate_limit(client_ip: str, canonical_key: str) -> None:
    _USER_IP_LOGIN_LIMITER.check(
        (client_ip, canonical_key),
        "Bạn đã nhập sai mật khẩu quá nhiều lần từ thiết bị này. Vui lòng chờ 5 phút rồi thử lại.",
    )
    _ACCOUNT_BURST_LIMITER.check(
        canonical_key,
        "Bạn đã nhập sai mật khẩu quá nhiều lần. Vui lòng thử lại sau 5 phút.",
    )


def _record_login_failure(client_ip: str, user_key: str, canonical_key: Optional[str] = None) -> None:
    _IP_LOGIN_LIMITER.record(client_ip)
    if user_key:
        _USER_IP_LOGIN_LIMITER.record((client_ip, user_key))
        _ACCOUNT_BURST_LIMITER.record(user_key)
    if canonical_key:
        _USER_IP_LOGIN_LIMITER.record((client_ip, canonical_key))
        _ACCOUNT_BURST_LIMITER.record(canonical_key)


def _clear_login_failure(client_ip: str, user_key: str, canonical_key: Optional[str] = None) -> None:
    if user_key:
        _USER_IP_LOGIN_LIMITER.clear((client_ip, user_key))
        _ACCOUNT_BURST_LIMITER.clear(user_key)
    if canonical_key:
        _USER_IP_LOGIN_LIMITER.clear((client_ip, canonical_key))
        _ACCOUNT_BURST_LIMITER.clear(canonical_key)


def _check_change_pw_rate_limit(user_id: str) -> None:
    _CHANGE_PW_LIMITER.check(
        user_id,
        "Bạn đã nhập sai mật khẩu hiện tại quá nhiều lần (tối đa 5 lần / 5 phút). Vui lòng thử lại sau.",
    )


def _record_change_pw_failure(user_id: str) -> None:
    _CHANGE_PW_LIMITER.record(user_id)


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
def login(payload: LoginRequest, request: Request, db: Session = Depends(get_db)):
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

    _check_login_rate_limit(client_ip, pre_lookup_key)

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
        _record_login_failure(client_ip, pre_lookup_key)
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
    _check_canonical_login_rate_limit(client_ip, canonical_key)

    if not verify_password(payload.password, user.password_hash):
        _record_login_failure(client_ip, pre_lookup_key, canonical_key)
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

    _clear_login_failure(client_ip, pre_lookup_key, canonical_key)
    token = _issue_user_token(user)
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


@router.get("/me", response_model=UserResponse)
def get_me(current_user: User = Depends(get_current_user)):
    """Returns the authenticated user profile information including Admin-managed face status."""
    return serialize_user(current_user)


@router.post("/change-password", response_model=MessageResponse)
def change_password(
    payload: ChangePasswordRequest,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Changes password for the current authenticated user.
    - SEC-05: Increments `token_version` to revoke all previously issued tokens across devices
      and returns a fresh `access_token` for the current session.
    - SEC-M01: Per-user sliding-window rate limit (5 failed attempts / 5 min).
    - R2-DEC-02: Clears `must_change_password` and rejects reusing the default ID/current password.
    """
    _check_change_pw_rate_limit(current_user.id)

    if not verify_password(payload.old_password, current_user.password_hash):
        _record_change_pw_failure(current_user.id)
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Mật khẩu hiện tại không chính xác.",
        )

    if payload.new_password == payload.old_password:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Mật khẩu mới không được trùng với mật khẩu hiện tại.",
        )

    default_id_val = (current_user.student_code or current_user.username or "").strip().lower()
    if default_id_val and payload.new_password.strip().lower() == default_id_val:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Mật khẩu mới không được trùng với mã sinh viên / tên đăng nhập.",
        )

    if current_user.role in ("admin", "btc") and payload.new_password.strip() == "123456@":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Mật khẩu mới không được trùng với mật khẩu mặc định của hệ thống.",
        )

    _clear_change_pw_failure(current_user.id)
    current_user.password_hash = get_password_hash(payload.new_password)
    current_user.must_change_password = False
    current_user.token_version = int(current_user.token_version or 1) + 1
    record_audit_log(
        db,
        current_user,
        action="Đổi mật khẩu tài khoản",
        target=f"{current_user.student_code or current_user.username} ({current_user.full_name})",
        detail="Người dùng tự đổi mật khẩu mới và thu hồi phiên đăng nhập cũ.",
    )
    db.commit()
    db.refresh(current_user)

    fresh_token = _issue_user_token(current_user)
    return MessageResponse(
        message="Đổi mật khẩu thành công. Các phiên đăng nhập cũ trên thiết bị khác đã được thu hồi.",
        data={
            "access_token": fresh_token,
            "must_change_password": False,
        },
    )


@router.post("/logout", response_model=MessageResponse)
def logout_current_session(
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(security_scheme),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """F-02: Revokes the current session JWT immediately via server-side `jti` denylist."""
    if credentials and credentials.credentials:
        payload = decode_access_token(credentials.credentials)
        if payload:
            revoke_jti(payload.get("jti"), payload.get("exp"))
    record_audit_log(
        db,
        current_user,
        action="Đăng xuất hệ thống",
        target=f"{current_user.student_code or current_user.username} ({current_user.full_name})",
        detail="Người dùng đăng xuất và thu hồi phiên hiện tại.",
    )
    db.commit()
    return MessageResponse(message="Đã đăng xuất phiên hiện tại thành công.")


@router.post("/logout-all", response_model=MessageResponse)
def logout_all_sessions(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """SEC-05: Revokes ALL active JWT tokens for the user by incrementing `token_version`."""
    current_user.token_version = int(current_user.token_version or 1) + 1
    record_audit_log(
        db,
        current_user,
        action="Đăng xuất tất cả thiết bị",
        target=f"{current_user.student_code or current_user.username} ({current_user.full_name})",
        detail="Thu hồi toàn bộ phiên đăng nhập trên mọi thiết bị.",
    )
    db.commit()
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
    if year:
        query = query.filter(extract("year", LoginHistory.logged_in_at) == year)
    if month:
        query = query.filter(extract("month", LoginHistory.logged_in_at) == month)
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
        owned_ids = [
            r[0]
            for r in db.query(Event.id)
            .filter(Event.organizer_id == current_user.id)
            .all()
            if r[0]
        ]
        if owned_ids:
            query = query.filter(
                or_(
                    AuditLog.actor_id == current_user.id,
                    AuditLog.event_id.in_(owned_ids),
                )
            )
        else:
            query = query.filter(AuditLog.actor_id == current_user.id)
    else:
        query = query.filter(AuditLog.actor_id == current_user.id)

    query = apply_audit_action_group_filter(query, action_group)
    if year:
        query = query.filter(extract("year", AuditLog.created_at) == year)
    if month:
        query = query.filter(extract("month", AuditLog.created_at) == month)
    if search and search.strip():
        s = f"%{escape_like(search.strip())}%"
        query = query.filter(
            (AuditLog.actor_label.ilike(s, escape="\\"))
            | (AuditLog.action.ilike(s, escape="\\"))
            | (AuditLog.target.ilike(s, escape="\\"))
            | (AuditLog.detail.ilike(s, escape="\\"))
        )
    return query.order_by(AuditLog.created_at.desc()).limit(limit).all()
