"""
KMA Hub — Protected Media Router (RBAC + Ownership Gate for Sensitive Images — SEC-03)
File: backend/app/routers/media.py
"""

from datetime import timedelta
import os
from typing import Optional
from fastapi import APIRouter, Depends, HTTPException, Query, status
from fastapi.responses import FileResponse
from sqlalchemy import and_, or_
from sqlalchemy.orm import Session

from ..core.database import get_db
from ..core.dependencies import get_current_user
from ..core.time_utils import vn_now
from ..models.models import (
    User,
    StudentFaceProfile,
    Attendance,
    EventRegistration,
    MakeupEvidence,
    MakeupRequest,
    Event,
)
from ..services.uploads import (
    validate_protected_media_request,
    get_or_create_lanczos_thumbnail,
    ALLOWED_THUMB_SIZES,
)

router = APIRouter(prefix="/media", tags=["Protected Media"])


@router.get("/{category}/{filename}")
def get_protected_media(
    category: str,
    filename: str,
    size: Optional[int] = Query(None, description="Optional anti-aliased square thumbnail size (128, 256, 512)"),
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Serves sensitive uploaded images (`faces`, `evidences`, `attendance`) ONLY after
    verifying authentication, RBAC role, and record ownership against MySQL (SEC-AUD-11).
    """
    disk_path, media_type = validate_protected_media_request(category, filename)
    canonical_url = f"/api/media/{category}/{filename}"
    legacy_url = f"/uploads/{category}/{filename}"

    authorized = False

    # F-04: Users forced to change default password may ONLY access their own face profile image
    if bool(current_user.must_change_password):
        if category == "faces":
            fp = (
                db.query(StudentFaceProfile)
                .filter(StudentFaceProfile.image_url.in_([canonical_url, legacy_url]))
                .first()
            )
            if fp and fp.user_id == current_user.id:
                authorized = True
        if not authorized:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Bạn cần đổi mật khẩu mặc định trước khi truy cập tài nguyên này.",
            )
    elif current_user.role == "admin":
        authorized = True
    elif category == "faces":
        fp = (
            db.query(StudentFaceProfile)
            .filter(StudentFaceProfile.image_url.in_([canonical_url, legacy_url]))
            .first()
        )
        if fp:
            if fp.user_id == current_user.id:
                authorized = True
            elif current_user.role == "btc":
                # SEC-04: BTC may view a student's reference photo ONLY if the student has a
                # registration/attendance/makeup on a BTC-owned event that is NOT cancelled/locked
                # AND either ended within the last 90 days OR has a PENDING_REVIEW item.
                recent_cutoff = vn_now() - timedelta(days=90)
                non_blocked_event_cond = and_(
                    Event.status != "cancelled",
                    Event.moderation_status != "locked",
                )
                active_event_cond = and_(
                    non_blocked_event_cond,
                    Event.end_time >= recent_cutoff,
                )
                has_reg = (
                    db.query(EventRegistration.id)
                    .join(Event, EventRegistration.event_id == Event.id)
                    .filter(
                        EventRegistration.user_id == fp.user_id,
                        EventRegistration.status == "registered",
                        Event.organizer_id == current_user.id,
                        active_event_cond,
                    )
                    .first()
                )
                has_att = (
                    db.query(Attendance.id)
                    .join(Event, Attendance.event_id == Event.id)
                    .filter(
                        Attendance.user_id == fp.user_id,
                        Event.organizer_id == current_user.id,
                        non_blocked_event_cond,
                        or_(
                            Attendance.validation_status == "PENDING_REVIEW",
                            Event.end_time >= recent_cutoff,
                        ),
                    )
                    .first()
                )
                has_mk = (
                    db.query(MakeupRequest.id)
                    .join(Event, MakeupRequest.event_id == Event.id)
                    .filter(
                        MakeupRequest.user_id == fp.user_id,
                        Event.organizer_id == current_user.id,
                        non_blocked_event_cond,
                        or_(
                            MakeupRequest.status == "PENDING_REVIEW",
                            Event.end_time >= recent_cutoff,
                        ),
                    )
                    .first()
                )
                authorized = bool(has_reg or has_att or has_mk)
    elif category == "attendance":
        att = (
            db.query(Attendance)
            .filter(
                (Attendance.captured_image_url.in_([canonical_url, legacy_url]))
                | (Attendance.frame2_image_url.in_([canonical_url, legacy_url]))
            )
            .first()
        )
        if att:
            if att.user_id == current_user.id:
                authorized = True
            elif (
                current_user.role == "btc"
                and att.event
                and att.event.organizer_id == current_user.id
                and att.event.moderation_status != "locked"
            ):
                authorized = True
    elif category == "evidences":
        evd = (
            db.query(MakeupEvidence)
            .filter(MakeupEvidence.image_url.in_([canonical_url, legacy_url]))
            .first()
        )
        if evd and evd.makeup_request:
            mk = evd.makeup_request
            if mk.user_id == current_user.id:
                authorized = True
            elif (
                current_user.role == "btc"
                and mk.event
                and mk.event.organizer_id == current_user.id
                and mk.event.moderation_status != "locked"
            ):
                authorized = True

    if not authorized:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Bạn không có quyền xem tệp hình ảnh này.",
        )

    if not os.path.isfile(disk_path):
        raise HTTPException(status_code=404, detail="Không tìm thấy tệp ảnh.")

    serve_path = disk_path
    serve_type = media_type
    cache_header = "private, no-store"
    if size in ALLOWED_THUMB_SIZES:
        serve_path, serve_type = get_or_create_lanczos_thumbnail(disk_path, category, filename, size)

    return FileResponse(
        path=serve_path,
        media_type=serve_type,
        headers={
            "Cache-Control": cache_header,
            "X-Content-Type-Options": "nosniff",
        },
    )
