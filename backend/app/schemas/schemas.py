"""
KMA Hub — Pydantic Request & Response Schemas
File: backend/app/schemas/schemas.py
"""

from datetime import datetime, date
import re
from typing import List, Optional, Any
from pydantic import BaseModel, Field, ConfigDict, field_validator

_SAFE_EVENT_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{3,50}$")
_SAFE_BANNER_URL_RE = re.compile(
    r"^(/uploads/banners/[0-9a-f]{32}\.(jpg|png|webp)|/images/[a-zA-Z0-9._-]+)$"
)
_ALLOWED_EVENT_STATUSES = {"upcoming", "ongoing", "ended", "cancelled"}


# ----------------------------------------------------------------------------
# Common / Generic
# ----------------------------------------------------------------------------
class MessageResponse(BaseModel):
    message: str
    success: bool = True
    data: Optional[Any] = None


# ----------------------------------------------------------------------------
# Authentication
# ----------------------------------------------------------------------------
class LoginRequest(BaseModel):
    username: str = Field(..., description="Mã sinh viên hoặc username/email")
    password: str = Field(..., description="Mật khẩu tài khoản")


class TokenResponse(BaseModel):
    access_token: str
    token_type: str = "Bearer"
    user_id: str
    db_user_id: Optional[str] = None
    username: str
    full_name: str
    role: str
    email: str
    student_code: Optional[str] = None
    class_name: Optional[str] = None
    cohort: Optional[str] = None
    faculty: Optional[str] = None
    avatar_url: Optional[str] = None
    has_face_profile: bool = False
    face_updated_at: Optional[datetime] = None
    must_change_password: bool = False


class ChangePasswordRequest(BaseModel):
    old_password: str
    new_password: str = Field(..., min_length=6, max_length=128)


# ----------------------------------------------------------------------------
# User & Face Profile Schemas
# ----------------------------------------------------------------------------
class UserBase(BaseModel):
    username: str
    email: str
    full_name: str
    role: str = "student"
    phone: Optional[str] = None
    student_code: Optional[str] = None
    class_name: Optional[str] = None
    cohort: Optional[str] = None
    faculty: Optional[str] = None
    birth_date: Optional[date] = None
    unit_code: Optional[str] = None
    management_scope: Optional[str] = None
    is_active: bool = True


class UserCreate(UserBase):
    password: str = Field(..., min_length=6, max_length=128)


class UserUpdate(BaseModel):
    full_name: Optional[str] = None
    role: Optional[str] = None
    password: Optional[str] = Field(default=None, min_length=6, max_length=128)
    phone: Optional[str] = None
    email: Optional[str] = None
    student_code: Optional[str] = None
    class_name: Optional[str] = None
    cohort: Optional[str] = None
    faculty: Optional[str] = None
    birth_date: Optional[date] = None
    unit_code: Optional[str] = None
    management_scope: Optional[str] = None
    is_active: Optional[bool] = None


class UserResponse(UserBase):
    id: str
    avatar_url: Optional[str] = None
    has_face_profile: bool = False
    face_image_url: Optional[str] = None
    face_updated_at: Optional[datetime] = None
    must_change_password: bool = False
    created_at: datetime

    model_config = ConfigDict(from_attributes=True)


class StudentFaceProfileResponse(BaseModel):
    user_id: str
    student_code: str
    username: str
    full_name: str
    email: str
    class_name: Optional[str] = None
    cohort: Optional[str] = None
    faculty: Optional[str] = None
    is_active: bool = True
    has_face_profile: bool = False
    image_url: Optional[str] = None
    file_name: Optional[str] = None
    updated_at: Optional[datetime] = None


# ----------------------------------------------------------------------------
# Category Schemas
# ----------------------------------------------------------------------------
class CategoryBase(BaseModel):
    code: str
    slug: str = "hoithao"
    name: str
    description: Optional[str] = None
    min_drl: int = Field(default=5, ge=1, le=25)
    max_drl: int = Field(default=15, ge=1, le=25)
    is_active: bool = True


class CategoryCreate(CategoryBase):
    pass


class CategoryUpdate(BaseModel):
    code: Optional[str] = None
    slug: Optional[str] = None
    name: Optional[str] = None
    description: Optional[str] = None
    min_drl: Optional[int] = Field(default=None, ge=1, le=25)
    max_drl: Optional[int] = Field(default=None, ge=1, le=25)
    is_active: Optional[bool] = None


class CategoryResponse(CategoryBase):
    id: int
    event_count: Optional[int] = 0

    model_config = ConfigDict(from_attributes=True)


# ----------------------------------------------------------------------------
# Location Schemas
# ----------------------------------------------------------------------------
class LocationBase(BaseModel):
    name: str
    address: str = "Học viện Kỹ thuật Mật mã, 141 Chiến Thắng, Hà Nội"
    latitude: float
    longitude: float
    default_radius: int = Field(default=50, ge=15, le=500)
    is_active: bool = True


class LocationCreate(LocationBase):
    pass


class LocationUpdate(BaseModel):
    name: Optional[str] = None
    address: Optional[str] = None
    latitude: Optional[float] = None
    longitude: Optional[float] = None
    default_radius: Optional[int] = Field(default=None, ge=15, le=500)
    is_active: Optional[bool] = None


class LocationResponse(LocationBase):
    id: int

    model_config = ConfigDict(from_attributes=True)


# ----------------------------------------------------------------------------
# Event Agendas & Events
# ----------------------------------------------------------------------------
class AgendaItemSchema(BaseModel):
    time_slot: str
    title: str
    description: Optional[str] = None
    order_index: int = 0


class EventCreateRequest(BaseModel):
    id: Optional[str] = None
    title: str
    category_id: int
    location_id: Optional[int] = None
    location_name: str
    latitude: float
    longitude: float
    radius_meters: int = Field(default=50, ge=15, le=500)
    start_time: datetime
    end_time: datetime
    registration_deadline: datetime
    drl_points: int = Field(default=5, ge=1, le=25)
    max_seats: int = Field(default=100, ge=1, le=5000)
    target_audience: Optional[str] = "Toàn thể sinh viên Học viện KMA"
    description: Optional[str] = None
    banner_url: Optional[str] = None
    attendance_mode: str = Field(default="kiosk_qr", pattern="^(kiosk_qr|gps_only)$")
    midcheck_enabled: bool = False
    agendas: Optional[List[AgendaItemSchema]] = []

    @field_validator("id")
    @classmethod
    def validate_event_id(cls, val: Optional[str]) -> Optional[str]:
        if val is None or val.strip() == "":
            return None
        cleaned = val.strip()
        if not _SAFE_EVENT_ID_RE.match(cleaned):
            raise ValueError("Mã sự kiện chỉ được gồm chữ cái, số, '_' hoặc '-' (3–50 ký tự).")
        return cleaned

    @field_validator("banner_url")
    @classmethod
    def validate_banner_url(cls, val: Optional[str]) -> Optional[str]:
        if val is None or val.strip() == "":
            return None
        cleaned = val.strip()
        if not _SAFE_BANNER_URL_RE.match(cleaned):
            raise ValueError("Đường dẫn ảnh bìa sự kiện không hợp lệ.")
        return cleaned


class EventUpdateRequest(BaseModel):
    title: Optional[str] = None
    category_id: Optional[int] = None
    location_id: Optional[int] = None
    location_name: Optional[str] = None
    latitude: Optional[float] = None
    longitude: Optional[float] = None
    radius_meters: Optional[int] = Field(default=None, ge=15, le=500)
    start_time: Optional[datetime] = None
    end_time: Optional[datetime] = None
    registration_deadline: Optional[datetime] = None
    drl_points: Optional[int] = Field(default=None, ge=1, le=25)
    max_seats: Optional[int] = Field(default=None, ge=1, le=5000)
    target_audience: Optional[str] = None
    description: Optional[str] = None
    banner_url: Optional[str] = None
    status: Optional[str] = None
    registration_open: Optional[bool] = None
    attendance_mode: Optional[str] = Field(default=None, pattern="^(kiosk_qr|gps_only)$")
    midcheck_enabled: Optional[bool] = None
    agendas: Optional[List[AgendaItemSchema]] = None

    @field_validator("banner_url")
    @classmethod
    def validate_banner_url(cls, val: Optional[str]) -> Optional[str]:
        if val is None or val.strip() == "":
            return None
        cleaned = val.strip()
        if not _SAFE_BANNER_URL_RE.match(cleaned):
            raise ValueError("Đường dẫn ảnh bìa sự kiện không hợp lệ.")
        return cleaned

    @field_validator("status")
    @classmethod
    def validate_status(cls, val: Optional[str]) -> Optional[str]:
        if val is None:
            return None
        cleaned = val.strip().lower()
        if cleaned not in _ALLOWED_EVENT_STATUSES:
            raise ValueError("Trạng thái sự kiện không hợp lệ.")
        return cleaned


class EventModerationRequest(BaseModel):
    moderation_status: str = Field(..., pattern="^(approved|locked)$")
    reason: Optional[str] = None


class EventResponse(BaseModel):
    id: str
    title: str
    category_id: int
    category_slug: Optional[str] = "hoithao"
    category_name: Optional[str] = None
    organizer_id: str
    organizer_name: str
    target_audience: Optional[str] = None
    location_id: Optional[int] = None
    location_name: str
    latitude: float
    longitude: float
    radius_meters: int
    start_time: datetime
    end_time: datetime
    registration_deadline: datetime
    drl_points: int
    max_seats: int
    current_seats: int
    attended_count: int = 0
    description: Optional[str] = None
    banner_url: Optional[str] = None
    status: str
    moderation_status: str = "approved"
    registration_open: bool = True
    attendance_mode: str = "kiosk_qr"
    midcheck_enabled: bool = False
    manual_phase: Optional[str] = None
    manual_phase_expires_at: Optional[datetime] = None
    is_registered: Optional[bool] = False
    can_delete: Optional[bool] = None
    delete_block_reason: Optional[str] = None
    agendas: Optional[List[AgendaItemSchema]] = []

    model_config = ConfigDict(from_attributes=True)


# ----------------------------------------------------------------------------
# Kiosk QR, Phase Control & Attendance
# ----------------------------------------------------------------------------
class PhaseControlRequest(BaseModel):
    action: str = Field(..., pattern="^(open|close)$")
    phase: Optional[str] = Field(default=None, pattern="^(CHECKIN|MIDCHECK|CHECKOUT)$")
    duration_minutes: int = Field(default=10, ge=1, le=60)


class KioskTokenResponse(BaseModel):
    event_id: str
    event_title: str
    location_name: str
    attendance_mode: str
    midcheck_enabled: bool = False
    qr_payload: str
    slot: int
    step_seconds: int = 5
    expires_in_seconds: int
    active_phase: str
    manual_phase: Optional[str] = None
    manual_phase_expires_at: Optional[datetime] = None
    phase_remaining_seconds: int = 0
    total_registered: int = 0
    checkin_valid_count: int = 0
    midcheck_valid_count: int = 0
    checkout_valid_count: int = 0
    pending_review_count: int = 0
    server_time: datetime


class AttendanceSessionRequest(BaseModel):
    event_id: str
    check_type: Optional[str] = None
    qr_payload: Optional[str] = None


class AttendanceSessionResponse(BaseModel):
    session_nonce: str
    event_id: str
    check_type: str
    direction: str
    direction_label: str
    qr_verified: bool
    verification_mode: str
    expires_at: datetime
    ttl_seconds: int
    max_attempts: int = 3


class AttendanceVerifyResponse(BaseModel):
    success: bool
    action: str = "VALID"  # VALID | PENDING_REVIEW | RETRY
    is_valid: bool
    validation_status: str
    message: str
    remaining_attempts: int = 0
    distance_meters: float
    radius_meters: int
    gps_valid: bool
    gps_accuracy: Optional[float] = None
    face_match_percent: float
    raw_cosine: Optional[float] = None
    face_valid: bool
    liveness_passed: bool = False
    liveness_score: Optional[float] = None
    liveness_challenge: Optional[str] = None
    verification_mode: str = "gps_only"
    check_type: str
    checked_at: datetime
    captured_image_url: Optional[str] = None
    frame2_image_url: Optional[str] = None


class AttendanceLogResponse(BaseModel):
    id: int
    event_id: str
    event_title: Optional[str] = None
    location_name: Optional[str] = None
    event_start_time: Optional[datetime] = None
    drl_points: int = 5
    radius_meters: int = 50
    student_code: Optional[str] = None
    student_name: Optional[str] = None
    class_name: Optional[str] = None
    check_type: str
    checked_at: datetime
    distance_meters: float
    gps_accuracy: Optional[float] = None
    gps_valid: bool = True
    face_match_percent: float
    face_valid: bool = True
    liveness_passed: bool = False
    liveness_score: Optional[float] = None
    liveness_challenge: Optional[str] = None
    verification_mode: str = "gps_only"
    attempt_count: int = 1
    reference_face_url: Optional[str] = None
    captured_image_url: Optional[str] = None
    frame2_image_url: Optional[str] = None
    is_valid: bool
    validation_status: str
    note: Optional[str] = None

    model_config = ConfigDict(from_attributes=True)


# ----------------------------------------------------------------------------
# Makeup Requests & Evidences
# ----------------------------------------------------------------------------
class MakeupEvidenceResponse(BaseModel):
    id: int
    image_url: str
    file_name: Optional[str] = None
    image_order: int

    model_config = ConfigDict(from_attributes=True)


class MakeupResponse(BaseModel):
    id: int
    event_id: str
    event_title: Optional[str] = None
    location_name: Optional[str] = None
    student_code: Optional[str] = None
    student_name: Optional[str] = None
    class_name: Optional[str] = None
    check_type: str
    reason: str
    status: str
    submitted_at: datetime
    reviewed_at: Optional[datetime] = None
    reviewer_name: Optional[str] = None
    review_note: Optional[str] = None
    evidences: Optional[List[MakeupEvidenceResponse]] = []

    model_config = ConfigDict(from_attributes=True)


class MakeupReviewAction(BaseModel):
    status: str = Field(..., pattern="^(APPROVED|REJECTED)$")
    review_note: Optional[str] = None


# ----------------------------------------------------------------------------
# System Config, Notifications & Audit Logs
# ----------------------------------------------------------------------------
class SystemConfigSchema(BaseModel):
    ai_model: Optional[str] = "InsightFace ArcFace"
    face_threshold_percent: float = Field(default=55.0, ge=50.0, le=60.0)
    min_face_res: Optional[str] = "150 x 150 px"
    default_radius: float = Field(default=50.0, ge=15.0, le=300.0)
    max_gps_acc: float = Field(default=100.0, ge=10.0, le=250.0)
    checkin_window_before: int = Field(default=30, ge=5, le=120)
    checkin_window_after: int = Field(default=30, ge=5, le=120)
    checkout_window_before: int = Field(default=30, ge=5, le=120)
    checkout_window_after: int = Field(default=30, ge=5, le=120)
    makeup_hours_after_end: int = Field(default=24, ge=6, le=72)


class NotificationResponse(BaseModel):
    id: int
    title: str
    content: str
    type: str
    link: Optional[str] = None
    is_read: bool
    created_at: datetime

    model_config = ConfigDict(from_attributes=True)


class AuditLogResponse(BaseModel):
    id: int
    actor_label: str
    actor_role: str
    action: str
    target: str
    detail: Optional[str] = None
    created_at: datetime

    model_config = ConfigDict(from_attributes=True)


class LoginHistoryResponse(BaseModel):
    id: int
    user_id: Optional[str] = None
    username_attempted: str
    full_name: Optional[str] = None
    student_code: Optional[str] = None
    actor_role: str
    ip_address: str
    user_agent: Optional[str] = None
    device_label: Optional[str] = None
    status: str
    detail: Optional[str] = None
    logged_in_at: datetime

    model_config = ConfigDict(from_attributes=True)


class BulkFaceItemResult(BaseModel):
    file_name: str
    student_code: str
    full_name: Optional[str] = None
    status: str  # success | skipped_existing | not_found | no_face | invalid_file | error
    message: str


class BulkFaceUploadResponse(BaseModel):
    total_files: int
    success_count: int
    skipped_existing_count: int
    not_found_count: int
    no_face_count: int
    error_count: int
    items: List[BulkFaceItemResult] = []


class BulkUserItemResult(BaseModel):
    row_number: int
    student_code: str
    full_name: str
    email: str
    role: str
    status: str  # created | skipped_duplicate | error
    message: str


class BulkUserImportResponse(BaseModel):
    total_rows: int
    created_count: int
    skipped_count: int
    error_count: int
    items: List[BulkUserItemResult] = []
