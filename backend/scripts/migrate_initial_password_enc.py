"""
KMA Hub — Idempotent MySQL Migration: Encrypted Initial One-Time Password Column
Adds `initial_password_enc VARCHAR(255) DEFAULT NULL` right after `must_change_password`
in `users` table without modifying any existing user row or password.
Usage:
    python scripts/migrate_initial_password_enc.py
"""

import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from sqlalchemy import text
from app.core.database import SessionLocal, engine
from app.core.security import encrypt_initial_password, verify_password
from app.models.models import User


def _backfill_legacy_unactivated_students() -> int:
    """
    Encrypts the existing active default password (MSSV) into `initial_password_enc`
    for legacy unactivated student accounts without changing any password_hash.
    Uses a conditional per-user UPDATE to avoid overwriting concurrent /auth/change-password changes.
    """
    db = SessionLocal()
    updated = 0
    try:
        legacy_students = (
            db.query(User.id, User.student_code, User.username, User.password_hash)
            .filter(
                User.role == "student",
                User.must_change_password == True,  # noqa: E712
                User.initial_password_enc.is_(None),
            )
            .all()
        )
        db.rollback()
        for u in legacy_students:
            raw_code = (u.student_code or u.username or "").strip()
            if not raw_code:
                continue
            orig_hash = u.password_hash
            for cand in dict.fromkeys([raw_code.upper(), raw_code.lower()]):
                if verify_password(cand, orig_hash):
                    enc = encrypt_initial_password(cand, u.id)
                    rowcount = (
                        db.query(User)
                        .filter(
                            User.id == u.id,
                            User.must_change_password == True,  # noqa: E712
                            User.password_hash == orig_hash,
                            User.initial_password_enc.is_(None),
                        )
                        .update(
                            {User.initial_password_enc: enc},
                            synchronize_session=False,
                        )
                    )
                    if rowcount > 0:
                        db.commit()
                        updated += 1
                    else:
                        db.rollback()
                    break
        return updated
    finally:
        db.close()


def run_migration() -> None:
    with engine.begin() as conn:
        db_name = conn.execute(text("SELECT DATABASE()")).scalar()
        print(f"[migrate_initial_password_enc] Target database: {db_name}")

        has_col = conn.execute(
            text(
                """
                SELECT COUNT(*)
                FROM information_schema.COLUMNS
                WHERE TABLE_SCHEMA = :db
                  AND TABLE_NAME = 'users'
                  AND COLUMN_NAME = 'initial_password_enc'
                """
            ),
            {"db": db_name},
        ).scalar()
        if not has_col:
            print("[migrate_initial_password_enc] Adding users.initial_password_enc column...")
            conn.execute(
                text(
                    """
                    ALTER TABLE users
                    ADD COLUMN initial_password_enc VARCHAR(255) DEFAULT NULL
                    COMMENT 'Mật khẩu tạm thời mã hóa AES-256-GCM (xóa về NULL ngay khi người dùng tự đổi mật khẩu)'
                    AFTER must_change_password
                    """
                )
            )
        else:
            print("[migrate_initial_password_enc] users.initial_password_enc already exists.")

    backfilled = _backfill_legacy_unactivated_students()
    print(f"[migrate_initial_password_enc] Backfilled legacy unactivated students: {backfilled}")
    print("[migrate_initial_password_enc] Migration completed successfully.")


if __name__ == "__main__":
    run_migration()
