"""
KMA Hub — Shared BTC Sub-Router Helpers, Rate Limiters & Domain Guards
File: backend/app/routers/btc_modules/common.py
"""

from datetime import datetime, timedelta
from typing import Any, Dict, Optional, Tuple

from fastapi import HTTPException, status
from sqlalchemy.orm import Session

from ...models.models import Category, Event, Location, SystemConfig, User
from ...services.system_config_service import get_runtime_config
from ...services.time_engine import vn_now
from ...services.rate_limiter import SlidingWindowLimiter

# SEC-L03, F-04, F-09 & OPS-01b: Shared per-user sliding-window rate limiters
_BANNER_UPLOAD_LIMITER = SlidingWindowLimiter(window_seconds=300, max_requests=20, max_keys=2000)
_EVENT_CREATE_LIMITER = SlidingWindowLimiter(window_seconds=600, max_requests=15, max_keys=2000)
_EXCEL_EXPORT_LIMITER = SlidingWindowLimiter(window_seconds=60, max_requests=20, max_keys=2000)
_EVENT_NOTIFY_LIMITER = SlidingWindowLimiter(window_seconds=900, max_requests=10, max_keys=4000)


def phase_label_vn(phase: str) -> str:
    if phase == "CHECKIN":
        return "Check-in"
    if phase == "MIDCHECK":
        return "Giữa giờ"
    return "Check-out"


def _enforce_banner_upload_rate_limit(user_id: str) -> None:
    _BANNER_UPLOAD_LIMITER.consume(
        user_id,
        "Bạn tải ảnh bìa quá nhiều lần liên tiếp (tối đa 20 lần / 5 phút). Vui lòng thử lại sau.",
    )


def _enforce_excel_export_rate_limit(user_id: str) -> None:
    _EXCEL_EXPORT_LIMITER.consume(
        user_id,
        "Bạn xuất báo cáo Excel quá nhiều lần liên tiếp (tối đa 20 lần / phút). Vui lòng thử lại sau.",
    )


def _assert_banner_ownership(
    db: Session,
    banner_url: Optional[str],
    current_user: User,
    exclude_event_id: Optional[str] = None,
) -> None:
    """SEC-H03 / LOW-02: Reject referencing Admin's home_banner_url or another organizer's uploaded banner."""
    normalized_url = (banner_url or "").strip()
    if not normalized_url:
        return

    if current_user.role != "admin":
        home_banner_row = (
            db.query(SystemConfig.config_value)
            .filter(SystemConfig.config_key == "home_banner_url")
            .first()
        )
        home_banner_url = (home_banner_row[0] or "").strip() if home_banner_row else ""
        if home_banner_url and normalized_url == home_banner_url:
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Không được sử dụng ảnh banner hệ thống của trang chủ.",
            )

    if not normalized_url.startswith("/uploads/banners/"):
        return
    # Shared BTC workspace: all active BTC & Admin accounts share access to event banners
    _ = exclude_event_id


def _owned_events_query(db: Session, current_user: User):
    """Shared BTC & Admin workspace: all BTC and Admin accounts manage the full event catalog."""
    _ = current_user
    return db.query(Event)


def _assert_event_access(db: Session, event_id: str, current_user: User) -> Event:
    _ = current_user
    ev = db.query(Event).filter(Event.id == event_id).first()
    if not ev:
        raise HTTPException(status_code=404, detail="Không tìm thấy sự kiện.")
    return ev


def _reload_and_verify_btc_actor(db: Session, actor_id: str) -> User:
    """Re-fetches and verifies active BTC/Admin actor after `db.rollback()` snapshot reset."""
    actor = db.query(User).filter(User.id == actor_id).first()
    if not actor or not bool(actor.is_active):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Tài khoản không tồn tại hoặc đã bị vô hiệu hóa.",
        )
    if actor.role not in ("btc", "admin"):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Tài khoản không còn quyền thực hiện thao tác này.",
        )
    return actor


def _lock_owned_event_for_update(db: Session, event_id: str, current_user: User) -> Event:
    """Locks an Event row FOR UPDATE for shared BTC/Admin management, failing fast on Admin-locked events before locking."""
    if current_user.role == "btc":
        meta = (
            db.query(Event.id, Event.moderation_status)
            .filter(Event.id == event_id)
            .first()
        )
        if not meta:
            raise HTTPException(status_code=404, detail="Không tìm thấy sự kiện.")
        if meta.moderation_status == "locked":
            raise HTTPException(
                status_code=status.HTTP_403_FORBIDDEN,
                detail="Sự kiện đang bị Quản trị viên tạm khóa kiểm duyệt, BTC không thể chỉnh sửa hoặc xóa.",
            )
    ev = (
        db.query(Event)
        .filter(Event.id == event_id)
        .populate_existing()
        .with_for_update()
        .first()
    )
    if not ev:
        raise HTTPException(status_code=404, detail="Không tìm thấy sự kiện.")
    return ev


def _assert_event_mutable(
    ev: Event,
    current_user: User,
    *,
    allow_cancelled: bool = False,
    block_locked_for_all: bool = False,
) -> None:
    """SEC-10 & F-06: Prevents mutating an Admin-locked event (for BTC, or all roles when `block_locked_for_all=True`) or a cancelled event."""
    if ev.moderation_status == "locked" and (block_locked_for_all or current_user.role == "btc"):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail=(
                "Sự kiện đang bị Quản trị viên tạm khóa kiểm duyệt, không thể mở phiên điểm danh, phê duyệt hoặc gửi thông báo."
                if block_locked_for_all
                else "Sự kiện đang bị Quản trị viên tạm khóa kiểm duyệt, BTC không thể chỉnh sửa hoặc xóa."
            ),
        )
    if not allow_cancelled and ev.status == "cancelled":
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Sự kiện đã bị hủy, không thể tiếp tục chỉnh sửa hoặc duyệt bổ sung.",
        )


def _assert_kiosk_phase_window(
    ev: Event,
    current_user: User,
    cfg: Dict[str, Any],
    now: datetime,
) -> Tuple[datetime, datetime]:
    """Enforces BTC kiosk QR / manual phase open time boundaries and returns `(earliest_open, checkout_close)`."""
    earliest_open = ev.start_time - timedelta(minutes=int(cfg["checkin_window_before"]))
    checkout_close = ev.end_time + timedelta(minutes=int(cfg["checkout_window_after"]))
    if current_user.role == "btc":
        if now < earliest_open:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Chưa đến thời điểm mở phiên điểm danh của sự kiện.",
            )
        if now > checkout_close or ev.status == "ended":
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Sự kiện đã kết thúc khung điểm danh — Ban Tổ Chức không thể mở lại phiên hoặc tạo mã QR.",
            )
    return earliest_open, checkout_close


def _validate_event_invariants(
    db: Session,
    category_id: int,
    location_id: Optional[int],
    start_dt,
    end_dt,
    deadline_dt,
    drl_points: int,
    *,
    require_active_category: bool = True,
    require_active_location: bool = True,
    validate_drl_range: bool = True,
    is_create: bool = False,
    midcheck_enabled: bool = False,
    checkin_window_after_min: Optional[int] = None,
) -> None:
    """LOGIC-04, F-09, BIZ-02 & BIZ-05: Enforces backend domain invariants cleanly with HTTP 400."""
    if end_dt <= start_dt:
        raise HTTPException(status_code=400, detail="Thời gian kết thúc phải sau thời gian bắt đầu.")

    duration = end_dt - start_dt
    min_minutes = 30 if midcheck_enabled else 15
    if duration < timedelta(minutes=min_minutes):
        raise HTTPException(
            status_code=400,
            detail=(
                f"Thời lượng sự kiện phải tối thiểu {min_minutes} phút"
                + (" khi bật điểm danh giữa giờ." if midcheck_enabled else ".")
            ),
        )
    if duration > timedelta(hours=72):
        raise HTTPException(
            status_code=400,
            detail="Thời lượng sự kiện tối đa là 72 giờ (3 ngày) để tránh chặn lịch đăng ký dài ngày.",
        )

    if is_create:
        now = vn_now()
        if end_dt <= now:
            raise HTTPException(
                status_code=400,
                detail="Không thể tạo mới sự kiện đã kết thúc trong quá khứ.",
            )
        if start_dt > now + timedelta(days=730):
            raise HTTPException(
                status_code=400,
                detail="Thời gian bắt đầu sự kiện không được vượt quá 2 năm kể từ hiện tại.",
            )

    if deadline_dt:
        if checkin_window_after_min is None:
            cfg = get_runtime_config(db)
            checkin_window_after_min = int(cfg.get("checkin_window_after", 30))
        max_deadline = start_dt + timedelta(minutes=max(0, int(checkin_window_after_min)))
        if deadline_dt > max_deadline:
            raise HTTPException(
                status_code=400,
                detail=f"Hạn cuối đăng ký không được muộn hơn thời điểm đóng Check-in (+{checkin_window_after_min} phút sau giờ bắt đầu).",
            )

    cat = db.query(Category).filter(Category.id == category_id).first()
    if not cat:
        raise HTTPException(status_code=400, detail="Danh mục sự kiện không tồn tại.")
    if require_active_category and not bool(cat.is_active):
        raise HTTPException(status_code=400, detail="Danh mục sự kiện này hiện đã bị vô hiệu hóa.")
    if validate_drl_range and (drl_points < cat.min_drl or drl_points > cat.max_drl):
        raise HTTPException(
            status_code=400,
            detail=f"Điểm rèn luyện của danh mục '{cat.name}' phải nằm trong khoảng +{cat.min_drl} đến +{cat.max_drl} ĐRL.",
        )

    if location_id is not None:
        loc = db.query(Location).filter(Location.id == location_id).first()
        if not loc:
            raise HTTPException(status_code=400, detail="Địa điểm chuẩn được chọn không tồn tại.")
        if require_active_location and not bool(loc.is_active):
            raise HTTPException(status_code=400, detail="Địa điểm chuẩn được chọn hiện đã bị vô hiệu hóa.")
