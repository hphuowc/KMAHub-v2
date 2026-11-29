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

        user_count = conn.execute(text("SELECT COUNT(*) FROM `users`")).scalar()
        print(f"[VERIFY] Existing users preserved: {user_count}")


if __name__ == "__main__":
    run_migration()
