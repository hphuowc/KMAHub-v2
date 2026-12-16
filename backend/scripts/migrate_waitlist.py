"""
KMA Hub — Idempotent MySQL Migration: Event Registration Waitlist
Adds `'waitlisted'` to `event_registrations.status`, `waitlisted_at DATETIME NULL`,
and composite FIFO index `idx_reg_event_waitlist`.
Usage:
    python scripts/migrate_waitlist.py
"""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from sqlalchemy import text
from app.core.database import engine


def run_migration() -> None:
    with engine.begin() as conn:
        db_name = conn.execute(text("SELECT DATABASE()")).scalar()
        print(f"[migrate_waitlist] Target database: {db_name}")

        status_col = conn.execute(
            text(
                """
                SELECT COLUMN_TYPE
                FROM information_schema.COLUMNS
                WHERE TABLE_SCHEMA = :db
                  AND TABLE_NAME = 'event_registrations'
                  AND COLUMN_NAME = 'status'
                """
            ),
            {"db": db_name},
        ).scalar()
        if status_col and "waitlisted" not in str(status_col).lower():
            print("[migrate_waitlist] Extending event_registrations.status ENUM with 'waitlisted'...")
            conn.execute(
                text(
                    """
                    ALTER TABLE event_registrations
                    MODIFY COLUMN status ENUM('registered', 'waitlisted', 'cancelled')
                    NOT NULL DEFAULT 'registered'
                    """
                )
            )
        else:
            print("[migrate_waitlist] event_registrations.status already supports 'waitlisted'.")

        has_waitlisted_at = conn.execute(
            text(
                """
                SELECT COUNT(*)
                FROM information_schema.COLUMNS
                WHERE TABLE_SCHEMA = :db
                  AND TABLE_NAME = 'event_registrations'
                  AND COLUMN_NAME = 'waitlisted_at'
                """
            ),
            {"db": db_name},
        ).scalar()
        if not has_waitlisted_at:
            print("[migrate_waitlist] Adding event_registrations.waitlisted_at column...")
            conn.execute(
                text(
                    """
                    ALTER TABLE event_registrations
                    ADD COLUMN waitlisted_at DATETIME DEFAULT NULL AFTER registered_at
                    """
                )
            )
        else:
            print("[migrate_waitlist] event_registrations.waitlisted_at already exists.")

        has_idx = conn.execute(
            text(
                """
                SELECT COUNT(*)
                FROM information_schema.STATISTICS
                WHERE TABLE_SCHEMA = :db
                  AND TABLE_NAME = 'event_registrations'
                  AND INDEX_NAME = 'idx_reg_event_waitlist'
                """
            ),
            {"db": db_name},
        ).scalar()
        if not has_idx:
            print("[migrate_waitlist] Creating idx_reg_event_waitlist...")
            conn.execute(
                text(
                    """
                    CREATE INDEX idx_reg_event_waitlist
                    ON event_registrations (event_id, status, waitlisted_at, id)
                    """
                )
            )
        else:
            print("[migrate_waitlist] idx_reg_event_waitlist already exists.")

    print("[migrate_waitlist] Migration completed successfully.")


if __name__ == "__main__":
    run_migration()
