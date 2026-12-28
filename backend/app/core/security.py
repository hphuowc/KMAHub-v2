"""
KMA Hub — Security & Authentication Utilities
File: backend/app/core/security.py
"""

import base64
from datetime import datetime, timedelta, timezone
from functools import lru_cache
import os
from typing import Any, Dict, Optional
import uuid
import bcrypt
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
import jwt
from .config import settings

# Precomputed bcrypt hash used for constant-time dummy verification when a username is not found (SEC-11)
DUMMY_PASSWORD_HASH = bcrypt.hashpw(b"kma_dummy_timing_pad_secret", bcrypt.gensalt()).decode("utf-8")

_INITIAL_PW_KDF_SALT = b"kma-hub-initial-password-kdf-salt-v1"
_INITIAL_PW_KDF_INFO = b"kma-hub:initial-password:v1"
_INITIAL_PW_PREFIX = "v1:"


@lru_cache(maxsize=8)
def _derive_initial_password_key(secret_material: str) -> bytes:
    """Derives a 256-bit AES-GCM key via HKDF-SHA256 with fixed domain separation."""
    hkdf = HKDF(
        algorithm=hashes.SHA256(),
        length=32,
        salt=_INITIAL_PW_KDF_SALT,
        info=_INITIAL_PW_KDF_INFO,
    )
    return hkdf.derive(secret_material.encode("utf-8"))


def _get_initial_password_key() -> bytes:
    secret_material = (settings.INITIAL_PASSWORD_ENC_KEY or "").strip() or settings.JWT_SECRET
    return _derive_initial_password_key(secret_material)


def encrypt_initial_password(plain_password: str, user_id: str) -> str:
    """
    Encrypts a temporary one-time password using AES-256-GCM bound to `user_id` via AAD.
    Stored as `"v1:" + base64url(12-byte nonce || ciphertext+tag)`.
    """
    if not plain_password or not user_id:
        raise ValueError("plain_password and user_id are required for initial password encryption.")
    key = _get_initial_password_key()
    nonce = os.urandom(12)
    aad = f"kma-user:{user_id}".encode("utf-8")
    ct = AESGCM(key).encrypt(nonce, plain_password.encode("utf-8"), aad)
    return _INITIAL_PW_PREFIX + base64.urlsafe_b64encode(nonce + ct).decode("ascii")


def decrypt_initial_password(ciphertext: Optional[str], user_id: str) -> Optional[str]:
    """
    Decrypts a `"v1:"`-prefixed AES-256-GCM initial one-time password bound to `user_id`.
    Returns `None` cleanly on missing/malformed ciphertext or AAD/tag verification failure.
    """
    if not ciphertext or not isinstance(ciphertext, str) or not user_id:
        return None
    if not ciphertext.startswith(_INITIAL_PW_PREFIX):
        return None
    try:
        raw = base64.urlsafe_b64decode(ciphertext[len(_INITIAL_PW_PREFIX) :].encode("ascii"))
        if len(raw) <= 28:  # 12-byte nonce + 16-byte GCM tag + >=1 byte plaintext
            return None
        nonce, ct = raw[:12], raw[12:]
        aad = f"kma-user:{user_id}".encode("utf-8")
        key = _get_initial_password_key()
        plain_bytes = AESGCM(key).decrypt(nonce, ct, aad)
        return plain_bytes.decode("utf-8")
    except (InvalidTag, ValueError, TypeError, UnicodeDecodeError):
        return None
    except Exception:
        return None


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
