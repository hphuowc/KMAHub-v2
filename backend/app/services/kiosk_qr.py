"""
KMA Hub — Rotating HMAC-SHA256 Kiosk QR Token Service (ATT-DEC-04)
File: backend/app/services/kiosk_qr.py

Generates compact (~36 char) QR payloads `eid:slot:hmac16` (64-bit HMAC-SHA256) that rotate every 7 seconds
so a hall projector displays a sharp, low-density QR code readable from 15-20m away.
"""

import hmac
import hashlib
import secrets
import time
from typing import Optional, Tuple


def generate_kiosk_secret() -> str:
    """Generates a cryptographically secure 48-char hex secret for an event's Kiosk QR."""
    return secrets.token_hex(24)


def compute_kiosk_slot(now_ts: Optional[float] = None, step_seconds: int = 7) -> Tuple[int, int]:
    """
    Returns (slot_index, seconds_remaining_in_slot).
    """
    ts = time.time() if now_ts is None else float(now_ts)
    step = max(3, int(step_seconds))
    slot = int(ts // step)
    elapsed = ts - (slot * step)
    remaining = max(1, int(step - elapsed + 0.999))
    return slot, remaining


def _compute_hmac16(event_id: str, secret: str, slot: int) -> str:
    msg = f"{event_id}:{slot}".encode("utf-8")
    digest = hmac.new(secret.encode("utf-8"), msg, hashlib.sha256).hexdigest()
    return digest[:16]


def build_kiosk_qr_payload(event_id: str, secret: str, slot: int) -> str:
    """Returns compact payload `eid:slot:hmac16` (64-bit HMAC-SHA256 tag)."""
    sig = _compute_hmac16(event_id, secret, slot)
    return f"{event_id}:{slot}:{sig}"


def verify_kiosk_qr_payload(
    payload: str,
    expected_event_id: str,
    secret: str,
    step_seconds: int = 7,
    grace_slots: int = 2,
    now_ts: Optional[float] = None,
) -> Tuple[bool, str]:
    """
    Validates a student-scanned Kiosk QR payload within [cur_slot - grace_slots, cur_slot + 1]
    (allowing slot_age == -1 for multi-node NTP clock skew tolerance). Uses constant-time `hmac.compare_digest`.
    """
    cleaned = (payload or "").strip()
    parts = cleaned.split(":")
    if len(parts) != 3:
        return False, "Mã QR điểm danh không đúng định dạng."

    eid, slot_str, provided_sig = parts[0].strip(), parts[1].strip(), parts[2].strip().lower()
    if eid != expected_event_id:
        return False, "Mã QR không thuộc sự kiện bạn đang chọn điểm danh."

    try:
        scanned_slot = int(slot_str)
    except ValueError:
        return False, "Mã QR chứa mốc thời gian không hợp lệ."

    if not secret:
        return False, "Sự kiện chưa kích hoạt khóa Kiosk QR."

    step = max(3, int(step_seconds))
    cur_slot, _ = compute_kiosk_slot(now_ts=now_ts, step_seconds=step)
    slot_age = cur_slot - scanned_slot
    if slot_age < -1 or slot_age > max(0, int(grace_slots)):
        return (
            False,
            f"Mã QR đã hết hiệu lực hoặc mốc thời gian không hợp lệ (mã đổi mỗi {step} giây). "
            "Vui lòng hướng camera quét lại màn hình chiếu.",
        )

    expected_sig = _compute_hmac16(expected_event_id, secret, scanned_slot)
    if not hmac.compare_digest(provided_sig, expected_sig):
        return False, "Chữ ký mã QR không hợp lệ. Vui lòng quét trực tiếp từ màn hình hội trường."

    return True, "Mã QR hội trường hợp lệ."
