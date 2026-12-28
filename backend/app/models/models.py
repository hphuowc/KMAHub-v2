"""
KMA Hub — SQLAlchemy ORM Models (18 Tables)
File: backend/app/models/models.py
"""

from datetime import datetime, timezone
import uuid
from sqlalchemy import (
    BigInteger,
    Column,
    String,
    Integer,
    Numeric,
    DateTime,
    Date,
    Text,
    Enum,
    ForeignKey,
    Index,
    JSON,
    Boolean,
    UniqueConstraint,
)
from sqlalchemy.orm import deferred, relationship
from ..core.database import Base
from ..core.time_utils import vn_now


def _utc_now_naive() -> datetime:
    """Naive UTC timestamp matching `RevokedToken.expires_at` (LOG-02)."""
    return datetime.now(timezone.utc).replace(tzinfo=None)


# ----------------------------------------------------------------------------
# 1. User Model
# ----------------------------------------------------------------------------
class User(Base):
    __tablename__ = "users"

    id = Column(String(36), primary_key=True, default=lambda: str(uuid.uuid4()))
    username = Column(String(50), unique=True, nullable=False, index=True)
    email = Column(String(100), unique=True, nullable=False)
    password_hash = Column(String(255), nullable=False)
    role = Column(Enum("student", "btc", "admin", name="user_role_enum"), nullable=False, default="student", index=True)
    full_name = Column(String(100), nullable=False)
    phone = Column(String(20), nullable=True)
    avatar_url = Column(String(255), nullable=True)

    # Sinh viên fields
    student_code = Column(String(20), unique=True, nullable=True, index=True)
    class_name = Column(String(30), nullable=True)
    cohort = Column(String(30), nullable=True)
    faculty = Column(String(100), nullable=True)
    birth_date = Column(Date, nullable=True)

    # BTC / Admin fields
    unit_code = Column(String(50), nullable=True)
    management_scope = Column(String(150), nullable=True)

    # Face AI metadata (deferred so regular auth/profile queries avoid pulling ~10KB JSON per request)
    face_encoding = deferred(Column(JSON, nullable=True))
    face_registered_at = Column(DateTime, nullable=True)

    is_active = Column(Boolean, default=True, nullable=False)
    token_version = Column(Integer, default=1, nullable=False)
    must_change_password = Column(Boolean, default=False, nullable=False)
    initial_password_enc = deferred(Column(String(255), nullable=True))
    created_at = Column(DateTime, default=vn_now, nullable=False)
    updated_at = Column(DateTime, default=vn_now, onupdate=vn_now, nullable=False)

    # Relationships
    face_profile = relationship(
        "StudentFaceProfile",
        uselist=False,
        foreign_keys="StudentFaceProfile.user_id",
        back_populates="user",
        cascade="all, delete-orphan",
    )
    registrations = relationship("EventRegistration", back_populates="user", cascade="all, delete-orphan")
    attendances = relationship("Attendance", foreign_keys="Attendance.user_id", back_populates="user", cascade="all, delete-orphan")
    makeup_requests = relationship("MakeupRequest", foreign_keys="MakeupRequest.user_id", back_populates="user", cascade="all, delete-orphan")
    notifications = relationship("Notification", back_populates="user", cascade="all, delete-orphan")


# ----------------------------------------------------------------------------
# 2. Student Face Profile Model (Strict 1:1 with Student User, One-Way Cascade)
# ----------------------------------------------------------------------------
class StudentFaceProfile(Base):
    __tablename__ = "student_face_profiles"

    user_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), primary_key=True)
    image_url = Column(String(500), nullable=False, index=True)
    file_name = Column(String(200), nullable=True)
    # BUG-02: Defer 512-D embedding JSON so login/user/face listing queries avoid pulling ~10KB per row
    face_encoding = deferred(Column(JSON, nullable=True))
    updated_by = Column(String(36), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    created_at = Column(DateTime, default=vn_now, nullable=False)
    updated_at = Column(DateTime, default=vn_now, onupdate=vn_now, nullable=False)

    user = relationship("User", foreign_keys=[user_id], back_populates="face_profile")
    admin_updater = relationship("User", foreign_keys=[updated_by])


# ----------------------------------------------------------------------------
# 3. Category Model
# ----------------------------------------------------------------------------
class Category(Base):
    __tablename__ = "categories"

    id = Column(Integer, primary_key=True, autoincrement=True)
    code = Column(String(50), unique=True, nullable=False, index=True)
    slug = Column(String(50), nullable=False, default="hoithao", index=True)
    name = Column(String(120), nullable=False)
    description = Column(Text, nullable=True)
    min_drl = Column(Integer, default=5, nullable=False)
    max_drl = Column(Integer, default=15, nullable=False)
    is_active = Column(Boolean, default=True, nullable=False)
    created_at = Column(DateTime, default=vn_now, nullable=False)
    updated_at = Column(DateTime, default=vn_now, onupdate=vn_now, nullable=False)

    events = relationship("Event", back_populates="category")


# ----------------------------------------------------------------------------
# 4. Location Model
# ----------------------------------------------------------------------------
class Location(Base):
    __tablename__ = "locations"

    id = Column(Integer, primary_key=True, autoincrement=True)
    name = Column(String(150), nullable=False)
    address = Column(String(255), nullable=False)
    latitude = Column(Numeric(10, 8), nullable=False)
    longitude = Column(Numeric(11, 8), nullable=False)
    default_radius = Column(Integer, default=50, nullable=False)
    is_active = Column(Boolean, default=True, nullable=False)
    created_at = Column(DateTime, default=vn_now, nullable=False)

    events = relationship("Event", back_populates="location")


# ----------------------------------------------------------------------------
# 5. Event Model
# ----------------------------------------------------------------------------
class Event(Base):
    __tablename__ = "events"

    id = Column(String(50), primary_key=True)
    title = Column(String(255), nullable=False)
    category_id = Column(Integer, ForeignKey("categories.id"), nullable=False)
    organizer_id = Column(String(36), ForeignKey("users.id"), nullable=False)
    organizer_name = Column(String(150), nullable=False)
    target_audience = Column(String(255), nullable=True, default="Toàn thể sinh viên Học viện KMA")

    location_id = Column(Integer, ForeignKey("locations.id", ondelete="SET NULL"), nullable=True)
    location_name = Column(String(200), nullable=False)
    latitude = Column(Numeric(10, 8), nullable=False)
    longitude = Column(Numeric(11, 8), nullable=False)
    radius_meters = Column(Integer, default=50, nullable=False)

    start_time = Column(DateTime, nullable=False)
    end_time = Column(DateTime, nullable=False)
    registration_deadline = Column(DateTime, nullable=False)
    drl_points = Column(Integer, default=5, nullable=False)

    max_seats = Column(Integer, default=100, nullable=False)
    current_seats = Column(Integer, default=0, nullable=False)

    description = Column(Text, nullable=True)
    banner_url = Column(String(255), nullable=True)
    status = Column(Enum("upcoming", "ongoing", "ended", "cancelled", name="event_status_enum"), default="upcoming", nullable=False, index=True)
    moderation_status = Column(Enum("approved", "locked", name="event_mod_enum"), default="approved", nullable=False, index=True)
    registration_open = Column(Boolean, default=True, nullable=False)
    attendance_mode = Column(Enum("kiosk_qr", "gps_only", name="att_mode_enum"), default="kiosk_qr", nullable=False)
    kiosk_secret = Column(String(64), nullable=True)
    manual_phase = Column(Enum("CHECKIN", "MIDCHECK", "CHECKOUT", name="manual_phase_enum"), nullable=True)
    manual_phase_expires_at = Column(DateTime, nullable=True)
    midcheck_enabled = Column(Boolean, default=False, nullable=False)

    created_at = Column(DateTime, default=vn_now, nullable=False)
    updated_at = Column(DateTime, default=vn_now, onupdate=vn_now, nullable=False)

    # Relationships
    category = relationship("Category", back_populates="events")
    organizer = relationship("User", foreign_keys=[organizer_id])
    location = relationship("Location", back_populates="events")
    agendas = relationship("EventAgenda", back_populates="event", cascade="all, delete-orphan", order_by="EventAgenda.order_index")
    registrations = relationship("EventRegistration", back_populates="event", cascade="all, delete-orphan")
    attendances = relationship("Attendance", back_populates="event", cascade="all, delete-orphan")
    makeup_requests = relationship("MakeupRequest", back_populates="event", cascade="all, delete-orphan")


# ----------------------------------------------------------------------------
# 6. Event Agenda Model
# ----------------------------------------------------------------------------
class EventAgenda(Base):
    __tablename__ = "event_agendas"

    id = Column(Integer, primary_key=True, autoincrement=True)
    event_id = Column(String(50), ForeignKey("events.id", ondelete="CASCADE"), nullable=False, index=True)
    time_slot = Column(String(50), nullable=False)
    title = Column(String(200), nullable=False)
    description = Column(Text, nullable=True)
    order_index = Column(Integer, default=0, nullable=False)

    event = relationship("Event", back_populates="agendas")


# ----------------------------------------------------------------------------
# 7. Event Registration Model
# ----------------------------------------------------------------------------
class EventRegistration(Base):
    __tablename__ = "event_registrations"
    __table_args__ = (UniqueConstraint("event_id", "user_id", name="uk_event_user"),)

    id = Column(Integer, primary_key=True, autoincrement=True)
    event_id = Column(String(50), ForeignKey("events.id", ondelete="CASCADE"), nullable=False, index=True)
    user_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    status = Column(Enum("registered", "waitlisted", "cancelled", name="reg_status_enum"), default="registered", nullable=False)
    registered_at = Column(DateTime, default=vn_now, nullable=False)
    waitlisted_at = Column(DateTime, nullable=True)

    event = relationship("Event", back_populates="registrations")
    user = relationship("User", back_populates="registrations")


# ----------------------------------------------------------------------------
# 8. Attendance Model
# ----------------------------------------------------------------------------
class Attendance(Base):
    __tablename__ = "attendances"
    __table_args__ = (UniqueConstraint("event_id", "user_id", "check_type", name="uk_att_event_user_phase"),)

    id = Column(Integer, primary_key=True, autoincrement=True)
    event_id = Column(String(50), ForeignKey("events.id", ondelete="CASCADE"), nullable=False, index=True)
    user_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    check_type = Column(Enum("CHECKIN", "MIDCHECK", "CHECKOUT", name="check_type_enum"), nullable=False)
    checked_at = Column(DateTime, default=vn_now, nullable=False, index=True)

    # GPS metrics (nullable for manual makeup approvals without GPS)
    user_latitude = Column(Numeric(10, 8), nullable=True)
    user_longitude = Column(Numeric(11, 8), nullable=True)
    distance_meters = Column(Numeric(10, 2), nullable=True)
    gps_accuracy = Column(Numeric(8, 2), nullable=True)
    gps_valid = Column(Boolean, default=True, nullable=False)

    # Face AI & Liveness metrics
    face_match_percent = Column(Numeric(5, 2), nullable=True)
    face_distance = Column(Numeric(6, 4), nullable=True)
    face_valid = Column(Boolean, default=True, nullable=False)
    captured_image_url = Column(String(255), nullable=True, index=True)
    frame2_image_url = Column(String(255), nullable=True, index=True)
    frame1_sha256 = Column(String(64), nullable=True, index=True)
    frame1_phash = Column(String(32), nullable=True, index=True)
    frame2_sha256 = Column(String(64), nullable=True, index=True)
    frame2_phash = Column(String(16), nullable=True)
    liveness_passed = Column(Boolean, default=False, nullable=False)
    liveness_score = Column(Numeric(5, 2), nullable=True)
    liveness_challenge = Column(String(30), nullable=True)
    verification_mode = Column(String(20), default="gps_only", nullable=False)
    attempt_count = Column(Integer, default=1, nullable=False)

    # Final verdict
    is_valid = Column(Boolean, default=True, nullable=False)
    validation_status = Column(
        Enum("VALID", "INVALID", "PENDING_REVIEW", "MANUAL_APPROVED", "REJECTED", name="att_status_enum"),
        default="VALID",
        nullable=False,
    )
    note = Column(String(255), nullable=True)

    reviewer_id = Column(String(36), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    reviewed_at = Column(DateTime, nullable=True)

    event = relationship("Event", back_populates="attendances")
    user = relationship("User", foreign_keys=[user_id], back_populates="attendances")
    reviewer = relationship("User", foreign_keys=[reviewer_id])


# ----------------------------------------------------------------------------
# 8b. Attendance Challenge Model (One-Time 25s Session Nonce + Liveness Direction)
# ----------------------------------------------------------------------------
class AttendanceChallenge(Base):
    __tablename__ = "attendance_challenges"

    nonce = Column(String(64), primary_key=True)
    event_id = Column(String(50), ForeignKey("events.id", ondelete="CASCADE"), nullable=False, index=True)
    user_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    check_type = Column(Enum("CHECKIN", "MIDCHECK", "CHECKOUT", name="challenge_phase_enum"), nullable=False)
    direction = Column(Enum("LEFT", "RIGHT", name="liveness_dir_enum"), nullable=False)
    qr_verified = Column(Boolean, default=False, nullable=False)
    attempt_count = Column(Integer, default=0, nullable=False)
    expires_at = Column(DateTime, nullable=False, index=True)
    consumed_at = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=vn_now, nullable=False)

    event = relationship("Event")
    user = relationship("User")


# ----------------------------------------------------------------------------
# 9. Makeup Request Model
# ----------------------------------------------------------------------------
class MakeupRequest(Base):
    __tablename__ = "makeup_requests"
    __table_args__ = (
        Index("idx_makeup_event_user_status", "event_id", "user_id", "status"),
        Index("idx_makeup_event_status", "event_id", "status"),
    )

    id = Column(Integer, primary_key=True, autoincrement=True)
    event_id = Column(String(50), ForeignKey("events.id", ondelete="CASCADE"), nullable=False, index=True)
    user_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    check_type = Column(Enum("CHECKIN", "MIDCHECK", "CHECKOUT", "BOTH", name="makeup_type_enum"), default="CHECKIN", nullable=False)
    reason = Column(Text, nullable=False)
    status = Column(
        Enum("PENDING_REVIEW", "APPROVED", "REJECTED", name="makeup_status_enum"),
        default="PENDING_REVIEW",
        nullable=False,
        index=True,
    )
    submitted_at = Column(DateTime, default=vn_now, nullable=False)

    reviewer_id = Column(String(36), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    reviewed_at = Column(DateTime, nullable=True)
    review_note = Column(Text, nullable=True)

    event = relationship("Event", back_populates="makeup_requests")
    user = relationship("User", foreign_keys=[user_id], back_populates="makeup_requests")
    reviewer = relationship("User", foreign_keys=[reviewer_id])
    evidences = relationship("MakeupEvidence", back_populates="makeup_request", cascade="all, delete-orphan")


# ----------------------------------------------------------------------------
# 10. Makeup Evidence Model
# ----------------------------------------------------------------------------
class MakeupEvidence(Base):
    __tablename__ = "makeup_evidences"

    id = Column(Integer, primary_key=True, autoincrement=True)
    makeup_request_id = Column(Integer, ForeignKey("makeup_requests.id", ondelete="CASCADE"), nullable=False, index=True)
    image_url = Column(String(255), nullable=False, index=True)
    image_sha256 = Column(String(64), nullable=True, index=True)
    image_phash = Column(String(16), nullable=True, index=True)
    file_name = Column(String(150), nullable=True)
    image_order = Column(Integer, default=1, nullable=False)
    uploaded_at = Column(DateTime, default=vn_now, nullable=False)

    makeup_request = relationship("MakeupRequest", back_populates="evidences")


# ----------------------------------------------------------------------------
# 11. System Config Model
# ----------------------------------------------------------------------------
class SystemConfig(Base):
    __tablename__ = "system_configs"

    id = Column(Integer, primary_key=True, autoincrement=True)
    config_key = Column(String(50), unique=True, nullable=False, index=True)
    config_value = Column(Text, nullable=False)
    description = Column(String(255), nullable=True)
    updated_by = Column(String(36), nullable=True)
    updated_at = Column(DateTime, default=vn_now, onupdate=vn_now, nullable=False)


# ----------------------------------------------------------------------------
# 12. Notification Model
# ----------------------------------------------------------------------------
class Notification(Base):
    __tablename__ = "notifications"
    __table_args__ = (
        Index("idx_notif_user_created", "user_id", "created_at"),
        Index("idx_notif_role_created", "target_role", "created_at"),
    )

    id = Column(Integer, primary_key=True, autoincrement=True)
    user_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), nullable=True, index=True)
    event_id = Column(String(50), ForeignKey("events.id", ondelete="SET NULL"), nullable=True, index=True)
    target_role = Column(Enum("all", "student", "btc", "admin", name="notif_role_enum"), default="all", nullable=False)
    title = Column(String(150), nullable=False)
    content = Column(Text, nullable=False)
    type = Column(
        Enum("primary", "warning", "success", "danger", "info", "accent", name="notif_type_enum"),
        default="info",
        nullable=False,
    )
    link = Column(String(255), nullable=True)
    is_read = Column(Boolean, default=False, nullable=False)
    created_at = Column(DateTime, default=vn_now, nullable=False)

    user = relationship("User", back_populates="notifications")


# ----------------------------------------------------------------------------
# 13. Notification Read Model (Per-User Broadcast Read State — SEC-08)
# ----------------------------------------------------------------------------
class NotificationRead(Base):
    __tablename__ = "notification_reads"

    notification_id = Column(Integer, ForeignKey("notifications.id", ondelete="CASCADE"), primary_key=True)
    user_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), primary_key=True, index=True)
    read_at = Column(DateTime, default=vn_now, nullable=False)
    is_deleted = Column(Boolean, default=False, nullable=False)


# ----------------------------------------------------------------------------
# 14. Audit Log Model
# ----------------------------------------------------------------------------
class AuditLog(Base):
    __tablename__ = "audit_logs"

    id = Column(Integer, primary_key=True, autoincrement=True)
    actor_id = Column(String(36), ForeignKey("users.id", ondelete="SET NULL"), nullable=True)
    actor_label = Column(String(120), nullable=False)
    actor_role = Column(Enum("student", "btc", "admin", "system", name="audit_role_enum"), default="admin", nullable=False)
    event_id = Column(String(50), ForeignKey("events.id", ondelete="SET NULL"), nullable=True, index=True)
    action = Column(String(150), nullable=False)
    target = Column(String(255), nullable=False)
    detail = Column(Text, nullable=True)
    created_at = Column(DateTime, default=vn_now, nullable=False, index=True)

    actor = relationship("User", foreign_keys=[actor_id])
    event = relationship("Event", foreign_keys=[event_id])


# ----------------------------------------------------------------------------
# 15. Login History Model (IP, Device/Browser, Timestamp, Status)
# ----------------------------------------------------------------------------
class LoginHistory(Base):
    __tablename__ = "login_history"

    id = Column(Integer, primary_key=True, autoincrement=True)
    user_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), nullable=True, index=True)
    username_attempted = Column(String(100), nullable=False)
    actor_role = Column(
        Enum("student", "btc", "admin", "unknown", name="login_hist_role_enum"),
        default="unknown",
        nullable=False,
    )
    ip_address = Column(String(64), nullable=False)
    user_agent = Column(String(300), nullable=True)
    device_label = Column(String(120), nullable=True)
    status = Column(
        Enum("SUCCESS", "FAILED", "LOCKED", name="login_hist_status_enum"),
        default="SUCCESS",
        nullable=False,
    )
    detail = Column(String(255), nullable=True)
    logged_in_at = Column(DateTime, default=vn_now, nullable=False, index=True)

    user = relationship("User", foreign_keys=[user_id])


# ----------------------------------------------------------------------------
# 16. Revoked JWT Token Denylist (Multi-worker & Restart-Safe Single-Session Logout)
# ----------------------------------------------------------------------------
class RevokedToken(Base):
    __tablename__ = "revoked_tokens"

    jti = Column(String(64), primary_key=True)
    expires_at = Column(DateTime, nullable=False, index=True)
    revoked_at = Column(DateTime, default=_utc_now_naive, nullable=False)


# ----------------------------------------------------------------------------
# 17. Rotating Refresh Tokens (HttpOnly Cookie Session Persistence + Reuse Detection)
# ----------------------------------------------------------------------------
class RefreshToken(Base):
    __tablename__ = "refresh_tokens"

    id = Column(BigInteger, primary_key=True, autoincrement=True)
    user_id = Column(String(36), ForeignKey("users.id", ondelete="CASCADE"), nullable=False, index=True)
    token_hash = Column(String(64), unique=True, nullable=False, index=True)
    family_id = Column(String(36), nullable=False, index=True)
    remember_me = Column(Boolean, default=False, nullable=False)
    expires_at = Column(DateTime, nullable=False, index=True)
    revoked_at = Column(DateTime, nullable=True)
    replaced_by_id = Column(BigInteger, nullable=True)
    ip_address = Column(String(64), nullable=True)
    user_agent = Column(String(255), nullable=True)
    created_at = Column(DateTime, default=_utc_now_naive, nullable=False)

    user = relationship("User", foreign_keys=[user_id])
