"""
KMA Hub — Attendance Verification API Router
Supports Kiosk QR 5s HMAC + One-Time 25s Liveness Nonce + Real ONNX Face AI (SCRFD + ArcFace + MiniFASNetV2)
+ 3-Zone Automatic Triage (VALID / RETRY / PENDING_REVIEW) + Non-Blocking Threadpool Concurrency.
File: backend/app/routers/attendance.py
"""

import asyncio
import math
import secrets
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, Optional

from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile, status
from fastapi.security import HTTPAuthorizationCredentials
from sqlalchemy import or_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, joinedload
from starlette.concurrency import run_in_threadpool

from ..core.config import settings
from ..core.database import SessionLocal, get_db
from ..core.dependencies import get_current_user, security_scheme
from ..core.security import decode_access_token
from ..core.time_utils import VN_TZ, vn_now
from ..models.models import (
    Event,
    EventRegistration,
    Attendance,
    AttendanceChallenge,
    MakeupRequest,
    Notification,
    User,
)
from ..schemas.schemas import (
    AttendanceSessionRequest,
    AttendanceSessionResponse,
    AttendanceVerifyResponse,
)
from ..services.event_helpers import (
    evaluate_student_event_drl,
    find_overlapping_participated_event,
    format_overlap_time_range,
)
from ..services.gps_geofence import is_within_geofence
from ..services.face_ai import (
    PASSIVE_STRONG_SPOOF_THRESHOLD,
    compute_image_hashes,
    get_ai_engine_status,
    hamming_distance_hex,
    verify_attendance_faces_onnx,
)
from ..services.kiosk_qr import generate_kiosk_secret, verify_kiosk_qr_payload
from ..services.rate_limiter import SlidingWindowLimiter
from ..services.time_engine import evaluate_attendance_window
from ..services.system_config_service import get_runtime_config, record_audit_log
from ..services.uploads import (
    read_and_validate_uploaded_image,
    save_image_bytes,
    delete_uploaded_file,
)

router = APIRouter(prefix="/attendance", tags=["Attendance"])

_FACE_AI_SEMAPHORE = asyncio.Semaphore(max(1, int(settings.FACE_AI_MAX_CONCURRENCY)))
_MOBILE_UA_TOKENS = ("android", "iphone", "ipad", "ipod", "mobile", "windows phone")

# SEC-AUD-04 & F-04: Shared bounded per-user sliding-window rate limiters
_ATT_SESSION_LIMITER = SlidingWindowLimiter(window_seconds=300, max_requests=20, max_keys=4000)
_ATT_VERIFY_LIMITER = SlidingWindowLimiter(window_seconds=300, max_requests=30, max_keys=4000)


def _is_mobile_user_agent(ua: str) -> bool:
    lowered = (ua or "").lower()
    return any(tok in lowered for tok in _MOBILE_UA_TOKENS)


def _assert_mobile_client(request: Request) -> None:
    if settings.BLOCK_DESKTOP_ATTENDANCE and not _is_mobile_user_agent(request.headers.get("user-agent", "")):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Chính sách an toàn yêu cầu điểm danh trực tiếp trên điện thoại cá nhân (không dùng trình duyệt máy tính).",
        )


def _assert_phase_open_and_unclaimed(
    db: Session,
    event: Event,
    user: User,
    phase: Optional[str],
    cfg: dict,
    now,
) -> str:
    """
    Validates (or resolves) the attendance phase against the live event window, checks `midcheck_enabled`,
    and enforces single-phase idempotency + no pending makeup request.
    """
    win = evaluate_attendance_window(
        start_time=event.start_time,
        end_time=event.end_time,
        now=now,
        checkin_before_min=cfg["checkin_window_before"],
        checkin_after_min=cfg["checkin_window_after"],
        checkout_before_min=cfg["checkout_window_before"],
        checkout_after_min=cfg["checkout_window_after"],
        manual_phase=event.manual_phase,
        manual_phase_expires_at=event.manual_phase_expires_at,
    )

    requested_phase = (phase or "").strip().upper()
    if requested_phase:
        if requested_phase not in ("CHECKIN", "MIDCHECK", "CHECKOUT"):
            raise HTTPException(
                status_code=400,
                detail="Loại điểm danh phải là CHECKIN, MIDCHECK hoặc CHECKOUT.",
            )
        resolved_phase = requested_phase
    else:
        if win["active_phase"] == "CLOSED":
            raise HTTPException(
                status_code=400,
                detail="Hiện đang ngoài khung thời gian điểm danh của sự kiện.",
            )
        resolved_phase = win["active_phase"]

    if resolved_phase == "MIDCHECK" and not bool(event.midcheck_enabled):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Sự kiện này không bật lượt điểm danh giữa giờ (MIDCHECK).",
        )

    if requested_phase and (
        (resolved_phase == "CHECKIN" and not win["in_checkin"])
        or (resolved_phase == "MIDCHECK" and not win["in_midcheck"])
        or (resolved_phase == "CHECKOUT" and not win["in_checkout"])
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Hiện đang ngoài khung thời gian mở lượt {resolved_phase} của sự kiện.",
        )

    # Idempotency check (AC-08: also block finalized REJECTED/INVALID)
    existing_phase = (
        db.query(Attendance)
        .filter(
            Attendance.event_id == event.id,
            Attendance.user_id == user.id,
            Attendance.check_type == resolved_phase,
            Attendance.validation_status.in_(
                ["VALID", "MANUAL_APPROVED", "PENDING_REVIEW", "REJECTED", "INVALID"]
            ),
        )
        .order_by(Attendance.id.desc())
        .first()
    )
    if existing_phase:
        if existing_phase.validation_status in ("VALID", "MANUAL_APPROVED"):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Bạn đã hoàn tất lượt {resolved_phase} hợp lệ cho sự kiện này rồi.",
            )
        if existing_phase.validation_status in ("REJECTED", "INVALID"):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=(
                    f"Lượt {resolved_phase} của bạn đã bị từ chối hoặc xác định không hợp lệ trước đó. "
                    "Vui lòng liên hệ BTC nếu cần hỗ trợ."
                ),
            )
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Lượt {resolved_phase} của bạn đã được ghi nhận và đang chờ BTC xét duyệt.",
        )

    _assert_no_pending_makeup(db, event, user.id, resolved_phase)
    return resolved_phase


def _assert_student_event_ready(db: Session, event_id: str, current_user: User) -> Event:
    if current_user.role != "student":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Chỉ tài khoản Sinh viên mới có thể thực hiện điểm danh.",
        )

    event = db.query(Event).filter(Event.id == event_id).first()
    if not event:
        raise HTTPException(status_code=404, detail="Không tìm thấy sự kiện.")

    if event.moderation_status == "locked" or event.status == "cancelled":
        raise HTTPException(status_code=400, detail="Sự kiện hiện đang bị khóa hoặc đã hủy.")

    reg = (
        db.query(EventRegistration)
        .filter(
            EventRegistration.event_id == event.id,
            EventRegistration.user_id == current_user.id,
            EventRegistration.status == "registered",
        )
        .first()
    )
    if not reg:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Bạn chưa đăng ký tham gia sự kiện này.",
        )
    return event


def _assert_no_pending_makeup(
    db: Session,
    event: Event,
    user_id: str,
    phase: str,
    for_update: bool = False,
) -> None:
    """AC-05: Rejects live attendance when a PENDING_REVIEW makeup request already covers this phase."""
    covering_types = (
        [phase, "BOTH"]
        if phase in ("CHECKIN", "CHECKOUT") or (phase == "MIDCHECK" and bool(event.midcheck_enabled))
        else [phase]
    )
    q = db.query(MakeupRequest.id).filter(
        MakeupRequest.event_id == event.id,
        MakeupRequest.user_id == user_id,
        MakeupRequest.status == "PENDING_REVIEW",
        MakeupRequest.check_type.in_(covering_types),
    )
    if for_update:
        q = q.with_for_update()
    if q.first() is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Bạn đã gửi đơn điểm danh bù đang chờ duyệt cho lượt này.",
        )


_HIGH_PRIORITY_WARNING_PREFIX = "[CẢNH BÁO NGHI VẤN - CẦN BTC KIỂM TRA] "
_KIOSK_MIN_CAMPUS_RADIUS_METERS = 200
_KIOSK_MAX_GPS_ACC_METERS = 250.0


class AttendanceVerifyResult(AttendanceVerifyResponse):
    retry_code: Optional[str] = None
    nonce_expires_at_ms: Optional[int] = None


def _build_actionable_retry_message(retry_code: Optional[str], challenge_dir: str) -> str:
    """AC-07: Actionable Vietnamese RETRY guidance strictly free of numeric biometric/liveness/angle scores."""
    dir_vn = "TRÁI" if (challenge_dir or "").upper() == "LEFT" else "PHẢI"
    code = (retry_code or "GENERIC").upper()
    if code == "WRONG_DIRECTION":
        return (
            f"Bạn vừa quay đầu ngược hướng yêu cầu. "
            f"Hãy quay nhẹ đầu về phía vai {dir_vn} của bạn rồi chụp lại."
        )
    if code == "MULTIPLE_FACES":
        return (
            "Phát hiện nhiều hơn một khuôn mặt trong khung hình. "
            "Vui lòng chỉ để một mình bạn trước camera rồi thử lại."
        )
    if code == "BLURRY":
        return (
            "Ảnh chụp bị mờ hoặc rung tay. "
            "Hãy giữ chắc điện thoại, lau sạch ống kính và chụp lại."
        )
    if code == "TOO_DARK":
        return (
            "Khung hình quá tối, không đủ ánh sáng nhận diện khuôn mặt. "
            "Hãy di chuyển tới nơi đủ sáng hơn hoặc tăng độ sáng màn hình rồi thử lại."
        )
    if code == "FACE_TOO_SMALL":
        return (
            "Khuôn mặt ở quá xa camera. "
            "Hãy đưa điện thoại lại gần hơn sao cho khuôn mặt nằm gọn trong khung và thử lại."
        )
    if code == "TURN_MORE":
        return (
            f"Chưa ghi nhận chuyển động quay đầu sang {dir_vn} rõ rệt. "
            f"Hãy giữ yên vai, quay nhẹ đầu về phía vai {dir_vn} rồi chụp lại."
        )
    if code == "NOT_FRONTAL":
        return (
            "Ảnh bước đầu chưa chính diện. "
            "Hãy nhìn thẳng trực tiếp vào camera ở bước đầu trước khi quay đầu."
        )
    if code == "NO_FACE":
        return (
            "Không phát hiện thấy khuôn mặt trong khung hình. "
            "Hãy đưa khuôn mặt vào giữa khung, đủ ánh sáng và thử lại."
        )
    if code == "GPS_OUT_OF_RANGE":
        return (
            "Vị trí GPS hiện nằm ngoài khu vực tổ chức sự kiện. "
            "Hãy di chuyển vào đúng địa điểm, làm mới định vị GPS và thử lại."
        )
    if code == "GPS_INACCURATE":
        return (
            "Tín hiệu GPS chưa đạt độ chính xác yêu cầu. "
            "Hãy bật định vị chính xác cao, đứng gần cửa sổ hoặc nơi thoáng rồi thử lại."
        )
    return (
        f"Khuôn mặt hoặc thao tác quay đầu chưa đạt yêu cầu xác thực. "
        f"Vui lòng giữ camera ổn định, đủ ánh sáng, nhìn thẳng rồi quay nhẹ sang {dir_vn} và thử lại."
    )


@router.get("/window-config")
def get_attendance_window_config(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Returns active runtime timing rules (omits internal anti-cheat thresholds for students — SEC-07)."""
    cfg = get_runtime_config(db)
    now_vn = vn_now()
    server_time_ms = int(datetime.now(timezone.utc).timestamp() * 1000)
    max_gps_acc = float(cfg.get("max_gps_acc", 100.0))
    kiosk_max_gps_acc = max(max_gps_acc, _KIOSK_MAX_GPS_ACC_METERS)
    kiosk_campus_radius = max(float(settings.KIOSK_CAMPUS_GPS_RADIUS_METERS), float(_KIOSK_MIN_CAMPUS_RADIUS_METERS))
    base_payload = {
        "default_radius": cfg["default_radius"],
        "max_gps_acc": max_gps_acc,
        "kiosk_max_gps_acc": kiosk_max_gps_acc,
        "checkin_window_before": cfg["checkin_window_before"],
        "checkin_window_after": cfg["checkin_window_after"],
        "checkout_window_before": cfg["checkout_window_before"],
        "checkout_window_after": cfg["checkout_window_after"],
        "makeup_hours_after_end": cfg["makeup_hours_after_end"],
        "kiosk_qr_step_seconds": settings.KIOSK_QR_STEP_SECONDS,
        "kiosk_campus_gps_radius_meters": kiosk_campus_radius,
        "session_nonce_ttl_seconds": settings.SESSION_NONCE_TTL_SECONDS,
        "block_desktop_attendance": settings.BLOCK_DESKTOP_ATTENDANCE,
        "server_time": now_vn.isoformat(),
        "server_time_ms": server_time_ms,
    }
    if current_user.role in ("admin", "btc"):
        return {
            **cfg,
            **base_payload,
            "ai_engine": get_ai_engine_status(),
        }
    return base_payload


@router.post("/session", response_model=AttendanceSessionResponse)
def create_attendance_session(
    payload: AttendanceSessionRequest,
    request: Request,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Step 1 of Self-Service Attendance (ATT-DEC-03 / ATT-DEC-04):
    - If event uses `kiosk_qr`, validates the rotating 5s HMAC QR payload (`eid:slot:hmac8`, ±1 slot grace).
    - Verifies active phase (Check-in / Midcheck / Check-out) and idempotency.
    - Issues a one-time 25s `session_nonce` and a random head-turn direction (`LEFT` or `RIGHT`).
    """
    _assert_mobile_client(request)

    _ATT_SESSION_LIMITER.consume(
        current_user.id,
        "Bạn đang tạo phiên điểm danh quá nhanh. Vui lòng chờ một lát rồi thử lại.",
    )

    if current_user.role != "student":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Chỉ tài khoản Sinh viên mới có thể thực hiện điểm danh.",
        )

    # Global lock order: User (FOR UPDATE) -> Event -> EventRegistration -> AttendanceChallenge
    student_id = current_user.id
    db.rollback()
    locked_user = (
        db.query(User)
        .filter(User.id == student_id, User.is_active == True)  # noqa: E712
        .populate_existing()
        .with_for_update()
        .first()
    )
    if not locked_user:
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Tài khoản không tồn tại hoặc đã bị vô hiệu hóa.",
        )
    current_user = locked_user

    event = _assert_student_event_ready(db, payload.event_id, current_user)
    conflict_ev = find_overlapping_participated_event(db, current_user.id, event)
    if conflict_ev is not None:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=(
                f'Bạn đã có lượt điểm danh/đơn bù tại sự kiện "{conflict_ev.title}" '
                f"({format_overlap_time_range(conflict_ev)}) trùng khung giờ. "
                "Hệ thống chỉ ghi nhận tối đa 1 sự kiện trong cùng khung giờ."
            ),
        )
    cfg = get_runtime_config(db)
    now = vn_now()
    phase = _assert_phase_open_and_unclaimed(db, event, current_user, payload.check_type, cfg, now)

    mode = event.attendance_mode or "kiosk_qr"
    qr_verified = False
    if mode == "kiosk_qr":
        if not event.kiosk_secret:
            locked_ev = (
                db.query(Event)
                .filter(Event.id == event.id)
                .populate_existing()
                .with_for_update()
                .first()
            )
            if locked_ev and not locked_ev.kiosk_secret:
                locked_ev.kiosk_secret = generate_kiosk_secret()
                db.flush()
            if locked_ev:
                event = locked_ev
        ok_qr, qr_msg = verify_kiosk_qr_payload(
            payload=payload.qr_payload or "",
            expected_event_id=event.id,
            secret=event.kiosk_secret,
            step_seconds=settings.KIOSK_QR_STEP_SECONDS,
            grace_slots=2,
        )
        if not ok_qr:
            raise HTTPException(status_code=status.HTTP_400_BAD_REQUEST, detail=qr_msg)
        qr_verified = True

    # SEC-H02: Lock student's registration to prevent concurrent parallel nonces,
    # enforce sticky direction & carry over cumulative attempt_count within 30-min phase window.
    (
        db.query(EventRegistration)
        .filter(
            EventRegistration.event_id == event.id,
            EventRegistration.user_id == current_user.id,
            EventRegistration.status == "registered",
        )
        .with_for_update()
        .first()
    )

    window_start = now - timedelta(minutes=30)
    # Only purge challenges older than the 30-min sticky window so cumulative tracking stays intact
    db.query(AttendanceChallenge).filter(
        AttendanceChallenge.user_id == current_user.id,
        AttendanceChallenge.created_at < window_start,
        AttendanceChallenge.expires_at < now,
    ).delete(synchronize_session=False)

    recent_challenges = (
        db.query(AttendanceChallenge)
        .filter(
            AttendanceChallenge.event_id == event.id,
            AttendanceChallenge.user_id == current_user.id,
            AttendanceChallenge.check_type == phase,
            AttendanceChallenge.created_at >= window_start,
        )
        .order_by(AttendanceChallenge.created_at.desc())
        .with_for_update()
        .all()
    )

    max_attempts = 3
    carried_attempts = max((int(c.attempt_count or 0) for c in recent_challenges), default=0)
    if carried_attempts >= max_attempts:
        raise HTTPException(
            status_code=status.HTTP_429_TOO_MANY_REQUESTS,
            detail="Bạn đã sử dụng hết 3 lượt thử cho phiên điểm danh này trong 30 phút qua. Vui lòng liên hệ BTC để được hỗ trợ.",
        )

    # Reuse sticky direction within the 30-min window to prevent LEFT/RIGHT cherry-picking
    direction = recent_challenges[0].direction if recent_challenges else secrets.choice(["LEFT", "RIGHT"])

    # Consume all previous active nonces for this (event, user, check_type) to prevent parallel nonce holding
    for old_c in recent_challenges:
        if old_c.consumed_at is None:
            old_c.consumed_at = now

    ttl_seconds = max(15, int(settings.SESSION_NONCE_TTL_SECONDS))
    nonce = secrets.token_urlsafe(24)
    expires_at = now + timedelta(seconds=ttl_seconds)

    challenge = AttendanceChallenge(
        nonce=nonce,
        event_id=event.id,
        user_id=current_user.id,
        check_type=phase,
        direction=direction,
        qr_verified=qr_verified,
        attempt_count=carried_attempts,
        expires_at=expires_at,
        created_at=now,
    )
    db.add(challenge)
    db.commit()

    return AttendanceSessionResponse(
        session_nonce=nonce,
        event_id=event.id,
        check_type=phase,
        direction=direction,
        direction_label=(
            "Quay nhẹ đầu sang TRÁI (15°–20°, về phía vai trái)"
            if direction == "LEFT"
            else "Quay nhẹ đầu sang PHẢI (15°–20°, về phía vai phải)"
        ),
        qr_verified=qr_verified,
        verification_mode=mode,
        expires_at=expires_at,
        ttl_seconds=ttl_seconds,
        max_attempts=max_attempts,
        remaining_attempts=max(0, max_attempts - carried_attempts),
    )


def _verify_auth_and_rate_limit_sync(
    *,
    request: Request,
    credentials: Optional[HTTPAuthorizationCredentials],
) -> str:
    """
    Fast short-lived DB authentication, student role check, and per-user rate limit
    executed BEFORE reading, validating, or decoding uploaded camera frames.
    """
    db = SessionLocal()
    try:
        current_user = get_current_user(request=request, credentials=credentials, db=db)
        if current_user.role != "student":
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Chỉ tài khoản Sinh viên mới có thể thực hiện điểm danh.",
            )
        _ATT_VERIFY_LIMITER.consume(
            current_user.id,
            "Bạn gửi yêu cầu điểm danh quá nhiều lần liên tiếp. Vui lòng chờ một lát rồi thử lại.",
        )
        return current_user.id
    finally:
        db.close()


def _verify_phase1_precheck(
    *,
    request: Request,
    credentials: Optional[HTTPAuthorizationCredentials],
    event_id: str,
    raw_phase: str,
    user_latitude: float,
    user_longitude: float,
    gps_accuracy: Optional[float],
    cleaned_nonce: str,
    has_both_frames: bool,
    frame1_sha256: Optional[str],
    frame2_sha256: Optional[str],
) -> Dict[str, Any]:
    """
    Phase 1 (Short-lived DB session closed BEFORE _FACE_AI_SEMAPHORE / ONNX):
    - Re-validates authenticated student (rate limit already consumed prior to image decoding).
    - Verifies event, registration, live window, idempotency, and session_nonce.
    - Does NOT increment `attempt_count` (so 503 overload burns 0 attempts).
    - Evaluates GPS geofence (with indoor uncertainty allowance for kiosk_qr).
    - Checks exact SHA-256 replay and loads 30-day/same-event perceptual hashes + reference embedding.
    """
    db = SessionLocal()
    try:
        current_user = get_current_user(request=request, credentials=credentials, db=db)

        event = _assert_student_event_ready(db, event_id, current_user)
        mode = event.attendance_mode or "kiosk_qr"
        now = vn_now()
        cfg = get_runtime_config(db)

        phase = _assert_phase_open_and_unclaimed(db, event, current_user, raw_phase, cfg, now)

        conflict_ev = find_overlapping_participated_event(db, current_user.id, event)
        if conflict_ev is not None:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=(
                    f'Bạn đã có lượt điểm danh/đơn bù tại sự kiện "{conflict_ev.title}" '
                    f"({format_overlap_time_range(conflict_ev)}) trùng khung giờ. "
                    "Hệ thống chỉ ghi nhận tối đa 1 sự kiện trong cùng khung giờ."
                ),
            )

        if not cleaned_nonce:
            if mode == "kiosk_qr":
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Sự kiện áp dụng Kiosk QR: vui lòng quét mã QR xoay vòng trên màn hình hội trường trước khi chụp khuôn mặt.",
                )
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Thiếu phiên xác thực (session_nonce). Vui lòng bấm bắt đầu phiên điểm danh trước khi chụp khuôn mặt.",
            )

        challenge = (
            db.query(AttendanceChallenge)
            .filter(
                AttendanceChallenge.nonce == cleaned_nonce,
                AttendanceChallenge.user_id == current_user.id,
                AttendanceChallenge.event_id == event.id,
            )
            .first()
        )
        if not challenge:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Phiên xác thực (session nonce) không tồn tại hoặc không thuộc tài khoản này.",
            )
        if challenge.consumed_at is not None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Phiên xác thực này đã được sử dụng. Vui lòng tạo phiên mới.",
            )
        if challenge.expires_at < now:
            ttl_sec = max(15, int(settings.SESSION_NONCE_TTL_SECONDS))
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=f"Phiên xác thực {ttl_sec} giây đã hết hạn. Vui lòng bắt đầu lại phiên điểm danh.",
            )
        if challenge.check_type != phase:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Loại điểm danh không khớp với phiên xác thực đã cấp.",
            )
        if mode == "kiosk_qr" and not challenge.qr_verified:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Phiên xác thực chưa hoàn tất bước quét Kiosk QR.",
            )
        prior_attempt_count = int(challenge.attempt_count or 0)
        if prior_attempt_count >= 3:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Phiên xác thực đã hết lượt thử, hết hạn hoặc đã được sử dụng. Vui lòng tạo phiên mới.",
            )

        if not has_both_frames:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Vui lòng chụp đầy đủ 2 ảnh xác thực (ảnh chính diện và ảnh quay đầu Liveness).",
            )

        # GPS Geofencing + Accuracy evaluation
        base_radius = int(event.radius_meters or cfg["default_radius"])
        valid_acc_value = (
            gps_accuracy is not None
            and math.isfinite(gps_accuracy)
            and float(gps_accuracy) > 0.0
        )
        stored_gps_accuracy = (
            min(round(float(gps_accuracy), 2), 999999.99) if valid_acc_value else None
        )

        if mode == "kiosk_qr":
            allowed_radius = max(
                base_radius,
                int(settings.KIOSK_CAMPUS_GPS_RADIUS_METERS),
                _KIOSK_MIN_CAMPUS_RADIUS_METERS,
            )
            max_acc = max(float(cfg["max_gps_acc"]), _KIOSK_MAX_GPS_ACC_METERS)
            gps_in_radius, distance_meters = is_within_geofence(
                user_lat=user_latitude,
                user_lon=user_longitude,
                event_lat=float(event.latitude),
                event_lon=float(event.longitude),
                allowed_radius_meters=allowed_radius,
                gps_accuracy=(float(gps_accuracy) if valid_acc_value else None),
                max_accuracy_allowance=80.0,
            )
        else:
            allowed_radius = base_radius
            max_acc = float(cfg["max_gps_acc"])
            gps_in_radius, distance_meters = is_within_geofence(
                user_lat=user_latitude,
                user_lon=user_longitude,
                event_lat=float(event.latitude),
                event_lon=float(event.longitude),
                allowed_radius_meters=allowed_radius,
                gps_accuracy=None,
                max_accuracy_allowance=0.0,
            )

        acc_ok = bool(valid_acc_value and float(gps_accuracy) <= max_acc)
        gps_valid = bool(gps_in_radius and acc_ok)

        # Deterministic exact SHA-256 replay check (AC-01)
        is_exact_sha_replay = bool(frame1_sha256 and frame2_sha256 and frame1_sha256 == frame2_sha256)
        submitted_shas = [s for s in {frame1_sha256, frame2_sha256} if s]
        if not is_exact_sha_replay and submitted_shas:
            exact_sha_hit = (
                db.query(Attendance.id)
                .filter(
                    Attendance.user_id == current_user.id,
                    or_(
                        Attendance.frame1_sha256.in_(submitted_shas),
                        Attendance.frame2_sha256.in_(submitted_shas),
                    ),
                )
                .first()
            )
            if exact_sha_hit is not None:
                is_exact_sha_replay = True

        # Load bounded 30-day (or same-event) perceptual dHash history for aligned-face comparison
        cutoff_30d = now - timedelta(days=30)
        prior_phashes = [
            (row[0], row[1])
            for row in db.query(Attendance.frame1_phash, Attendance.frame2_phash)
            .filter(
                Attendance.user_id == current_user.id,
                or_(
                    Attendance.checked_at >= cutoff_30d,
                    Attendance.event_id == event.id,
                ),
                or_(
                    Attendance.frame1_phash.isnot(None),
                    Attendance.frame2_phash.isnot(None),
                ),
            )
            .all()
        ]

        fp = current_user.face_profile
        has_registered_profile = fp is not None
        raw_saved_enc = fp.face_encoding if (fp and fp.face_encoding) else current_user.face_encoding
        saved_encoding = list(raw_saved_enc) if isinstance(raw_saved_enc, list) else None
        ref_image_url = fp.image_url if fp else None

        return {
            "user_id": current_user.id,
            "event_id": event.id,
            "event_title": event.title,
            "mode": mode,
            "phase": phase,
            "challenge_dir": challenge.direction,
            "qr_verified": bool(challenge.qr_verified),
            "prior_attempt_count": prior_attempt_count,
            "face_threshold_percent": float(cfg["face_threshold_percent"]),
            "allowed_radius": allowed_radius,
            "max_acc": max_acc,
            "gps_in_radius": gps_in_radius,
            "distance_meters": distance_meters,
            "valid_acc_value": valid_acc_value,
            "stored_gps_accuracy": stored_gps_accuracy,
            "acc_ok": acc_ok,
            "gps_valid": gps_valid,
            "is_exact_sha_replay": is_exact_sha_replay,
            "prior_phashes": prior_phashes,
            "has_registered_profile": has_registered_profile,
            "saved_encoding": saved_encoding,
            "ref_image_url": ref_image_url,
        }
    finally:
        db.close()


def _verify_phase3_commit(
    *,
    ctx: Dict[str, Any],
    cleaned_nonce: str,
    user_latitude: float,
    user_longitude: float,
    gps_accuracy: Optional[float],
    frame1_bytes: bytes,
    frame1_name: str,
    frame2_bytes: bytes,
    frame2_name: str,
    frame1_sha256: str,
    frame2_sha256: str,
    effective_phash1: Optional[str],
    effective_phash2: Optional[str],
    outcome: Any,
    is_phash_replay: bool,
    gps_fast_fail_retry: bool,
) -> AttendanceVerifyResult:
    """
    Phase 3 (Short-lived atomic DB commit after ONNX finishes):
    - Locks AttendanceChallenge FOR UPDATE & re-verifies Event with_for_update(read=True).
    - Refreshes `now = vn_now()` and increments `attempt_count += 1`.
    - On RETRY: extends `expires_at` by +15s (capped at 90s from creation), writes ZERO files to disk,
      and returns non-numeric `retry_code` + actionable Vietnamese guidance (AC-07).
    - On FINAL commit: saves sanitized JPEGs to disk (preserving evidence for VALID, PENDING_REVIEW,
      and INVALID), atomically consumes nonce, writes Attendance/Notification/AuditLog, and commits.
    """
    db = SessionLocal()
    captured_url: Optional[str] = None
    frame2_url: Optional[str] = None
    try:
        user_id = ctx["user_id"]
        event_id = ctx["event_id"]
        phase = ctx["phase"]
        mode = ctx["mode"]
        challenge_dir = ctx["challenge_dir"]
        qr_verified = bool(ctx["qr_verified"])
        allowed_radius = int(ctx["allowed_radius"])
        max_acc = float(ctx["max_acc"])
        gps_in_radius = bool(ctx["gps_in_radius"])
        distance_meters = float(ctx["distance_meters"])
        valid_acc_value = bool(ctx["valid_acc_value"])
        stored_gps_accuracy = ctx["stored_gps_accuracy"]
        acc_ok = bool(ctx["acc_ok"])
        gps_valid = bool(ctx["gps_valid"])
        is_exact_sha_replay = bool(ctx["is_exact_sha_replay"])
        has_registered_profile = bool(ctx["has_registered_profile"])

        # Global lock order: User (FOR UPDATE) -> Event (shared) -> AttendanceChallenge / EventRegistration -> Attendance -> MakeupRequest
        # Acquiring User FOR UPDATE as the very first query serializes concurrent overlapping /verify commits.
        current_user = (
            db.query(User)
            .filter(User.id == user_id, User.is_active == True)  # noqa: E712
            .with_for_update()
            .first()
        )
        if not current_user:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Tài khoản không tồn tại hoặc đã bị vô hiệu hóa.",
            )
        if current_user.role != "student":
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Chỉ tài khoản Sinh viên mới có thể thực hiện điểm danh.",
            )

        fresh_ev = (
            db.query(Event)
            .filter(Event.id == event_id)
            .with_for_update(read=True)
            .first()
        )
        if not fresh_ev or fresh_ev.moderation_status == "locked" or fresh_ev.status == "cancelled":
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Sự kiện hiện đang bị khóa hoặc đã hủy.",
            )
        event_title = fresh_ev.title

        # Security fix: re-check exact SHA-256 and perceptual dHash replay AFTER acquiring User FOR UPDATE
        # so concurrent back-to-back requests (or re-encoded copies across overlapping windows) cannot both commit VALID.
        if not is_exact_sha_replay:
            submitted_shas = [s for s in {frame1_sha256, frame2_sha256} if s]
            if submitted_shas:
                exact_sha_hit = (
                    db.query(Attendance.id)
                    .filter(
                        Attendance.user_id == user_id,
                        or_(
                            Attendance.frame1_sha256.in_(submitted_shas),
                            Attendance.frame2_sha256.in_(submitted_shas),
                        ),
                    )
                    .first()
                )
                if exact_sha_hit is not None:
                    is_exact_sha_replay = True

        if not is_exact_sha_replay and not is_phash_replay and not gps_fast_fail_retry:
            submitted_phashes = [ph for ph in (effective_phash1, effective_phash2) if ph]
            if submitted_phashes:
                cutoff_30d_p3 = vn_now() - timedelta(days=30)
                recent_phash_rows = (
                    db.query(Attendance.frame1_phash, Attendance.frame2_phash)
                    .filter(
                        Attendance.user_id == user_id,
                        or_(
                            Attendance.checked_at >= cutoff_30d_p3,
                            Attendance.event_id == event_id,
                        ),
                        or_(
                            Attendance.frame1_phash.isnot(None),
                            Attendance.frame2_phash.isnot(None),
                        ),
                    )
                    .all()
                )
                for p1, p2 in recent_phash_rows:
                    for existing_ph in (p1, p2):
                        if not existing_ph:
                            continue
                        if any(hamming_distance_hex(sub_ph, existing_ph) <= 6 for sub_ph in submitted_phashes):
                            is_phash_replay = True
                            break
                    if is_phash_replay:
                        break

        conflict_ev = find_overlapping_participated_event(db, user_id, fresh_ev)
        if conflict_ev is not None:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=(
                    f'Bạn đã có lượt điểm danh/đơn bù tại sự kiện "{conflict_ev.title}" '
                    f"({format_overlap_time_range(conflict_ev)}) trùng khung giờ. "
                    "Hệ thống chỉ ghi nhận tối đa 1 sự kiện trong cùng khung giờ."
                ),
            )

        now = vn_now()
        locked_challenge = (
            db.query(AttendanceChallenge)
            .filter(
                AttendanceChallenge.nonce == cleaned_nonce,
                AttendanceChallenge.user_id == user_id,
                AttendanceChallenge.event_id == event_id,
                AttendanceChallenge.check_type == phase,
            )
            .populate_existing()
            .with_for_update()
            .first()
        )
        if (
            not locked_challenge
            or locked_challenge.consumed_at is not None
            or (locked_challenge.expires_at + timedelta(seconds=15)) < now
            or int(locked_challenge.attempt_count or 0) >= 3
        ):
            db.rollback()
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Phiên xác thực đã hết lượt thử, hết hạn hoặc đã được sử dụng. Vui lòng tạo phiên mới.",
            )

        next_attempt_num = int(locked_challenge.attempt_count or 0) + 1
        if gps_fast_fail_retry and next_attempt_num >= 3:
            db.rollback()
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Yêu cầu điểm danh đang được xử lý song song, vui lòng thử lại.",
            )

        locked_challenge.attempt_count = next_attempt_num
        attempt_num = max(1, min(3, int(locked_challenge.attempt_count)))

        fas_score = getattr(outcome, "fas_score", None) if outcome is not None else None
        is_strong_spoof = bool(fas_score is not None and fas_score < PASSIVE_STRONG_SPOOF_THRESHOLD)

        # Determine if this attempt qualifies for RETRY (attempts 1..2 only):
        # - NEVER retry on exact SHA replay, perceptual replay, or strong passive spoof (preserve evidence!)
        # - In kiosk_qr mode, NEVER force a selfie retake when Face AI is VALID/PENDING_REVIEW and only indoor GPS failed
        # - When has_registered_profile is False, NEVER trap student in a gps_retry loop
        outcome_action = getattr(outcome, "action", None) if outcome is not None else None
        is_gps_only_retry = bool(
            (not is_exact_sha_replay)
            and (not is_phash_replay)
            and (not is_strong_spoof)
            and mode != "kiosk_qr"
            and has_registered_profile
            and (not gps_valid)
            and attempt_num < 3
            and (gps_fast_fail_retry or outcome_action in ("VALID", "RETRY"))
        )
        is_face_retry = bool(
            (not is_exact_sha_replay)
            and (not is_phash_replay)
            and (not is_strong_spoof)
            and outcome is not None
            and outcome_action == "RETRY"
            and attempt_num < 3
        )

        if is_face_retry or is_gps_only_retry:
            # Extend challenge.expires_at by +15s (capped at 90s from creation)
            max_expiry = locked_challenge.created_at + timedelta(seconds=90)
            extended_expiry = min(locked_challenge.expires_at + timedelta(seconds=15), max_expiry)
            if extended_expiry > locked_challenge.expires_at:
                locked_challenge.expires_at = extended_expiry
            nonce_expires_at_ms = int(locked_challenge.expires_at.replace(tzinfo=VN_TZ).timestamp() * 1000)

            if is_gps_only_retry and (gps_fast_fail_retry or outcome_action == "VALID"):
                retry_code = "GPS_OUT_OF_RANGE" if not gps_in_radius else "GPS_INACCURATE"
            else:
                retry_code = getattr(outcome, "retry_code", None) or "GENERIC"

            retry_reason = _build_actionable_retry_message(retry_code, challenge_dir)
            remaining = max(0, 3 - attempt_num)

            record_audit_log(
                db,
                current_user,
                action=f"Điểm danh {phase} chưa đạt (Thử lại)",
                target=event_title,
                detail=f"Lần {attempt_num}/3 | Mã: {retry_code} | {retry_reason}",
                event_id=event_id,
            )
            db.commit()
            return AttendanceVerifyResult(
                success=False,
                action="RETRY",
                is_valid=False,
                validation_status="RETRY",
                message=f"{retry_reason} (Còn {remaining} lần thử lại).",
                remaining_attempts=remaining,
                distance_meters=distance_meters,
                radius_meters=allowed_radius,
                gps_valid=gps_valid,
                gps_accuracy=stored_gps_accuracy,
                face_match_percent=None,  # SEC-L01 / AC-07: omit biometric score oracle on RETRY
                raw_cosine=None,  # SEC-AUD-04 / AC-07: omit raw cosine oracle on RETRY
                face_valid=bool(getattr(outcome, "face_valid", False)) if outcome is not None else False,
                liveness_passed=bool(getattr(outcome, "liveness_passed", False)) if outcome is not None else False,
                liveness_score=None,  # SEC-L01 / AC-07: omit liveness score oracle on RETRY
                liveness_challenge=challenge_dir,
                verification_mode=mode,
                check_type=phase,
                checked_at=now,
                captured_image_url=None,
                frame2_image_url=None,
                retry_code=retry_code,
                nonce_expires_at_ms=nonce_expires_at_ms,
            )

        # Final Commit: Save sanitized JPEGs to disk ONLY on final commit (preserving forensic evidence)
        captured_url, _ = save_image_bytes(frame1_bytes, frame1_name, "attendance")
        frame2_url, _ = save_image_bytes(frame2_bytes, frame2_name, "attendance")

        is_indoor_gps_jump = bool(mode == "kiosk_qr" and qr_verified and not gps_valid and distance_meters > allowed_radius * 2)
        is_gps_only_far = bool(mode != "kiosk_qr" and not gps_valid and distance_meters > allowed_radius * 2)

        if is_exact_sha_replay:
            is_valid = False
            is_hard_invalid = True
            face_valid_final = False
            liveness_passed_final = False
            match_pct_final = None
            raw_cos_final = None
            liveness_score_final = None
            note_parts = ["Phát hiện sử dụng lại ảnh xác thực đã dùng trước đó (từ chối tự động chống phát lại)"]
            high_priority_warning = False
        else:
            face_valid_final = bool(getattr(outcome, "face_valid", False)) if outcome is not None else False
            liveness_passed_final = bool(getattr(outcome, "liveness_passed", False)) if outcome is not None else False
            match_pct_final = getattr(outcome, "match_percent", None) if outcome is not None else None
            raw_cos_final = getattr(outcome, "raw_cosine", None) if outcome is not None else None
            liveness_score_final = getattr(outcome, "liveness_score", None) if outcome is not None else None

            is_valid = bool(
                gps_valid
                and not is_phash_replay
                and not is_strong_spoof
                and outcome is not None
                and outcome_action == "VALID"
                and face_valid_final
                and liveness_passed_final
            )
            # BIZ-03: Reserve hard permanent INVALID strictly for deterministic fraud (exact SHA replay above).
            # For gps_only far-distance where real student passed Face AI & Liveness, route to PENDING_REVIEW
            # with high-priority warning instead of permanently locking them out!
            is_hard_invalid = (not is_valid) and is_gps_only_far and not (
                face_valid_final and liveness_passed_final
            )

            high_priority_warning = (not is_valid) and (not is_hard_invalid) and (
                is_strong_spoof
                or is_indoor_gps_jump
                or is_gps_only_far
                or is_phash_replay
                or (
                    has_registered_profile
                    and match_pct_final is not None
                    and float(match_pct_final) < 25.0
                )
            )

            note_parts = []
            if is_phash_replay:
                note_parts.append("Ảnh khuôn mặt rất giống ảnh đã nộp gần đây (nghi vấn phát lại)")
            if not gps_in_radius:
                note_parts.append(f"Vị trí ngoài bán kính ({distance_meters}m > {allowed_radius}m)")
            elif not valid_acc_value:
                note_parts.append("Độ chính xác GPS không hợp lệ")
            elif not acc_ok:
                note_parts.append(f"Sai số GPS cao (±{round(float(gps_accuracy), 1)}m > {int(max_acc)}m)")

            if outcome is None:
                if not note_parts:
                    note_parts.append("Chưa hoàn tất xác thực khuôn mặt do vị trí GPS không hợp lệ")
            elif not (face_valid_final and liveness_passed_final):
                note_parts.append(getattr(outcome, "reason", "Cần BTC đối chiếu thủ công"))
            elif is_valid:
                mode_tag = "Kiosk QR + GPS" if mode == "kiosk_qr" else "GPS"
                note_parts.append(
                    f"Hợp lệ ({mode_tag} {distance_meters}m, Face AI {match_pct_final}%, Liveness đạt)"
                )
            else:
                note_parts.append(getattr(outcome, "reason", "Cần BTC đối chiếu thủ công"))

        validation_status = "VALID" if is_valid else ("INVALID" if is_hard_invalid else "PENDING_REVIEW")
        raw_note = "; ".join(p for p in note_parts if p)
        if high_priority_warning:
            raw_note = f"{_HIGH_PRIORITY_WARNING_PREFIX}{raw_note}"
        note_str = raw_note[:255]
        clean_note = note_str.rstrip(".")

        # Lock student's EventRegistration row & atomically consume session nonce
        locked_reg = (
            db.query(EventRegistration)
            .filter(
                EventRegistration.event_id == event_id,
                EventRegistration.user_id == user_id,
                EventRegistration.status == "registered",
            )
            .with_for_update()
            .first()
        )
        if locked_reg is None:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Trạng thái đăng ký sự kiện của bạn không còn hợp lệ.",
            )
        dup_phase = (
            db.query(Attendance.id)
            .filter(
                Attendance.event_id == event_id,
                Attendance.user_id == user_id,
                Attendance.check_type == phase,
                Attendance.validation_status.in_(["VALID", "MANUAL_APPROVED", "PENDING_REVIEW", "REJECTED", "INVALID"]),
            )
            .with_for_update()
            .first()
        )
        if dup_phase:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Lượt {phase} của bạn đã được ghi nhận trước đó.",
            )

        _assert_no_pending_makeup(
            db,
            Event(id=event_id, midcheck_enabled=bool(fresh_ev.midcheck_enabled)),
            user_id,
            phase,
            for_update=True,
        )

        locked_challenge.consumed_at = now

        record = Attendance(
            event_id=event_id,
            user_id=user_id,
            check_type=phase,
            checked_at=now,
            user_latitude=user_latitude,
            user_longitude=user_longitude,
            distance_meters=distance_meters,
            gps_accuracy=stored_gps_accuracy,
            gps_valid=gps_valid,
            face_match_percent=match_pct_final,
            face_distance=raw_cos_final,
            face_valid=face_valid_final,
            captured_image_url=captured_url,
            frame2_image_url=frame2_url,
            frame1_sha256=frame1_sha256,
            frame1_phash=effective_phash1,
            frame2_sha256=frame2_sha256,
            frame2_phash=effective_phash2,
            liveness_passed=liveness_passed_final,
            liveness_score=liveness_score_final,
            liveness_challenge=challenge_dir,
            verification_mode=mode,
            attempt_count=attempt_num,
            is_valid=is_valid,
            validation_status=validation_status,
            note=note_str,
        )
        db.add(record)

        phase_vn = "Check-in" if phase == "CHECKIN" else ("Giữa giờ" if phase == "MIDCHECK" else "Check-out")
        notif_title = (
            f"{phase_vn} thành công"
            if is_valid
            else (f"{phase_vn} không hợp lệ" if is_hard_invalid else f"{phase_vn} chờ BTC kiểm tra")
        )
        notif_type = "success" if is_valid else ("danger" if is_hard_invalid else "warning")
        audit_tag = "Hợp lệ" if is_valid else ("Không hợp lệ" if is_hard_invalid else "Chờ BTC duyệt")
        db.add(
            Notification(
                user_id=user_id,
                event_id=event_id,
                target_role="student",
                title=notif_title,
                content=f"Sự kiện \"{event_title}\": {clean_note}.",
                type=notif_type,
                link="/student/history",
                created_at=now,
            )
        )
        if validation_status == "PENDING_REVIEW":
            stu_label = f"{current_user.student_code or current_user.username} — {current_user.full_name}"
            db.add(
                Notification(
                    user_id=None,
                    event_id=event_id,
                    target_role="btc",
                    title="Điểm danh ngoại lệ cần duyệt",
                    content=f"Sinh viên {stu_label} có lượt {phase_vn} cần kiểm tra tại \"{event_title}\".",
                    type="warning",
                    link=f"/btc/attendance?eventId={event_id}",
                    created_at=now,
                )
            )
        record_audit_log(
            db,
            current_user,
            action=f"Điểm danh {phase_vn} ({audit_tag})",
            target=event_title,
            detail=note_str,
            event_id=event_id,
        )
        db.commit()
        db.refresh(record)
    except IntegrityError:
        db.rollback()
        if captured_url:
            delete_uploaded_file(captured_url)
        if frame2_url:
            delete_uploaded_file(frame2_url)
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Lượt {ctx['phase']} của bạn đã được ghi nhận trước đó.",
        )
    except Exception:
        db.rollback()
        if captured_url:
            delete_uploaded_file(captured_url)
        if frame2_url:
            delete_uploaded_file(frame2_url)
        raise
    finally:
        db.close()

    if is_valid:
        msg = f"Xác nhận {phase_vn} thành công!"
    elif is_exact_sha_replay:
        msg = f"Lượt {phase_vn} bị từ chối tự động: phát hiện ảnh xác thực trùng lặp với ảnh đã sử dụng trước đó."
    elif is_hard_invalid:
        msg = f"Lượt {phase_vn} bị từ chối tự động do không đạt tiêu chuẩn chống gian lận."
    else:
        msg = f"Đã ghi nhận {phase_vn} ở trạng thái chờ BTC đối chiếu: {clean_note}."

    return AttendanceVerifyResult(
        success=not is_hard_invalid,
        action=validation_status,
        is_valid=is_valid,
        validation_status=validation_status,
        message=msg,
        remaining_attempts=0,
        distance_meters=distance_meters,
        radius_meters=allowed_radius,
        gps_valid=gps_valid,
        gps_accuracy=stored_gps_accuracy,
        face_match_percent=None if is_hard_invalid else match_pct_final,
        raw_cosine=None if is_hard_invalid else raw_cos_final,
        face_valid=face_valid_final,
        liveness_passed=liveness_passed_final,
        liveness_score=None if is_hard_invalid else liveness_score_final,
        liveness_challenge=challenge_dir,
        verification_mode=mode,
        check_type=phase,
        checked_at=record.checked_at,
        captured_image_url=captured_url,
        frame2_image_url=frame2_url,
        retry_code=None,
        nonce_expires_at_ms=None,
    )


@router.post("/verify", response_model=AttendanceVerifyResult)
async def verify_attendance(
    request: Request,
    event_id: str = Form(...),
    check_type: str = Form(...),
    user_latitude: float = Form(...),
    user_longitude: float = Form(...),
    gps_accuracy: Optional[float] = Form(None),
    session_nonce: Optional[str] = Form(None),
    face_image: Optional[UploadFile] = File(None),
    face_image_2: Optional[UploadFile] = File(None),
    credentials: Optional[HTTPAuthorizationCredentials] = Depends(security_scheme),
):
    """
    3-Phase Pool-Free Attendance Verification (ATT-DEC-01..05, AC-01..08):
    - Phase 1 (short DB session in threadpool): auth, event/reg/phase/nonce validation, GPS check,
      exact SHA-256 replay check, load reference embedding & 30-day dHash history, CLOSE DB!
      Zero attempt_count increments in Phase 1.
    - Phase 2 (zero DB connections held): acquire `_FACE_AI_SEMAPHORE` (15s timeout -> 503 with
      0 attempts burned!) and run ONNX inference directly on validated in-memory bytes.
    - Phase 3 (short atomic DB commit in threadpool): fresh SessionLocal(), lock Event & Challenge,
      increment attempt_count, extend nonce (+15s capped 90s) on RETRY without disk writes,
      or save sanitized JPEGs and commit FINAL verdict (VALID / PENDING_REVIEW / INVALID).
    """
    # Pre-decode fast DB auth + student role check + per-user rate-limit BEFORE Pillow/OpenCV decoding
    await run_in_threadpool(
        _verify_auth_and_rate_limit_sync,
        request=request,
        credentials=credentials,
    )

    _assert_mobile_client(request)

    raw_phase = check_type.strip().upper()
    if raw_phase not in ("CHECKIN", "MIDCHECK", "CHECKOUT"):
        raise HTTPException(status_code=400, detail="Loại điểm danh phải là CHECKIN, MIDCHECK hoặc CHECKOUT.")

    # SEC-M03: Validate finite GPS coordinates within Earth bounds before claiming attempt or running AI
    if (
        not math.isfinite(user_latitude)
        or not math.isfinite(user_longitude)
        or user_latitude < -90.0
        or user_latitude > 90.0
        or user_longitude < -180.0
        or user_longitude > 180.0
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Tọa độ GPS gửi lên không hợp lệ (vĩ độ [-90, 90], kinh độ [-180, 180]).",
        )

    has_both_frames = bool(
        face_image is not None
        and face_image.filename
        and face_image_2 is not None
        and face_image_2.filename
    )
    frame1_bytes: Optional[bytes] = None
    frame1_name = "frame1.jpg"
    frame2_bytes: Optional[bytes] = None
    frame2_name = "frame2.jpg"
    frame1_sha256: Optional[str] = None
    frame1_whole_phash: Optional[str] = None
    frame2_sha256: Optional[str] = None
    frame2_whole_phash: Optional[str] = None

    if has_both_frames:
        assert face_image is not None and face_image_2 is not None
        frame1_bytes, frame1_name = await read_and_validate_uploaded_image(face_image)
        frame2_bytes, frame2_name = await read_and_validate_uploaded_image(face_image_2)
        frame1_sha256, frame1_whole_phash = await run_in_threadpool(compute_image_hashes, frame1_bytes)
        frame2_sha256, frame2_whole_phash = await run_in_threadpool(compute_image_hashes, frame2_bytes)

    cleaned_nonce = (session_nonce or "").strip()

    # Phase 1: Short-lived DB pre-check (session closed BEFORE semaphore or ONNX!)
    ctx = await run_in_threadpool(
        _verify_phase1_precheck,
        request=request,
        credentials=credentials,
        event_id=event_id,
        raw_phase=raw_phase,
        user_latitude=user_latitude,
        user_longitude=user_longitude,
        gps_accuracy=gps_accuracy,
        cleaned_nonce=cleaned_nonce,
        has_both_frames=has_both_frames,
        frame1_sha256=frame1_sha256,
        frame2_sha256=frame2_sha256,
    )

    assert frame1_bytes is not None and frame2_bytes is not None
    assert frame1_sha256 is not None and frame2_sha256 is not None

    # Phase 2: ZERO DB connections held during semaphore wait & ONNX inference!
    outcome = None
    gps_fast_fail_retry = False
    next_attempt_est = min(3, int(ctx["prior_attempt_count"]) + 1)

    if ctx["is_exact_sha_replay"]:
        outcome = None
    elif (
        ctx["mode"] != "kiosk_qr"
        and not ctx["gps_valid"]
        and ctx["has_registered_profile"]
        and next_attempt_est < 3
    ):
        # Fast-fail bad GPS in gps_only mode on attempts 1..2 without wasting ONNX CPU!
        gps_fast_fail_retry = True
    else:
        sem_acquired = False
        try:
            await asyncio.wait_for(_FACE_AI_SEMAPHORE.acquire(), timeout=15.0)
            sem_acquired = True
        except asyncio.TimeoutError:
            raise HTTPException(
                status_code=status.HTTP_503_SERVICE_UNAVAILABLE,
                detail="Hệ thống nhận diện khuôn mặt đang bận xử lý nhiều yêu cầu. Vui lòng thử lại sau vài giây.",
            )
        try:
            outcome = await run_in_threadpool(
                verify_attendance_faces_onnx,
                user_id=ctx["user_id"],
                has_registered_profile=ctx["has_registered_profile"],
                reference_image_url=ctx["ref_image_url"],
                user_saved_encoding=ctx["saved_encoding"],
                frame1_bytes=frame1_bytes,
                frame2_bytes=frame2_bytes,
                challenge_direction=ctx["challenge_dir"],
                min_match_percent=ctx["face_threshold_percent"],
                attempt_number=next_attempt_est,
                max_attempts=3,
                allow_demo_auto_pass=settings.ALLOW_DEMO_FACE_AUTO_PASS,
            )
        finally:
            if sem_acquired:
                _FACE_AI_SEMAPHORE.release()

    # Aligned 112x112 face-crop dHash (whole-frame fallback only if no aligned crop produced)
    effective_phash1 = getattr(outcome, "frame1_dhash", None) or frame1_whole_phash
    effective_phash2 = getattr(outcome, "frame2_dhash", None) or frame2_whole_phash

    is_phash_replay = False
    if not ctx["is_exact_sha_replay"] and not gps_fast_fail_retry:
        submitted_phashes = [p for p in (effective_phash1, effective_phash2) if p]
        for prior_phash1, prior_phash2 in ctx["prior_phashes"]:
            for sub_ph in submitted_phashes:
                if (prior_phash1 and hamming_distance_hex(sub_ph, prior_phash1) <= 6) or (
                    prior_phash2 and hamming_distance_hex(sub_ph, prior_phash2) <= 6
                ):
                    is_phash_replay = True
                    break
            if is_phash_replay:
                break

    # Phase 3: Short-lived atomic DB commit (attempt increment, RETRY extension, or FINAL save & commit)
    return await run_in_threadpool(
        _verify_phase3_commit,
        ctx=ctx,
        cleaned_nonce=cleaned_nonce,
        user_latitude=user_latitude,
        user_longitude=user_longitude,
        gps_accuracy=gps_accuracy,
        frame1_bytes=frame1_bytes,
        frame1_name=frame1_name,
        frame2_bytes=frame2_bytes,
        frame2_name=frame2_name,
        frame1_sha256=frame1_sha256,
        frame2_sha256=frame2_sha256,
        effective_phash1=effective_phash1,
        effective_phash2=effective_phash2,
        outcome=outcome,
        is_phash_replay=is_phash_replay,
        gps_fast_fail_retry=gps_fast_fail_retry,
    )


def _attendance_phase_priority(validation_status: Optional[str]) -> int:
    if validation_status in ("VALID", "MANUAL_APPROVED"):
        return 3
    if validation_status == "PENDING_REVIEW":
        return 2
    return 1


@router.get("/my-summary")
def get_my_attendance_summary(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Aggregates attendance logs and makeup requests per event for the student's History & DRL view.
    Supports CHECKIN, optional MIDCHECK, and CHECKOUT.
    Prioritizes VALID/MANUAL_APPROVED records over REJECTED/INVALID rows, distinguishes
    pending makeup vs pending verification, and excludes cancelled/locked events from earned DRL.
    """
    active_reg_event_ids = {
        row[0]
        for row in db.query(EventRegistration.event_id)
        .filter(
            EventRegistration.user_id == current_user.id,
            EventRegistration.status == "registered",
        )
        .all()
    }
    logs = (
        db.query(Attendance)
        .options(joinedload(Attendance.event))
        .filter(
            Attendance.user_id == current_user.id,
            Attendance.event_id.in_(active_reg_event_ids) if active_reg_event_ids else False,
        )
        .order_by(Attendance.checked_at.desc())
        .all()
    )
    makeups = (
        db.query(MakeupRequest)
        .options(joinedload(MakeupRequest.event))
        .filter(
            MakeupRequest.user_id == current_user.id,
            MakeupRequest.event_id.in_(active_reg_event_ids) if active_reg_event_ids else False,
        )
        .order_by(MakeupRequest.submitted_at.desc())
        .all()
    )

    by_event = {}
    event_meta = {}
    for l in logs:
        ev = l.event
        if not ev:
            continue
        event_meta[ev.id] = (ev.status, ev.moderation_status)
        item = by_event.setdefault(
            ev.id,
            {
                "event_id": ev.id,
                "title": ev.title,
                "location_name": ev.location_name,
                "start_time": ev.start_time.isoformat() if ev.start_time else None,
                "end_time": ev.end_time.isoformat() if ev.end_time else None,
                "drl_points": ev.drl_points,
                "radius_meters": ev.radius_meters,
                "midcheck_enabled": bool(ev.midcheck_enabled),
                "checkin": None,
                "midcheck": None,
                "checkout": None,
                "makeup_status": None,
            },
        )
        log_payload = {
            "id": l.id,
            "checked_at": l.checked_at.isoformat() if l.checked_at else None,
            "distance_meters": float(l.distance_meters) if l.distance_meters is not None else None,
            "gps_valid": bool(l.gps_valid),
            "face_match_percent": float(l.face_match_percent) if l.face_match_percent is not None else None,
            "face_valid": bool(l.face_valid),
            "liveness_passed": bool(l.liveness_passed),
            "is_valid": bool(l.is_valid),
            "validation_status": l.validation_status,
            "note": l.note,
        }
        phase_key = (
            "checkin"
            if l.check_type == "CHECKIN"
            else ("midcheck" if l.check_type == "MIDCHECK" else ("checkout" if l.check_type == "CHECKOUT" else None))
        )
        if phase_key is not None:
            existing_slot = item[phase_key]
            if existing_slot is None or _attendance_phase_priority(l.validation_status) > _attendance_phase_priority(
                existing_slot["validation_status"]
            ):
                item[phase_key] = log_payload

    for m in makeups:
        ev = m.event
        if not ev:
            continue
        event_meta[ev.id] = (ev.status, ev.moderation_status)
        item = by_event.setdefault(
            ev.id,
            {
                "event_id": ev.id,
                "title": ev.title,
                "location_name": ev.location_name,
                "start_time": ev.start_time.isoformat() if ev.start_time else None,
                "end_time": ev.end_time.isoformat() if ev.end_time else None,
                "drl_points": ev.drl_points,
                "radius_meters": ev.radius_meters,
                "midcheck_enabled": bool(ev.midcheck_enabled),
                "checkin": None,
                "midcheck": None,
                "checkout": None,
                "makeup_status": m.status,
            },
        )
        if not item["makeup_status"] or (m.status == "PENDING_REVIEW" and item["makeup_status"] != "PENDING_REVIEW"):
            item["makeup_status"] = m.status

    rows = []
    for item in by_event.values():
        ev_status, ev_mod = event_meta.get(item["event_id"], ("upcoming", "approved"))
        ev_disqualified = (ev_status == "cancelled") or (ev_mod == "locked")

        ci = item["checkin"]
        mc = item["midcheck"]
        co = item["checkout"]
        valid_phases = set()
        if ci and ci["is_valid"]:
            valid_phases.add("CHECKIN")
        if mc and mc["is_valid"]:
            valid_phases.add("MIDCHECK")
        if co and co["is_valid"]:
            valid_phases.add("CHECKOUT")

        drl_eval = evaluate_student_event_drl(
            valid_phases=valid_phases,
            midcheck_enabled=bool(item["midcheck_enabled"]),
            drl_points=item["drl_points"],
            event_blocked=ev_disqualified,
        )
        all_required_done = drl_eval["completed_count"] == drl_eval["required_count"]

        has_pending_makeup = item["makeup_status"] == "PENDING_REVIEW"
        has_pending_att = (
            bool(ci and ci["validation_status"] == "PENDING_REVIEW")
            or bool(mc and mc["validation_status"] == "PENDING_REVIEW")
            or bool(co and co["validation_status"] == "PENDING_REVIEW")
        )

        if ev_disqualified:
            status_code = "blocked"
            status_label = "Sự kiện bị khóa/hủy"
            earned_drl = 0
        elif drl_eval["is_completed"]:
            status_code = "valid"
            status_label = "Hợp lệ"
            earned_drl = drl_eval["drl_earned"]
        elif has_pending_makeup:
            status_code = "pending"
            status_label = "Chờ duyệt bù"
            earned_drl = 0
        elif has_pending_att:
            status_code = "pending"
            status_label = "Chờ duyệt xác minh"
            earned_drl = 0
        else:
            status_code = "incomplete"
            status_label = "Thiếu lượt" if (drl_eval["completed_count"] > 0 or bool(mc and mc["is_valid"])) else "Chưa đạt"
            earned_drl = 0

        item["status"] = status_code
        item["status_label"] = status_label
        item["earned_drl"] = earned_drl
        rows.append(item)

    rows.sort(key=lambda r: r["start_time"] or "", reverse=True)
    return rows
