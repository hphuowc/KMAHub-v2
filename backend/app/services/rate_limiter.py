"""
KMA Hub — Shared Sliding-Window Rate Limiter & JWT JTI Revocation Denylist
File: backend/app/services/rate_limiter.py
"""

from collections import deque
import logging
from threading import Lock
import time
from typing import Any, Deque, Dict, Hashable, Optional
from fastapi import HTTPException, status
from sqlalchemy.orm import Session

logger = logging.getLogger(__name__)


class SlidingWindowLimiter:
    """
    Thread-safe bounded in-memory sliding-window rate limiter.
    Used across auth, attendance, makeup, and BTC endpoints to prevent brute force and spam.
    """

    def __init__(self, window_seconds: int, max_requests: int, max_keys: int = 5000):
        self.window_seconds = max(1, int(window_seconds))
        self.max_requests = max(1, int(max_requests))
        self.max_keys = max(100, int(max_keys))
        self._lock = Lock()
        self._buckets: Dict[Hashable, Deque[float]] = {}

    def _prune_deque(self, q: Deque[float], now_ts: float) -> None:
        cutoff = now_ts - self.window_seconds
        while q and q[0] < cutoff:
            q.popleft()

    def _evict_if_full(self, now_ts: float) -> None:
        if len(self._buckets) < self.max_keys:
            return
        stale_keys = []
        for k, q in self._buckets.items():
            self._prune_deque(q, now_ts)
            if not q:
                stale_keys.append(k)
        for k in stale_keys:
            self._buckets.pop(k, None)
        if len(self._buckets) >= self.max_keys:
            overflow = len(self._buckets) - self.max_keys + 1
            for k in list(self._buckets.keys())[:overflow]:
                self._buckets.pop(k, None)

    def consume(self, key: Hashable, detail: str) -> None:
        """Atomically checks limit and records a request, raising HTTP 429 if exceeded."""
        now_ts = time.monotonic()
        with self._lock:
            self._evict_if_full(now_ts)
            q = self._buckets.setdefault(key, deque())
            self._prune_deque(q, now_ts)
            if len(q) >= self.max_requests:
                raise HTTPException(
                    status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                    detail=detail,
                )
            q.append(now_ts)

    def refund_one(self, key: Hashable) -> None:
        """Removes the single most-recent timestamp from `key`'s bucket if non-empty (thread-safe)."""
        with self._lock:
            q = self._buckets.get(key)
            if q:
                q.pop()
                if not q:
                    self._buckets.pop(key, None)

    def clear(self, key: Hashable) -> None:
        """Clears tracked timestamps for `key`."""
        with self._lock:
            self._buckets.pop(key, None)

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
                session.add(RevokedToken(jti=jti, expires_at=exp_dt))
            else:
                existing.expires_at = exp_dt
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
