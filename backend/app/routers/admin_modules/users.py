"""
KMA Hub — Admin Users CRUD, Bulk Actions & Excel/CSV Import Sub-Router
File: backend/app/routers/admin_modules/users.py
"""

import csv
import io
import os
import re
import secrets
import zipfile
from typing import List, Optional

from fastapi import APIRouter, Depends, File, HTTPException, Query, Response, UploadFile
from fastapi.responses import StreamingResponse
from sqlalchemy import and_, or_
from sqlalchemy.exc import DataError, IntegrityError
from sqlalchemy.orm import Session, joinedload
from starlette.concurrency import run_in_threadpool

from ...core.database import get_db
from ...core.dependencies import require_role
from ...core.security import get_password_hash
from ...models.models import (
    Event,
    EventRegistration,
    StudentFaceProfile,
    User,
)
from ...schemas.schemas import (
    AdminUsersBulkActionRequest,
    BulkActionResponse,
    BulkActionSkippedItem,
    BulkUserImportResponse,
    BulkUserItemResult,
    CreatedCredentialItem,
    MessageResponse,
    UserCreate,
    UserResponse,
    UserUpdate,
)
from ...services.event_helpers import serialize_user, sync_event_seats
from ...services.face_ai import invalidate_embedding_cache
from ...services.system_config_service import escape_like, record_audit_log
from ...services.uploads import delete_uploaded_file
from .common import (
    COHORT_PREFIX_RE,
    MAX_BULK_IMPORT_BYTES,
    MAX_BULK_IMPORT_ITER_ROWS,
    MAX_BULK_IMPORT_ROWS,
    MAX_XLSX_COMPRESSION_RATIO,
    MAX_XLSX_ENTRIES,
    MAX_XLSX_UNCOMPRESSED_BYTES,
    clear_user_reviewer_refs,
    collect_user_files_for_cleanup,
    resolve_default_password,
)

router = APIRouter()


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
        effective_password = resolve_default_password(payload.role, student_code_upper, username_lower)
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
                if len(infos) > MAX_XLSX_ENTRIES:
                    raise HTTPException(status_code=400, detail="Tệp Excel .xlsx có cấu trúc bất thường (quá nhiều mục nén).")
                total_uncompressed = 0
                for info in infos:
                    total_uncompressed += max(0, int(info.file_size or 0))
                    if info.compress_size and info.file_size and (info.file_size / info.compress_size) > MAX_XLSX_COMPRESSION_RATIO:
                        raise HTTPException(status_code=413, detail="Tệp Excel .xlsx có tỷ lệ nén bất thường (bị từ chối để bảo vệ máy chủ).")
                if total_uncompressed > MAX_XLSX_UNCOMPRESSED_BYTES:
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
                if idx > MAX_BULK_IMPORT_ITER_ROWS:
                    raise HTTPException(
                        status_code=400,
                        detail=f"Tệp Excel vượt quá giới hạn tối đa {MAX_BULK_IMPORT_ITER_ROWS} dòng dữ liệu.",
                    )
                if idx == 1:
                    continue  # skip header row
                cells = [("" if v is None else str(v).strip()) for v in row_vals]
                if not any(cells):
                    continue
                if len(rows) >= MAX_BULK_IMPORT_ROWS:
                    raise HTTPException(
                        status_code=400,
                        detail=f"File vượt quá giới hạn tối đa {MAX_BULK_IMPORT_ROWS} dòng mỗi lần nhập.",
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
            if len(rows) >= MAX_BULK_IMPORT_ROWS:
                raise HTTPException(
                    status_code=400,
                    detail=f"File vượt quá giới hạn tối đa {MAX_BULK_IMPORT_ROWS} dòng mỗi lần nhập.",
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
        from openpyxl.styles import Alignment, Font, PatternFill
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
        raw_bytes = await file.read(MAX_BULK_IMPORT_BYTES + 1)
    finally:
        await file.close()

    if not raw_bytes:
        raise HTTPException(status_code=400, detail="Tệp tải lên bị trống.")
    if len(raw_bytes) > MAX_BULK_IMPORT_BYTES:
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
            if (student_code_upper and COHORT_PREFIX_RE.match(student_code_upper))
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

            files_to_cleanup.extend(
                collect_user_files_for_cleanup(db, user.id, fp_map.get(user.id))
            )
            clear_user_reviewer_refs(db, user.id)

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

    default_pw = resolve_default_password(user.role, user.student_code, user.username)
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
    files_to_cleanup = collect_user_files_for_cleanup(db, user.id, user.face_profile)

    label = user.student_code or user.username
    full_name = user.full_name
    email = user.email

    clear_user_reviewer_refs(db, user.id)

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
