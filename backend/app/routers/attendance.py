"""
KMA Hub — Attendance Verification API Router
Supports Kiosk QR 5s HMAC + One-Time 25s Liveness Nonce + Real ONNX Face AI (SCRFD + ArcFace + MiniFASNetV2)
+ 3-Zone Automatic Triage (VALID / RETRY / PENDING_REVIEW) + Non-Blocking Threadpool Concurrency.
File: backend/app/routers/attendance.py
"""

import asyncio
import math
import secrets
from datetime import timedelta
from typing import Optional

from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile, status
from sqlalchemy import or_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, joinedload
from starlette.concurrency import run_in_threadpool

from ..core.config import settings
from ..core.database import get_db
from ..core.dependencies import get_current_user
from ..core.time_utils import vn_now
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
from ..services.event_helpers import evaluate_student_event_drl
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


@router.get("/window-config")
def get_attendance_window_config(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Returns active runtime timing rules (omits internal anti-cheat thresholds for students — SEC-07)."""
    cfg = get_runtime_config(db)
    base_payload = {
        "default_radius": cfg["default_radius"],
        "checkin_window_before": cfg["checkin_window_before"],
        "checkin_window_after": cfg["checkin_window_after"],
        "checkout_window_before": cfg["checkout_window_before"],
        "checkout_window_after": cfg["checkout_window_after"],
        "makeup_hours_after_end": cfg["makeup_hours_after_end"],
        "kiosk_qr_step_seconds": settings.KIOSK_QR_STEP_SECONDS,
        "kiosk_campus_gps_radius_meters": settings.KIOSK_CAMPUS_GPS_RADIUS_METERS,
        "session_nonce_ttl_seconds": settings.SESSION_NONCE_TTL_SECONDS,
        "block_desktop_attendance": settings.BLOCK_DESKTOP_ATTENDANCE,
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

    event = _assert_student_event_ready(db, payload.event_id, current_user)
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
            grace_slots=1,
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


@router.post("/verify", response_model=AttendanceVerifyResponse)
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
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Core Attendance Verification (ATT-DEC-01..05, AC-01..08):
    - Enforces per-user rate limit and mandatory one-time 25s `session_nonce` (both `kiosk_qr` & `gps_only`).
    - Locks `attendance_challenges` FOR UPDATE when incrementing `attempt_count`.
    - Computes SHA-256 & 64-bit dHash to block replayed selfies (AC-01).
    - Evaluates GPS geofence + strict positive GPS accuracy (AC-02).
    - Runs Real ONNX SCRFD + ArcFace + MiniFASNetV2 + Active 2-Frame Head-Turn Liveness (AC-08).
    - Routes blatant fraud/spoofing/replay/far-GPS directly to INVALID without polluting BTC queue (AC-04).
    - Omits numeric biometric score oracles from RETRY messages & audit logs (AC-07).
    """
    _assert_mobile_client(request)

    _ATT_VERIFY_LIMITER.consume(
        current_user.id,
        "Bạn gửi yêu cầu điểm danh quá nhiều lần liên tiếp. Vui lòng chờ một lát rồi thử lại.",
    )

    event = _assert_student_event_ready(db, event_id, current_user)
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

    mode = event.attendance_mode or "kiosk_qr"
    now = vn_now()
    cfg = get_runtime_config(db)

    # 1-2. Enforce live attendance window + idempotency + no pending makeup BEFORE saving files
    phase = _assert_phase_open_and_unclaimed(db, event, current_user, raw_phase, cfg, now)

    # 3. Validate mandatory one-time session nonce (required for BOTH kiosk_qr and gps_only — SEC-AUD-05)
    cleaned_nonce = (session_nonce or "").strip()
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
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Phiên xác thực 25 giây đã hết hạn. Vui lòng bắt đầu lại phiên điểm danh.",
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

    if int(challenge.attempt_count or 0) >= 3:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Phiên xác thực đã hết lượt thử, hết hạn hoặc đã được sử dụng. Vui lòng tạo phiên mới.",
        )

    # 4. Read & validate both uploaded frames in memory BEFORE burning attempt_count
    if face_image is None or not face_image.filename or face_image_2 is None or not face_image_2.filename:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Vui lòng chụp đầy đủ 2 ảnh xác thực (ảnh chính diện và ảnh quay đầu Liveness).",
        )
    frame1_bytes, frame1_name = await read_and_validate_uploaded_image(face_image)
    frame2_bytes, frame2_name = await read_and_validate_uploaded_image(face_image_2)

    # AC-08: Lock AttendanceChallenge row FOR UPDATE with populate_existing() to bypass identity-map cache
    locked_challenge = (
        db.query(AttendanceChallenge)
        .filter(
            AttendanceChallenge.nonce == cleaned_nonce,
            AttendanceChallenge.user_id == current_user.id,
            AttendanceChallenge.event_id == event.id,
            AttendanceChallenge.check_type == phase,
        )
        .populate_existing()
        .with_for_update()
        .first()
    )
    if (
        not locked_challenge
        or locked_challenge.consumed_at is not None
        or locked_challenge.expires_at < now
        or int(locked_challenge.attempt_count or 0) >= 3
    ):
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Phiên xác thực đã hết lượt thử, hết hạn hoặc đã được sử dụng. Vui lòng tạo phiên mới.",
        )
    locked_challenge.attempt_count = int(locked_challenge.attempt_count or 0) + 1
    attempt_num = max(1, min(3, int(locked_challenge.attempt_count)))
    challenge_dir = locked_challenge.direction
    db.commit()

    # AC-01: Compute SHA-256 & 64-bit dHash for replay detection before running ONNX
    frame1_sha256, frame1_phash = await run_in_threadpool(compute_image_hashes, frame1_bytes)
    frame2_sha256, frame2_phash = await run_in_threadpool(compute_image_hashes, frame2_bytes)

    is_replay = (frame1_sha256 == frame2_sha256)
    submitted_shas = [s for s in {frame1_sha256, frame2_sha256} if s]
    if not is_replay and submitted_shas:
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
            is_replay = True

    submitted_phashes = [p for p in (frame1_phash, frame2_phash) if p]
    if not is_replay and submitted_phashes:
        prior_phashes = (
            db.query(Attendance.frame1_phash, Attendance.frame2_phash)
            .filter(
                Attendance.user_id == current_user.id,
                or_(
                    Attendance.frame1_phash.isnot(None),
                    Attendance.frame2_phash.isnot(None),
                ),
            )
            .all()
        )
        for prior_phash1, prior_phash2 in prior_phashes:
            for sub_ph in submitted_phashes:
                if (prior_phash1 and hamming_distance_hex(sub_ph, prior_phash1) <= 6) or (
                    prior_phash2 and hamming_distance_hex(sub_ph, prior_phash2) <= 6
                ):
                    is_replay = True
                    break
            if is_replay:
                break

    # 5. Save validated Frame 1 & Frame 2 safely under protected `/api/media/attendance/`
    captured_url = None
    frame2_url = None
    try:
        captured_url, _ = await run_in_threadpool(save_image_bytes, frame1_bytes, frame1_name, "attendance")
        frame2_url, _ = await run_in_threadpool(save_image_bytes, frame2_bytes, frame2_name, "attendance")

        # 5. GPS Geofencing + Accuracy check (AC-02: require strictly positive gps_accuracy > 0)
        base_radius = int(event.radius_meters or cfg["default_radius"])
        allowed_radius = (
            max(base_radius, int(settings.KIOSK_CAMPUS_GPS_RADIUS_METERS))
            if mode == "kiosk_qr"
            else base_radius
        )
        gps_in_radius, distance_meters = is_within_geofence(
            user_lat=user_latitude,
            user_lon=user_longitude,
            event_lat=float(event.latitude),
            event_lon=float(event.longitude),
            allowed_radius_meters=allowed_radius,
        )
        max_acc = float(cfg["max_gps_acc"])
        valid_acc_value = (
            gps_accuracy is not None
            and math.isfinite(gps_accuracy)
            and float(gps_accuracy) > 0.0
        )
        stored_gps_accuracy = (
            min(round(float(gps_accuracy), 2), 999999.99) if valid_acc_value else None
        )
        acc_ok = bool(valid_acc_value and float(gps_accuracy) <= max_acc)
        gps_valid = bool(gps_in_radius and acc_ok)

        # 6. Real ONNX Face AI + MiniFASNetV2 + Active 2-Frame Liveness (non-blocking threadpool)
        fp = current_user.face_profile
        has_registered_profile = fp is not None
        saved_encoding = (fp.face_encoding if fp and fp.face_encoding else current_user.face_encoding)
        ref_image_url = fp.image_url if fp else None

        if is_replay:
            outcome = None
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
                    user_id=current_user.id,
                    has_registered_profile=has_registered_profile,
                    reference_image_url=ref_image_url,
                    user_saved_encoding=saved_encoding,
                    frame1_url=captured_url,
                    frame2_url=frame2_url,
                    challenge_direction=challenge_dir,
                    min_match_percent=float(cfg["face_threshold_percent"]),
                    attempt_number=attempt_num,
                    max_attempts=3,
                    allow_demo_auto_pass=settings.ALLOW_DEMO_FACE_AUTO_PASS,
                )
            finally:
                if sem_acquired:
                    _FACE_AI_SEMAPHORE.release()

        # Zone 2 (RETRY): Return immediately on attempts 1..2 without polluting DB or BTC queue
        # (AC-01 / AC-04: never retry on replay detection; AC-07: no numeric score oracle in message/audit_logs)
        gps_retry = (not is_replay) and (not gps_valid) and outcome is not None and outcome.action == "VALID" and attempt_num < 3
        if (not is_replay) and outcome is not None and (outcome.action == "RETRY" or gps_retry):
            if captured_url:
                delete_uploaded_file(captured_url)
                captured_url = None
            if frame2_url:
                delete_uploaded_file(frame2_url)
                frame2_url = None
            remaining = max(0, 3 - attempt_num)
            if gps_retry:
                if not gps_in_radius:
                    retry_reason = (
                        "Vị trí GPS hiện nằm ngoài khu vực tổ chức sự kiện. "
                        "Hãy di chuyển vào đúng địa điểm và làm mới định vị GPS."
                    )
                elif not valid_acc_value:
                    retry_reason = (
                        "Thiết bị chưa cung cấp độ chính xác GPS hợp lệ. "
                        "Hãy bật định vị chính xác cao và thử lại."
                    )
                else:
                    retry_reason = (
                        "Tín hiệu GPS hiện có sai số quá cao. "
                        "Hãy đứng gần cửa sổ hoặc khu vực thoáng rồi làm mới GPS và thử lại."
                    )
            elif not gps_valid:
                retry_reason = (
                    "Vị trí GPS hoặc xác thực khuôn mặt/quay đầu chưa đạt yêu cầu. "
                    "Vui lòng kiểm tra định vị, giữ camera ổn định, đủ ánh sáng và thử lại."
                )
            else:
                retry_reason = (
                    "Khuôn mặt hoặc thao tác quay đầu chưa đạt yêu cầu xác thực. "
                    "Vui lòng giữ camera ổn định, đủ ánh sáng, nhìn thẳng rồi quay nhẹ đúng hướng yêu cầu và thử lại."
                )

            record_audit_log(
                db,
                current_user,
                action=f"Điểm danh {phase} chưa đạt (Thử lại)",
                target=event.title,
                detail=f"Lần {attempt_num}/3 | {retry_reason}",
                event_id=event.id,
            )
            db.commit()
            return AttendanceVerifyResponse(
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
                face_valid=outcome.face_valid,
                liveness_passed=outcome.liveness_passed,
                liveness_score=None,  # SEC-L01 / AC-07: omit liveness score oracle on RETRY
                liveness_challenge=challenge_dir,
                verification_mode=mode,
                check_type=phase,
                checked_at=now,
                captured_image_url=None,
                frame2_image_url=None,
            )

        # Final Commit: VALID, INVALID (AC-04 hard reject), or PENDING_REVIEW (borderline)
        if is_replay:
            is_valid = False
            is_hard_invalid = True
            face_valid_final = False
            liveness_passed_final = False
            match_pct_final = None
            raw_cos_final = None
            liveness_score_final = None
            note_parts = ["Phát hiện sử dụng lại ảnh xác thực đã dùng trước đó (từ chối tự động chống phát lại)"]
        else:
            assert outcome is not None
            is_valid = bool(gps_valid and outcome.action == "VALID" and outcome.face_valid and outcome.liveness_passed)
            face_valid_final = outcome.face_valid
            liveness_passed_final = outcome.liveness_passed
            match_pct_final = outcome.match_percent
            raw_cos_final = outcome.raw_cosine
            liveness_score_final = outcome.liveness_score

            # AC-04 / SEC-02: Hard INVALID rejection whenever a non-valid submission reaches Final Commit
            # (never allow far-GPS, strong passive spoof, or <25% stranger face into BTC PENDING_REVIEW on any attempt)
            is_hard_invalid = (not is_valid) and (
                (not gps_valid and distance_meters > allowed_radius * 2)
                or (outcome.fas_score is not None and outcome.fas_score < PASSIVE_STRONG_SPOOF_THRESHOLD)
                or (
                    has_registered_profile
                    and outcome.raw_cosine is not None
                    and outcome.match_percent is not None
                    and outcome.match_percent < 25.0
                )
            )

            note_parts = []
            if not gps_in_radius:
                note_parts.append(f"Vị trí ngoài bán kính ({distance_meters}m > {allowed_radius}m)")
            elif not valid_acc_value:
                note_parts.append("Độ chính xác GPS không hợp lệ")
            elif not acc_ok:
                note_parts.append(f"Sai số GPS cao (±{round(float(gps_accuracy), 1)}m > {int(max_acc)}m)")

            if not (outcome.face_valid and outcome.liveness_passed):
                note_parts.append(outcome.reason)
            elif is_valid:
                mode_tag = "Kiosk QR + GPS" if mode == "kiosk_qr" else "GPS"
                note_parts.append(
                    f"Hợp lệ ({mode_tag} {distance_meters}m, Face AI {outcome.match_percent}%, Liveness đạt)"
                )
            else:
                note_parts.append(outcome.reason)

        validation_status = "VALID" if is_valid else ("INVALID" if is_hard_invalid else "PENDING_REVIEW")
        note_str = "; ".join(note_parts)[:255]
        clean_note = note_str.rstrip(".")

        # SEC-AUD-03: Lock student's EventRegistration row & atomically consume session nonce
        locked_reg = (
            db.query(EventRegistration)
            .filter(
                EventRegistration.event_id == event.id,
                EventRegistration.user_id == current_user.id,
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
                Attendance.event_id == event.id,
                Attendance.user_id == current_user.id,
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

        _assert_no_pending_makeup(db, event, current_user.id, phase, for_update=True)

        consumed_rows = (
            db.query(AttendanceChallenge)
            .filter(
                AttendanceChallenge.nonce == cleaned_nonce,
                AttendanceChallenge.consumed_at.is_(None),
            )
            .update({AttendanceChallenge.consumed_at: now}, synchronize_session=False)
        )
        if consumed_rows != 1:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Phiên xác thực này đã được hoàn tất bởi một yêu cầu đồng thời khác.",
            )

        record = Attendance(
            event_id=event.id,
            user_id=current_user.id,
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
            frame1_phash=frame1_phash,
            frame2_sha256=frame2_sha256,
            frame2_phash=frame2_phash,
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
                user_id=current_user.id,
                target_role="student",
                title=notif_title,
                content=f"Sự kiện \"{event.title}\": {clean_note}.",
                type=notif_type,
                link="/student/history",
                created_at=now,
            )
        )
        record_audit_log(
            db,
            current_user,
            action=f"Điểm danh {phase_vn} ({audit_tag})",
            target=event.title,
            detail=note_str,
            event_id=event.id,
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
            detail=f"Lượt {phase} của bạn đã được ghi nhận trước đó.",
        )
    except Exception:
        db.rollback()
        if captured_url:
            delete_uploaded_file(captured_url)
        if frame2_url:
            delete_uploaded_file(frame2_url)
        raise

    if is_valid:
        msg = f"Xác nhận {phase_vn} thành công!"
    elif is_replay:
        msg = f"Lượt {phase_vn} bị từ chối tự động: phát hiện ảnh xác thực trùng lặp với ảnh đã sử dụng trước đó."
    elif is_hard_invalid:
        msg = f"Lượt {phase_vn} bị từ chối tự động do không đạt tiêu chuẩn chống gian lận."
    else:
        msg = f"Đã ghi nhận {phase_vn} ở trạng thái chờ BTC đối chiếu: {clean_note}."

    return AttendanceVerifyResponse(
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
    logs = (
        db.query(Attendance)
        .options(joinedload(Attendance.event))
        .filter(Attendance.user_id == current_user.id)
        .order_by(Attendance.checked_at.desc())
        .all()
    )
    makeups = (
        db.query(MakeupRequest)
        .options(joinedload(MakeupRequest.event))
        .filter(MakeupRequest.user_id == current_user.id)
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

        if drl_eval["is_completed"] or (ev_disqualified and all_required_done):
            status_code = "valid"
            status_label = "Hợp lệ (SK tạm khóa/hủy)" if ev_disqualified else "Hợp lệ"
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
