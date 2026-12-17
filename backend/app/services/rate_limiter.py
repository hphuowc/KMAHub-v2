"""
KMA Hub — Shared Sliding-Window Rate Limiter & JWT JTI Revocation Denylist
File: backend/app/services/rate_limiter.py
"""

from collections import deque
import hashlib
import logging
from threading import Lock
import time
from typing import Any, Deque, Dict, Hashable, Optional
from fastapi import HTTPException, status
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

logger = logging.getLogger(__name__)

_MAX_RAW_KEY_LEN = 128


def _normalize_limiter_key(key: Hashable) -> Hashable:
    """Hashes overly long string keys so an attacker cannot pin unbounded memory with giant identifiers."""
    if isinstance(key, str):
        if len(key) > _MAX_RAW_KEY_LEN:
            return "h:" + hashlib.sha256(key.encode("utf-8", errors="ignore")).hexdigest()
        return key
    if isinstance(key, tuple):
        return tuple(_normalize_limiter_key(part) for part in key)
    return key


class SlidingWindowLimiter:
    """
    Thread-safe bounded in-memory sliding-window rate limiter.
    Used across auth, attendance, makeup, and BTC endpoints to prevent brute force and spam.
    """

    def __init__(self, window_seconds: int, max_requests: int, max_keys: int = 25000):
        self.window_seconds = max(1, int(window_seconds))
        self.max_requests = max(1, int(max_requests))
        self.max_keys = max(100, int(max_keys))
        self._lock = Lock()
        self._buckets: Dict[Hashable, Deque[float]] = {}

    def _prune_deque(self, q: Deque[float], now_ts: float) -> None:
        cutoff = now_ts - self.window_seconds
        while q and q[0] < cutoff:
            q.popleft()

    def _purge_expired(self, now_ts: float) -> None:
        stale_keys = []
        for k, q in self._buckets.items():
            self._prune_deque(q, now_ts)
            if not q:
                stale_keys.append(k)
        for k in stale_keys:
            self._buckets.pop(k, None)

    def _evict_oldest_low_hit_key(self) -> bool:
        """
        Count-aware eviction: evicts the oldest low-hit (`len(q) <= 1`) bucket so random-username
        floods cannot DoS legitimate logins, while NEVER evicting active brute-force buckets (`len(q) > 1`).
        """
        evict_key = None
        evict_ts: Optional[float] = None
        for k, q in self._buckets.items():
            if len(q) <= 1:
                ts = q[0] if q else 0.0
                if evict_ts is None or ts < evict_ts:
                    evict_ts = ts
                    evict_key = k
        if evict_key is not None:
            self._buckets.pop(evict_key, None)
            return True
        return False

    def check(self, key: Hashable) -> tuple[bool, int]:
        """
        Atomically checks rate limit and records a request if allowed.
        Returns `(allowed, retry_after_seconds)`.
        Count-aware eviction prevents global DoS via random 1-hit key floods, while still
        failing closed when 100% of `max_keys` are actively saturated high-hit buckets.
        """
        norm_key = _normalize_limiter_key(key)
        now_ts = time.monotonic()
        with self._lock:
            if norm_key not in self._buckets and len(self._buckets) >= self.max_keys:
                self._purge_expired(now_ts)
                if len(self._buckets) >= self.max_keys:
                    if not self._evict_oldest_low_hit_key():
                        oldest_ts = min((q[0] for q in self._buckets.values() if q), default=now_ts)
                        retry_after = max(1, int(self.window_seconds - (now_ts - oldest_ts)) + 1)
                        return False, retry_after
            q = self._buckets.setdefault(norm_key, deque())
            self._prune_deque(q, now_ts)
            if len(q) >= self.max_requests:
                retry_after = max(1, int(self.window_seconds - (now_ts - q[0])) + 1)
                return False, retry_after
            q.append(now_ts)
            return True, 0

    def consume(self, key: Hashable, detail: str) -> None:
        """Atomically checks limit and records a request, raising HTTP 429 if exceeded."""
        allowed, retry_after = self.check(key)
        if not allowed:
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail=detail,
                headers={"Retry-After": str(max(1, retry_after))},
            )

    def refund_one(self, key: Hashable) -> None:
        """Removes the single most-recent timestamp from `key`'s bucket if non-empty (thread-safe)."""
        norm_key = _normalize_limiter_key(key)
        with self._lock:
            q = self._buckets.get(norm_key)
            if q:
                q.pop()
                if not q:
                    self._buckets.pop(norm_key, None)

    def clear(self, key: Hashable) -> None:
        """Clears tracked timestamps for `key`."""
        norm_key = _normalize_limiter_key(key)
        with self._lock:
            self._buckets.pop(norm_key, None)

    def reset_all(self) -> None:
        """Clears all buckets (used in automated test isolation)."""
        with self._lock:
            self._buckets.clear()


class TokenDenylist:
    """
    Multi-worker and restart-safe denylist for revoked single-session JWT `jti` identifiers (F-02 / SEC-01).
    Uses an in-memory fast cache backed by MySQL `revoked_tokens` so revocations survive worker boundaries and restarts.
    """

    def __init__(self, max_entries: int = 20000):
        self.max_entries = max(500, int(max_entries))
        self._lock = Lock()
        self._revoked: Dict[str, float] = {}
        self._op_counter = 0

    def _prune_expired(self, now_unix: float) -> None:
        expired = [k for k, exp_ts in self._revoked.items() if exp_ts <= now_unix]
        for k in expired:
            self._revoked.pop(k, None)

    def _cache_put(self, jti: str, exp_ts: float, now_unix: Optional[float] = None) -> None:
        """Insert a revoked JTI into the bounded in-memory cache (caller must hold `self._lock`)."""
        now = time.time() if now_unix is None else now_unix
        if jti not in self._revoked and len(self._revoked) >= self.max_entries:
            self._prune_expired(now)
            if len(self._revoked) >= self.max_entries:
                overflow = len(self._revoked) - self.max_entries + 1
                for k in list(self._revoked.keys())[:overflow]:
                    self._revoked.pop(k, None)
        self._revoked[jti] = exp_ts

    def _persist_db_revoke(
        self,
        jti: str,
        expiry_unix: float,
        db: Optional[Session] = None,
    ) -> None:
        from datetime import datetime, timezone
        from ..core.database import SessionLocal
        from ..models.models import RevokedToken

        exp_dt = datetime.fromtimestamp(expiry_unix, tz=timezone.utc).replace(tzinfo=None)
        now_dt = datetime.now(timezone.utc).replace(tzinfo=None)
        owns_session = db is None
        session = SessionLocal() if owns_session else db
        try:
            existing = session.query(RevokedToken).filter(RevokedToken.jti == jti).first()
            if existing is None:
                try:
                    with session.begin_nested():
                        session.add(RevokedToken(jti=jti, expires_at=exp_dt, revoked_at=now_dt))
                        session.flush()
                except IntegrityError:
                    existing_dup = session.query(RevokedToken).filter(RevokedToken.jti == jti).first()
                    if existing_dup is not None:
                        existing_dup.expires_at = exp_dt
                        existing_dup.revoked_at = now_dt
            else:
                existing.expires_at = exp_dt
                existing.revoked_at = now_dt
            with self._lock:
                self._op_counter += 1
                should_prune = (self._op_counter % 50 == 0)
            if should_prune:
                session.query(RevokedToken).filter(RevokedToken.expires_at <= now_dt).delete(
                    synchronize_session=False
                )
            if owns_session:
                session.commit()
            else:
                session.flush()
        except Exception:
            if owns_session:
                session.rollback()
                logger.warning("TokenDenylist failed to persist revoked jti=%s", jti, exc_info=True)
            else:
                raise
        finally:
            if owns_session:
                session.close()

    def _check_db_revoked(self, jti: str, db: Optional[Session] = None) -> Optional[Any]:
        from datetime import datetime, timezone
        from ..core.database import SessionLocal
        from ..models.models import RevokedToken

        now_dt = datetime.now(timezone.utc).replace(tzinfo=None)
        owns_session = db is None
        session = SessionLocal() if owns_session else db
        try:
            row = (
                session.query(RevokedToken)
                .filter(RevokedToken.jti == jti, RevokedToken.expires_at > now_dt)
                .first()
            )
            if row is None:
                return None
            return row.expires_at.replace(tzinfo=timezone.utc).timestamp()
        except Exception as exc:
            logger.warning("TokenDenylist DB lookup failed for jti=%s; failing closed: %s", jti, exc)
            return True
        finally:
            if owns_session:
                session.close()

    def revoke(
        self,
        jti: Optional[str],
        exp_ts: Optional[Any],
        db: Optional[Session] = None,
    ) -> None:
        cleaned = (jti or "").strip()[:64]
        if not cleaned:
            return
        now_unix = time.time()
        try:
            expiry = float(exp_ts) if exp_ts is not None else (now_unix + 3600.0)
        except (TypeError, ValueError):
            expiry = now_unix + 3600.0
        if expiry <= now_unix:
            return

        self._persist_db_revoke(cleaned, expiry, db=db)

        with self._lock:
            self._cache_put(cleaned, expiry, now_unix)

    def is_revoked(self, jti: Optional[str], db: Optional[Session] = None) -> bool:
        cleaned = (jti or "").strip()[:64]
        if not cleaned:
            return True
        now_unix = time.time()
        with self._lock:
            exp_ts = self._revoked.get(cleaned)
            if exp_ts is not None:
                if exp_ts <= now_unix:
                    self._revoked.pop(cleaned, None)
                    return False
                return True

        db_exp = self._check_db_revoked(cleaned, db=db)
        if db_exp is True:
            return True
        if isinstance(db_exp, (int, float)) and db_exp > now_unix:
            with self._lock:
                self._cache_put(cleaned, float(db_exp), now_unix)
            return True
        return False

    def clear(self) -> None:
        with self._lock:
            self._revoked.clear()


token_denylist = TokenDenylist()


def revoke_jti(
    jti: Optional[str],
    exp_ts: Optional[Any],
    db: Optional[Session] = None,
) -> None:
    token_denylist.revoke(jti, exp_ts, db=db)


def is_jti_revoked(jti: Optional[str], db: Optional[Session] = None) -> bool:
    return token_denylist.is_revoked(jti, db=db)
