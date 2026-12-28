"""
KMA Hub — Safe Stale Data & Orphaned Upload Cleanup Utility
File: backend/scripts/cleanup_stale_data.py

Usage:
    python scripts/cleanup_stale_data.py            # dry-run (default, makes no changes)
    python scripts/cleanup_stale_data.py --dry-run  # explicit dry-run
    python scripts/cleanup_stale_data.py --execute  # actually deletes stale DB rows & orphaned files
"""

import argparse
from datetime import datetime, timedelta, timezone
import os
import re
import sys
import time
from typing import Dict, Iterable, List, Set

BACKEND_DIR = os.path.realpath(os.path.join(os.path.dirname(__file__), ".."))
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

from app.core.database import SessionLocal  # noqa: E402
from app.core.time_utils import vn_now  # noqa: E402
from app.models.models import (  # noqa: E402
    Attendance,
    AttendanceChallenge,
    Event,
    LoginHistory,
    MakeupEvidence,
    Notification,
    NotificationRead,
    RefreshToken,
    RevokedToken,
    StudentFaceProfile,
    SystemConfig,
    User,
)
from app.services.uploads import THUMBS_ROOT, UPLOAD_ROOT, delete_uploaded_file  # noqa: E402


CHALLENGE_RETENTION_DAYS = 7
NOTIFICATION_RETENTION_DAYS = 90
REFRESH_TOKEN_RETENTION_DAYS = 7
FAILED_ANON_LOGIN_RETENTION_DAYS = 30
LOGIN_HISTORY_RETENTION_DAYS = 180
ORPHAN_FILE_MIN_AGE_HOURS = 24
ORPHAN_BANNER_MIN_AGE_HOURS = ORPHAN_FILE_MIN_AGE_HOURS
DELETE_BATCH_SIZE = 1000

_THUMB_NAME_RE = re.compile(r"^(faces|evidences|attendance|banners)_(\d+)_([0-9a-f]{32})\.jpg$")


def _iter_chunks(items: List[int], chunk_size: int = DELETE_BATCH_SIZE) -> Iterable[List[int]]:
    for idx in range(0, len(items), chunk_size):
        yield items[idx : idx + chunk_size]


def _extract_filename(url: str, expected_subdir: str) -> str:
    cleaned = (url or "").strip().split("?", 1)[0].replace("\\", "/")
    for prefix in (f"/uploads/{expected_subdir}/", f"/api/media/{expected_subdir}/"):
        if cleaned.startswith(prefix):
            return os.path.basename(cleaned[len(prefix):])
    return ""


def _find_orphaned_subdir_urls(
    subdir: str,
    url_prefix: str,
    referenced_filenames: Set[str],
    min_age_hours: int = ORPHAN_FILE_MIN_AGE_HOURS,
) -> List[str]:
    target_dir = os.path.realpath(os.path.join(UPLOAD_ROOT, subdir))
    if not os.path.isdir(target_dir):
        return []

    cutoff_ts = time.time() - (min_age_hours * 3600)
    orphans: List[str] = []
    for entry in sorted(os.listdir(target_dir)):
        if entry.startswith("."):
            continue
        full_path = os.path.realpath(os.path.join(target_dir, entry))
        if not full_path.startswith(target_dir + os.sep) or not os.path.isfile(full_path):
            continue
        try:
            mtime = os.path.getmtime(full_path)
        except OSError:
            continue
        if mtime >= cutoff_ts:
            continue
        if entry not in referenced_filenames:
            orphans.append(f"{url_prefix}/{subdir}/{entry}")
    return orphans


def find_orphaned_banners(db, min_age_hours: int = ORPHAN_BANNER_MIN_AGE_HOURS) -> List[str]:
    """Finds files in backend/uploads/banners/ older than `min_age_hours` not referenced in DB."""
    referenced_names: Set[str] = set()
    for (url,) in db.query(Event.banner_url).filter(Event.banner_url.isnot(None)).all():
        fname = _extract_filename(url, "banners")
        if fname:
            referenced_names.add(fname)
    home_row = (
        db.query(SystemConfig.config_value)
        .filter(SystemConfig.config_key == "home_banner_url")
        .first()
    )
    if home_row and home_row[0]:
        fname = _extract_filename(home_row[0], "banners")
        if fname:
            referenced_names.add(fname)
    return _find_orphaned_subdir_urls("banners", "/uploads", referenced_names, min_age_hours=min_age_hours)


def find_orphaned_protected_uploads(db, min_age_hours: int = ORPHAN_FILE_MIN_AGE_HOURS) -> Dict[str, List[str]]:
    """Finds >`min_age_hours` unreferenced files in uploads/faces/, uploads/evidences/, and uploads/attendance/."""
    face_refs: Set[str] = set()
    for (url,) in db.query(StudentFaceProfile.image_url).filter(StudentFaceProfile.image_url.isnot(None)).all():
        fname = _extract_filename(url, "faces")
        if fname:
            face_refs.add(fname)
    for (url,) in db.query(User.avatar_url).filter(User.avatar_url.isnot(None)).all():
        fname = _extract_filename(url, "faces")
        if fname:
            face_refs.add(fname)

    evidence_refs: Set[str] = set()
    for (url,) in db.query(MakeupEvidence.image_url).filter(MakeupEvidence.image_url.isnot(None)).all():
        fname = _extract_filename(url, "evidences")
        if fname:
            evidence_refs.add(fname)

    attendance_refs: Set[str] = set()
    for cap_url, f2_url in db.query(Attendance.captured_image_url, Attendance.frame2_image_url).all():
        if cap_url:
            fname = _extract_filename(cap_url, "attendance")
            if fname:
                attendance_refs.add(fname)
        if f2_url:
            fname = _extract_filename(f2_url, "attendance")
            if fname:
                attendance_refs.add(fname)

    return {
        "faces": _find_orphaned_subdir_urls("faces", "/api/media", face_refs, min_age_hours=min_age_hours),
        "evidences": _find_orphaned_subdir_urls("evidences", "/api/media", evidence_refs, min_age_hours=min_age_hours),
        "attendance": _find_orphaned_subdir_urls("attendance", "/api/media", attendance_refs, min_age_hours=min_age_hours),
    }


def find_stale_thumbnails(
    pending_orphan_urls: Iterable[str],
    min_age_hours: int = ORPHAN_FILE_MIN_AGE_HOURS,
) -> List[str]:
    """Finds stale >`min_age_hours` files in uploads/.thumbs/ whose source image is missing or orphaned."""
    thumbs_dir = os.path.realpath(THUMBS_ROOT)
    if not os.path.isdir(thumbs_dir):
        return []

    orphan_stems: Set[tuple[str, str]] = set()
    for url in pending_orphan_urls:
        cleaned = (url or "").strip().replace("\\", "/")
        parts = [p for p in cleaned.split("/") if p]
        if len(parts) >= 2:
            subdir = parts[-2]
            stem = os.path.splitext(parts[-1])[0]
            orphan_stems.add((subdir, stem))

    cutoff_ts = time.time() - (min_age_hours * 3600)
    stale_paths: List[str] = []
    for entry in sorted(os.listdir(thumbs_dir)):
        full_path = os.path.realpath(os.path.join(thumbs_dir, entry))
        if not full_path.startswith(thumbs_dir + os.sep) or not os.path.isfile(full_path):
            continue
        try:
            mtime = os.path.getmtime(full_path)
        except OSError:
            continue
        if mtime >= cutoff_ts:
            continue

        if entry.endswith(".tmp"):
            stale_paths.append(full_path)
            continue

        match = _THUMB_NAME_RE.match(entry)
        if not match:
            stale_paths.append(full_path)
            continue

        category, _, stem = match.groups()
        if (category, stem) in orphan_stems:
            stale_paths.append(full_path)
            continue

        src_dir = os.path.realpath(os.path.join(UPLOAD_ROOT, category))
        has_source = any(
            os.path.isfile(os.path.join(src_dir, f"{stem}.{ext}"))
            for ext in ("jpg", "png", "webp")
        )
        if not has_source:
            stale_paths.append(full_path)

    return stale_paths


def run_cleanup(execute: bool = False) -> None:
    now = vn_now()
    now_utc = datetime.now(timezone.utc).replace(tzinfo=None)
    challenge_cutoff = now - timedelta(days=CHALLENGE_RETENTION_DAYS)
    notif_cutoff = now - timedelta(days=NOTIFICATION_RETENTION_DAYS)

    mode_label = "EXECUTE" if execute else "DRY-RUN"
    print(f"=== KMA Hub Stale Data Cleanup [{mode_label}] ===")
    print(f"Reference time (VN): {now.isoformat()}")

    db = SessionLocal()
    try:
        # 1. Expired attendance challenges (> 7 days)
        challenge_query = db.query(AttendanceChallenge).filter(
            AttendanceChallenge.expires_at < challenge_cutoff
        )
        stale_challenges_count = challenge_query.count()

        # 2. Expired revoked JWT tokens (expires_at < now_utc)
        revoked_query = db.query(RevokedToken).filter(RevokedToken.expires_at < now_utc)
        expired_revoked_count = revoked_query.count()

        # 3. Old notifications (> 90 days) + NotificationRead cascade (chunked by 1,000 IDs)
        old_notif_ids = [
            row[0]
            for row in db.query(Notification.id)
            .filter(Notification.created_at < notif_cutoff)
            .all()
        ]
        old_notif_reads_count = 0
        for batch_ids in _iter_chunks(old_notif_ids, DELETE_BATCH_SIZE):
            old_notif_reads_count += (
                db.query(NotificationRead)
                .filter(NotificationRead.notification_id.in_(batch_ids))
                .count()
            )

        # 3b. Expired or old revoked refresh tokens (AUTH-03)
        refresh_revoked_cutoff = now_utc - timedelta(days=REFRESH_TOKEN_RETENTION_DAYS)
        stale_refresh_ids = [
            row[0]
            for row in db.query(RefreshToken.id)
            .filter(
                (RefreshToken.expires_at < now_utc)
                | (
                    RefreshToken.revoked_at.isnot(None)
                    & (RefreshToken.revoked_at < refresh_revoked_cutoff)
                )
            )
            .all()
        ]

        # 3c. Aged login history (unauthenticated failed attempts > 30d; general > 180d)
        anon_login_cutoff = now - timedelta(days=FAILED_ANON_LOGIN_RETENTION_DAYS)
        general_login_cutoff = now - timedelta(days=LOGIN_HISTORY_RETENTION_DAYS)
        stale_login_ids = [
            row[0]
            for row in db.query(LoginHistory.id)
            .filter(
                (LoginHistory.logged_in_at < general_login_cutoff)
                | (
                    LoginHistory.user_id.is_(None)
                    & (LoginHistory.logged_in_at < anon_login_cutoff)
                )
            )
            .all()
        ]

        # 4. Orphaned upload files older than 24 hours
        orphan_banner_urls = find_orphaned_banners(db, min_age_hours=ORPHAN_FILE_MIN_AGE_HOURS)
        orphan_protected = find_orphaned_protected_uploads(db, min_age_hours=ORPHAN_FILE_MIN_AGE_HOURS)
        all_orphan_urls = (
            orphan_banner_urls
            + orphan_protected["faces"]
            + orphan_protected["evidences"]
            + orphan_protected["attendance"]
        )
        stale_thumb_paths = find_stale_thumbnails(all_orphan_urls, min_age_hours=ORPHAN_FILE_MIN_AGE_HOURS)

        print(f"- Stale attendance_challenges (expired > {CHALLENGE_RETENTION_DAYS}d): {stale_challenges_count}")
        print(f"- Expired revoked_tokens (expires_at < now_utc): {expired_revoked_count}")
        print(f"- Stale refresh_tokens (expired or revoked > {REFRESH_TOKEN_RETENTION_DAYS}d): {len(stale_refresh_ids)}")
        print(f"- Aged login_history (anon>{FAILED_ANON_LOGIN_RETENTION_DAYS}d / all>{LOGIN_HISTORY_RETENTION_DAYS}d): {len(stale_login_ids)}")
        print(f"- Old notifications (> {NOTIFICATION_RETENTION_DAYS}d): {len(old_notif_ids)} (reads: {old_notif_reads_count})")
        print(f"- Orphaned banners (> {ORPHAN_FILE_MIN_AGE_HOURS}h, unreferenced): {len(orphan_banner_urls)}")
        print(f"- Orphaned faces (> {ORPHAN_FILE_MIN_AGE_HOURS}h, unreferenced): {len(orphan_protected['faces'])}")
        print(f"- Orphaned evidences (> {ORPHAN_FILE_MIN_AGE_HOURS}h, unreferenced): {len(orphan_protected['evidences'])}")
        print(f"- Orphaned attendance (> {ORPHAN_FILE_MIN_AGE_HOURS}h, unreferenced): {len(orphan_protected['attendance'])}")
        print(f"- Stale cached thumbnails (> {ORPHAN_FILE_MIN_AGE_HOURS}h): {len(stale_thumb_paths)}")
        for url in all_orphan_urls:
            print(f"    * {url}")

        if not execute:
            print("\nDry-run complete. No rows or files were deleted. Pass --execute to apply.")
            return

        if stale_challenges_count > 0:
            challenge_nonces = [r[0] for r in challenge_query.with_entities(AttendanceChallenge.nonce).all()]
            for batch_nonces in _iter_chunks(challenge_nonces, DELETE_BATCH_SIZE):
                db.query(AttendanceChallenge).filter(
                    AttendanceChallenge.nonce.in_(batch_nonces)
                ).delete(synchronize_session=False)

        if expired_revoked_count > 0:
            revoked_jtis = [r[0] for r in revoked_query.with_entities(RevokedToken.jti).all()]
            for batch_jtis in _iter_chunks(revoked_jtis, DELETE_BATCH_SIZE):
                db.query(RevokedToken).filter(
                    RevokedToken.jti.in_(batch_jtis)
                ).delete(synchronize_session=False)

        for batch_ids in _iter_chunks(stale_refresh_ids, DELETE_BATCH_SIZE):
            db.query(RefreshToken).filter(
                RefreshToken.id.in_(batch_ids)
            ).delete(synchronize_session=False)

        for batch_ids in _iter_chunks(stale_login_ids, DELETE_BATCH_SIZE):
            db.query(LoginHistory).filter(
                LoginHistory.id.in_(batch_ids)
            ).delete(synchronize_session=False)

        for batch_ids in _iter_chunks(old_notif_ids, DELETE_BATCH_SIZE):
            db.query(NotificationRead).filter(
                NotificationRead.notification_id.in_(batch_ids)
            ).delete(synchronize_session=False)
            db.query(Notification).filter(
                Notification.id.in_(batch_ids)
            ).delete(synchronize_session=False)

        db.commit()

        deleted_files = 0
        for url in all_orphan_urls:
            delete_uploaded_file(url)
            deleted_files += 1

        deleted_thumbs = 0
        thumbs_dir = os.path.realpath(THUMBS_ROOT)
        for t_path in stale_thumb_paths:
            if t_path.startswith(thumbs_dir + os.sep) and os.path.isfile(t_path):
                try:
                    os.remove(t_path)
                    deleted_thumbs += 1
                except OSError:
                    pass

        print(
            f"\nCleanup executed successfully: "
            f"challenges={stale_challenges_count}, revoked_tokens={expired_revoked_count}, "
            f"refresh_tokens={len(stale_refresh_ids)}, login_history={len(stale_login_ids)}, "
            f"notifications={len(old_notif_ids)}, notification_reads={old_notif_reads_count}, "
            f"orphan_files={deleted_files}, stale_thumbs={deleted_thumbs}."
        )
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Safely prune expired KMA Hub challenges, revoked tokens, old notifications, and orphaned uploads."
    )
    mode_group = parser.add_mutually_exclusive_group()
    mode_group.add_argument(
        "--dry-run",
        action="store_true",
        default=True,
        help="Report stale items without deleting anything (default).",
    )
    mode_group.add_argument(
        "--execute",
        action="store_true",
        default=False,
        help="Perform actual deletion of stale DB rows and orphaned upload files.",
    )
    args = parser.parse_args()
    run_cleanup(execute=bool(args.execute))


if __name__ == "__main__":
    main()
