"""
KMA Hub — Authentication API Router (Hardened SEC-05, SEC-11, R2-DEC-02)
File: backend/app/routers/auth.py
"""

from collections import deque
from threading import Lock
import time
from typing import List, Optional
from fastapi import APIRouter, Depends, HTTPException, Query, Request, status
from sqlalchemy.orm import Session
from sqlalchemy import extract, or_

from ..core.database import get_db
from ..core.security import (
    DUMMY_PASSWORD_HASH,
    verify_password,
    get_password_hash,
    create_access_token,
)
from ..core.dependencies import get_current_user
from ..models.models import LoginHistory, User
from ..schemas.schemas import (
    LoginRequest,
    TokenResponse,
    ChangePasswordRequest,
    MessageResponse,
    UserResponse,
    LoginHistoryResponse,
)
from ..services.event_helpers import serialize_user
from ..services.login_history_service import extract_client_ip, parse_device_label, record_login_event
from ..services.system_config_service import record_audit_log

router = APIRouter(prefix="/auth", tags=["Authentication"])

# -----------------------------------------------------------------------------
# SEC-11 & SEC-AUD-01: Bounded sliding-window login brute-force rate limiter
# (per IP, per (IP, account), AND IP-independent per account with key eviction)
# -----------------------------------------------------------------------------
_RATE_LOCK = Lock()
_RATE_WINDOW_SEC = 300  # 5 minutes
_MAX_FAILS_PER_USER_IP = 8
_MAX_FAILS_PER_ACCOUNT = 12
_MAX_FAILS_PER_IP = 30
_MAX_TRACKED_KEYS = 5000
_USER_IP_FAILS: dict[tuple[str, str], deque[float]] = {}
_ACCOUNT_FAILS: dict[str, deque[float]] = {}
_IP_FAILS: dict[str, deque[float]] = {}


def _prune_deque(q: deque[float], now_ts: float) -> None:
    cutoff = now_ts - _RATE_WINDOW_SEC
    while q and q[0] < cutoff:
        q.popleft()


def _evict_stale_entries(store: dict, now_ts: float) -> None:
    stale_keys = []
    for key, q in store.items():
        _prune_deque(q, now_ts)
        if not q:
            stale_keys.append(key)
    for key in stale_keys:
        store.pop(key, None)
    if len(store) > _MAX_TRACKED_KEYS:
        # Evict oldest keys first to cap process memory
        overflow = len(store) - _MAX_TRACKED_KEYS
        for key in list(store.keys())[:overflow]:
            store.pop(key, None)


def _check_login_rate_limit(client_ip: str, user_key: str) -> None:
    now_ts = time.monotonic()
    with _RATE_LOCK:
        ip_q = _IP_FAILS.get(client_ip)
        if ip_q is not None:
            _prune_deque(ip_q, now_ts)
            if not ip_q:
                _IP_FAILS.pop(client_ip, None)
            elif len(ip_q) >= _MAX_FAILS_PER_IP:
                raise HTTPException(
                    status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                    detail="Quá nhiều lần đăng nhập thất bại từ thiết bị này. Vui lòng thử lại sau vài phút.",
                )

        u_q = _USER_IP_FAILS.get((client_ip, user_key))
        if u_q is not None:
            _prune_deque(u_q, now_ts)
            if not u_q:
                _USER_IP_FAILS.pop((client_ip, user_key), None)
            elif len(u_q) >= _MAX_FAILS_PER_USER_IP:
                raise HTTPException(
                    status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                    detail="Bạn đã nhập sai mật khẩu quá nhiều lần cho tài khoản này. Vui lòng chờ 5 phút rồi thử lại.",
                )

        acc_q = _ACCOUNT_FAILS.get(user_key)
        if acc_q is not None:
            _prune_deque(acc_q, now_ts)
            if not acc_q:
                _ACCOUNT_FAILS.pop(user_key, None)
            elif len(acc_q) >= _MAX_FAILS_PER_ACCOUNT:
                raise HTTPException(
                    status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                    detail="Tài khoản này đang có quá nhiều lần đăng nhập thất bại. Vui lòng chờ 5 phút rồi thử lại.",
                )


def _record_login_failure(client_ip: str, user_key: str) -> None:
    now_ts = time.monotonic()
    with _RATE_LOCK:
        for store in (_IP_FAILS, _USER_IP_FAILS, _ACCOUNT_FAILS):
            if len(store) >= _MAX_TRACKED_KEYS:
                _evict_stale_entries(store, now_ts)

        ip_q = _IP_FAILS.setdefault(client_ip, deque())
        _prune_deque(ip_q, now_ts)
        ip_q.append(now_ts)

        u_q = _USER_IP_FAILS.setdefault((client_ip, user_key), deque())
        _prune_deque(u_q, now_ts)
        u_q.append(now_ts)

        acc_q = _ACCOUNT_FAILS.setdefault(user_key, deque())
        _prune_deque(acc_q, now_ts)
        acc_q.append(now_ts)


def _clear_login_failure(client_ip: str, user_key: str) -> None:
    with _RATE_LOCK:
        _USER_IP_FAILS.pop((client_ip, user_key), None)
        _ACCOUNT_FAILS.pop(user_key, None)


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
    client_ip = extract_client_ip(request)

    _check_login_rate_limit(client_ip, user_lower)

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
        _record_login_failure(client_ip, user_lower)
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

    if not verify_password(payload.password, user.password_hash):
        _record_login_failure(client_ip, user_lower)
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

    _clear_login_failure(client_ip, user_lower)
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
        detail=f"IP: {client_ip} • Thiết bị: {device_label}",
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
    - R2-DEC-02: Clears `must_change_password` and rejects reusing the default ID/current password.
    """
    if not verify_password(payload.old_password, current_user.password_hash):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Mật khẩu hiện tại không chính xác.",
        )

    if len(payload.new_password) < 6:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Mật khẩu mới phải có ít nhất 6 ký tự.",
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
    if search:
        s = f"%{search.strip()}%"
        query = query.filter(
            (LoginHistory.ip_address.ilike(s))
            | (LoginHistory.device_label.ilike(s))
            | (LoginHistory.detail.ilike(s))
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
