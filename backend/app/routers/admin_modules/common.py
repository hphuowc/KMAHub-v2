"""
KMA Hub — Shared Helpers & Constants for Admin Domain Sub-Routers
File: backend/app/routers/admin_modules/common.py
"""

import re
import secrets
import string
from typing import List, Optional

from fastapi import HTTPException
from sqlalchemy.orm import Session

from ...models.models import (
    Attendance,
    MakeupEvidence,
    MakeupRequest,
    StudentFaceProfile,
    SystemConfig,
)

MAX_BULK_IMPORT_BYTES = 10 * 1024 * 1024  # 10 MB for Excel/CSV
MAX_BULK_IMPORT_ROWS = 2000
MAX_BULK_IMPORT_ITER_ROWS = 5000
MAX_XLSX_ENTRIES = 50
MAX_XLSX_UNCOMPRESSED_BYTES = 25 * 1024 * 1024
MAX_XLSX_COMPRESSION_RATIO = 50
MAX_BULK_ZIP_BYTES = 500 * 1024 * 1024  # 500 MB for ZIP of face photos
MAX_BULK_ZIP_UNCOMPRESSED_BYTES = 1024 * 1024 * 1024  # 1 GB uncompressed safety guard
MAX_BULK_FACE_FILES = 2000
COHORT_PREFIX_RE = re.compile(r"^[A-Z]{2}\d{2}")


_SAFE_TEMP_PW_ALPHABET = string.ascii_letters + string.digits


def generate_safe_temp_password(length: int = 12) -> str:
    """Generates a cryptographically random alphanumeric password safe for Excel/CSV export (no leading formula chars)."""
    return "".join(secrets.choice(_SAFE_TEMP_PW_ALPHABET) for _ in range(length))


def resolve_default_password(role: str, student_code: Optional[str], username: str) -> str:
    """SEC-01: students -> student_code (>= 6 chars & <= 72 UTF-8 bytes), else random; admin/btc -> random."""
    if role == "student":
        candidate = (student_code or username or "").strip().upper()
        if len(candidate) >= 6 and len(candidate.encode("utf-8")) <= 72:
            return candidate
        return generate_safe_temp_password(12)
    return generate_safe_temp_password(12)


def collect_user_files_for_cleanup(
    db: Session,
    user_id: str,
    face_profile: Optional[StudentFaceProfile] = None,
) -> List[str]:
    """Captures all physical disk files owned by a user prior to cascade deletion."""
    files_to_cleanup: List[str] = []
    if face_profile and face_profile.image_url:
        files_to_cleanup.append(face_profile.image_url)
    for att_url, f2_url in (
        db.query(Attendance.captured_image_url, Attendance.frame2_image_url)
        .filter(Attendance.user_id == user_id)
        .all()
    ):
        if att_url:
            files_to_cleanup.append(att_url)
        if f2_url:
            files_to_cleanup.append(f2_url)
    for (evd_url,) in (
        db.query(MakeupEvidence.image_url)
        .join(MakeupRequest, MakeupEvidence.makeup_request_id == MakeupRequest.id)
        .filter(MakeupRequest.user_id == user_id)
        .all()
    ):
        files_to_cleanup.append(evd_url)
    return files_to_cleanup


def clear_user_reviewer_refs(db: Session, user_id: str) -> None:
    """Nulls out nullable reviewer/updater foreign-key references before deleting a User."""
    db.query(Attendance).filter(Attendance.reviewer_id == user_id).update(
        {Attendance.reviewer_id: None}, synchronize_session=False
    )
    db.query(MakeupRequest).filter(MakeupRequest.reviewer_id == user_id).update(
        {MakeupRequest.reviewer_id: None}, synchronize_session=False
    )
    db.query(StudentFaceProfile).filter(StudentFaceProfile.updated_by == user_id).update(
        {StudentFaceProfile.updated_by: None}, synchronize_session=False
    )


def upsert_system_config_key(db: Session, key: str, value: str, actor_id: str, now) -> None:
    """Inserts or updates a single key in `system_configs`."""
    cfg = db.query(SystemConfig).filter(SystemConfig.config_key == key).first()
    if cfg:
        cfg.config_value = value
        cfg.updated_by = actor_id
        cfg.updated_at = now
    else:
        db.add(
            SystemConfig(
                config_key=key,
                config_value=value,
                updated_by=actor_id,
                updated_at=now,
            )
        )
