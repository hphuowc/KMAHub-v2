"""
KMA Hub — Safe Stale Data & Orphaned Banner Cleanup Utility
File: backend/scripts/cleanup_stale_data.py

Usage:
    python scripts/cleanup_stale_data.py            # dry-run (default, makes no changes)
    python scripts/cleanup_stale_data.py --dry-run  # explicit dry-run
    python scripts/cleanup_stale_data.py --execute  # actually deletes stale DB rows & orphaned banners
"""

import argparse
from datetime import timedelta
import os
import sys
import time
from typing import List

BACKEND_DIR = os.path.realpath(os.path.join(os.path.dirname(__file__), ".."))
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

from app.core.database import SessionLocal  # noqa: E402
from app.core.time_utils import vn_now  # noqa: E402
from app.models.models import (  # noqa: E402
    AttendanceChallenge,
    Event,
    Notification,
    NotificationRead,
    SystemConfig,
)
from app.services.uploads import UPLOAD_ROOT, delete_uploaded_file  # noqa: E402


CHALLENGE_RETENTION_DAYS = 7
NOTIFICATION_RETENTION_DAYS = 90
ORPHAN_BANNER_MIN_AGE_HOURS = 24


def find_orphaned_banners(db, min_age_hours: int = ORPHAN_BANNER_MIN_AGE_HOURS) -> List[str]:
    """Finds files in backend/uploads/banners/ older than `min_age_hours` not referenced in DB."""
    banners_dir = os.path.realpath(os.path.join(UPLOAD_ROOT, "banners"))
    if not os.path.isdir(banners_dir):
        return []

    referenced_urls = {
        (row[0] or "").strip()
        for row in db.query(Event.banner_url).filter(Event.banner_url.isnot(None)).all()
        if row[0]
    }
    home_row = (
        db.query(SystemConfig.config_value)
        .filter(SystemConfig.config_key == "home_banner_url")
        .first()
    )
    if home_row and home_row[0]:
        referenced_urls.add(home_row[0].strip())

    cutoff_ts = time.time() - (min_age_hours * 3600)
    orphans: List[str] = []
    for entry in sorted(os.listdir(banners_dir)):
        if entry.startswith("."):
            continue
        full_path = os.path.realpath(os.path.join(banners_dir, entry))
        if not full_path.startswith(banners_dir + os.sep) or not os.path.isfile(full_path):
            continue
        try:
            mtime = os.path.getmtime(full_path)
        except OSError:
            continue
        if mtime >= cutoff_ts:
            continue
        url = f"/uploads/banners/{entry}"
        if url not in referenced_urls:
            orphans.append(url)
    return orphans


def run_cleanup(execute: bool = False) -> None:
    now = vn_now()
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

        # 2. Old notifications (> 90 days) + NotificationRead cascade
        old_notif_ids = [
            row[0]
            for row in db.query(Notification.id)
            .filter(Notification.created_at < notif_cutoff)
            .all()
        ]
        old_notif_reads_count = (
            db.query(NotificationRead)
            .filter(NotificationRead.notification_id.in_(old_notif_ids))
            .count()
            if old_notif_ids
            else 0
        )

        # 3. Orphaned banner files older than 24 hours
        orphan_banner_urls = find_orphaned_banners(db, min_age_hours=ORPHAN_BANNER_MIN_AGE_HOURS)

        print(f"- Stale attendance_challenges (expired > {CHALLENGE_RETENTION_DAYS}d): {stale_challenges_count}")
        print(f"- Old notifications (> {NOTIFICATION_RETENTION_DAYS}d): {len(old_notif_ids)} (reads: {old_notif_reads_count})")
        print(f"- Orphaned banners (> {ORPHAN_BANNER_MIN_AGE_HOURS}h, unreferenced): {len(orphan_banner_urls)}")
        for url in orphan_banner_urls:
            print(f"    * {url}")

        if not execute:
            print("\nDry-run complete. No rows or files were deleted. Pass --execute to apply.")
            return

        if stale_challenges_count > 0:
            challenge_query.delete(synchronize_session=False)

        if old_notif_ids:
            db.query(NotificationRead).filter(
                NotificationRead.notification_id.in_(old_notif_ids)
            ).delete(synchronize_session=False)
            db.query(Notification).filter(
                Notification.id.in_(old_notif_ids)
            ).delete(synchronize_session=False)

        db.commit()

        deleted_banners = 0
        for url in orphan_banner_urls:
            delete_uploaded_file(url)
            deleted_banners += 1

        print(
            f"\nCleanup executed successfully: "
            f"challenges={stale_challenges_count}, notifications={len(old_notif_ids)}, "
            f"notification_reads={old_notif_reads_count}, banners={deleted_banners}."
        )
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Safely prune expired KMA Hub challenges, old notifications, and orphaned banners."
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
        help="Perform actual deletion of stale DB rows and orphaned banner files.",
    )
    args = parser.parse_args()
    run_cleanup(execute=bool(args.execute))


if __name__ == "__main__":
    main()
