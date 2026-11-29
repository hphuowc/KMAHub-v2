"""
KMA Hub — Makeup Attendance API Router (Hardened SEC-06, SEC-07)
File: backend/app/routers/makeup.py
"""

from typing import List
from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile, status
from sqlalchemy.orm import Session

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
from ..services.time_engine import evaluate_makeup_window
from ..services.system_config_service import get_runtime_config, record_audit_log
from ..services.uploads import save_uploaded_image

router = APIRouter(prefix="/makeup", tags=["Makeup Requests"])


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
    Hardened SEC-07 checks:
    - Rejects locked or cancelled events.
    - Rejects already-valid phases.
    - Rejects duplicate PENDING_REVIEW or APPROVED requests for overlapping phases.
    """
    if current_user.role != "student":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Chỉ tài khoản Sinh viên mới có thể gửi yêu cầu điểm danh bù.",
        )

    phase = check_type.strip().upper()
    if phase not in ("CHECKIN", "CHECKOUT", "BOTH"):
        raise HTTPException(status_code=400, detail="Lượt điểm danh bù không hợp lệ.")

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

    # SEC-07: Prevent makeup submission for phases already VALID or overlapping PENDING/APPROVED requests
    requested_phases = {"CHECKIN", "CHECKOUT"} if phase == "BOTH" else {phase}

    valid_att_phases = {
        row[0]
        for row in db.query(Attendance.check_type)
        .filter(
            Attendance.event_id == event.id,
            Attendance.user_id == current_user.id,
            Attendance.is_valid == True,  # noqa: E712
        )
        .all()
    }
    already_valid = requested_phases & valid_att_phases
    if already_valid:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"Lượt {', '.join(sorted(already_valid))} của bạn đã được ghi nhận hợp lệ, không cần gửi đơn bù.",
        )

    existing_makeups = (
        db.query(MakeupRequest)
        .filter(
            MakeupRequest.event_id == event.id,
            MakeupRequest.user_id == current_user.id,
            MakeupRequest.status.in_(["PENDING_REVIEW", "APPROVED"]),
        )
        .all()
    )
    for mk in existing_makeups:
        mk_phases = {"CHECKIN", "CHECKOUT"} if mk.check_type == "BOTH" else {mk.check_type}
        if requested_phases & mk_phases:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Bạn đã có đơn điểm danh bù đang chờ duyệt hoặc đã được phê duyệt cho lượt này.",
            )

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

    saved_files = []
    try:
        for f in valid_files:
            url, orig_name = await save_uploaded_image(f, "evidences")
            saved_files.append((url, orig_name))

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

        for idx, (url, orig_name) in enumerate(saved_files):
            db.add(
                MakeupEvidence(
                    makeup_request_id=makeup.id,
                    image_url=url,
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
            detail=f"Lượt {phase} • Đính kèm {len(saved_files)} ảnh minh chứng.",
        )
        db.commit()
    except Exception:
        db.rollback()
        for url, _ in saved_files:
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
