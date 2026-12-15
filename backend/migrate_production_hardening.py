"""
KMA Hub — Idempotent Production Hardening MySQL Migration (OPS-06b & OPS-07)
File: backend/migrate_production_hardening.py

Safely adds:
  - `notifications.event_id` nullable column + index + FK (ON DELETE SET NULL)
  - `makeup_requests(event_id, user_id, status)` composite index
  - `makeup_requests(event_id, status)` composite index
  - `notifications(user_id, created_at)` composite index
  - `notifications(target_role, created_at)` composite index
  - `attendance_challenges(expires_at)` index

Non-destructive and safe to run multiple times against a live MySQL database.
"""

import os
import sys

BACKEND_DIR = os.path.realpath(os.path.dirname(__file__))
if BACKEND_DIR not in sys.path:
    sys.path.insert(0, BACKEND_DIR)

from sqlalchemy import text
from app.core.database import engine


def _column_exists(conn, table: str, col: str) -> bool:
    row = conn.execute(
        text(
            "SELECT COUNT(*) FROM information_schema.COLUMNS "
            "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :t AND COLUMN_NAME = :c"
        ),
        {"t": table, "c": col},
    ).scalar()
    return bool(row)


def _index_exists(conn, table: str, index_name: str) -> bool:
    row = conn.execute(
        text(
            "SELECT COUNT(*) FROM information_schema.STATISTICS "
            "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :t AND INDEX_NAME = :idx"
        ),
        {"t": table, "idx": index_name},
    ).scalar()
    return bool(row)


def _fk_exists(conn, table: str, constraint_name: str) -> bool:
    row = conn.execute(
        text(
            "SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS "
            "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :t "
            "AND CONSTRAINT_NAME = :c AND CONSTRAINT_TYPE = 'FOREIGN KEY'"
        ),
        {"t": table, "c": constraint_name},
    ).scalar()
    return bool(row)


def run_migration() -> None:
    with engine.begin() as conn:
        # 1. OPS-07: notifications.event_id column + index + FK
        if not _column_exists(conn, "notifications", "event_id"):
            conn.execute(
                text(
                    "ALTER TABLE `notifications` "
                    "ADD COLUMN `event_id` VARCHAR(50) DEFAULT NULL "
                    "COMMENT 'Mã sự kiện liên quan (nếu có, SET NULL khi xóa SK)' AFTER `user_id`"
                )
            )
            print("[MIGRATED] notifications.event_id column added")
        else:
            print("[OK] notifications.event_id column already exists")

        if not _index_exists(conn, "notifications", "idx_notif_event_id"):
            conn.execute(
                text("ALTER TABLE `notifications` ADD INDEX `idx_notif_event_id` (`event_id`)")
            )
            print("[MIGRATED] notifications.idx_notif_event_id added")
        else:
            print("[OK] notifications.idx_notif_event_id already exists")

        if not _fk_exists(conn, "notifications", "fk_notif_event"):
            conn.execute(
                text(
                    "ALTER TABLE `notifications` "
                    "ADD CONSTRAINT `fk_notif_event` FOREIGN KEY (`event_id`) "
                    "REFERENCES `events` (`id`) ON DELETE SET NULL"
                )
            )
            print("[MIGRATED] notifications.fk_notif_event foreign key added")
        else:
            print("[OK] notifications.fk_notif_event foreign key already exists")

        # 2. OPS-06b: Composite & expiry indexes
        index_specs = [
            (
                "makeup_requests",
                "idx_makeup_event_user_status",
                "(`event_id`, `user_id`, `status`)",
            ),
            (
                "makeup_requests",
                "idx_makeup_event_status",
                "(`event_id`, `status`)",
            ),
            (
                "notifications",
                "idx_notif_user_created",
                "(`user_id`, `created_at`)",
            ),
            (
                "notifications",
                "idx_notif_role_created",
                "(`target_role`, `created_at`)",
            ),
            (
                "attendance_challenges",
                "idx_challenge_expires_at",
                "(`expires_at`)",
            ),
        ]
        for table, idx_name, cols in index_specs:
            if not _index_exists(conn, table, idx_name):
                conn.execute(
                    text(f"ALTER TABLE `{table}` ADD INDEX `{idx_name}` {cols}")
                )
                print(f"[MIGRATED] {table}.{idx_name} added")
            else:
                print(f"[OK] {table}.{idx_name} already exists")


if __name__ == "__main__":
    run_migration()
    print("[DONE] Production hardening migration completed.")
