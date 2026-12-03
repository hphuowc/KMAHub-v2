"""
KMA Hub — Database Seed Data Exporter
File: backend/scripts/dump_seed_data.py

Exports current database state (categories, locations, system_configs, users,
student_face_profiles, events, event_agendas) into `database/seed_data.sql`
using direct PyMySQL queries aligned 1:1 with `database/schema.sql`.
"""

import json
import os
from datetime import date, datetime
from decimal import Decimal

import pymysql
from dotenv import dotenv_values

BACKEND_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PROJECT_ROOT = os.path.dirname(BACKEND_DIR)


def load_db_config() -> dict:
    env_path = os.path.join(BACKEND_DIR, ".env")
    env = dotenv_values(env_path) if os.path.exists(env_path) else {}
    return {
        "host": env.get("DB_HOST") or os.getenv("DB_HOST", "localhost"),
        "port": int(env.get("DB_PORT") or os.getenv("DB_PORT", "3306")),
        "user": env.get("DB_USER") or os.getenv("DB_USER", "root"),
        "password": env.get("DB_PASSWORD") or os.getenv("DB_PASSWORD", ""),
        "database": env.get("DB_NAME") or os.getenv("DB_NAME", "kma_hub"),
        "charset": "utf8mb4",
        "cursorclass": pymysql.cursors.DictCursor,
    }


def sql_repr(val) -> str:
    if val is None:
        return "NULL"
    if isinstance(val, bool):
        return "1" if val else "0"
    if isinstance(val, (int, float, Decimal)):
        return str(val)
    if isinstance(val, datetime):
        return f"'{val.strftime('%Y-%m-%d %H:%M:%S')}'"
    if isinstance(val, date):
        return f"'{val.strftime('%Y-%m-%d')}'"
    if isinstance(val, (list, dict)):
        raw = json.dumps(val, ensure_ascii=False)
        escaped = (
            raw.replace("\\", "\\\\")
            .replace("'", "\\'")
            .replace("\n", "\\n")
            .replace("\r", "\\r")
        )
        return f"'{escaped}'"
    text_val = str(val)
    escaped = (
        text_val.replace("\\", "\\\\")
        .replace("'", "\\'")
        .replace("\n", "\\n")
        .replace("\r", "\\r")
    )
    return f"'{escaped}'"


def fetch_table_rows(cur, table_name: str, columns: list[str], order_by: str) -> list[dict]:
    cols_sql = ", ".join(f"`{col}`" for col in columns)
    cur.execute(f"SELECT {cols_sql} FROM `{table_name}` ORDER BY {order_by}")
    return list(cur.fetchall())


def export_table_inserts(rows: list[dict], table_name: str, columns: list[str]) -> str:
    if not rows:
        return f"-- Table `{table_name}`: 0 records\n\n"

    cols_str = ", ".join(f"`{c}`" for c in columns)
    lines = [
        f"-- {table_name.upper()} ({len(rows)} records)",
        f"INSERT INTO `{table_name}` ({cols_str}) VALUES",
    ]
    row_strings = []
    for row in rows:
        values = [sql_repr(row[c]) for c in columns]
        row_strings.append(f"  ({', '.join(values)})")

    lines.append(",\n".join(row_strings) + ";\n\n")
    return "\n".join(lines)


TABLE_SPECS = [
    (
        "categories",
        ["id", "code", "slug", "name", "description", "min_drl", "max_drl", "is_active"],
        "`id` ASC",
    ),
    (
        "locations",
        ["id", "name", "address", "latitude", "longitude", "default_radius", "is_active"],
        "`id` ASC",
    ),
    (
        "system_configs",
        ["id", "config_key", "config_value", "description", "updated_by"],
        "`config_key` ASC",
    ),
    (
        "users",
        [
            "id", "username", "email", "password_hash", "role", "full_name", "phone",
            "avatar_url", "student_code", "class_name", "cohort", "faculty", "birth_date",
            "unit_code", "management_scope", "face_encoding", "face_registered_at",
            "is_active", "token_version", "must_change_password", "created_at", "updated_at",
        ],
        "`role` ASC, `username` ASC",
    ),
    (
        "student_face_profiles",
        ["user_id", "image_url", "file_name", "face_encoding", "updated_by", "created_at", "updated_at"],
        "`user_id` ASC",
    ),
    (
        "events",
        [
            "id", "title", "category_id", "organizer_id", "organizer_name", "target_audience",
            "location_id", "location_name", "latitude", "longitude", "radius_meters",
            "start_time", "end_time", "registration_deadline", "drl_points", "max_seats",
            "current_seats", "description", "banner_url", "status", "moderation_status",
            "registration_open", "attendance_mode", "kiosk_secret", "manual_phase",
            "manual_phase_expires_at", "midcheck_enabled", "created_at", "updated_at",
        ],
        "`id` ASC",
    ),
    (
        "event_agendas",
        ["id", "event_id", "time_slot", "title", "description", "order_index"],
        "`event_id` ASC, `order_index` ASC, `id` ASC",
    ),
]


def main() -> None:
    output_path = os.path.join(PROJECT_ROOT, "database", "seed_data.sql")
    db_cfg = load_db_config()

    print(f"Connecting to MySQL {db_cfg['host']}:{db_cfg['port']}/{db_cfg['database']}...")
    conn = pymysql.connect(**db_cfg)
    exported: dict[str, list[dict]] = {}
    try:
        with conn.cursor() as cur:
            for table_name, columns, order_by in TABLE_SPECS:
                exported[table_name] = fetch_table_rows(cur, table_name, columns, order_by)
    finally:
        conn.close()

    print(
        f"Loaded: {len(exported['categories'])} categories, {len(exported['locations'])} locations, "
        f"{len(exported['system_configs'])} configs, {len(exported['users'])} users, "
        f"{len(exported['student_face_profiles'])} face profiles, {len(exported['events'])} events, "
        f"{len(exported['event_agendas'])} agendas."
    )

    out = [
        "-- ============================================================================",
        "-- KMA Hub — Dữ liệu mẫu khởi tạo đồng bộ đầy đủ (Full Synchronized Seed Data)",
        f"-- Generated At: {datetime.now().strftime('%Y-%m-%d %H:%M:%S')}",
        f"-- Đồng bộ 100% với {len(exported['users'])} tài khoản người dùng, "
        f"{len(exported['student_face_profiles'])} hồ sơ nhận diện khuôn mặt, "
        f"{len(exported['events'])} sự kiện và {len(exported['event_agendas'])} lịch trình",
        "-- ============================================================================\n",
        "USE `kma_hub`;\n",
        "SET FOREIGN_KEY_CHECKS = 0;\n",
    ]

    for table_name, columns, _ in TABLE_SPECS:
        out.append(export_table_inserts(exported[table_name], table_name, columns))

    out.append("SET FOREIGN_KEY_CHECKS = 1;\n")

    with open(output_path, "w", encoding="utf-8", newline="\n") as f:
        f.write("\n".join(out))

    print(f"Successfully generated synchronized seed data to:\n  {os.path.abspath(output_path)}")
    print(f"File size: {os.path.getsize(output_path) / 1024:.2f} KB")


if __name__ == "__main__":
    main()
