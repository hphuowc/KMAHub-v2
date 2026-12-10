"""
KMA Hub — Automated Security, RBAC & Anti-Cheat Regression Test Suite
Compatible with both `unittest` (`python -m unittest discover -s tests -v`) and `pytest`.
File: backend/tests/test_security_and_anticheat.py
"""

import io
import os
import sys
import unittest
import uuid
from datetime import datetime, timedelta
from pathlib import Path

from fastapi.testclient import TestClient
from openpyxl import load_workbook
from PIL import Image

# Ensure `backend/` is on sys.path regardless of CWD
BACKEND_DIR = Path(__file__).resolve().parents[1]
if str(BACKEND_DIR) not in sys.path:
    sys.path.insert(0, str(BACKEND_DIR))

from app.core.database import SessionLocal  # noqa: E402
from app.core.security import create_access_token, decode_access_token, get_password_hash  # noqa: E402
from app.core.time_utils import vn_now  # noqa: E402
from app.main import app  # noqa: E402
from app.models.models import (  # noqa: E402
    Attendance,
    AuditLog,
    Category,
    Event,
    EventAgenda,
    EventRegistration,
    Location,
    LoginHistory,
    MakeupRequest,
    Notification,
    User,
)
from app.routers import auth as auth_router  # noqa: E402
from app.routers import btc as btc_router  # noqa: E402
from app.services.face_ai import resolve_local_image_path  # noqa: E402
from app.services.kiosk_qr import (  # noqa: E402
    build_kiosk_qr_payload,
    compute_kiosk_slot,
    generate_kiosk_secret,
    verify_kiosk_qr_payload,
)
from app.services.rate_limiter import token_denylist  # noqa: E402
from app.services.system_config_service import escape_like  # noqa: E402
from app.services.uploads import delete_uploaded_file, save_image_bytes  # noqa: E402


def _make_jpeg_with_exif_and_trailing_bytes() -> bytes:
    """Builds a valid JPEG containing fake EXIF GPS/device metadata + trailing polyglot bytes."""
    img = Image.new("RGB", (64, 64), color=(24, 92, 168))
    exif = Image.Exif()
    exif[271] = "TestPhoneVendor"  # Make
    exif[272] = "SecretDevice9000"  # Model
    buf = io.BytesIO()
    img.save(buf, format="JPEG", exif=exif.tobytes())
    return buf.getvalue() + b"<!--TRAILING_PAYLOAD_TEST-->"


def _auth_header(user: User) -> dict:
    token = create_access_token(
        {
            "sub": user.id,
            "username": user.username,
            "role": user.role,
            "full_name": user.full_name,
            "tv": int(user.token_version or 1),
        }
    )
    return {"Authorization": f"Bearer {token}"}


class TestSecurityAndAntiCheat(unittest.TestCase):
    """End-to-end security & anti-cheat test suite with 100% isolated temporary DB fixtures."""

    def setUp(self):
        self.client = TestClient(app)
        self.db = SessionLocal()
        self.tag = uuid.uuid4().hex[:8]
        self.created_user_ids: list[str] = []
        self.created_event_ids: list[str] = []
        self.created_cat_ids: list[int] = []
        self.created_loc_ids: list[int] = []
        self.created_upload_urls: list[str] = []

        # Reset in-memory rate limiters & denylist for deterministic tests
        auth_router._IP_LOGIN_LIMITER.reset_all()
        auth_router._USER_IP_LOGIN_LIMITER.reset_all()
        auth_router._ACCOUNT_BURST_LIMITER.reset_all()
        auth_router._CHANGE_PW_LIMITER.reset_all()
        btc_router._EVENT_CREATE_LIMITER.reset_all()
        token_denylist.clear()

        # Provision isolated temp Admin, BTC, Student accounts (never touch real accounts)
        self.pw_plain = "TestPass@2026"
        pw_hash = get_password_hash(self.pw_plain)

        self.admin_user = self._create_temp_user("admin", f"adm_{self.tag}", pw_hash)
        self.btc_user = self._create_temp_user("btc", f"btc_{self.tag}", pw_hash)
        self.student_user = self._create_temp_user(
            "student",
            f"sv_{self.tag}",
            pw_hash,
            student_code=f"TT{self.tag.upper()[:6]}",
        )
        self.db.commit()

    def tearDown(self):
        try:
            self.db.rollback()
            for url in self.created_upload_urls:
                delete_uploaded_file(url)

            if self.created_event_ids:
                self.db.query(MakeupRequest).filter(MakeupRequest.event_id.in_(self.created_event_ids)).delete(
                    synchronize_session=False
                )
                self.db.query(Attendance).filter(Attendance.event_id.in_(self.created_event_ids)).delete(
                    synchronize_session=False
                )
                self.db.query(EventAgenda).filter(EventAgenda.event_id.in_(self.created_event_ids)).delete(
                    synchronize_session=False
                )
                self.db.query(EventRegistration).filter(
                    EventRegistration.event_id.in_(self.created_event_ids)
                ).delete(synchronize_session=False)
                self.db.query(AuditLog).filter(AuditLog.event_id.in_(self.created_event_ids)).delete(
                    synchronize_session=False
                )
                self.db.query(Event).filter(Event.id.in_(self.created_event_ids)).delete(
                    synchronize_session=False
                )

            if self.created_user_ids:
                self.db.query(Notification).filter(Notification.user_id.in_(self.created_user_ids)).delete(
                    synchronize_session=False
                )
                self.db.query(LoginHistory).filter(LoginHistory.user_id.in_(self.created_user_ids)).delete(
                    synchronize_session=False
                )
                self.db.query(AuditLog).filter(AuditLog.actor_id.in_(self.created_user_ids)).delete(
                    synchronize_session=False
                )
                self.db.query(User).filter(User.id.in_(self.created_user_ids)).delete(
                    synchronize_session=False
                )

            if self.created_cat_ids:
                self.db.query(Category).filter(Category.id.in_(self.created_cat_ids)).delete(
                    synchronize_session=False
                )
            if self.created_loc_ids:
                self.db.query(Location).filter(Location.id.in_(self.created_loc_ids)).delete(
                    synchronize_session=False
                )
            self.db.commit()
        finally:
            self.db.close()
            auth_router._IP_LOGIN_LIMITER.reset_all()
            auth_router._USER_IP_LOGIN_LIMITER.reset_all()
            auth_router._ACCOUNT_BURST_LIMITER.reset_all()
            auth_router._CHANGE_PW_LIMITER.reset_all()
            btc_router._EVENT_CREATE_LIMITER.reset_all()
            token_denylist.clear()

    def _create_temp_user(
        self,
        role: str,
        username: str,
        password_hash: str,
        student_code: str | None = None,
        must_change_password: bool = False,
    ) -> User:
        uid = f"tst_{uuid.uuid4().hex[:12]}"
        u = User(
            id=uid,
            username=username,
            email=f"{username}@actvn.edu.vn",
            password_hash=password_hash,
            full_name=f"Test {role.upper()} {self.tag}",
            role=role,
            student_code=student_code,
            is_active=True,
            must_change_password=must_change_password,
            token_version=1,
        )
        self.db.add(u)
        self.created_user_ids.append(uid)
        return u

    def _create_temp_category(self, is_active: bool = True) -> Category:
        suffix = uuid.uuid4().hex[:6]
        cat = Category(
            code=f"TST_{suffix.upper()}",
            name=f"TestCat_{suffix}",
            min_drl=1,
            max_drl=10,
            is_active=is_active,
        )
        self.db.add(cat)
        self.db.flush()
        self.created_cat_ids.append(cat.id)
        return cat

    def _create_temp_location(self, is_active: bool = True) -> Location:
        loc = Location(
            name=f"TestLoc_{uuid.uuid4().hex[:6]}",
            address="141 Chiến Thắng, Thanh Trì, Hà Nội",
            latitude=20.9808,
            longitude=105.7962,
            default_radius=100,
            is_active=is_active,
        )
        self.db.add(loc)
        self.db.flush()
        self.created_loc_ids.append(loc.id)
        return loc

    def _create_temp_event(self, status_val: str = "upcoming", start_offset_hours: int = 2) -> Event:
        cat = self._create_temp_category(is_active=True)
        now = vn_now()
        ev_id = f"tst_ev_{uuid.uuid4().hex[:10]}"
        ev = Event(
            id=ev_id,
            title=f"Test Event {self.tag}",
            category_id=cat.id,
            organizer_id=self.btc_user.id,
            organizer_name=self.btc_user.full_name,
            location_name="Hội trường KMA Test",
            latitude=20.9808,
            longitude=105.7962,
            radius_meters=100,
            start_time=now + timedelta(hours=start_offset_hours),
            end_time=now + timedelta(hours=start_offset_hours + 2),
            registration_deadline=now + timedelta(hours=start_offset_hours - 1),
            drl_points=5,
            max_seats=50,
            status=status_val,
            moderation_status="approved",
            attendance_mode="kiosk_qr",
            kiosk_secret=generate_kiosk_secret(),
            registration_open=(status_val != "cancelled"),
        )
        self.db.add(ev)
        self.db.commit()
        self.created_event_ids.append(ev_id)
        return ev

    # ------------------------------------------------------------------
    # F-02: Single-session logout revokes JWT via JTI denylist
    # ------------------------------------------------------------------
    def test_f02_logout_revokes_current_jwt_jti(self):
        r_login = self.client.post(
            "/api/auth/login",
            json={"username": self.student_user.username, "password": self.pw_plain},
        )
        self.assertEqual(r_login.status_code, 200)
        token = r_login.json()["access_token"]
        payload = decode_access_token(token)
        self.assertIsNotNone(payload)
        self.assertTrue(payload.get("jti"), "JWT must include a unique `jti` claim")

        headers = {"Authorization": f"Bearer {token}"}
        self.assertEqual(self.client.get("/api/auth/me", headers=headers).status_code, 200)

        r_logout = self.client.post("/api/auth/logout", headers=headers)
        self.assertEqual(r_logout.status_code, 200)

        # Immediately rejected after logout
        r_after = self.client.get("/api/auth/me", headers=headers)
        self.assertEqual(r_after.status_code, 401)

        # Fresh login still works cleanly
        r_login2 = self.client.post(
            "/api/auth/login",
            json={"username": self.student_user.username, "password": self.pw_plain},
        )
        self.assertEqual(r_login2.status_code, 200)
        self.assertEqual(
            self.client.get(
                "/api/auth/me",
                headers={"Authorization": f"Bearer {r_login2.json()['access_token']}"},
            ).status_code,
            200,
        )

    # ------------------------------------------------------------------
    # F-04: Canonical login rate limiter blocks alias bucket doubling
    # ------------------------------------------------------------------
    def test_f04_canonical_login_rate_limiter_across_aliases(self):
        aliases = [
            self.student_user.username,
            self.student_user.email,
            self.student_user.student_code,
        ]
        # 8 failed attempts rotating across username/email/MSSV must fill canonical bucket
        for i in range(8):
            r = self.client.post(
                "/api/auth/login",
                json={"username": aliases[i % len(aliases)], "password": "wrong_password_123"},
            )
            self.assertEqual(r.status_code, 401, f"Attempt {i + 1} should return 401")

        # 9th attempt via a different alias MUST be blocked with 429
        r9 = self.client.post(
            "/api/auth/login",
            json={"username": self.student_user.email, "password": self.pw_plain},
        )
        self.assertEqual(r9.status_code, 429)

    # ------------------------------------------------------------------
    # SEC-01 / SEC-06 / F-11: RBAC, Security Headers, Body Guard & Password Reset Gate
    # ------------------------------------------------------------------
    def test_rbac_headers_and_must_change_password_gate(self):
        # Security headers on health check
        r_health = self.client.get("/api/health")
        self.assertEqual(r_health.status_code, 200)
        self.assertEqual(r_health.headers.get("x-content-type-options"), "nosniff")
        self.assertEqual(r_health.headers.get("x-frame-options"), "DENY")

        # Unauthenticated blocked from admin
        self.assertEqual(self.client.get("/api/admin/users").status_code, 401)
        # Student blocked from admin & btc
        stu_headers = _auth_header(self.student_user)
        self.assertEqual(self.client.get("/api/admin/users", headers=stu_headers).status_code, 403)
        self.assertEqual(self.client.get("/api/btc/dashboard", headers=stu_headers).status_code, 403)

        # Unauthenticated >64KB payload returns 413
        big_body = "x" * (70 * 1024)
        r_big = self.client.post("/api/auth/login", content=big_body, headers={"Content-Type": "application/json"})
        self.assertEqual(r_big.status_code, 413)

        # F-11: User with must_change_password=True is gated (403 on events) but CAN change password & logout
        pw_user = self._create_temp_user(
            "student",
            f"mcp_{self.tag}",
            get_password_hash("InitPass@1"),
            must_change_password=True,
        )
        self.db.commit()
        pw_headers = _auth_header(pw_user)
        self.assertEqual(self.client.get("/api/events", headers=pw_headers).status_code, 403)
        self.assertEqual(self.client.get("/api/auth/me", headers=pw_headers).status_code, 200)

        r_chg = self.client.post(
            "/api/auth/change-password",
            headers=pw_headers,
            json={"old_password": "InitPass@1", "new_password": "NewStrong@2026"},
        )
        self.assertEqual(r_chg.status_code, 200)
        fresh_token = r_chg.json()["data"]["access_token"]
        self.assertEqual(
            self.client.get("/api/events", headers={"Authorization": f"Bearer {fresh_token}"}).status_code,
            200,
        )

    # ------------------------------------------------------------------
    # F-08: Image upload strips EXIF + trailing payload; path resolver constrained
    # ------------------------------------------------------------------
    def test_f08_upload_strips_exif_and_path_resolver_is_jailed(self):
        dirty_jpeg = _make_jpeg_with_exif_and_trailing_bytes()
        self.assertIn(b"TRAILING_PAYLOAD_TEST", dirty_jpeg)
        self.assertIn(b"SecretDevice9000", dirty_jpeg)

        url, _ = save_image_bytes(dirty_jpeg, "selfie.jpg", "banners")
        self.created_upload_urls.append(url)
        disk_path = resolve_local_image_path(url)
        self.assertIsNotNone(disk_path)
        self.assertTrue(os.path.isfile(disk_path))

        saved_bytes = Path(disk_path).read_bytes()
        self.assertNotIn(b"TRAILING_PAYLOAD_TEST", saved_bytes)
        self.assertNotIn(b"SecretDevice9000", saved_bytes)
        with Image.open(io.BytesIO(saved_bytes)) as clean_im:
            self.assertEqual(len(clean_im.getexif()), 0)

        # Path traversal / arbitrary file read MUST be rejected by resolve_local_image_path
        env_file = str(BACKEND_DIR / ".env")
        self.assertIsNone(resolve_local_image_path(env_file))
        self.assertIsNone(resolve_local_image_path("/uploads/banners/../../.env"))

    # ------------------------------------------------------------------
    # F-06 & F-09 & AC-09: Event invariants, cancelled immutability, INVALID approval RBAC
    # ------------------------------------------------------------------
    def test_f06_f09_event_invariants_and_invalid_verdict_protection(self):
        btc_headers = _auth_header(self.btc_user)
        admin_headers = _auth_header(self.admin_user)

        # F-09: Inactive category & inactive location must be rejected on create
        inactive_cat = self._create_temp_category(is_active=False)
        active_cat = self._create_temp_category(is_active=True)
        inactive_loc = self._create_temp_location(is_active=False)
        self.db.commit()

        now = vn_now()
        base_payload = {
            "title": f"Invariant Test {self.tag}",
            "category_id": inactive_cat.id,
            "location_name": "KMA Test Room",
            "latitude": 20.9808,
            "longitude": 105.7962,
            "radius_meters": 100,
            "start_time": (now + timedelta(hours=3)).isoformat(),
            "end_time": (now + timedelta(hours=5)).isoformat(),
            "registration_deadline": (now + timedelta(hours=2)).isoformat(),
            "drl_points": 5,
            "max_seats": 30,
            "attendance_mode": "kiosk_qr",
        }
        r_bad_cat = self.client.post("/api/btc/events", headers=btc_headers, json=base_payload)
        self.assertEqual(r_bad_cat.status_code, 400)

        bad_loc_payload = {**base_payload, "category_id": active_cat.id, "location_id": inactive_loc.id}
        r_bad_loc = self.client.post("/api/btc/events", headers=btc_headers, json=bad_loc_payload)
        self.assertEqual(r_bad_loc.status_code, 400)

        # AC-09 & F-09: Cannot set status="ended" before start_time; cannot reopen registration on past-deadline/ended
        upcoming_ev = self._create_temp_event(status_val="upcoming", start_offset_hours=4)
        r_early_end = self.client.put(
            f"/api/btc/events/{upcoming_ev.id}",
            headers=btc_headers,
            json={"status": "ended"},
        )
        self.assertEqual(r_early_end.status_code, 400)

        ended_ev = self._create_temp_event(status_val="ended", start_offset_hours=-5)
        r_reopen = self.client.put(
            f"/api/btc/events/{ended_ev.id}",
            headers=admin_headers,
            json={"registration_open": True},
        )
        self.assertEqual(r_reopen.status_code, 400)

        # F-06: Cancelled event blocks BTC update
        cancelled_ev = self._create_temp_event(status_val="cancelled", start_offset_hours=2)
        r_edit_cancelled = self.client.put(
            f"/api/btc/events/{cancelled_ev.id}",
            headers=btc_headers,
            json={"description": "Trying to mutate cancelled event"},
        )
        self.assertEqual(r_edit_cancelled.status_code, 400)

        # F-06: BTC CANNOT overturn an INVALID anti-cheat attendance row, Admin CAN
        reg = EventRegistration(event_id=upcoming_ev.id, user_id=self.student_user.id, status="registered")
        self.db.add(reg)
        att = Attendance(
            event_id=upcoming_ev.id,
            user_id=self.student_user.id,
            check_type="CHECKIN",
            is_valid=False,
            validation_status="INVALID",
            note="Phát hiện gian lận giả mạo khuôn mặt",
        )
        self.db.add(att)
        self.db.commit()
        self.db.refresh(att)

        r_btc_approve = self.client.post(f"/api/btc/attendance/{att.id}/approve", headers=btc_headers)
        self.assertEqual(r_btc_approve.status_code, 403)

        r_btc_bulk = self.client.post(
            "/api/btc/attendance/bulk-review",
            headers=btc_headers,
            json={"attendance_ids": [att.id], "action": "approve"},
        )
        self.assertEqual(r_btc_bulk.status_code, 200)
        self.assertEqual(r_btc_bulk.json()["succeeded_count"], 0)
        self.assertEqual(len(r_btc_bulk.json()["skipped"]), 1)

        r_admin_approve = self.client.post(f"/api/btc/attendance/{att.id}/approve", headers=admin_headers)
        self.assertEqual(r_admin_approve.status_code, 200)

    # ------------------------------------------------------------------
    # SQL LIKE wildcard escape & Kiosk QR HMAC anti-tamper unit checks
    # ------------------------------------------------------------------
    def test_sql_like_escape_and_kiosk_qr_hmac(self):
        self.assertEqual(escape_like("100%_test\\x"), "100\\%\\_test\\\\x")

        secret = generate_kiosk_secret()
        slot, _ = compute_kiosk_slot(step_seconds=5)
        payload = build_kiosk_qr_payload("kma_ev_1", secret, slot)
        ok, _ = verify_kiosk_qr_payload(payload, "kma_ev_1", secret, step_seconds=5, grace_slots=1)
        self.assertTrue(ok)

        # Wrong event or tampered signature must fail
        ok_wrong_ev, _ = verify_kiosk_qr_payload(payload, "kma_ev_other", secret, step_seconds=5, grace_slots=1)
        self.assertFalse(ok_wrong_ev)
        tampered = payload[:-1] + ("0" if payload[-1] != "0" else "1")
        ok_tampered, _ = verify_kiosk_qr_payload(tampered, "kma_ev_1", secret, step_seconds=5, grace_slots=1)
        self.assertFalse(ok_tampered)

    # ------------------------------------------------------------------
    # P1: BTC Duplicate Event, Bulk Makeup Review & Real .xlsx DRL Exports
    # ------------------------------------------------------------------
    def test_p1_btc_duplicate_event_bulk_makeup_and_drl_xlsx_exports(self):
        btc_headers = _auth_header(self.btc_user)
        stu_headers = _auth_header(self.student_user)

        ev = self._create_temp_event(status_val="upcoming", start_offset_hours=3)
        self.db.add(EventAgenda(event_id=ev.id, time_slot="08:00 - 09:00", title="Khai mạc", order_index=1))
        self.db.add(EventRegistration(event_id=ev.id, user_id=self.student_user.id, status="registered"))
        mk = MakeupRequest(
            event_id=ev.id,
            user_id=self.student_user.id,
            check_type="BOTH",
            reason="Minh chứng kiểm thử tự động điểm danh bù",
            status="PENDING_REVIEW",
        )
        self.db.add(mk)
        self.db.commit()
        self.db.refresh(mk)

        # Student must be blocked from duplicating events
        self.assertEqual(
            self.client.post(f"/api/btc/events/{ev.id}/duplicate", headers=stu_headers).status_code,
            403,
        )

        # BTC duplicates own event cleanly
        r_dup = self.client.post(f"/api/btc/events/{ev.id}/duplicate", headers=btc_headers)
        self.assertEqual(r_dup.status_code, 200)
        dup_id = r_dup.json()["data"]["event_id"]
        self.created_event_ids.append(dup_id)
        self.assertNotEqual(dup_id, ev.id)

        # BTC bulk-approves makeup request -> creates BOTH (CHECKIN + CHECKOUT) valid attendances
        r_bulk_mk = self.client.post(
            "/api/btc/makeup/bulk-review",
            headers=btc_headers,
            json={"makeup_ids": [mk.id], "action": "approve"},
        )
        self.assertEqual(r_bulk_mk.status_code, 200)
        self.assertEqual(r_bulk_mk.json()["succeeded_count"], 1)

        # Second bulk call on already-reviewed request must skip
        r_bulk_mk2 = self.client.post(
            "/api/btc/makeup/bulk-review",
            headers=btc_headers,
            json={"makeup_ids": [mk.id], "action": "approve"},
        )
        self.assertEqual(r_bulk_mk2.status_code, 200)
        self.assertEqual(r_bulk_mk2.json()["succeeded_count"], 0)
        self.assertEqual(r_bulk_mk2.json()["skipped_count"], 1)

        # Student DRL summary report reflects earned 5 DRL
        r_drl = self.client.get("/api/btc/reports/drl-summary", headers=btc_headers)
        self.assertEqual(r_drl.status_code, 200)
        drl_body = r_drl.json()
        self.assertEqual(drl_body["total_students"], 1)
        self.assertEqual(drl_body["total_drl_awarded"], 5)

        # All 3 real .xlsx export endpoints return valid OpenPyXL workbooks
        for export_url in (
            "/api/btc/reports/drl-summary/export",
            "/api/btc/reports/events/export",
            f"/api/btc/events/{ev.id}/registrants/export",
        ):
            r_xlsx = self.client.get(export_url, headers=btc_headers)
            self.assertEqual(r_xlsx.status_code, 200, f"Export failed for {export_url}")
            self.assertTrue(r_xlsx.content.startswith(b"PK\x03\x04"), f"Invalid XLSX magic for {export_url}")
            wb = load_workbook(io.BytesIO(r_xlsx.content))
            self.assertGreaterEqual(len(wb.sheetnames), 1)

    # ------------------------------------------------------------------
    # P1: System Config validates 8 real runtime params & drops placebo keys
    # ------------------------------------------------------------------
    def test_p1_system_config_runtime_params_validation(self):
        admin_headers = _auth_header(self.admin_user)
        r_orig = self.client.get("/api/admin/system-config", headers=admin_headers)
        self.assertEqual(r_orig.status_code, 200)
        orig = r_orig.json()

        # Out-of-range default_radius (5m < 20m) must be rejected with 422
        r_bad = self.client.put(
            "/api/admin/system-config",
            headers=admin_headers,
            json={
                "face_threshold_percent": 55.0,
                "default_radius": 5,
                "max_gps_acc": 100.0,
                "checkin_window_before": 30,
                "checkin_window_after": 30,
                "checkout_window_before": 30,
                "checkout_window_after": 30,
                "makeup_hours_after_end": 24,
            },
        )
        self.assertEqual(r_bad.status_code, 422)

        try:
            r_ok = self.client.put(
                "/api/admin/system-config",
                headers=admin_headers,
                json={
                    "face_threshold_percent": 56.0,
                    "default_radius": 75,
                    "max_gps_acc": 120.0,
                    "checkin_window_before": 25,
                    "checkin_window_after": 35,
                    "checkout_window_before": 20,
                    "checkout_window_after": 40,
                    "makeup_hours_after_end": 48,
                },
            )
            self.assertEqual(r_ok.status_code, 200)
            r_after = self.client.get("/api/admin/system-config", headers=admin_headers).json()
            self.assertEqual(r_after["default_radius"], 75)
            self.assertEqual(r_after["makeup_hours_after_end"], 48)
        finally:
            # Always restore exact original runtime config
            self.client.put(
                "/api/admin/system-config",
                headers=admin_headers,
                json={
                    "face_threshold_percent": orig["face_threshold_percent"],
                    "default_radius": int(orig["default_radius"]),
                    "max_gps_acc": float(orig["max_gps_acc"]),
                    "checkin_window_before": int(orig["checkin_window_before"]),
                    "checkin_window_after": int(orig["checkin_window_after"]),
                    "checkout_window_before": int(orig["checkout_window_before"]),
                    "checkout_window_after": int(orig["checkout_window_after"]),
                    "makeup_hours_after_end": int(orig["makeup_hours_after_end"]),
                },
            )


    # ------------------------------------------------------------------
    # Notifications: newly created BTC accounts never inherit older broadcasts
    # ------------------------------------------------------------------
    def test_new_btc_account_does_not_receive_older_broadcast_notifications(self):
        old_broadcast = Notification(
            user_id=None,
            target_role="btc",
            title="Thông báo cũ trước khi tạo tài khoản",
            content="Không được hiển thị cho BTC mới tạo sau thời điểm này.",
            type="warning",
            link="/btc/attendance",
            created_at=vn_now() - timedelta(days=2),
        )
        self.db.add(old_broadcast)
        self.db.commit()
        self.db.refresh(old_broadcast)
        try:
            new_btc = self._create_temp_user(
                "btc",
                f"btc_new_{self.tag}",
                get_password_hash(self.pw_plain),
            )
            new_btc.created_at = vn_now()
            self.db.commit()

            r = self.client.get("/api/notifications", headers=_auth_header(new_btc))
            self.assertEqual(r.status_code, 200)
            ids = [item["id"] for item in r.json()]
            self.assertNotIn(old_broadcast.id, ids)
        finally:
            self.db.query(Notification).filter(Notification.id == old_broadcast.id).delete(
                synchronize_session=False
            )
            self.db.commit()

    # ------------------------------------------------------------------
    # Configurable Semester Schedule (including cross-year HK1) & Semester DRL .xlsx Exports
    # ------------------------------------------------------------------
    def test_semester_config_and_semester_drl_export(self):
        admin_headers = _auth_header(self.admin_user)
        btc_headers = _auth_header(self.btc_user)

        orig = self.client.get("/api/admin/system-config", headers=admin_headers).json()
        base_payload = {
            "face_threshold_percent": orig["face_threshold_percent"],
            "default_radius": int(orig["default_radius"]),
            "max_gps_acc": float(orig["max_gps_acc"]),
            "checkin_window_before": int(orig["checkin_window_before"]),
            "checkin_window_after": int(orig["checkin_window_after"]),
            "checkout_window_before": int(orig["checkout_window_before"]),
            "checkout_window_after": int(orig["checkout_window_after"]),
            "makeup_hours_after_end": int(orig["makeup_hours_after_end"]),
        }

        # Reject 12-month HK1 (e.g. Sep -> Aug leaves 0 months for HK2)
        r_bad = self.client.put(
            "/api/admin/system-config",
            headers=admin_headers,
            json={**base_payload, "hk1_start_month": 9, "hk1_end_month": 8},
        )
        self.assertEqual(r_bad.status_code, 422)

        try:
            # Configure cross-year HK1: Sep -> Jan (HK2 = Feb -> Aug)
            r_ok = self.client.put(
                "/api/admin/system-config",
                headers=admin_headers,
                json={**base_payload, "hk1_start_month": 9, "hk1_end_month": 1},
            )
            self.assertEqual(r_ok.status_code, 200)

            cat_res = self.client.get("/api/events/meta/catalog", headers=btc_headers)
            self.assertEqual(cat_res.status_code, 200)
            cat_body = cat_res.json()
            self.assertEqual(cat_body["hk1_start_month"], 9)
            self.assertEqual(cat_body["hk1_end_month"], 1)

            # Create 2 ended events: Jan 2026 (HK1 2025-2026, +4 DRL) & Mar 2026 (HK2 2025-2026, +6 DRL)
            ev_hk1 = self._create_temp_event(status_val="ended")
            ev_hk1.drl_points = 4
            ev_hk1.start_time = datetime(2026, 1, 15, 9, 0)
            ev_hk1.end_time = datetime(2026, 1, 15, 11, 0)

            ev_hk2 = self._create_temp_event(status_val="ended")
            ev_hk2.drl_points = 6
            ev_hk2.start_time = datetime(2026, 3, 20, 9, 0)
            ev_hk2.end_time = datetime(2026, 3, 20, 11, 0)

            for ev in (ev_hk1, ev_hk2):
                self.db.add(EventRegistration(event_id=ev.id, user_id=self.student_user.id, status="registered"))
                self.db.add(
                    Attendance(
                        event_id=ev.id,
                        user_id=self.student_user.id,
                        check_type="CHECKIN",
                        is_valid=True,
                        gps_valid=True,
                        face_valid=True,
                        checked_at=ev.start_time,
                    )
                )
                self.db.add(
                    Attendance(
                        event_id=ev.id,
                        user_id=self.student_user.id,
                        check_type="CHECKOUT",
                        is_valid=True,
                        gps_valid=True,
                        face_valid=True,
                        checked_at=ev.end_time,
                    )
                )
            self.db.commit()

            # Invalid semester format must return 400
            r_invalid = self.client.get(
                "/api/btc/reports/drl-summary",
                params={"semester": "INVALID"},
                headers=btc_headers,
            )
            self.assertEqual(r_invalid.status_code, 400)

            # HK1 2025-2026 (Jan 2026 belongs to HK1 under Sep->Jan!)
            r_hk1 = self.client.get(
                "/api/btc/reports/drl-summary",
                params={"semester": "HK1 2025-2026"},
                headers=btc_headers,
            )
            self.assertEqual(r_hk1.status_code, 200)
            hk1_body = r_hk1.json()
            self.assertEqual(hk1_body["total_drl_awarded"], 4)
            self.assertIn("HK1 2025-2026", hk1_body["semesters"])
            self.assertIn("HK2 2025-2026", hk1_body["semesters"])
            self.assertEqual(hk1_body["semester_config"]["hk1_start_month"], 9)
            self.assertEqual(hk1_body["semester_config"]["hk1_end_month"], 1)

            # HK2 2025-2026 (Admin can also access school-wide report via same endpoint)
            r_hk2 = self.client.get(
                "/api/btc/reports/drl-summary",
                params={"semester": "HK2 2025-2026"},
                headers=admin_headers,
            )
            self.assertEqual(r_hk2.status_code, 200)
            self.assertEqual(r_hk2.json()["total_drl_awarded"], 6)

            # Semester-scoped DRL .xlsx export includes semester in filename & ThongTinBaoCao
            r_drl_xlsx = self.client.get(
                "/api/btc/reports/drl-summary/export",
                params={"semester": "HK1 2025-2026"},
                headers=btc_headers,
            )
            self.assertEqual(r_drl_xlsx.status_code, 200)
            self.assertIn("tong_hop_drl_HK1_2025-2026.xlsx", r_drl_xlsx.headers.get("content-disposition", ""))
            wb_drl = load_workbook(io.BytesIO(r_drl_xlsx.content))
            self.assertIn("ThongTinBaoCao", wb_drl.sheetnames)
            meta_vals = {row[0]: row[1] for row in wb_drl["ThongTinBaoCao"].iter_rows(min_row=2, values_only=True)}
            self.assertEqual(meta_vals.get("Học kỳ"), "HK1 2025-2026")
            self.assertEqual(wb_drl["TongHopDRL"].max_row, 2)

            # Semester-scoped Events .xlsx export includes only HK2 event & meta sheet
            r_ev_xlsx = self.client.get(
                "/api/btc/reports/events/export",
                params={"semester": "HK2 2025-2026"},
                headers=btc_headers,
            )
            self.assertEqual(r_ev_xlsx.status_code, 200)
            self.assertIn("bao_cao_su_kien_HK2_2025-2026.xlsx", r_ev_xlsx.headers.get("content-disposition", ""))
            wb_ev = load_workbook(io.BytesIO(r_ev_xlsx.content))
            self.assertIn("ThongTinBaoCao", wb_ev.sheetnames)
            self.assertEqual(wb_ev["BaoCaoSuKien"].max_row, 2)
        finally:
            self.client.put(
                "/api/admin/system-config",
                headers=admin_headers,
                json={
                    **base_payload,
                    "hk1_start_month": int(orig.get("hk1_start_month", 8)),
                    "hk1_end_month": int(orig.get("hk1_end_month", 12)),
                },
            )

    # ------------------------------------------------------------------
    # SEC-01, SEC-03, SEC-04: Persistent JTI denylist, CIDR proxy matching & uniform alias rate limit
    # ------------------------------------------------------------------
    def test_sec01_sec03_sec04_persistent_denylist_cidr_and_canonical_enum(self):
        import time
        from types import SimpleNamespace
        from app.core.config import settings
        from app.models.models import RevokedToken
        from app.services.login_history_service import extract_client_ip
        from app.services.rate_limiter import is_jti_revoked, revoke_jti

        # SEC-01: Revocation survives clearing in-memory cache (multi-worker / restart simulation)
        test_jti = f"sec01_{uuid.uuid4().hex[:16]}"
        try:
            revoke_jti(test_jti, time.time() + 300)
            self.assertTrue(is_jti_revoked(test_jti))
            token_denylist.clear()
            self.assertTrue(is_jti_revoked(test_jti))
        finally:
            self.db.query(RevokedToken).filter(RevokedToken.jti == test_jti).delete(
                synchronize_session=False
            )
            self.db.commit()
            token_denylist.clear()

        # SEC-03: CIDR block in TRUSTED_PROXY_IPS matches Docker bridge peer IP
        orig_proxies = list(settings.TRUSTED_PROXY_IPS)
        try:
            settings.TRUSTED_PROXY_IPS = ["172.16.0.0/12", "127.0.0.1"]
            req_trusted = SimpleNamespace(
                client=SimpleNamespace(host="172.18.0.5"),
                headers={"x-forwarded-for": "203.0.113.42, 172.18.0.5"},
            )
            self.assertEqual(extract_client_ip(req_trusted), "203.0.113.42")

            req_untrusted = SimpleNamespace(
                client=SimpleNamespace(host="198.51.100.7"),
                headers={"x-forwarded-for": "203.0.113.42"},
            )
            self.assertEqual(extract_client_ip(req_untrusted), "198.51.100.7")
        finally:
            settings.TRUSTED_PROXY_IPS = orig_proxies

        # SEC-04: Non-existent institutional alias triggers same canonical 429 threshold before DB lookup
        ghost_id = f"ghost_{self.tag}"
        for _ in range(4):
            r1 = self.client.post("/api/auth/login", json={"username": ghost_id, "password": "wrong"})
            self.assertEqual(r1.status_code, 401)
            r2 = self.client.post(
                "/api/auth/login",
                json={"username": f"{ghost_id}@actvn.edu.vn", "password": "wrong"},
            )
            self.assertEqual(r2.status_code, 401)
        r_blocked = self.client.post("/api/auth/login", json={"username": ghost_id, "password": "wrong"})
        self.assertEqual(r_blocked.status_code, 429)

    # ------------------------------------------------------------------
    # Security & Edge-Case Regression Tests (Formula Injection, Face Cache, Locked Events)
    # ------------------------------------------------------------------
    def test_sanitize_excel_cell_leading_whitespace_and_newline_payloads(self):
        from app.services.excel_report_service import sanitize_excel_cell

        dangerous_payloads = [
            "=SUM(A1:A2)",
            "+1+1",
            "-2+3",
            "@SUM(1,2)",
            "\t=1+1",
            "\r=1+1",
            "\n=1+1",
            " =1+1",
            "   +cmd|' /C calc'!A0",
            "  \t -1+1",
            " \n\r @HYPERLINK(\"http://evil\")",
            "\nnormal_after_newline",
        ]
        for payload in dangerous_payloads:
            sanitized = sanitize_excel_cell(payload)
            self.assertEqual(sanitized, f"'{payload}", f"Failed to escape payload: {payload!r}")

        self.assertEqual(sanitize_excel_cell("  normal text"), "  normal text")
        self.assertEqual(sanitize_excel_cell("KMA Hub 2026"), "KMA Hub 2026")
        self.assertEqual(sanitize_excel_cell(None), "")
        self.assertEqual(sanitize_excel_cell(42), 42)

    def test_face_ai_embedding_cache_invalidates_on_url_change_and_prefers_db(self):
        from unittest.mock import patch
        from app.services import face_ai

        uid = f"face_cache_u_{self.tag}"
        vec_a = [0.1] * 512
        vec_b = [0.2] * 512
        vec_db = [0.9] * 512

        face_ai.invalidate_embedding_cache(uid)
        try:
            with patch.object(
                face_ai,
                "extract_embedding_from_image_hook",
                side_effect=lambda url: vec_a if url.endswith("v1.jpg") else vec_b,
            ) as mock_extract:
                # 1. Legacy/NULL DB encoding: caches by (user_id, reference_image_url)
                res1 = face_ai._get_or_extract_reference_embedding(uid, None, "/uploads/faces/v1.jpg")
                res2 = face_ai._get_or_extract_reference_embedding(uid, None, "/uploads/faces/v1.jpg")
                self.assertEqual(res1, vec_a)
                self.assertEqual(res2, vec_a)
                self.assertEqual(mock_extract.call_count, 1)

                # 2. Replacing reference_image_url immediately bypasses stale cache without manual invalidation
                res3 = face_ai._get_or_extract_reference_embedding(uid, None, "/uploads/faces/v2.jpg")
                self.assertEqual(res3, vec_b)
                self.assertEqual(mock_extract.call_count, 2)

                # 3. Fresh 512-D DB encoding is always preferred over cached value
                res4 = face_ai._get_or_extract_reference_embedding(uid, vec_db, "/uploads/faces/v2.jpg")
                self.assertEqual(res4, vec_db)
                self.assertEqual(mock_extract.call_count, 2)
        finally:
            face_ai.invalidate_embedding_cache(uid)

    def test_btc_duplicate_event_rejects_admin_locked_event(self):
        ev = self._create_temp_event(status_val="upcoming", start_offset_hours=24)
        ev.moderation_status = "locked"
        self.db.commit()

        # BTC must be rejected (403) when trying to duplicate an Admin-locked event
        r_btc = self.client.post(
            f"/api/btc/events/{ev.id}/duplicate",
            headers=_auth_header(self.btc_user),
        )
        self.assertEqual(r_btc.status_code, 403)

        # Admin is still allowed to duplicate
        r_adm = self.client.post(
            f"/api/btc/events/{ev.id}/duplicate",
            headers=_auth_header(self.admin_user),
        )
        self.assertEqual(r_adm.status_code, 200)
        cloned_id = (r_adm.json().get("data") or {}).get("event_id")
        if cloned_id:
            self.created_event_ids.append(cloned_id)

    def test_student_cancel_registration_rejects_locked_event(self):
        ev = self._create_temp_event(status_val="upcoming", start_offset_hours=24)
        self.db.add(
            EventRegistration(
                event_id=ev.id,
                user_id=self.student_user.id,
                status="registered",
                registered_at=vn_now(),
            )
        )
        ev.moderation_status = "locked"
        self.db.commit()

        r_cancel = self.client.delete(
            f"/api/events/{ev.id}/register",
            headers=_auth_header(self.student_user),
        )
        self.assertEqual(r_cancel.status_code, 400)

    def test_r2_makeup_reason_over_2000_chars_rejected(self):
        ev = self._create_temp_event(status_val="ended", start_offset_hours=-3)
        jpeg_bytes = _make_jpeg_with_exif_and_trailing_bytes()
        r = self.client.post(
            "/api/makeup/submit",
            headers=_auth_header(self.student_user),
            data={
                "event_id": ev.id,
                "check_type": "CHECKIN",
                "reason": "A" * 2001,
            },
            files=[("evidences", ("evidence.jpg", jpeg_bytes, "image/jpeg"))],
        )
        self.assertEqual(r.status_code, 400)
        self.assertIn("2000", r.json().get("detail", ""))

    def test_r2_attendance_extreme_gps_distance_and_accuracy_persists_without_overflow(self):
        from types import SimpleNamespace
        from unittest.mock import patch
        from app.models.models import AttendanceChallenge
        from app.routers import attendance as att_router

        ev = self._create_temp_event(status_val="ongoing", start_offset_hours=0)
        ev.latitude = 20.9806
        ev.longitude = 105.7962
        ev.attendance_mode = "gps_only"
        self.db.add(
            EventRegistration(
                event_id=ev.id,
                user_id=self.student_user.id,
                status="registered",
                registered_at=vn_now(),
            )
        )
        nonce = f"r2nonce_{self.tag}"
        self.db.add(
            AttendanceChallenge(
                nonce=nonce,
                event_id=ev.id,
                user_id=self.student_user.id,
                check_type="CHECKIN",
                direction="LEFT",
                qr_verified=False,
                attempt_count=2,
                expires_at=vn_now() + timedelta(seconds=60),
                created_at=vn_now(),
            )
        )
        self.db.commit()

        # Distinct valid JPEG frames so anti-replay check passes
        img1 = Image.new("RGB", (64, 64), color=(10, 40, 200))
        buf1 = io.BytesIO()
        img1.save(buf1, format="JPEG")
        img2 = Image.new("RGB", (64, 64), color=(210, 50, 20))
        buf2 = io.BytesIO()
        img2.save(buf2, format="JPEG")

        fake_outcome = SimpleNamespace(
            action="VALID",
            face_valid=True,
            liveness_passed=True,
            match_percent=92.5,
            raw_cosine=0.72,
            liveness_score=0.95,
            fas_score=0.91,
            reason="OK",
        )

        with patch.object(att_router, "verify_attendance_faces_onnx", return_value=fake_outcome):
            r = self.client.post(
                "/api/attendance/verify",
                headers={
                    **_auth_header(self.student_user),
                    "User-Agent": "Mozilla/5.0 (Linux; Android 14; Pixel 8) Mobile",
                },
                data={
                    "event_id": ev.id,
                    "check_type": "CHECKIN",
                    "session_nonce": nonce,
                    "user_latitude": "-20.9806",
                    "user_longitude": "-74.2038",
                    "gps_accuracy": "999999999.5",
                },
                files=[
                    ("face_image", ("f1.jpg", buf1.getvalue(), "image/jpeg")),
                    ("face_image_2", ("f2.jpg", buf2.getvalue(), "image/jpeg")),
                ],
            )

        self.assertEqual(r.status_code, 200, r.text)
        body = r.json()
        if body.get("captured_image_url"):
            self.created_upload_urls.append(body["captured_image_url"])
        if body.get("frame2_image_url"):
            self.created_upload_urls.append(body["frame2_image_url"])

        self.assertEqual(body["validation_status"], "INVALID")
        self.assertGreater(float(body["distance_meters"]), 10_000_000.0)
        self.assertEqual(float(body["gps_accuracy"]), 999999.99)

        self.db.rollback()
        persisted = (
            self.db.query(Attendance)
            .filter(Attendance.event_id == ev.id, Attendance.user_id == self.student_user.id)
            .first()
        )
        self.assertIsNotNone(persisted)
        self.assertEqual(persisted.validation_status, "INVALID")
        self.assertGreater(float(persisted.distance_meters), 10_000_000.0)
        self.assertEqual(float(persisted.gps_accuracy), 999999.99)

    def test_r2_is_jti_revoked_reuses_passed_db_session(self):
        from datetime import timezone
        from unittest.mock import patch
        from app.models.models import RevokedToken
        from app.services.rate_limiter import is_jti_revoked

        test_jti = f"r2_jti_{self.tag}"
        exp_dt = datetime.now(timezone.utc).replace(tzinfo=None) + timedelta(minutes=10)
        self.db.add(RevokedToken(jti=test_jti, expires_at=exp_dt))
        self.db.commit()
        token_denylist.clear()

        try:
            with patch(
                "app.core.database.SessionLocal",
                side_effect=AssertionError("SessionLocal must not be opened when db is passed"),
            ):
                self.assertTrue(is_jti_revoked(test_jti, db=self.db))
        finally:
            token_denylist.clear()
            self.db.query(RevokedToken).filter(RevokedToken.jti == test_jti).delete(synchronize_session=False)
            self.db.commit()

    def test_r2_admin_update_user_rejects_self_password_change(self):
        r = self.client.put(
            f"/api/admin/users/{self.admin_user.id}",
            headers=_auth_header(self.admin_user),
            json={"password": "NewAdminPass@2026"},
        )
        self.assertEqual(r.status_code, 400)
        self.assertIn("/auth/change-password", r.json().get("detail", ""))
        self.assertEqual(
            r.headers.get("permissions-policy"),
            "camera=(self), geolocation=(self), microphone=()",
        )

    def test_r2_system_config_service_handles_inf_and_nan_safely(self):
        from types import SimpleNamespace
        from unittest.mock import MagicMock
        from app.services.system_config_service import get_runtime_config

        fake_rows = [
            SimpleNamespace(config_key="face_threshold_percent", config_value="inf"),
            SimpleNamespace(config_key="default_radius", config_value="nan"),
            SimpleNamespace(config_key="max_gps_acc", config_value="-inf"),
            SimpleNamespace(config_key="checkin_window_before", config_value="1e500"),
            SimpleNamespace(config_key="hk1_start_month", config_value="nan"),
        ]
        mock_db = MagicMock()
        mock_db.query.return_value.all.return_value = fake_rows

        cfg = get_runtime_config(mock_db)
        self.assertGreaterEqual(cfg["face_threshold_percent"], 50.0)
        self.assertLessEqual(cfg["face_threshold_percent"], 60.0)
        self.assertGreaterEqual(cfg["default_radius"], 20)
        self.assertLessEqual(cfg["default_radius"], 500)
        self.assertEqual(cfg["max_gps_acc"], 100.0)
        self.assertGreaterEqual(cfg["checkin_window_before"], 5)
        self.assertEqual(cfg["hk1_start_month"], 8)

    def test_r3_token_denylist_fail_closed_and_bounded_cache_on_db_hit(self):
        from datetime import timezone
        import time
        from types import SimpleNamespace
        from unittest.mock import MagicMock
        from app.services.rate_limiter import TokenDenylist

        dl = TokenDenylist(max_entries=500)

        # 1. Fail-closed on DB error (must treat token as revoked and NOT pollute cache)
        broken_db = MagicMock()
        broken_db.query.side_effect = RuntimeError("MySQL connection lost")
        self.assertTrue(dl._check_db_revoked("jti_db_err", db=broken_db))
        self.assertTrue(dl.is_revoked("jti_db_err", db=broken_db))
        self.assertNotIn("jti_db_err", dl._revoked)

        # 2. Bounded RAM cache on DB hit (never exceeds max_entries)
        future_exp = time.time() + 3600.0
        for i in range(dl.max_entries):
            dl._revoked[f"seed_jti_{i}"] = future_exp
        self.assertEqual(len(dl._revoked), dl.max_entries)

        hit_row = SimpleNamespace(
            expires_at=datetime.now(timezone.utc).replace(tzinfo=None) + timedelta(minutes=30)
        )
        hit_db = MagicMock()
        hit_db.query.return_value.filter.return_value.first.return_value = hit_row

        self.assertTrue(dl.is_revoked("jti_from_db_hit", db=hit_db))
        self.assertIn("jti_from_db_hit", dl._revoked)
        self.assertLessEqual(len(dl._revoked), dl.max_entries)

    def test_r3_attendance_frame2_columns_and_cross_event_replay_blocked(self):
        from types import SimpleNamespace
        from unittest.mock import patch
        from app.models.models import AttendanceChallenge
        from app.routers import attendance as att_router

        self.assertTrue(hasattr(Attendance, "frame2_sha256"))
        self.assertTrue(hasattr(Attendance, "frame2_phash"))

        def _make_patterned_jpeg(seed_mode: int) -> bytes:
            img = Image.new("RGB", (64, 64))
            px = img.load()
            for y in range(64):
                for x in range(64):
                    if seed_mode == 1:
                        v = (x * 4) % 256
                        px[x, y] = (v, (y * 4) % 256, (x + y) * 2 % 256)
                    elif seed_mode == 2:
                        v = 255 if ((x // 8) + (y // 8)) % 2 == 0 else 20
                        px[x, y] = (v, 255 - v, (x * 3) % 256)
                    else:
                        v = 250 if (x < 32 and y >= 32) or (x >= 32 and y < 32) else 15
                        px[x, y] = ((y * 4) % 256, v, 255 - (x * 4) % 256)
            buf = io.BytesIO()
            img.save(buf, format="JPEG", quality=92)
            return buf.getvalue()

        f1_bytes = _make_patterned_jpeg(1)
        f2_bytes = _make_patterned_jpeg(2)
        f3_bytes = _make_patterned_jpeg(3)

        ev1 = self._create_temp_event(status_val="ongoing", start_offset_hours=0)
        ev2 = self._create_temp_event(status_val="ongoing", start_offset_hours=0)
        for ev in (ev1, ev2):
            ev.latitude = 20.9806
            ev.longitude = 105.7962
            ev.attendance_mode = "gps_only"
            self.db.add(
                EventRegistration(
                    event_id=ev.id,
                    user_id=self.student_user.id,
                    status="registered",
                    registered_at=vn_now(),
                )
            )

        nonce1 = f"r3n1_{self.tag}"
        nonce2 = f"r3n2_{self.tag}"
        for nonce, ev in ((nonce1, ev1), (nonce2, ev2)):
            self.db.add(
                AttendanceChallenge(
                    nonce=nonce,
                    event_id=ev.id,
                    user_id=self.student_user.id,
                    check_type="CHECKIN",
                    direction="LEFT",
                    qr_verified=False,
                    attempt_count=0,
                    expires_at=vn_now() + timedelta(seconds=60),
                    created_at=vn_now(),
                )
            )
        self.db.commit()

        fake_outcome = SimpleNamespace(
            action="VALID",
            face_valid=True,
            liveness_passed=True,
            match_percent=93.0,
            raw_cosine=0.74,
            liveness_score=0.96,
            fas_score=0.92,
            reason="OK",
        )
        headers = {
            **_auth_header(self.student_user),
            "User-Agent": "Mozilla/5.0 (Linux; Android 14; Pixel 8) Mobile",
        }

        with patch.object(att_router, "verify_attendance_faces_onnx", return_value=fake_outcome):
            r1 = self.client.post(
                "/api/attendance/verify",
                headers=headers,
                data={
                    "event_id": ev1.id,
                    "check_type": "CHECKIN",
                    "session_nonce": nonce1,
                    "user_latitude": "20.9806",
                    "user_longitude": "105.7962",
                    "gps_accuracy": "10.0",
                },
                files=[
                    ("face_image", ("f1.jpg", f1_bytes, "image/jpeg")),
                    ("face_image_2", ("f2.jpg", f2_bytes, "image/jpeg")),
                ],
            )
            self.assertEqual(r1.status_code, 200, r1.text)
            b1 = r1.json()
            if b1.get("captured_image_url"):
                self.created_upload_urls.append(b1["captured_image_url"])
            if b1.get("frame2_image_url"):
                self.created_upload_urls.append(b1["frame2_image_url"])
            self.assertEqual(b1["validation_status"], "VALID")

            self.db.rollback()
            att1 = (
                self.db.query(Attendance)
                .filter(Attendance.event_id == ev1.id, Attendance.user_id == self.student_user.id)
                .first()
            )
            self.assertIsNotNone(att1)
            self.assertTrue(att1.frame2_sha256)
            self.assertTrue(att1.frame2_phash)

            # Reuse Frame 2 (f2_bytes) with a brand new Frame 1 (f3_bytes) on a different event
            r2 = self.client.post(
                "/api/attendance/verify",
                headers=headers,
                data={
                    "event_id": ev2.id,
                    "check_type": "CHECKIN",
                    "session_nonce": nonce2,
                    "user_latitude": "20.9806",
                    "user_longitude": "105.7962",
                    "gps_accuracy": "10.0",
                },
                files=[
                    ("face_image", ("f3.jpg", f3_bytes, "image/jpeg")),
                    ("face_image_2", ("f2_reused.jpg", f2_bytes, "image/jpeg")),
                ],
            )
            self.assertEqual(r2.status_code, 200, r2.text)
            b2 = r2.json()
            if b2.get("captured_image_url"):
                self.created_upload_urls.append(b2["captured_image_url"])
            if b2.get("frame2_image_url"):
                self.created_upload_urls.append(b2["frame2_image_url"])
            self.assertEqual(b2["validation_status"], "INVALID")
            self.assertFalse(b2["is_valid"])
            self.assertIn("trùng lặp", b2.get("message", ""))

    def test_r3_makeup_duplicate_evidence_check_does_not_lock_cross_user_rows(self):
        import inspect
        from unittest.mock import MagicMock
        from app.routers.makeup import _check_duplicate_evidence_hashes

        sig = inspect.signature(_check_duplicate_evidence_hashes)
        self.assertNotIn("for_update", sig.parameters)

        mock_db = MagicMock()
        mock_query = mock_db.query.return_value
        mock_joined = mock_query.join.return_value
        mock_filtered = mock_joined.filter.return_value
        mock_filtered.first.return_value = None
        mock_filtered.all.return_value = []
        mock_filtered.with_for_update.side_effect = AssertionError(
            "Cross-user FOR UPDATE must not be called in _check_duplicate_evidence_hashes"
        )

        _check_duplicate_evidence_hashes(mock_db, "ev_test", "user_1", {"a" * 64})
        mock_filtered.with_for_update.assert_not_called()

    def test_r4_compute_yaw_ratio_invariant_to_2d_inplane_tilt(self):
        import math
        import numpy as np
        from app.services.face_ai import compute_yaw_ratio

        kps_frontal = np.array(
            [
                [100.0, 100.0],  # left eye
                [200.0, 100.0],  # right eye
                [150.0, 145.0],  # nose
                [115.0, 185.0],  # left mouth
                [185.0, 185.0],  # right mouth
            ],
            dtype=np.float32,
        )
        yaw_frontal = compute_yaw_ratio(kps_frontal)
        self.assertAlmostEqual(yaw_frontal, 0.5, places=4)

        pivot = np.array([150.0, 145.0], dtype=np.float32)
        for deg in (-15.0, 15.0):
            rad = math.radians(deg)
            rot = np.array(
                [[math.cos(rad), -math.sin(rad)], [math.sin(rad), math.cos(rad)]],
                dtype=np.float32,
            )
            kps_tilted = ((kps_frontal - pivot) @ rot.T) + pivot
            yaw_tilted = compute_yaw_ratio(kps_tilted)
            self.assertLess(
                abs(yaw_tilted - yaw_frontal),
                0.01,
                f"2D tilt by {deg}° shifted yaw by {abs(yaw_tilted - yaw_frontal):.4f}",
            )

        # Verify a genuine horizontal head turn still shifts yaw clearly (> 0.065)
        kps_turned = kps_frontal.copy()
        kps_turned[2, 0] += 15.0
        self.assertGreater(compute_yaw_ratio(kps_turned) - yaw_frontal, 0.065)

    def test_r4_schema_sql_includes_revoked_tokens_and_frame2_columns(self):
        schema_path = os.path.realpath(
            os.path.join(os.path.dirname(__file__), "..", "..", "database", "schema.sql")
        )
        self.assertTrue(os.path.isfile(schema_path), f"Missing schema.sql at {schema_path}")
        with open(schema_path, "r", encoding="utf-8") as fh:
            sql_text = fh.read()

        self.assertIn("DROP TABLE IF EXISTS `revoked_tokens`;", sql_text)
        self.assertIn("CREATE TABLE `revoked_tokens`", sql_text)
        self.assertIn("`distance_meters` DECIMAL(10, 2)", sql_text)
        self.assertIn("`frame2_sha256` VARCHAR(64)", sql_text)
        self.assertIn("`frame2_phash` VARCHAR(16)", sql_text)
        self.assertIn("INDEX `idx_att_frame2_sha256` (`frame2_sha256`)", sql_text)
        self.assertIn(
            "UNIQUE KEY `uk_att_event_user_phase` (`event_id`, `user_id`, `check_type`)",
            sql_text,
        )

        for removed_idx in (
            "`idx_users_username`",
            "`idx_users_student_code`",
            "`idx_cat_code`",
            "`idx_cfg_key`",
            "`idx_reg_user`",
            "`idx_att_event_user`",
            "`idx_login_time`",
        ):
            self.assertNotIn(removed_idx, sql_text, f"Redundant index {removed_idx} should be removed")

    def test_r4_admin_update_user_blocks_demoting_btc_with_owned_events(self):
        ev = self._create_temp_event()
        admin_headers = _auth_header(self.admin_user)

        # 1. Demoting BTC who owns an event to student must be rejected (HTTP 400)
        r_demote = self.client.put(
            f"/api/admin/users/{self.btc_user.id}",
            headers=admin_headers,
            json={"role": "student"},
        )
        self.assertEqual(r_demote.status_code, 400, r_demote.text)

        # 2. Updating BTC full_name must sync Event.organizer_name
        new_btc_name = f"CLB Security Updated {self.tag}"
        r_rename = self.client.put(
            f"/api/admin/users/{self.btc_user.id}",
            headers=admin_headers,
            json={"full_name": new_btc_name},
        )
        self.assertEqual(r_rename.status_code, 200, r_rename.text)
        self.db.rollback()
        ev_refreshed = self.db.query(Event).filter(Event.id == ev.id).first()
        self.assertEqual(ev_refreshed.organizer_name, new_btc_name)

        # 3. Promoting a student with active registration to BTC clears registration, syncs seats, and clears academic fields
        stu_row = self.db.query(User).filter(User.id == self.student_user.id).first()
        stu_row.class_name = "AT20A"
        stu_row.cohort = "AT20"
        stu_row.faculty = "An toàn thông tin"
        reg = EventRegistration(event_id=ev.id, user_id=stu_row.id, status="registered")
        self.db.add(reg)
        ev_refreshed.current_seats = 1
        self.db.commit()

        r_promote = self.client.put(
            f"/api/admin/users/{stu_row.id}",
            headers=admin_headers,
            json={"role": "btc"},
        )
        self.assertEqual(r_promote.status_code, 200, r_promote.text)
        self.db.rollback()
        remaining_reg = (
            self.db.query(EventRegistration)
            .filter(EventRegistration.event_id == ev.id, EventRegistration.user_id == stu_row.id)
            .first()
        )
        self.assertIsNone(remaining_reg)
        ev_after = self.db.query(Event).filter(Event.id == ev.id).first()
        self.assertEqual(ev_after.current_seats, 0)
        stu_after = self.db.query(User).filter(User.id == stu_row.id).first()
        self.assertEqual(stu_after.role, "btc")
        self.assertIsNone(stu_after.class_name)
        self.assertIsNone(stu_after.cohort)
        self.assertIsNone(stu_after.faculty)

    # ------------------------------------------------------------------
    # Track 2 Regression Tests: Agendas DoS, Makeup AC-05, Forensic Immutability,
    # Role Transition Cleanup & Role-Scoped Direct Notifications
    # ------------------------------------------------------------------
    def test_t2_agendas_max_length_and_order_index_validation(self):
        btc_headers = _auth_header(self.btc_user)
        stu_headers = _auth_header(self.student_user)
        cat = self._create_temp_category(is_active=True)
        self.db.commit()

        now = vn_now()
        too_many_agendas = [
            {"time_slot": f"08:{i:02d}", "title": f"Mục {i}", "order_index": i}
            for i in range(51)
        ]
        base_payload = {
            "title": f"Agenda Cap Test {self.tag}",
            "category_id": cat.id,
            "location_name": "Hội trường KMA",
            "latitude": 20.9808,
            "longitude": 105.7962,
            "radius_meters": 100,
            "start_time": (now + timedelta(hours=3)).isoformat(),
            "end_time": (now + timedelta(hours=5)).isoformat(),
            "registration_deadline": (now + timedelta(hours=2)).isoformat(),
            "drl_points": 5,
            "max_seats": 30,
            "attendance_mode": "kiosk_qr",
            "agendas": too_many_agendas,
        }
        r_create = self.client.post("/api/btc/events", headers=btc_headers, json=base_payload)
        self.assertEqual(r_create.status_code, 422, r_create.text)

        bad_order_payload = {
            **base_payload,
            "agendas": [{"time_slot": "08:00", "title": "Bad Index", "order_index": 1001}],
        }
        r_bad_idx = self.client.post("/api/btc/events", headers=btc_headers, json=bad_order_payload)
        self.assertEqual(r_bad_idx.status_code, 422, r_bad_idx.text)

        ev = self._create_temp_event(status_val="upcoming", start_offset_hours=4)
        self.db.add(EventAgenda(event_id=ev.id, time_slot="08:00", title="Khai mạc", order_index=1))
        self.db.commit()

        r_update = self.client.put(
            f"/api/btc/events/{ev.id}",
            headers=btc_headers,
            json={"agendas": too_many_agendas},
        )
        self.assertEqual(r_update.status_code, 422, r_update.text)

        # GET /api/events omits agendas while GET /api/events/{id} includes them
        r_list = self.client.get("/api/events", headers=stu_headers)
        self.assertEqual(r_list.status_code, 200)
        listed = next((item for item in r_list.json() if item["id"] == ev.id), None)
        self.assertIsNotNone(listed)
        self.assertEqual(listed["agendas"], [])

        r_detail = self.client.get(f"/api/events/{ev.id}", headers=stu_headers)
        self.assertEqual(r_detail.status_code, 200)
        self.assertEqual(len(r_detail.json()["agendas"]), 1)

    def test_t2_evaluate_makeup_window_blocks_during_checkout_and_opens_after(self):
        from app.services.time_engine import evaluate_makeup_window

        end_time = datetime(2026, 6, 1, 10, 0, 0)

        # At exact end_time -> event not ended yet
        res_at_end = evaluate_makeup_window(end_time, now=end_time, allowed_hours_after_end=24, checkout_window_after=30)
        self.assertFalse(res_at_end["allowed"])
        self.assertEqual(res_at_end["code"], "EVENT_NOT_ENDED")

        # Inside (end_time, end_time + 30m] -> blocked during direct check-out window
        for mins in (1, 15, 30):
            res_during = evaluate_makeup_window(
                end_time,
                now=end_time + timedelta(minutes=mins),
                allowed_hours_after_end=24,
                checkout_window_after=30,
            )
            self.assertFalse(res_during["allowed"], f"Should block at +{mins}m")
            self.assertEqual(res_during["code"], "CHECKOUT_WINDOW_ACTIVE")

        # Strictly after checkout_close (+30m 1s / +31m) -> allowed
        res_open = evaluate_makeup_window(
            end_time,
            now=end_time + timedelta(minutes=30, seconds=1),
            allowed_hours_after_end=24,
            checkout_window_after=30,
        )
        self.assertTrue(res_open["allowed"])
        self.assertEqual(res_open["code"], "OPEN_WITHIN_WINDOW")

        # Custom checkout_window_after=45
        res_custom_block = evaluate_makeup_window(
            end_time,
            now=end_time + timedelta(minutes=45),
            allowed_hours_after_end=24,
            checkout_window_after=45,
        )
        self.assertFalse(res_custom_block["allowed"])
        res_custom_open = evaluate_makeup_window(
            end_time,
            now=end_time + timedelta(minutes=46),
            allowed_hours_after_end=24,
            checkout_window_after=45,
        )
        self.assertTrue(res_custom_open["allowed"])

        # AC-05: Approving makeup must NOT overwrite a live PENDING_REVIEW Attendance row (409)
        ev = self._create_temp_event(status_val="ended", start_offset_hours=-4)
        self.db.add(EventRegistration(event_id=ev.id, user_id=self.student_user.id, status="registered"))
        self.db.add(
            Attendance(
                event_id=ev.id,
                user_id=self.student_user.id,
                check_type="CHECKIN",
                is_valid=False,
                validation_status="PENDING_REVIEW",
                note="Đang chờ duyệt trực tiếp",
            )
        )
        mk = MakeupRequest(
            event_id=ev.id,
            user_id=self.student_user.id,
            check_type="CHECKIN",
            reason="Xin duyệt bù kiểm thử AC-05",
            status="PENDING_REVIEW",
        )
        self.db.add(mk)
        self.db.commit()
        self.db.refresh(mk)

        r_review = self.client.post(
            f"/api/btc/makeup/{mk.id}/review",
            headers=_auth_header(self.btc_user),
            json={"status": "APPROVED", "review_note": "Thử ghi đè"},
        )
        self.assertEqual(r_review.status_code, 409, r_review.text)

    def test_t2_btc_reject_attendance_blocks_mutating_invalid_row(self):
        btc_headers = _auth_header(self.btc_user)
        admin_headers = _auth_header(self.admin_user)
        ev = self._create_temp_event(status_val="ongoing", start_offset_hours=0)
        self.db.add(EventRegistration(event_id=ev.id, user_id=self.student_user.id, status="registered"))
        att = Attendance(
            event_id=ev.id,
            user_id=self.student_user.id,
            check_type="CHECKIN",
            is_valid=False,
            validation_status="INVALID",
            note="Phát hiện phát lại ảnh xác thực",
        )
        self.db.add(att)
        self.db.commit()
        self.db.refresh(att)

        r_btc_reject = self.client.post(
            f"/api/btc/attendance/{att.id}/reject",
            headers=btc_headers,
            json={"reason": "Cố tình ghi đè INVALID"},
        )
        self.assertEqual(r_btc_reject.status_code, 409, r_btc_reject.text)

        r_admin_reject = self.client.post(
            f"/api/btc/attendance/{att.id}/reject",
            headers=admin_headers,
            json={"reason": "Cố tình ghi đè INVALID"},
        )
        self.assertEqual(r_admin_reject.status_code, 409, r_admin_reject.text)

        r_bulk_reject = self.client.post(
            "/api/btc/attendance/bulk-review",
            headers=btc_headers,
            json={"attendance_ids": [att.id], "action": "reject", "reason": "Bulk reject INVALID"},
        )
        self.assertEqual(r_bulk_reject.status_code, 200, r_bulk_reject.text)
        self.assertEqual(r_bulk_reject.json()["succeeded_count"], 0)
        self.assertEqual(r_bulk_reject.json()["skipped_count"], 1)

        self.db.rollback()
        persisted = self.db.query(Attendance).filter(Attendance.id == att.id).first()
        self.assertEqual(persisted.validation_status, "INVALID")

    def test_t2_student_promotion_sets_reviewer_id_and_preserves_ended_registration(self):
        admin_headers = _auth_header(self.admin_user)

        # Past event whose persisted DB status is still 'upcoming' (effective status == 'ended')
        ended_ev = self._create_temp_event(status_val="upcoming", start_offset_hours=-5)
        upcoming_ev = self._create_temp_event(status_val="upcoming", start_offset_hours=5)

        self.db.add(EventRegistration(event_id=ended_ev.id, user_id=self.student_user.id, status="registered"))
        self.db.add(EventRegistration(event_id=upcoming_ev.id, user_id=self.student_user.id, status="registered"))
        ended_ev.current_seats = 1
        upcoming_ev.current_seats = 1

        mk = MakeupRequest(
            event_id=ended_ev.id,
            user_id=self.student_user.id,
            check_type="CHECKIN",
            reason="Đơn bù chờ duyệt trước khi thăng cấp BTC",
            status="PENDING_REVIEW",
        )
        self.db.add(mk)
        self.db.commit()
        self.db.refresh(mk)

        # Promote student -> btc while also passing student_code (must still be cleared to None)
        r_promote = self.client.put(
            f"/api/admin/users/{self.student_user.id}",
            headers=admin_headers,
            json={"role": "btc", "student_code": self.student_user.student_code},
        )
        self.assertEqual(r_promote.status_code, 200, r_promote.text)

        self.db.rollback()
        mk_after = self.db.query(MakeupRequest).filter(MakeupRequest.id == mk.id).first()
        self.assertEqual(mk_after.status, "REJECTED")
        self.assertEqual(mk_after.reviewer_id, self.admin_user.id)
        self.assertIsNotNone(mk_after.reviewed_at)

        ended_reg = (
            self.db.query(EventRegistration)
            .filter(EventRegistration.event_id == ended_ev.id, EventRegistration.user_id == self.student_user.id)
            .first()
        )
        upcoming_reg = (
            self.db.query(EventRegistration)
            .filter(EventRegistration.event_id == upcoming_ev.id, EventRegistration.user_id == self.student_user.id)
            .first()
        )
        self.assertIsNotNone(ended_reg, "Ended event registration must be preserved on promotion")
        self.assertIsNone(upcoming_reg, "Upcoming event registration must be removed on promotion")

        upcoming_ev_after = self.db.query(Event).filter(Event.id == upcoming_ev.id).first()
        self.assertEqual(upcoming_ev_after.current_seats, 0)

        user_after = self.db.query(User).filter(User.id == self.student_user.id).first()
        self.assertEqual(user_after.role, "btc")
        self.assertIsNone(user_after.student_code)

    def test_t2_demoted_student_does_not_see_former_btc_direct_notifications(self):
        admin_headers = _auth_header(self.admin_user)
        # Long username (>20 chars) also verifies candidate_sc length guard on btc -> student demotion
        long_btc_username = f"btc_demote_long_user_{self.tag}"
        btc_temp = self._create_temp_user(
            "btc",
            long_btc_username,
            get_password_hash(self.pw_plain),
        )
        self.db.flush()

        btc_direct = Notification(
            user_id=btc_temp.id,
            target_role="btc",
            title="Thông báo riêng dành cho BTC",
            content="Chỉ hiển thị khi tài khoản còn là BTC.",
            type="warning",
            link="/btc/attendance",
            created_at=vn_now(),
        )
        all_direct = Notification(
            user_id=btc_temp.id,
            target_role="all",
            title="Thông báo chung hệ thống",
            content="Hiển thị cho mọi vai trò của tài khoản.",
            type="info",
            link="/",
            created_at=vn_now(),
        )
        self.db.add_all([btc_direct, all_direct])
        self.db.commit()
        self.db.refresh(btc_direct)
        self.db.refresh(all_direct)

        r_as_btc = self.client.get("/api/notifications", headers=_auth_header(btc_temp))
        self.assertEqual(r_as_btc.status_code, 200, r_as_btc.text)
        btc_ids = [item["id"] for item in r_as_btc.json()]
        self.assertIn(btc_direct.id, btc_ids)
        self.assertIn(all_direct.id, btc_ids)

        r_demote = self.client.put(
            f"/api/admin/users/{btc_temp.id}",
            headers=admin_headers,
            json={"role": "student"},
        )
        self.assertEqual(r_demote.status_code, 200, r_demote.text)

        self.db.rollback()
        demoted_user = self.db.query(User).filter(User.id == btc_temp.id).first()
        self.assertEqual(demoted_user.role, "student")
        self.assertIsNone(demoted_user.student_code)

        r_as_student = self.client.get("/api/notifications", headers=_auth_header(demoted_user))
        self.assertEqual(r_as_student.status_code, 200, r_as_student.text)
        stu_ids = [item["id"] for item in r_as_student.json()]
        self.assertNotIn(btc_direct.id, stu_ids)
        self.assertIn(all_direct.id, stu_ids)

    # ------------------------------------------------------------------
    # T3: Track A Backend Security, Validation & Organizer Notification Regressions
    # ------------------------------------------------------------------
    def test_t3_validation_422_handles_non_utf8_bytes_and_never_echoes_password(self):
        # 1. Non-UTF-8 raw bytes must return clean 422 JSON (never HTTP 500) with no 'input' field
        r_bin = self.client.post(
            "/api/auth/login",
            content=b"\xff\xfe\x80\x81invalid-json-payload",
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(r_bin.status_code, 422, r_bin.text)
        self.assertEqual(r_bin.headers.get("cache-control"), "no-store")
        for err in r_bin.json().get("detail", []):
            self.assertNotIn("input", err)

        # 2. Content-Type: text/plain carrying a password must NEVER echo raw body in 422 response
        secret_pw = f"UltraSecretPlainPw_{self.tag}_999"
        r_plain = self.client.post(
            "/api/auth/login",
            content=f'{{"username":"admin","password":"{secret_pw}"}}'.encode("utf-8"),
            headers={"Content-Type": "text/plain"},
        )
        self.assertEqual(r_plain.status_code, 422, r_plain.text)
        self.assertNotIn(secret_pw, r_plain.text)
        for err in r_plain.json().get("detail", []):
            self.assertNotIn("input", err)

        # 3. Custom Pydantic validator Exception in ctx is cleanly stringified (422, no 500, no password echo)
        too_long_pw = ("MậtKhẩuSiêuDài_" + self.tag) * 6  # >72 UTF-8 bytes
        r_pw = self.client.post(
            "/api/auth/change-password",
            headers=_auth_header(self.student_user),
            json={"old_password": self.pw_plain, "new_password": too_long_pw},
        )
        self.assertEqual(r_pw.status_code, 422, r_pw.text)
        self.assertNotIn(too_long_pw, r_pw.text)
        self.assertNotIn(self.pw_plain, r_pw.text)
        for err in r_pw.json().get("detail", []):
            self.assertNotIn("input", err)

        # 4. SecurityAndSizeGuardMiddleware returns 403 (not 401/413) for must_change_password >64KB elevated upload
        gated_student = self._create_temp_user(
            "student",
            f"stu_mcp_{self.tag}",
            get_password_hash(self.pw_plain),
            student_code=f"MC{self.tag.upper()[:6]}",
            must_change_password=True,
        )
        self.db.commit()
        r_mcp = self.client.post(
            "/api/makeup/submit",
            headers={**_auth_header(gated_student), "Content-Type": "application/octet-stream"},
            content=b"A" * (70 * 1024),
        )
        self.assertEqual(r_mcp.status_code, 403, r_mcp.text)

    def test_t3_system_config_rejects_impossible_makeup_window(self):
        admin_headers = _auth_header(self.admin_user)
        base_payload = {
            "face_threshold_percent": 55.0,
            "default_radius": 50,
            "max_gps_acc": 100.0,
            "checkin_window_before": 30,
            "checkin_window_after": 30,
            "checkout_window_before": 30,
            "hk1_start_month": 8,
            "hk1_end_month": 12,
        }

        # Equal boundary (60 min == 1 hour * 60 -> 0-second makeup window) must be rejected with 422
        r_eq = self.client.put(
            "/api/admin/system-config",
            headers=admin_headers,
            json={**base_payload, "checkout_window_after": 60, "makeup_hours_after_end": 1},
        )
        self.assertEqual(r_eq.status_code, 422, r_eq.text)
        for err in r_eq.json().get("detail", []):
            self.assertNotIn("input", err)

        # Exceeding boundary (120 min > 1 hour * 60) must also be rejected with 422
        r_gt = self.client.put(
            "/api/admin/system-config",
            headers=admin_headers,
            json={**base_payload, "checkout_window_after": 120, "makeup_hours_after_end": 1},
        )
        self.assertEqual(r_gt.status_code, 422, r_gt.text)

        # Strictly smaller (59 min < 1 hour * 60) satisfies the schema invariant
        from app.schemas.schemas import SystemConfigUpdate

        valid_cfg = SystemConfigUpdate(**base_payload, checkout_window_after=59, makeup_hours_after_end=1)
        self.assertEqual(valid_cfg.checkout_window_after, 59)
        self.assertEqual(valid_cfg.makeup_hours_after_end, 1)

    def test_t3_admin_organizer_receives_direct_makeup_notification(self):
        from app.models.models import MakeupEvidence

        # Create an event organized directly by Admin that ended 3 hours ago (inside makeup window)
        now = vn_now()
        ev = self._create_temp_event(status_val="ended", start_offset_hours=-5)
        ev.organizer_id = self.admin_user.id
        ev.organizer_name = self.admin_user.full_name
        ev.start_time = now - timedelta(hours=5)
        ev.end_time = now - timedelta(hours=3)
        ev.registration_deadline = now - timedelta(hours=6)
        self.db.add(
            EventRegistration(
                event_id=ev.id,
                user_id=self.student_user.id,
                status="registered",
            )
        )
        ev.current_seats = 1
        self.db.commit()

        jpeg_bytes = _make_jpeg_with_exif_and_trailing_bytes()
        r_submit = self.client.post(
            "/api/makeup/submit",
            headers=_auth_header(self.student_user),
            data={
                "event_id": ev.id,
                "check_type": "CHECKIN",
                "reason": "Sinh viên gặp sự cố điện thoại khi check-in sự kiện do Admin tổ chức.",
            },
            files=[("evidences", ("proof_admin_ev.jpg", jpeg_bytes, "image/jpeg"))],
        )
        self.assertEqual(r_submit.status_code, 200, r_submit.text)

        # Track uploaded evidence for clean disk removal in tearDown
        self.db.rollback()
        ev_rows = (
            self.db.query(MakeupEvidence.image_url)
            .join(MakeupRequest, MakeupEvidence.makeup_request_id == MakeupRequest.id)
            .filter(MakeupRequest.event_id == ev.id)
            .all()
        )
        for (img_url,) in ev_rows:
            self.created_upload_urls.append(img_url)

        # Verify direct organizer notification uses target_role='all'
        org_notif = (
            self.db.query(Notification)
            .filter(
                Notification.user_id == self.admin_user.id,
                Notification.link == f"/btc/attendance?eventId={ev.id}",
            )
            .order_by(Notification.id.desc())
            .first()
        )
        self.assertIsNotNone(org_notif)
        self.assertEqual(org_notif.target_role, "all")

        # Also verify legacy direct 'btc' organizer notifications are visible to Admin
        legacy_btc_notif = Notification(
            user_id=self.admin_user.id,
            target_role="btc",
            title="Cảnh báo tổ chức cũ (legacy btc)",
            content=f"Thông báo tổ chức cho sự kiện {ev.id}.",
            type="warning",
            link=f"/btc/events",
            created_at=vn_now(),
        )
        self.db.add(legacy_btc_notif)
        self.db.commit()
        self.db.refresh(legacy_btc_notif)

        admin_headers = _auth_header(self.admin_user)
        r_inbox = self.client.get("/api/notifications", headers=admin_headers)
        self.assertEqual(r_inbox.status_code, 200, r_inbox.text)
        inbox_ids = [item["id"] for item in r_inbox.json()]
        self.assertIn(org_notif.id, inbox_ids)
        self.assertIn(legacy_btc_notif.id, inbox_ids)

        # Verify mark-all-read covers both 'all' and legacy 'btc' direct notifications for Admin
        r_read_all = self.client.post("/api/notifications/read-all", headers=admin_headers)
        self.assertEqual(r_read_all.status_code, 200, r_read_all.text)
        self.db.rollback()
        refreshed_legacy = self.db.query(Notification).filter(Notification.id == legacy_btc_notif.id).first()
        self.assertTrue(bool(refreshed_legacy.is_read))

    def test_p1_reviews_for_update_never_joins_users_and_normalizes_whitespace_reasons(self):
        import re
        from sqlalchemy import event as sa_event
        from app.core.database import engine

        ev = self._create_temp_event(status_val="ongoing", start_offset_hours=-1)
        self.db.add(
            EventRegistration(
                event_id=ev.id,
                user_id=self.student_user.id,
                status="registered",
            )
        )
        now = vn_now()
        att_approve = Attendance(
            event_id=ev.id,
            user_id=self.student_user.id,
            check_type="CHECKIN",
            checked_at=now,
            gps_valid=True,
            face_valid=False,
            liveness_passed=True,
            is_valid=False,
            validation_status="PENDING_REVIEW",
            note="Pending test approve",
        )
        att_reject = Attendance(
            event_id=ev.id,
            user_id=self.student_user.id,
            check_type="CHECKOUT",
            checked_at=now,
            gps_valid=True,
            face_valid=False,
            liveness_passed=True,
            is_valid=False,
            validation_status="PENDING_REVIEW",
            note="Pending test reject",
        )
        self.db.add_all([att_approve, att_reject])
        self.db.flush()

        student2 = self._create_temp_user(
            "student",
            f"sv2_{self.tag}",
            get_password_hash(self.pw_plain),
            student_code=f"T2{self.tag.upper()[:6]}",
        )
        self.db.add(
            EventRegistration(
                event_id=ev.id,
                user_id=student2.id,
                status="registered",
            )
        )
        mk = MakeupRequest(
            event_id=ev.id,
            user_id=student2.id,
            check_type="CHECKIN",
            reason="Lỗi mạng lúc check-in.",
            status="PENDING_REVIEW",
            submitted_at=now,
        )
        self.db.add(mk)
        self.db.commit()

        executed_sql: list[str] = []

        def _capture_sql(conn, cursor, statement, parameters, context, executemany):
            executed_sql.append(statement)

        sa_event.listen(engine, "before_cursor_execute", _capture_sql)
        try:
            btc_headers = _auth_header(self.btc_user)
            r_app = self.client.post(f"/api/btc/attendance/{att_approve.id}/approve", headers=btc_headers)
            self.assertEqual(r_app.status_code, 200, r_app.text)

            r_bulk_rej = self.client.post(
                "/api/btc/attendance/bulk-review",
                headers=btc_headers,
                json={"attendance_ids": [att_reject.id], "action": "reject", "reason": "   "},
            )
            self.assertEqual(r_bulk_rej.status_code, 200, r_bulk_rej.text)
            self.assertEqual(r_bulk_rej.json()["succeeded_count"], 1)

            r_mk = self.client.post(
                f"/api/btc/makeup/{mk.id}/review",
                headers=btc_headers,
                json={"status": "APPROVED", "review_note": "   "},
            )
            self.assertEqual(r_mk.status_code, 200, r_mk.text)
        finally:
            sa_event.remove(engine, "before_cursor_execute", _capture_sql)

        # Must lock attendances and makeup_requests FOR UPDATE without ever JOINing users under FOR UPDATE
        for_update_sqls = [s for s in executed_sql if re.search(r"\bFOR\s+UPDATE\b", s, re.I)]
        self.assertTrue(
            any("attendances" in s.lower() for s in for_update_sqls),
            "Expected FOR UPDATE query on attendances",
        )
        self.assertTrue(
            any("makeup_requests" in s.lower() for s in for_update_sqls),
            "Expected FOR UPDATE query on makeup_requests",
        )
        for sql in for_update_sqls:
            self.assertIsNone(
                re.search(r"\bJOIN\s+[`\"']?users[`\"']?\b", sql, re.I),
                f"AB-BA deadlock regression: FOR UPDATE query must not JOIN users: {sql}",
            )

        # Verify whitespace-only reasons normalize cleanly in audit logs and notifications
        self.db.rollback()
        bulk_audit = (
            self.db.query(AuditLog)
            .filter(
                AuditLog.actor_id == self.btc_user.id,
                AuditLog.action == "Từ chối điểm danh hàng loạt",
            )
            .order_by(AuditLog.id.desc())
            .first()
        )
        self.assertIsNotNone(bulk_audit)
        self.assertFalse(bulk_audit.detail.endswith("| Lý do: "))
        self.assertIn("Không đủ bằng chứng", bulk_audit.detail)

        mk_notif = (
            self.db.query(Notification)
            .filter(Notification.user_id == student2.id, Notification.link == "/student/makeup")
            .order_by(Notification.id.desc())
            .first()
        )
        self.assertIsNotNone(mk_notif)
        self.assertFalse(mk_notif.content.endswith(": ."))
        self.assertIn("PHÊ DUYỆT.", mk_notif.content)

    def test_p1_count_active_registrations_for_update_counts_accurately_under_lock(self):
        import re
        from sqlalchemy import event as sa_event
        from app.core.database import engine
        from app.services.event_helpers import count_active_registrations

        ev = self._create_temp_event(status_val="upcoming", start_offset_hours=3)
        student2 = self._create_temp_user(
            "student",
            f"sv_cnt_{self.tag}",
            get_password_hash(self.pw_plain),
            student_code=f"TC{self.tag.upper()[:6]}",
        )
        self.db.add_all(
            [
                EventRegistration(event_id=ev.id, user_id=self.student_user.id, status="registered"),
                EventRegistration(event_id=ev.id, user_id=student2.id, status="cancelled"),
            ]
        )
        self.db.commit()

        locked_sqls: list[str] = []

        def _capture_locked(conn, cursor, statement, parameters, context, executemany):
            locked_sqls.append(statement)

        sa_event.listen(engine, "before_cursor_execute", _capture_locked)
        try:
            locked_count = count_active_registrations(self.db, ev.id, for_update=True)
            self.db.rollback()
        finally:
            sa_event.remove(engine, "before_cursor_execute", _capture_locked)

        unlocked_count = count_active_registrations(self.db, ev.id, for_update=False)
        self.assertEqual(locked_count, 1)
        self.assertEqual(unlocked_count, 1)
        self.assertTrue(
            any(
                "event_registrations" in s.lower()
                and re.search(r"\b(FOR\s+SHARE|LOCK\s+IN\s+SHARE\s+MODE|FOR\s+UPDATE)\b", s, re.I)
                for s in locked_sqls
            ),
            f"Expected locking read on event_registrations when for_update=True, got: {locked_sqls}",
        )

    def test_p1_btc_update_event_rejects_non_owner_before_for_update_lock(self):
        import re
        from sqlalchemy import event as sa_event
        from app.core.database import engine

        ev = self._create_temp_event(status_val="upcoming", start_offset_hours=4)
        other_btc = self._create_temp_user(
            "btc",
            f"btc_other_{self.tag}",
            get_password_hash(self.pw_plain),
        )
        self.db.commit()

        executed_sql: list[str] = []

        def _capture_sql(conn, cursor, statement, parameters, context, executemany):
            executed_sql.append(statement)

        sa_event.listen(engine, "before_cursor_execute", _capture_sql)
        try:
            r_upd = self.client.put(
                f"/api/btc/events/{ev.id}",
                headers=_auth_header(other_btc),
                json={"title": "Unauthorized Update Attempt"},
            )
            self.assertEqual(r_upd.status_code, 403, r_upd.text)
        finally:
            sa_event.remove(engine, "before_cursor_execute", _capture_sql)

        for_update_sqls = [s for s in executed_sql if re.search(r"\bFOR\s+UPDATE\b", s, re.I)]
        self.assertEqual(
            for_update_sqls,
            [],
            f"Non-owner BTC update_event must reject with 403 BEFORE acquiring FOR UPDATE: {for_update_sqls}",
        )


if __name__ == "__main__":
    unittest.main(verbosity=2)
