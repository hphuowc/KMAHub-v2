"""
KMA Hub — Makeup Attendance API Router (Hardened SEC-06, SEC-07, AC-05)
File: backend/app/routers/makeup.py
"""

from collections import deque
import hashlib
from threading import Lock
import time
from typing import List
from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile, status
from sqlalchemy.orm import Session, joinedload

from ..core.database import get_db
from ..core.dependencies import get_current_user
from ..core.time_utils import vn_now
from ..models.models import (
    Attendance,
    Event,
    EventRegistration,
    MakeupRequest,
    MakeupEvidence,
    User,
    Notification,
)
from ..schemas.schemas import MakeupResponse, MakeupEvidenceResponse, MessageResponse
from ..services.face_ai import resolve_local_image_path
from ..services.time_engine import evaluate_makeup_window
from ..services.system_config_service import get_runtime_config, record_audit_log
from ..services.uploads import read_and_validate_uploaded_image, save_image_bytes, delete_uploaded_file

router = APIRouter(prefix="/makeup", tags=["Makeup Requests"])

# AC-05: Per-user sliding-window rate limiter on makeup submission (5 requests / 10 min)
_MAKEUP_RATE_LOCK = Lock()
_MAKEUP_RATE_WINDOW_SEC = 600
_MAKEUP_MAX_SUBMITS = 5
_MAKEUP_MAX_USERS = 4000
_MAKEUP_SUBMIT_CALLS: dict[str, deque[float]] = {}


def _enforce_makeup_rate_limit(user_id: str) -> None:
    now_ts = time.monotonic()
    cutoff = now_ts - _MAKEUP_RATE_WINDOW_SEC
    with _MAKEUP_RATE_LOCK:
        if len(_MAKEUP_SUBMIT_CALLS) >= _MAKEUP_MAX_USERS:
            stale = []
            for k, q in _MAKEUP_SUBMIT_CALLS.items():
                while q and q[0] < cutoff:
                    q.popleft()
                if not q:
                    stale.append(k)
            for k in stale:
                _MAKEUP_SUBMIT_CALLS.pop(k, None)
            if len(_MAKEUP_SUBMIT_CALLS) >= _MAKEUP_MAX_USERS:
                for k in list(_MAKEUP_SUBMIT_CALLS.keys())[: max(1, len(_MAKEUP_SUBMIT_CALLS) - _MAKEUP_MAX_USERS + 1)]:
                    _MAKEUP_SUBMIT_CALLS.pop(k, None)
        q = _MAKEUP_SUBMIT_CALLS.setdefault(user_id, deque())
        while q and q[0] < cutoff:
            q.popleft()
        if len(q) >= _MAKEUP_MAX_SUBMITS:
            raise HTTPException(
                status_code=status.HTTP_429_TOO_MANY_REQUESTS,
                detail="Bạn gửi đơn điểm danh bù quá nhiều lần liên tiếp (tối đa 5 lần / 10 phút). Vui lòng thử lại sau.",
            )
        q.append(now_ts)


def _expand_makeup_phases(check_type: str, midcheck_enabled: bool) -> set[str]:
    if check_type == "BOTH":
        return {"CHECKIN", "MIDCHECK", "CHECKOUT"} if midcheck_enabled else {"CHECKIN", "CHECKOUT"}
    return {check_type}


def _check_makeup_conflicts(
    db: Session,
    event_id: str,
    user_id: str,
    requested_phases: set[str],
    midcheck_enabled: bool = False,
) -> None:
    att_rows = (
        db.query(Attendance.check_type, Attendance.is_valid, Attendance.validation_status)
        .filter(
            Attendance.event_id == event_id,
            Attendance.user_id == user_id,
        )
        .all()
    )
    valid_att_phases = {
        row[0]
        for row in att_rows
        if bool(row[1]) or row[2] in ("VALID", "MANUAL_APPROVED")
    }
    already_valid = requested_phases & valid_att_phases
    if already_valid:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Lượt {', '.join(sorted(already_valid))} của bạn đã được ghi nhận hợp lệ, không cần gửi đơn bù.",
        )

    # AC-05: Block bypassing PENDING_REVIEW / REJECTED / INVALID attendance rows via makeup
    blocked_att_phases = {
        row[0]
        for row in att_rows
        if row[2] in ("PENDING_REVIEW", "REJECTED", "INVALID")
    }
    already_blocked = requested_phases & blocked_att_phases
    if already_blocked:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=(
                f"Lượt {', '.join(sorted(already_blocked))} đã có bản ghi điểm danh đang chờ duyệt "
                "hoặc đã bị từ chối/không hợp lệ, không thể gửi đơn điểm danh bù."
            ),
        )

    existing_makeups = (
        db.query(MakeupRequest)
        .filter(
            MakeupRequest.event_id == event_id,
            MakeupRequest.user_id == user_id,
            MakeupRequest.status.in_(["PENDING_REVIEW", "APPROVED"]),
        )
        .all()
    )
    for mk in existing_makeups:
        mk_phases = _expand_makeup_phases(mk.check_type, midcheck_enabled)
        if requested_phases & mk_phases:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Bạn đã có đơn điểm danh bù đang chờ duyệt hoặc đã được phê duyệt cho lượt này.",
            )


def _check_duplicate_evidence_hashes(
    db: Session,
    event_id: str,
    user_id: str,
    submitted_hashes: set[str],
) -> None:
    """AC-05: Rejects makeup evidence image SHA-256 already submitted by a different student for the same event."""
    if not submitted_hashes:
        return

    dup_hashed = (
        db.query(MakeupEvidence.id)
        .join(MakeupRequest, MakeupEvidence.makeup_request_id == MakeupRequest.id)
        .filter(
            MakeupRequest.event_id == event_id,
            MakeupRequest.user_id != user_id,
            MakeupEvidence.image_sha256.in_(list(submitted_hashes)),
        )
        .first()
    )
    if dup_hashed:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Ảnh minh chứng này đã được sinh viên khác sử dụng cho cùng sự kiện. Vui lòng tải ảnh minh chứng của chính bạn.",
        )

    # Fallback check for legacy evidence rows created before `image_sha256` column existed
    legacy_rows = (
        db.query(MakeupEvidence.image_url)
        .join(MakeupRequest, MakeupEvidence.makeup_request_id == MakeupRequest.id)
        .filter(
            MakeupRequest.event_id == event_id,
            MakeupRequest.user_id != user_id,
            MakeupEvidence.image_sha256.is_(None),
        )
        .all()
    )
    for (img_url,) in legacy_rows:
        disk_path = resolve_local_image_path(img_url)
        if not disk_path:
            continue
        try:
            with open(disk_path, "rb") as fp_img:
                legacy_hash = hashlib.sha256(fp_img.read()).hexdigest()
            if legacy_hash in submitted_hashes:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Ảnh minh chứng này đã được sinh viên khác sử dụng cho cùng sự kiện. Vui lòng tải ảnh minh chứng của chính bạn.",
                )
        except HTTPException:
            raise
        except OSError:
            continue


@router.post("/submit", response_model=MessageResponse)
async def submit_makeup_request(
    event_id: str = Form(...),
    check_type: str = Form("CHECKIN"),
    reason: str = Form(...),
    evidences: List[UploadFile] = File(...),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Submits an exception makeup attendance request with 1-3 real uploaded evidence images.
    Hardened SEC-07 & SEC-M02 checks:
    - Rejects locked or cancelled events.
    - Supports CHECKIN, MIDCHECK, CHECKOUT, BOTH.
    - Locks EventRegistration with FOR UPDATE and re-verifies duplicates atomically.
    - Cleans up uploaded files cleanly on any rejection/error.
    """
    if current_user.role != "student":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Chỉ tài khoản Sinh viên mới có thể gửi yêu cầu điểm danh bù.",
        )

    _enforce_makeup_rate_limit(current_user.id)

    phase = check_type.strip().upper()
    if phase not in ("CHECKIN", "MIDCHECK", "CHECKOUT", "BOTH"):
        raise HTTPException(status_code=400, detail="Lượt điểm danh bù không hợp lệ (CHECKIN, MIDCHECK, CHECKOUT hoặc BOTH).")

    clean_reason = reason.strip()
    if len(clean_reason) < 10:
        raise HTTPException(status_code=400, detail="Lý do điểm danh bù cần mô tả rõ ràng (tối thiểu 10 ký tự).")

    event = db.query(Event).filter(Event.id == event_id).first()
    if not event:
        raise HTTPException(status_code=404, detail="Không tìm thấy sự kiện.")

    if event.moderation_status == "locked" or event.status == "cancelled":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Sự kiện hiện đang bị tạm khóa hoặc đã hủy nên không tiếp nhận đơn điểm danh bù.",
        )

    if phase == "MIDCHECK" and not bool(event.midcheck_enabled):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Sự kiện này không bật lượt điểm danh giữa giờ (MIDCHECK).",
        )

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
            detail="Bạn chưa đăng ký tham gia sự kiện này nên không thể gửi đơn điểm danh bù.",
        )

    # Fast pre-check before uploading images to disk (AC-05: align BOTH expansion with midcheck_enabled)
    midcheck_enabled = bool(event.midcheck_enabled)
    requested_phases = _expand_makeup_phases(phase, midcheck_enabled)
    _check_makeup_conflicts(db, event.id, current_user.id, requested_phases, midcheck_enabled=midcheck_enabled)

    # Validate runtime makeup window from system_configs (+07:00)
    cfg = get_runtime_config(db)
    now = vn_now()
    window_eval = evaluate_makeup_window(
        event.end_time,
        now=now,
        allowed_hours_after_end=cfg["makeup_hours_after_end"],
    )
    if not window_eval["allowed"]:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=window_eval["message"],
        )

    valid_files = [f for f in evidences if f and f.filename]
    if not valid_files:
        raise HTTPException(status_code=400, detail="Vui lòng đính kèm ít nhất 1 ảnh minh chứng hợp lệ.")
    if len(valid_files) > 3:
        raise HTTPException(status_code=400, detail="Chỉ được đính kèm tối đa 3 ảnh minh chứng.")

    # Read, validate, and hash all uploaded evidence images before saving to disk
    validated_uploads: list[tuple[bytes, str, str]] = []
    submitted_hashes: set[str] = set()
    for f in valid_files:
        raw_bytes, orig_name = await read_and_validate_uploaded_image(f)
        img_sha = hashlib.sha256(raw_bytes).hexdigest()
        validated_uploads.append((raw_bytes, orig_name, img_sha))
        submitted_hashes.add(img_sha)

    _check_duplicate_evidence_hashes(db, event.id, current_user.id, submitted_hashes)

    saved_files: list[tuple[str, str, str]] = []
    try:
        for raw_bytes, orig_name, img_sha in validated_uploads:
            url, clean_orig_name = save_image_bytes(raw_bytes, orig_name, "evidences")
            saved_files.append((url, clean_orig_name, img_sha))

        # SEC-M02: Acquire row lock on EventRegistration and re-check conflicts atomically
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
        if not locked_reg:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Trạng thái đăng ký sự kiện không còn hợp lệ.",
            )
        _check_makeup_conflicts(db, event.id, current_user.id, requested_phases, midcheck_enabled=midcheck_enabled)
        _check_duplicate_evidence_hashes(db, event.id, current_user.id, submitted_hashes)

        makeup = MakeupRequest(
            event_id=event.id,
            user_id=current_user.id,
            check_type=phase,
            reason=clean_reason,
            status="PENDING_REVIEW",
            submitted_at=now,
        )
        db.add(makeup)
        db.flush()

        for idx, (url, orig_name, img_sha) in enumerate(saved_files):
            db.add(
                MakeupEvidence(
                    makeup_request_id=makeup.id,
                    image_url=url,
                    image_sha256=img_sha,
                    file_name=orig_name,
                    image_order=idx + 1,
                    uploaded_at=now,
                )
            )

        db.add(
            Notification(
                user_id=event.organizer_id,
                target_role="btc",
                title="Yêu cầu điểm danh bù mới",
                content=f"Sinh viên {current_user.student_code or current_user.full_name} gửi đơn xin bù cho \"{event.title}\".",
                type="warning",
                link=f"/btc/attendance?event={event.id}",
                created_at=now,
            )
        )
        db.add(
            Notification(
                user_id=current_user.id,
                target_role="student",
                title="Đã gửi yêu cầu điểm danh bù",
                content=f"Đơn bổ sung {phase} cho \"{event.title}\" đang chờ BTC xét duyệt.",
                type="info",
                link="/student/makeup",
                created_at=now,
            )
        )
        record_audit_log(
            db,
            current_user,
            action="Gửi đơn điểm danh bù",
            target=event.title,
            detail=f"Lượt {phase} | Đính kèm {len(saved_files)} ảnh minh chứng.",
            event_id=event.id,
        )
        db.commit()
    except Exception:
        db.rollback()
        for url, _, _ in saved_files:
            delete_uploaded_file(url)
        raise

    return MessageResponse(
        message=f"Đã gửi yêu cầu điểm danh bù cho '{event.title}' thành công."
    )


@router.get("/my-requests", response_model=List[MakeupResponse])
def get_my_makeup_requests(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Returns all makeup requests submitted by the current student."""
    requests = (
        db.query(MakeupRequest)
        .options(
            joinedload(MakeupRequest.event),
            joinedload(MakeupRequest.reviewer),
            joinedload(MakeupRequest.evidences),
        )
        .filter(MakeupRequest.user_id == current_user.id)
        .order_by(MakeupRequest.submitted_at.desc())
        .all()
    )

    results = []
    for r in requests:
        evidences = [
            MakeupEvidenceResponse(
                id=e.id,
                image_url=e.image_url,
                file_name=e.file_name,
                image_order=e.image_order,
            )
            for e in r.evidences
        ]
        results.append(
            MakeupResponse(
                id=r.id,
                event_id=r.event_id,
                event_title=r.event.title if r.event else r.event_id,
                location_name=r.event.location_name if r.event else "",
                student_code=current_user.student_code,
                student_name=current_user.full_name,
                class_name=current_user.class_name,
                check_type=r.check_type,
                reason=r.reason,
                status=r.status,
                submitted_at=r.submitted_at,
                reviewed_at=r.reviewed_at,
                reviewer_name=r.reviewer.full_name if r.reviewer else None,
                review_note=r.review_note,
                evidences=evidences,
            )
        )
    return results
