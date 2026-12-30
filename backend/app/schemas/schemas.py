"""
KMA Hub — Pydantic Request & Response Schemas
File: backend/app/schemas/schemas.py
"""

from datetime import datetime, date
import math
import re
from typing import List, Literal, Optional, Any
from pydantic import BaseModel, Field, ConfigDict, field_validator, model_validator

_SAFE_EVENT_ID_RE = re.compile(r"^[a-zA-Z0-9_-]{3,50}$")
_SAFE_BANNER_URL_RE = re.compile(
    r"^(/uploads/banners/[0-9a-f]{32}\.(jpg|png|webp)|/images/[a-zA-Z0-9._-]+)$"
)
_ALLOWED_EVENT_STATUSES = {"upcoming", "ongoing", "ended", "cancelled"}
_USERNAME_FORMAT_RE = re.compile(r"^[a-zA-Z0-9._-]{3,50}$")
_STUDENT_CODE_FORMAT_RE = re.compile(r"^[A-Za-z0-9._-]{3,20}$")
_EMAIL_FORMAT_RE = re.compile(r"^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$")
_WEAK_PASSWORD_DENYLIST = {
    "123456",
    "12345678",
    "123456789",
    "123456@",
    "password",
    "qwerty",
    "qwerty123",
    "kmahub123",
    "admin123",
    "abc12345",
}


def _validate_bcrypt_utf8_limit(val: Optional[str]) -> Optional[str]:
    if val is not None and len(val.encode("utf-8")) > 72:
        raise ValueError("Mật khẩu không được vượt quá 72 byte UTF-8.")
    return val


def _validate_latitude_val(val: Optional[float]) -> Optional[float]:
    if val is not None and (not math.isfinite(val) or val < -90.0 or val > 90.0):
        raise ValueError("Vĩ độ phải là số hữu hạn trong khoảng [-90, 90].")
    return val


def _validate_longitude_val(val: Optional[float]) -> Optional[float]:
    if val is not None and (not math.isfinite(val) or val < -180.0 or val > 180.0):
        raise ValueError("Kinh độ phải là số hữu hạn trong khoảng [-180, 180].")
    return val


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
    username: str = Field(..., max_length=128, description="Mã sinh viên hoặc username/email")
    password: str = Field(..., max_length=128, description="Mật khẩu tài khoản")
    remember_me: bool = False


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
    old_password: str = Field(..., max_length=128)
    new_password: str = Field(..., min_length=8, max_length=128)

    @field_validator("new_password")
    @classmethod
    def validate_new_password_strength(cls, val: str) -> str:
        _validate_bcrypt_utf8_limit(val)
        stripped = val.strip()
        if not stripped:
            raise ValueError("Mật khẩu mới không được chỉ chứa khoảng trắng.")
        if stripped.lower() in _WEAK_PASSWORD_DENYLIST:
            raise ValueError("Mật khẩu mới quá yếu hoặc nằm trong danh sách mật khẩu phổ biến bị cấm.")
        return val


# ----------------------------------------------------------------------------
# User & Face Profile Schemas
# ----------------------------------------------------------------------------
class UserBase(BaseModel):
    username: str = Field(..., min_length=1, max_length=50)
    email: str = Field(..., min_length=3, max_length=100)
    full_name: str = Field(..., min_length=1, max_length=100)
    role: str = Field(default="student", max_length=20)
    phone: Optional[str] = Field(default=None, max_length=20)
    student_code: Optional[str] = Field(default=None, max_length=20)
    class_name: Optional[str] = Field(default=None, max_length=30)
    cohort: Optional[str] = Field(default=None, max_length=30)
    faculty: Optional[str] = Field(default=None, max_length=100)
    birth_date: Optional[date] = None
    unit_code: Optional[str] = Field(default=None, max_length=50)
    management_scope: Optional[str] = Field(default=None, max_length=150)
    is_active: bool = True


class UserCreate(UserBase):
    password: Optional[str] = Field(default=None, min_length=6, max_length=128)

    @field_validator("username")
    @classmethod
    def validate_username_format(cls, val: str) -> str:
        cleaned = (val or "").strip()
        if not _USERNAME_FORMAT_RE.match(cleaned):
            raise ValueError(
                "Tên đăng nhập phải dài 3-50 ký tự và chỉ gồm chữ cái, số, dấu chấm (.), gạch dưới (_), gạch ngang (-)."
            )
        return cleaned

    @field_validator("email")
    @classmethod
    def validate_email_format(cls, val: str) -> str:
        cleaned = (val or "").strip()
        if not _EMAIL_FORMAT_RE.match(cleaned):
            raise ValueError("Định dạng email không hợp lệ.")
        return cleaned

    @field_validator("student_code")
    @classmethod
    def validate_student_code_format(cls, val: Optional[str]) -> Optional[str]:
        if val is None:
            return None
        cleaned = val.strip()
        if not cleaned:
            return None
        if not _STUDENT_CODE_FORMAT_RE.match(cleaned):
            raise ValueError(
                "Mã sinh viên phải dài 3–20 ký tự ASCII và chỉ gồm chữ cái, số, dấu chấm (.), gạch dưới (_), gạch ngang (-)."
            )
        return cleaned

    @field_validator("password")
    @classmethod
    def validate_password_bytes(cls, val: Optional[str]) -> Optional[str]:
        return _validate_bcrypt_utf8_limit(val)


class UserUpdate(BaseModel):
    full_name: Optional[str] = Field(default=None, max_length=100)
    role: Optional[str] = Field(default=None, max_length=20)
    password: Optional[str] = Field(default=None, min_length=6, max_length=128)
    phone: Optional[str] = Field(default=None, max_length=20)
    email: Optional[str] = Field(default=None, max_length=100)
    student_code: Optional[str] = Field(default=None, max_length=20)
    class_name: Optional[str] = Field(default=None, max_length=30)
    cohort: Optional[str] = Field(default=None, max_length=30)
    faculty: Optional[str] = Field(default=None, max_length=100)
    birth_date: Optional[date] = None
    unit_code: Optional[str] = Field(default=None, max_length=50)
    management_scope: Optional[str] = Field(default=None, max_length=150)
    is_active: Optional[bool] = None

    @field_validator("email")
    @classmethod
    def validate_email_format(cls, val: Optional[str]) -> Optional[str]:
        if val is None:
            return None
        cleaned = val.strip()
        if not _EMAIL_FORMAT_RE.match(cleaned):
            raise ValueError("Định dạng email không hợp lệ.")
        return cleaned

    @field_validator("student_code")
    @classmethod
    def validate_student_code_format(cls, val: Optional[str]) -> Optional[str]:
        if val is None:
            return None
        cleaned = val.strip()
        if not cleaned:
            return None
        if not _STUDENT_CODE_FORMAT_RE.match(cleaned):
            raise ValueError(
                "Mã sinh viên phải dài 3–20 ký tự ASCII và chỉ gồm chữ cái, số, dấu chấm (.), gạch dưới (_), gạch ngang (-)."
            )
        return cleaned

    @field_validator("password")
    @classmethod
    def validate_password_bytes(cls, val: Optional[str]) -> Optional[str]:
        return _validate_bcrypt_utf8_limit(val)


class UserResponse(UserBase):
    id: str
    avatar_url: Optional[str] = None
    has_face_profile: bool = False
    face_image_url: Optional[str] = None
    face_updated_at: Optional[datetime] = None
    must_change_password: bool = False
    has_initial_password: bool = False
    temp_password: Optional[str] = None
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
    code: str = Field(..., min_length=1, max_length=50)
    slug: str = Field(default="hoithao", max_length=50)
    name: str = Field(..., min_length=1, max_length=120)
    description: Optional[str] = Field(default=None, max_length=2000)
    min_drl: int = Field(default=5, ge=1, le=25)
    max_drl: int = Field(default=15, ge=1, le=25)
    is_active: bool = True


class CategoryCreate(CategoryBase):
    pass


class CategoryUpdate(BaseModel):
    code: Optional[str] = Field(default=None, max_length=50)
    slug: Optional[str] = Field(default=None, max_length=50)
    name: Optional[str] = Field(default=None, max_length=120)
    description: Optional[str] = Field(default=None, max_length=2000)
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
    name: str = Field(..., min_length=1, max_length=150)
    address: str = Field(default="Học viện Kỹ thuật Mật mã, 141 Chiến Thắng, Hà Nội", max_length=255)
    latitude: float
    longitude: float
    default_radius: int = Field(default=50, ge=15, le=500)
    is_active: bool = True

    @field_validator("latitude")
    @classmethod
    def validate_lat(cls, val: float) -> float:
        return _validate_latitude_val(val)  # type: ignore[return-value]

    @field_validator("longitude")
    @classmethod
    def validate_lng(cls, val: float) -> float:
        return _validate_longitude_val(val)  # type: ignore[return-value]


class LocationCreate(LocationBase):
    pass


class LocationUpdate(BaseModel):
    name: Optional[str] = Field(default=None, max_length=150)
    address: Optional[str] = Field(default=None, max_length=255)
    latitude: Optional[float] = None
    longitude: Optional[float] = None
    default_radius: Optional[int] = Field(default=None, ge=15, le=500)
    is_active: Optional[bool] = None

    @field_validator("latitude")
    @classmethod
    def validate_lat(cls, val: Optional[float]) -> Optional[float]:
        return _validate_latitude_val(val)

    @field_validator("longitude")
    @classmethod
    def validate_lng(cls, val: Optional[float]) -> Optional[float]:
        return _validate_longitude_val(val)


class LocationResponse(LocationBase):
    id: int
    event_count: int = 0
    is_in_use: bool = False

    model_config = ConfigDict(from_attributes=True)


# ----------------------------------------------------------------------------
# Event Agendas & Events
# ----------------------------------------------------------------------------
class AgendaItemSchema(BaseModel):
    time_slot: str = Field(..., max_length=50)
    title: str = Field(..., max_length=200)
    description: Optional[str] = Field(default=None, max_length=2000)
    order_index: int = Field(default=0, ge=0, le=1000)


class EventCreateRequest(BaseModel):
    id: Optional[str] = Field(default=None, max_length=50)
    title: str = Field(..., min_length=1, max_length=255)
    category_id: int
    location_id: Optional[int] = None
    location_name: str = Field(..., min_length=1, max_length=200)
    latitude: float
    longitude: float
    radius_meters: int = Field(default=50, ge=15, le=500)
    start_time: datetime
    end_time: datetime
    registration_deadline: datetime
    drl_points: int = Field(default=5, ge=1, le=25)
    max_seats: int = Field(default=100, ge=1, le=5000)
    target_audience: Optional[str] = Field(default="Toàn thể sinh viên Học viện KMA", max_length=255)
    description: Optional[str] = Field(default=None, max_length=20000)
    banner_url: Optional[str] = Field(default=None, max_length=255)
    attendance_mode: str = Field(default="kiosk_qr", pattern="^(kiosk_qr|gps_only)$")
    midcheck_enabled: bool = False
    agendas: Optional[List[AgendaItemSchema]] = Field(default_factory=list, max_length=50)

    @field_validator("title", "location_name")
    @classmethod
    def validate_non_empty_text(cls, val: str) -> str:
        cleaned = (val or "").strip()
        if not cleaned:
            raise ValueError("Tiêu đề sự kiện và địa điểm không được để trống.")
        return cleaned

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

    @field_validator("latitude")
    @classmethod
    def validate_lat(cls, val: float) -> float:
        return _validate_latitude_val(val)  # type: ignore[return-value]

    @field_validator("longitude")
    @classmethod
    def validate_lng(cls, val: float) -> float:
        return _validate_longitude_val(val)  # type: ignore[return-value]


class EventUpdateRequest(BaseModel):
    title: Optional[str] = Field(default=None, max_length=255)
    category_id: Optional[int] = None
    location_id: Optional[int] = None
    location_name: Optional[str] = Field(default=None, max_length=200)
    latitude: Optional[float] = None
    longitude: Optional[float] = None
    radius_meters: Optional[int] = Field(default=None, ge=15, le=500)
    start_time: Optional[datetime] = None
    end_time: Optional[datetime] = None
    registration_deadline: Optional[datetime] = None
    drl_points: Optional[int] = Field(default=None, ge=1, le=25)
    max_seats: Optional[int] = Field(default=None, ge=1, le=5000)
    target_audience: Optional[str] = Field(default=None, max_length=255)
    description: Optional[str] = Field(default=None, max_length=20000)
    banner_url: Optional[str] = Field(default=None, max_length=255)
    status: Optional[str] = None
    registration_open: Optional[bool] = None
    attendance_mode: Optional[str] = Field(default=None, pattern="^(kiosk_qr|gps_only)$")
    midcheck_enabled: Optional[bool] = None
    agendas: Optional[List[AgendaItemSchema]] = Field(default=None, max_length=50)

    @field_validator("title", "location_name")
    @classmethod
    def validate_optional_non_empty_text(cls, val: Optional[str]) -> Optional[str]:
        if val is None:
            return None
        cleaned = val.strip()
        if not cleaned:
            raise ValueError("Tiêu đề sự kiện và địa điểm không được để trống.")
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

    @field_validator("latitude")
    @classmethod
    def validate_lat(cls, val: Optional[float]) -> Optional[float]:
        return _validate_latitude_val(val)

    @field_validator("longitude")
    @classmethod
    def validate_lng(cls, val: Optional[float]) -> Optional[float]:
        return _validate_longitude_val(val)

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
    reason: Optional[str] = Field(default=None, max_length=300)


class ActionReasonRequest(BaseModel):
    reason: Optional[str] = Field(default=None, max_length=300)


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
    waitlist_count: int = 0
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
    is_waitlisted: Optional[bool] = False
    waitlist_position: Optional[int] = None
    can_delete: Optional[bool] = None
    delete_block_reason: Optional[str] = None
    locked_fields: List[str] = Field(default_factory=list)
    agendas: Optional[List[AgendaItemSchema]] = []

    model_config = ConfigDict(from_attributes=True)


class WaitlistEntryResponse(BaseModel):
    registration_id: int
    position: int
    user_id: str
    student_code: Optional[str] = None
    full_name: str
    class_name: Optional[str] = None
    faculty: Optional[str] = None
    waitlisted_at: Optional[datetime] = None
    has_conflict: bool = False
    conflict_event_title: Optional[str] = None


class PublicEventResponse(BaseModel):
    id: str
    title: str
    category_id: int
    category_name: Optional[str] = None
    category_slug: Optional[str] = "hoithao"
    organizer_name: str
    description: Optional[str] = None
    banner_url: Optional[str] = None
    location_name: str
    start_time: datetime
    end_time: datetime
    registration_deadline: datetime
    max_seats: int
    current_seats: int
    drl_points: int
    target_audience: Optional[str] = None
    status: str
    effective_status: str
    registration_open: bool = True
    attendance_mode: str = "kiosk_qr"
    midcheck_enabled: bool = False
    agendas: List[AgendaItemSchema] = Field(default_factory=list)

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
    midcheck_duration_minutes: int = 3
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
    remaining_attempts: int = 3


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
    face_match_percent: Optional[float] = None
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
    distance_meters: Optional[float] = None
    gps_accuracy: Optional[float] = None
    gps_valid: bool = True
    face_match_percent: Optional[float] = None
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
    reference_face_url: Optional[str] = None
    evidences: Optional[List[MakeupEvidenceResponse]] = []

    model_config = ConfigDict(from_attributes=True)


class MakeupReviewAction(BaseModel):
    status: str = Field(..., pattern="^(APPROVED|REJECTED)$")
    review_note: Optional[str] = Field(default=None, max_length=1000)


# ----------------------------------------------------------------------------
# System Config, Notifications & Audit Logs
# ----------------------------------------------------------------------------
class SystemConfigUpdate(BaseModel):
    # Legacy placebo fields kept optional & ignored on write for backwards compatibility
    ai_model: Optional[str] = Field(default=None, exclude=True)
    min_face_res: Optional[str] = Field(default=None, exclude=True)

    face_threshold_percent: float = Field(default=55.0, ge=0.0, le=100.0)
    default_radius: int = Field(default=50, ge=20, le=500)
    max_gps_acc: float = Field(default=100.0, ge=10.0, le=500.0)
    checkin_window_before: int = Field(default=30, ge=5, le=180)
    checkin_window_after: int = Field(default=30, ge=5, le=180)
    checkout_window_before: int = Field(default=30, ge=5, le=180)
    checkout_window_after: int = Field(default=30, ge=5, le=180)
    makeup_hours_after_end: int = Field(default=24, ge=1, le=168)
    hk1_start_month: int = Field(default=8, ge=1, le=12)
    hk1_end_month: int = Field(default=12, ge=1, le=12)

    @model_validator(mode="after")
    def validate_semester_months(self):
        if ((self.hk1_end_month % 12) + 1) == self.hk1_start_month:
            raise ValueError(
                "Học kỳ 1 không thể chiếm trọn cả 12 tháng; vui lòng để ít nhất 1 tháng cho Học kỳ 2."
            )
        if self.checkout_window_after >= self.makeup_hours_after_end * 60:
            raise ValueError(
                "Hạn nộp đơn điểm danh bù (phút) phải lớn hơn cửa sổ Check-out sau kết thúc để sinh viên có thời gian nộp đơn."
            )
        return self


class SystemConfigResponse(BaseModel):
    ai_model: Optional[str] = "InsightFace ArcFace"
    face_threshold_percent: float = Field(default=55.0, ge=0.0, le=100.0)
    min_face_res: Optional[str] = "150 x 150 px"
    default_radius: int = Field(default=50, ge=20, le=500)
    max_gps_acc: float = Field(default=100.0, ge=10.0, le=500.0)
    checkin_window_before: int = Field(default=30, ge=5, le=180)
    checkin_window_after: int = Field(default=30, ge=5, le=180)
    checkout_window_before: int = Field(default=30, ge=5, le=180)
    checkout_window_after: int = Field(default=30, ge=5, le=180)
    makeup_hours_after_end: int = Field(default=24, ge=1, le=168)
    hk1_start_month: int = Field(default=8, ge=1, le=12)
    hk1_end_month: int = Field(default=12, ge=1, le=12)
    home_banner_url: Optional[str] = None
    home_banner_mode: str = "overlay"


class HomeBannerModeRequest(BaseModel):
    mode: str = Field(..., pattern="^(overlay|image_only)$")

    @model_validator(mode="before")
    @classmethod
    def accept_home_banner_mode_alias(cls, data: Any) -> Any:
        if isinstance(data, dict) and "mode" not in data and "home_banner_mode" in data:
            return {**data, "mode": data["home_banner_mode"]}
        return data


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
    event_id: Optional[str] = None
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


class CreatedCredentialItem(BaseModel):
    username: str
    full_name: str
    role: str
    temp_password: str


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
    created_credentials: List[CreatedCredentialItem] = []


# ----------------------------------------------------------------------------
# Bulk Action Schemas (Capped at max 500 IDs per request)
# ----------------------------------------------------------------------------
class BulkActionSkippedItem(BaseModel):
    id: Any
    label: str
    reason: str


class BulkActionResponse(BaseModel):
    message: str
    succeeded_count: int
    skipped_count: int
    succeeded_ids: List[Any] = []
    skipped: List[BulkActionSkippedItem] = []


class AdminUsersBulkActionRequest(BaseModel):
    action: str = Field(..., pattern="^(delete|lock|unlock)$")
    user_ids: List[str] = Field(..., min_length=1, max_length=500)


class AdminEventsBulkActionRequest(BaseModel):
    action: str = Field(..., pattern="^(delete|lock|unlock)$")
    event_ids: List[str] = Field(..., min_length=1, max_length=500)
    reason: Optional[str] = Field(default=None, max_length=255)


class BtcEventsBulkActionRequest(BaseModel):
    action: str = Field(..., pattern="^(delete|open_reg|close_reg)$")
    event_ids: List[str] = Field(..., min_length=1, max_length=500)


class BtcAttendanceBulkReviewRequest(BaseModel):
    action: str = Field(..., pattern="^(approve|reject)$")
    attendance_ids: List[int] = Field(..., min_length=1, max_length=500)
    reason: Optional[str] = Field(default=None, max_length=255)


class BtcMakeupBulkReviewRequest(BaseModel):
    action: str = Field(..., pattern="^(approve|reject)$")
    makeup_ids: List[int] = Field(..., min_length=1, max_length=200)
    reason: Optional[str] = Field(default=None, max_length=300)


class AdminFacesBulkDeleteRequest(BaseModel):
    user_ids: List[str] = Field(..., min_length=1, max_length=500)


class AdminUsersExportRequest(BaseModel):
    mode: Literal["handover_initial", "reset_handover", "directory"] = "handover_initial"
    format: Literal["xlsx", "csv"] = "xlsx"
    confirm_reset: bool = False
    skip_activated: bool = False
    user_ids: Optional[List[str]] = Field(default=None, max_length=2000)
    role: Optional[str] = Field(default=None, max_length=20)
    cohort: Optional[str] = Field(default=None, max_length=30)
    class_name: Optional[str] = Field(default=None, max_length=30)
    faculty: Optional[str] = Field(default=None, max_length=100)
    is_active: Optional[bool] = None
    has_face: Optional[bool] = None
    search: Optional[str] = Field(default=None, max_length=120)
    sort_by: Optional[str] = Field(default="default", max_length=40)


class BtcEventNotifyRequest(BaseModel):
    target: Literal["registered", "waitlisted", "all"] = "registered"
    title: str = Field(..., min_length=3, max_length=120)
    content: str = Field(..., min_length=5, max_length=500)

    @field_validator("title")
    @classmethod
    def validate_notify_title(cls, val: str) -> str:
        cleaned = (val or "").strip()
        if len(cleaned) < 3:
            raise ValueError("Tiêu đề thông báo phải có ít nhất 3 ký tự.")
        return cleaned

    @field_validator("content")
    @classmethod
    def validate_notify_content(cls, val: str) -> str:
        cleaned = (val or "").strip()
        if len(cleaned) < 5:
            raise ValueError("Nội dung thông báo phải có ít nhất 5 ký tự.")
        return cleaned
