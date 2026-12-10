"""
KMA Hub — Non-Destructive Live MySQL Migration for Kiosk QR, Flexible Phases & Real ONNX Liveness
Preserves all existing users (including CT090236), events, registrations, and history.
"""

import os
import sys
import secrets

BACKEND_DIR = os.path.realpath(os.path.join(os.path.dirname(__file__), ".."))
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


def _table_exists(conn, table: str) -> bool:
    row = conn.execute(
        text(
            "SELECT COUNT(*) FROM information_schema.TABLES "
            "WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = :t"
        ),
        {"t": table},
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
        # 1. events table columns
        event_alters = [
            ("attendance_mode", "ADD COLUMN `attendance_mode` ENUM('kiosk_qr', 'gps_only') NOT NULL DEFAULT 'kiosk_qr'"),
            ("kiosk_secret", "ADD COLUMN `kiosk_secret` VARCHAR(64) DEFAULT NULL"),
            ("manual_phase", "ADD COLUMN `manual_phase` ENUM('CHECKIN', 'MIDCHECK', 'CHECKOUT') DEFAULT NULL"),
            ("manual_phase_expires_at", "ADD COLUMN `manual_phase_expires_at` DATETIME DEFAULT NULL"),
            ("midcheck_enabled", "ADD COLUMN `midcheck_enabled` TINYINT(1) NOT NULL DEFAULT 0"),
        ]
        for col, ddl in event_alters:
            if not _column_exists(conn, "events", col):
                conn.execute(text(f"ALTER TABLE `events` {ddl}"))
                print(f"[MIGRATED] events.{col} added")

        # Populate kiosk_secret for any event missing one
        missing_secrets = conn.execute(
            text("SELECT id, location_name FROM `events` WHERE `kiosk_secret` IS NULL OR `kiosk_secret` = ''")
        ).fetchall()
        for ev_id, loc_name in missing_secrets:
            mode = "gps_only" if (loc_name and "sân trường" in loc_name.lower()) else "kiosk_qr"
            conn.execute(
                text("UPDATE `events` SET `kiosk_secret` = :sec, `attendance_mode` = :mode WHERE `id` = :eid"),
                {"sec": secrets.token_hex(24), "mode": mode, "eid": ev_id},
            )
            print(f"[MIGRATED] events.{ev_id}: kiosk_secret generated, attendance_mode={mode}")

        # 2. attendances table modifications
        conn.execute(
            text(
                "ALTER TABLE `attendances` "
                "MODIFY COLUMN `check_type` ENUM('CHECKIN', 'MIDCHECK', 'CHECKOUT') NOT NULL COMMENT 'Loại điểm danh'"
            )
        )
        print("[MIGRATED] attendances.check_type ENUM updated to CHECKIN/MIDCHECK/CHECKOUT")

        att_alters = [
            ("gps_accuracy", "ADD COLUMN `gps_accuracy` DECIMAL(8, 2) DEFAULT NULL"),
            ("liveness_passed", "ADD COLUMN `liveness_passed` TINYINT(1) NOT NULL DEFAULT 0"),
            ("liveness_score", "ADD COLUMN `liveness_score` DECIMAL(5, 2) DEFAULT NULL"),
            ("liveness_challenge", "ADD COLUMN `liveness_challenge` VARCHAR(30) DEFAULT NULL"),
            ("frame2_image_url", "ADD COLUMN `frame2_image_url` VARCHAR(255) DEFAULT NULL"),
            ("frame1_sha256", "ADD COLUMN `frame1_sha256` VARCHAR(64) DEFAULT NULL"),
            ("frame1_phash", "ADD COLUMN `frame1_phash` VARCHAR(32) DEFAULT NULL"),
            ("frame2_sha256", "ADD COLUMN `frame2_sha256` VARCHAR(64) DEFAULT NULL"),
            ("frame2_phash", "ADD COLUMN `frame2_phash` VARCHAR(16) DEFAULT NULL"),
            ("verification_mode", "ADD COLUMN `verification_mode` VARCHAR(20) NOT NULL DEFAULT 'gps_only'"),
            ("attempt_count", "ADD COLUMN `attempt_count` INT NOT NULL DEFAULT 1"),
        ]
        for col, ddl in att_alters:
            if not _column_exists(conn, "attendances", col):
                conn.execute(text(f"ALTER TABLE `attendances` {ddl}"))
                print(f"[MIGRATED] attendances.{col} added")

        # AC-05: Allow NULL GPS coordinates/distance for manual makeup approvals & widen distance_meters
        conn.execute(
            text(
                "ALTER TABLE `attendances` "
                "MODIFY COLUMN `user_latitude` DECIMAL(10, 8) DEFAULT NULL, "
                "MODIFY COLUMN `user_longitude` DECIMAL(11, 8) DEFAULT NULL, "
                "MODIFY COLUMN `distance_meters` DECIMAL(10, 2) DEFAULT NULL"
            )
        )
        print("[MIGRATED] attendances GPS coords/distance set nullable and distance_meters widened to DECIMAL(10, 2)")

        # AC-01: Indexes on replay-proof selfie hashes & unique phase constraint
        if not _index_exists(conn, "attendances", "idx_att_user_sha256"):
            conn.execute(text("ALTER TABLE `attendances` ADD INDEX `idx_att_user_sha256` (`user_id`, `frame1_sha256`)"))
            print("[MIGRATED] attendances.idx_att_user_sha256 added")
        if not _index_exists(conn, "attendances", "idx_att_user_phash"):
            conn.execute(text("ALTER TABLE `attendances` ADD INDEX `idx_att_user_phash` (`user_id`, `frame1_phash`)"))
            print("[MIGRATED] attendances.idx_att_user_phash added")
        if not _index_exists(conn, "attendances", "idx_att_frame2_sha256"):
            conn.execute(text("ALTER TABLE `attendances` ADD INDEX `idx_att_frame2_sha256` (`frame2_sha256`)"))
            print("[MIGRATED] attendances.idx_att_frame2_sha256 added")
        if not _index_exists(conn, "attendances", "uk_att_event_user_phase"):
            conn.execute(
                text(
                    "ALTER TABLE `attendances` "
                    "ADD UNIQUE KEY `uk_att_event_user_phase` (`event_id`, `user_id`, `check_type`)"
                )
            )
            print("[MIGRATED] attendances.uk_att_event_user_phase added")

        # AC-05: Duplicate evidence image hash on makeup_evidences
        if _table_exists(conn, "makeup_evidences"):
            if not _column_exists(conn, "makeup_evidences", "image_sha256"):
                conn.execute(text("ALTER TABLE `makeup_evidences` ADD COLUMN `image_sha256` VARCHAR(64) DEFAULT NULL AFTER `image_url`"))
                print("[MIGRATED] makeup_evidences.image_sha256 added")
            if not _index_exists(conn, "makeup_evidences", "idx_makeup_evidences_sha256"):
                conn.execute(text("ALTER TABLE `makeup_evidences` ADD INDEX `idx_makeup_evidences_sha256` (`image_sha256`)"))
                print("[MIGRATED] makeup_evidences.idx_makeup_evidences_sha256 added")

        # 3. attendance_challenges table
        if not _table_exists(conn, "attendance_challenges"):
            conn.execute(
                text(
                    """
                    CREATE TABLE `attendance_challenges` (
                      `nonce` VARCHAR(64) NOT NULL PRIMARY KEY COMMENT 'One-time session nonce (TTL 25s)',
                      `event_id` VARCHAR(50) NOT NULL,
                      `user_id` VARCHAR(36) NOT NULL,
                      `check_type` ENUM('CHECKIN', 'MIDCHECK', 'CHECKOUT') NOT NULL,
                      `direction` ENUM('LEFT', 'RIGHT') NOT NULL COMMENT 'Hướng quay đầu ngẫu nhiên từ Server',
                      `qr_verified` TINYINT(1) NOT NULL DEFAULT 0 COMMENT '1 nếu đã quét đúng mã Kiosk QR 5s',
                      `attempt_count` INT NOT NULL DEFAULT 0 COMMENT 'Số lần thử verify do server đếm nguyên tử',
                      `expires_at` DATETIME NOT NULL,
                      `consumed_at` DATETIME DEFAULT NULL,
                      `created_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
                      CONSTRAINT `fk_challenge_event` FOREIGN KEY (`event_id`) REFERENCES `events` (`id`) ON DELETE CASCADE,
                      CONSTRAINT `fk_challenge_user` FOREIGN KEY (`user_id`) REFERENCES `users` (`id`) ON DELETE CASCADE,
                      INDEX `idx_challenge_user_event` (`user_id`, `event_id`, `expires_at`)
                    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
                    COMMENT='Phiên thử thách Liveness 1 lần dùng (nonce TTL 25s)'
                    """
                )
            )
            print("[MIGRATED] Table `attendance_challenges` created")
        elif not _column_exists(conn, "attendance_challenges", "attempt_count"):
            conn.execute(
                text(
                    "ALTER TABLE `attendance_challenges` "
                    "ADD COLUMN `attempt_count` INT NOT NULL DEFAULT 0 AFTER `qr_verified`"
                )
            )
            print("[MIGRATED] attendance_challenges.attempt_count added")

        # 3b. revoked_tokens table (JWT denylist)
        if not _table_exists(conn, "revoked_tokens"):
            conn.execute(
                text(
                    """
                    CREATE TABLE `revoked_tokens` (
                      `jti` VARCHAR(64) NOT NULL PRIMARY KEY COMMENT 'JWT ID (jti) đã bị thu hồi',
                      `expires_at` DATETIME NOT NULL COMMENT 'Thời điểm hết hạn của JWT',
                      `revoked_at` DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP COMMENT 'Thời điểm thu hồi JWT',
                      INDEX `idx_revoked_tokens_expires_at` (`expires_at`)
                    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
                    COMMENT='Danh sách JWT đã thu hồi (denylist)'
                    """
                )
            )
            print("[MIGRATED] Table `revoked_tokens` created")

        # 4. Update face_threshold_percent to calibrated 50%-60% range (default 55%)
        cur_th = conn.execute(
            text("SELECT `config_value` FROM `system_configs` WHERE `config_key` = 'face_threshold_percent'")
        ).scalar()
        try:
            cur_val = float(cur_th)
        except (TypeError, ValueError):
            cur_val = 85.0
        if cur_val < 50.0 or cur_val > 60.0:
            conn.execute(
                text(
                    "UPDATE `system_configs` "
                    "SET `config_value` = '55', "
                    "`description` = 'Ngưỡng so khớp khuôn mặt tối thiểu InsightFace ArcFace (50% - 60%, mặc định 55%)' "
                    "WHERE `config_key` = 'face_threshold_percent'"
                )
            )
            print(f"[MIGRATED] system_configs.face_threshold_percent: {cur_val} -> 55")

        # 5. Verify existing users are preserved
        user_count = conn.execute(text("SELECT COUNT(*) FROM `users`")).scalar()
        has_ct = conn.execute(
            text("SELECT COUNT(*) FROM `users` WHERE `student_code` = 'CT090236'")
        ).scalar()
        print(f"[VERIFY] Live MySQL users preserved: total={user_count}, CT090236_present={bool(has_ct)}")


if __name__ == "__main__":
    run_migration()
