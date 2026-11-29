"""
KMA Hub — Attendance Verification API Router
Supports Kiosk QR 5s HMAC + One-Time 25s Liveness Nonce + Real ONNX Face AI (SCRFD + ArcFace + MiniFASNetV2)
+ 3-Zone Automatic Triage (VALID / RETRY / PENDING_REVIEW) + Non-Blocking Threadpool Concurrency.
File: backend/app/routers/attendance.py
"""

import asyncio
from collections import deque
import secrets
from threading import Lock
import time
from datetime import timedelta
from typing import List, Optional

from fastapi import APIRouter, Depends, File, Form, HTTPException, Request, UploadFile, status
from sqlalchemy.orm import Session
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
    AttendanceLogResponse,
)
from ..services.gps_geofence import is_within_geofence
from ..services.face_ai import (
    get_ai_engine_status,
    verify_attendance_faces_onnx,
)
from ..services.kiosk_qr import generate_kiosk_secret, verify_kiosk_qr_payload
from ..services.time_engine import evaluate_attendance_window
from ..services.system_config_service import get_runtime_config, record_audit_log
from ..services.uploads import save_uploaded_image, delete_uploaded_file

router = APIRouter(prefix="/attendance", tags=["Attendance"])

_FACE_AI_SEMAPHORE = asyncio.Semaphore(max(1, int(settings.FACE_AI_MAX_CONCURRENCY)))
_MOBILE_UA_TOKENS = ("android", "iphone", "ipad", "ipod", "mobile", "windows phone")

# SEC-AUD-04: Bounded per-user sliding-window rate limiter on attendance session/verify
_ATT_RATE_LOCK = Lock()
_ATT_RATE_WINDOW_SEC = 300
_ATT_MAX_SESSIONS_PER_USER = 20
_ATT_MAX_VERIFIES_PER_USER = 30
_ATT_MAX_TRACKED_USERS = 4000
_ATT_SESSION_CALLS: dict[str, deque[float]] = {}
_ATT_VERIFY_CALLS: dict[str, deque[float]] = {}


def _enforce_attendance_rate_limit(store: dict[str, deque[float]], user_id: str, limit: int, err_msg: str) -> None:
    now_ts = time.monotonic()
    cutoff = now_ts - _ATT_RATE_WINDOW_SEC
    with _ATT_RATE_LOCK:
        if len(store) >= _ATT_MAX_TRACKED_USERS:
            stale = []
            for k, q in store.items():
                while q and q[0] < cutoff:
                    q.popleft()
                if not q:
                    stale.append(k)
            for k in stale:
                store.pop(k, None)
            if len(store) >= _ATT_MAX_TRACKED_USERS:
                for k in list(store.keys())[: max(1, len(store) - _ATT_MAX_TRACKED_USERS + 1)]:
                    store.pop(k, None)

        q = store.setdefault(user_id, deque())
        while q and q[0] < cutoff:
            q.popleft()
        if len(q) >= limit:
            raise HTTPException(status_code=status.HTTP_429_TOO_MANY_REQUESTS, detail=err_msg)
        q.append(now_ts)


def _is_mobile_user_agent(ua: str) -> bool:
    lowered = (ua or "").lower()
    return any(tok in lowered for tok in _MOBILE_UA_TOKENS)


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


@router.get("/window-config")
def get_attendance_window_config(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Returns active runtime timing, threshold rules, and ONNX AI readiness."""
    _ = current_user
    cfg = get_runtime_config(db)
    cfg["kiosk_qr_step_seconds"] = settings.KIOSK_QR_STEP_SECONDS
    cfg["kiosk_campus_gps_radius_meters"] = settings.KIOSK_CAMPUS_GPS_RADIUS_METERS
    cfg["session_nonce_ttl_seconds"] = settings.SESSION_NONCE_TTL_SECONDS
    cfg["block_desktop_attendance"] = settings.BLOCK_DESKTOP_ATTENDANCE
    cfg["ai_engine"] = get_ai_engine_status()
    return cfg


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
    if settings.BLOCK_DESKTOP_ATTENDANCE and not _is_mobile_user_agent(request.headers.get("user-agent", "")):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Chính sách an toàn yêu cầu điểm danh trực tiếp trên điện thoại cá nhân (không dùng trình duyệt máy tính).",
        )

    _enforce_attendance_rate_limit(
        _ATT_SESSION_CALLS,
        current_user.id,
        _ATT_MAX_SESSIONS_PER_USER,
        "Bạn đang tạo phiên điểm danh quá nhanh. Vui lòng chờ một lát rồi thử lại.",
    )

    event = _assert_student_event_ready(db, payload.event_id, current_user)
    cfg = get_runtime_config(db)
    now = vn_now()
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

    requested_phase = (payload.check_type or "").strip().upper()
    if requested_phase:
        if requested_phase not in ("CHECKIN", "MIDCHECK", "CHECKOUT"):
            raise HTTPException(status_code=400, detail="Loại điểm danh phải là CHECKIN, MIDCHECK hoặc CHECKOUT.")
        if (
            (requested_phase == "CHECKIN" and not win["in_checkin"])
            or (requested_phase == "MIDCHECK" and not win["in_midcheck"])
            or (requested_phase == "CHECKOUT" and not win["in_checkout"])
        ):
            raise HTTPException(
                status_code=400,
                detail=f"Hiện đang ngoài khung thời gian mở lượt {requested_phase} của sự kiện.",
            )
        phase = requested_phase
    else:
        if win["active_phase"] == "CLOSED":
            raise HTTPException(status_code=400, detail="Hiện đang ngoài khung thời gian điểm danh của sự kiện.")
        phase = win["active_phase"]

    # Idempotency check before issuing session nonce
    existing_phase = (
        db.query(Attendance)
        .filter(
            Attendance.event_id == event.id,
            Attendance.user_id == current_user.id,
            Attendance.check_type == phase,
            Attendance.validation_status.in_(["VALID", "MANUAL_APPROVED", "PENDING_REVIEW"]),
        )
        .first()
    )
    if existing_phase:
        if existing_phase.validation_status in ("VALID", "MANUAL_APPROVED"):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Bạn đã hoàn tất lượt {phase} hợp lệ cho sự kiện này rồi.",
            )
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Lượt {phase} của bạn đã được ghi nhận và đang chờ BTC xét duyệt.",
        )

    mode = event.attendance_mode or "kiosk_qr"
    qr_verified = False
    if mode == "kiosk_qr":
        if not event.kiosk_secret:
            event.kiosk_secret = generate_kiosk_secret()
            db.flush()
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

    # Opportunistic cleanup of expired challenges for this user
    db.query(AttendanceChallenge).filter(
        AttendanceChallenge.user_id == current_user.id,
        AttendanceChallenge.expires_at < now,
    ).delete(synchronize_session=False)

    ttl_seconds = max(15, int(settings.SESSION_NONCE_TTL_SECONDS))
    direction = secrets.choice(["LEFT", "RIGHT"])
    nonce = secrets.token_urlsafe(24)
    expires_at = now + timedelta(seconds=ttl_seconds)

    challenge = AttendanceChallenge(
        nonce=nonce,
        event_id=event.id,
        user_id=current_user.id,
        check_type=phase,
        direction=direction,
        qr_verified=qr_verified,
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
        max_attempts=3,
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
    attempt_number: int = Form(1),  # Deprecated client hint — server tracks attempt_count atomically (SEC-AUD-04)
    face_image: Optional[UploadFile] = File(None),
    face_image_2: Optional[UploadFile] = File(None),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Core Attendance Verification (ATT-DEC-01..05, SEC-AUD-03..06):
    - Enforces per-user rate limit and mandatory one-time 25s `session_nonce` (both `kiosk_qr` & `gps_only`).
    - Atomically increments `attendance_challenges.attempt_count` in MySQL (ignores client `attempt_number`).
    - Evaluates GPS geofence + GPS accuracy.
    - Runs Real ONNX SCRFD + ArcFace + MiniFASNetV2 + Signed Active 2-Frame Head-Turn Liveness
      inside `run_in_threadpool` bounded by `_FACE_AI_SEMAPHORE`.
    - Atomically consumes nonce and locks `EventRegistration` before committing final `Attendance`.
    """
    _ = attempt_number
    if settings.BLOCK_DESKTOP_ATTENDANCE and not _is_mobile_user_agent(request.headers.get("user-agent", "")):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Chính sách an toàn yêu cầu điểm danh trực tiếp trên điện thoại cá nhân (không dùng trình duyệt máy tính).",
        )

    _enforce_attendance_rate_limit(
        _ATT_VERIFY_CALLS,
        current_user.id,
        _ATT_MAX_VERIFIES_PER_USER,
        "Bạn gửi yêu cầu điểm danh quá nhiều lần liên tiếp. Vui lòng chờ một lát rồi thử lại.",
    )

    event = _assert_student_event_ready(db, event_id, current_user)
    phase = check_type.strip().upper()
    if phase not in ("CHECKIN", "MIDCHECK", "CHECKOUT"):
        raise HTTPException(status_code=400, detail="Loại điểm danh phải là CHECKIN, MIDCHECK hoặc CHECKOUT.")

    mode = event.attendance_mode or "kiosk_qr"
    now = vn_now()

    # 1. Idempotency check BEFORE saving files
    existing_phase = (
        db.query(Attendance)
        .filter(
            Attendance.event_id == event.id,
            Attendance.user_id == current_user.id,
            Attendance.check_type == phase,
            Attendance.validation_status.in_(["VALID", "MANUAL_APPROVED", "PENDING_REVIEW"]),
        )
        .first()
    )
    if existing_phase:
        if existing_phase.validation_status in ("VALID", "MANUAL_APPROVED"):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Bạn đã hoàn tất lượt {phase} hợp lệ cho sự kiện này rồi.",
            )
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Lượt {phase} của bạn đã được ghi nhận và đang chờ BTC xét duyệt.",
        )

    # 2. Enforce live attendance window (supports BTC 1-click manual_phase)
    cfg = get_runtime_config(db)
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
    if (
        (phase == "CHECKIN" and not win["in_checkin"])
        or (phase == "MIDCHECK" and not win["in_midcheck"])
        or (phase == "CHECKOUT" and not win["in_checkout"])
    ):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Hiện đang ngoài khung thời gian mở {phase} của sự kiện.",
        )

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

    # SEC-AUD-03 & SEC-AUD-04: Atomically claim an attempt slot BEFORE saving files or running ONNX
    claimed_rows = (
        db.query(AttendanceChallenge)
        .filter(
            AttendanceChallenge.nonce == cleaned_nonce,
            AttendanceChallenge.user_id == current_user.id,
            AttendanceChallenge.event_id == event.id,
            AttendanceChallenge.check_type == phase,
            AttendanceChallenge.consumed_at.is_(None),
            AttendanceChallenge.expires_at >= now,
            AttendanceChallenge.attempt_count < 3,
        )
        .update(
            {AttendanceChallenge.attempt_count: AttendanceChallenge.attempt_count + 1},
            synchronize_session=False,
        )
    )
    db.commit()
    if claimed_rows != 1:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Phiên xác thực đã hết lượt thử, hết hạn hoặc đã được sử dụng. Vui lòng tạo phiên mới.",
        )
    db.refresh(challenge)
    attempt_num = max(1, min(3, int(challenge.attempt_count or 1)))
    challenge_dir = challenge.direction

    # 4. Save captured Frame 1 & Frame 2 safely under protected `/api/media/attendance/`
    captured_url = None
    frame2_url = None
    try:
        if face_image is not None and face_image.filename:
            captured_url, _ = await save_uploaded_image(face_image, "attendance")
        if face_image_2 is not None and face_image_2.filename:
            frame2_url, _ = await save_uploaded_image(face_image_2, "attendance")

        # 5. GPS Geofencing + Accuracy check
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
        acc_ok = gps_accuracy is None or float(gps_accuracy) <= max_acc
        gps_valid = bool(gps_in_radius and acc_ok)

        # 6. Real ONNX Face AI + MiniFASNetV2 + Active 2-Frame Liveness (non-blocking threadpool)
        fp = current_user.face_profile
        saved_encoding = (fp.face_encoding if fp and fp.face_encoding else current_user.face_encoding)
        ref_image_url = fp.image_url if fp else None

        async with _FACE_AI_SEMAPHORE:
            outcome = await run_in_threadpool(
                verify_attendance_faces_onnx,
                user_id=current_user.id,
                has_registered_profile=(fp is not None),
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

        # Zone 2 (RETRY): Return immediately on attempts 1..2 without polluting DB or BTC queue
        if outcome.action == "RETRY":
            if captured_url:
                delete_uploaded_file(captured_url)
                captured_url = None
            if frame2_url:
                delete_uploaded_file(frame2_url)
                frame2_url = None
            remaining = max(0, 3 - attempt_num)
            record_audit_log(
                db,
                current_user,
                action=f"Điểm danh {phase} chưa đạt (Thử lại)",
                target=event.title,
                detail=f"Lần {attempt_num}/3 • Face {outcome.match_percent}% • {outcome.reason}",
            )
            db.commit()
            return AttendanceVerifyResponse(
                success=False,
                action="RETRY",
                is_valid=False,
                validation_status="RETRY",
                message=f"{outcome.reason} (Còn {remaining} lần thử lại trước khi chuyển BTC duyệt thủ công).",
                remaining_attempts=remaining,
                distance_meters=distance_meters,
                radius_meters=allowed_radius,
                gps_valid=gps_valid,
                gps_accuracy=gps_accuracy,
                face_match_percent=outcome.match_percent,
                raw_cosine=None,  # SEC-AUD-04: omit raw cosine oracle on RETRY
                face_valid=outcome.face_valid,
                liveness_passed=outcome.liveness_passed,
                liveness_score=outcome.liveness_score,
                liveness_challenge=challenge_dir,
                verification_mode=mode,
                check_type=phase,
                checked_at=now,
                captured_image_url=None,
                frame2_image_url=None,
            )

        # Final Commit: VALID or PENDING_REVIEW
        is_valid = bool(gps_valid and outcome.action == "VALID" and outcome.face_valid and outcome.liveness_passed)
        validation_status = "VALID" if is_valid else "PENDING_REVIEW"

        note_parts = []
        if not gps_in_radius:
            note_parts.append(f"Vị trí ngoài bán kính ({distance_meters}m > {allowed_radius}m)")
        elif not acc_ok and gps_accuracy is not None:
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

        note_str = "; ".join(note_parts)[:255]
        clean_note = note_str.rstrip(".")

        # SEC-AUD-03: Lock student's EventRegistration row & atomically consume session nonce
        (
            db.query(EventRegistration)
            .filter(
                EventRegistration.event_id == event.id,
                EventRegistration.user_id == current_user.id,
            )
            .with_for_update()
            .first()
        )
        dup_phase = (
            db.query(Attendance.id)
            .filter(
                Attendance.event_id == event.id,
                Attendance.user_id == current_user.id,
                Attendance.check_type == phase,
                Attendance.validation_status.in_(["VALID", "MANUAL_APPROVED", "PENDING_REVIEW"]),
            )
            .first()
        )
        if dup_phase:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Lượt {phase} của bạn đã được ghi nhận trước đó.",
            )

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
            gps_accuracy=gps_accuracy,
            gps_valid=gps_valid,
            face_match_percent=outcome.match_percent,
            face_distance=outcome.raw_cosine,
            face_valid=outcome.face_valid,
            captured_image_url=captured_url,
            frame2_image_url=frame2_url,
            liveness_passed=outcome.liveness_passed,
            liveness_score=outcome.liveness_score,
            liveness_challenge=challenge_dir,
            verification_mode=mode,
            attempt_count=attempt_num,
            is_valid=is_valid,
            validation_status=validation_status,
            note=note_str,
        )
        db.add(record)

        phase_vn = "Check-in" if phase == "CHECKIN" else ("Giữa giờ" if phase == "MIDCHECK" else "Check-out")
        db.add(
            Notification(
                user_id=current_user.id,
                target_role="student",
                title=f"{phase_vn} {'thành công' if is_valid else 'chờ BTC kiểm tra'}",
                content=f"Sự kiện \"{event.title}\": {clean_note}.",
                type="success" if is_valid else "warning",
                link="/student/history",
                created_at=now,
            )
        )
        record_audit_log(
            db,
            current_user,
            action=f"Điểm danh {phase_vn} ({'Hợp lệ' if is_valid else 'Chờ BTC duyệt'})",
            target=event.title,
            detail=note_str,
        )
        db.commit()
        db.refresh(record)
    except Exception:
        db.rollback()
        if captured_url:
            delete_uploaded_file(captured_url)
        if frame2_url:
            delete_uploaded_file(frame2_url)
        raise

    msg = (
        f"Xác nhận {phase_vn} thành công!"
        if is_valid
        else f"Đã ghi nhận {phase_vn} ở trạng thái chờ BTC đối chiếu: {clean_note}."
    )

    return AttendanceVerifyResponse(
        success=True,
        action=validation_status,
        is_valid=is_valid,
        validation_status=validation_status,
        message=msg,
        remaining_attempts=0,
        distance_meters=distance_meters,
        radius_meters=allowed_radius,
        gps_valid=gps_valid,
        gps_accuracy=gps_accuracy,
        face_match_percent=outcome.match_percent,
        raw_cosine=outcome.raw_cosine,
        face_valid=outcome.face_valid,
        liveness_passed=outcome.liveness_passed,
        liveness_score=outcome.liveness_score,
        liveness_challenge=challenge_dir,
        verification_mode=mode,
        check_type=phase,
        checked_at=record.checked_at,
        captured_image_url=captured_url,
        frame2_image_url=frame2_url,
    )


@router.get("/my-history", response_model=List[AttendanceLogResponse])
def get_my_history(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Retrieves all personal attendance records of the student with event metadata."""
    logs = (
        db.query(Attendance)
        .filter(Attendance.user_id == current_user.id)
        .order_by(Attendance.checked_at.desc())
        .all()
    )

    ref_url = current_user.face_profile.image_url if current_user.face_profile else None
    results = []
    for l in logs:
        ev = l.event
        results.append(
            AttendanceLogResponse(
                id=l.id,
                event_id=l.event_id,
                event_title=ev.title if ev else l.event_id,
                location_name=ev.location_name if ev else "",
                event_start_time=ev.start_time if ev else l.checked_at,
                drl_points=ev.drl_points if ev else 5,
                radius_meters=ev.radius_meters if ev else 50,
                student_code=current_user.student_code,
                student_name=current_user.full_name,
                class_name=current_user.class_name,
                check_type=l.check_type,
                checked_at=l.checked_at,
                distance_meters=float(l.distance_meters),
                gps_accuracy=float(l.gps_accuracy) if l.gps_accuracy is not None else None,
                gps_valid=bool(l.gps_valid),
                face_match_percent=float(l.face_match_percent),
                face_valid=bool(l.face_valid),
                liveness_passed=bool(l.liveness_passed),
                liveness_score=float(l.liveness_score) if l.liveness_score is not None else None,
                liveness_challenge=l.liveness_challenge,
                verification_mode=l.verification_mode or "gps_only",
                attempt_count=int(l.attempt_count or 1),
                reference_face_url=ref_url,
                captured_image_url=l.captured_image_url,
                frame2_image_url=l.frame2_image_url,
                is_valid=bool(l.is_valid),
                validation_status=l.validation_status,
                note=l.note,
            )
        )
    return results


@router.get("/my-summary")
def get_my_attendance_summary(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Aggregates attendance logs and makeup requests per event for the student's History & DRL view.
    Supports CHECKIN, optional MIDCHECK, and CHECKOUT.
    """
    logs = (
        db.query(Attendance)
        .filter(Attendance.user_id == current_user.id)
        .order_by(Attendance.checked_at.desc())
        .all()
    )
    makeups = (
        db.query(MakeupRequest)
        .filter(MakeupRequest.user_id == current_user.id)
        .order_by(MakeupRequest.submitted_at.desc())
        .all()
    )

    by_event = {}
    for l in logs:
        ev = l.event
        if not ev:
            continue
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
            "distance_meters": float(l.distance_meters),
            "gps_valid": bool(l.gps_valid),
            "face_match_percent": float(l.face_match_percent),
            "face_valid": bool(l.face_valid),
            "liveness_passed": bool(l.liveness_passed),
            "is_valid": bool(l.is_valid),
            "validation_status": l.validation_status,
            "note": l.note,
        }
        if l.check_type == "CHECKIN" and item["checkin"] is None:
            item["checkin"] = log_payload
        elif l.check_type == "MIDCHECK" and item["midcheck"] is None:
            item["midcheck"] = log_payload
        elif l.check_type == "CHECKOUT" and item["checkout"] is None:
            item["checkout"] = log_payload

    for m in makeups:
        ev = m.event
        if not ev:
            continue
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
        if not item["makeup_status"]:
            item["makeup_status"] = m.status

    rows = []
    for item in by_event.values():
        ci = item["checkin"]
        mc = item["midcheck"]
        co = item["checkout"]
        ci_valid = bool(ci and ci["is_valid"])
        mc_valid = (not item["midcheck_enabled"]) or bool(mc and mc["is_valid"])
        co_valid = bool(co and co["is_valid"])
        if ci_valid and mc_valid and co_valid:
            status_code = "valid"
            status_label = "Hợp lệ"
            earned_drl = item["drl_points"]
        elif (
            item["makeup_status"] == "PENDING_REVIEW"
            or (ci and ci["validation_status"] == "PENDING_REVIEW")
            or (mc and mc["validation_status"] == "PENDING_REVIEW")
            or (co and co["validation_status"] == "PENDING_REVIEW")
        ):
            status_code = "pending"
            status_label = "Chờ duyệt bù"
            earned_drl = 0
        else:
            status_code = "incomplete"
            status_label = "Thiếu lượt" if (ci_valid or co_valid or (mc and mc["is_valid"])) else "Chưa đạt"
            earned_drl = 0

        item["status"] = status_code
        item["status_label"] = status_label
        item["earned_drl"] = earned_drl
        rows.append(item)

    rows.sort(key=lambda r: r["start_time"] or "", reverse=True)
    return rows
