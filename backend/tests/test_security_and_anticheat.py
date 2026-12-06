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
from datetime import timedelta
from pathlib import Path

from fastapi.testclient import TestClient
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
    EventRegistration,
    Location,
    LoginHistory,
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
                self.db.query(Attendance).filter(Attendance.event_id.in_(self.created_event_ids)).delete(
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


if __name__ == "__main__":
    unittest.main(verbosity=2)
