"""
KMA Hub — Database Seed Data Exporter
File: backend/scripts/dump_seed_data.py

Exports current clean database state (including all 54 users and 51 student face profiles)
into `database/seed_data.sql` so that teammates cloning from GitHub have matching
database records for all physical images in `backend/uploads/faces/`.
"""

import os
import sys
import json
from datetime import datetime, date

# Ensure backend root is in sys.path
backend_dir = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
if backend_dir not in sys.path:
    sys.path.insert(0, backend_dir)

from app.core.database import SessionLocal
from app.models.models import (
    User, StudentFaceProfile, Category, Location, Event, EventAgenda, SystemConfig
)


def sql_repr(val):
    if val is None:
        return "NULL"
    elif isinstance(val, bool):
        return "1" if val else "0"
    elif isinstance(val, (int, float)):
        return str(val)
    elif isinstance(val, (datetime, date)):
        return f"'{val.strftime('%Y-%m-%d %H:%M:%S') if isinstance(val, datetime) else val.strftime('%Y-%m-%d')}'"
    elif isinstance(val, list) or isinstance(val, dict):
        escaped = json.dumps(val, ensure_ascii=False).replace("\\", "\\\\").replace("'", "\\'")
        return f"'{escaped}'"
    elif isinstance(val, str):
        escaped = val.replace("\\", "\\\\").replace("'", "\\'").replace("\n", "\\n").replace("\r", "\\r")
        return f"'{escaped}'"
    else:
        escaped = str(val).replace("\\", "\\\\").replace("'", "\\'")
        return f"'{escaped}'"


def export_table_inserts(records, table_name, columns):
    if not records:
        return f"-- Table `{table_name}`: 0 records\n\n"

    cols_str = ", ".join([f"`{c}`" for c in columns])
    lines = [f"-- {table_name.upper()} ({len(records)} records)"]
    lines.append(f"INSERT INTO `{table_name}` ({cols_str}) VALUES")

    row_strings = []
    for r in records:
        values = [sql_repr(getattr(r, c, None)) for c in columns]
        row_strings.append(f"  ({', '.join(values)})")

    lines.append(",\n".join(row_strings) + ";\n\n")
    return "\n".join(lines)


def main():
    db = SessionLocal()
    output_path = os.path.join(backend_dir, "..", "database", "seed_data.sql")
    backup_path = os.path.join(backend_dir, "..", "database", "seed_data_backup.sql")

    if os.path.exists(output_path) and not os.path.exists(backup_path):
        import shutil
        shutil.copyfile(output_path, backup_path)
        print(f"Created original backup at: {backup_path}")

    print("Fetching records from database...")
    categories = db.query(Category).order_by(Category.id).all()
    locations = db.query(Location).order_by(Location.id).all()
    configs = db.query(SystemConfig).order_by(SystemConfig.config_key).all()
    users = db.query(User).order_by(User.role, User.username).all()
    profiles = db.query(StudentFaceProfile).order_by(StudentFaceProfile.user_id).all()
    events = db.query(Event).order_by(Event.id).all()
    agendas = db.query(EventAgenda).order_by(EventAgenda.event_id, EventAgenda.order_index).all()

    print(f"Loaded: {len(categories)} categories, {len(locations)} locations, {len(configs)} configs,")
    print(f"        {len(users)} users, {len(profiles)} face profiles, {len(events)} events, {len(agendas)} agendas.")

    out = [
        "-- ============================================================================",
        "-- KMA Hub — Dữ liệu mẫu khởi tạo đồng bộ đầy đủ (Full Synchronized Seed Data)",
        f"-- Generated At: {datetime.now().strftime('%Y-%m-%d %H:%M:%S')}",
        "-- Đồng bộ 100% với 54 tài khoản người dùng, 51 hồ sơ nhận diện khuôn mặt và ảnh đĩa",
        "-- ============================================================================\n",
        "USE `kma_hub`;\n",
        "SET FOREIGN_KEY_CHECKS = 0;\n",
    ]

    # 1. Categories
    out.append(export_table_inserts(categories, "categories", [
        "id", "code", "slug", "name", "description", "min_drl", "max_drl", "is_active"
    ]))

    # 2. Locations
    out.append(export_table_inserts(locations, "locations", [
        "id", "name", "address", "latitude", "longitude", "default_radius", "is_active"
    ]))

    # 3. System Configs
    out.append(export_table_inserts(configs, "system_configs", [
        "id", "config_key", "config_value", "description", "updated_by"
    ]))

    # 4. Users
    out.append(export_table_inserts(users, "users", [
        "id", "username", "email", "password_hash", "role", "full_name", "phone",
        "avatar_url", "student_code", "class_name", "cohort", "faculty", "birth_date",
        "unit_code", "management_scope", "face_encoding", "face_registered_at",
        "must_change_password", "is_active", "created_at"
    ]))

    # 5. Student Face Profiles
    out.append(export_table_inserts(profiles, "student_face_profiles", [
        "user_id", "image_url", "file_name", "face_encoding", "updated_by", "created_at", "updated_at"
    ]))

    # 6. Events
    out.append(export_table_inserts(events, "events", [
        "id", "title", "category_id", "organizer_id", "organizer_name", "target_audience",
        "location_id", "location_name", "latitude", "longitude", "radius_meters",
        "start_time", "end_time", "registration_deadline", "drl_points", "max_seats",
        "current_seats", "description", "banner_url", "status", "moderation_status",
        "registration_open", "created_at"
    ]))

    # 7. Event Agendas
    out.append(export_table_inserts(agendas, "event_agendas", [
        "id", "event_id", "order_index", "session_name", "start_time", "end_time", "description"
    ]))

    out.append("SET FOREIGN_KEY_CHECKS = 1;\n")

    full_sql = "\n".join(out)
    with open(output_path, "w", encoding="utf-8") as f:
        f.write(full_sql)

    print(f"Successfully generated clean synchronized seed data to:\n  {os.path.abspath(output_path)}")
    print(f"File size: {os.path.getsize(output_path) / 1024:.2f} KB")
    db.close()


if __name__ == "__main__":
    main()
