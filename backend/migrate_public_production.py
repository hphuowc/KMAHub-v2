"""
KMA Hub — Idempotent Public Production MySQL Migration
File: backend/migrate_public_production.py

Safely ensures:
  - `refresh_tokens` table exists (HttpOnly rotating refresh cookie + reuse detection)
  - `makeup_evidences.image_phash` nullable VARCHAR(16) column + index `idx_makeup_evidences_phash`

Non-destructive and safe to run multiple times against a live MySQL database.
"""

import os
import sys

BACKEND_DIR = os.path.realpath(os.path.dirname(__file__))
if BACKEND_DIR not in sys.path:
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


def run_migration() -> None:
    with engine.begin() as conn:
        # 1. Create refresh_tokens table if missing
        if not _table_exists(conn, "refresh_tokens"):
            conn.execute(
                text(
                    """
                    CREATE TABLE `refresh_tokens` (
                      `id` BIGINT AUTO_INCREMENT PRIMARY KEY,
                      `user_id` VARCHAR(36) NOT NULL COMMENT 'Khóa ngoại người dùng (users.id)',
                      `token_hash` VARCHAR(64) NOT NULL UNIQUE COMMENT 'SHA-256 hex digest của refresh token',
                      `family_id` VARCHAR(36) NOT NULL COMMENT 'UUID định danh chuỗi xoay vòng phát hiện tái sử dụng',
                      `remember_me` TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1: Persistent 7 ngày, 0: Session cookie 12 giờ',
                      `expires_at` DATETIME NOT NULL COMMENT 'Thời điểm hết hạn (UTC naive)',
                      `revoked_at` DATETIME DEFAULT NULL COMMENT 'Thời điểm bị thu hồi (UTC naive)',
                      `replaced_by_id` BIGINT DEFAULT NULL COMMENT 'ID refresh token kế nhiệm sau khi xoay vòng',
                      `ip_address` VARCHAR(64) DEFAULT NULL COMMENT 'Địa chỉ IP cấp/xoay vòng token',
                      `user_agent` VARCHAR(255) DEFAULT NULL COMMENT 'User-Agent thiết bị',
                      `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'Thời điểm tạo (UTC naive)',

                      CONSTRAINT `fk_refresh_tokens_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
                      INDEX `idx_refresh_tokens_user_id` (`user_id`),
                      INDEX `idx_refresh_tokens_family_id` (`family_id`),
                      INDEX `idx_refresh_tokens_expires_at` (`expires_at`)
                    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci COMMENT='Refresh Token xoay vòng qua HttpOnly Cookie'
                    """
                )
            )
            print("[MIGRATED] refresh_tokens table created")
        else:
            print("[OK] refresh_tokens table already exists")

        # 2. Add makeup_evidences.image_phash column + index if missing
        if not _column_exists(conn, "makeup_evidences", "image_phash"):
            conn.execute(
                text(
                    "ALTER TABLE `makeup_evidences` "
                    "ADD COLUMN `image_phash` VARCHAR(16) DEFAULT NULL "
                    "COMMENT '64-bit dHash ảnh minh chứng chống tái sử dụng ảnh đã chỉnh sửa nhẹ' "
                    "AFTER `image_sha256`"
                )
            )
            print("[MIGRATED] makeup_evidences.image_phash column added")
        else:
            print("[OK] makeup_evidences.image_phash column already exists")

        if not _index_exists(conn, "makeup_evidences", "idx_makeup_evidences_phash"):
            conn.execute(
                text("ALTER TABLE `makeup_evidences` ADD INDEX `idx_makeup_evidences_phash` (`image_phash`)")
            )
            print("[MIGRATED] makeup_evidences.idx_makeup_evidences_phash index added")
        else:
            print("[OK] makeup_evidences.idx_makeup_evidences_phash index already exists")


if __name__ == "__main__":
    run_migration()
    print("[DONE] Public production migration completed.")
