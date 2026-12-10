"""
KMA Hub — Security & Authentication Utilities
File: backend/app/core/security.py
"""

from datetime import datetime, timedelta, timezone
from typing import Any, Dict, Optional
import uuid
import bcrypt
import jwt
from .config import settings

# Precomputed bcrypt hash used for constant-time dummy verification when a username is not found (SEC-11)
DUMMY_PASSWORD_HASH = bcrypt.hashpw(b"kma_dummy_timing_pad_secret", bcrypt.gensalt()).decode("utf-8")


def verify_password(plain_password: str, hashed_password: str) -> bool:
    """
    Verifies a plain password strictly against a bcrypt hash.
    No plaintext fallback or hardcoded master password is permitted.
    """
    if not plain_password or not hashed_password:
        return False

    try:
        hashed_bytes = (
            hashed_password.encode("utf-8")
            if isinstance(hashed_password, str)
            else hashed_password
        )
        return bcrypt.checkpw(plain_password.encode("utf-8"), hashed_bytes)
    except Exception:
        return False


def get_password_hash(password: str) -> str:
    """Hashes a password with bcrypt (enforcing bcrypt's 72-byte UTF-8 ceiling)."""
    encoded = password.encode("utf-8")
    if len(encoded) > 72:
        raise ValueError("Mật khẩu vượt quá giới hạn 72 byte UTF-8.")
    return bcrypt.hashpw(encoded, bcrypt.gensalt()).decode("utf-8")


def create_access_token(data: Dict[str, Any], expires_delta: Optional[timedelta] = None) -> str:
    """Creates a signed JWT access token."""
    to_encode = data.copy()
    now_utc = datetime.now(timezone.utc)
    if expires_delta:
        expire = now_utc + expires_delta
    else:
        expire = now_utc + timedelta(minutes=settings.ACCESS_TOKEN_EXPIRE_MINUTES)

    to_encode.update({"exp": expire, "iat": now_utc, "jti": uuid.uuid4().hex})
    return jwt.encode(to_encode, settings.JWT_SECRET, algorithm=settings.JWT_ALGORITHM)


def decode_access_token(token: str) -> Optional[Dict[str, Any]]:
    """Decodes and validates a JWT token, requiring core security claims."""
    try:
        return jwt.decode(
            token,
            settings.JWT_SECRET,
            algorithms=[settings.JWT_ALGORITHM],
            options={"require": ["exp", "iat", "sub", "jti", "tv"]},
        )
    except Exception:
        return None
