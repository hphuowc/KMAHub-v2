"""
KMA Hub — Request Dependencies & Role-Based Access Control (RBAC)
File: backend/app/core/dependencies.py
"""

from typing import List, Optional
from fastapi import Depends, HTTPException, Request, status
from fastapi.security import HTTPBearer, HTTPAuthorizationCredentials
from sqlalchemy.orm import Session

from .config import settings
from .database import get_db
from .security import decode_access_token
from ..services.rate_limiter import is_jti_revoked

security_scheme = HTTPBearer(auto_error=False)

_PW_RESET_EXACT_PATHS = {
    f"{settings.API_PREFIX}/auth/me",
    f"{settings.API_PREFIX}/auth/change-password",
    f"{settings.API_PREFIX}/auth/logout",
    f"{settings.API_PREFIX}/auth/logout-all",
    f"{settings.API_PREFIX}/auth/login-history",
}


def _is_allowed_during_pw_reset(request: Request) -> bool:
    path = request.url.path.rstrip("/")
    if path in _PW_RESET_EXACT_PATHS:
        return True
    # Allow read-only avatar/face preview on the account screen while changing password
    if request.method == "GET" and path.startswith(f"{settings.API_PREFIX}/media/faces/"):
        return True
    return False


def get_current_user(
    request: Request,
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(security_scheme),
    db: Session = Depends(get_db),
):
    """
    Validates JWT token, enforces active status, verifies `token_version` against MySQL (SEC-05),
    and enforces server-side `must_change_password` gate on non-auth endpoints (SEC-AUD-09).
    """
    from ..models.models import User  # Deferred import to avoid circular dependency

    if not credentials:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Yêu cầu đăng nhập (Không tìm thấy Bearer Token).",
            headers={"WWW-Authenticate": "Bearer"},
        )

    token = credentials.credentials
    payload = decode_access_token(token)
    if not payload:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Phiên làm việc hết hạn hoặc token không hợp lệ.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    user_id = payload.get("sub")
    if not user_id:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Dữ liệu token không hợp lệ.",
        )

    token_ver = payload.get("tv")
    if token_ver is None or isinstance(token_ver, bool):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Phiên đăng nhập không hợp lệ. Vui lòng đăng nhập lại.",
            headers={"WWW-Authenticate": "Bearer"},
        )
    try:
        parsed_token_ver = int(token_ver)
    except (TypeError, ValueError):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Phiên đăng nhập không hợp lệ. Vui lòng đăng nhập lại.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    # Always check TokenDenylist directly (prevents slow-upload logout TOCTOU race)
    jti = payload.get("jti")
    if is_jti_revoked(jti, db=db):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Phiên đăng nhập đã được đăng xuất. Vui lòng đăng nhập lại.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    user = db.query(User).filter(User.id == user_id, User.is_active == True).first()  # noqa: E712
    if not user:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Tài khoản không tồn tại hoặc đã bị vô hiệu hóa.",
        )

    if parsed_token_ver != int(user.token_version or 1):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Phiên đăng nhập đã bị thu hồi. Vui lòng đăng nhập lại.",
            headers={"WWW-Authenticate": "Bearer"},
        )

    if bool(user.must_change_password) and not _is_allowed_during_pw_reset(request):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Bạn cần đổi mật khẩu tạm thời ở lần đăng nhập đầu tiên trước khi sử dụng các chức năng khác.",
        )

    return user


def require_role(allowed_roles: List[str]):
    """
    Decorator dependency to check if current user has one of the allowed roles.
    Example: Depends(require_role(["admin", "btc"]))
    """

    def role_checker(current_user=Depends(get_current_user)):
        if current_user.role not in allowed_roles:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail=f"Bạn không có quyền thực hiện chức năng này (Yêu cầu vai trò: {', '.join(allowed_roles)}).",
            )
        return current_user

    return role_checker
