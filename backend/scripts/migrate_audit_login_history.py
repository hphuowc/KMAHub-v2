"""
KMA Hub — Non-Destructive Live MySQL Migration for Login History Table
Preserves all existing users, events, attendance logs, and configs.
"""

import os
import sys

BACKEND_DIR = os.path.realpath(os.path.join(os.path.dirname(__file__), ".."))
sys.path.insert(0, BACKEND_DIR)

from sqlalchemy import text
from app.core.database import engine


def _table_exists(conn, table: str) -> bool:
    row = conn.execute(
        text(
            "SELECT COUNT(*) FROM information_schema.TABLES "
            "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :t"
        ),
        {"t": table},
    ).scalar()
    return bool(row)


def _column_info(conn, table: str, column: str):
    return conn.execute(
        text(
            "SELECT CHARACTER_MAXIMUM_LENGTH FROM information_schema.COLUMNS "
            "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :t AND COLUMN_NAME = :c"
        ),
        {"t": table, "c": column},
    ).fetchone()


def _index_exists(conn, table: str, index_name: str) -> bool:
    row = conn.execute(
        text(
            "SELECT COUNT(*) FROM information_schema.STATISTICS "
            "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :t AND INDEX_NAME = :idx"
        ),
        {"t": table, "idx": index_name},
    ).scalar()
    return bool(row)


def _fk_exists(conn, table: str, fk_name: str) -> bool:
    row = conn.execute(
        text(
            "SELECT COUNT(*) FROM information_schema.TABLE_CONSTRAINTS "
            "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :t "
            "AND CONSTRAINT_NAME = :fk AND CONSTRAINT_TYPE = 'FOREIGN KEY'"
        ),
        {"t": table, "fk": fk_name},
    ).scalar()
    return bool(row)


def run_migration() -> None:
    with engine.begin() as conn:
        if not _table_exists(conn, "login_history"):
            conn.execute(
                text(
                    """
                    CREATE TABLE `login_history` (
                      `id` INT AUTO_INCREMENT PRIMARY KEY,
                      `user_id` VARCHAR(36) DEFAULT NULL COMMENT 'ID tài khoản (NULL nếu sai username không tồn tại)',
                      `username_attempted` VARCHAR(100) NOT NULL COMMENT 'MSSV / username / email nhập khi đăng nhập',
                      `actor_role` ENUM('student', 'btc', 'admin', 'unknown') NOT NULL DEFAULT 'unknown',
                      `ip_address` VARCHAR(64) NOT NULL COMMENT 'Địa chỉ IP phiên đăng nhập',
                      `user_agent` VARCHAR(300) DEFAULT NULL COMMENT 'Chuỗi User-Agent trình duyệt',
                      `device_label` VARCHAR(120) DEFAULT NULL COMMENT 'Trình duyệt & Hệ điều hành tóm tắt',
                      `status` ENUM('SUCCESS', 'FAILED', 'LOCKED') NOT NULL DEFAULT 'SUCCESS',
                      `detail` VARCHAR(255) DEFAULT NULL COMMENT 'Ghi chú kết quả đăng nhập',
                      `logged_in_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                      CONSTRAINT `fk_login_history_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
                      INDEX `idx_login_user_time` (`user_id`, `logged_in_at`),
                      INDEX `idx_login_time_status` (`logged_in_at`, `status`)
                    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
                    COMMENT='Lịch sử phiên đăng nhập người dùng'
                    """
                )
            )
            print("[MIGRATED] Table `login_history` created")
        else:
            print("[SKIP] Table `login_history` already exists")

        # Idempotent migration for audit_logs.event_id VARCHAR(50) + index + FK
        if _table_exists(conn, "audit_logs"):
            col_row = _column_info(conn, "audit_logs", "event_id")
            if col_row is None:
                conn.execute(
                    text(
                        "ALTER TABLE `audit_logs` "
                        "ADD COLUMN `event_id` VARCHAR(50) DEFAULT NULL "
                        "COMMENT 'Mã sự kiện liên quan (SET NULL nếu sự kiện bị xóa)' "
                        "AFTER `actor_role`"
                    )
                )
                print("[MIGRATED] Column `audit_logs.event_id` VARCHAR(50) added")
            elif col_row[0] != 50:
                if _fk_exists(conn, "audit_logs", "fk_audit_logs_event"):
                    conn.execute(text("ALTER TABLE `audit_logs` DROP FOREIGN KEY `fk_audit_logs_event`"))
                conn.execute(
                    text(
                        "ALTER TABLE `audit_logs` "
                        "MODIFY COLUMN `event_id` VARCHAR(50) DEFAULT NULL "
                        "COMMENT 'Mã sự kiện liên quan (SET NULL nếu sự kiện bị xóa)'"
                    )
                )
                print(f"[MIGRATED] Column `audit_logs.event_id` aligned VARCHAR({col_row[0]}) -> VARCHAR(50)")
            else:
                print("[SKIP] Column `audit_logs.event_id` VARCHAR(50) already aligned")

            if not _index_exists(conn, "audit_logs", "idx_audit_event_id"):
                conn.execute(text("CREATE INDEX `idx_audit_event_id` ON `audit_logs` (`event_id`)"))
                print("[MIGRATED] Index `audit_logs.idx_audit_event_id` created")
            else:
                print("[SKIP] Index `audit_logs.idx_audit_event_id` already exists")

            if not _fk_exists(conn, "audit_logs", "fk_audit_logs_event"):
                conn.execute(
                    text(
                        "ALTER TABLE `audit_logs` "
                        "ADD CONSTRAINT `fk_audit_logs_event` "
                        "FOREIGN KEY (`event_id`) REFERENCES `events` (`id`) ON DELETE SET NULL"
                    )
                )
                print("[MIGRATED] FK `audit_logs.fk_audit_logs_event` created")
            else:
                print("[SKIP] FK `audit_logs.fk_audit_logs_event` already exists")

        # Idempotent migration for notification_reads.is_deleted (per-user broadcast deletion)
        if _table_exists(conn, "notification_reads"):
            if _column_info(conn, "notification_reads", "is_deleted") is None:
                conn.execute(
                    text(
                        "ALTER TABLE `notification_reads` "
                        "ADD COLUMN `is_deleted` TINYINT(1) NOT NULL DEFAULT 0 "
                        "COMMENT '0: Hiển thị, 1: Người dùng đã xóa khỏi hộp thông báo cá nhân' "
                        "AFTER `read_at`"
                    )
                )
                print("[MIGRATED] Column `notification_reads.is_deleted` added")
            else:
                print("[SKIP] Column `notification_reads.is_deleted` already exists")

        user_count = conn.execute(text("SELECT COUNT(*) FROM `users`")).scalar()
        print(f"[VERIFY] Existing users preserved: {user_count}")


if __name__ == "__main__":
    run_migration()
