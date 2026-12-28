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
        auth_router._LOGOUT_LIMITER.reset_all()
        btc_router._EVENT_CREATE_LIMITER.reset_all()
        btc_router._EVENT_NOTIFY_LIMITER.reset_all()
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
        # 6 failed attempts rotating across username/email/MSSV must fill canonical bucket
        for i in range(6):
            r = self.client.post(
                "/api/auth/login",
                json={"username": aliases[i % len(aliases)], "password": "wrong_password_123"},
            )
            self.assertEqual(r.status_code, 401, f"Attempt {i + 1} should return 401")

        # 7th attempt via a different alias MUST be blocked with 429
        r7 = self.client.post(
            "/api/auth/login",
            json={"username": self.student_user.email, "password": self.pw_plain},
        )
        self.assertEqual(r7.status_code, 429)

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
        self.assertEqual(len(payload.split(":")[2]), 16)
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

        # Student DRL summary report (scoped to this temp student) reflects earned 5 DRL
        r_drl = self.client.get(
            f"/api/btc/reports/drl-summary?search={self.student_user.student_code}",
            headers=btc_headers,
        )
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
        for _ in range(3):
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

        self.assertEqual(body["validation_status"], "PENDING_REVIEW")
        self.assertGreater(float(body["distance_meters"]), 10_000_000.0)
        self.assertEqual(float(body["gps_accuracy"]), 999999.99)

        self.db.rollback()
        persisted = (
            self.db.query(Attendance)
            .filter(Attendance.event_id == ev.id, Attendance.user_id == self.student_user.id)
            .first()
        )
        self.assertIsNotNone(persisted)
        self.assertEqual(persisted.validation_status, "PENDING_REVIEW")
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
        self.assertGreaterEqual(cfg["face_threshold_percent"], 0.0)
        self.assertLessEqual(cfg["face_threshold_percent"], 100.0)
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

        now_r3 = vn_now()
        ev1 = self._create_temp_event(status_val="ongoing", start_offset_hours=0)
        ev1.start_time = now_r3 - timedelta(minutes=2)
        ev1.end_time = now_r3 + timedelta(minutes=10)
        ev2 = self._create_temp_event(status_val="ongoing", start_offset_hours=0)
        ev2.start_time = now_r3 + timedelta(minutes=10)
        ev2.end_time = now_r3 + timedelta(hours=2)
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

    def test_r4_admin_update_user_reattributes_events_on_btc_demote_and_syncs_name(self):
        ev = self._create_temp_event()
        admin_headers = _auth_header(self.admin_user)

        # 1. Updating BTC full_name must sync Event.organizer_name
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

        # 2. Demoting BTC who created events succeeds (Shared BTC Workspace), re-attributing organizer_id to acting Admin while preserving organizer_name
        r_demote = self.client.put(
            f"/api/admin/users/{self.btc_user.id}",
            headers=admin_headers,
            json={"role": "student"},
        )
        self.assertEqual(r_demote.status_code, 200, r_demote.text)
        self.db.rollback()
        ev_after_demote = self.db.query(Event).filter(Event.id == ev.id).first()
        self.assertEqual(ev_after_demote.organizer_id, self.admin_user.id)
        self.assertEqual(ev_after_demote.organizer_name, new_btc_name)

        # 3. Promoting a student with active registration to BTC clears registration, syncs seats, and clears academic fields
        stu_row = self.db.query(User).filter(User.id == self.student_user.id).first()
        stu_row.class_name = "AT20A"
        stu_row.cohort = "AT20"
        stu_row.faculty = "An toàn thông tin"
        reg = EventRegistration(event_id=ev.id, user_id=stu_row.id, status="registered")
        self.db.add(reg)
        ev_after_demote.current_seats = 1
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

        # Verify makeup notification is broadcast to shared BTC+Admin workspace (user_id=None, target_role='btc')
        org_notif = (
            self.db.query(Notification)
            .filter(
                Notification.user_id.is_(None),
                Notification.event_id == ev.id,
                Notification.link == f"/btc/attendance?eventId={ev.id}",
            )
            .order_by(Notification.id.desc())
            .first()
        )
        self.assertIsNotNone(org_notif)
        self.assertEqual(org_notif.target_role, "btc")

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

        # Shared BTC Workspace: another BTC CAN update unlocked events
        r_ok = self.client.put(
            f"/api/btc/events/{ev.id}",
            headers=_auth_header(other_btc),
            json={"title": f"Shared BTC Update {self.tag}"},
        )
        self.assertEqual(r_ok.status_code, 200, r_ok.text)

        # When Admin locks the event, any BTC MUST still be rejected with 403 BEFORE FOR UPDATE lock
        ev_row = self.db.query(Event).filter(Event.id == ev.id).first()
        ev_row.moderation_status = "locked"
        self.db.commit()

        executed_sql: list[str] = []

        def _capture_sql(conn, cursor, statement, parameters, context, executemany):
            executed_sql.append(statement)

        sa_event.listen(engine, "before_cursor_execute", _capture_sql)
        try:
            r_upd = self.client.put(
                f"/api/btc/events/{ev.id}",
                headers=_auth_header(other_btc),
                json={"title": "Locked Update Attempt"},
            )
            self.assertEqual(r_upd.status_code, 403, r_upd.text)
        finally:
            sa_event.remove(engine, "before_cursor_execute", _capture_sql)

        for_update_sqls = [s for s in executed_sql if re.search(r"\bFOR\s+UPDATE\b", s, re.I)]
        self.assertEqual(
            for_update_sqls,
            [],
            f"Locked event update_event must reject with 403 BEFORE acquiring FOR UPDATE: {for_update_sqls}",
        )

    # ------------------------------------------------------------------
    # Production Hardening Regressions (SEC-01, OPS-02, LOG-03, LOG-09)
    # ------------------------------------------------------------------
    def test_sec01_rate_limiter_fails_closed_on_bucket_saturation(self):
        from fastapi import HTTPException
        from app.services.rate_limiter import SlidingWindowLimiter

        limiter = SlidingWindowLimiter(window_seconds=60, max_requests=3, max_keys=100)
        # 1. Low-hit (len(q) <= 1) keys are count-aware evicted so 1-hit floods cannot DoS legit logins
        for i in range(100):
            allowed, retry_after = limiter.check(f"low_{i}")
            self.assertTrue(allowed)
            self.assertEqual(retry_after, 0)

        allowed_legit, retry_legit = limiter.check("legit_user")
        self.assertTrue(allowed_legit, "Low-hit 1-entry buckets must be evicted to prevent global login DoS")
        self.assertEqual(retry_legit, 0)
        self.assertEqual(len(limiter._buckets), 100)

        # 2. When 100% of max_keys are active high-hit buckets (len(q) > 1), limiter MUST fail closed
        limiter.reset_all()
        for i in range(100):
            for _ in range(2):
                allowed, retry_after = limiter.check(f"key_{i}")
                self.assertTrue(allowed)
                self.assertEqual(retry_after, 0)

        allowed_extra, retry_after_extra = limiter.check("key_overflow")
        self.assertFalse(allowed_extra)
        self.assertGreater(retry_after_extra, 0)
        self.assertEqual(len(limiter._buckets), 100)
        self.assertIn("key_0", limiter._buckets)

        with self.assertRaises(HTTPException) as ctx:
            limiter.consume("key_overflow_2", "Rate limit saturated")
        self.assertEqual(ctx.exception.status_code, 429)
        self.assertGreater(int(ctx.exception.headers["Retry-After"]), 0)

        # 3. Overly long keys are normalized/hashed to prevent memory exhaustion
        huge_key = "A" * 50000
        limiter.reset_all()
        ok_big, _ = limiter.check(huge_key)
        self.assertTrue(ok_big)
        stored_key = next(iter(limiter._buckets.keys()))
        self.assertLessEqual(len(str(stored_key)), 128)

    def test_ops02_health_endpoint_returns_503_on_db_failure(self):
        from app.core.database import get_db

        class _BrokenSession:
            def execute(self, *args, **kwargs):
                raise RuntimeError("Simulated DB outage")

        def _broken_db():
            yield _BrokenSession()

        prev_override = app.dependency_overrides.get(get_db)
        app.dependency_overrides[get_db] = _broken_db
        try:
            resp = self.client.get("/api/health")
            self.assertEqual(resp.status_code, 503, resp.text)
            body = resp.json()
            self.assertEqual(body["status"], "degraded")
            self.assertEqual(body["database"], "disconnected")
        finally:
            if prev_override is None:
                app.dependency_overrides.pop(get_db, None)
            else:
                app.dependency_overrides[get_db] = prev_override

    def test_log03_btc_dashboard_total_registrants_excludes_locked_and_cancelled(self):
        iso_btc = self._create_temp_user("btc", f"btc_dash_{self.tag}", get_password_hash(self.pw_plain))
        self.db.commit()
        before_resp = self.client.get("/api/btc/dashboard", headers=_auth_header(iso_btc))
        self.assertEqual(before_resp.status_code, 200, before_resp.text)
        before_total = int(before_resp.json()["total_registrants"])

        ev_ok = self._create_temp_event(status_val="upcoming", start_offset_hours=3)
        ev_locked = self._create_temp_event(status_val="upcoming", start_offset_hours=4)
        ev_locked.moderation_status = "locked"
        ev_cancelled = self._create_temp_event(status_val="cancelled", start_offset_hours=5)
        for ev in (ev_ok, ev_locked, ev_cancelled):
            ev.organizer_id = iso_btc.id
            ev.organizer_name = iso_btc.full_name
            self.db.add(EventRegistration(event_id=ev.id, user_id=self.student_user.id, status="registered"))
        self.db.commit()

        resp = self.client.get("/api/btc/dashboard", headers=_auth_header(iso_btc))
        self.assertEqual(resp.status_code, 200, resp.text)
        self.assertEqual(int(resp.json()["total_registrants"]) - before_total, 1)

    def test_log09_makeup_approval_sets_verification_mode_makeup(self):
        ev = self._create_temp_event(status_val="upcoming", start_offset_hours=3)
        self.db.add(EventRegistration(event_id=ev.id, user_id=self.student_user.id, status="registered"))
        mk = MakeupRequest(
            event_id=ev.id,
            user_id=self.student_user.id,
            check_type="CHECKIN",
            reason="Kiểm thử verification_mode=makeup",
            status="PENDING_REVIEW",
        )
        self.db.add(mk)
        self.db.commit()
        self.db.refresh(mk)

        resp = self.client.post(
            "/api/btc/makeup/bulk-review",
            headers=_auth_header(self.btc_user),
            json={"makeup_ids": [mk.id], "action": "approve", "reason": "Hợp lệ"},
        )
        self.assertEqual(resp.status_code, 200, resp.text)
        self.assertEqual(resp.json()["succeeded_count"], 1)

        self.db.rollback()
        att = (
            self.db.query(Attendance)
            .filter(
                Attendance.event_id == ev.id,
                Attendance.user_id == self.student_user.id,
                Attendance.check_type == "CHECKIN",
            )
            .first()
        )
        self.assertIsNotNone(att)
        self.assertEqual(att.verification_mode, "makeup")

    # ------------------------------------------------------------------
    # Wave 1 Track A1 Regression Tests (Refresh Cookies, Proxy IP, Media RBAC, Locations, ONNX)
    # ------------------------------------------------------------------
    def test_a1_refresh_cookie_rotation_reuse_detection_and_csrf(self):
        from app.core.config import settings
        from app.models.models import RefreshToken

        cookie_name = settings.REFRESH_COOKIE_NAME
        c1 = TestClient(app)

        # 1. Login issues 30-min access token + HttpOnly refresh cookie + Cache-Control: no-store
        r_login = c1.post(
            "/api/auth/login",
            json={"username": self.student_user.username, "password": self.pw_plain, "remember_me": True},
        )
        self.assertEqual(r_login.status_code, 200, r_login.text)
        self.assertEqual(r_login.headers.get("cache-control"), "no-store")
        set_cookie_hdr = r_login.headers.get("set-cookie") or ""
        self.assertIn(f"{cookie_name}=", set_cookie_hdr)
        self.assertIn("HttpOnly", set_cookie_hdr)
        self.assertIn("SameSite=lax", set_cookie_hdr)
        rt1 = c1.cookies.get(cookie_name)
        self.assertTrue(rt1)

        jwt_payload = decode_access_token(r_login.json()["access_token"])
        self.assertIsNotNone(jwt_payload)
        ttl_sec = int(jwt_payload["exp"]) - int(jwt_payload["iat"])
        self.assertLessEqual(ttl_sec, 31 * 60)
        self.assertGreaterEqual(ttl_sec, 29 * 60)

        # 2. CSRF protection blocks mismatched Origin
        r_bad_origin = c1.post(
            "/api/auth/refresh",
            headers={"Origin": "https://evil-attacker.example"},
        )
        self.assertEqual(r_bad_origin.status_code, 403)

        # 3. Valid refresh rotates cookie and returns new access_token + user payload
        r_ref1 = c1.post("/api/auth/refresh", headers={"Origin": "http://localhost:5173"})
        self.assertEqual(r_ref1.status_code, 200, r_ref1.text)
        self.assertEqual(r_ref1.headers.get("cache-control"), "no-store")
        body1 = r_ref1.json()
        self.assertEqual(body1["token_type"], "bearer")
        self.assertTrue(body1["access_token"])
        self.assertEqual(body1["user"]["id"], self.student_user.id)
        rt2 = c1.cookies.get(cookie_name)
        self.assertTrue(rt2)
        self.assertNotEqual(rt1, rt2)

        # 4a. Multi-tab grace (AUTH-01): immediate same-IP/UA replay within 5s returns 409 REFRESH_RACE WITHOUT revoking rt2!
        c_race = TestClient(app)
        c_race.cookies.set(cookie_name, rt1)
        r_race = c_race.post("/api/auth/refresh")
        self.assertEqual(r_race.status_code, 409, r_race.text)
        self.assertEqual(r_race.json().get("code"), "REFRESH_RACE")

        # 4b. Reuse detection: replaying rt1 from a DIFFERENT User-Agent revokes ENTIRE family (including rt2!)
        c_replay = TestClient(app)
        c_replay.cookies.set(cookie_name, rt1)
        r_replay = c_replay.post("/api/auth/refresh", headers={"User-Agent": "EvilScraper/9.9"})
        self.assertEqual(r_replay.status_code, 401)
        self.assertEqual(r_replay.headers.get("cache-control"), "no-store")

        # Subsequent refresh with rt2 MUST now also fail with 401 because the family was revoked
        r_rt2_after_reuse = c1.post("/api/auth/refresh")
        self.assertEqual(r_rt2_after_reuse.status_code, 401)

        # 5. Logout revokes active refresh cookie
        c2 = TestClient(app)
        r_login2 = c2.post(
            "/api/auth/login",
            json={"username": self.student_user.username, "password": self.pw_plain, "remember_me": False},
        )
        self.assertEqual(r_login2.status_code, 200)
        tok2 = r_login2.json()["access_token"]
        rt_before_logout = c2.cookies.get(cookie_name)
        self.assertTrue(rt_before_logout)

        r_out = c2.post("/api/auth/logout", headers={"Authorization": f"Bearer {tok2}"})
        self.assertEqual(r_out.status_code, 200)

        c_check = TestClient(app)
        c_check.cookies.set(cookie_name, rt_before_logout)
        self.assertEqual(c_check.post("/api/auth/refresh").status_code, 401)

        # Ensure DB rows exist and are revoked
        self.db.rollback()
        active_rows = (
            self.db.query(RefreshToken)
            .filter(RefreshToken.user_id == self.student_user.id, RefreshToken.revoked_at.is_(None))
            .count()
        )
        self.assertEqual(active_rows, 0)

    def test_a1_change_password_policy_weak_denylist_and_email_prefix(self):
        from app.core.config import settings

        pw_user = self._create_temp_user(
            "student",
            f"pwpol_{self.tag}",
            get_password_hash("InitStrong@1"),
            student_code=f"PP{self.tag.upper()[:6]}",
            must_change_password=True,
        )
        self.db.commit()

        c = TestClient(app)
        r_login = c.post(
            "/api/auth/login",
            json={"username": pw_user.username, "password": "InitStrong@1"},
        )
        self.assertEqual(r_login.status_code, 200)
        hdrs = {"Authorization": f"Bearer {r_login.json()['access_token']}"}
        old_rt = c.cookies.get(settings.REFRESH_COOKIE_NAME)

        # <8 chars -> 422
        r_short = c.post(
            "/api/auth/change-password",
            headers=hdrs,
            json={"old_password": "InitStrong@1", "new_password": "Abc123!"},
        )
        self.assertEqual(r_short.status_code, 422)

        # Whitespace-only -> 422
        r_ws = c.post(
            "/api/auth/change-password",
            headers=hdrs,
            json={"old_password": "InitStrong@1", "new_password": "        "},
        )
        self.assertEqual(r_ws.status_code, 422)

        # Weak password denylist -> 422
        for weak_pw in ("12345678", "password", "kmahub123", "qwerty123"):
            r_weak = c.post(
                "/api/auth/change-password",
                headers=hdrs,
                json={"old_password": "InitStrong@1", "new_password": weak_pw},
            )
            self.assertEqual(r_weak.status_code, 422, f"Weak password '{weak_pw}' must be rejected")

        # Email prefix match -> 400
        email_prefix = pw_user.email.split("@", 1)[0]
        r_prefix = c.post(
            "/api/auth/change-password",
            headers=hdrs,
            json={"old_password": "InitStrong@1", "new_password": email_prefix},
        )
        self.assertEqual(r_prefix.status_code, 400)

        # Valid strong password succeeds and rotates refresh cookie
        r_ok = c.post(
            "/api/auth/change-password",
            headers=hdrs,
            json={"old_password": "InitStrong@1", "new_password": "BrandNew@2026"},
        )
        self.assertEqual(r_ok.status_code, 200, r_ok.text)
        new_rt = c.cookies.get(settings.REFRESH_COOKIE_NAME)
        self.assertTrue(new_rt)
        self.assertNotEqual(old_rt, new_rt)

        # Old refresh cookie is revoked, new refresh cookie works
        c_old = TestClient(app)
        c_old.cookies.set(settings.REFRESH_COOKIE_NAME, old_rt)
        self.assertEqual(c_old.post("/api/auth/refresh").status_code, 401)
        self.assertEqual(c.post("/api/auth/refresh").status_code, 200)

    def test_a1_extract_client_ip_getlist_cf_connecting_ip_and_ipv6_bucket(self):
        from types import SimpleNamespace
        from starlette.datastructures import Headers
        from app.core.config import settings
        from app.services.login_history_service import extract_client_ip, normalize_ip_for_rate_limit

        orig_proxies = list(settings.TRUSTED_PROXY_IPS)
        orig_cf = bool(settings.TRUST_CF_CONNECTING_IP)
        try:
            settings.TRUSTED_PROXY_IPS = ["172.30.99.0/24", "::1/128"]
            settings.TRUST_CF_CONNECTING_IP = True

            # 1. CF-Connecting-IP prioritized when peer is trusted
            req_cf = SimpleNamespace(
                client=SimpleNamespace(host="::ffff:172.30.99.5"),
                headers=Headers(
                    raw=[
                        (b"cf-connecting-ip", b"198.51.100.77"),
                        (b"x-forwarded-for", b"203.0.113.10, 172.30.99.5"),
                    ]
                ),
            )
            self.assertEqual(extract_client_ip(req_cf), "198.51.100.77")

            # 2. Untrusted peer cannot spoof CF-Connecting-IP or XFF
            req_untrusted = SimpleNamespace(
                client=SimpleNamespace(host="198.51.100.99"),
                headers=Headers(
                    raw=[
                        (b"cf-connecting-ip", b"203.0.113.1"),
                        (b"x-forwarded-for", b"203.0.113.2"),
                    ]
                ),
            )
            self.assertEqual(extract_client_ip(req_untrusted), "198.51.100.99")

            # 3. Multiple X-Forwarded-For headers flattened via getlist() right-to-left
            settings.TRUST_CF_CONNECTING_IP = False
            req_multi_xff = SimpleNamespace(
                client=SimpleNamespace(host="::1"),
                headers=Headers(
                    raw=[
                        (b"x-forwarded-for", b"198.51.100.1"),
                        (b"x-forwarded-for", b"203.0.113.55, 172.30.99.10"),
                    ]
                ),
            )
            self.assertEqual(extract_client_ip(req_multi_xff), "203.0.113.55")
        finally:
            settings.TRUSTED_PROXY_IPS = orig_proxies
            settings.TRUST_CF_CONNECTING_IP = orig_cf

        # 4. IPv6 /64 rate-limit bucketing groups addresses in same /64 prefix
        b1 = normalize_ip_for_rate_limit("2001:db8:abcd:1234::1")
        b2 = normalize_ip_for_rate_limit("2001:db8:abcd:1234:ffff:eeee:dddd:cccc")
        b3 = normalize_ip_for_rate_limit("2001:db8:abcd:5678::1")
        self.assertEqual(b1, b2)
        self.assertNotEqual(b1, b3)

    def test_a1_media_rbac_blocks_locked_events_and_allows_90day_window(self):
        from datetime import timedelta
        from app.core.time_utils import vn_now
        from app.models.models import MakeupEvidence, StudentFaceProfile
        from app.services.uploads import save_image_bytes

        jpeg_bytes = _make_jpeg_with_exif_and_trailing_bytes()
        face_url, _ = save_image_bytes(jpeg_bytes, f"face_{self.tag}.jpg", "faces")
        att_url, _ = save_image_bytes(jpeg_bytes, f"att_{self.tag}.jpg", "attendance")
        evd_url, _ = save_image_bytes(jpeg_bytes, f"evd_{self.tag}.jpg", "evidences")
        self.created_upload_urls.extend([face_url, att_url, evd_url])

        self.db.add(
            StudentFaceProfile(
                user_id=self.student_user.id,
                image_url=face_url,
                file_name="face.jpg",
            )
        )

        # Locked BTC-owned event WITH PENDING_REVIEW attendance & makeup
        ev = self._create_temp_event(status_val="ended", start_offset_hours=-720)  # ended ~30 days ago
        ev.end_time = vn_now() - timedelta(days=30)
        ev.moderation_status = "locked"
        self.db.add(EventRegistration(event_id=ev.id, user_id=self.student_user.id, status="registered"))
        self.db.add(
            Attendance(
                event_id=ev.id,
                user_id=self.student_user.id,
                check_type="CHECKIN",
                captured_image_url=att_url,
                validation_status="PENDING_REVIEW",
                is_valid=False,
            )
        )
        mk = MakeupRequest(
            event_id=ev.id,
            user_id=self.student_user.id,
            check_type="CHECKOUT",
            reason="Test locked media RBAC",
            status="PENDING_REVIEW",
        )
        self.db.add(mk)
        self.db.flush()
        self.db.add(MakeupEvidence(makeup_request_id=mk.id, image_url=evd_url, file_name="evd.jpg"))
        self.db.commit()

        btc_hdrs = _auth_header(self.btc_user)
        admin_hdrs = _auth_header(self.admin_user)
        stu_hdrs = _auth_header(self.student_user)

        # Locked event MUST block BTC on faces, attendance, and evidences (even with PENDING_REVIEW!)
        self.assertEqual(self.client.get(face_url, headers=btc_hdrs).status_code, 403)
        self.assertEqual(self.client.get(att_url, headers=btc_hdrs).status_code, 403)
        self.assertEqual(self.client.get(evd_url, headers=btc_hdrs).status_code, 403)

        # Admin & owning student still allowed
        self.assertEqual(self.client.get(face_url, headers=admin_hdrs).status_code, 200)
        self.assertEqual(self.client.get(att_url, headers=stu_hdrs).status_code, 200)
        self.assertEqual(self.client.get(evd_url, headers=stu_hdrs).status_code, 200)

        # Unlocking event (ended 30 days ago, inside 90-day window) restores BTC access
        ev.moderation_status = "approved"
        self.db.commit()
        self.assertEqual(self.client.get(face_url, headers=btc_hdrs).status_code, 200)
        self.assertEqual(self.client.get(att_url, headers=btc_hdrs).status_code, 200)
        self.assertEqual(self.client.get(evd_url, headers=btc_hdrs).status_code, 200)

    def test_a1_admin_locations_event_count_config_safety_and_onnx_checksums(self):
        from scripts.download_models import EXPECTED_MODEL_SHA256, MODELS_DIR, verify_model_checksum
        from app.core.config import Settings

        # 1. GET /api/admin/locations returns accurate event_count and is_in_use
        used_loc = self._create_temp_location()
        unused_loc = self._create_temp_location()
        ev = self._create_temp_event()
        ev.location_id = used_loc.id
        self.db.commit()

        r_locs = self.client.get("/api/admin/locations", headers=_auth_header(self.admin_user))
        self.assertEqual(r_locs.status_code, 200, r_locs.text)
        self.assertEqual(r_locs.headers.get("cache-control"), "no-store")
        loc_by_id = {item["id"]: item for item in r_locs.json()}
        self.assertGreaterEqual(loc_by_id[used_loc.id]["event_count"], 1)
        self.assertTrue(loc_by_id[used_loc.id]["is_in_use"])
        self.assertEqual(loc_by_id[unused_loc.id]["event_count"], 0)
        self.assertFalse(loc_by_id[unused_loc.id]["is_in_use"])

        # 2. ONNX SHA-256 verification pins all 3 models and fails closed on unpinned file
        for fname in ("det_500m.onnx", "w600k_mbf.onnx", "minifasnet_v2.onnx"):
            self.assertIn(fname, EXPECTED_MODEL_SHA256)
            fpath = os.path.join(MODELS_DIR, fname)
            if os.path.isfile(fpath):
                digest = verify_model_checksum(fpath)
                self.assertEqual(digest.lower(), EXPECTED_MODEL_SHA256[fname].lower())

        with self.assertRaises(ValueError):
            verify_model_checksum(os.path.join(MODELS_DIR, "unpinned_unknown_model.onnx"))

        # 3. Fail-fast config rejects ALLOW_DEMO_FACE_AUTO_PASS=True in production
        with self.assertRaises(ValueError):
            Settings(
                APP_ENV="production",
                ALLOW_DEMO_FACE_AUTO_PASS=True,
                JWT_SECRET="a" * 40,
            )

    # ------------------------------------------------------------------
    # Wave 2 Track A2 Regression Tests
    # ------------------------------------------------------------------
    def test_a2_verify_3phase_503_burns_zero_attempts_and_strong_spoof_never_retries(self):
        import asyncio
        from types import SimpleNamespace
        from unittest.mock import patch
        from app.models.models import AttendanceChallenge, StudentFaceProfile
        from app.routers import attendance as att_router
        from app.services.gps_geofence import is_within_geofence

        # 0. Uncertainty-adjusted geofencing check in gps_geofence.py
        # 240m away with 200m radius and 60m accuracy -> 240 - min(60, 80) = 180 <= 200 -> inside!
        # Without allowance -> outside!
        inside_strict, dist = is_within_geofence(
            20.9806, 105.7962, 20.98276, 105.7962, 200.0, gps_accuracy=None, max_accuracy_allowance=0.0
        )
        self.assertGreater(dist, 200.0)
        self.assertFalse(inside_strict)
        inside_adj, _ = is_within_geofence(
            20.9806, 105.7962, 20.98276, 105.7962, 200.0, gps_accuracy=60.0, max_accuracy_allowance=80.0
        )
        self.assertTrue(inside_adj)

        # 1. GET /api/attendance/window-config exposes server_time_ms, server_time, max_gps_acc, kiosk_max_gps_acc
        stu_headers = {
            **_auth_header(self.student_user),
            "User-Agent": "Mozilla/5.0 (Linux; Android 14; Pixel 8) Mobile",
        }
        r_cfg = self.client.get("/api/attendance/window-config", headers=stu_headers)
        self.assertEqual(r_cfg.status_code, 200, r_cfg.text)
        cfg_body = r_cfg.json()
        self.assertIsInstance(cfg_body.get("server_time_ms"), int)
        self.assertTrue(cfg_body.get("server_time"))
        self.assertGreaterEqual(float(cfg_body.get("max_gps_acc", 0)), 10.0)
        self.assertGreaterEqual(float(cfg_body.get("kiosk_max_gps_acc", 0)), 250.0)

        # Helper to produce distinct patterned JPEGs
        def _jpeg_bytes(seed: int) -> bytes:
            im = Image.new("RGB", (64, 64))
            px = im.load()
            for y in range(64):
                for x in range(64):
                    px[x, y] = ((x * (seed + 2)) % 256, (y * (seed + 3)) % 256, ((x ^ y) * (seed + 1)) % 256)
            buf = io.BytesIO()
            im.save(buf, format="JPEG", quality=90)
            return buf.getvalue()

        # Register face profile so has_registered_profile=True
        self.db.add(
            StudentFaceProfile(
                user_id=self.student_user.id,
                image_url="/api/media/faces/00000000000000000000000000000001.jpg",
                file_name="ref.jpg",
                face_encoding=[0.05] * 512,
            )
        )

        # Create 3 non-overlapping back-to-back events (all within active CHECKIN window)
        now = vn_now()
        ev_503 = self._create_temp_event(status_val="ongoing", start_offset_hours=0)
        ev_503.start_time = now - timedelta(minutes=1)
        ev_503.end_time = now + timedelta(minutes=5)
        ev_503.attendance_mode = "gps_only"
        ev_503.latitude = 20.9806
        ev_503.longitude = 105.7962
        ev_503.radius_meters = 100

        ev_spoof = self._create_temp_event(status_val="ongoing", start_offset_hours=0)
        ev_spoof.start_time = now + timedelta(minutes=5)
        ev_spoof.end_time = now + timedelta(minutes=10)
        ev_spoof.attendance_mode = "kiosk_qr"
        ev_spoof.latitude = 20.9806
        ev_spoof.longitude = 105.7962
        ev_spoof.radius_meters = 100

        ev_kiosk_gps = self._create_temp_event(status_val="ongoing", start_offset_hours=0)
        ev_kiosk_gps.start_time = now + timedelta(minutes=10)
        ev_kiosk_gps.end_time = now + timedelta(hours=2)
        ev_kiosk_gps.attendance_mode = "kiosk_qr"
        ev_kiosk_gps.latitude = 20.9806
        ev_kiosk_gps.longitude = 105.7962
        ev_kiosk_gps.radius_meters = 100

        n_503 = f"a2n503_{self.tag}"
        n_spoof = f"a2nspf_{self.tag}"
        n_kiosk = f"a2nksk_{self.tag}"
        for ev, nonce, qr_ok in (
            (ev_503, n_503, False),
            (ev_spoof, n_spoof, True),
            (ev_kiosk_gps, n_kiosk, True),
        ):
            self.db.add(EventRegistration(event_id=ev.id, user_id=self.student_user.id, status="registered"))
            self.db.add(
                AttendanceChallenge(
                    nonce=nonce,
                    event_id=ev.id,
                    user_id=self.student_user.id,
                    check_type="CHECKIN",
                    direction="LEFT",
                    qr_verified=qr_ok,
                    attempt_count=0,
                    expires_at=now + timedelta(seconds=45),
                    created_at=now,
                )
            )
        self.db.commit()

        # 2. Semaphore timeout -> HTTP 503 AND 0 attempts burned!
        async def _timeout_wait_for(coro, timeout=None):
            coro.close()
            raise asyncio.TimeoutError()

        with patch.object(att_router.asyncio, "wait_for", side_effect=_timeout_wait_for):
            r_503 = self.client.post(
                "/api/attendance/verify",
                headers=stu_headers,
                data={
                    "event_id": ev_503.id,
                    "check_type": "CHECKIN",
                    "session_nonce": n_503,
                    "user_latitude": "20.9806",
                    "user_longitude": "105.7962",
                    "gps_accuracy": "12.0",
                },
                files=[
                    ("face_image", ("f1.jpg", _jpeg_bytes(1), "image/jpeg")),
                    ("face_image_2", ("f2.jpg", _jpeg_bytes(2), "image/jpeg")),
                ],
            )
        self.assertEqual(r_503.status_code, 503, r_503.text)
        self.db.rollback()
        ch_after_503 = self.db.query(AttendanceChallenge).filter(AttendanceChallenge.nonce == n_503).first()
        self.assertEqual(int(ch_after_503.attempt_count), 0, "HTTP 503 must burn 0 attempts!")

        # 3. gps_only bad GPS on attempt 1 fast-fails with RETRY + GPS_OUT_OF_RANGE WITHOUT calling ONNX,
        #    and extends challenge.expires_at by +15s returning nonce_expires_at_ms!
        orig_exp = ch_after_503.expires_at
        with patch.object(
            att_router,
            "verify_attendance_faces_onnx",
            side_effect=AssertionError("ONNX must not run when gps_only fails fast on bad GPS!"),
        ):
            r_gps_retry = self.client.post(
                "/api/attendance/verify",
                headers=stu_headers,
                data={
                    "event_id": ev_503.id,
                    "check_type": "CHECKIN",
                    "session_nonce": n_503,
                    "user_latitude": "20.9900",
                    "user_longitude": "105.8100",
                    "gps_accuracy": "15.0",
                },
                files=[
                    ("face_image", ("f1.jpg", _jpeg_bytes(3), "image/jpeg")),
                    ("face_image_2", ("f2.jpg", _jpeg_bytes(4), "image/jpeg")),
                ],
            )
        self.assertEqual(r_gps_retry.status_code, 200, r_gps_retry.text)
        b_gps = r_gps_retry.json()
        self.assertEqual(b_gps["action"], "RETRY")
        self.assertEqual(b_gps["retry_code"], "GPS_OUT_OF_RANGE")
        self.assertIsInstance(b_gps.get("nonce_expires_at_ms"), int)
        self.assertIsNone(b_gps.get("captured_image_url"))
        self.db.rollback()
        ch_after_retry = self.db.query(AttendanceChallenge).filter(AttendanceChallenge.nonce == n_503).first()
        self.assertEqual(int(ch_after_retry.attempt_count), 1)
        self.assertGreater(ch_after_retry.expires_at, orig_exp)

        # 4. Strong spoof (fas_score < 0.28) on attempt 1 MUST NOT enter RETRY;
        #    routes to PENDING_REVIEW with high-priority warning prefix & preserves frames on disk!
        spoof_outcome = SimpleNamespace(
            action="RETRY",  # Even if someone passed RETRY, attendance.py MUST guard against strong spoof!
            face_valid=True,
            liveness_passed=False,
            match_percent=78.0,
            raw_cosine=0.61,
            liveness_score=15.0,
            fas_score=0.15,
            reason="Cảnh báo MiniFASNet thấp trong hội trường tối",
            retry_code="GENERIC",
            frame1_dhash="1111222233334444",
            frame2_dhash="5555666677778888",
        )
        with patch.object(att_router, "verify_attendance_faces_onnx", return_value=spoof_outcome):
            r_spoof = self.client.post(
                "/api/attendance/verify",
                headers=stu_headers,
                data={
                    "event_id": ev_spoof.id,
                    "check_type": "CHECKIN",
                    "session_nonce": n_spoof,
                    "user_latitude": "20.9806",
                    "user_longitude": "105.7962",
                    "gps_accuracy": "20.0",
                },
                files=[
                    ("face_image", ("f1.jpg", _jpeg_bytes(5), "image/jpeg")),
                    ("face_image_2", ("f2.jpg", _jpeg_bytes(6), "image/jpeg")),
                ],
            )
        self.assertEqual(r_spoof.status_code, 200, r_spoof.text)
        b_spoof = r_spoof.json()
        if b_spoof.get("captured_image_url"):
            self.created_upload_urls.append(b_spoof["captured_image_url"])
        if b_spoof.get("frame2_image_url"):
            self.created_upload_urls.append(b_spoof["frame2_image_url"])
        self.assertEqual(b_spoof["validation_status"], "PENDING_REVIEW")
        self.assertNotEqual(b_spoof["action"], "RETRY")
        self.assertTrue(b_spoof.get("captured_image_url"), "Strong spoof evidence frame 1 must be preserved!")
        self.assertTrue(b_spoof.get("frame2_image_url"), "Strong spoof evidence frame 2 must be preserved!")
        self.db.rollback()
        att_spoof = (
            self.db.query(Attendance)
            .filter(Attendance.event_id == ev_spoof.id, Attendance.user_id == self.student_user.id)
            .first()
        )
        self.assertIsNotNone(att_spoof)
        self.assertEqual(att_spoof.validation_status, "PENDING_REVIEW")
        self.assertIn("[CẢNH BÁO NGHI VẤN - CẦN BTC KIỂM TRA]", att_spoof.note or "")

        # 5. kiosk_qr indoor GPS jump (> 2x radius) with qr_verified=True & valid Face AI
        #    routes to PENDING_REVIEW with warning prefix & preserves valid photos (no RETRY / no INVALID!)
        valid_outcome = SimpleNamespace(
            action="VALID",
            face_valid=True,
            liveness_passed=True,
            match_percent=88.0,
            raw_cosine=0.68,
            liveness_score=94.0,
            fas_score=0.94,
            reason="Face AI OK",
            retry_code=None,
            frame1_dhash="aaaa1111bbbb2222",
            frame2_dhash="cccc3333dddd4444",
        )
        with patch.object(att_router, "verify_attendance_faces_onnx", return_value=valid_outcome):
            r_kiosk = self.client.post(
                "/api/attendance/verify",
                headers=stu_headers,
                data={
                    "event_id": ev_kiosk_gps.id,
                    "check_type": "CHECKIN",
                    "session_nonce": n_kiosk,
                    "user_latitude": "21.0200",  # ~4.4km cell-tower jump
                    "user_longitude": "105.8400",
                    "gps_accuracy": "180.0",
                },
                files=[
                    ("face_image", ("f1.jpg", _jpeg_bytes(7), "image/jpeg")),
                    ("face_image_2", ("f2.jpg", _jpeg_bytes(8), "image/jpeg")),
                ],
            )
        self.assertEqual(r_kiosk.status_code, 200, r_kiosk.text)
        b_kiosk = r_kiosk.json()
        if b_kiosk.get("captured_image_url"):
            self.created_upload_urls.append(b_kiosk["captured_image_url"])
        if b_kiosk.get("frame2_image_url"):
            self.created_upload_urls.append(b_kiosk["frame2_image_url"])
        self.assertEqual(b_kiosk["validation_status"], "PENDING_REVIEW")
        self.assertTrue(b_kiosk.get("captured_image_url"))
        self.db.rollback()
        att_kiosk = (
            self.db.query(Attendance)
            .filter(Attendance.event_id == ev_kiosk_gps.id, Attendance.user_id == self.student_user.id)
            .first()
        )
        self.assertEqual(att_kiosk.validation_status, "PENDING_REVIEW")
        self.assertIn("[CẢNH BÁO NGHI VẤN - CẦN BTC KIỂM TRA]", att_kiosk.note or "")

    def test_a2_kiosk_qr_ntp_minus1_grace2_and_kiosk_token_sync_fields(self):
        secret = generate_kiosk_secret()
        now_ts = 1_700_000_000.0
        cur_slot, _ = compute_kiosk_slot(now_ts=now_ts, step_seconds=7)

        # slot_age == -1 (1-slot future NTP skew) MUST be accepted
        future_1 = build_kiosk_qr_payload("ev_ntp", secret, cur_slot + 1)
        ok_f1, _ = verify_kiosk_qr_payload(future_1, "ev_ntp", secret, step_seconds=7, grace_slots=2, now_ts=now_ts)
        self.assertTrue(ok_f1)

        # slot_age == -2 MUST be rejected
        future_2 = build_kiosk_qr_payload("ev_ntp", secret, cur_slot + 2)
        ok_f2, _ = verify_kiosk_qr_payload(future_2, "ev_ntp", secret, step_seconds=7, grace_slots=2, now_ts=now_ts)
        self.assertFalse(ok_f2)

        # slot_age == 2 (grace_slots=2) MUST be accepted; slot_age == 3 MUST be rejected
        past_2 = build_kiosk_qr_payload("ev_ntp", secret, cur_slot - 2)
        ok_p2, _ = verify_kiosk_qr_payload(past_2, "ev_ntp", secret, step_seconds=7, grace_slots=2, now_ts=now_ts)
        self.assertTrue(ok_p2)

        past_3 = build_kiosk_qr_payload("ev_ntp", secret, cur_slot - 3)
        ok_p3, _ = verify_kiosk_qr_payload(past_3, "ev_ntp", secret, step_seconds=7, grace_slots=2, now_ts=now_ts)
        self.assertFalse(ok_p3)

        # GET /api/btc/events/{id}/kiosk-token includes server_time_ms & session_nonce_ttl_seconds
        ev = self._create_temp_event(status_val="ongoing", start_offset_hours=0)
        r_tok = self.client.get(
            f"/api/btc/events/{ev.id}/kiosk-token",
            headers=_auth_header(self.btc_user),
        )
        self.assertEqual(r_tok.status_code, 200, r_tok.text)
        tok_body = r_tok.json()
        self.assertEqual(tok_body["step_seconds"], 7)
        self.assertIsInstance(tok_body.get("server_time_ms"), int)
        self.assertGreater(tok_body["server_time_ms"], 1_700_000_000_000)
        self.assertGreaterEqual(int(tok_body.get("session_nonce_ttl_seconds", 0)), 15)

    def test_a2_public_event_preview_locked_fields_and_attended_count_join(self):
        # 1. Upcoming event (no activity): public preview 200 without lat/lng/PII; locked_fields == []
        ev_up = self._create_temp_event(status_val="upcoming", start_offset_hours=5)
        self.db.add(EventAgenda(event_id=ev_up.id, time_slot="08:00", title="Đón khách", order_index=1))
        self.db.commit()

        r_pub = self.client.get(f"/api/events/public/{ev_up.id}")
        self.assertEqual(r_pub.status_code, 200, r_pub.text)
        pub_body = r_pub.json()
        self.assertEqual(pub_body["id"], ev_up.id)
        self.assertEqual(pub_body["effective_status"], "upcoming")
        self.assertEqual(len(pub_body["agendas"]), 1)
        for forbidden_key in ("latitude", "longitude", "kiosk_secret", "organizer_id", "radius_meters"):
            self.assertNotIn(forbidden_key, pub_body)

        # Locked & missing events return 404 on public preview
        ev_locked = self._create_temp_event(status_val="upcoming", start_offset_hours=5)
        ev_locked.moderation_status = "locked"
        self.db.commit()
        self.assertEqual(self.client.get(f"/api/events/public/{ev_locked.id}").status_code, 404)
        self.assertEqual(self.client.get("/api/events/public/does_not_exist_999").status_code, 404)

        # 2. locked_fields accuracy on GET /api/events/{event_id}
        btc_hdrs = _auth_header(self.btc_user)
        r_det_up = self.client.get(f"/api/events/{ev_up.id}", headers=btc_hdrs)
        self.assertEqual(r_det_up.status_code, 200)
        self.assertEqual(r_det_up.json()["locked_fields"], [])

        ev_live = self._create_temp_event(status_val="ongoing", start_offset_hours=0)
        r_det_live = self.client.get(f"/api/events/{ev_live.id}", headers=btc_hdrs)
        self.assertEqual(r_det_live.status_code, 200)
        self.assertEqual(len(r_det_live.json()["locked_fields"]), 5)
        self.assertIn("attendance_mode", r_det_live.json()["locked_fields"])

        ev_ended = self._create_temp_event(status_val="ended", start_offset_hours=-5)
        r_det_ended = self.client.get(f"/api/events/{ev_ended.id}", headers=btc_hdrs)
        self.assertEqual(r_det_ended.status_code, 200)
        self.assertEqual(len(r_det_ended.json()["locked_fields"]), 13)
        self.assertIn("title", r_det_ended.json()["locked_fields"])

        # 3. BUG-02: attended_count joins EventRegistration(status='registered') so cancelled regs never inflate it
        stu2 = self._create_temp_user(
            "student",
            f"sv_a2cnt_{self.tag}",
            get_password_hash(self.pw_plain),
            student_code=f"A2{self.tag.upper()[:6]}",
        )
        self.db.add_all(
            [
                EventRegistration(event_id=ev_ended.id, user_id=self.student_user.id, status="registered"),
                EventRegistration(event_id=ev_ended.id, user_id=stu2.id, status="cancelled"),
                Attendance(event_id=ev_ended.id, user_id=self.student_user.id, check_type="CHECKIN", is_valid=True),
                Attendance(event_id=ev_ended.id, user_id=self.student_user.id, check_type="CHECKOUT", is_valid=True),
                Attendance(event_id=ev_ended.id, user_id=stu2.id, check_type="CHECKIN", is_valid=True),
                Attendance(event_id=ev_ended.id, user_id=stu2.id, check_type="CHECKOUT", is_valid=True),
            ]
        )
        self.db.commit()

        r_det_cnt = self.client.get(f"/api/events/{ev_ended.id}", headers=btc_hdrs)
        self.assertEqual(r_det_cnt.status_code, 200)
        body_cnt = r_det_cnt.json()
        self.assertEqual(body_cnt["current_seats"], 1)
        self.assertEqual(body_cnt["attended_count"], 1)
        self.assertLessEqual(body_cnt["attended_count"], body_cnt["current_seats"])

    def test_a2_excel_xml_control_chars_strip_and_unicode_lstrip(self):
        from app.services.excel_report_service import (
            build_drl_summary_workbook,
            sanitize_excel_cell,
        )

        # Illegal XML 1.0 control chars are stripped cleanly
        self.assertEqual(sanitize_excel_cell("A\x00B\x0bC\x1fD"), "ABCD")
        self.assertEqual(sanitize_excel_cell("\x00=SUM(1,2)"), "'=SUM(1,2)")
        # Unicode non-breaking space before formula char is caught by full .lstrip()
        self.assertEqual(sanitize_excel_cell("\u00a0=1+1"), "'\u00a0=1+1")

        # Building a real openpyxl write_only workbook with control chars does NOT raise IllegalCharacterError
        buf = build_drl_summary_workbook(
            [
                {
                    "student_code": "CT09\x001",
                    "full_name": "Sinh viên \x0bTest\x1f",
                    "class_name": "AT20",
                    "cohort": "AT20",
                    "department": "ATTT",
                    "registered_events": 1,
                    "completed_events": 1,
                    "total_drl": 5,
                    "event_titles": ["Hội thảo \x00\x0c\x1eAn toàn"],
                }
            ]
        )
        wb = load_workbook(buf)
        ws = wb["TongHopDRL"]
        self.assertEqual(ws.cell(row=2, column=2).value, "CT091")
        self.assertEqual(ws.cell(row=2, column=3).value, "Sinh viên Test")
        wb.close()

    def test_a2_makeup_blocks_completed_event_and_perceptual_dhash_dedup(self):
        from app.models.models import MakeupEvidence

        now = vn_now()
        ev = self._create_temp_event(status_val="ended", start_offset_hours=-5)
        ev.start_time = now - timedelta(hours=5)
        ev.end_time = now - timedelta(hours=3)
        ev.registration_deadline = now - timedelta(hours=6)

        stu2 = self._create_temp_user(
            "student",
            f"sv_mk2_{self.tag}",
            get_password_hash(self.pw_plain),
            student_code=f"M2{self.tag.upper()[:6]}",
        )
        self.db.add_all(
            [
                EventRegistration(event_id=ev.id, user_id=self.student_user.id, status="registered"),
                EventRegistration(event_id=ev.id, user_id=stu2.id, status="registered"),
                # student_user already completed CHECKIN + CHECKOUT validly
                Attendance(event_id=ev.id, user_id=self.student_user.id, check_type="CHECKIN", is_valid=True),
                Attendance(event_id=ev.id, user_id=self.student_user.id, check_type="CHECKOUT", is_valid=True),
            ]
        )
        self.db.commit()

        # Create a rich gradient image and a re-encoded/slightly-cropped copy (different SHA-256, same dHash!)
        base_img = Image.new("RGB", (128, 128))
        px = base_img.load()
        for y in range(128):
            for x in range(128):
                px[x, y] = (int(x * 1.8) % 256, int(y * 1.5) % 256, ((x + y) // 2) % 256)
        buf_a = io.BytesIO()
        base_img.save(buf_a, format="JPEG", quality=92)
        bytes_a = buf_a.getvalue()

        # Re-encode at lower quality + 1px crop (Zalo re-encode bypass attempt)
        cropped = base_img.crop((1, 1, 127, 127)).resize((128, 128))
        buf_b = io.BytesIO()
        cropped.save(buf_b, format="JPEG", quality=70)
        bytes_b = buf_b.getvalue()
        self.assertNotEqual(bytes_a, bytes_b)

        # 1. student_user already completed the event -> HTTP 400
        r_done = self.client.post(
            "/api/makeup/submit",
            headers=_auth_header(self.student_user),
            data={
                "event_id": ev.id,
                "check_type": "CHECKIN",
                "reason": "Thử nộp đơn điểm danh bù dù đã hoàn thành hợp lệ.",
            },
            files=[("evidences", ("proof.jpg", bytes_a, "image/jpeg"))],
        )
        self.assertEqual(r_done.status_code, 400, r_done.text)

        # 2. stu2 submits original evidence -> 200 and image_phash is persisted
        r_mk1 = self.client.post(
            "/api/makeup/submit",
            headers=_auth_header(stu2),
            data={
                "event_id": ev.id,
                "check_type": "CHECKIN",
                "reason": "Sinh viên 2 gửi minh chứng hợp lệ lần đầu tiên.",
            },
            files=[("evidences", ("proof_a.jpg", bytes_a, "image/jpeg"))],
        )
        self.assertEqual(r_mk1.status_code, 200, r_mk1.text)
        self.db.rollback()
        evd_row = (
            self.db.query(MakeupEvidence)
            .join(MakeupRequest, MakeupEvidence.makeup_request_id == MakeupRequest.id)
            .filter(MakeupRequest.event_id == ev.id, MakeupRequest.user_id == stu2.id)
            .first()
        )
        self.assertIsNotNone(evd_row)
        self.assertTrue(evd_row.image_phash)
        self.created_upload_urls.append(evd_row.image_url)

        # 3. stu3 submits re-encoded/1px-cropped copy of stu2's photo -> blocked with HTTP 400 by dHash!
        stu3 = self._create_temp_user(
            "student",
            f"sv_mk3_{self.tag}",
            get_password_hash(self.pw_plain),
            student_code=f"M3{self.tag.upper()[:6]}",
        )
        self.db.add(EventRegistration(event_id=ev.id, user_id=stu3.id, status="registered"))
        self.db.commit()

        r_mk2 = self.client.post(
            "/api/makeup/submit",
            headers=_auth_header(stu3),
            data={
                "event_id": ev.id,
                "check_type": "CHECKIN",
                "reason": "Sinh viên 3 dùng lại ảnh đã nén qua Zalo của bạn.",
            },
            files=[("evidences", ("proof_b.jpg", bytes_b, "image/jpeg"))],
        )
        self.assertEqual(r_mk2.status_code, 400, r_mk2.text)

    def test_a2_reviews_90day_ref_face_sync_and_makeup_cancelled_reg_guard(self):
        from app.models.models import StudentFaceProfile

        face_url = "/api/media/faces/00000000000000000000000000000099.jpg"
        self.db.add(
            StudentFaceProfile(
                user_id=self.student_user.id,
                image_url=face_url,
                file_name="ref99.jpg",
            )
        )
        ev_old = self._create_temp_event(status_val="ended", start_offset_hours=-3000)
        ev_old.end_time = vn_now() - timedelta(days=100)
        self.db.add(EventRegistration(event_id=ev_old.id, user_id=self.student_user.id, status="cancelled"))
        self.db.add(
            Attendance(
                event_id=ev_old.id,
                user_id=self.student_user.id,
                check_type="CHECKIN",
                is_valid=True,
                validation_status="VALID",
            )
        )
        mk_cancelled = MakeupRequest(
            event_id=ev_old.id,
            user_id=self.student_user.id,
            check_type="CHECKOUT",
            reason="Đơn bù cho sinh viên đã hủy đăng ký",
            status="PENDING_REVIEW",
        )
        self.db.add(mk_cancelled)
        self.db.commit()
        self.db.refresh(mk_cancelled)

        # BTC gets reference_face_url=None for event ended >90 days ago; Admin still gets it
        r_btc_att = self.client.get(
            "/api/btc/attendance",
            params={"event_id": ev_old.id},
            headers=_auth_header(self.btc_user),
        )
        self.assertEqual(r_btc_att.status_code, 200, r_btc_att.text)
        self.assertEqual(len(r_btc_att.json()), 1)
        self.assertIsNone(r_btc_att.json()[0]["reference_face_url"])

        r_adm_att = self.client.get(
            "/api/btc/attendance",
            params={"event_id": ev_old.id},
            headers=_auth_header(self.admin_user),
        )
        self.assertEqual(r_adm_att.status_code, 200)
        self.assertEqual(r_adm_att.json()[0]["reference_face_url"], face_url)

        # BUG-02: Approving makeup for a student with cancelled registration MUST return HTTP 400
        r_approve_cancelled = self.client.post(
            f"/api/btc/makeup/{mk_cancelled.id}/review",
            headers=_auth_header(self.btc_user),
            json={"status": "APPROVED", "review_note": "Thử duyệt cho SV đã hủy ĐK"},
        )
        self.assertEqual(r_approve_cancelled.status_code, 400, r_approve_cancelled.text)

    def test_a2_face_ai_umeyama_alignment_quality_gate_and_aligned_dhash(self):
        import numpy as np
        from app.services.face_ai import (
            _ARCFACE_DST,
            _check_face_quality,
            _estimate_similarity_transform,
            compute_bgr_dhash,
        )

        # 1. Umeyama 5-point similarity transform recovers exact rotation + scale + translation
        angle = np.deg2rad(22.0)
        scale = 1.65
        rot = np.array([[np.cos(angle), -np.sin(angle)], [np.sin(angle), np.cos(angle)]], dtype=np.float64)
        shift = np.array([120.0, 85.0], dtype=np.float64)
        src = (_ARCFACE_DST.astype(np.float64) @ (scale * rot).T) + shift
        mat = _estimate_similarity_transform(src.astype(np.float32), _ARCFACE_DST)
        self.assertIsNotNone(mat)
        ones = np.ones((5, 1), dtype=np.float64)
        reproj = np.hstack([src, ones]) @ mat.T
        self.assertLess(float(np.max(np.abs(reproj - _ARCFACE_DST))), 1e-3)

        # 2. Quality gate rejects dark frames (TOO_DARK) and flat blurred frames (BLURRY)
        bbox = np.array([10.0, 10.0, 130.0, 130.0], dtype=np.float32)
        dark_img = np.full((150, 150, 3), 10, dtype=np.uint8)
        code_dark, _ = _check_face_quality(dark_img, bbox)
        self.assertEqual(code_dark, "TOO_DARK")

        blur_img = np.full((150, 150, 3), 140, dtype=np.uint8)
        code_blur, _ = _check_face_quality(blur_img, bbox)
        self.assertEqual(code_blur, "BLURRY")

        # 3. compute_bgr_dhash returns 16-char hex string on 112x112 BGR crop
        grad = np.zeros((112, 112, 3), dtype=np.uint8)
        grad[:, :, 0] = np.linspace(0, 255, 112, dtype=np.uint8)[None, :]
        grad[:, :, 1] = np.linspace(255, 0, 112, dtype=np.uint8)[:, None]
        dh = compute_bgr_dhash(grad)
        self.assertIsNotNone(dh)
        self.assertEqual(len(dh), 16)

    # ------------------------------------------------------------------
    # Schedule Overlap Prevention (Phương án A — Layer 1, Reschedule & Layer 2)
    # ------------------------------------------------------------------
    def test_overlap_layer1_registration_rules(self):
        from app.services.event_helpers import format_overlap_time_range

        now = vn_now().replace(minute=0, second=0, microsecond=0)
        stu_headers = _auth_header(self.student_user)

        def _make_ev(title: str, start_h: float, end_h: float) -> Event:
            ev = self._create_temp_event(status_val="upcoming", start_offset_hours=4)
            ev.title = title
            ev.start_time = now + timedelta(hours=start_h)
            ev.end_time = now + timedelta(hours=end_h)
            ev.registration_deadline = ev.start_time - timedelta(minutes=30)
            ev.registration_open = True
            self.db.commit()
            return ev

        ev_a = _make_ev(f"Sự kiện A Trùng Giờ {self.tag}", 4.0, 6.0)
        ev_b = _make_ev(f"Sự kiện B Chồng Lịch {self.tag}", 5.0, 7.0)
        ev_c = _make_ev(f"Sự kiện C Nối Tiếp {self.tag}", 6.0, 8.0)
        ev_d = _make_ev(f"Sự kiện D Trong Khung A {self.tag}", 4.5, 5.5)
        ev_e = _make_ev(f"Sự kiện E Trong Khung D {self.tag}", 4.75, 5.25)

        # Format helper sanity check (same day vs multi-day)
        self.assertIn("-", format_overlap_time_range(ev_a))

        # 1. Register Event A -> 200
        r_a = self.client.post(f"/api/events/{ev_a.id}/register", headers=stu_headers)
        self.assertEqual(r_a.status_code, 200, r_a.text)

        # 2. Overlapping Event B -> 400 naming Event A
        r_b = self.client.post(f"/api/events/{ev_b.id}/register", headers=stu_headers)
        self.assertEqual(r_b.status_code, 400, r_b.text)
        self.assertIn(ev_a.title, r_b.json()["detail"])

        # 3. Back-to-back Event C (A.end == C.start) -> 200 (NOT an overlap)
        r_c = self.client.post(f"/api/events/{ev_c.id}/register", headers=stu_headers)
        self.assertEqual(r_c.status_code, 200, r_c.text)

        # 4. Cancelled Event A does NOT block overlapping Event D
        ev_a.status = "cancelled"
        self.db.commit()
        r_d = self.client.post(f"/api/events/{ev_d.id}/register", headers=stu_headers)
        self.assertEqual(r_d.status_code, 200, r_d.text)

        # 5. Admin-locked Event D does NOT block overlapping Event E
        ev_d.moderation_status = "locked"
        self.db.commit()
        r_e = self.client.post(f"/api/events/{ev_e.id}/register", headers=stu_headers)
        self.assertEqual(r_e.status_code, 200, r_e.text)

    def test_overlap_btc_reschedule_creates_warning_notification(self):
        now = vn_now().replace(minute=0, second=0, microsecond=0)
        stu_headers = _auth_header(self.student_user)
        btc_headers = _auth_header(self.btc_user)

        ev_a = self._create_temp_event(status_val="upcoming", start_offset_hours=4)
        ev_a.title = f"Hội thảo Sáng {self.tag}"
        ev_a.start_time = now + timedelta(hours=4)
        ev_a.end_time = now + timedelta(hours=6)
        ev_a.registration_deadline = now + timedelta(hours=3)

        ev_b = self._create_temp_event(status_val="upcoming", start_offset_hours=10)
        ev_b.title = f"Workshop Chiều {self.tag}"
        ev_b.start_time = now + timedelta(hours=10)
        ev_b.end_time = now + timedelta(hours=12)
        ev_b.registration_deadline = now + timedelta(hours=9)
        self.db.commit()

        # Student registers both non-overlapping events
        self.assertEqual(self.client.post(f"/api/events/{ev_a.id}/register", headers=stu_headers).status_code, 200)
        self.assertEqual(self.client.post(f"/api/events/{ev_b.id}/register", headers=stu_headers).status_code, 200)

        # BTC reschedules Event B to overlap Event A ([+5h, +7h])
        new_start = now + timedelta(hours=5)
        new_end = now + timedelta(hours=7)
        new_deadline = now + timedelta(hours=4)
        r_upd = self.client.put(
            f"/api/btc/events/{ev_b.id}",
            headers=btc_headers,
            json={
                "start_time": new_start.isoformat(),
                "end_time": new_end.isoformat(),
                "registration_deadline": new_deadline.isoformat(),
            },
        )
        self.assertEqual(r_upd.status_code, 200, r_upd.text)

        self.db.rollback()
        warn_notif = (
            self.db.query(Notification)
            .filter(
                Notification.user_id == self.student_user.id,
                Notification.event_id == ev_b.id,
                Notification.type == "warning",
                Notification.link == "/student/my-events",
            )
            .order_by(Notification.id.desc())
            .first()
        )
        self.assertIsNotNone(warn_notif, "Expected reschedule overlap warning notification for affected student")
        self.assertEqual(warn_notif.title, "Cảnh báo trùng lịch sự kiện sau khi đổi giờ")
        self.assertIn(ev_b.title, warn_notif.content)
        self.assertIn(ev_a.title, warn_notif.content)

    def test_overlap_layer2_attendance_session_makeup_and_btc_reviews(self):
        from app.models.models import MakeupEvidence

        now = vn_now()
        stu_headers = _auth_header(self.student_user)
        mobile_headers = {
            **stu_headers,
            "User-Agent": "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) Mobile/15E148",
        }
        btc_headers = _auth_header(self.btc_user)

        # ---- Part A: /api/attendance/session Layer-2 guard ----
        ev_live_a = self._create_temp_event(status_val="ongoing", start_offset_hours=0)
        ev_live_a.title = f"Live Overlap A {self.tag}"
        ev_live_a.start_time = now - timedelta(minutes=5)
        ev_live_a.end_time = now + timedelta(minutes=115)
        ev_live_a.registration_deadline = now - timedelta(minutes=30)
        ev_live_a.attendance_mode = "gps_only"

        ev_live_b = self._create_temp_event(status_val="ongoing", start_offset_hours=0)
        ev_live_b.title = f"Live Overlap B {self.tag}"
        ev_live_b.start_time = now - timedelta(minutes=2)
        ev_live_b.end_time = now + timedelta(minutes=118)
        ev_live_b.registration_deadline = now - timedelta(minutes=30)
        ev_live_b.attendance_mode = "gps_only"

        self.db.add_all([
            EventRegistration(event_id=ev_live_a.id, user_id=self.student_user.id, status="registered"),
            EventRegistration(event_id=ev_live_b.id, user_id=self.student_user.id, status="registered"),
        ])
        att_live_a = Attendance(
            event_id=ev_live_a.id,
            user_id=self.student_user.id,
            check_type="CHECKIN",
            checked_at=now,
            gps_valid=True,
            face_valid=True,
            liveness_passed=True,
            is_valid=True,
            validation_status="VALID",
        )
        self.db.add(att_live_a)
        self.db.commit()

        # VALID attendance on A blocks /session on overlapping B
        r_sess_valid = self.client.post(
            "/api/attendance/session",
            headers=mobile_headers,
            json={"event_id": ev_live_b.id, "check_type": "CHECKIN"},
        )
        self.assertEqual(r_sess_valid.status_code, 400, r_sess_valid.text)
        self.assertIn(ev_live_a.title, r_sess_valid.json()["detail"])

        # PENDING_REVIEW attendance on A ALSO blocks /session on B
        att_live_a.is_valid = False
        att_live_a.validation_status = "PENDING_REVIEW"
        self.db.commit()
        r_sess_pending = self.client.post(
            "/api/attendance/session",
            headers=mobile_headers,
            json={"event_id": ev_live_b.id, "check_type": "CHECKIN"},
        )
        self.assertEqual(r_sess_pending.status_code, 400, r_sess_pending.text)

        # REJECTED attendance on A does NOT block /session on B
        att_live_a.is_valid = False
        att_live_a.validation_status = "REJECTED"
        self.db.commit()
        r_sess_rejected = self.client.post(
            "/api/attendance/session",
            headers=mobile_headers,
            json={"event_id": ev_live_b.id, "check_type": "CHECKIN"},
        )
        self.assertEqual(r_sess_rejected.status_code, 200, r_sess_rejected.text)

        # INVALID attendance on A also does NOT block /session on B
        att_live_a.is_valid = False
        att_live_a.validation_status = "INVALID"
        self.db.commit()
        r_sess_invalid = self.client.post(
            "/api/attendance/session",
            headers=mobile_headers,
            json={"event_id": ev_live_b.id, "check_type": "CHECKIN"},
        )
        self.assertEqual(r_sess_invalid.status_code, 200, r_sess_invalid.text)

        # ---- Part B: /api/makeup/submit Layer-2 guard ----
        ev_mk_a = self._create_temp_event(status_val="ended", start_offset_hours=-4)
        ev_mk_a.title = f"Makeup Overlap A {self.tag}"
        ev_mk_a.start_time = now - timedelta(hours=4)
        ev_mk_a.end_time = now - timedelta(hours=2)
        ev_mk_a.registration_deadline = now - timedelta(hours=5)

        ev_mk_b = self._create_temp_event(status_val="ended", start_offset_hours=-4)
        ev_mk_b.title = f"Makeup Overlap B {self.tag}"
        ev_mk_b.start_time = now - timedelta(hours=3, minutes=30)
        ev_mk_b.end_time = now - timedelta(hours=1, minutes=30)
        ev_mk_b.registration_deadline = now - timedelta(hours=5)

        self.db.add_all([
            EventRegistration(event_id=ev_mk_a.id, user_id=self.student_user.id, status="registered"),
            EventRegistration(event_id=ev_mk_b.id, user_id=self.student_user.id, status="registered"),
        ])
        mk_a = MakeupRequest(
            event_id=ev_mk_a.id,
            user_id=self.student_user.id,
            check_type="CHECKIN",
            reason="Bị lỗi mạng khi điểm danh.",
            status="PENDING_REVIEW",
            submitted_at=now,
        )
        self.db.add(mk_a)
        self.db.commit()

        img_bytes = _make_jpeg_with_exif_and_trailing_bytes()
        # PENDING_REVIEW makeup on A blocks /makeup/submit on overlapping B
        r_mk_blocked = self.client.post(
            "/api/makeup/submit",
            headers=stu_headers,
            data={"event_id": ev_mk_b.id, "check_type": "CHECKIN", "reason": "Xin điểm danh bù sự kiện B hợp lệ."},
            files=[("evidences", ("proof.jpg", img_bytes, "image/jpeg"))],
        )
        self.assertEqual(r_mk_blocked.status_code, 400, r_mk_blocked.text)
        self.assertIn(ev_mk_a.title, r_mk_blocked.json()["detail"])

        # REJECTED makeup on A does NOT block /makeup/submit on B
        mk_a.status = "REJECTED"
        self.db.commit()
        r_mk_ok = self.client.post(
            "/api/makeup/submit",
            headers=stu_headers,
            data={"event_id": ev_mk_b.id, "check_type": "CHECKIN", "reason": "Xin điểm danh bù sự kiện B sau khi A bị từ chối."},
            files=[("evidences", ("proof2.jpg", img_bytes, "image/jpeg"))],
        )
        self.assertEqual(r_mk_ok.status_code, 200, r_mk_ok.text)
        self.db.rollback()
        for ev_row in (
            self.db.query(MakeupEvidence.image_url)
            .join(MakeupRequest, MakeupRequest.id == MakeupEvidence.makeup_request_id)
            .filter(MakeupRequest.event_id == ev_mk_b.id)
            .all()
        ):
            if ev_row[0]:
                self.created_upload_urls.append(ev_row[0])

        # ---- Part C: BTC approve_attendance / bulk_review_attendance / review_makeup_request / bulk_review_makeup_requests ----
        stu2 = self._create_temp_user(
            "student",
            f"sv_ov_{self.tag}",
            get_password_hash(self.pw_plain),
            student_code=f"OV{self.tag.upper()[:6]}",
        )
        ev_rev_a = self._create_temp_event(status_val="ended", start_offset_hours=-3)
        ev_rev_a.title = f"Review Overlap A {self.tag}"
        ev_rev_a.start_time = now - timedelta(hours=3)
        ev_rev_a.end_time = now - timedelta(hours=1)
        ev_rev_a.registration_deadline = now - timedelta(hours=4)

        ev_rev_b = self._create_temp_event(status_val="ended", start_offset_hours=-3)
        ev_rev_b.title = f"Review Overlap B {self.tag}"
        ev_rev_b.start_time = now - timedelta(hours=2, minutes=30)
        ev_rev_b.end_time = now - timedelta(minutes=30)
        ev_rev_b.registration_deadline = now - timedelta(hours=4)

        self.db.add_all([
            EventRegistration(event_id=ev_rev_a.id, user_id=stu2.id, status="registered"),
            EventRegistration(event_id=ev_rev_b.id, user_id=stu2.id, status="registered"),
        ])
        att_rev_a = Attendance(
            event_id=ev_rev_a.id,
            user_id=stu2.id,
            check_type="CHECKIN",
            checked_at=now - timedelta(hours=2),
            gps_valid=True,
            face_valid=True,
            liveness_passed=True,
            is_valid=True,
            validation_status="VALID",
        )
        att_rev_b = Attendance(
            event_id=ev_rev_b.id,
            user_id=stu2.id,
            check_type="CHECKIN",
            checked_at=now - timedelta(hours=2),
            gps_valid=True,
            face_valid=False,
            liveness_passed=True,
            is_valid=False,
            validation_status="PENDING_REVIEW",
        )
        mk_rev_b = MakeupRequest(
            event_id=ev_rev_b.id,
            user_id=stu2.id,
            check_type="CHECKOUT",
            reason="Lỗi mạng lúc check-out.",
            status="PENDING_REVIEW",
            submitted_at=now,
        )
        self.db.add_all([att_rev_a, att_rev_b, mk_rev_b])
        self.db.commit()

        # 1. Single approve_attendance on B blocked by VALID on A -> 400
        r_app_blk = self.client.post(f"/api/btc/attendance/{att_rev_b.id}/approve", headers=btc_headers)
        self.assertEqual(r_app_blk.status_code, 400, r_app_blk.text)
        self.assertIn(ev_rev_a.title, r_app_blk.json()["detail"])

        # 2. Bulk approve_attendance on B skips cleanly with overlap reason
        r_bulk_att = self.client.post(
            "/api/btc/attendance/bulk-review",
            headers=btc_headers,
            json={"attendance_ids": [att_rev_b.id], "action": "approve"},
        )
        self.assertEqual(r_bulk_att.status_code, 200, r_bulk_att.text)
        self.assertEqual(r_bulk_att.json()["succeeded_count"], 0)
        self.assertEqual(r_bulk_att.json()["skipped_count"], 1)
        self.assertIn(ev_rev_a.title, r_bulk_att.json()["skipped"][0]["reason"])

        # 3. Single review_makeup_request (APPROVED) on B blocked by VALID on A -> 400
        r_mk_rev_blk = self.client.post(
            f"/api/btc/makeup/{mk_rev_b.id}/review",
            headers=btc_headers,
            json={"status": "APPROVED", "review_note": "Thử duyệt trùng giờ"},
        )
        self.assertEqual(r_mk_rev_blk.status_code, 400, r_mk_rev_blk.text)
        self.assertIn(ev_rev_a.title, r_mk_rev_blk.json()["detail"])

        # 4. Bulk review_makeup_requests (approve) on B skips cleanly
        r_bulk_mk = self.client.post(
            "/api/btc/makeup/bulk-review",
            headers=btc_headers,
            json={"makeup_ids": [mk_rev_b.id], "action": "approve"},
        )
        self.assertEqual(r_bulk_mk.status_code, 200, r_bulk_mk.text)
        self.assertEqual(r_bulk_mk.json()["succeeded_count"], 0)
        self.assertEqual(r_bulk_mk.json()["skipped_count"], 1)
        self.assertIn(ev_rev_a.title, r_bulk_mk.json()["skipped"][0]["reason"])

        # 5. Once A's attendance becomes INVALID, BTC approving B's attendance and makeup MUST succeed (200)
        self.db.rollback()
        att_rev_a_fresh = self.db.query(Attendance).filter(Attendance.id == att_rev_a.id).first()
        att_rev_a_fresh.is_valid = False
        att_rev_a_fresh.validation_status = "INVALID"
        self.db.commit()

        r_app_ok = self.client.post(f"/api/btc/attendance/{att_rev_b.id}/approve", headers=btc_headers)
        self.assertEqual(r_app_ok.status_code, 200, r_app_ok.text)
        r_mk_rev_ok = self.client.post(
            f"/api/btc/makeup/{mk_rev_b.id}/review",
            headers=btc_headers,
            json={"status": "APPROVED", "review_note": "Duyệt sau khi A là INVALID"},
        )
        self.assertEqual(r_mk_rev_ok.status_code, 200, r_mk_rev_ok.text)

    def test_plan1_auth_bearerless_logout_and_bulk_lock_revokes_refresh(self):
        from app.core.config import settings
        from app.models.models import RefreshToken

        cookie_name = settings.REFRESH_COOKIE_NAME
        stu = self._create_temp_user(
            "student",
            f"sv_p1_{self.tag}",
            self.student_user.password_hash,
            student_code=f"CT09P1{self.tag[:4].upper()}",
        )
        self.db.commit()

        # 1. Login -> get refresh cookie -> call /auth/logout WITHOUT Bearer header -> cookie must be revoked!
        c1 = TestClient(app)
        r_in = c1.post("/api/auth/login", json={"username": stu.username, "password": self.pw_plain})
        self.assertEqual(r_in.status_code, 200, r_in.text)
        rt1 = c1.cookies.get(cookie_name)
        self.assertTrue(rt1)

        r_out = c1.post("/api/auth/logout")
        self.assertEqual(r_out.status_code, 200, r_out.text)

        c_check = TestClient(app)
        c_check.cookies.set(cookie_name, rt1)
        self.assertEqual(c_check.post("/api/auth/refresh").status_code, 401)

        # 2. Login again -> Admin bulk-locks student -> refresh_tokens MUST be revoked immediately!
        c2 = TestClient(app)
        r_in2 = c2.post("/api/auth/login", json={"username": stu.username, "password": self.pw_plain})
        self.assertEqual(r_in2.status_code, 200, r_in2.text)
        rt2 = c2.cookies.get(cookie_name)
        self.assertTrue(rt2)

        r_lock = self.client.post(
            "/api/admin/users/bulk-action",
            headers=_auth_header(self.admin_user),
            json={"user_ids": [stu.id], "action": "lock"},
        )
        self.assertEqual(r_lock.status_code, 200, r_lock.text)
        self.assertEqual(r_lock.json()["succeeded_count"], 1)

        self.db.rollback()
        active_rt = (
            self.db.query(RefreshToken)
            .filter(RefreshToken.user_id == stu.id, RefreshToken.revoked_at.is_(None))
            .count()
        )
        self.assertEqual(active_rt, 0)

    def test_plan3_mutual_pending_approval_duration_admin_override_and_conflict_cancel(self):
        from app.models.models import Attendance, EventRegistration, MakeupRequest

        now = vn_now()
        btc_headers = _auth_header(self.btc_user)
        admin_headers = _auth_header(self.admin_user)
        stu = self._create_temp_user(
            "student",
            f"sv_p3_{self.tag}",
            self.student_user.password_hash,
            student_code=f"CT09P3{self.tag[:4].upper()}",
        )
        self.db.commit()
        stu_headers = _auth_header(stu)

        # 1. BIZ-02: Event > 72h rejected on create (400) and ended-in-past event rejected on create (400)
        cat = self._create_temp_category(is_active=True)
        self.db.commit()
        cat_id = cat.id
        r_long = self.client.post(
            "/api/btc/events",
            headers=btc_headers,
            json={
                "title": f"Too Long Event {self.tag}",
                "category_id": cat_id,
                "organizer_name": "BTC Test",
                "location_name": "Hội trường",
                "latitude": 20.9806,
                "longitude": 105.7962,
                "radius_meters": 100,
                "start_time": (now + timedelta(days=2)).isoformat(timespec="seconds"),
                "end_time": (now + timedelta(days=10)).isoformat(timespec="seconds"),
                "registration_deadline": (now + timedelta(days=1)).isoformat(timespec="seconds"),
                "max_seats": 50,
                "drl_points": 3,
            },
        )
        self.assertEqual(r_long.status_code, 400, r_long.text)

        r_past = self.client.post(
            "/api/btc/events",
            headers=btc_headers,
            json={
                "title": f"Past Event {self.tag}",
                "category_id": cat_id,
                "organizer_name": "BTC Test",
                "location_name": "Hội trường",
                "latitude": 20.9806,
                "longitude": 105.7962,
                "radius_meters": 100,
                "start_time": (now - timedelta(hours=4)).isoformat(timespec="seconds"),
                "end_time": (now - timedelta(hours=2)).isoformat(timespec="seconds"),
                "registration_deadline": (now - timedelta(hours=5)).isoformat(timespec="seconds"),
                "max_seats": 50,
                "drl_points": 3,
            },
        )
        self.assertEqual(r_past.status_code, 400, r_past.text)

        # 2. BIZ-01: Mutual PENDING_REVIEW approval deadlock resolved (first succeeds, second blocked)
        ev_a = self._create_temp_event(status_val="ended", start_offset_hours=-3)
        ev_b = self._create_temp_event(status_val="ended", start_offset_hours=-2)
        ev_a.title = f"MutualA {self.tag}"
        ev_b.title = f"MutualB {self.tag}"
        self.db.add_all([
            EventRegistration(event_id=ev_a.id, user_id=stu.id, status="registered"),
            EventRegistration(event_id=ev_b.id, user_id=stu.id, status="registered"),
        ])
        att_a = Attendance(
            event_id=ev_a.id,
            user_id=stu.id,
            check_type="CHECKIN",
            checked_at=now - timedelta(hours=2),
            gps_valid=True,
            face_valid=False,
            liveness_passed=True,
            is_valid=False,
            validation_status="PENDING_REVIEW",
        )
        att_b = Attendance(
            event_id=ev_b.id,
            user_id=stu.id,
            check_type="CHECKIN",
            checked_at=now - timedelta(hours=2),
            gps_valid=True,
            face_valid=False,
            liveness_passed=True,
            is_valid=False,
            validation_status="PENDING_REVIEW",
        )
        self.db.add_all([att_a, att_b])
        self.db.commit()

        r_app_a = self.client.post(f"/api/btc/attendance/{att_a.id}/approve", headers=btc_headers)
        self.assertEqual(r_app_a.status_code, 200, r_app_a.text)
        r_app_b = self.client.post(f"/api/btc/attendance/{att_b.id}/approve", headers=btc_headers)
        self.assertEqual(r_app_b.status_code, 400, r_app_b.text)

        # 3. BIZ-03: BTC cannot override REJECTED attendance (409), Admin CAN override with reason (200)
        ev_c = self._create_temp_event(status_val="ended", start_offset_hours=-10)
        ev_c.title = f"OverrideC {self.tag}"
        self.db.add(EventRegistration(event_id=ev_c.id, user_id=stu.id, status="registered"))
        att_rej = Attendance(
            event_id=ev_c.id,
            user_id=stu.id,
            check_type="CHECKIN",
            checked_at=now - timedelta(hours=9),
            gps_valid=True,
            face_valid=False,
            liveness_passed=True,
            is_valid=False,
            validation_status="REJECTED",
        )
        self.db.add(att_rej)
        self.db.commit()

        r_btc_ov = self.client.post(
            f"/api/btc/attendance/{att_rej.id}/approve",
            headers=btc_headers,
            json={"reason": "BTC thử ghi đè"},
        )
        self.assertEqual(r_btc_ov.status_code, 409, r_btc_ov.text)

        r_adm_no_note = self.client.post(
            f"/api/btc/attendance/{att_rej.id}/approve",
            headers=admin_headers,
            json={"reason": ""},
        )
        self.assertEqual(r_adm_no_note.status_code, 400, r_adm_no_note.text)

        r_adm_ov = self.client.post(
            f"/api/btc/attendance/{att_rej.id}/approve",
            headers=admin_headers,
            json={"reason": "Admin xác minh sinh viên có mặt thực tế"},
        )
        self.assertEqual(r_adm_ov.status_code, 200, r_adm_ov.text)

        # 4. BIZ-05: Conflict-exception cancel allowed past registration_deadline (still before start_time)
        ev_x = self._create_temp_event(status_val="upcoming", start_offset_hours=73)
        ev_y = self._create_temp_event(status_val="upcoming", start_offset_hours=74)
        ev_x.title = f"ConflictCancelX {self.tag}"
        ev_x.registration_deadline = now - timedelta(minutes=10)
        ev_y.title = f"ConflictCancelY {self.tag}"
        self.db.add_all([
            EventRegistration(event_id=ev_x.id, user_id=stu.id, status="registered"),
            EventRegistration(event_id=ev_y.id, user_id=stu.id, status="registered"),
        ])
        self.db.commit()

        r_cancel_ok = self.client.delete(f"/api/events/{ev_x.id}/register", headers=stu_headers)
        self.assertEqual(r_cancel_ok.status_code, 200, r_cancel_ok.text)

    def test_plan4_transfer_organizer_lock_releases_seat_history_blocked_and_makeup_cap3(self):
        from app.models.models import Attendance, Event, EventRegistration, MakeupRequest

        now = vn_now()
        admin_headers = _auth_header(self.admin_user)
        btc2 = self._create_temp_user("btc", f"btc2_p4_{self.tag}", self.btc_user.password_hash)
        stu = self._create_temp_user(
            "student",
            f"sv_p4_{self.tag}",
            self.student_user.password_hash,
            student_code=f"CT09P4{self.tag[:4].upper()}",
        )
        self.db.commit()
        stu_headers = _auth_header(stu)

        # 1. Shared BTC Workspace: redundant transfer-organizer route was removed (404)
        ev_tr = self._create_temp_event(status_val="upcoming", start_offset_hours=96)
        ev_tr.title = f"TransferEv {self.tag}"
        self.db.commit()
        r_tr = self.client.patch(
            f"/api/admin/events/{ev_tr.id}/transfer-organizer",
            headers=admin_headers,
            json={"new_organizer_id": btc2.id, "reason": "Bàn giao phụ trách"},
        )
        self.assertEqual(r_tr.status_code, 404, r_tr.text)

        # 2. SYS-03: Locking student releases upcoming registration seat & decrements current_seats
        r_reg = self.client.post(f"/api/events/{ev_tr.id}/register", headers=stu_headers)
        self.assertEqual(r_reg.status_code, 200, r_reg.text)
        r_lock_stu = self.client.put(
            f"/api/admin/users/{stu.id}",
            headers=admin_headers,
            json={"is_active": False},
        )
        self.assertEqual(r_lock_stu.status_code, 200, r_lock_stu.text)
        self.db.rollback()
        reg_after = (
            self.db.query(EventRegistration)
            .filter(EventRegistration.event_id == ev_tr.id, EventRegistration.user_id == stu.id)
            .first()
        )
        self.assertEqual(reg_after.status, "cancelled")
        ev_tr_after = self.db.query(Event).filter(Event.id == ev_tr.id).first()
        self.assertEqual(int(ev_tr_after.current_seats or 0), 0)

        # Unlock student for history & makeup checks (locking bumped token_version, so re-issue token)
        r_unlk = self.client.put(
            f"/api/admin/users/{stu.id}",
            headers=admin_headers,
            json={"is_active": True},
        )
        self.assertEqual(r_unlk.status_code, 200, r_unlk.text)
        self.db.rollback()
        stu = self.db.query(User).filter(User.id == stu.id).first()
        stu_headers = _auth_header(stu)

        # 3. SYS-04: Locked event in /attendance/my-summary returns status="blocked" & earned_drl=0
        ev_lck = self._create_temp_event(status_val="ended", start_offset_hours=-5)
        ev_lck.title = f"LockedHist {self.tag}"
        ev_lck.moderation_status = "locked"
        ev_lck.registration_open = False
        self.db.add(EventRegistration(event_id=ev_lck.id, user_id=stu.id, status="registered"))
        self.db.add_all([
            Attendance(
                event_id=ev_lck.id,
                user_id=stu.id,
                check_type="CHECKIN",
                checked_at=now - timedelta(hours=5),
                gps_valid=True,
                face_valid=True,
                liveness_passed=True,
                is_valid=True,
                validation_status="VALID",
            ),
            Attendance(
                event_id=ev_lck.id,
                user_id=stu.id,
                check_type="CHECKOUT",
                checked_at=now - timedelta(hours=3),
                gps_valid=True,
                face_valid=True,
                liveness_passed=True,
                is_valid=True,
                validation_status="VALID",
            ),
        ])
        self.db.commit()

        r_sum = self.client.get("/api/attendance/my-summary", headers=stu_headers)
        self.assertEqual(r_sum.status_code, 200, r_sum.text)
        matched_rows = [row for row in r_sum.json() if row["event_id"] == ev_lck.id]
        self.assertEqual(len(matched_rows), 1)
        self.assertEqual(matched_rows[0]["status"], "blocked")
        self.assertEqual(matched_rows[0]["earned_drl"], 0)

        # 4. SYS-04: Makeup max-3 attempts cap per (event, student)
        ev_mk = self._create_temp_event(status_val="ended", start_offset_hours=-4)
        ev_mk.title = f"MakeupCap {self.tag}"
        ev_mk.start_time = now - timedelta(hours=3)
        ev_mk.end_time = now - timedelta(hours=1)
        ev_mk.registration_open = False
        self.db.add(EventRegistration(event_id=ev_mk.id, user_id=stu.id, status="registered"))
        for i in range(3):
            self.db.add(
                MakeupRequest(
                    event_id=ev_mk.id,
                    user_id=stu.id,
                    check_type="CHECKIN",
                    reason=f"Rejected attempt {i + 1}",
                    status="REJECTED",
                    submitted_at=now - timedelta(minutes=20 - i),
                )
            )
        self.db.commit()

        img = Image.new("RGB", (64, 64), color=(100, 120, 140))
        buf = io.BytesIO()
        img.save(buf, format="JPEG")
        r_mk4 = self.client.post(
            "/api/makeup/submit",
            headers=stu_headers,
            data={"event_id": ev_mk.id, "check_type": "CHECKIN", "reason": "Lần thứ 4 cần kiểm tra giới hạn"},
            files=[("evidences", ("ev.jpg", buf.getvalue(), "image/jpeg"))],
        )
        self.assertEqual(r_mk4.status_code, 400, r_mk4.text)
        self.assertIn("3 lần", r_mk4.json()["detail"])

    # ------------------------------------------------------------------
    # Shared BTC Workspace, FIFO Waitlist & Deep Analytics Regressions
    # ------------------------------------------------------------------
    def test_shared_btc_workspace_cross_btc_operations_and_broadcast_sync(self):
        now = vn_now()
        btc2 = self._create_temp_user("btc", f"btc_shared_{self.tag}", self.btc_user.password_hash)
        ev = self._create_temp_event(status_val="ongoing", start_offset_hours=0)
        ev.start_time = now - timedelta(minutes=15)
        ev.end_time = now + timedelta(hours=2)
        ev.organizer_id = self.btc_user.id
        ev.organizer_name = "CLB An toàn thông tin KMA"
        self.db.add(EventRegistration(event_id=ev.id, user_id=self.student_user.id, status="registered"))
        mk = MakeupRequest(
            event_id=ev.id,
            user_id=self.student_user.id,
            check_type="CHECKIN",
            reason="Minh chứng đồng bộ BTC",
            status="PENDING_REVIEW",
        )
        self.db.add(mk)
        self.db.commit()
        self.db.refresh(mk)

        btc2_hdrs = _auth_header(btc2)
        admin_hdrs = _auth_header(self.admin_user)

        # btc2 sees self.btc_user's event in /btc/events, can fetch kiosk token, registrants, and approve makeup
        r_list = self.client.get("/api/btc/events", headers=btc2_hdrs)
        self.assertEqual(r_list.status_code, 200)
        self.assertTrue(any(item["id"] == ev.id for item in r_list.json()))

        r_kiosk = self.client.get(f"/api/btc/events/{ev.id}/kiosk-token", headers=btc2_hdrs)
        self.assertEqual(r_kiosk.status_code, 200, r_kiosk.text)

        r_regs = self.client.get(f"/api/btc/events/{ev.id}/registrants", headers=btc2_hdrs)
        self.assertEqual(r_regs.status_code, 200, r_regs.text)
        self.assertEqual(len(r_regs.json()), 1)

        r_app = self.client.post(
            f"/api/btc/makeup/{mk.id}/review",
            headers=btc2_hdrs,
            json={"status": "APPROVED", "review_note": "BTC khác duyệt đồng bộ"},
        )
        self.assertEqual(r_app.status_code, 200, r_app.text)

        # Admin locks event -> shared broadcast notification visible to both BTCs and Admin; btc2 blocked from editing
        r_lock = self.client.patch(
            f"/api/admin/events/{ev.id}/moderation",
            headers=admin_hdrs,
            json={"moderation_status": "locked", "reason": "Kiểm tra vi phạm nội dung"},
        )
        self.assertEqual(r_lock.status_code, 200, r_lock.text)

        r_notifs_btc2 = self.client.get("/api/notifications", headers=btc2_hdrs)
        self.assertEqual(r_notifs_btc2.status_code, 200)
        self.assertTrue(any(ev.title in (n.get("content") or "") for n in r_notifs_btc2.json()))

        r_notifs_admin = self.client.get("/api/notifications", headers=admin_hdrs)
        self.assertEqual(r_notifs_admin.status_code, 200)
        self.assertTrue(any(ev.title in (n.get("content") or "") for n in r_notifs_admin.json()))

        # Deleting a BTC who created events succeeds and re-attributes Event.organizer_id cleanly
        ev_del_btc = self._create_temp_event(status_val="upcoming", start_offset_hours=48)
        ev_del_btc.organizer_id = btc2.id
        ev_del_btc.organizer_name = "Đoàn Thanh niên KMA"
        self.db.commit()

        r_del_user = self.client.delete(f"/api/admin/users/{btc2.id}", headers=admin_hdrs)
        self.assertEqual(r_del_user.status_code, 200, r_del_user.text)
        self.db.rollback()
        ev_after = self.db.query(Event).filter(Event.id == ev_del_btc.id).first()
        self.assertIsNotNone(ev_after)
        self.assertEqual(ev_after.organizer_id, self.admin_user.id)
        self.assertEqual(ev_after.organizer_name, "Đoàn Thanh niên KMA")

    def test_waitlist_fifo_auto_promote_overlap_guard_and_manual_btc_actions(self):
        stu1 = self._create_temp_user("student", f"sv_wl1_{self.tag}", self.student_user.password_hash, student_code=f"WL1{self.tag[:5].upper()}")
        stu2 = self._create_temp_user("student", f"sv_wl2_{self.tag}", self.student_user.password_hash, student_code=f"WL2{self.tag[:5].upper()}")
        stu3 = self._create_temp_user("student", f"sv_wl3_{self.tag}", self.student_user.password_hash, student_code=f"WL3{self.tag[:5].upper()}")
        stu4 = self._create_temp_user("student", f"sv_wl4_{self.tag}", self.student_user.password_hash, student_code=f"WL4{self.tag[:5].upper()}")
        stu5 = self._create_temp_user("student", f"sv_wl5_{self.tag}", self.student_user.password_hash, student_code=f"WL5{self.tag[:5].upper()}")

        ev = self._create_temp_event(status_val="upcoming", start_offset_hours=60)
        ev.max_seats = 1
        ev_conflict = self._create_temp_event(status_val="upcoming", start_offset_hours=60)
        ev_conflict.max_seats = 10
        self.db.commit()

        h1, h2, h3, h4, h5 = (
            _auth_header(stu1),
            _auth_header(stu2),
            _auth_header(stu3),
            _auth_header(stu4),
            _auth_header(stu5),
        )
        btc_hdrs = _auth_header(self.btc_user)

        # 1. Joining waitlist while seat is still free must be rejected (400)
        r_early = self.client.post(f"/api/events/{ev.id}/waitlist", headers=h1)
        self.assertEqual(r_early.status_code, 400, r_early.text)

        # 2. stu1 registers officially -> event is full (1/1)
        r_reg1 = self.client.post(f"/api/events/{ev.id}/register", headers=h1)
        self.assertEqual(r_reg1.status_code, 200, r_reg1.text)

        # 3. stu2 already registered for overlapping ev_conflict -> blocked from joining waitlist (400)
        self.assertEqual(self.client.post(f"/api/events/{ev_conflict.id}/register", headers=h2).status_code, 200)
        r_wl2 = self.client.post(f"/api/events/{ev.id}/waitlist", headers=h2)
        self.assertEqual(r_wl2.status_code, 400, r_wl2.text)

        # 4. stu3 (#1) and stu4 (#2) join FIFO waitlist cleanly
        r_wl3 = self.client.post(f"/api/events/{ev.id}/waitlist", headers=h3)
        self.assertEqual(r_wl3.status_code, 200, r_wl3.text)
        self.assertEqual(r_wl3.json()["data"]["waitlist_position"], 1)

        r_wl4 = self.client.post(f"/api/events/{ev.id}/waitlist", headers=h4)
        self.assertEqual(r_wl4.status_code, 200, r_wl4.text)
        self.assertEqual(r_wl4.json()["data"]["waitlist_position"], 2)

        # include_waitlisted=true returns ev for stu3 with is_waitlisted=True
        r_my = self.client.get("/api/events?registered_only=true&include_waitlisted=true", headers=h3)
        self.assertEqual(r_my.status_code, 200)
        mine = [item for item in r_my.json() if item["id"] == ev.id]
        self.assertEqual(len(mine), 1)
        self.assertTrue(mine[0]["is_waitlisted"])
        self.assertEqual(mine[0]["waitlist_position"], 1)

        # 5. stu1 cancels registration -> stu3 (#1) is AUTO-PROMOTED to registered; stu4 shifts to #1
        r_cancel1 = self.client.delete(f"/api/events/{ev.id}/register", headers=h1)
        self.assertEqual(r_cancel1.status_code, 200, r_cancel1.text)

        r_det3 = self.client.get(f"/api/events/{ev.id}", headers=h3)
        self.assertEqual(r_det3.status_code, 200)
        self.assertTrue(r_det3.json()["is_registered"])
        self.assertFalse(r_det3.json()["is_waitlisted"])
        self.assertEqual(r_det3.json()["current_seats"], 1)
        self.assertEqual(r_det3.json()["waitlist_count"], 1)

        # 6. stu4 registers for overlapping ev_conflict; stu5 joins ev waitlist (#2).
        #    When BTC increases max_seats 1 -> 2, stu4 is skipped due to conflict and stu5 is AUTO-PROMOTED!
        self.assertEqual(self.client.post(f"/api/events/{ev_conflict.id}/register", headers=h4).status_code, 200)
        r_wl5 = self.client.post(f"/api/events/{ev.id}/waitlist", headers=h5)
        self.assertEqual(r_wl5.status_code, 200, r_wl5.text)

        r_inc = self.client.put(f"/api/btc/events/{ev.id}", headers=btc_hdrs, json={"max_seats": 2})
        self.assertEqual(r_inc.status_code, 200, r_inc.text)

        r_det5 = self.client.get(f"/api/events/{ev.id}", headers=h5)
        self.assertTrue(r_det5.json()["is_registered"])
        self.assertEqual(r_det5.json()["current_seats"], 2)

        # 7. BTC waitlist table lists stu4 with has_conflict=True; manual promote blocked (400); remove succeeds (200)
        r_wl_btc = self.client.get(f"/api/btc/events/{ev.id}/waitlist", headers=btc_hdrs)
        self.assertEqual(r_wl_btc.status_code, 200, r_wl_btc.text)
        wl_rows = r_wl_btc.json()
        self.assertEqual(len(wl_rows), 1)
        self.assertEqual(wl_rows[0]["user_id"], stu4.id)
        self.assertTrue(wl_rows[0]["has_conflict"])

        # Increase seats to 3 and try manual promote on conflicting stu4 -> 400
        self.assertEqual(self.client.put(f"/api/btc/events/{ev.id}", headers=btc_hdrs, json={"max_seats": 3}).status_code, 200)
        r_man_bad = self.client.post(f"/api/btc/events/{ev.id}/waitlist/{stu4.id}/promote", headers=btc_hdrs)
        self.assertEqual(r_man_bad.status_code, 400, r_man_bad.text)

        r_man_rm = self.client.delete(f"/api/btc/events/{ev.id}/waitlist/{stu4.id}", headers=btc_hdrs)
        self.assertEqual(r_man_rm.status_code, 200, r_man_rm.text)

        # 8. Fill seat 3 with stu1, then stu2 leaves waitlist cleanly via student endpoint
        self.assertEqual(self.client.post(f"/api/events/{ev.id}/register", headers=h1).status_code, 200)
        self.assertEqual(self.client.delete(f"/api/events/{ev_conflict.id}/register", headers=h2).status_code, 200)
        self.assertEqual(self.client.post(f"/api/events/{ev.id}/waitlist", headers=h2).status_code, 200)
        r_leave = self.client.delete(f"/api/events/{ev.id}/waitlist", headers=h2)
        self.assertEqual(r_leave.status_code, 200, r_leave.text)
        self.assertFalse(r_leave.json()["data"]["is_waitlisted"])

    def test_deep_analytics_api_and_4sheet_excel_export(self):
        ev = self._create_temp_event(status_val="ended", start_offset_hours=-6)
        self.student_user.faculty = "An toàn thông tin"
        self.student_user.cohort = "AT20"
        self.student_user.class_name = "AT20A"
        self.db.add(EventRegistration(event_id=ev.id, user_id=self.student_user.id, status="registered"))
        self.db.add_all([
            Attendance(event_id=ev.id, user_id=self.student_user.id, check_type="CHECKIN", is_valid=True),
            Attendance(event_id=ev.id, user_id=self.student_user.id, check_type="CHECKOUT", is_valid=True),
        ])
        self.db.commit()

        # Student forbidden (403)
        self.assertEqual(
            self.client.get("/api/btc/reports/analytics", headers=_auth_header(self.student_user)).status_code,
            403,
        )

        # BTC & Admin receive complete analytics JSON scoped by category_id
        for hdrs in (_auth_header(self.btc_user), _auth_header(self.admin_user)):
            r_an = self.client.get(f"/api/btc/reports/analytics?category_id={ev.category_id}", headers=hdrs)
            self.assertEqual(r_an.status_code, 200, r_an.text)
            body = r_an.json()
            for key in (
                "overview",
                "monthly_trend",
                "by_faculty",
                "by_cohort",
                "by_class",
                "by_category",
                "top_events",
                "high_noshow_events",
            ):
                self.assertIn(key, body)
            self.assertEqual(body["overview"]["total_events"], 1)
            self.assertEqual(body["overview"]["total_registrations"], 1)
            self.assertEqual(body["overview"]["total_attended"], 1)
            self.assertEqual(body["overview"]["completion_rate"], 100.0)
            self.assertEqual(body["overview"]["no_show_rate"], 0.0)

        # Excel export returns valid 4-sheet .xlsx
        r_xlsx = self.client.get(
            f"/api/btc/reports/analytics/export?category_id={ev.category_id}",
            headers=_auth_header(self.btc_user),
        )
        self.assertEqual(r_xlsx.status_code, 200, r_xlsx.text)
        self.assertTrue(r_xlsx.content.startswith(b"PK\x03\x04"))
        wb = load_workbook(io.BytesIO(r_xlsx.content))
        self.assertEqual(
            wb.sheetnames,
            ["TongQuanVaXuHuong", "XuHuongTheoThang", "TheoKhoaKhoaHocLop", "DanhMucVaSuKien"],
        )
        wb.close()

    def test_feature1_admin_users_export_directory_and_reset_handover(self):
        from app.core.config import settings
        from app.core.security import verify_password
        from app.models.models import RefreshToken
        from app.routers.admin_modules import users as admin_users_mod

        admin_users_mod._USER_EXPORT_LIMITER.reset_all()
        adm_hdrs = _auth_header(self.admin_user)

        stu_formula = self._create_temp_user(
            "student",
            f"exp_sv_{self.tag}",
            self.student_user.password_hash,
            student_code=f"EX{self.tag.upper()[:6]}",
        )
        stu_formula.full_name = "=CMD|' /C calc'!A0"
        stu_formula.class_name = "AT20A"
        stu_formula.cohort = "AT20"
        stu_formula.faculty = "An toàn thông tin"

        stu_short = self._create_temp_user(
            "student",
            f"s{self.tag[:3]}",
            self.student_user.password_hash,
            student_code=f"S{self.tag.upper()[:3]}",
        )
        btc_target = self._create_temp_user(
            "btc",
            f"exp_btc_{self.tag}",
            self.btc_user.password_hash,
        )
        self.db.commit()

        # Log in stu_formula to create an active RefreshToken row
        c_stu = TestClient(app)
        r_in = c_stu.post("/api/auth/login", json={"username": stu_formula.username, "password": self.pw_plain})
        self.assertEqual(r_in.status_code, 200, r_in.text)
        self.assertTrue(c_stu.cookies.get(settings.REFRESH_COOKIE_NAME))

        orig_hash = stu_formula.password_hash
        orig_tv = int(stu_formula.token_version or 1)

        # 1. Directory mode (.xlsx) — read-only, CWE-1236 sanitized, Cache-Control: no-store
        r_dir_xlsx = self.client.post(
            "/api/admin/users/export",
            headers=adm_hdrs,
            json={
                "mode": "directory",
                "format": "xlsx",
                "user_ids": [stu_formula.id, btc_target.id],
            },
        )
        self.assertEqual(r_dir_xlsx.status_code, 200, r_dir_xlsx.text)
        self.assertEqual(r_dir_xlsx.headers.get("cache-control"), "no-store")
        self.assertIn("attachment; filename=\"danh_sach_tai_khoan_", r_dir_xlsx.headers.get("content-disposition", ""))
        wb = load_workbook(io.BytesIO(r_dir_xlsx.content))
        self.assertEqual(wb.sheetnames, ["DanhSachTaiKhoan"])
        ws = wb["DanhSachTaiKhoan"]
        headers_row = [cell.value for cell in ws[1]]
        self.assertEqual(
            headers_row,
            ["STT", "Họ và tên", "Mã sinh viên", "Khoa", "Lớp", "Vai trò", "Mật khẩu"],
        )
        data_vals = [[cell.value for cell in row] for row in ws.iter_rows(min_row=2)]
        self.assertEqual(len(data_vals), 2)
        names_exported = {r[1] for r in data_vals}
        self.assertIn("'=CMD|' /C calc'!A0", names_exported)
        wb.close()

        # Directory mode (.csv) — UTF-8 BOM + formula sanitized + no secrets leaked
        r_dir_csv = self.client.post(
            "/api/admin/users/export",
            headers=adm_hdrs,
            json={
                "mode": "directory",
                "format": "csv",
                "user_ids": [stu_formula.id],
            },
        )
        self.assertEqual(r_dir_csv.status_code, 200, r_dir_csv.text)
        self.assertTrue(r_dir_csv.content.startswith(b"\xef\xbb\xbf"))
        csv_text = r_dir_csv.content.decode("utf-8-sig")
        self.assertIn("'=CMD|' /C calc'!A0", csv_text)
        self.assertNotIn(orig_hash, csv_text)

        self.db.rollback()
        stu_check = self.db.query(User).filter(User.id == stu_formula.id).first()
        self.assertEqual(stu_check.password_hash, orig_hash)
        self.assertEqual(int(stu_check.token_version or 1), orig_tv)

        # 2. Reset handover without confirm_reset=True -> 400
        r_no_confirm = self.client.post(
            "/api/admin/users/export",
            headers=adm_hdrs,
            json={
                "mode": "reset_handover",
                "format": "xlsx",
                "confirm_reset": False,
                "user_ids": [stu_formula.id],
            },
        )
        self.assertEqual(r_no_confirm.status_code, 400)

        # 3. Reset handover including Admin / self -> 400
        r_with_admin = self.client.post(
            "/api/admin/users/export",
            headers=adm_hdrs,
            json={
                "mode": "reset_handover",
                "format": "xlsx",
                "confirm_reset": True,
                "user_ids": [stu_formula.id, self.admin_user.id],
            },
        )
        self.assertEqual(r_with_admin.status_code, 400)
        self.assertIn("Quản trị viên", r_with_admin.json()["detail"])

        # 4. Reset handover with confirm_reset=True succeeds for students (normal + short code) & BTC
        r_reset = self.client.post(
            "/api/admin/users/export",
            headers=adm_hdrs,
            json={
                "mode": "reset_handover",
                "format": "xlsx",
                "confirm_reset": True,
                "user_ids": [stu_formula.id, stu_short.id, btc_target.id],
            },
        )
        self.assertEqual(r_reset.status_code, 200, r_reset.text)
        self.assertEqual(r_reset.headers.get("cache-control"), "no-store")
        wb2 = load_workbook(io.BytesIO(r_reset.content))
        self.assertEqual(wb2.sheetnames, ["PhieuBanGiaoTaiKhoan", "HuongDanDangNhap"])
        ws2 = wb2["PhieuBanGiaoTaiKhoan"]
        self.assertEqual(
            [cell.value for cell in ws2[1]],
            ["STT", "Họ và tên", "Mã sinh viên", "Khoa", "Lớp", "Vai trò", "Mật khẩu"],
        )
        pw_by_code = {row[2].value: row[6].value for row in ws2.iter_rows(min_row=2)}
        wb2.close()

        # Uniform 12-char readable one-time password for ALL roles (never equals student_code)
        from app.core.security import decrypt_initial_password
        from app.routers.admin_modules.common import _SAFE_TEMP_PW_ALPHABET
        from sqlalchemy.orm import undefer

        for code_key in (stu_formula.student_code, stu_short.student_code, btc_target.username):
            otp_val = pw_by_code[code_key]
            self.assertEqual(len(otp_val), 12)
            self.assertNotEqual(otp_val, code_key)
            self.assertTrue(all(ch in _SAFE_TEMP_PW_ALPHABET for ch in otp_val))

        # Verify DB password_hash + initial_password_enc updated, must_change_password=True, token_version incremented, refresh revoked
        self.db.rollback()
        stu_after = (
            self.db.query(User)
            .options(undefer(User.initial_password_enc))
            .filter(User.id == stu_formula.id)
            .first()
        )
        self.assertTrue(stu_after.must_change_password)
        self.assertEqual(int(stu_after.token_version or 1), orig_tv + 1)
        expected_otp = pw_by_code[stu_formula.student_code]
        self.assertTrue(verify_password(expected_otp, stu_after.password_hash))
        self.assertEqual(decrypt_initial_password(stu_after.initial_password_enc, stu_after.id), expected_otp)
        active_rts = (
            self.db.query(RefreshToken)
            .filter(RefreshToken.user_id == stu_formula.id, RefreshToken.revoked_at.is_(None))
            .count()
        )
        self.assertEqual(active_rts, 0)

    def test_feature2_last_active_btc_floor_protection(self):
        adm_hdrs = _auth_header(self.admin_user)
        # Isolate active BTC set so self.btc_user is the ONLY active BTC in DB during this test
        other_active_btc_ids = [
            r[0]
            for r in self.db.query(User.id)
            .filter(User.role == "btc", User.is_active == True, User.id != self.btc_user.id)  # noqa: E712
            .all()
        ]
        try:
            if other_active_btc_ids:
                self.db.query(User).filter(User.id.in_(other_active_btc_ids)).update(
                    {User.is_active: False}, synchronize_session=False
                )
                self.db.commit()

            # 1. Locking last active BTC -> 400
            r_lock = self.client.put(
                f"/api/admin/users/{self.btc_user.id}",
                headers=adm_hdrs,
                json={"is_active": False},
            )
            self.assertEqual(r_lock.status_code, 400, r_lock.text)
            self.assertIn("Ban Tổ Chức hoạt động cuối cùng", r_lock.json()["detail"])

            # 2. Demoting last active BTC -> student -> 400
            r_demote = self.client.put(
                f"/api/admin/users/{self.btc_user.id}",
                headers=adm_hdrs,
                json={"role": "student"},
            )
            self.assertEqual(r_demote.status_code, 400, r_demote.text)

            # 3. Promoting last active BTC -> admin -> 400
            r_promote = self.client.put(
                f"/api/admin/users/{self.btc_user.id}",
                headers=adm_hdrs,
                json={"role": "admin"},
            )
            self.assertEqual(r_promote.status_code, 400, r_promote.text)

            # 4. Benign rename with role="btc" unchanged -> 200
            r_rename = self.client.put(
                f"/api/admin/users/{self.btc_user.id}",
                headers=adm_hdrs,
                json={"full_name": f"Renamed BTC {self.tag}", "role": "btc"},
            )
            self.assertEqual(r_rename.status_code, 200, r_rename.text)

            # 5. Deleting last active BTC -> 400
            r_del = self.client.delete(f"/api/admin/users/{self.btc_user.id}", headers=adm_hdrs)
            self.assertEqual(r_del.status_code, 400, r_del.text)

            # 6. Bulk lock with 2 active BTCs locks 1 and skips the last active BTC
            btc2 = self._create_temp_user("btc", f"btc_floor2_{self.tag}", self.btc_user.password_hash)
            self.db.commit()

            r_bulk_lock = self.client.post(
                "/api/admin/users/bulk-action",
                headers=adm_hdrs,
                json={"action": "lock", "user_ids": [self.btc_user.id, btc2.id]},
            )
            self.assertEqual(r_bulk_lock.status_code, 200, r_bulk_lock.text)
            body_bl = r_bulk_lock.json()
            self.assertEqual(body_bl["succeeded_count"], 1)
            self.assertEqual(body_bl["skipped_count"], 1)
            self.assertIn("Ban Tổ Chức hoạt động cuối cùng", body_bl["skipped"][0]["reason"])

            # Unlock the locked one, then bulk delete 2 active BTCs -> deletes 1, keeps 1
            locked_id = body_bl["succeeded_ids"][0]
            self.assertEqual(
                self.client.put(f"/api/admin/users/{locked_id}", headers=adm_hdrs, json={"is_active": True}).status_code,
                200,
            )
            r_bulk_del = self.client.post(
                "/api/admin/users/bulk-action",
                headers=adm_hdrs,
                json={"action": "delete", "user_ids": [self.btc_user.id, btc2.id]},
            )
            self.assertEqual(r_bulk_del.status_code, 200, r_bulk_del.text)
            body_bd = r_bulk_del.json()
            self.assertEqual(body_bd["succeeded_count"], 1)
            self.assertEqual(body_bd["skipped_count"], 1)
            self.assertIn("Ban Tổ Chức hoạt động cuối cùng", body_bd["skipped"][0]["reason"])
        finally:
            self.db.rollback()
            if other_active_btc_ids:
                self.db.query(User).filter(User.id.in_(other_active_btc_ids)).update(
                    {User.is_active: True}, synchronize_session=False
                )
                self.db.commit()

    def test_extra_feature_btc_event_notify_targets_and_guards(self):
        ev = self._create_temp_event(status_val="upcoming", start_offset_hours=24)
        ev.max_seats = 1
        stu_wl = self._create_temp_user(
            "student",
            f"sv_ntf_{self.tag}",
            self.student_user.password_hash,
            student_code=f"NF{self.tag.upper()[:6]}",
        )
        self.db.commit()

        btc_hdrs = _auth_header(self.btc_user)
        adm_hdrs = _auth_header(self.admin_user)

        # 1. 0 recipients -> 400
        r_empty = self.client.post(
            f"/api/btc/events/{ev.id}/notify",
            headers=btc_hdrs,
            json={"target": "registered", "title": "Nhắc lịch", "content": "Vui lòng có mặt đúng giờ."},
        )
        self.assertEqual(r_empty.status_code, 400, r_empty.text)

        # Register student_user, waitlist stu_wl
        self.db.add_all(
            [
                EventRegistration(event_id=ev.id, user_id=self.student_user.id, status="registered"),
                EventRegistration(
                    event_id=ev.id,
                    user_id=stu_wl.id,
                    status="waitlisted",
                    waitlisted_at=vn_now(),
                ),
            ]
        )
        self.db.commit()

        # 2. target="registered" -> 1
        r_reg = self.client.post(
            f"/api/btc/events/{ev.id}/notify",
            headers=btc_hdrs,
            json={"target": "registered", "title": "Thông báo hội trường", "content": "Sự kiện chuyển sang Hội trường lớn."},
        )
        self.assertEqual(r_reg.status_code, 200, r_reg.text)
        self.assertEqual(r_reg.json()["data"]["sent_count"], 1)

        # 3. target="waitlisted" -> 1
        r_wl = self.client.post(
            f"/api/btc/events/{ev.id}/notify",
            headers=btc_hdrs,
            json={"target": "waitlisted", "title": "Cập nhật hàng chờ", "content": "BTC sẽ mở thêm ghế vào chiều nay."},
        )
        self.assertEqual(r_wl.status_code, 200, r_wl.text)
        self.assertEqual(r_wl.json()["data"]["sent_count"], 1)

        # 4. target="all" -> 2
        r_all = self.client.post(
            f"/api/btc/events/{ev.id}/notify",
            headers=btc_hdrs,
            json={"target": "all", "title": "Thông báo chung", "content": "Mang theo thẻ sinh viên khi đến sự kiện."},
        )
        self.assertEqual(r_all.status_code, 200, r_all.text)
        self.assertEqual(r_all.json()["data"]["sent_count"], 2)

        # 5. Locked event blocks BOTH BTC and Admin (403)
        ev.moderation_status = "locked"
        self.db.commit()
        for hdrs in (btc_hdrs, adm_hdrs):
            r_locked = self.client.post(
                f"/api/btc/events/{ev.id}/notify",
                headers=hdrs,
                json={"target": "all", "title": "Bị chặn", "content": "Không được gửi khi sự kiện bị khóa."},
            )
            self.assertEqual(r_locked.status_code, 403, r_locked.text)

    def test_security_and_cross_role_audit_fixes(self):
        from unittest.mock import patch
        from app.core.config import settings
        from app.models.models import SystemConfig
        from app.routers import auth as auth_mod
        from app.services import event_helpers
        from app.services.rate_limiter import revoke_jti

        adm_hdrs = _auth_header(self.admin_user)
        btc_hdrs = _auth_header(self.btc_user)

        # 1. event_helpers.logger is defined
        self.assertTrue(hasattr(event_helpers, "logger"))

        # 2. duplicate_event attributes to acting BTC & strips home_banner_url
        btc2 = self._create_temp_user("btc", f"btc_dup_{self.tag}", self.btc_user.password_hash)
        ev_orig = self._create_temp_event(status_val="upcoming", start_offset_hours=24)
        ev_orig.organizer_id = self.btc_user.id
        ev_orig.organizer_name = self.btc_user.full_name
        fake_home_banner = f"/uploads/banners/{uuid.uuid4().hex}.jpg"
        ev_orig.banner_url = fake_home_banner

        existing_hb = self.db.query(SystemConfig).filter(SystemConfig.config_key == "home_banner_url").first()
        orig_hb_val = existing_hb.config_value if existing_hb else None
        if existing_hb:
            existing_hb.config_value = fake_home_banner
        else:
            self.db.add(SystemConfig(config_key="home_banner_url", config_value=fake_home_banner))
        self.db.commit()
        try:
            r_dup = self.client.post(f"/api/btc/events/{ev_orig.id}/duplicate", headers=_auth_header(btc2))
            self.assertEqual(r_dup.status_code, 200, r_dup.text)
            dup_id = r_dup.json()["data"]["event_id"]
            self.created_event_ids.append(dup_id)
            self.db.rollback()
            dup_ev = self.db.query(Event).filter(Event.id == dup_id).first()
            self.assertEqual(dup_ev.organizer_id, btc2.id)
            self.assertEqual(dup_ev.organizer_name, btc2.full_name)
            self.assertIsNone(dup_ev.banner_url)
        finally:
            self.db.rollback()
            hb_row = self.db.query(SystemConfig).filter(SystemConfig.config_key == "home_banner_url").first()
            if hb_row:
                if orig_hb_val is None:
                    self.db.delete(hb_row)
                else:
                    hb_row.config_value = orig_hb_val
                self.db.commit()

        # 3. change-password token_version race check returns 401
        race_stu = self._create_temp_user(
            "student",
            f"sv_race_{self.tag}",
            get_password_hash("InitRace@2026"),
            student_code=f"RC{self.tag.upper()[:6]}",
        )
        self.db.commit()
        orig_hash_fn = auth_mod.get_password_hash

        def _racy_hash(pw: str) -> str:
            # Simulate concurrent admin reset bumping token_version while bcrypt runs
            s2 = SessionLocal()
            try:
                u2 = s2.query(User).filter(User.id == race_stu.id).first()
                u2.token_version = int(u2.token_version or 1) + 1
                s2.commit()
            finally:
                s2.close()
            return orig_hash_fn(pw)

        with patch.object(auth_mod, "get_password_hash", side_effect=_racy_hash):
            r_race_pw = self.client.post(
                "/api/auth/change-password",
                headers=_auth_header(race_stu),
                json={"old_password": "InitRace@2026", "new_password": "NewRace@2026"},
            )
        self.assertEqual(r_race_pw.status_code, 401, r_race_pw.text)

        # 4. /auth/logout CSRF cookie check + duplicate revoke_jti no-500
        c_csrf = TestClient(app)
        r_in = c_csrf.post("/api/auth/login", json={"username": self.student_user.username, "password": self.pw_plain})
        self.assertEqual(r_in.status_code, 200)
        r_evil_out = c_csrf.post("/api/auth/logout", headers={"Origin": "https://evil-site.example"})
        self.assertEqual(r_evil_out.status_code, 403)

        orig_env = settings.APP_ENV
        orig_cors = list(settings.CORS_ORIGINS)
        try:
            settings.APP_ENV = "production"
            settings.CORS_ORIGINS = ["https://kmahub.example.edu.vn"]
            r_proxy_out = c_csrf.post("/api/auth/logout", headers={"Host": "127.0.0.1:8000"})
            self.assertEqual(r_proxy_out.status_code, 403)
        finally:
            settings.APP_ENV = orig_env
            settings.CORS_ORIGINS = orig_cors

        dup_jti = f"jti_dup_{self.tag}"
        exp_ts = (datetime.now(tz=None) + timedelta(hours=1)).timestamp() + 3600
        revoke_jti(dup_jti, exp_ts, db=self.db)
        self.db.commit()
        # Calling again (and simulating race) must never raise 500
        revoke_jti(dup_jti, exp_ts, db=self.db)
        self.db.commit()

        # 5. CSV null-byte import returns 400 (no 500)
        bad_csv = b"MSSV,HoTen\nAT200999\x00,Test User\n"
        r_csv = self.client.post(
            "/api/admin/users/import",
            headers=adm_hdrs,
            files={"file": ("bad.csv", bad_csv, "text/csv")},
        )
        self.assertEqual(r_csv.status_code, 400, r_csv.text)

        # 6. Waitlist FIFO queue-jump guard -> 409 + auto-promotes waiting student
        ev_fifo = self._create_temp_event(status_val="upcoming", start_offset_hours=30)
        ev_fifo.max_seats = 2
        stu_wait = self._create_temp_user(
            "student",
            f"sv_w1_{self.tag}",
            self.student_user.password_hash,
            student_code=f"W1{self.tag.upper()[:6]}",
        )
        stu_jump = self._create_temp_user(
            "student",
            f"sv_jp_{self.tag}",
            self.student_user.password_hash,
            student_code=f"JP{self.tag.upper()[:6]}",
        )
        # 1 registered + 1 waitlisted on max_seats=2 (simulating a freshly freed seat)
        self.db.add_all(
            [
                EventRegistration(event_id=ev_fifo.id, user_id=self.student_user.id, status="registered"),
                EventRegistration(
                    event_id=ev_fifo.id,
                    user_id=stu_wait.id,
                    status="waitlisted",
                    waitlisted_at=vn_now() - timedelta(minutes=5),
                ),
            ]
        )
        self.db.commit()

        r_jump = self.client.post(f"/api/events/{ev_fifo.id}/register", headers=_auth_header(stu_jump))
        self.assertEqual(r_jump.status_code, 409, r_jump.text)
        self.db.rollback()
        wait_reg = (
            self.db.query(EventRegistration)
            .filter(EventRegistration.event_id == ev_fifo.id, EventRegistration.user_id == stu_wait.id)
            .first()
        )
        self.assertEqual(wait_reg.status, "registered")

        # 7. Role promotion (student -> btc) cancels waitlisted rows & sets Attendance.note (no AttributeError)
        stu_promo = self._create_temp_user(
            "student",
            f"sv_pr_{self.tag}",
            self.student_user.password_hash,
            student_code=f"PR{self.tag.upper()[:6]}",
        )
        ev_promo = self._create_temp_event(status_val="upcoming", start_offset_hours=40)
        ev_promo.max_seats = 1
        self.db.add(
            EventRegistration(
                event_id=ev_promo.id,
                user_id=stu_promo.id,
                status="waitlisted",
                waitlisted_at=vn_now(),
            )
        )
        att_pending = Attendance(
            event_id=ev_promo.id,
            user_id=stu_promo.id,
            check_type="CHECKIN",
            is_valid=False,
            validation_status="PENDING_REVIEW",
        )
        self.db.add(att_pending)
        self.db.commit()

        r_up = self.client.put(
            f"/api/admin/users/{stu_promo.id}",
            headers=adm_hdrs,
            json={"role": "btc"},
        )
        self.assertEqual(r_up.status_code, 200, r_up.text)
        self.db.rollback()
        wl_after = (
            self.db.query(EventRegistration)
            .filter(EventRegistration.event_id == ev_promo.id, EventRegistration.user_id == stu_promo.id)
            .first()
        )
        self.assertEqual(wl_after.status, "cancelled")
        att_after = self.db.query(Attendance).filter(Attendance.id == att_pending.id).first()
        self.assertEqual(att_after.validation_status, "REJECTED")
        self.assertIn("chuyển đổi vai trò", att_after.note or "")

        # 8. PublicEventResponse exposes registration_open
        ev_pub = self._create_temp_event(status_val="upcoming", start_offset_hours=50)
        ev_pub.registration_open = False
        self.db.commit()
        r_pub = self.client.get(f"/api/events/public/{ev_pub.id}")
        self.assertEqual(r_pub.status_code, 200, r_pub.text)
        self.assertFalse(r_pub.json()["registration_open"])

        # 9. Locked event blocks Admin from Kiosk QR, phase-control, and attendance/makeup approval
        ev_lck = self._create_temp_event(status_val="ongoing", start_offset_hours=-1)
        ev_lck.moderation_status = "locked"
        self.db.add(EventRegistration(event_id=ev_lck.id, user_id=self.student_user.id, status="registered"))
        att_lck = Attendance(
            event_id=ev_lck.id,
            user_id=self.student_user.id,
            check_type="CHECKIN",
            is_valid=False,
            validation_status="PENDING_REVIEW",
        )
        mk_lck = MakeupRequest(
            event_id=ev_lck.id,
            user_id=self.student_user.id,
            check_type="CHECKOUT",
            reason="Test locked makeup",
            status="PENDING_REVIEW",
        )
        self.db.add_all([att_lck, mk_lck])
        self.db.commit()

        self.assertEqual(self.client.get(f"/api/btc/events/{ev_lck.id}/kiosk-token", headers=adm_hdrs).status_code, 403)
        self.assertEqual(
            self.client.post(
                f"/api/btc/events/{ev_lck.id}/phase-control",
                headers=adm_hdrs,
                json={"action": "open", "phase": "CHECKIN", "duration_minutes": 10},
            ).status_code,
            403,
        )
        self.assertEqual(
            self.client.post(f"/api/btc/attendance/{att_lck.id}/approve", headers=adm_hdrs).status_code,
            403,
        )
        self.assertEqual(
            self.client.post(
                f"/api/btc/makeup/{mk_lck.id}/review",
                headers=adm_hdrs,
                json={"status": "APPROVED"},
            ).status_code,
            403,
        )
        # Admin can still unlock via moderation endpoint
        self.assertEqual(
            self.client.patch(
                f"/api/admin/events/{ev_lck.id}/moderation",
                headers=adm_hdrs,
                json={"moderation_status": "approved"},
            ).status_code,
            200,
        )

        # 10. no_show_rate excludes upcoming events
        cat_ns = self._create_temp_category()
        self.db.commit()
        ev_up = self._create_temp_event(status_val="upcoming", start_offset_hours=72)
        ev_up.category_id = cat_ns.id
        self.db.add(EventRegistration(event_id=ev_up.id, user_id=self.student_user.id, status="registered"))
        self.db.commit()
        r_ns = self.client.get(f"/api/btc/reports/analytics?category_id={cat_ns.id}", headers=btc_hdrs)
        self.assertEqual(r_ns.status_code, 200, r_ns.text)
        self.assertEqual(r_ns.json()["overview"]["total_registrations"], 1)
        self.assertEqual(r_ns.json()["overview"]["no_show_rate"], 0.0)

        # 11. midcheck_enabled cannot be toggled by Admin once event has started
        ev_mid = self._create_temp_event(status_val="ongoing", start_offset_hours=-1)
        ev_mid.midcheck_enabled = False
        self.db.commit()
        r_mid = self.client.put(
            f"/api/btc/events/{ev_mid.id}",
            headers=adm_hdrs,
            json={"midcheck_enabled": True},
        )
        self.assertEqual(r_mid.status_code, 400, r_mid.text)

    def test_initial_password_aes256gcm_and_auto_wipe_on_change_password(self):
        from sqlalchemy.orm import undefer
        from app.core.security import decrypt_initial_password, encrypt_initial_password
        from app.routers.admin_modules.common import _SAFE_TEMP_PW_ALPHABET

        # 1. AES-256-GCM round-trip, unique nonce, per-user AAD tampering & malformed input rejection
        ct1 = encrypt_initial_password("KmaPass2026!", "user-a")
        ct2 = encrypt_initial_password("KmaPass2026!", "user-a")
        self.assertTrue(ct1.startswith("v1:"))
        self.assertNotEqual(ct1, ct2)
        self.assertEqual(decrypt_initial_password(ct1, "user-a"), "KmaPass2026!")
        self.assertIsNone(decrypt_initial_password(ct1, "user-b"))  # AAD mismatch
        self.assertIsNone(decrypt_initial_password("v2:" + ct1[3:], "user-a"))  # bad prefix
        self.assertIsNone(decrypt_initial_password("v1:not_valid_base64!!!", "user-a"))
        self.assertIsNone(decrypt_initial_password(None, "user-a"))

        adm_hdrs = _auth_header(self.admin_user)

        # 2. Single create (Student, BTC, Admin) -> always returns 12-char readable OTP + stores initial_password_enc
        created_by_role = {}
        for role_val, uname, scode in (
            ("student", f"otp_sv_{self.tag}", f"OP{self.tag.upper()[:6]}"),
            ("btc", f"otp_btc_{self.tag}", None),
            ("admin", f"otp_adm_{self.tag}", None),
        ):
            payload = {
                "username": uname,
                "email": f"{uname}@actvn.edu.vn",
                "full_name": f"OTP {role_val.upper()} {self.tag}",
                "role": role_val,
            }
            if scode:
                payload["student_code"] = scode
            r_cr = self.client.post("/api/admin/users", headers=adm_hdrs, json=payload)
            self.assertEqual(r_cr.status_code, 200, r_cr.text)
            self.assertEqual(r_cr.headers.get("cache-control"), "no-store")
            body = r_cr.json()
            self.created_user_ids.append(body["id"])
            self.assertNotIn("initial_password_enc", body)
            if role_val == "admin":
                self.assertFalse(body["has_initial_password"])
            else:
                self.assertTrue(body["has_initial_password"])
            self.assertTrue(body["must_change_password"])
            otp = body["temp_password"]
            self.assertIsNotNone(otp)
            self.assertEqual(len(otp), 12)
            self.assertTrue(all(ch in _SAFE_TEMP_PW_ALPHABET for ch in otp))
            if scode:
                self.assertNotEqual(otp, scode)
            created_by_role[role_val] = (body["id"], uname, otp)

            self.db.rollback()
            db_u = self.db.query(User).options(undefer(User.initial_password_enc)).filter(User.id == body["id"]).first()
            if role_val == "admin":
                self.assertIsNone(db_u.initial_password_enc)
            else:
                self.assertEqual(decrypt_initial_password(db_u.initial_password_enc, db_u.id), otp)

        # 3. Bulk CSV import -> stores initial_password_enc matching created_credentials
        imp_code = f"BI{self.tag.upper()[:6]}"
        csv_body = f"MSSV,Ho ten,Lop,Khoa,Vai tro\n{imp_code},SV Bulk OTP,AT20A,An toan thong tin,student\n".encode("utf-8")
        r_imp = self.client.post(
            "/api/admin/users/import",
            headers=adm_hdrs,
            files={"file": ("bulk_otp.csv", csv_body, "text/csv")},
        )
        self.assertEqual(r_imp.status_code, 200, r_imp.text)
        imp_data = r_imp.json()
        self.assertEqual(imp_data["created_count"], 1)
        imp_cred = imp_data["created_credentials"][0]
        self.db.rollback()
        imp_u = self.db.query(User).options(undefer(User.initial_password_enc)).filter(User.username == imp_code.lower()).first()
        self.assertIsNotNone(imp_u)
        self.created_user_ids.append(imp_u.id)
        self.assertEqual(len(imp_cred["temp_password"]), 12)
        self.assertNotEqual(imp_cred["temp_password"], imp_code)
        self.assertEqual(decrypt_initial_password(imp_u.initial_password_enc, imp_u.id), imp_cred["temp_password"])

        # 4. Single reset-password -> returns 12-char OTP, updates initial_password_enc, Cache-Control: no-store
        stu_id, stu_uname, _ = created_by_role["student"]
        r_rst = self.client.post(f"/api/admin/users/{stu_id}/reset-password", headers=adm_hdrs)
        self.assertEqual(r_rst.status_code, 200, r_rst.text)
        self.assertEqual(r_rst.headers.get("cache-control"), "no-store")
        rst_data = r_rst.json()["data"]
        self.assertTrue(rst_data["has_initial_password"])
        self.assertTrue(rst_data["must_change_password"])
        rst_otp = rst_data["temp_password"]
        self.assertEqual(len(rst_otp), 12)
        self.db.rollback()
        stu_after_rst = self.db.query(User).options(undefer(User.initial_password_enc)).filter(User.id == stu_id).first()
        self.assertEqual(decrypt_initial_password(stu_after_rst.initial_password_enc, stu_id), rst_otp)

        # 5. User logs in with OTP and calls /auth/change-password -> initial_password_enc MUST be wiped to NULL
        c_stu = TestClient(app)
        r_login = c_stu.post("/api/auth/login", json={"username": stu_uname, "password": rst_otp})
        self.assertEqual(r_login.status_code, 200, r_login.text)
        stu_tok = r_login.json()["access_token"]
        r_chg = c_stu.post(
            "/api/auth/change-password",
            headers={"Authorization": f"Bearer {stu_tok}"},
            json={"old_password": rst_otp, "new_password": "MyNewStrongPass#2026"},
        )
        self.assertEqual(r_chg.status_code, 200, r_chg.text)
        self.db.rollback()
        stu_wiped = self.db.query(User).options(undefer(User.initial_password_enc)).filter(User.id == stu_id).first()
        self.assertFalse(bool(stu_wiped.must_change_password))
        self.assertIsNone(stu_wiped.initial_password_enc)

        # 6. Admin manual password create/update stores initial_password_enc for non-admin and keeps None for admin
        r_man_stu = self.client.post(
            "/api/admin/users",
            headers=adm_hdrs,
            json={
                "username": f"man_sv_{self.tag}",
                "email": f"man_sv_{self.tag}@actvn.edu.vn",
                "full_name": f"Manual SV {self.tag}",
                "role": "student",
                "student_code": f"MS{self.tag.upper()[:6]}",
                "password": "ManualCreate#2026",
            },
        )
        self.assertEqual(r_man_stu.status_code, 200, r_man_stu.text)
        man_stu_body = r_man_stu.json()
        self.created_user_ids.append(man_stu_body["id"])
        self.assertTrue(man_stu_body["has_initial_password"])
        self.db.rollback()
        man_stu_db = self.db.query(User).options(undefer(User.initial_password_enc)).filter(User.id == man_stu_body["id"]).first()
        self.assertEqual(decrypt_initial_password(man_stu_db.initial_password_enc, man_stu_db.id), "ManualCreate#2026")

        r_man_adm = self.client.post(
            "/api/admin/users",
            headers=adm_hdrs,
            json={
                "username": f"man_adm_{self.tag}",
                "email": f"man_adm_{self.tag}@actvn.edu.vn",
                "full_name": f"Manual ADM {self.tag}",
                "role": "admin",
                "password": "ManualAdmin#2026",
            },
        )
        self.assertEqual(r_man_adm.status_code, 200, r_man_adm.text)
        man_adm_body = r_man_adm.json()
        self.created_user_ids.append(man_adm_body["id"])
        self.assertFalse(man_adm_body["has_initial_password"])
        self.db.rollback()
        man_adm_db = self.db.query(User).options(undefer(User.initial_password_enc)).filter(User.id == man_adm_body["id"]).first()
        self.assertIsNone(man_adm_db.initial_password_enc)

        btc_id, _, _ = created_by_role["btc"]
        r_upd = self.client.put(
            f"/api/admin/users/{btc_id}",
            headers=adm_hdrs,
            json={"password": "AdminManualSet#2026"},
        )
        self.assertEqual(r_upd.status_code, 200, r_upd.text)
        self.assertTrue(r_upd.json()["has_initial_password"])
        self.db.rollback()
        btc_vaulted = self.db.query(User).options(undefer(User.initial_password_enc)).filter(User.id == btc_id).first()
        self.assertEqual(decrypt_initial_password(btc_vaulted.initial_password_enc, btc_id), "AdminManualSet#2026")

        adm_created_id, _, _ = created_by_role["admin"]
        r_upd_adm = self.client.put(
            f"/api/admin/users/{adm_created_id}",
            headers=adm_hdrs,
            json={"password": "AdminManualSet2#2026"},
        )
        self.assertEqual(r_upd_adm.status_code, 200, r_upd_adm.text)
        self.assertFalse(r_upd_adm.json()["has_initial_password"])
        self.db.rollback()
        adm_updated = self.db.query(User).options(undefer(User.initial_password_enc)).filter(User.id == adm_created_id).first()
        self.assertIsNone(adm_updated.initial_password_enc)

    def test_admin_users_export_handover_initial_and_skip_activated(self):
        from sqlalchemy.orm import undefer
        from app.core.security import decrypt_initial_password, encrypt_initial_password, verify_password
        from app.models.models import RefreshToken
        from app.routers.admin_modules import users as admin_users_mod

        admin_users_mod._USER_EXPORT_LIMITER.reset_all()
        adm_hdrs = _auth_header(self.admin_user)

        # 1. Create mixed class: unactivated OTP, activated (changed pw), legacy (must_change=True, enc=None), and Admin
        r_unact = self.client.post(
            "/api/admin/users",
            headers=adm_hdrs,
            json={
                "username": f"hi_unact_{self.tag}",
                "email": f"hi_unact_{self.tag}@actvn.edu.vn",
                "full_name": "SV Chua Kich Hoat",
                "role": "student",
                "student_code": f"HU{self.tag.upper()[:6]}",
                "class_name": "CT09A",
            },
        )
        self.assertEqual(r_unact.status_code, 200, r_unact.text)
        unact_body = r_unact.json()
        self.created_user_ids.append(unact_body["id"])
        unact_otp = unact_body["temp_password"]

        stu_act = self._create_temp_user(
            "student",
            f"hi_act_{self.tag}",
            self.student_user.password_hash,
            student_code=f"HA{self.tag.upper()[:6]}",
        )
        stu_act.must_change_password = False
        stu_act.initial_password_enc = None
        stu_act.class_name = "CT09A"

        stu_leg = self._create_temp_user(
            "student",
            f"hi_leg_{self.tag}",
            self.student_user.password_hash,
            student_code=f"HL{self.tag.upper()[:6]}",
        )
        stu_leg.must_change_password = True
        stu_leg.initial_password_enc = None
        stu_leg.class_name = "CT09A"
        self.db.commit()

        # Log in stu_act so they have an active RefreshToken
        c_act = TestClient(app)
        self.assertEqual(
            c_act.post("/api/auth/login", json={"username": stu_act.username, "password": self.pw_plain}).status_code,
            200,
        )
        act_orig_hash = stu_act.password_hash
        act_orig_tv = int(stu_act.token_version or 1)
        leg_orig_hash = stu_leg.password_hash

        # 2. Default mode (`handover_initial`) — strictly read-only export with mixed rows
        r_hi = self.client.post(
            "/api/admin/users/export",
            headers=adm_hdrs,
            json={
                "format": "xlsx",
                "user_ids": [unact_body["id"], stu_act.id, stu_leg.id, self.admin_user.id],
            },
        )
        self.assertEqual(r_hi.status_code, 200, r_hi.text)
        self.assertEqual(r_hi.headers.get("cache-control"), "no-store")
        wb_hi = load_workbook(io.BytesIO(r_hi.content))
        self.assertEqual(wb_hi.sheetnames, ["PhieuBanGiaoTaiKhoan", "HuongDanDangNhap"])
        ws_hi = wb_hi["PhieuBanGiaoTaiKhoan"]
        self.assertEqual(
            [cell.value for cell in ws_hi[1]],
            ["STT", "Họ và tên", "Mã sinh viên", "Khoa", "Lớp", "Vai trò", "Mật khẩu"],
        )
        hi_map = {row[2].value: row[6].value for row in ws_hi.iter_rows(min_row=2)}
        wb_hi.close()

        self.assertEqual(hi_map[unact_body["student_code"]], unact_otp)
        self.assertEqual(hi_map[stu_act.student_code], "Đã tự đổi mật khẩu")
        # Legacy unactivated student without vaulted password is NOT mutated in read-only mode
        self.assertEqual(hi_map[stu_leg.student_code], "Cần dùng chế độ Cấp lại MK")
        self.assertEqual(hi_map[self.admin_user.username], "Không xuất MK Quản trị viên")
        self.db.rollback()
        stu_leg_check = self.db.query(User).options(undefer(User.initial_password_enc)).filter(User.id == stu_leg.id).first()
        self.assertEqual(stu_leg_check.password_hash, leg_orig_hash)
        self.assertIsNone(stu_leg_check.initial_password_enc)

        # 3. `reset_handover` with `skip_activated=True` preserves stu_act while resetting unactivated & legacy
        r_skip = self.client.post(
            "/api/admin/users/export",
            headers=adm_hdrs,
            json={
                "mode": "reset_handover",
                "format": "xlsx",
                "confirm_reset": True,
                "skip_activated": True,
                "user_ids": [unact_body["id"], stu_act.id, stu_leg.id],
            },
        )
        self.assertEqual(r_skip.status_code, 200, r_skip.text)
        wb_sk = load_workbook(io.BytesIO(r_skip.content))
        ws_sk = wb_sk["PhieuBanGiaoTaiKhoan"]
        sk_map = {row[2].value: row[6].value for row in ws_sk.iter_rows(min_row=2)}
        wb_sk.close()

        self.assertEqual(sk_map[stu_act.student_code], "Đã tự đổi mật khẩu")
        self.assertEqual(len(sk_map[unact_body["student_code"]]), 12)
        self.assertEqual(len(sk_map[stu_leg.student_code]), 12)

        self.db.rollback()
        act_after = self.db.query(User).filter(User.id == stu_act.id).first()
        self.assertEqual(act_after.password_hash, act_orig_hash)
        self.assertEqual(int(act_after.token_version or 1), act_orig_tv)
        self.assertGreaterEqual(
            self.db.query(RefreshToken)
            .filter(RefreshToken.user_id == stu_act.id, RefreshToken.revoked_at.is_(None))
            .count(),
            1,
        )
        leg_after = self.db.query(User).options(undefer(User.initial_password_enc)).filter(User.id == stu_leg.id).first()
        self.assertTrue(verify_password(sk_map[stu_leg.student_code], leg_after.password_hash))
        self.assertEqual(decrypt_initial_password(leg_after.initial_password_enc, leg_after.id), sk_map[stu_leg.student_code])

    def test_security_audit_and_confirmed_bugfixes(self):
        import subprocess
        from unittest.mock import patch
        from app.models.models import RefreshToken
        from app.routers import attendance as att_router

        adm_hdrs = _auth_header(self.admin_user)
        btc_hdrs = _auth_header(self.btc_user)
        stu_hdrs = _auth_header(self.student_user)

        # 1. POST /api/auth/login TOCTOU guard: concurrent token_version bump during verify_password -> 401 & 0 RefreshTokens
        real_verify = auth_router.verify_password
        t_stu = self._create_temp_user(
            "student",
            f"toctou_{self.tag}",
            self.student_user.password_hash,
            student_code=f"TC{self.tag.upper()[:6]}",
        )
        self.db.commit()
        before_rt = self.db.query(RefreshToken).filter(RefreshToken.user_id == t_stu.id).count()

        def _verify_and_bump(plain, hashed):
            ok = real_verify(plain, hashed)
            if ok:
                s2 = SessionLocal()
                try:
                    u2 = s2.query(User).filter(User.id == t_stu.id).first()
                    u2.token_version = int(u2.token_version or 1) + 1
                    s2.commit()
                finally:
                    s2.close()
            return ok

        with patch.object(auth_router, "verify_password", side_effect=_verify_and_bump):
            r_toctou = self.client.post(
                "/api/auth/login",
                json={"username": t_stu.username, "password": self.pw_plain},
            )
        self.assertEqual(r_toctou.status_code, 401, r_toctou.text)
        self.assertIn("thay đổi", r_toctou.json()["detail"])
        self.db.rollback()
        self.assertEqual(self.db.query(RefreshToken).filter(RefreshToken.user_id == t_stu.id).count(), before_rt)

        # 2. POST /api/attendance/verify enforces DB auth + role + rate-limit BEFORE Pillow/OpenCV image decoding
        att_router._ATT_VERIFY_LIMITER.reset_all()
        with patch.object(
            att_router,
            "read_and_validate_uploaded_image",
            side_effect=AssertionError("Image decoder MUST NOT run before auth/role/rate-limit check"),
        ):
            r_btc_att = self.client.post(
                "/api/attendance/verify",
                headers=btc_hdrs,
                data={
                    "event_id": "nonexistent",
                    "check_type": "CHECKIN",
                    "user_latitude": "20.9809",
                    "user_longitude": "105.7962",
                },
                files={
                    "face_image": ("f1.jpg", b"not-an-image", "image/jpeg"),
                    "face_image_2": ("f2.jpg", b"not-an-image", "image/jpeg"),
                },
            )
            self.assertEqual(r_btc_att.status_code, 403, r_btc_att.text)

            # Exhaust student rate limiter -> 429 BEFORE image decoding
            for _ in range(att_router._ATT_VERIFY_LIMITER.max_requests):
                att_router._ATT_VERIFY_LIMITER.check(self.student_user.id)
            r_429_att = self.client.post(
                "/api/attendance/verify",
                headers=stu_hdrs,
                data={
                    "event_id": "nonexistent",
                    "check_type": "CHECKIN",
                    "user_latitude": "20.9809",
                    "user_longitude": "105.7962",
                },
                files={
                    "face_image": ("f1.jpg", b"not-an-image", "image/jpeg"),
                    "face_image_2": ("f2.jpg", b"not-an-image", "image/jpeg"),
                },
            )
            self.assertEqual(r_429_att.status_code, 429, r_429_att.text)
        att_router._ATT_VERIFY_LIMITER.reset_all()

        # 3. POST /api/auth/logout with already-revoked token must NOT flood audit_logs
        logout_tok_hdr = _auth_header(self.student_user)
        before_logs = (
            self.db.query(AuditLog)
            .filter(AuditLog.actor_id == self.student_user.id, AuditLog.action == "Đăng xuất hệ thống")
            .count()
        )
        self.assertEqual(self.client.post("/api/auth/logout", headers=logout_tok_hdr).status_code, 200)
        self.assertEqual(self.client.post("/api/auth/logout", headers=logout_tok_hdr).status_code, 200)
        self.assertEqual(self.client.post("/api/auth/logout", headers=logout_tok_hdr).status_code, 200)
        self.db.rollback()
        after_logs = (
            self.db.query(AuditLog)
            .filter(AuditLog.actor_id == self.student_user.id, AuditLog.action == "Đăng xuất hệ thống")
            .count()
        )
        self.assertEqual(after_logs, before_logs + 1)

        # 4. KioskTokenResponse exposes midcheck_duration_minutes == 3
        ev_kiosk = self._create_temp_event(status_val="ongoing", start_offset_hours=-1)
        ev_kiosk.midcheck_enabled = True
        self.db.commit()
        r_kiosk = self.client.get(f"/api/btc/events/{ev_kiosk.id}/kiosk-token", headers=btc_hdrs)
        self.assertEqual(r_kiosk.status_code, 200, r_kiosk.text)
        self.assertEqual(r_kiosk.json().get("midcheck_duration_minutes"), 3)

        # 5. Idempotent moderation (same status) sends zero duplicate notifications
        ev_mod = self._create_temp_event(status_val="upcoming", start_offset_hours=24)
        self.db.commit()
        r_m1 = self.client.patch(
            f"/api/admin/events/{ev_mod.id}/moderation",
            headers=adm_hdrs,
            json={"moderation_status": "locked", "reason": "Test lock"},
        )
        self.assertEqual(r_m1.status_code, 200, r_m1.text)
        self.db.rollback()
        notif_cnt_after_first = self.db.query(Notification).filter(Notification.event_id == ev_mod.id).count()
        r_m2 = self.client.patch(
            f"/api/admin/events/{ev_mod.id}/moderation",
            headers=adm_hdrs,
            json={"moderation_status": "locked", "reason": "Repeat lock"},
        )
        self.assertEqual(r_m2.status_code, 200, r_m2.text)
        self.db.rollback()
        self.assertEqual(
            self.db.query(Notification).filter(Notification.event_id == ev_mod.id).count(),
            notif_cnt_after_first,
        )

        # 6. Register event allows direct registration when open seats remain after accounting for waitlisted students
        ev_wl_open = self._create_temp_event(status_val="upcoming", start_offset_hours=30)
        ev_wl_open.max_seats = 3
        ev_wl_open.current_seats = 1
        stu_w1 = self._create_temp_user("student", f"wlo1_{self.tag}", self.student_user.password_hash, student_code=f"WO1{self.tag[:5].upper()}")
        stu_w2 = self._create_temp_user("student", f"wlo2_{self.tag}", self.student_user.password_hash, student_code=f"WO2{self.tag[:5].upper()}")
        self.db.add_all([
            EventRegistration(event_id=ev_wl_open.id, user_id=stu_w1.id, status="registered"),
            EventRegistration(event_id=ev_wl_open.id, user_id=stu_w2.id, status="waitlisted", waitlisted_at=vn_now()),
        ])
        self.db.commit()
        r_reg_open = self.client.post(f"/api/events/{ev_wl_open.id}/register", headers=stu_hdrs)
        self.assertEqual(r_reg_open.status_code, 200, r_reg_open.text)

        # 7. cleanup_stale_data.py --dry-run exits 0 cleanly
        proc = subprocess.run(
            [sys.executable, str(BACKEND_DIR / "scripts" / "cleanup_stale_data.py"), "--dry-run"],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)


if __name__ == "__main__":
    unittest.main(verbosity=2)
