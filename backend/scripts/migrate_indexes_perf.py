"""
KMA Hub — Non-Destructive Performance Composite Index Migration
Adds missing MySQL composite indexes on attendances, event_registrations, login_history, and audit_logs.
"""

import os
import sys

BACKEND_DIR = os.path.realpath(os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, BACKEND_DIR)

from sqlalchemy import text
from app.core.database import engine


def _index_exists(conn, table: str, index_name: str) -> bool:
    row = conn.execute(
        text(
            "SELECT COUNT(*) FROM information_schema.STATISTICS "
            "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :t AND INDEX_NAME = :idx"
        ),
        {"t": table, "idx": index_name},
    ).scalar()
    return bool(row)


def run_migration() -> None:
    indexes = [
        (
            "attendances",
            "idx_att_event_user_phase_status",
            "CREATE INDEX `idx_att_event_user_phase_status` ON `attendances` (`event_id`, `user_id`, `check_type`, `validation_status`)",
        ),
        (
            "attendances",
            "idx_att_event_valid_phase",
            "CREATE INDEX `idx_att_event_valid_phase` ON `attendances` (`event_id`, `is_valid`, `check_type`, `user_id`)",
        ),
        (
            "event_registrations",
            "idx_reg_event_status",
            "CREATE INDEX `idx_reg_event_status` ON `event_registrations` (`event_id`, `status`)",
        ),
        (
            "event_registrations",
            "idx_reg_user_event_status",
            "CREATE INDEX `idx_reg_user_event_status` ON `event_registrations` (`user_id`, `event_id`, `status`)",
        ),
        (
            "login_history",
            "idx_login_user_time",
            "CREATE INDEX `idx_login_user_time` ON `login_history` (`user_id`, `logged_in_at`)",
        ),
        (
            "login_history",
            "idx_login_time",
            "CREATE INDEX `idx_login_time` ON `login_history` (`logged_in_at`)",
        ),
        (
            "audit_logs",
            "idx_audit_time",
            "CREATE INDEX `idx_audit_time` ON `audit_logs` (`created_at`)",
        ),
        (
            "student_face_profiles",
            "idx_face_profiles_image_url",
            "CREATE INDEX `idx_face_profiles_image_url` ON `student_face_profiles` (`image_url`)",
        ),
        (
            "attendances",
            "idx_attendance_captured_img",
            "CREATE INDEX `idx_attendance_captured_img` ON `attendances` (`captured_image_url`)",
        ),
        (
            "attendances",
            "idx_attendance_frame2_img",
            "CREATE INDEX `idx_attendance_frame2_img` ON `attendances` (`frame2_image_url`)",
        ),
        (
            "makeup_evidences",
            "idx_makeup_evidences_image_url",
            "CREATE INDEX `idx_makeup_evidences_image_url` ON `makeup_evidences` (`image_url`)",
        ),
    ]

    with engine.begin() as conn:
        for table, idx_name, ddl in indexes:
            if not _index_exists(conn, table, idx_name):
                conn.execute(text(ddl))
                print(f"[MIGRATED] {table}.{idx_name} created")
            else:
                print(f"[OK] {table}.{idx_name} already exists")


if __name__ == "__main__":
    run_migration()
