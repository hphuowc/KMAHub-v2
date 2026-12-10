"""
KMA Hub — Shared Sliding-Window Rate Limiter & JWT JTI Revocation Denylist
File: backend/app/services/rate_limiter.py
"""

from collections import deque
from threading import Lock
import time
from typing import Any, Deque, Dict, Hashable, Optional
from fastapi import HTTPException, status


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

    def check(self, key: Hashable, detail: str) -> None:
        """Raises HTTP 429 if `key` has already reached `max_requests` within the window."""
        now_ts = time.monotonic()
        with self._lock:
            q = self._buckets.get(key)
            if q is None:
                return
            self._prune_deque(q, now_ts)
            if not q:
                self._buckets.pop(key, None)
            elif len(q) >= self.max_requests:
                raise HTTPException(
                    status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                    detail=detail,
                )

    def record(self, key: Hashable) -> None:
        """Records an event timestamp for `key`."""
        now_ts = time.monotonic()
        with self._lock:
            self._evict_if_full(now_ts)
            q = self._buckets.setdefault(key, deque())
            self._prune_deque(q, now_ts)
            q.append(now_ts)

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

    def _persist_db_revoke(self, jti: str, expiry_unix: float) -> None:
        from datetime import datetime, timezone
        from ..core.database import SessionLocal
        from ..models.models import RevokedToken

        exp_dt = datetime.fromtimestamp(expiry_unix, tz=timezone.utc).replace(tzinfo=None)
        now_dt = datetime.now(timezone.utc).replace(tzinfo=None)
        db = SessionLocal()
        try:
            existing = db.query(RevokedToken).filter(RevokedToken.jti == jti).first()
            if existing is None:
                db.add(RevokedToken(jti=jti, expires_at=exp_dt))
            else:
                existing.expires_at = exp_dt
            self._op_counter += 1
            if self._op_counter % 50 == 0:
                db.query(RevokedToken).filter(RevokedToken.expires_at <= now_dt).delete(
                    synchronize_session=False
                )
            db.commit()
        except Exception:
            db.rollback()
        finally:
            db.close()

    def _check_db_revoked(self, jti: str) -> Optional[float]:
        from datetime import datetime, timezone
        from ..core.database import SessionLocal
        from ..models.models import RevokedToken

        now_dt = datetime.now(timezone.utc).replace(tzinfo=None)
        db = SessionLocal()
        try:
            row = (
                db.query(RevokedToken)
                .filter(RevokedToken.jti == jti, RevokedToken.expires_at > now_dt)
                .first()
            )
            if row is None:
                return None
            return row.expires_at.replace(tzinfo=timezone.utc).timestamp()
        except Exception:
            return None
        finally:
            db.close()

    def revoke(self, jti: Optional[str], exp_ts: Optional[Any]) -> None:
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

        with self._lock:
            if len(self._revoked) >= self.max_entries:
                self._prune_expired(now_unix)
                if len(self._revoked) >= self.max_entries:
                    overflow = len(self._revoked) - self.max_entries + 1
                    for k in list(self._revoked.keys())[:overflow]:
                        self._revoked.pop(k, None)
            self._revoked[cleaned] = expiry

        self._persist_db_revoke(cleaned, expiry)

    def is_revoked(self, jti: Optional[str]) -> bool:
        cleaned = (jti or "").strip()[:64]
        if not cleaned:
            return False
        now_unix = time.time()
        with self._lock:
            exp_ts = self._revoked.get(cleaned)
            if exp_ts is not None:
                if exp_ts <= now_unix:
                    self._revoked.pop(cleaned, None)
                    return False
                return True

        db_exp = self._check_db_revoked(cleaned)
        if db_exp is not None and db_exp > now_unix:
            with self._lock:
                self._revoked[cleaned] = db_exp
            return True
        return False

    def clear(self) -> None:
        with self._lock:
            self._revoked.clear()


token_denylist = TokenDenylist()


def revoke_jti(jti: Optional[str], exp_ts: Optional[Any]) -> None:
    token_denylist.revoke(jti, exp_ts)


def is_jti_revoked(jti: Optional[str]) -> bool:
    return token_denylist.is_revoked(jti)
