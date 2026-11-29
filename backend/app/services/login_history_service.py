"""
KMA Hub — Login Session History Service (IP, Device/Browser Parser & MySQL Logger)
File: backend/app/services/login_history_service.py
"""

import ipaddress
from typing import Optional
from fastapi import Request
from sqlalchemy.orm import Session

from ..core.config import settings
from ..core.time_utils import vn_now
from ..models.models import LoginHistory, User


def _normalize_ip(raw: str) -> Optional[str]:
    """Validates and normalizes an IPv4/IPv6 literal, mapping ::1 to 127.0.0.1."""
    cleaned = (raw or "").strip()
    if not cleaned:
        return None
    try:
        parsed = ipaddress.ip_address(cleaned)
    except ValueError:
        return None
    normalized = str(parsed)
    return "127.0.0.1" if normalized == "::1" else normalized[:64]


def extract_client_ip(request: Optional[Request]) -> str:
    """
    SEC-AUD-01: Extracts real client IP without unconditionally trusting client-spoofed
    X-Forwarded-For headers. Only parses XFF when peer IP is in settings.TRUSTED_PROXY_IPS,
    selecting the rightmost non-trusted valid IP hop.
    """
    if request is None:
        return "unknown"

    peer_raw = request.client.host if request.client else ""
    peer_ip = _normalize_ip(peer_raw) or "unknown"

    trusted_proxies = {
        norm
        for ip in (settings.TRUSTED_PROXY_IPS or [])
        if (norm := _normalize_ip(ip)) is not None
    }
    if peer_ip in trusted_proxies:
        xff = (request.headers.get("x-forwarded-for") or "").strip()
        if xff:
            hops = [h.strip() for h in xff.split(",") if h.strip()]
            valid_hops = [norm for h in hops if (norm := _normalize_ip(h)) is not None]
            for hop in reversed(valid_hops):
                if hop not in trusted_proxies:
                    return hop
            if valid_hops:
                return valid_hops[0]

    return peer_ip


def parse_device_label(user_agent: str) -> str:
    """Parses raw User-Agent into a concise human-readable `Browser • OS` label."""
    ua = (user_agent or "").strip()
    if not ua:
        return "Thiết bị không xác định"
    low = ua.lower()

    if "zalo" in low:
        browser = "Zalo In-App"
    elif "fban" in low or "fbav" in low or "messenger" in low:
        browser = "Facebook / Messenger"
    elif "edg/" in low or "edge/" in low:
        browser = "Microsoft Edge"
    elif "coc_coc_browser" in low:
        browser = "Cốc Cốc"
    elif "opr/" in low or "opera" in low:
        browser = "Opera"
    elif "firefox/" in low:
        browser = "Firefox"
    elif "chrome/" in low or "crios/" in low:
        browser = "Chrome"
    elif "safari/" in low:
        browser = "Safari"
    elif "python" in low or "httpx" in low or "curl" in low:
        browser = "API Client"
    else:
        browser = "Trình duyệt khác"

    if "iphone" in low:
        os_name = "iPhone (iOS)"
    elif "ipad" in low:
        os_name = "iPad (iPadOS)"
    elif "android" in low:
        os_name = "Android"
    elif "windows nt 10" in low or "windows nt 11" in low or "windows" in low:
        os_name = "Windows"
    elif "mac os x" in low or "macintosh" in low:
        os_name = "macOS"
    elif "linux" in low:
        os_name = "Linux"
    else:
        os_name = "Hệ điều hành khác"

    return f"{browser} • {os_name}"


def record_login_event(
    db: Session,
    *,
    user: Optional[User],
    username_attempted: str,
    request: Optional[Request],
    status: str,
    detail: str = "",
) -> LoginHistory:
    """Persists a login session record into MySQL `login_history`."""
    ip_addr = extract_client_ip(request)
    ua_raw = (request.headers.get("user-agent") or "")[:300] if request else ""
    device = parse_device_label(ua_raw)
    role_val = user.role if (user and user.role in ("student", "btc", "admin")) else "unknown"

    entry = LoginHistory(
        user_id=user.id if user else None,
        username_attempted=(username_attempted or "")[:100],
        actor_role=role_val,
        ip_address=ip_addr,
        user_agent=ua_raw or None,
        device_label=device,
        status=status if status in ("SUCCESS", "FAILED", "LOCKED") else "FAILED",
        detail=(detail or "")[:255] or None,
        logged_in_at=vn_now(),
    )
    db.add(entry)
    return entry
