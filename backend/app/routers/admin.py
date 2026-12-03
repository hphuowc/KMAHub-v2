"""
KMA Hub — Admin Management API Router
(Users CRUD, 1:1 Student Face Photos Management, Event Supervision, Categories, Locations, Audit Logs, System Config)
File: backend/app/routers/admin.py
"""

import csv
import io
import os
import re
import secrets
import tempfile
import zipfile
from typing import List, Optional
from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, Response, UploadFile
from fastapi.responses import StreamingResponse
from sqlalchemy import and_, extract, func, or_
from sqlalchemy.exc import DataError, IntegrityError
from sqlalchemy.orm import Session, joinedload
from starlette.concurrency import run_in_threadpool

from ..core.database import get_db
from ..core.dependencies import require_role
from ..core.security import get_password_hash
from ..core.time_utils import vn_now
from ..models.models import (
    User,
    StudentFaceProfile,
    Event,
    EventRegistration,
    Category,
    Location,
    Attendance,
    MakeupRequest,
    MakeupEvidence,
    SystemConfig,
    AuditLog,
    LoginHistory,
    Notification,
)
from ..schemas.schemas import (
    UserCreate,
    UserUpdate,
    UserResponse,
    StudentFaceProfileResponse,
    BulkFaceItemResult,
    BulkFaceUploadResponse,
    CreatedCredentialItem,
    BulkUserItemResult,
    BulkUserImportResponse,
    CategoryCreate,
    CategoryUpdate,
    CategoryResponse,
    LocationCreate,
    LocationUpdate,
    LocationResponse,
    EventResponse,
    EventModerationRequest,
    SystemConfigSchema,
    SystemConfigResponse,
    HomeBannerModeRequest,
    AuditLogResponse,
    LoginHistoryResponse,
    MessageResponse,
    BulkActionResponse,
    BulkActionSkippedItem,
    AdminUsersBulkActionRequest,
    AdminEventsBulkActionRequest,
    AdminFacesBulkDeleteRequest,
)
from ..services.event_helpers import (
    serialize_event,
    serialize_events_batch,
    serialize_user,
    perform_event_deletion,
    sync_event_seats,
    safe_delete_event_banner,
    compute_effective_status,
)
from ..services.system_config_service import (
    apply_audit_action_group_filter,
    escape_like,
    get_runtime_config,
    record_audit_log,
)
from ..services.uploads import (
    save_uploaded_image,
    save_image_bytes,
    delete_uploaded_file,
    MAX_IMAGE_BYTES,
)
from ..services.face_ai import (
    extract_embedding_from_image_hook,
    get_ai_engine_status,
    invalidate_embedding_cache,
)

_MAX_BULK_IMPORT_BYTES = 10 * 1024 * 1024  # 10 MB for Excel/CSV
_MAX_BULK_IMPORT_ROWS = 2000
_MAX_BULK_IMPORT_ITER_ROWS = 5000
_MAX_XLSX_ENTRIES = 50
_MAX_XLSX_UNCOMPRESSED_BYTES = 25 * 1024 * 1024
_MAX_XLSX_COMPRESSION_RATIO = 50
_MAX_BULK_ZIP_BYTES = 500 * 1024 * 1024  # 500 MB for ZIP of face photos
_MAX_BULK_ZIP_UNCOMPRESSED_BYTES = 1024 * 1024 * 1024  # 1 GB uncompressed safety guard
_MAX_BULK_FACE_FILES = 2000
_COHORT_PREFIX_RE = re.compile(r"^[A-Z]{2}\d{2}")


def _resolve_default_password(role: str, student_code: Optional[str], username: str) -> str:
    """SEC-01: students -> student_code (bulk provisioning); admin/btc -> server random one-time password."""
    if role == "student":
        candidate = (student_code or username or "").strip().upper()
        if len(candidate) < 6:
            raise HTTPException(
                status_code=400,
                detail="Mã sinh viên (mật khẩu mặc định) phải có tối thiểu 6 ký tự.",
            )
        return candidate
    return secrets.token_urlsafe(9)

router = APIRouter(prefix="/admin", tags=["Quản trị viên (Admin)"])


# ----------------------------------------------------------------------------
# Admin Dashboard
# ----------------------------------------------------------------------------
@router.get("/dashboard")
def get_admin_dashboard(
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """Returns real-time school-wide statistics and recent audit logs from MySQL."""
    _ = current_user
    total_users = db.query(User).count()
    locked_users = db.query(User).filter(User.is_active == False).count()  # noqa: E712
    total_students = db.query(User).filter(User.role == "student").count()
    total_btc = db.query(User).filter(User.role == "btc").count()
    total_events = db.query(Event).count()
    locked_events = db.query(Event).filter(Event.moderation_status == "locked").count()
    total_categories = db.query(Category).count()
    total_locations = db.query(Location).count()
    total_audit_logs = db.query(AuditLog).count()
    total_face_profiles = db.query(StudentFaceProfile).count()
    recent_logs = db.query(AuditLog).order_by(AuditLog.created_at.desc()).limit(6).all()

    return {
        "total_users": total_users,
        "locked_users": locked_users,
        "total_students": total_students,
        "total_btc": total_btc,
        "total_events": total_events,
        "locked_events": locked_events,
        "total_categories": total_categories,
        "total_locations": total_locations,
        "total_audit_logs": total_audit_logs,
        "total_face_profiles": total_face_profiles,
        "recent_logs": [
            AuditLogResponse.model_validate(l).model_dump() for l in recent_logs
        ],
    }


# ----------------------------------------------------------------------------
# Users Management
# ----------------------------------------------------------------------------
@router.get("/users", response_model=List[UserResponse])
def list_users(
    role: Optional[str] = Query(None),
    search: Optional[str] = Query(None),
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """Lists accounts with filters by role and search keyword."""
    _ = current_user
    query = db.query(User).options(joinedload(User.face_profile))
    if role and role != "all":
        query = query.filter(User.role == role)
    if search and search.strip():
        s = f"%{escape_like(search.strip())}%"
        query = query.filter(
            (User.username.ilike(s, escape="\\"))
            | (User.full_name.ilike(s, escape="\\"))
            | (User.email.ilike(s, escape="\\"))
            | (User.student_code.ilike(s, escape="\\"))
        )
    users = query.order_by(User.created_at.desc()).all()
    return [serialize_user(u) for u in users]


@router.post("/users", response_model=UserResponse)
def create_user(
    payload: UserCreate,
    response: Response,
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """Creates a new user account in MySQL."""
    username_lower = (payload.username or "").strip().lower()
    email_lower = (payload.email or "").strip().lower()
    full_name_clean = (payload.full_name or "").strip()
    student_code_upper = payload.student_code.strip().upper() if payload.student_code and payload.student_code.strip() else None

    if not username_lower or not full_name_clean or not email_lower:
        raise HTTPException(
            status_code=400,
            detail="Tên đăng nhập, Họ và tên và Email không được để trống.",
        )

    if payload.role not in ("student", "btc", "admin"):
        raise HTTPException(status_code=400, detail="Vai trò không hợp lệ.")

    dup_filters = (User.username == username_lower) | (User.email == email_lower)
    if student_code_upper:
        dup_filters = dup_filters | (User.student_code == student_code_upper)

    if db.query(User).filter(dup_filters).first():
        raise HTTPException(status_code=409, detail="Tên đăng nhập, Mã sinh viên hoặc Email đã tồn tại.")

    generated_staff_pw: Optional[str] = None
    if payload.password is not None:
        effective_password = payload.password
    else:
        effective_password = _resolve_default_password(payload.role, student_code_upper, username_lower)
        if payload.role in ("admin", "btc"):
            generated_staff_pw = effective_password

    user = User(
        username=username_lower,
        email=email_lower,
        password_hash=get_password_hash(effective_password),
        role=payload.role,
        full_name=full_name_clean,
        phone=payload.phone,
        student_code=student_code_upper,
        class_name=payload.class_name,
        cohort=payload.cohort,
        faculty=payload.faculty,
        birth_date=payload.birth_date,
        unit_code=payload.unit_code,
        management_scope=payload.management_scope,
        is_active=payload.is_active,
        token_version=1,
        # R2-DEC-02: Require password change on first login
        must_change_password=True,
    )
    db.add(user)
    record_audit_log(
        db,
        current_user,
        action="Cấp tài khoản mới",
        target=f"{student_code_upper or username_lower} ({user.full_name})",
        detail=f"Email: {email_lower} | Vai trò: {user.role}",
    )
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(
            status_code=409,
            detail="Tên đăng nhập, Mã sinh viên hoặc Email đã tồn tại.",
        )
    db.refresh(user)
    res = serialize_user(user)
    if generated_staff_pw is not None:
        res.temp_password = generated_staff_pw
        response.headers["Cache-Control"] = "no-store"
    return res


def _normalize_bulk_role(raw_role: Optional[str]) -> str:
    cleaned = (raw_role or "").strip().lower()
    if cleaned in ("", "student", "sv", "sinh vien", "sinh viên"):
        return "student"
    if cleaned in ("btc", "ban to chuc", "ban tổ chức"):
        return "btc"
    if cleaned in ("admin", "quan tri vien", "quản trị viên"):
        return "admin"
    return ""


def _parse_user_rows_from_file(filename: str, raw_bytes: bytes) -> List[tuple]:
    """Parses user rows from Excel (.xlsx) or CSV (.csv) into tuples of (row_num, code, name, class_name, faculty, role)."""
    ext = os.path.splitext((filename or "").lower())[1]
    rows: List[tuple] = []

    if ext == ".xlsx":
        try:
            with zipfile.ZipFile(io.BytesIO(raw_bytes), "r") as zf:
                infos = zf.infolist()
                if len(infos) > _MAX_XLSX_ENTRIES:
                    raise HTTPException(status_code=400, detail="Tệp Excel .xlsx có cấu trúc bất thường (quá nhiều mục nén).")
                total_uncompressed = 0
                for info in infos:
                    total_uncompressed += max(0, int(info.file_size or 0))
                    if info.compress_size and info.file_size and (info.file_size / info.compress_size) > _MAX_XLSX_COMPRESSION_RATIO:
                        raise HTTPException(status_code=413, detail="Tệp Excel .xlsx có tỷ lệ nén bất thường (bị từ chối để bảo vệ máy chủ).")
                if total_uncompressed > _MAX_XLSX_UNCOMPRESSED_BYTES:
                    raise HTTPException(status_code=413, detail="Tổng dung lượng giải nén tệp .xlsx vượt quá giới hạn 25MB.")
        except HTTPException:
            raise
        except zipfile.BadZipFile as exc:
            raise HTTPException(status_code=400, detail="Tệp .xlsx không đúng định dạng hoặc bị hỏng.") from exc

        try:
            from openpyxl import load_workbook
        except ImportError as exc:
            raise HTTPException(
                status_code=500,
                detail="Máy chủ chưa cài thư viện openpyxl để đọc file Excel .xlsx.",
            ) from exc
        wb = None
        try:
            wb = load_workbook(io.BytesIO(raw_bytes), read_only=True, data_only=True)
            ws = wb.active
            for idx, row_vals in enumerate(ws.iter_rows(values_only=True), start=1):
                if idx > _MAX_BULK_IMPORT_ITER_ROWS:
                    raise HTTPException(
                        status_code=400,
                        detail=f"Tệp Excel vượt quá giới hạn tối đa {_MAX_BULK_IMPORT_ITER_ROWS} dòng dữ liệu.",
                    )
                if idx == 1:
                    continue  # skip header row
                cells = [("" if v is None else str(v).strip()) for v in row_vals]
                if not any(cells):
                    continue
                if len(rows) >= _MAX_BULK_IMPORT_ROWS:
                    raise HTTPException(
                        status_code=400,
                        detail=f"File vượt quá giới hạn tối đa {_MAX_BULK_IMPORT_ROWS} dòng mỗi lần nhập.",
                    )
                code = cells[0] if len(cells) > 0 else ""
                name = cells[1] if len(cells) > 1 else ""
                cls_name = cells[2] if len(cells) > 2 else ""
                faculty = cells[3] if len(cells) > 3 else ""
                role_raw = cells[4] if len(cells) > 4 else ""
                rows.append((idx, code, name, cls_name, faculty, role_raw))
        except HTTPException:
            raise
        except Exception as exc:
            raise HTTPException(
                status_code=400,
                detail="Không thể đọc tệp Excel .xlsx. Vui lòng kiểm tra lại định dạng tệp.",
            ) from exc
        finally:
            if wb is not None:
                wb.close()
    elif ext == ".csv":
        try:
            text_data = raw_bytes.decode("utf-8-sig")
        except UnicodeDecodeError:
            try:
                text_data = raw_bytes.decode("cp1258", errors="replace")
            except Exception:
                text_data = raw_bytes.decode("latin-1", errors="replace")
        reader = csv.reader(io.StringIO(text_data))
        for idx, cols in enumerate(reader, start=1):
            if idx == 1:
                continue
            cleaned = [c.strip() for c in cols]
            if not any(cleaned):
                continue
            if len(rows) >= _MAX_BULK_IMPORT_ROWS:
                raise HTTPException(
                    status_code=400,
                    detail=f"File vượt quá giới hạn tối đa {_MAX_BULK_IMPORT_ROWS} dòng mỗi lần nhập.",
                )
            code = cleaned[0] if len(cleaned) > 0 else ""
            name = cleaned[1] if len(cleaned) > 1 else ""
            cls_name = cleaned[2] if len(cleaned) > 2 else ""
            faculty = cleaned[3] if len(cleaned) > 3 else ""
            role_raw = cleaned[4] if len(cleaned) > 4 else ""
            rows.append((idx, code, name, cls_name, faculty, role_raw))
    else:
        raise HTTPException(
            status_code=400,
            detail="Chỉ hỗ trợ file Excel (.xlsx) hoặc CSV (.csv). Nếu đang dùng .xls cũ, hãy lưu lại thành .xlsx trong Excel.",
        )

    return rows


@router.get("/users/import-template")
def download_users_excel_template(
    current_user: User = Depends(require_role(["admin"])),
):
    """Generates and returns a formatted Excel (.xlsx) template for bulk account creation."""
    _ = current_user
    try:
        from openpyxl import Workbook
        from openpyxl.styles import Font, PatternFill, Alignment
    except ImportError as exc:
        raise HTTPException(status_code=500, detail="Máy chủ chưa cài thư viện openpyxl.") from exc

    wb = Workbook()
    ws = wb.active
    ws.title = "DanhSachTaiKhoan"

    headers = ["MSSV / Tên đăng nhập", "Họ và tên", "Lớp niên chế", "Khoa / Đơn vị", "Vai trò (tùy chọn)"]
    ws.append(headers)

    header_fill = PatternFill(start_color="9B1B1E", end_color="9B1B1E", fill_type="solid")
    header_font = Font(bold=True, color="FFFFFF", size=11)
    for col_idx in range(1, len(headers) + 1):
        cell = ws.cell(row=1, column=col_idx)
        cell.fill = header_fill
        cell.font = header_font
        cell.alignment = Alignment(horizontal="center", vertical="center")

    sample_rows = [
        ["AT200101", "Trần Minh Quân", "AT20A", "An toàn thông tin", "student"],
        ["CT070215", "Lê Thị Thu Hà", "CT7B", "Công nghệ thông tin", "student"],
        ["clb_robot_kma", "CLB Robotics KMA", "", "Khoa Điện tử viễn thông", "btc"],
    ]
    for r in sample_rows:
        ws.append(r)

    widths = [24, 28, 16, 28, 22]
    for col_idx, w in enumerate(widths, start=1):
        col_letter = chr(64 + col_idx)
        ws.column_dimensions[col_letter].width = w

    ws_guide = wb.create_sheet(title="HuongDan")
    guide_lines = [
        ["HƯỚNG DẪN NHẬP TÀI KHOẢN HÀNG LOẠT — KMA HUB"],
        ["1. Điền danh sách vào sheet 'DanhSachTaiKhoan', giữ nguyên dòng tiêu đề số 1."],
        ["2. Cột A (Bắt buộc): MSSV (VD: AT200101) hoặc tên đăng nhập cho BTC/Admin."],
        ["3. Cột B (Bắt buộc): Họ và tên sinh viên hoặc tên đơn vị BTC."],
        ["4. Cột C (Tùy chọn): Lớp niên chế (VD: AT20A, CT7B)."],
        ["5. Cột D (Tùy chọn): Khoa / Đơn vị công tác (mặc định: An toàn thông tin)."],
        ["6. Cột E (Tùy chọn): Vai trò ('student' hoặc 'btc'; để trống mặc định là 'student'; không hỗ trợ tạo 'admin' hàng loạt)."],
        ["7. Hệ thống tự tạo email <ma>@actvn.edu.vn (nếu chưa phải email) và sinh mật khẩu tạm ngẫu nhiên (bắt buộc đổi khi đăng nhập lần đầu)."],
    ]
    for row in guide_lines:
        ws_guide.append(row)
    ws_guide.column_dimensions["A"].width = 92

    buf = io.BytesIO()
    wb.save(buf)
    buf.seek(0)
    return StreamingResponse(
        buf,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": 'attachment; filename="mau_nhap_tai_khoan_kma.xlsx"'},
    )


def _hash_passwords_batch(passwords: List[str]) -> List[str]:
    return [get_password_hash(pwd) for pwd in passwords]


@router.post("/users/import", response_model=BulkUserImportResponse)
async def bulk_import_users(
    response: Response,
    file: UploadFile = File(...),
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """
    Fast bulk account creation from Excel (.xlsx) or CSV (.csv) file (SEC-H05):
    - Disallows creating 'admin' accounts via bulk import.
    - Generates cryptographically random temporary passwords per account and returns
      `created_credentials` for secure distribution (`must_change_password=True`).
    - Preloads existing usernames/emails/student_codes in O(1) sets, validates field lengths,
      and offloads Excel parsing + bcrypt hashing to threadpool.
    """
    try:
        raw_bytes = await file.read(_MAX_BULK_IMPORT_BYTES + 1)
    finally:
        await file.close()

    if not raw_bytes:
        raise HTTPException(status_code=400, detail="Tệp tải lên bị trống.")
    if len(raw_bytes) > _MAX_BULK_IMPORT_BYTES:
        raise HTTPException(status_code=413, detail="Dung lượng file Excel/CSV vượt quá giới hạn 10MB.")

    parsed_rows = await run_in_threadpool(_parse_user_rows_from_file, file.filename or "upload.xlsx", raw_bytes)
    if not parsed_rows:
        raise HTTPException(status_code=400, detail="Không tìm thấy dòng dữ liệu nào hợp lệ trong file.")

    # Preload existing uniqueness sets for O(1) duplicate detection
    existing_rows = db.query(User.username, User.email, User.student_code).all()
    seen_usernames = {(r[0] or "").lower() for r in existing_rows if r[0]}
    seen_emails = {(r[1] or "").lower() for r in existing_rows if r[1]}
    seen_codes = {(r[2] or "").upper() for r in existing_rows if r[2]}

    items: List[BulkUserItemResult] = []
    pending_specs: List[dict] = []
    created_credentials: List[CreatedCredentialItem] = []
    created_count = 0
    skipped_count = 0
    error_count = 0

    for row_num, raw_code, raw_name, raw_class, raw_faculty, raw_role in parsed_rows:
        stripped_code = re.sub(r"\s+", "", raw_code.strip())
        if "@" in stripped_code:
            email_lower = stripped_code.lower()
            clean_id = email_lower.split("@", 1)[0]
        else:
            clean_id = stripped_code
            email_lower = f"{clean_id.lower()}@actvn.edu.vn" if clean_id else ""

        name_val = raw_name.strip()
        cls_val = raw_class.strip() or None
        role_val = _normalize_bulk_role(raw_role)

        if not clean_id or not name_val:
            error_count += 1
            items.append(
                BulkUserItemResult(
                    row_number=row_num,
                    student_code=clean_id or "(trống)",
                    full_name=name_val or "(trống)",
                    email="",
                    role=role_val or "student",
                    status="error",
                    message="Thiếu MSSV/Tên đăng nhập hoặc Họ và tên.",
                )
            )
            continue

        if not role_val:
            error_count += 1
            items.append(
                BulkUserItemResult(
                    row_number=row_num,
                    student_code=clean_id.upper(),
                    full_name=name_val,
                    email=email_lower,
                    role=raw_role,
                    status="error",
                    message=f"Vai trò '{raw_role}' không hợp lệ (chỉ nhận student hoặc btc).",
                )
            )
            continue

        if role_val == "admin":
            error_count += 1
            items.append(
                BulkUserItemResult(
                    row_number=row_num,
                    student_code=clean_id.upper(),
                    full_name=name_val,
                    email=email_lower,
                    role="admin",
                    status="error",
                    message="Không cho phép tạo tài khoản Quản trị viên qua nhập hàng loạt.",
                )
            )
            continue

        username_lower = clean_id.lower()
        student_code_upper = clean_id.upper() if role_val == "student" else None
        display_code = student_code_upper or username_lower
        faculty_val = raw_faculty.strip() or ("An toàn thông tin" if role_val == "student" else None)

        # Validate column lengths before DB insert to avoid DataError
        if (
            len(username_lower) > 50
            or len(email_lower) > 100
            or len(name_val) > 100
            or (student_code_upper and len(student_code_upper) > 20)
            or (cls_val and len(cls_val) > 30)
            or (faculty_val and len(faculty_val) > 100)
        ):
            error_count += 1
            items.append(
                BulkUserItemResult(
                    row_number=row_num,
                    student_code=display_code[:20],
                    full_name=name_val[:100],
                    email=email_lower[:100],
                    role=role_val,
                    status="error",
                    message="Dữ liệu vượt quá độ dài tối đa cho phép (username<=50, MSSV<=20, tên/email/khoa<=100, lớp<=30).",
                )
            )
            continue

        if (
            username_lower in seen_usernames
            or email_lower in seen_emails
            or (student_code_upper and student_code_upper in seen_codes)
        ):
            skipped_count += 1
            items.append(
                BulkUserItemResult(
                    row_number=row_num,
                    student_code=display_code,
                    full_name=name_val,
                    email=email_lower,
                    role=role_val,
                    status="skipped_duplicate",
                    message="Tài khoản / MSSV / Email đã tồn tại (đã bỏ qua).",
                )
            )
            continue

        temp_pwd = secrets.token_urlsafe(9)
        cohort_val = (
            student_code_upper[:4]
            if (student_code_upper and _COHORT_PREFIX_RE.match(student_code_upper))
            else None
        )

        seen_usernames.add(username_lower)
        seen_emails.add(email_lower)
        if student_code_upper:
            seen_codes.add(student_code_upper)

        item_idx = len(items)
        items.append(
            BulkUserItemResult(
                row_number=row_num,
                student_code=display_code,
                full_name=name_val,
                email=email_lower,
                role=role_val,
                status="created",
                message="Tạo mới thành công (đã cấp mật khẩu tạm ngẫu nhiên; bắt buộc đổi khi đăng nhập lần đầu).",
            )
        )
        pending_specs.append(
            {
                "item_idx": item_idx,
                "username": username_lower,
                "email": email_lower,
                "temp_pwd": temp_pwd,
                "role": role_val,
                "full_name": name_val,
                "student_code": student_code_upper,
                "class_name": cls_val,
                "cohort": cohort_val,
                "faculty": faculty_val,
            }
        )

    if pending_specs:
        hashes = await run_in_threadpool(
            _hash_passwords_batch,
            [spec["temp_pwd"] for spec in pending_specs],
        )
        for spec, pwd_hash in zip(pending_specs, hashes):
            new_u = User(
                username=spec["username"],
                email=spec["email"],
                password_hash=pwd_hash,
                role=spec["role"],
                full_name=spec["full_name"],
                student_code=spec["student_code"],
                class_name=spec["class_name"],
                cohort=spec["cohort"],
                faculty=spec["faculty"],
                is_active=True,
                token_version=1,
                must_change_password=True,
            )
            try:
                with db.begin_nested():
                    db.add(new_u)
                    db.flush()
                created_count += 1
                created_credentials.append(
                    CreatedCredentialItem(
                        username=spec["username"],
                        full_name=spec["full_name"],
                        role=spec["role"],
                        temp_password=spec["temp_pwd"],
                    )
                )
            except IntegrityError:
                skipped_count += 1
                items[spec["item_idx"]].status = "skipped_duplicate"
                items[spec["item_idx"]].message = "Tài khoản / MSSV / Email bị trùng khi lưu vào CSDL (đã bỏ qua)."
            except DataError:
                error_count += 1
                items[spec["item_idx"]].status = "error"
                items[spec["item_idx"]].message = "Dữ liệu không tương thích định dạng CSDL."

    if created_count > 0:
        record_audit_log(
            db,
            current_user,
            action="Nhập tài khoản hàng loạt (Excel/CSV)",
            target=file.filename or "bulk_users",
            detail=f"Tạo mới: {created_count} | Trùng bỏ qua: {skipped_count} | Lỗi: {error_count} (Tổng {len(parsed_rows)} dòng).",
        )
        db.commit()
    else:
        db.rollback()

    response.headers["Cache-Control"] = "no-store"
    return BulkUserImportResponse(
        total_rows=len(parsed_rows),
        created_count=created_count,
        skipped_count=skipped_count,
        error_count=error_count,
        items=items[:200],
        created_credentials=created_credentials,
    )


@router.post("/users/bulk-action", response_model=BulkActionResponse)
def bulk_action_users(
    payload: AdminUsersBulkActionRequest,
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """Performs bulk delete / lock / unlock on user accounts (sorted FOR UPDATE, max 500 IDs)."""
    unique_ids = sorted(set(payload.user_ids))
    active_admin_ids: set[str] = set()
    if payload.action in ("delete", "lock"):
        # INFO-01 & LOW-03: Lock target users and all active admins in a single sorted order
        locked_users = (
            db.query(User)
            .filter(
                or_(
                    User.id.in_(unique_ids),
                    and_(User.role == "admin", User.is_active == True),  # noqa: E712
                )
            )
            .order_by(User.id)
            .with_for_update()
            .all()
        )
        active_admin_ids = {
            u.id for u in locked_users if u.role == "admin" and bool(u.is_active)
        }
        users_map = {u.id: u for u in locked_users if u.id in unique_ids}
    else:
        locked_users = (
            db.query(User)
            .filter(User.id.in_(unique_ids))
            .order_by(User.id)
            .with_for_update()
            .all()
        )
        users_map = {u.id: u for u in locked_users}

    fp_map: dict[str, StudentFaceProfile] = {}
    if payload.action == "delete" and unique_ids:
        fp_map = {
            fp.user_id: fp
            for fp in db.query(StudentFaceProfile)
            .filter(StudentFaceProfile.user_id.in_(unique_ids))
            .all()
        }

    succeeded_ids: List[str] = []
    skipped: List[BulkActionSkippedItem] = []
    affected_event_ids: set[str] = set()
    files_to_cleanup: List[str] = []
    cache_invalidate_ids: List[str] = []

    for uid in unique_ids:
        if uid == current_user.id:
            skipped.append(
                BulkActionSkippedItem(
                    id=uid,
                    label=current_user.student_code or current_user.username,
                    reason="Không thể tự thao tác trên tài khoản đang đăng nhập.",
                )
            )
            continue

        user = users_map.get(uid)
        if not user:
            skipped.append(
                BulkActionSkippedItem(
                    id=uid,
                    label=str(uid),
                    reason="Không tìm thấy tài khoản người dùng.",
                )
            )
            continue

        label = f"{user.student_code or user.username} ({user.full_name})"

        if payload.action == "delete":
            if user.role == "admin" and user.id in active_admin_ids and len(active_admin_ids) <= 1:
                skipped.append(
                    BulkActionSkippedItem(
                        id=user.id,
                        label=label,
                        reason="Không thể khóa/xóa/hạ quyền Quản trị viên hoạt động cuối cùng của hệ thống.",
                    )
                )
                continue

            owns_event = (
                db.query(Event.id).filter(Event.organizer_id == user.id).first() is not None
            )
            if owns_event:
                skipped.append(
                    BulkActionSkippedItem(
                        id=user.id,
                        label=label,
                        reason="Tài khoản này đang quản lý sự kiện, không thể xóa trực tiếp. Hãy khóa tài khoản hoặc gỡ sự kiện liên quan trước.",
                    )
                )
                continue

            for (ev_id,) in (
                db.query(EventRegistration.event_id)
                .filter(
                    EventRegistration.user_id == user.id,
                    EventRegistration.status == "registered",
                )
                .distinct()
                .all()
            ):
                affected_event_ids.add(ev_id)

            fp = fp_map.get(user.id)
            if fp and fp.image_url:
                files_to_cleanup.append(fp.image_url)
            for att_url, f2_url in (
                db.query(Attendance.captured_image_url, Attendance.frame2_image_url)
                .filter(Attendance.user_id == user.id)
                .all()
            ):
                if att_url:
                    files_to_cleanup.append(att_url)
                if f2_url:
                    files_to_cleanup.append(f2_url)
            for (evd_url,) in (
                db.query(MakeupEvidence.image_url)
                .join(MakeupRequest, MakeupEvidence.makeup_request_id == MakeupRequest.id)
                .filter(MakeupRequest.user_id == user.id)
                .all()
            ):
                files_to_cleanup.append(evd_url)

            db.query(Attendance).filter(Attendance.reviewer_id == user.id).update(
                {Attendance.reviewer_id: None}, synchronize_session=False
            )
            db.query(MakeupRequest).filter(MakeupRequest.reviewer_id == user.id).update(
                {MakeupRequest.reviewer_id: None}, synchronize_session=False
            )
            db.query(StudentFaceProfile).filter(StudentFaceProfile.updated_by == user.id).update(
                {StudentFaceProfile.updated_by: None}, synchronize_session=False
            )

            db.delete(user)
            active_admin_ids.discard(user.id)
            cache_invalidate_ids.append(user.id)
            succeeded_ids.append(user.id)
        elif payload.action == "lock":
            if not user.is_active:
                skipped.append(
                    BulkActionSkippedItem(
                        id=user.id,
                        label=label,
                        reason="Tài khoản đã ở trạng thái bị khóa trước đó.",
                    )
                )
                continue
            if user.role == "admin" and user.id in active_admin_ids and len(active_admin_ids) <= 1:
                skipped.append(
                    BulkActionSkippedItem(
                        id=user.id,
                        label=label,
                        reason="Không thể khóa/xóa/hạ quyền Quản trị viên hoạt động cuối cùng của hệ thống.",
                    )
                )
                continue
            user.is_active = False
            user.token_version = int(user.token_version or 1) + 1
            active_admin_ids.discard(user.id)
            succeeded_ids.append(user.id)
        elif payload.action == "unlock":
            if user.is_active:
                skipped.append(
                    BulkActionSkippedItem(
                        id=user.id,
                        label=label,
                        reason="Tài khoản đang ở trạng thái hoạt động.",
                    )
                )
                continue
            user.is_active = True
            succeeded_ids.append(user.id)

    action_meta = {
        "delete": ("Xóa tài khoản hàng loạt", "xóa"),
        "lock": ("Khóa tài khoản hàng loạt", "khóa"),
        "unlock": ("Mở khóa tài khoản hàng loạt", "mở khóa"),
    }
    audit_action, verb = action_meta[payload.action]

    if succeeded_ids:
        if payload.action == "delete" and affected_event_ids:
            db.flush()
            for ev in db.query(Event).filter(Event.id.in_(list(affected_event_ids))).all():
                sync_event_seats(db, ev)
        record_audit_log(
            db,
            current_user,
            action=audit_action,
            target=f"{len(succeeded_ids)} tài khoản",
            detail=f"Thành công: {len(succeeded_ids)} | Bỏ qua: {len(skipped)}",
        )
    db.commit()

    if payload.action == "delete":
        for uid in cache_invalidate_ids:
            invalidate_embedding_cache(uid)
        for url in files_to_cleanup:
            delete_uploaded_file(url)

    return BulkActionResponse(
        message=f"Đã {verb} {len(succeeded_ids)} tài khoản"
        + (f" (bỏ qua {len(skipped)} tài khoản)." if skipped else "."),
        succeeded_count=len(succeeded_ids),
        skipped_count=len(skipped),
        succeeded_ids=succeeded_ids,
        skipped=skipped,
    )


@router.put("/users/{user_id}", response_model=UserResponse)
def update_user(
    user_id: str,
    payload: UserUpdate,
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """Updates an existing user account."""
    user = db.query(User).filter(User.id == user_id).first()
    if not user:
        raise HTTPException(status_code=404, detail="Không tìm thấy người dùng.")

    update_data = payload.model_dump(exclude_unset=True)
    for non_null_field in ("is_active", "role", "full_name", "email"):
        if non_null_field in update_data and update_data[non_null_field] is None:
            raise HTTPException(
                status_code=400,
                detail=f"Trường '{non_null_field}' không được phép để trống (null).",
            )
    new_password = update_data.pop("password", None)
    if "role" in update_data and update_data["role"] not in ("student", "btc", "admin"):
        raise HTTPException(status_code=400, detail="Vai trò không hợp lệ.")

    # LOGIC-04: Block Admin from locking or demoting themselves
    if user.id == current_user.id:
        if update_data.get("is_active") is False:
            raise HTTPException(status_code=400, detail="Không thể tự khóa tài khoản đang đăng nhập.")
        if "role" in update_data and update_data["role"] != "admin":
            raise HTTPException(status_code=400, detail="Không thể tự hạ quyền quản trị của chính mình.")

    # INFO-01: Prevent locking or demoting the last remaining active admin under concurrency
    will_lose_active_admin = (
        user.role == "admin"
        and bool(user.is_active)
        and (
            update_data.get("is_active") is False
            or ("role" in update_data and update_data["role"] != "admin")
        )
    )
    if will_lose_active_admin:
        active_admin_ids = [
            r[0]
            for r in db.query(User.id)
            .filter(User.role == "admin", User.is_active == True)  # noqa: E712
            .order_by(User.id)
            .with_for_update()
            .all()
        ]
        remaining_active_admins = sum(1 for aid in active_admin_ids if aid != user.id)
        if remaining_active_admins < 1:
            raise HTTPException(
                status_code=400,
                detail="Không thể khóa/xóa/hạ quyền Quản trị viên hoạt động cuối cùng của hệ thống.",
            )

    if "full_name" in update_data:
        cleaned_name = (update_data["full_name"] or "").strip()
        if not cleaned_name:
            raise HTTPException(status_code=400, detail="Họ và tên không được để trống.")
        update_data["full_name"] = cleaned_name

    # LOGIC-04 & LOGIC-05: Reject empty email & pre-check duplicate email/student_code cleanly
    if "email" in update_data:
        cleaned_email = (update_data["email"] or "").strip().lower()
        if not cleaned_email:
            raise HTTPException(status_code=400, detail="Email không được để trống.")
        dup_email = db.query(User).filter(User.email == cleaned_email, User.id != user.id).first()
        if dup_email:
            raise HTTPException(status_code=409, detail="Email học viện này đã được sử dụng bởi tài khoản khác.")
        update_data["email"] = cleaned_email

    if "student_code" in update_data:
        raw_sc = update_data["student_code"]
        cleaned_sc = raw_sc.strip().upper() if raw_sc and raw_sc.strip() else None
        if cleaned_sc:
            dup_sc = db.query(User).filter(User.student_code == cleaned_sc, User.id != user.id).first()
            if dup_sc:
                raise HTTPException(status_code=409, detail="Mã sinh viên này đã thuộc về tài khoản khác.")
        update_data["student_code"] = cleaned_sc

    revoke_sessions = False
    removed_face_url: Optional[str] = None
    if new_password:
        user.password_hash = get_password_hash(new_password)
        user.must_change_password = True
        revoke_sessions = True
    if update_data.get("is_active") is False and user.is_active:
        revoke_sessions = True
    if "role" in update_data and update_data["role"] != user.role:
        revoke_sessions = True
        if update_data["role"] != "student":
            if "student_code" not in update_data:
                update_data["student_code"] = None
            # Cleanly remove student face profile when promoting/changing student -> btc/admin
            fp = db.query(StudentFaceProfile).filter(StudentFaceProfile.user_id == user.id).first()
            if fp:
                removed_face_url = fp.image_url
                db.delete(fp)
            user.face_encoding = None
            user.face_registered_at = None
            if removed_face_url and user.avatar_url == removed_face_url:
                user.avatar_url = None
        elif update_data["role"] == "student" and not user.student_code and "student_code" not in update_data:
            candidate_sc = user.username.upper()
            if not db.query(User).filter(User.student_code == candidate_sc, User.id != user.id).first():
                update_data["student_code"] = candidate_sc

    for field, val in update_data.items():
        setattr(user, field, val)

    # SEC-05: Increment token_version to invalidate existing tokens immediately
    if revoke_sessions:
        user.token_version = int(user.token_version or 1) + 1

    action_label = "Đặt lại mật khẩu" if new_password and not update_data else (
        ("Mở khóa tài khoản" if update_data.get("is_active") else "Khóa tài khoản")
        if "is_active" in update_data and len(update_data) == 1
        else "Cập nhật tài khoản"
    )
    record_audit_log(
        db,
        current_user,
        action=action_label,
        target=f"{user.student_code or user.username} ({user.full_name})",
        detail=f"Vai trò: {user.role} | Trạng thái: {'Hoạt động' if user.is_active else 'Đã khóa'}",
    )
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(
            status_code=409,
            detail="Dữ liệu cập nhật bị trùng lặp (Email hoặc Mã sinh viên đã tồn tại).",
        )
    db.refresh(user)
    if removed_face_url:
        invalidate_embedding_cache(user.id)
        delete_uploaded_file(removed_face_url)
    return serialize_user(user)


@router.post("/users/{user_id}/reset-password", response_model=MessageResponse)
def reset_user_password(
    user_id: str,
    response: Response,
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """SEC-01: Resets password (student_code for student; random one-time password for admin/btc)."""
    user = db.query(User).filter(User.id == user_id).first()
    if not user:
        raise HTTPException(status_code=404, detail="Không tìm thấy người dùng.")
    if user.id == current_user.id:
        raise HTTPException(
            status_code=400,
            detail="Không thể tự đặt lại mật khẩu tài khoản đang đăng nhập tại đây. Hãy dùng mục Hồ sơ cá nhân.",
        )

    default_pw = _resolve_default_password(user.role, user.student_code, user.username)
    user.password_hash = get_password_hash(default_pw)
    user.must_change_password = True
    user.token_version = int(user.token_version or 1) + 1

    record_audit_log(
        db,
        current_user,
        action="Đặt lại mật khẩu mặc định",
        target=f"{user.student_code or user.username} ({user.full_name})",
        detail=f"Vai trò: {user.role} | Đã ép đổi mật khẩu khi đăng nhập lại và thu hồi phiên cũ.",
    )
    db.commit()
    response.headers["Cache-Control"] = "no-store"
    data_payload = {"must_change_password": True}
    if user.role in ("admin", "btc"):
        data_payload["temp_password"] = default_pw
    return MessageResponse(
        message=f"Đã đặt lại mật khẩu cho {user.student_code or user.username} (bắt buộc đổi ở lần đăng nhập kế tiếp).",
        data=data_payload,
    )


@router.delete("/users/{user_id}", response_model=MessageResponse)
def delete_user(
    user_id: str,
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """
    Permanently deletes a user account from MySQL.
    DEC-03a One-Way Cascade: Deleting a student account automatically deletes their
    `student_face_profiles` row (ON DELETE CASCADE), re-syncs event seat counts,
    AND removes the physical image files on disk.
    """
    user = db.query(User).filter(User.id == user_id).first()
    if not user:
        raise HTTPException(status_code=404, detail="Không tìm thấy người dùng.")

    if user.id == current_user.id:
        raise HTTPException(status_code=400, detail="Không thể tự xóa tài khoản đang đăng nhập.")

    # INFO-01: Prevent deleting the last remaining active admin under concurrency
    if user.role == "admin" and bool(user.is_active):
        active_admin_ids = [
            r[0]
            for r in db.query(User.id)
            .filter(User.role == "admin", User.is_active == True)  # noqa: E712
            .order_by(User.id)
            .with_for_update()
            .all()
        ]
        remaining_active_admins = sum(1 for aid in active_admin_ids if aid != user.id)
        if remaining_active_admins < 1:
            raise HTTPException(
                status_code=400,
                detail="Không thể khóa/xóa/hạ quyền Quản trị viên hoạt động cuối cùng của hệ thống.",
            )

    owned_events = db.query(Event).filter(Event.organizer_id == user.id).count()
    if owned_events > 0:
        raise HTTPException(
            status_code=400,
            detail="Tài khoản này đang quản lý sự kiện, không thể xóa trực tiếp. Hãy khóa tài khoản hoặc gỡ sự kiện liên quan trước.",
        )

    # Capture affected event IDs from registrations before deleting user so seats stay accurate
    affected_event_ids = [
        row[0]
        for row in db.query(EventRegistration.event_id)
        .filter(
            EventRegistration.user_id == user.id,
            EventRegistration.status == "registered",
        )
        .distinct()
        .all()
    ]

    # Capture ALL physical disk files owned by this user before cascade deletion (DEC-03a, LOGIC-05)
    files_to_cleanup = []
    if user.face_profile and user.face_profile.image_url:
        files_to_cleanup.append(user.face_profile.image_url)
    for att_url, f2_url in (
        db.query(Attendance.captured_image_url, Attendance.frame2_image_url)
        .filter(Attendance.user_id == user.id)
        .all()
    ):
        if att_url:
            files_to_cleanup.append(att_url)
        if f2_url:
            files_to_cleanup.append(f2_url)
    for (evd_url,) in (
        db.query(MakeupEvidence.image_url)
        .join(MakeupRequest, MakeupEvidence.makeup_request_id == MakeupRequest.id)
        .filter(MakeupRequest.user_id == user.id)
        .all()
    ):
        files_to_cleanup.append(evd_url)

    label = user.student_code or user.username
    full_name = user.full_name
    email = user.email

    db.query(Attendance).filter(Attendance.reviewer_id == user.id).update(
        {Attendance.reviewer_id: None}, synchronize_session=False
    )
    db.query(MakeupRequest).filter(MakeupRequest.reviewer_id == user.id).update(
        {MakeupRequest.reviewer_id: None}, synchronize_session=False
    )
    db.query(StudentFaceProfile).filter(StudentFaceProfile.updated_by == user.id).update(
        {StudentFaceProfile.updated_by: None}, synchronize_session=False
    )

    try:
        db.delete(user)
        db.flush()
        if affected_event_ids:
            for ev in db.query(Event).filter(Event.id.in_(affected_event_ids)).all():
                sync_event_seats(db, ev)

        record_audit_log(
            db,
            current_user,
            action="Xóa tài khoản",
            target=f"{label} ({full_name})",
            detail=f"Đã xóa tài khoản ({email}) cùng dữ liệu khuôn mặt liên kết (nếu có).",
        )
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(
            status_code=409,
            detail="Không thể xóa tài khoản vì còn dữ liệu liên quan đang tham chiếu.",
        )
    invalidate_embedding_cache(user_id)

    for url in files_to_cleanup:
        delete_uploaded_file(url)

    return MessageResponse(message=f"Đã xóa tài khoản {label} khỏi CSDL.")


# ----------------------------------------------------------------------------
# Admin 1:1 Student Face Photo Management (DEC-03a & DEC-04a)
# ----------------------------------------------------------------------------
@router.get("/faces", response_model=List[StudentFaceProfileResponse])
def list_student_face_profiles(
    search: Optional[str] = Query(None),
    status_filter: Optional[str] = Query(None, alias="status"),
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """Lists all student accounts and their 1:1 verification face photos."""
    _ = current_user
    query = db.query(User).options(joinedload(User.face_profile)).filter(User.role == "student")
    if search and search.strip():
        s = f"%{escape_like(search.strip())}%"
        query = query.filter(
            (User.student_code.ilike(s, escape="\\"))
            | (User.username.ilike(s, escape="\\"))
            | (User.full_name.ilike(s, escape="\\"))
            | (User.class_name.ilike(s, escape="\\"))
        )
    students = query.order_by(User.student_code.asc(), User.username.asc()).all()

    results = []
    for stu in students:
        fp = stu.face_profile
        has_face = fp is not None
        if status_filter == "enrolled" and not has_face:
            continue
        if status_filter == "missing" and has_face:
            continue
        results.append(
            StudentFaceProfileResponse(
                user_id=stu.id,
                student_code=stu.student_code or stu.username.upper(),
                username=stu.username,
                full_name=stu.full_name,
                email=stu.email,
                class_name=stu.class_name,
                cohort=stu.cohort,
                faculty=stu.faculty,
                is_active=bool(stu.is_active),
                has_face_profile=has_face,
                image_url=fp.image_url if fp else None,
                file_name=fp.file_name if fp else None,
                updated_at=fp.updated_at if fp else None,
            )
        )
    return results


def _extract_zip_candidates_streaming(
    zip_disk_path: str,
    zip_display_name: str,
    student_meta_by_code: dict,
    overwrite: bool,
    remaining_slots: int,
    max_uncompressed_bytes: int,
) -> tuple[List[dict], int, int]:
    """
    SEC-AUD-07 & SEC-L02: Runs inside threadpool over an on-disk temp ZIP file.
    - Checks student MSSV match & overwrite policy BEFORE decompressing each entry.
    - Reads bounded actual decompressed bytes (`MAX_IMAGE_BYTES + 1`) instead of trusting `info.file_size`.
    - Persists matching valid images immediately to disk so peak RAM stays minimal.
    Returns (list of prepared candidate dicts, total_entries_seen, total_actual_uncompressed_bytes).
    """
    candidates: List[dict] = []
    total_seen = 0
    total_actual_bytes = 0
    saved_urls_in_zip: List[str] = []

    try:
        with zipfile.ZipFile(zip_disk_path, "r") as zf:
            for info in zf.infolist():
                if info.is_dir():
                    continue
                norm_path = info.filename.replace("\\", "/")
                if "__MACOSX/" in norm_path or norm_path.startswith("..") or "/../" in norm_path:
                    continue
                base = os.path.basename(norm_path)
                if not base or base.startswith(".") or base.startswith("._"):
                    continue
                if total_seen >= remaining_slots:
                    break

                total_seen += 1
                stem = os.path.splitext(base)[0].strip().upper()
                meta = student_meta_by_code.get(stem)
                if not meta:
                    candidates.append({"kind": "not_found", "fname": base, "stem": stem})
                    continue

                if meta["has_face"] and not overwrite:
                    candidates.append({"kind": "skipped_existing", "fname": base, "stem": stem, "meta": meta})
                    continue

                # Stream bounded decompressed bytes and track ACTUAL bytes read (blocks ZIP bombs)
                chunks: List[bytes] = []
                entry_len = 0
                with zf.open(info, "r") as member_stream:
                    while entry_len <= MAX_IMAGE_BYTES:
                        chunk = member_stream.read(min(262144, (MAX_IMAGE_BYTES + 1) - entry_len))
                        if not chunk:
                            break
                        entry_len += len(chunk)
                        total_actual_bytes += len(chunk)
                        if total_actual_bytes > max_uncompressed_bytes:
                            raise HTTPException(
                                status_code=413,
                                detail="Tổng dung lượng giải nén ZIP thực tế vượt quá 1GB.",
                            )
                        chunks.append(chunk)

                raw_bytes = b"".join(chunks)
                try:
                    new_url, orig_name = save_image_bytes(raw_bytes, base, "faces")
                    saved_urls_in_zip.append(new_url)
                    candidates.append(
                        {
                            "kind": "saved",
                            "fname": base,
                            "stem": stem,
                            "meta": meta,
                            "new_url": new_url,
                            "orig_name": orig_name,
                        }
                    )
                except HTTPException as exc:
                    candidates.append(
                        {
                            "kind": "invalid_file",
                            "fname": base,
                            "stem": stem,
                            "meta": meta,
                            "error": str(exc.detail),
                        }
                    )
    except HTTPException:
        for u in saved_urls_in_zip:
            delete_uploaded_file(u)
        raise
    except zipfile.BadZipFile as exc:
        for u in saved_urls_in_zip:
            delete_uploaded_file(u)
        raise HTTPException(status_code=400, detail=f"Tệp '{zip_display_name}' không phải file ZIP hợp lệ.") from exc
    except Exception:
        for u in saved_urls_in_zip:
            delete_uploaded_file(u)
        raise

    return candidates, total_seen, total_actual_bytes


@router.post("/faces/bulk", response_model=BulkFaceUploadResponse)
async def bulk_upload_student_faces(
    files: List[UploadFile] = File(...),
    overwrite: bool = Form(True),
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """
    Bulk Student Face Photo Upload (ADMIN-DEC-01, SEC-AUD-07, SEC-L02):
    Accepts multiple image files, folder uploads, OR .zip archives containing `<MSSV>.jpg/png/webp`.
    Tracks cumulative uncompressed ZIP bytes (<=1GB across all ZIPs), filters MSSV before
    decompression, validates face via ONNX SCRFD + ArcFace 512-D, and cleans up superseded files.
    """
    if not files:
        raise HTTPException(status_code=400, detail="Vui lòng chọn ít nhất một tệp ảnh hoặc file .zip.")

    # Preload all students + face_profile in 1 query (avoids N+1)
    students = db.query(User).options(joinedload(User.face_profile)).filter(User.role == "student").all()
    student_by_id = {stu.id: stu for stu in students}
    student_meta_by_code = {}
    for stu in students:
        meta = {
            "user_id": stu.id,
            "student_code": stu.student_code or stu.username,
            "full_name": stu.full_name,
            "has_face": stu.face_profile is not None,
        }
        if stu.student_code:
            student_meta_by_code[stu.student_code.strip().upper()] = meta
        if stu.username:
            student_meta_by_code[stu.username.strip().upper()] = meta

    candidates: List[dict] = []
    total_files_seen = 0
    total_zip_uncompressed_bytes = 0
    all_saved_urls: List[str] = []

    try:
        for up in files:
            fname = os.path.basename((up.filename or "").replace("\\", "/"))
            if not fname or fname.startswith("._") or fname.startswith("."):
                await up.close()
                continue
            remaining = _MAX_BULK_FACE_FILES - total_files_seen
            if remaining <= 0:
                await up.close()
                break
            ext = os.path.splitext(fname)[1].lower()
            if ext == ".zip":
                remaining_uncompressed = _MAX_BULK_ZIP_UNCOMPRESSED_BYTES - total_zip_uncompressed_bytes
                if remaining_uncompressed <= 0:
                    await up.close()
                    raise HTTPException(
                        status_code=413,
                        detail="Tổng dung lượng giải nén ZIP thực tế vượt quá 1GB.",
                    )
                tmp_zip_path = None
                try:
                    with tempfile.NamedTemporaryFile(delete=False, suffix=".zip") as tmp_f:
                        tmp_zip_path = tmp_f.name
                        written = 0
                        while True:
                            chunk = await up.read(1024 * 1024)
                            if not chunk:
                                break
                            written += len(chunk)
                            if written > _MAX_BULK_ZIP_BYTES:
                                raise HTTPException(
                                    status_code=413,
                                    detail=f"Tệp ZIP '{fname}' vượt quá giới hạn 500MB.",
                                )
                            tmp_f.write(chunk)
                    zip_cands, seen_in_zip, actual_bytes_in_zip = await run_in_threadpool(
                        _extract_zip_candidates_streaming,
                        tmp_zip_path,
                        fname,
                        student_meta_by_code,
                        overwrite,
                        remaining,
                        remaining_uncompressed,
                    )
                    total_files_seen += seen_in_zip
                    total_zip_uncompressed_bytes += actual_bytes_in_zip
                    for c in zip_cands:
                        if c["kind"] == "saved":
                            all_saved_urls.append(c["new_url"])
                    candidates.extend(zip_cands)
                finally:
                    await up.close()
                    if tmp_zip_path and os.path.isfile(tmp_zip_path):
                        try:
                            os.remove(tmp_zip_path)
                        except OSError:
                            pass
            else:
                total_files_seen += 1
                stem = os.path.splitext(fname)[0].strip().upper()
                meta = student_meta_by_code.get(stem)
                if not meta:
                    await up.close()
                    candidates.append({"kind": "not_found", "fname": fname, "stem": stem})
                    continue
                if meta["has_face"] and not overwrite:
                    await up.close()
                    candidates.append({"kind": "skipped_existing", "fname": fname, "stem": stem, "meta": meta})
                    continue
                try:
                    raw = await up.read(MAX_IMAGE_BYTES + 1)
                finally:
                    await up.close()
                try:
                    new_url, orig_name = await run_in_threadpool(save_image_bytes, raw, fname, "faces")
                    all_saved_urls.append(new_url)
                    candidates.append(
                        {
                            "kind": "saved",
                            "fname": fname,
                            "stem": stem,
                            "meta": meta,
                            "new_url": new_url,
                            "orig_name": orig_name,
                        }
                    )
                except HTTPException as exc:
                    candidates.append(
                        {
                            "kind": "invalid_file",
                            "fname": fname,
                            "stem": stem,
                            "meta": meta,
                            "error": str(exc.detail),
                        }
                    )

        if not candidates:
            raise HTTPException(status_code=400, detail="Không tìm thấy tệp ảnh hợp lệ nào trong danh sách tải lên.")

        now = vn_now()
        engine_status = get_ai_engine_status()
        ai_ready = bool(engine_status.get("detector_ready") and engine_status.get("recognizer_ready"))

        items: List[BulkFaceItemResult] = []
        old_urls_to_delete: List[str] = []
        updated_user_ids: List[str] = []
        final_url_by_user: dict[str, str] = {}

        success_count = 0
        skipped_existing_count = 0
        not_found_count = 0
        no_face_count = 0
        error_count = 0

        for cand in candidates:
            kind = cand["kind"]
            fname = cand["fname"]
            stem = cand["stem"]

            if kind == "not_found":
                not_found_count += 1
                items.append(
                    BulkFaceItemResult(
                        file_name=fname,
                        student_code=stem or "(trống)",
                        status="not_found",
                        message=f"Không tìm thấy sinh viên có MSSV '{stem}' trong CSDL.",
                    )
                )
                continue

            meta = cand["meta"]
            student = student_by_id[meta["user_id"]]

            if kind == "skipped_existing":
                skipped_existing_count += 1
                items.append(
                    BulkFaceItemResult(
                        file_name=fname,
                        student_code=student.student_code or stem,
                        full_name=student.full_name,
                        status="skipped_existing",
                        message="Sinh viên đã có ảnh 1:1 (bỏ qua do không bật ghi đè).",
                    )
                )
                continue

            if kind == "invalid_file":
                error_count += 1
                items.append(
                    BulkFaceItemResult(
                        file_name=fname,
                        student_code=student.student_code or stem,
                        full_name=student.full_name,
                        status="invalid_file",
                        message=cand["error"],
                    )
                )
                continue

            new_url = cand["new_url"]
            orig_name = cand["orig_name"]

            # Re-check overwrite if duplicate filename for same student appeared earlier in the same batch
            existing_fp = student.face_profile
            if existing_fp is not None and not overwrite:
                delete_uploaded_file(new_url)
                skipped_existing_count += 1
                items.append(
                    BulkFaceItemResult(
                        file_name=fname,
                        student_code=student.student_code or stem,
                        full_name=student.full_name,
                        status="skipped_existing",
                        message="Sinh viên đã có ảnh 1:1 (bỏ qua do không bật ghi đè).",
                    )
                )
                continue

            extracted_vec = await run_in_threadpool(extract_embedding_from_image_hook, new_url)
            if ai_ready and extracted_vec is None:
                delete_uploaded_file(new_url)
                no_face_count += 1
                items.append(
                    BulkFaceItemResult(
                        file_name=fname,
                        student_code=student.student_code or stem,
                        full_name=student.full_name,
                        status="no_face",
                        message="AI không phát hiện thấy khuôn mặt rõ nét trong ảnh (đã từ chối lưu).",
                    )
                )
                continue

            old_url = existing_fp.image_url if existing_fp else None
            if existing_fp:
                existing_fp.image_url = new_url
                existing_fp.file_name = orig_name
                existing_fp.face_encoding = extracted_vec
                existing_fp.updated_by = current_user.id
                existing_fp.updated_at = now
            else:
                fp = StudentFaceProfile(
                    user_id=student.id,
                    image_url=new_url,
                    file_name=orig_name,
                    face_encoding=extracted_vec,
                    updated_by=current_user.id,
                    created_at=now,
                    updated_at=now,
                )
                db.add(fp)
                student.face_profile = fp

            student.face_encoding = extracted_vec
            student.face_registered_at = now
            student.avatar_url = new_url
            final_url_by_user[student.id] = new_url
            updated_user_ids.append(student.id)
            if old_url and old_url != new_url:
                old_urls_to_delete.append(old_url)

            success_count += 1
            items.append(
                BulkFaceItemResult(
                    file_name=fname,
                    student_code=student.student_code or stem,
                    full_name=student.full_name,
                    status="success",
                    message="Đã gán ảnh 1:1 & trích xuất vector ArcFace 512-D thành công."
                    if extracted_vec
                    else "Đã gán ảnh 1:1 thành công.",
                )
            )

        record_audit_log(
            db,
            current_user,
            action="Nhập hàng loạt ảnh khuôn mặt sinh viên",
            target=f"{total_files_seen} tệp ảnh",
            detail=(
                f"Thành công: {success_count} | Bỏ qua đã có: {skipped_existing_count} | "
                f"Không khớp MSSV: {not_found_count} | Không thấy mặt: {no_face_count} | Lỗi tệp: {error_count}."
            ),
        )
        db.commit()
    except Exception:
        db.rollback()
        for u in all_saved_urls:
            delete_uploaded_file(u)
        raise
    finally:
        for up in files:
            try:
                await up.close()
            except Exception:
                pass

    active_final_urls = set(final_url_by_user.values())
    for uid in set(updated_user_ids):
        invalidate_embedding_cache(uid)
    for old_u in set(old_urls_to_delete):
        if old_u not in active_final_urls:
            delete_uploaded_file(old_u)

    return BulkFaceUploadResponse(
        total_files=total_files_seen,
        success_count=success_count,
        skipped_existing_count=skipped_existing_count,
        not_found_count=not_found_count,
        no_face_count=no_face_count,
        error_count=error_count,
        items=items[:300],
    )


@router.post("/faces/bulk-delete", response_model=BulkActionResponse)
def bulk_delete_student_face_profiles(
    payload: AdminFacesBulkDeleteRequest,
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """DEC-03a Bulk One-Way Face Deletion: removes ONLY verification photos & encodings (sorted FOR UPDATE, max 500 IDs)."""
    unique_ids = sorted(set(payload.user_ids))
    users_map = {
        u.id: u
        for u in db.query(User)
        .filter(User.id.in_(unique_ids))
        .order_by(User.id)
        .with_for_update()
        .all()
    }
    fp_map = {
        fp.user_id: fp
        for fp in db.query(StudentFaceProfile)
        .filter(StudentFaceProfile.user_id.in_(unique_ids))
        .order_by(StudentFaceProfile.user_id)
        .with_for_update()
        .all()
    }

    succeeded_ids: List[str] = []
    skipped: List[BulkActionSkippedItem] = []
    files_to_cleanup: List[str] = []
    cache_invalidate_ids: List[str] = []

    for uid in unique_ids:
        student = users_map.get(uid)
        if not student:
            skipped.append(
                BulkActionSkippedItem(
                    id=uid,
                    label=str(uid),
                    reason="Không tìm thấy tài khoản sinh viên.",
                )
            )
            continue

        code = student.student_code or student.username.upper()
        label = f"{code} ({student.full_name})"
        fp = fp_map.get(uid)
        if not fp:
            skipped.append(
                BulkActionSkippedItem(
                    id=uid,
                    label=label,
                    reason="Sinh viên này chưa có ảnh khuôn mặt xác minh.",
                )
            )
            continue

        old_url = fp.image_url
        db.delete(fp)
        student.face_encoding = None
        student.face_registered_at = None
        if old_url and student.avatar_url == old_url:
            student.avatar_url = None
        if old_url:
            files_to_cleanup.append(old_url)
        cache_invalidate_ids.append(student.id)
        succeeded_ids.append(student.id)

    if succeeded_ids:
        record_audit_log(
            db,
            current_user,
            action="Xóa ảnh khuôn mặt hàng loạt",
            target=f"{len(succeeded_ids)} sinh viên",
            detail=f"Thành công: {len(succeeded_ids)} | Bỏ qua: {len(skipped)} | Tài khoản sinh viên vẫn được giữ nguyên.",
        )
    db.commit()

    for uid in cache_invalidate_ids:
        invalidate_embedding_cache(uid)
    for url in files_to_cleanup:
        delete_uploaded_file(url)

    return BulkActionResponse(
        message=f"Đã xóa ảnh xác minh khuôn mặt của {len(succeeded_ids)} sinh viên"
        + (f" (bỏ qua {len(skipped)} tài khoản)." if skipped else "."),
        succeeded_count=len(succeeded_ids),
        skipped_count=len(skipped),
        succeeded_ids=succeeded_ids,
        skipped=skipped,
    )


@router.post("/faces/{user_id}", response_model=StudentFaceProfileResponse)
async def upsert_student_face_profile(
    user_id: str,
    face_image: UploadFile = File(...),
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """
    Admin adds or replaces the single (1:1) verification face photo for a student.
    Rejects photos where ONNX AI detects no clear face so working 512-D embeddings
    are never wiped, and rolls back + cleans up disk file cleanly on any failure.
    """
    student = db.query(User).filter(User.id == user_id).first()
    if not student:
        raise HTTPException(status_code=404, detail="Không tìm thấy tài khoản sinh viên.")
    if student.role != "student":
        raise HTTPException(status_code=400, detail="Chỉ gán ảnh khuôn mặt xác minh cho tài khoản Sinh viên.")

    new_url, orig_name = await save_uploaded_image(face_image, "faces")
    old_url: Optional[str] = None
    try:
        now = vn_now()
        engine_status = get_ai_engine_status()
        ai_ready = bool(engine_status.get("detector_ready") and engine_status.get("recognizer_ready"))
        extracted_vec = await run_in_threadpool(extract_embedding_from_image_hook, new_url)
        if ai_ready and extracted_vec is None:
            raise HTTPException(
                status_code=400,
                detail="AI không phát hiện thấy đúng 1 khuôn mặt rõ nét trong ảnh. Vui lòng chọn ảnh chân dung chụp chính diện rõ mặt.",
            )

        fp = db.query(StudentFaceProfile).filter(StudentFaceProfile.user_id == student.id).first()
        old_url = fp.image_url if fp else None
        is_update = fp is not None

        if fp:
            fp.image_url = new_url
            fp.file_name = orig_name
            fp.face_encoding = extracted_vec
            fp.updated_by = current_user.id
            fp.updated_at = now
        else:
            fp = StudentFaceProfile(
                user_id=student.id,
                image_url=new_url,
                file_name=orig_name,
                face_encoding=extracted_vec,
                updated_by=current_user.id,
                created_at=now,
                updated_at=now,
            )
            db.add(fp)

        student.face_encoding = extracted_vec
        student.face_registered_at = now
        student.avatar_url = new_url

        code = student.student_code or student.username.upper()
        record_audit_log(
            db,
            current_user,
            action="Cập nhật ảnh khuôn mặt sinh viên" if is_update else "Thêm ảnh khuôn mặt sinh viên",
            target=f"{code} ({student.full_name})",
            detail=f"Tệp: {orig_name} | Liên kết 1-1 với tài khoản {code}.",
        )
        db.commit()
        db.refresh(fp)
    except Exception:
        db.rollback()
        delete_uploaded_file(new_url)
        raise

    invalidate_embedding_cache(student.id)

    if old_url and old_url != new_url:
        delete_uploaded_file(old_url)

    return StudentFaceProfileResponse(
        user_id=student.id,
        student_code=code,
        username=student.username,
        full_name=student.full_name,
        email=student.email,
        class_name=student.class_name,
        cohort=student.cohort,
        faculty=student.faculty,
        is_active=bool(student.is_active),
        has_face_profile=True,
        image_url=fp.image_url,
        file_name=fp.file_name,
        updated_at=fp.updated_at,
    )


@router.delete("/faces/{user_id}", response_model=MessageResponse)
def delete_student_face_profile(
    user_id: str,
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """
    DEC-03a Strict One-Way Deletion:
    Removes ONLY the student's verification photo & biometric record.
    NEVER deletes or locks the student's user account.
    """
    student = db.query(User).filter(User.id == user_id).first()
    if not student:
        raise HTTPException(status_code=404, detail="Không tìm thấy tài khoản sinh viên.")

    fp = db.query(StudentFaceProfile).filter(StudentFaceProfile.user_id == student.id).first()
    if not fp:
        raise HTTPException(status_code=404, detail="Sinh viên này chưa có ảnh khuôn mặt xác minh.")

    old_url = fp.image_url
    db.delete(fp)
    student.face_encoding = None
    student.face_registered_at = None
    if old_url and student.avatar_url == old_url:
        student.avatar_url = None

    code = student.student_code or student.username.upper()
    record_audit_log(
        db,
        current_user,
        action="Xóa ảnh khuôn mặt sinh viên",
        target=f"{code} ({student.full_name})",
        detail="Đã gỡ ảnh xác minh (tài khoản sinh viên vẫn được giữ nguyên).",
    )
    db.commit()
    invalidate_embedding_cache(student.id)

    delete_uploaded_file(old_url)
    return MessageResponse(message=f"Đã xóa ảnh xác minh khuôn mặt của {code} (tài khoản vẫn được giữ nguyên).")


# ----------------------------------------------------------------------------
# Events Supervision (DEC-02a Hậu kiểm)
# ----------------------------------------------------------------------------
@router.get("/events", response_model=List[EventResponse])
def list_all_events_admin(
    moderation_status: Optional[str] = Query(None),
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """Lists all school-wide events with live registration, attendance & admin deletion eligibility."""
    _ = current_user
    query = db.query(Event)
    if moderation_status and moderation_status != "all":
        query = query.filter(Event.moderation_status == moderation_status)
    events = query.order_by(Event.start_time.desc()).all()
    return serialize_events_batch(db, events, include_delete_meta=True)


@router.post("/events/bulk-action", response_model=BulkActionResponse)
def bulk_action_events_admin(
    payload: AdminEventsBulkActionRequest,
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """Admin Event Supervision bulk action: delete / lock / unlock up to 500 events (sorted FOR UPDATE)."""
    unique_ids = sorted(set(payload.event_ids))
    succeeded_ids: List[str] = []
    skipped: List[BulkActionSkippedItem] = []
    banners_to_cleanup: List[str] = []
    now = vn_now()
    clean_reason = (payload.reason or "").strip()[:255] or None

    for eid in unique_ids:
        ev = db.query(Event).filter(Event.id == eid).with_for_update().first()
        if not ev:
            skipped.append(
                BulkActionSkippedItem(id=eid, label=str(eid), reason="Không tìm thấy sự kiện.")
            )
            continue

        if payload.action == "delete":
            try:
                res = perform_event_deletion(db, ev, current_user, reason=clean_reason)
            except HTTPException as exc:
                skipped.append(
                    BulkActionSkippedItem(id=ev.id, label=ev.title, reason=str(exc.detail))
                )
                continue
            if res.get("banner_url"):
                banners_to_cleanup.append(res["banner_url"])
            succeeded_ids.append(ev.id)
        elif payload.action == "lock":
            if ev.moderation_status == "locked":
                skipped.append(
                    BulkActionSkippedItem(
                        id=ev.id,
                        label=ev.title,
                        reason="Sự kiện đã ở trạng thái tạm khóa.",
                    )
                )
                continue
            ev.moderation_status = "locked"
            ev.registration_open = False
            ev.manual_phase = None
            ev.manual_phase_expires_at = None
            detail_msg = clean_reason or "Khóa bởi Quản trị viên."
            if ev.organizer_id:
                db.add(
                    Notification(
                        user_id=ev.organizer_id,
                        target_role="btc",
                        title="Tạm khóa sự kiện vi phạm",
                        content=f"Sự kiện \"{ev.title}\": {detail_msg}",
                        type="danger",
                        link="/btc/events",
                        created_at=now,
                    )
                )
            succeeded_ids.append(ev.id)
        elif payload.action == "unlock":
            if ev.moderation_status == "approved":
                skipped.append(
                    BulkActionSkippedItem(
                        id=ev.id,
                        label=ev.title,
                        reason="Sự kiện đang ở trạng thái hiển thị bình thường.",
                    )
                )
                continue
            ev.moderation_status = "approved"
            eff_status = compute_effective_status(ev, now)
            past_deadline = bool(ev.registration_deadline and now > ev.registration_deadline)
            if eff_status not in ("ended", "cancelled") and not past_deadline:
                ev.registration_open = True
            detail_msg = clean_reason or "Khôi phục trạng thái hiển thị công khai."
            if ev.organizer_id:
                db.add(
                    Notification(
                        user_id=ev.organizer_id,
                        target_role="btc",
                        title="Mở khóa sự kiện",
                        content=f"Sự kiện \"{ev.title}\": {detail_msg}",
                        type="success",
                        link="/btc/events",
                        created_at=now,
                    )
                )
            succeeded_ids.append(ev.id)

    action_meta = {
        "delete": ("Xóa sự kiện hàng loạt (Giám sát Admin)", "xóa"),
        "lock": ("Tạm khóa sự kiện hàng loạt", "tạm khóa"),
        "unlock": ("Mở khóa sự kiện hàng loạt", "mở khóa"),
    }
    audit_action, verb = action_meta[payload.action]
    if succeeded_ids:
        detail_str = f"Thành công: {len(succeeded_ids)} | Bỏ qua: {len(skipped)}"
        if clean_reason:
            detail_str += f" | Lý do: {clean_reason}"
        record_audit_log(
            db,
            current_user,
            action=audit_action,
            target=f"{len(succeeded_ids)} sự kiện",
            detail=detail_str,
            event_id=(succeeded_ids[0] if payload.action != "delete" and len(succeeded_ids) == 1 else None),
        )
    db.commit()

    for b_url in banners_to_cleanup:
        safe_delete_event_banner(db, b_url)

    return BulkActionResponse(
        message=f"Đã {verb} {len(succeeded_ids)} sự kiện"
        + (f" (bỏ qua {len(skipped)} sự kiện)." if skipped else "."),
        succeeded_count=len(succeeded_ids),
        skipped_count=len(skipped),
        succeeded_ids=succeeded_ids,
        skipped=skipped,
    )


@router.patch("/events/{event_id}/moderation", response_model=EventResponse)
def update_event_moderation(
    event_id: str,
    payload: EventModerationRequest,
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """Hậu kiểm Admin: locks violating events or restores them to approved."""
    ev = db.query(Event).filter(Event.id == event_id).first()
    if not ev:
        raise HTTPException(status_code=404, detail="Không tìm thấy sự kiện.")

    now = vn_now()
    ev.moderation_status = payload.moderation_status
    if payload.moderation_status == "locked":
        ev.registration_open = False
        ev.manual_phase = None
        ev.manual_phase_expires_at = None
    else:
        eff_status = compute_effective_status(ev, now)
        past_deadline = bool(ev.registration_deadline and now > ev.registration_deadline)
        if eff_status not in ("ended", "cancelled") and not past_deadline:
            ev.registration_open = True

    action = "Tạm khóa sự kiện vi phạm" if payload.moderation_status == "locked" else "Mở khóa sự kiện"
    detail = payload.reason or ("Khôi phục trạng thái hiển thị công khai." if payload.moderation_status == "approved" else "Khóa bởi Quản trị viên.")
    record_audit_log(db, current_user, action=action, target=ev.title, detail=detail, event_id=ev.id)

    db.add(
        Notification(
            user_id=ev.organizer_id,
            target_role="btc",
            title=action,
            content=f"Sự kiện \"{ev.title}\": {detail}",
            type="danger" if payload.moderation_status == "locked" else "success",
            link="/btc/events",
            created_at=now,
        )
    )
    db.commit()
    db.refresh(ev)
    return serialize_event(db, ev, include_delete_meta=True)


@router.delete("/events/{event_id}", response_model=MessageResponse)
def delete_event_admin(
    event_id: str,
    reason: Optional[str] = Query(None, max_length=255),
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """
    Admin Event Supervision deletion (100% synchronized with BTC via `perform_event_deletion`):
    - Strictly blocks ongoing events and any event with attendance logs or makeup requests (preserves DRL history).
    - Cleans up old event notifications, notifies BTC organizer & registered students, logs audit entry, and cleans up banner.
    """
    ev = db.query(Event).filter(Event.id == event_id).with_for_update().first()
    if not ev:
        raise HTTPException(status_code=404, detail="Không tìm thấy sự kiện.")

    result = perform_event_deletion(db, ev, current_user, reason=reason)
    db.commit()

    if result.get("banner_url"):
        safe_delete_event_banner(db, result["banner_url"])

    return MessageResponse(message=f"Đã xóa sự kiện '{result['title']}' thành công.")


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
    db.commit()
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
    db.commit()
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
    """Lists all GPS geofence locations."""
    _ = current_user
    locs = db.query(Location).order_by(Location.id.asc()).all()
    return [
        LocationResponse(
            id=l.id,
            name=l.name,
            address=l.address,
            latitude=float(l.latitude),
            longitude=float(l.longitude),
            default_radius=l.default_radius,
            is_active=bool(l.is_active),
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
    return LocationResponse(
        id=loc.id,
        name=loc.name,
        address=loc.address,
        latitude=float(loc.latitude),
        longitude=float(loc.longitude),
        default_radius=loc.default_radius,
        is_active=bool(loc.is_active),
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
    return LocationResponse(
        id=loc.id,
        name=loc.name,
        address=loc.address,
        latitude=float(loc.latitude),
        longitude=float(loc.longitude),
        default_radius=loc.default_radius,
        is_active=bool(loc.is_active),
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
# Audit Logs & School-wide Login History (Includes Students, Month/Year & Search)
# ----------------------------------------------------------------------------
@router.get("/audit-logs", response_model=List[AuditLogResponse])
def list_audit_logs(
    role: Optional[str] = Query(None),
    action_group: Optional[str] = Query(None),
    search: Optional[str] = Query(None),
    month: Optional[int] = Query(None, ge=1, le=12),
    year: Optional[int] = Query(None, ge=2020, le=2100),
    limit: int = Query(500, ge=1, le=1000),
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """Lists real audit logs stored in MySQL `audit_logs` across Admin, BTC, Student, and System."""
    _ = current_user
    query = db.query(AuditLog)
    if role and role != "all":
        query = query.filter(AuditLog.actor_role == role)
    query = apply_audit_action_group_filter(query, action_group)
    if year:
        query = query.filter(extract("year", AuditLog.created_at) == year)
    if month:
        query = query.filter(extract("month", AuditLog.created_at) == month)
    if search and search.strip():
        s = f"%{escape_like(search.strip())}%"
        query = query.filter(
            (AuditLog.actor_label.ilike(s, escape="\\"))
            | (AuditLog.action.ilike(s, escape="\\"))
            | (AuditLog.target.ilike(s, escape="\\"))
            | (AuditLog.detail.ilike(s, escape="\\"))
        )
    return query.order_by(AuditLog.created_at.desc()).limit(limit).all()


@router.get("/login-history", response_model=List[LoginHistoryResponse])
def list_all_login_history(
    role: Optional[str] = Query(None),
    status_filter: Optional[str] = Query(None, alias="status"),
    search: Optional[str] = Query(None),
    month: Optional[int] = Query(None, ge=1, le=12),
    year: Optional[int] = Query(None, ge=2020, le=2100),
    limit: int = Query(500, ge=1, le=1000),
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """Returns school-wide login session history (IP, browser/device, timestamp, status) for Admin audit."""
    _ = current_user
    query = (
        db.query(LoginHistory)
        .options(joinedload(LoginHistory.user))
        .outerjoin(User, LoginHistory.user_id == User.id)
    )
    if role and role != "all":
        query = query.filter(LoginHistory.actor_role == role)
    if status_filter and status_filter != "all":
        query = query.filter(LoginHistory.status == status_filter.upper())
    if year:
        query = query.filter(extract("year", LoginHistory.logged_in_at) == year)
    if month:
        query = query.filter(extract("month", LoginHistory.logged_in_at) == month)
    if search and search.strip():
        s = f"%{escape_like(search.strip())}%"
        query = query.filter(
            or_(
                LoginHistory.username_attempted.ilike(s, escape="\\"),
                LoginHistory.ip_address.ilike(s, escape="\\"),
                LoginHistory.device_label.ilike(s, escape="\\"),
                LoginHistory.detail.ilike(s, escape="\\"),
                User.full_name.ilike(s, escape="\\"),
                User.student_code.ilike(s, escape="\\"),
                User.email.ilike(s, escape="\\"),
            )
        )
    rows = query.order_by(LoginHistory.logged_in_at.desc()).limit(limit).all()
    return [
        LoginHistoryResponse(
            id=r.id,
            user_id=r.user_id,
            username_attempted=r.username_attempted,
            full_name=r.user.full_name if r.user else None,
            student_code=r.user.student_code if r.user else None,
            actor_role=r.actor_role,
            ip_address=r.ip_address,
            user_agent=r.user_agent,
            device_label=r.device_label,
            status=r.status,
            detail=r.detail,
            logged_in_at=r.logged_in_at,
        )
        for r in rows
    ]


# ----------------------------------------------------------------------------
# System Configuration (GET + PUT + Dynamic Student Home Hero Banner)
# ----------------------------------------------------------------------------
def _upsert_system_config_key(db: Session, key: str, value: str, actor_id: str, now) -> None:
    cfg = db.query(SystemConfig).filter(SystemConfig.config_key == key).first()
    if cfg:
        cfg.config_value = value
        cfg.updated_by = actor_id
        cfg.updated_at = now
    else:
        db.add(
            SystemConfig(
                config_key=key,
                config_value=value,
                updated_by=actor_id,
                updated_at=now,
            )
        )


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


def _persist_system_config(payload: SystemConfigSchema, current_user: User, db: Session) -> MessageResponse:
    now = vn_now()
    data = payload.model_dump()
    for key, val in data.items():
        _upsert_system_config_key(db, key, str(val), current_user.id, now)

    record_audit_log(
        db,
        current_user,
        action="Cập nhật cấu hình hệ thống",
        target="Tham số AI Face & GPS",
        detail=(
            f"Model: {payload.ai_model} | Ngưỡng Face: {payload.face_threshold_percent}% | "
            f"Bán kính GPS: {payload.default_radius}m | Cửa sổ Check-in: -{payload.checkin_window_before}/+{payload.checkin_window_after}p | "
            f"Cửa sổ Check-out: -{payload.checkout_window_before}/+{payload.checkout_window_after}p | "
            f"Hạn bù: {payload.makeup_hours_after_end}h."
        ),
    )
    db.commit()
    return MessageResponse(message="Đã lưu cấu hình AI & Hệ thống vào CSDL thành công.")


@router.put("/system-config", response_model=MessageResponse)
def put_system_config(
    payload: SystemConfigSchema,
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """Updates AI and GPS system configurations (PUT)."""
    return _persist_system_config(payload, current_user, db)


@router.post("/system-config/home-banner")
async def upload_home_banner(
    banner: UploadFile = File(...),
    mode: str = Form("overlay"),
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """Uploads a custom hero banner image for the Student Home page and configures display mode."""
    clean_mode = (mode or "overlay").strip().lower()
    if clean_mode not in ("overlay", "image_only"):
        raise HTTPException(
            status_code=400,
            detail="Chế độ hiển thị banner không hợp lệ (chỉ chấp nhận 'overlay' hoặc 'image_only').",
        )

    old_url = get_runtime_config(db).get("home_banner_url") or ""
    new_url, orig_name = await save_uploaded_image(banner, "banners")
    now = vn_now()
    try:
        _upsert_system_config_key(db, "home_banner_url", new_url, current_user.id, now)
        _upsert_system_config_key(db, "home_banner_mode", clean_mode, current_user.id, now)
        mode_label = "Chỉ ảnh bìa" if clean_mode == "image_only" else "Ảnh nền + Chữ nổi"
        record_audit_log(
            db,
            current_user,
            action="Cập nhật banner trang chủ",
            target="Banner trang chủ sinh viên",
            detail=f"Tệp: {orig_name} | Chế độ: {mode_label}",
        )
        db.commit()
    except Exception:
        db.rollback()
        delete_uploaded_file(new_url)
        raise

    if old_url and old_url != new_url:
        safe_delete_event_banner(db, old_url)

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
    _upsert_system_config_key(db, "home_banner_mode", payload.mode, current_user.id, now)
    mode_label = "Chỉ ảnh bìa" if payload.mode == "image_only" else "Ảnh nền + Chữ nổi"
    record_audit_log(
        db,
        current_user,
        action="Cập nhật chế độ banner trang chủ",
        target="Banner trang chủ sinh viên",
        detail=f"Chế độ hiển thị: {mode_label}",
    )
    db.commit()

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
    _upsert_system_config_key(db, "home_banner_url", "", current_user.id, now)
    _upsert_system_config_key(db, "home_banner_mode", "overlay", current_user.id, now)
    record_audit_log(
        db,
        current_user,
        action="Xóa banner trang chủ",
        target="Banner trang chủ sinh viên",
        detail="Đã gỡ ảnh bìa tùy chỉnh | Khôi phục giao diện mặc định.",
    )
    db.commit()

    if old_url:
        safe_delete_event_banner(db, old_url)

    return {
        "message": "Đã gỡ ảnh bìa trang chủ và khôi phục giao diện mặc định.",
        "home_banner_url": None,
        "home_banner_mode": "overlay",
    }
