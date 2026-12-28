"""
KMA Hub — Admin Catalog (Categories & Locations) & System Config Sub-Router
File: backend/app/routers/admin_modules/catalog_system.py
"""

from typing import List

from fastapi import APIRouter, Depends, File, Form, HTTPException, UploadFile
from sqlalchemy import func
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from ...core.database import SessionLocal, get_db
from ...core.dependencies import require_role
from ...core.time_utils import vn_now
from ...models.models import Category, Event, Location, User
from ...schemas.schemas import (
    CategoryCreate,
    CategoryResponse,
    CategoryUpdate,
    HomeBannerModeRequest,
    LocationCreate,
    LocationResponse,
    LocationUpdate,
    MessageResponse,
    SystemConfigResponse,
    SystemConfigUpdate,
)
from ...services.event_helpers import safe_delete_event_banner
from ...services.system_config_service import (
    get_runtime_config,
    invalidate_runtime_config_cache,
    record_audit_log,
)
from ...services.uploads import delete_uploaded_file, save_uploaded_image
from .common import upsert_system_config_key

router = APIRouter()

_REAL_RUNTIME_CONFIG_KEYS = (
    "face_threshold_percent",
    "default_radius",
    "max_gps_acc",
    "checkin_window_before",
    "checkin_window_after",
    "checkout_window_before",
    "checkout_window_after",
    "makeup_hours_after_end",
    "hk1_start_month",
    "hk1_end_month",
)


# ----------------------------------------------------------------------------
# Categories Management (Full CRUD)
# ----------------------------------------------------------------------------
@router.get("/categories", response_model=List[CategoryResponse])
def list_categories(
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """Lists all event categories and count of related events via single SQL GROUP BY."""
    _ = current_user
    cats = db.query(Category).order_by(Category.id.asc()).all()
    count_map = {
        row[0]: int(row[1] or 0)
        for row in db.query(Event.category_id, func.count(Event.id))
        .group_by(Event.category_id)
        .all()
    }
    return [
        CategoryResponse(
            id=c.id,
            code=c.code,
            slug=c.slug or "hoithao",
            name=c.name,
            description=c.description,
            min_drl=c.min_drl,
            max_drl=c.max_drl,
            is_active=bool(c.is_active),
            event_count=count_map.get(c.id, 0),
        )
        for c in cats
    ]


@router.post("/categories", response_model=CategoryResponse)
def create_category(
    payload: CategoryCreate,
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """Creates a new event category."""
    if payload.max_drl < payload.min_drl:
        raise HTTPException(status_code=400, detail="Điểm RL tối đa không được nhỏ hơn điểm RL tối thiểu.")
    code_upper = (payload.code or "").strip().upper()
    name_clean = (payload.name or "").strip()
    if not code_upper or not name_clean:
        raise HTTPException(status_code=400, detail="Mã danh mục và Tên danh mục không được để trống.")
    if db.query(Category).filter(Category.code == code_upper).first():
        raise HTTPException(status_code=400, detail="Mã danh mục đã tồn tại.")

    slug_clean = (payload.slug or "hoithao").strip().lower() or "hoithao"
    desc_clean = payload.description.strip() if isinstance(payload.description, str) else payload.description

    cat = Category(
        code=code_upper,
        slug=slug_clean,
        name=name_clean,
        description=desc_clean or None,
        min_drl=payload.min_drl,
        max_drl=payload.max_drl,
        is_active=payload.is_active,
    )
    db.add(cat)
    record_audit_log(
        db,
        current_user,
        action="Thêm danh mục sự kiện",
        target=f"{cat.code} — {cat.name}",
        detail=f"Khung ĐRL: +{cat.min_drl} đến +{cat.max_drl}",
    )
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(status_code=409, detail="Mã danh mục đã tồn tại.")
    db.refresh(cat)
    return CategoryResponse(
        id=cat.id,
        code=cat.code,
        slug=cat.slug,
        name=cat.name,
        description=cat.description,
        min_drl=cat.min_drl,
        max_drl=cat.max_drl,
        is_active=bool(cat.is_active),
        event_count=0,
    )


@router.put("/categories/{cat_id}", response_model=CategoryResponse)
def update_category(
    cat_id: int,
    payload: CategoryUpdate,
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """Updates an event category."""
    cat = db.query(Category).filter(Category.id == cat_id).first()
    if not cat:
        raise HTTPException(status_code=404, detail="Không tìm thấy danh mục.")

    data = payload.model_dump(exclude_unset=True)
    for req_field in ("code", "name", "slug", "min_drl", "max_drl", "is_active"):
        if req_field in data and data[req_field] is None:
            raise HTTPException(
                status_code=400,
                detail=f"Trường '{req_field}' không được phép nhận giá trị rỗng (null).",
            )
    next_min = data.get("min_drl", cat.min_drl)
    next_max = data.get("max_drl", cat.max_drl)
    if next_max < next_min:
        raise HTTPException(status_code=400, detail="Điểm RL tối đa không được nhỏ hơn điểm RL tối thiểu.")

    if "code" in data:
        code_upper = (data["code"] or "").strip().upper()
        if not code_upper:
            raise HTTPException(status_code=400, detail="Mã danh mục không được để trống.")
        dup = db.query(Category).filter(Category.code == code_upper, Category.id != cat.id).first()
        if dup:
            raise HTTPException(status_code=400, detail="Mã danh mục đã tồn tại.")
        data["code"] = code_upper

    if "name" in data:
        name_clean = (data["name"] or "").strip()
        if not name_clean:
            raise HTTPException(status_code=400, detail="Tên danh mục không được để trống.")
        data["name"] = name_clean

    if "slug" in data:
        slug_clean = (data["slug"] or "").strip().lower()
        if not slug_clean:
            raise HTTPException(status_code=400, detail="Slug danh mục không được để trống.")
        data["slug"] = slug_clean

    if "description" in data and isinstance(data["description"], str):
        data["description"] = data["description"].strip() or None

    for field, val in data.items():
        setattr(cat, field, val)

    record_audit_log(
        db,
        current_user,
        action="Cập nhật danh mục sự kiện",
        target=f"{cat.code} — {cat.name}",
        detail=f"Khung ĐRL: +{cat.min_drl} đến +{cat.max_drl}",
    )
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(status_code=409, detail="Mã danh mục đã tồn tại.")
    db.refresh(cat)
    count = db.query(Event).filter(Event.category_id == cat.id).count()
    return CategoryResponse(
        id=cat.id,
        code=cat.code,
        slug=cat.slug or "hoithao",
        name=cat.name,
        description=cat.description,
        min_drl=cat.min_drl,
        max_drl=cat.max_drl,
        is_active=bool(cat.is_active),
        event_count=count,
    )


@router.delete("/categories/{cat_id}", response_model=MessageResponse)
def delete_category(
    cat_id: int,
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """Deletes a category if no events reference it."""
    cat = db.query(Category).filter(Category.id == cat_id).first()
    if not cat:
        raise HTTPException(status_code=404, detail="Không tìm thấy danh mục.")
    in_use = db.query(Event).filter(Event.category_id == cat.id).count()
    if in_use > 0:
        raise HTTPException(
            status_code=400,
            detail=f"Danh mục đang được sử dụng bởi {in_use} sự kiện, không thể xóa trực tiếp.",
        )

    label = f"{cat.code} — {cat.name}"
    db.delete(cat)
    record_audit_log(db, current_user, action="Xóa danh mục sự kiện", target=label, detail="Đã xóa khỏi CSDL.")
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(
            status_code=409,
            detail="Danh mục này đang được sự kiện tham chiếu, không thể xóa trực tiếp.",
        )
    return MessageResponse(message=f"Đã xóa danh mục '{cat.name}'.")


# ----------------------------------------------------------------------------
# Locations Management (Full CRUD)
# ----------------------------------------------------------------------------
@router.get("/locations", response_model=List[LocationResponse])
def list_locations(
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """Lists all GPS geofence locations along with referencing event counts."""
    _ = current_user
    locs = db.query(Location).order_by(Location.id.asc()).all()
    counts_rows = (
        db.query(Event.location_id, func.count(Event.id))
        .filter(Event.location_id.isnot(None))
        .group_by(Event.location_id)
        .all()
    )
    count_map = {loc_id: int(cnt) for loc_id, cnt in counts_rows}
    return [
        LocationResponse(
            id=l.id,
            name=l.name,
            address=l.address,
            latitude=float(l.latitude),
            longitude=float(l.longitude),
            default_radius=l.default_radius,
            is_active=bool(l.is_active),
            event_count=count_map.get(l.id, 0),
            is_in_use=count_map.get(l.id, 0) > 0,
        )
        for l in locs
    ]


@router.post("/locations", response_model=LocationResponse)
def create_location(
    payload: LocationCreate,
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """Creates a new GPS geofence location."""
    name_clean = (payload.name or "").strip()
    if not name_clean:
        raise HTTPException(status_code=400, detail="Tên địa điểm không được để trống.")
    address_clean = (payload.address or "").strip() or "Học viện Kỹ thuật Mật mã, 141 Chiến Thắng, Hà Nội"

    loc = Location(
        name=name_clean,
        address=address_clean,
        latitude=payload.latitude,
        longitude=payload.longitude,
        default_radius=payload.default_radius,
        is_active=payload.is_active,
    )
    db.add(loc)
    record_audit_log(
        db,
        current_user,
        action="Thêm địa điểm GPS",
        target=loc.name,
        detail=f"({payload.latitude}, {payload.longitude}) | R={payload.default_radius}m",
    )
    db.commit()
    db.refresh(loc)
    ev_cnt = int(db.query(func.count(Event.id)).filter(Event.location_id == loc.id).scalar() or 0)
    return LocationResponse(
        id=loc.id,
        name=loc.name,
        address=loc.address,
        latitude=float(loc.latitude),
        longitude=float(loc.longitude),
        default_radius=loc.default_radius,
        is_active=bool(loc.is_active),
        event_count=ev_cnt,
        is_in_use=ev_cnt > 0,
    )


@router.put("/locations/{loc_id}", response_model=LocationResponse)
def update_location(
    loc_id: int,
    payload: LocationUpdate,
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """Updates an existing GPS location."""
    loc = db.query(Location).filter(Location.id == loc_id).first()
    if not loc:
        raise HTTPException(status_code=404, detail="Không tìm thấy địa điểm.")

    data = payload.model_dump(exclude_unset=True)
    for req_field in ("name", "address", "latitude", "longitude", "default_radius", "is_active"):
        if req_field in data and data[req_field] is None:
            raise HTTPException(
                status_code=400,
                detail=f"Trường '{req_field}' không được phép nhận giá trị rỗng (null).",
            )
    if "name" in data:
        name_clean = (data["name"] or "").strip()
        if not name_clean:
            raise HTTPException(status_code=400, detail="Tên địa điểm không được để trống.")
        data["name"] = name_clean
    if "address" in data:
        address_clean = (data["address"] or "").strip()
        if not address_clean:
            raise HTTPException(status_code=400, detail="Địa chỉ địa điểm không được để trống.")
        data["address"] = address_clean

    for field, val in data.items():
        setattr(loc, field, val)

    record_audit_log(
        db,
        current_user,
        action="Cập nhật địa điểm GPS",
        target=loc.name,
        detail=f"({float(loc.latitude)}, {float(loc.longitude)}) | R={loc.default_radius}m",
    )
    db.commit()
    db.refresh(loc)
    ev_cnt = int(db.query(func.count(Event.id)).filter(Event.location_id == loc.id).scalar() or 0)
    return LocationResponse(
        id=loc.id,
        name=loc.name,
        address=loc.address,
        latitude=float(loc.latitude),
        longitude=float(loc.longitude),
        default_radius=loc.default_radius,
        is_active=bool(loc.is_active),
        event_count=ev_cnt,
        is_in_use=ev_cnt > 0,
    )


@router.delete("/locations/{loc_id}", response_model=MessageResponse)
def delete_location(
    loc_id: int,
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """Deletes a GPS location (sets location_id=NULL on events)."""
    loc = db.query(Location).filter(Location.id == loc_id).first()
    if not loc:
        raise HTTPException(status_code=404, detail="Không tìm thấy địa điểm.")
    name = loc.name
    db.query(Event).filter(Event.location_id == loc.id).update({Event.location_id: None}, synchronize_session=False)
    db.delete(loc)
    record_audit_log(db, current_user, action="Xóa địa điểm GPS", target=name, detail=f"Mã địa điểm: {loc_id}")
    db.commit()
    return MessageResponse(message=f"Đã xóa địa điểm '{name}'.")


# ----------------------------------------------------------------------------
# System Configuration (GET + PUT + Dynamic Student Home Hero Banner)
# ----------------------------------------------------------------------------
@router.get("/system-config", response_model=SystemConfigResponse)
def get_system_config(
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """Retrieves current AI, GPS, and Student Home banner configurations from MySQL."""
    _ = current_user
    cfg = get_runtime_config(db)
    return SystemConfigResponse(
        **{
            **cfg,
            "home_banner_url": cfg["home_banner_url"] or None,
        }
    )


@router.put("/system-config", response_model=MessageResponse)
def put_system_config(
    payload: SystemConfigUpdate,
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """Updates validated runtime AI, GPS, and time-window system configurations (PUT)."""
    now = vn_now()
    for key in _REAL_RUNTIME_CONFIG_KEYS:
        val = getattr(payload, key)
        upsert_system_config_key(db, key, str(val), current_user.id, now)

    record_audit_log(
        db,
        current_user,
        action="Cập nhật cấu hình hệ thống",
        target="Tham số AI Face & GPS",
        detail=(
            f"Ngưỡng Face: {payload.face_threshold_percent}% | "
            f"Bán kính GPS: {payload.default_radius}m | Sai số GPS tối đa: {payload.max_gps_acc}m | "
            f"Cửa sổ Check-in: -{payload.checkin_window_before}/+{payload.checkin_window_after}p | "
            f"Cửa sổ Check-out: -{payload.checkout_window_before}/+{payload.checkout_window_after}p | "
            f"Hạn bù: {payload.makeup_hours_after_end}h | "
            f"Mốc HK1: Tháng {payload.hk1_start_month}–{payload.hk1_end_month}."
        ),
    )
    db.commit()
    invalidate_runtime_config_cache()
    return MessageResponse(message="Đã lưu cấu hình hệ thống thành công.")


def _persist_home_banner_sync(
    actor_id: str,
    new_url: str,
    orig_name: str,
    clean_mode: str,
) -> str:
    db = SessionLocal()
    old_url = ""
    try:
        try:
            actor = db.query(User).filter(User.id == actor_id, User.is_active == True, User.role == "admin").first()  # noqa: E712
            if not actor:
                raise HTTPException(status_code=403, detail="Tài khoản quản trị viên không còn hợp lệ.")
            old_url = get_runtime_config(db).get("home_banner_url") or ""
            now = vn_now()
            upsert_system_config_key(db, "home_banner_url", new_url, actor.id, now)
            upsert_system_config_key(db, "home_banner_mode", clean_mode, actor.id, now)
            mode_label = "Chỉ ảnh bìa" if clean_mode == "image_only" else "Ảnh nền + Chữ nổi"
            record_audit_log(
                db,
                actor,
                action="Cập nhật banner trang chủ",
                target="Banner trang chủ sinh viên",
                detail=f"Tệp: {orig_name} | Chế độ: {mode_label}",
            )
            db.commit()
            invalidate_runtime_config_cache()
        except Exception:
            db.rollback()
            raise

        if old_url and old_url != new_url:
            try:
                safe_delete_event_banner(db, old_url)
            except Exception:
                pass
        return old_url
    finally:
        db.close()


@router.post("/system-config/home-banner")
async def upload_home_banner(
    banner: UploadFile = File(...),
    mode: str = Form("overlay"),
    current_user: User = Depends(require_role(["admin"])),
):
    """Uploads a custom hero banner image for the Student Home page off the asyncio event loop."""
    clean_mode = (mode or "overlay").strip().lower()
    if clean_mode not in ("overlay", "image_only"):
        raise HTTPException(
            status_code=400,
            detail="Chế độ hiển thị banner không hợp lệ (chỉ chấp nhận 'overlay' hoặc 'image_only').",
        )

    new_url, orig_name = await save_uploaded_image(banner, "banners")
    try:
        await run_in_threadpool(_persist_home_banner_sync, current_user.id, new_url, orig_name, clean_mode)
    except Exception:
        delete_uploaded_file(new_url)
        raise

    return {
        "message": "Đã cập nhật ảnh bìa trang chủ sinh viên thành công.",
        "home_banner_url": new_url,
        "home_banner_mode": clean_mode,
    }


@router.patch("/system-config/home-banner")
def update_home_banner_mode(
    payload: HomeBannerModeRequest,
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """Updates the Student Home hero banner display mode (`overlay` | `image_only`) without re-uploading."""
    now = vn_now()
    upsert_system_config_key(db, "home_banner_mode", payload.mode, current_user.id, now)
    mode_label = "Chỉ ảnh bìa" if payload.mode == "image_only" else "Ảnh nền + Chữ nổi"
    record_audit_log(
        db,
        current_user,
        action="Cập nhật chế độ banner trang chủ",
        target="Banner trang chủ sinh viên",
        detail=f"Chế độ hiển thị: {mode_label}",
    )
    db.commit()
    invalidate_runtime_config_cache()

    current_url = get_runtime_config(db).get("home_banner_url") or None
    return {
        "message": "Đã cập nhật chế độ hiển thị banner trang chủ.",
        "home_banner_url": current_url,
        "home_banner_mode": payload.mode,
    }


@router.delete("/system-config/home-banner")
def delete_home_banner(
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """Clears the custom Student Home hero banner, resets mode to `overlay`, and cleans up the old file."""
    old_url = get_runtime_config(db).get("home_banner_url") or ""
    now = vn_now()
    upsert_system_config_key(db, "home_banner_url", "", current_user.id, now)
    upsert_system_config_key(db, "home_banner_mode", "overlay", current_user.id, now)
    record_audit_log(
        db,
        current_user,
        action="Xóa banner trang chủ",
        target="Banner trang chủ sinh viên",
        detail="Đã gỡ ảnh bìa tùy chỉnh | Khôi phục giao diện mặc định.",
    )
    db.commit()
    invalidate_runtime_config_cache()

    if old_url:
        safe_delete_event_banner(db, old_url)

    return {
        "message": "Đã gỡ ảnh bìa trang chủ và khôi phục giao diện mặc định.",
        "home_banner_url": None,
        "home_banner_mode": "overlay",
    }
