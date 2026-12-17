"""
KMA Hub — Makeup Attendance API Router (Hardened SEC-06, SEC-07, AC-05)
File: backend/app/routers/makeup.py
"""

import hashlib
from typing import List, Optional
from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile, status
from sqlalchemy.orm import Session, joinedload
from starlette.concurrency import run_in_threadpool

from ..core.database import SessionLocal, get_db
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
from ..services.event_helpers import (
    find_overlapping_participated_event,
    format_overlap_time_range,
)
from ..services.face_ai import compute_image_hashes, hamming_distance_hex
from ..services.rate_limiter import SlidingWindowLimiter
from ..services.time_engine import evaluate_makeup_window
from ..services.system_config_service import get_runtime_config, record_audit_log
from ..services.uploads import (
    delete_uploaded_file,
    read_and_validate_uploaded_image,
    resolve_local_image_path,
    save_image_bytes,
)

router = APIRouter(prefix="/makeup", tags=["Makeup Requests"])

# AC-05 & F-04: Shared per-user sliding-window rate limiter on makeup submission (5 requests / 10 min)
_MAKEUP_SUBMIT_LIMITER = SlidingWindowLimiter(window_seconds=600, max_requests=5, max_keys=4000)


def _enforce_makeup_rate_limit(user_id: str) -> None:
    _MAKEUP_SUBMIT_LIMITER.consume(
        user_id,
        "Bạn gửi đơn điểm danh bù quá nhiều lần liên tiếp (tối đa 5 lần / 10 phút). Vui lòng thử lại sau.",
    )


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
    for_update: bool = False,
) -> None:
    att_query = db.query(Attendance.check_type, Attendance.is_valid, Attendance.validation_status).filter(
        Attendance.event_id == event_id,
        Attendance.user_id == user_id,
    )
    if for_update:
        att_query = att_query.with_for_update()
    att_rows = att_query.all()
    valid_att_phases = {
        row[0]
        for row in att_rows
        if bool(row[1]) or row[2] in ("VALID", "MANUAL_APPROVED")
    }
    all_required_phases = (
        {"CHECKIN", "MIDCHECK", "CHECKOUT"} if midcheck_enabled else {"CHECKIN", "CHECKOUT"}
    )
    if all_required_phases.issubset(valid_att_phases):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Bạn đã hoàn thành đầy đủ tất cả lượt điểm danh hợp lệ cho sự kiện này, không thể gửi đơn điểm danh bù.",
        )

    already_valid = requested_phases & valid_att_phases
    if already_valid:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=f"Lượt {', '.join(sorted(already_valid))} của bạn đã được ghi nhận hợp lệ, không thể gửi đơn điểm danh bù.",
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

    # SYS-04: Limit total makeup submissions (including rejected attempts) to 3 per (event, student)
    total_mk_attempts = (
        db.query(MakeupRequest.id)
        .filter(
            MakeupRequest.event_id == event_id,
            MakeupRequest.user_id == user_id,
        )
        .count()
    )
    if total_mk_attempts >= 3:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Bạn đã đạt giới hạn tối đa 3 lần gửi đơn điểm danh bù cho sự kiện này.",
        )

    mk_query = db.query(MakeupRequest).filter(
        MakeupRequest.event_id == event_id,
        MakeupRequest.user_id == user_id,
        MakeupRequest.status.in_(["PENDING_REVIEW", "APPROVED"]),
    )
    if for_update:
        mk_query = mk_query.with_for_update()
    existing_makeups = mk_query.all()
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
    submitted_phashes: Optional[set[str]] = None,
) -> None:
    """
    AC-05: Rejects makeup evidence images whose SHA-256 OR perceptual 64-bit dHash
    (Hamming distance <= 6, blocking 1px crop / Zalo re-encode bypass) matches another
    student's evidence for the same event. Never locks cross-user rows FOR UPDATE.
    """
    if not submitted_hashes and not submitted_phashes:
        return

    if submitted_hashes:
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

    clean_phashes = [p for p in (submitted_phashes or set()) if p]
    if clean_phashes:
        other_phashes = (
            db.query(MakeupEvidence.image_phash)
            .join(MakeupRequest, MakeupEvidence.makeup_request_id == MakeupRequest.id)
            .filter(
                MakeupRequest.event_id == event_id,
                MakeupRequest.user_id != user_id,
                MakeupEvidence.image_phash.isnot(None),
            )
            .all()
        )
        for (existing_phash,) in other_phashes:
            if not existing_phash:
                continue
            for sub_ph in clean_phashes:
                if hamming_distance_hex(sub_ph, existing_phash) <= 6:
                    raise HTTPException(
                        status_code=status.HTTP_400_BAD_REQUEST,
                        detail="Ảnh minh chứng này trùng hoặc gần giống ảnh sinh viên khác đã sử dụng cho cùng sự kiện. Vui lòng tải ảnh minh chứng của chính bạn.",
                    )

    # Fallback check for legacy evidence rows created before `image_sha256` / `image_phash` columns existed
    legacy_rows = (
        db.query(MakeupEvidence.image_url, MakeupEvidence.image_sha256, MakeupEvidence.image_phash)
        .join(MakeupRequest, MakeupEvidence.makeup_request_id == MakeupRequest.id)
        .filter(
            MakeupRequest.event_id == event_id,
            MakeupRequest.user_id != user_id,
            (MakeupEvidence.image_sha256.is_(None)) | (MakeupEvidence.image_phash.is_(None)),
        )
        .all()
    )
    for img_url, existing_sha, existing_phash in legacy_rows:
        disk_path = resolve_local_image_path(img_url)
        if not disk_path:
            continue
        try:
            with open(disk_path, "rb") as fp_img:
                raw_legacy = fp_img.read()
            legacy_sha, legacy_phash = compute_image_hashes(raw_legacy)
            if existing_sha is None and legacy_sha in submitted_hashes:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Ảnh minh chứng này đã được sinh viên khác sử dụng cho cùng sự kiện. Vui lòng tải ảnh minh chứng của chính bạn.",
                )
            if existing_phash is None and legacy_phash and clean_phashes:
                for sub_ph in clean_phashes:
                    if hamming_distance_hex(sub_ph, legacy_phash) <= 6:
                        raise HTTPException(
                            status_code=status.HTTP_400_BAD_REQUEST,
                            detail="Ảnh minh chứng này trùng hoặc gần giống ảnh sinh viên khác đã sử dụng cho cùng sự kiện. Vui lòng tải ảnh minh chứng của chính bạn.",
                        )
        except HTTPException:
            raise
        except OSError:
            continue


def _makeup_precheck_sync(
    *,
    event_id: str,
    phase: str,
    user_id: str,
) -> dict:
    """Offloaded pre-check (runs in threadpool) before writing uploaded evidences to disk."""
    db = SessionLocal()
    try:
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
                EventRegistration.user_id == user_id,
                EventRegistration.status == "registered",
            )
            .first()
        )
        if not reg:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Bạn chưa đăng ký tham gia sự kiện này nên không thể gửi đơn điểm danh bù.",
            )

        midcheck_enabled = bool(event.midcheck_enabled)
        requested_phases = _expand_makeup_phases(phase, midcheck_enabled)
        _check_makeup_conflicts(db, event.id, user_id, requested_phases, midcheck_enabled=midcheck_enabled)

        conflict_ev = find_overlapping_participated_event(db, user_id, event)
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
        window_eval = evaluate_makeup_window(
            event.end_time,
            now=now,
            allowed_hours_after_end=cfg["makeup_hours_after_end"],
            checkout_window_after=cfg["checkout_window_after"],
        )
        if not window_eval["allowed"]:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=window_eval["message"],
            )
        return {
            "event_id": event.id,
            "event_title": event.title,
            "cfg": cfg,
        }
    finally:
        db.close()


def _makeup_save_and_commit_sync(
    *,
    event_id: str,
    phase: str,
    clean_reason: str,
    user_id: str,
    actor_label: str,
    validated_uploads: list[tuple[bytes, str]],
    cfg: dict,
) -> str:
    """
    Offloaded blocking worker (runs in threadpool, never blocking asyncio event loop):
    - Computes SHA-256 + 64-bit perceptual dHash for each evidence image.
    - Checks cross-student duplicate SHA-256 & dHash (Hamming <= 6).
    - Saves sanitized files to disk, acquires Event(shared) -> EventRegistration -> Attendance -> MakeupRequest
      locks atomically, re-checks invariants, stores `image_sha256` & `image_phash`, and commits.
    """
    hashed_uploads: list[tuple[bytes, str, str, Optional[str]]] = []
    submitted_hashes: set[str] = set()
    submitted_phashes: set[str] = set()
    for raw_bytes, orig_name in validated_uploads:
        img_sha, img_phash = compute_image_hashes(raw_bytes)
        hashed_uploads.append((raw_bytes, orig_name, img_sha, img_phash))
        submitted_hashes.add(img_sha)
        if img_phash:
            submitted_phashes.add(img_phash)

    saved_files: list[tuple[str, str, str, Optional[str]]] = []
    db = SessionLocal()
    try:
        current_user = db.query(User).filter(User.id == user_id, User.is_active == True).first()  # noqa: E712
        if not current_user:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Tài khoản không tồn tại hoặc đã bị vô hiệu hóa.",
            )

        _check_duplicate_evidence_hashes(db, event_id, user_id, submitted_hashes, submitted_phashes)

        for raw_bytes, orig_name, img_sha, img_phash in hashed_uploads:
            url, clean_orig_name = save_image_bytes(raw_bytes, orig_name, "evidences")
            saved_files.append((url, clean_orig_name, img_sha, img_phash))

        # Reset REPEATABLE READ snapshot before acquiring row locks so concurrent commits are visible
        db.rollback()
        now = vn_now()

        # Global lock order: User (FOR UPDATE) -> Event (shared) -> EventRegistration -> Attendance -> MakeupRequest
        locked_user = (
            db.query(User)
            .filter(User.id == user_id, User.is_active == True)  # noqa: E712
            .populate_existing()
            .with_for_update()
            .first()
        )
        if not locked_user:
            raise HTTPException(
                status_code=status.HTTP_401_UNAUTHORIZED,
                detail="Tài khoản không tồn tại hoặc đã bị vô hiệu hóa.",
            )
        if locked_user.role != "student":
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Chỉ tài khoản Sinh viên mới có thể gửi đơn điểm danh bù.",
            )
        current_user = locked_user

        # Global lock order: User (FOR UPDATE) -> Event (exclusive FOR UPDATE) -> EventRegistration -> Attendance -> MakeupRequest
        # Exclusive lock on Event serializes cross-student duplicate-hash checks + MakeupEvidence inserts
        # for the same event so two colluding students cannot race identical evidence images.
        fresh_event = (
            db.query(Event)
            .filter(Event.id == event_id)
            .populate_existing()
            .with_for_update()
            .first()
        )
        if not fresh_event or fresh_event.moderation_status == "locked" or fresh_event.status == "cancelled":
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Sự kiện hiện đang bị tạm khóa hoặc đã hủy nên không tiếp nhận đơn điểm danh bù.",
            )
        ev_title = fresh_event.title
        ev_organizer_id = fresh_event.organizer_id

        conflict_ev = find_overlapping_participated_event(db, user_id, fresh_event)
        if conflict_ev is not None:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=(
                    f'Bạn đã có lượt điểm danh/đơn bù tại sự kiện "{conflict_ev.title}" '
                    f"({format_overlap_time_range(conflict_ev)}) trùng khung giờ. "
                    "Hệ thống chỉ ghi nhận tối đa 1 sự kiện trong cùng khung giờ."
                ),
            )

        locked_reg = (
            db.query(EventRegistration)
            .filter(
                EventRegistration.event_id == event_id,
                EventRegistration.user_id == user_id,
                EventRegistration.status == "registered",
            )
            .populate_existing()
            .with_for_update()
            .first()
        )
        if not locked_reg:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Trạng thái đăng ký sự kiện không còn hợp lệ.",
            )
        fresh_midcheck_enabled = bool(fresh_event.midcheck_enabled)
        if phase == "MIDCHECK" and not fresh_midcheck_enabled:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Sự kiện này không bật lượt điểm danh giữa giờ (MIDCHECK).",
            )
        fresh_window_eval = evaluate_makeup_window(
            fresh_event.end_time,
            now=now,
            allowed_hours_after_end=cfg["makeup_hours_after_end"],
            checkout_window_after=cfg["checkout_window_after"],
        )
        if not fresh_window_eval["allowed"]:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail=fresh_window_eval["message"],
            )
        fresh_requested_phases = _expand_makeup_phases(phase, fresh_midcheck_enabled)
        _check_makeup_conflicts(
            db,
            event_id,
            user_id,
            fresh_requested_phases,
            midcheck_enabled=fresh_midcheck_enabled,
            for_update=True,
        )
        _check_duplicate_evidence_hashes(
            db,
            event_id,
            user_id,
            submitted_hashes,
            submitted_phashes,
        )

        makeup = MakeupRequest(
            event_id=event_id,
            user_id=user_id,
            check_type=phase,
            reason=clean_reason,
            status="PENDING_REVIEW",
            submitted_at=now,
        )
        db.add(makeup)
        db.flush()

        for idx, (url, orig_name, img_sha, img_phash) in enumerate(saved_files):
            db.add(
                MakeupEvidence(
                    makeup_request_id=makeup.id,
                    image_url=url,
                    image_sha256=img_sha,
                    image_phash=img_phash,
                    file_name=orig_name,
                    image_order=idx + 1,
                    uploaded_at=now,
                )
            )

        db.add(
            Notification(
                user_id=None,
                event_id=event_id,
                target_role="btc",
                title="Yêu cầu điểm danh bù mới",
                content=f"Sinh viên {actor_label} gửi đơn xin bù cho \"{ev_title}\".",
                type="warning",
                link=f"/btc/attendance?eventId={event_id}",
                created_at=now,
            )
        )
        db.add(
            Notification(
                user_id=user_id,
                event_id=event_id,
                target_role="student",
                title="Đã gửi yêu cầu điểm danh bù",
                content=f"Đơn bổ sung {phase} cho \"{ev_title}\" đang chờ BTC xét duyệt.",
                type="info",
                link="/student/makeup",
                created_at=now,
            )
        )
        record_audit_log(
            db,
            current_user,
            action="Gửi đơn điểm danh bù",
            target=ev_title,
            detail=f"Lượt {phase} | Đính kèm {len(saved_files)} ảnh minh chứng.",
            event_id=event_id,
        )
        db.commit()
        return ev_title
    except Exception:
        db.rollback()
        for url, _, _, _ in saved_files:
            delete_uploaded_file(url)
        raise
    finally:
        db.close()


@router.post("/submit", response_model=MessageResponse)
async def submit_makeup_request(
    event_id: str = Form(...),
    check_type: str = Form("CHECKIN"),
    reason: str = Form(...),
    evidences: List[UploadFile] = File(...),
    current_user: User = Depends(get_current_user),
):
    """
    Submits an exception makeup attendance request with 1-3 real uploaded evidence images.
    Hardened SEC-07 & SEC-M02 checks:
    - Offloads all blocking DB row locks & file reads/hashes to threadpool (never blocks event loop).
    - Computes & persists both SHA-256 and 64-bit perceptual dHash (`image_phash`) with Hamming <= 6 dedup.
    - Blocks submitting makeup if the student already completed the requested phase(s) validly (400).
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
    if len(clean_reason) > 2000:
        raise HTTPException(status_code=400, detail="Lý do điểm danh bù không được vượt quá 2000 ký tự.")

    precheck = await run_in_threadpool(
        _makeup_precheck_sync,
        event_id=event_id,
        phase=phase,
        user_id=current_user.id,
    )

    valid_files: list[UploadFile] = []
    for f in evidences:
        if f and f.filename:
            valid_files.append(f)
        elif f:
            await f.close()
    if not valid_files:
        raise HTTPException(status_code=400, detail="Vui lòng đính kèm ít nhất 1 ảnh minh chứng hợp lệ.")
    if len(valid_files) > 3:
        for f in valid_files:
            await f.close()
        raise HTTPException(status_code=400, detail="Chỉ được đính kèm tối đa 3 ảnh minh chứng.")

    validated_uploads: list[tuple[bytes, str]] = []
    for f in valid_files:
        raw_bytes, orig_name = await read_and_validate_uploaded_image(f)
        validated_uploads.append((raw_bytes, orig_name))

    actor_label = current_user.student_code or current_user.full_name
    ev_title = await run_in_threadpool(
        _makeup_save_and_commit_sync,
        event_id=precheck["event_id"],
        phase=phase,
        clean_reason=clean_reason,
        user_id=current_user.id,
        actor_label=actor_label,
        validated_uploads=validated_uploads,
        cfg=precheck["cfg"],
    )

    return MessageResponse(
        message=f"Đã gửi yêu cầu điểm danh bù cho '{ev_title}' thành công."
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
