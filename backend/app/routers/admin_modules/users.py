"""
KMA Hub — Admin Users CRUD, Bulk Actions & Excel/CSV Import Sub-Router
File: backend/app/routers/admin_modules/users.py
"""

import csv
from datetime import datetime, timezone
import io
import os
import re
import secrets
import uuid
import zipfile
from typing import Dict, Iterable, List, Optional, Set, Tuple

from fastapi import APIRouter, Depends, File, HTTPException, Query, Response, UploadFile, status
from fastapi.responses import StreamingResponse
from sqlalchemy import and_, or_
from sqlalchemy.exc import DataError, IntegrityError
from sqlalchemy.orm import Session, joinedload, undefer
from starlette.concurrency import run_in_threadpool

from ...core.database import SessionLocal, get_db
from ...core.dependencies import require_role
from ...core.security import (
    decrypt_initial_password,
    encrypt_initial_password,
    get_password_hash,
    verify_password,
)
from ...core.time_utils import vn_now
from ...models.models import (
    Attendance,
    Event,
    EventRegistration,
    MakeupRequest,
    RefreshToken,
    StudentFaceProfile,
    User,
)
from ...schemas.schemas import (
    AdminUsersBulkActionRequest,
    AdminUsersExportRequest,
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
from ...services.event_helpers import (
    compute_effective_status,
    promote_waitlist_for_events,
    serialize_user,
    sync_event_seats,
)
from ...services.excel_report_service import build_users_handover_workbook, sanitize_excel_cell
from ...services.face_ai import invalidate_embedding_cache
from ...services.rate_limiter import SlidingWindowLimiter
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
    generate_safe_temp_password,
    resolve_default_password,
)

router = APIRouter()

_USER_EXPORT_LIMITER = SlidingWindowLimiter(window_seconds=300, max_requests=15, max_keys=2000)
_LAST_ADMIN_ERROR = "Không thể khóa/xóa/hạ quyền Quản trị viên hoạt động cuối cùng của hệ thống."
_LAST_BTC_ERROR = "Không thể khóa, xóa hoặc chuyển vai trò tài khoản Ban Tổ Chức hoạt động cuối cùng của hệ thống."
_ROLE_LABELS_VN = {
    "student": "Sinh viên",
    "btc": "Ban Tổ Chức",
    "admin": "Quản trị viên",
}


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
    user_ids = [u.id for u in users]
    initial_pw_uids: Set[str] = set()
    if user_ids:
        initial_pw_uids = {
            row[0]
            for row in db.query(User.id)
            .filter(User.id.in_(user_ids), User.initial_password_enc.isnot(None))
            .all()
        }
    return [serialize_user(u, has_initial_password=(u.id in initial_pw_uids)) for u in users]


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

    dup_conditions = [
        User.username == username_lower,
        User.email == email_lower,
        User.student_code == username_lower.upper(),
    ]
    if student_code_upper:
        dup_conditions.append(User.student_code == student_code_upper)
        dup_conditions.append(User.username == student_code_upper.lower())

    if db.query(User.id).filter(or_(*dup_conditions)).first():
        raise HTTPException(status_code=409, detail="Tên đăng nhập, Mã sinh viên hoặc Email đã tồn tại.")

    new_uid = str(uuid.uuid4())
    generated_temp_pw: Optional[str] = None
    initial_pw_enc: Optional[str] = None
    if payload.password is not None:
        effective_password = payload.password
    else:
        effective_password = resolve_default_password(payload.role, student_code_upper, username_lower)
        generated_temp_pw = effective_password
    # Never persist reversible initial passwords for Admin accounts (Admin OTPs are shown once & never exported)
    if payload.role != "admin":
        initial_pw_enc = encrypt_initial_password(effective_password, new_uid)

    is_student_role = payload.role == "student"
    effective_student_code = student_code_upper if is_student_role else None
    user = User(
        id=new_uid,
        username=username_lower,
        email=email_lower,
        password_hash=get_password_hash(effective_password),
        role=payload.role,
        full_name=full_name_clean,
        phone=payload.phone,
        student_code=effective_student_code,
        class_name=payload.class_name if is_student_role else None,
        cohort=payload.cohort if is_student_role else None,
        faculty=payload.faculty if is_student_role else None,
        birth_date=payload.birth_date,
        unit_code=payload.unit_code,
        management_scope=payload.management_scope,
        is_active=payload.is_active,
        token_version=1,
        # R2-DEC-02: Require password change on first login
        must_change_password=True,
        initial_password_enc=initial_pw_enc,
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
    res = serialize_user(user, has_initial_password=(initial_pw_enc is not None))
    if generated_temp_pw is not None:
        res.temp_password = generated_temp_pw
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


def _release_upcoming_student_seats(db: Session, student_ids: Iterable[str], now_vn: datetime) -> List[str]:
    """
    SYS-03: When locking student accounts, releases seats on upcoming-only events
    (`start_time > now_vn` with zero attendance/makeup rows) while preserving all historical DRL records.
    Also cancels any pending waitlist rows for locked students and returns freed event IDs.
    """
    uid_list = sorted(set(student_ids))
    if not uid_list:
        return []
    db.query(EventRegistration).filter(
        EventRegistration.user_id.in_(uid_list),
        EventRegistration.status == "waitlisted",
    ).update(
        {EventRegistration.status: "cancelled", EventRegistration.waitlisted_at: None},
        synchronize_session=False,
    )
    affected_event_ids = sorted(
        {
            row[0]
            for row in db.query(EventRegistration.event_id)
            .join(Event, Event.id == EventRegistration.event_id)
            .filter(
                EventRegistration.user_id.in_(uid_list),
                EventRegistration.status == "registered",
                Event.start_time > now_vn,
            )
            .distinct()
            .all()
        }
    )
    if not affected_event_ids:
        return []

    locked_events = _lock_affected_events(db, affected_event_ids)
    event_by_id = {ev.id: ev for ev in locked_events}
    active_regs = (
        db.query(EventRegistration)
        .filter(
            EventRegistration.user_id.in_(uid_list),
            EventRegistration.event_id.in_(affected_event_ids),
            EventRegistration.status == "registered",
        )
        .order_by(EventRegistration.event_id, EventRegistration.id)
        .with_for_update()
        .all()
    )
    if not active_regs:
        return []

    reg_eids = sorted({r.event_id for r in active_regs})
    att_pairs = {
        (row[0], row[1])
        for row in db.query(Attendance.user_id, Attendance.event_id)
        .filter(Attendance.user_id.in_(uid_list), Attendance.event_id.in_(reg_eids))
        .with_for_update(read=True)
        .all()
    }
    mk_pairs = {
        (row[0], row[1])
        for row in db.query(MakeupRequest.user_id, MakeupRequest.event_id)
        .filter(MakeupRequest.user_id.in_(uid_list), MakeupRequest.event_id.in_(reg_eids))
        .with_for_update(read=True)
        .all()
    }

    touched_events: List[Event] = []
    touched_ids: Set[str] = set()
    for reg in active_regs:
        ev = event_by_id.get(reg.event_id)
        if not ev or ev.start_time <= now_vn:
            continue
        if (reg.user_id, reg.event_id) in att_pairs or (reg.user_id, reg.event_id) in mk_pairs:
            continue
        reg.status = "cancelled"
        if ev.id not in touched_ids:
            touched_ids.add(ev.id)
            touched_events.append(ev)

    if touched_events:
        db.flush()
        _sync_locked_events(db, touched_events)
    return sorted(touched_ids)


def _assert_locked_admin_actor(actor: Optional[User]) -> User:
    """Re-verifies the acting admin after snapshot refresh + FOR UPDATE lock."""
    if not actor or not bool(actor.is_active):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Tài khoản không tồn tại hoặc đã bị vô hiệu hóa.",
        )
    if actor.role != "admin":
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Bạn không có quyền thực hiện thao tác quản trị này.",
        )
    return actor


def _lock_active_privileged_roles_or_fail(
    db: Session,
    target_user_ids: Iterable[str],
    *,
    actor_id: Optional[str] = None,
    enforce_admin_loss_for: Optional[Set[str]] = None,
    enforce_btc_loss_for: Optional[Set[str]] = None,
    enforce_remaining_for: Optional[Set[str]] = None,
) -> Tuple[Dict[str, User], Set[str], Set[str], Optional[User]]:
    """
    Acquires a single deterministic `ORDER BY User.id FOR UPDATE` lock (with `.populate_existing()`
    to bypass stale identity-map rows) covering target users, the acting admin, and all active
    Admin & BTC accounts. Re-verifies the acting admin is still active + admin, and enforces both
    the active Admin floor (>= 1) and active BTC floor (>= 1) when loss sets are specified.
    """
    target_set = {uid for uid in target_user_ids if uid}
    query_ids = sorted(target_set | ({actor_id} if actor_id else set()))
    locked_users = (
        db.query(User)
        .filter(
            or_(
                User.id.in_(query_ids),
                and_(User.role.in_(["admin", "btc"]), User.is_active == True),  # noqa: E712
            )
        )
        .order_by(User.id)
        .populate_existing()
        .with_for_update()
        .all()
    )
    locked_by_id = {u.id: u for u in locked_users}
    locked_actor: Optional[User] = None
    if actor_id is not None:
        locked_actor = _assert_locked_admin_actor(locked_by_id.get(actor_id))

    active_admin_ids = {
        u.id for u in locked_users if u.role == "admin" and bool(u.is_active)
    }
    active_btc_ids = {
        u.id for u in locked_users if u.role == "btc" and bool(u.is_active)
    }
    users_map = {uid: locked_by_id[uid] for uid in target_set if uid in locked_by_id}

    admin_check_ids = set(enforce_admin_loss_for or ()) | set(enforce_remaining_for or ())
    if admin_check_ids:
        losing_admins = active_admin_ids & admin_check_ids
        if losing_admins and len(active_admin_ids - losing_admins) < 1:
            raise HTTPException(status_code=400, detail=_LAST_ADMIN_ERROR)

    btc_check_ids = set(enforce_btc_loss_for or ()) | set(enforce_remaining_for or ())
    if btc_check_ids:
        losing_btcs = active_btc_ids & btc_check_ids
        if losing_btcs and len(active_btc_ids - losing_btcs) < 1:
            raise HTTPException(status_code=400, detail=_LAST_BTC_ERROR)

    return users_map, active_admin_ids, active_btc_ids, locked_actor


def _lock_affected_events(db: Session, event_ids: Iterable[str]) -> List[Event]:
    """Locks affected Event rows in ascending `ORDER BY Event.id FOR UPDATE` order before child locks/deletes."""
    sorted_ids = sorted({eid for eid in event_ids if eid})
    if not sorted_ids:
        return []
    return (
        db.query(Event)
        .filter(Event.id.in_(sorted_ids))
        .order_by(Event.id)
        .with_for_update()
        .all()
    )


def _sync_locked_events(db: Session, locked_events: Iterable[Event]) -> None:
    """Synchronizes `current_seats` on pre-locked Event rows using locking seat counts."""
    for ev in locked_events:
        sync_event_seats(db, ev, for_update=True)


def _collect_parsed_rows(raw_iter, file_label: str) -> List[tuple]:
    rows: List[tuple] = []
    for idx, raw_vals in enumerate(raw_iter, start=1):
        if idx > MAX_BULK_IMPORT_ITER_ROWS:
            raise HTTPException(
                status_code=400,
                detail=f"Tệp {file_label} vượt quá giới hạn tối đa {MAX_BULK_IMPORT_ITER_ROWS} dòng dữ liệu.",
            )
        if idx == 1:
            continue  # skip header row
        cells = [("" if v is None else str(v).strip()) for v in raw_vals]
        if not any(cells):
            continue
        if len(rows) >= MAX_BULK_IMPORT_ROWS:
            raise HTTPException(
                status_code=400,
                detail=f"File vượt quá giới hạn tối đa {MAX_BULK_IMPORT_ROWS} dòng mỗi lần nhập.",
            )
        rows.append(
            (
                idx,
                cells[0] if len(cells) > 0 else "",
                cells[1] if len(cells) > 1 else "",
                cells[2] if len(cells) > 2 else "",
                cells[3] if len(cells) > 3 else "",
                cells[4] if len(cells) > 4 else "",
            )
        )
    return rows


def _parse_user_rows_from_file(filename: str, raw_bytes: bytes) -> List[tuple]:
    """Parses user rows from Excel (.xlsx) or CSV (.csv) into tuples of (row_num, code, name, class_name, faculty, role)."""
    ext = os.path.splitext((filename or "").lower())[1]

    if ext == ".xlsx":
        max_actual_uncompressed = max(50 * 1024 * 1024, MAX_XLSX_UNCOMPRESSED_BYTES)
        try:
            with zipfile.ZipFile(io.BytesIO(raw_bytes), "r") as zf:
                infos = zf.infolist()
                if len(infos) > MAX_XLSX_ENTRIES:
                    raise HTTPException(status_code=400, detail="Tệp Excel .xlsx có cấu trúc bất thường (quá nhiều mục nén).")
                total_uncompressed = 0
                total_actual_uncompressed = 0
                for info in infos:
                    total_uncompressed += max(0, int(info.file_size or 0))
                    if info.compress_size and info.file_size and (info.file_size / info.compress_size) > MAX_XLSX_COMPRESSION_RATIO:
                        raise HTTPException(status_code=413, detail="Tệp Excel .xlsx có tỷ lệ nén bất thường (bị từ chối để bảo vệ máy chủ).")
                    if total_uncompressed > MAX_XLSX_UNCOMPRESSED_BYTES:
                        raise HTTPException(status_code=413, detail="Tổng dung lượng giải nén tệp .xlsx vượt quá giới hạn 25MB.")
                    if info.is_dir():
                        continue
                    with zf.open(info, "r") as member_stream:
                        while True:
                            chunk = member_stream.read(262144)
                            if not chunk:
                                break
                            total_actual_uncompressed += len(chunk)
                            if total_actual_uncompressed > max_actual_uncompressed:
                                raise HTTPException(
                                    status_code=413,
                                    detail="Tổng dung lượng giải nén thực tế tệp .xlsx vượt quá giới hạn 50MB.",
                                )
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
            return _collect_parsed_rows(ws.iter_rows(values_only=True), "Excel")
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
        if "\x00" in text_data:
            raise HTTPException(
                status_code=400,
                detail="Tệp CSV chứa ký tự NUL (\\x00) không hợp lệ. Vui lòng kiểm tra lại định dạng tệp.",
            )
        try:
            return _collect_parsed_rows(csv.reader(io.StringIO(text_data)), "CSV")
        except (csv.Error, ValueError) as exc:
            raise HTTPException(
                status_code=400,
                detail="Tệp CSV không đúng định dạng hoặc chứa ký tự không hợp lệ (VD: byte NUL).",
            ) from exc
    else:
        raise HTTPException(
            status_code=400,
            detail="Chỉ hỗ trợ file Excel (.xlsx) hoặc CSV (.csv). Nếu đang dùng .xls cũ, hãy lưu lại thành .xlsx trong Excel.",
        )


def _apply_users_export_filters(query, payload: AdminUsersExportRequest):
    """Applies Admin account export filters and deterministic ordering."""
    if payload.role and payload.role.strip() and payload.role.strip().lower() != "all":
        query = query.filter(User.role == payload.role.strip().lower())
    if payload.cohort and payload.cohort.strip() and payload.cohort.strip().lower() != "all":
        cohort_val = payload.cohort.strip()
        cohort_prefix = f"{escape_like(cohort_val)}%"
        query = query.filter(
            or_(
                User.cohort == cohort_val,
                and_(
                    or_(User.cohort.is_(None), User.cohort == ""),
                    or_(
                        User.student_code.ilike(cohort_prefix, escape="\\"),
                        User.class_name.ilike(cohort_prefix, escape="\\"),
                    ),
                ),
            )
        )
    if payload.class_name and payload.class_name.strip() and payload.class_name.strip().lower() != "all":
        query = query.filter(User.class_name == payload.class_name.strip())
    if payload.faculty and payload.faculty.strip() and payload.faculty.strip().lower() != "all":
        query = query.filter(User.faculty == payload.faculty.strip())
    if payload.is_active is not None:
        query = query.filter(User.is_active == bool(payload.is_active))
    if payload.has_face is True:
        query = query.filter(
            User.id.in_(db_sub := query.session.query(StudentFaceProfile.user_id))
        )
        _ = db_sub
    elif payload.has_face is False:
        query = query.filter(
            ~User.id.in_(query.session.query(StudentFaceProfile.user_id))
        )
    if payload.search and payload.search.strip():
        s = f"%{escape_like(payload.search.strip())}%"
        query = query.filter(
            or_(
                User.username.ilike(s, escape="\\"),
                User.full_name.ilike(s, escape="\\"),
                User.email.ilike(s, escape="\\"),
                User.student_code.ilike(s, escape="\\"),
                User.class_name.ilike(s, escape="\\"),
            )
        )
    sort_key = (payload.sort_by or "default").strip().lower()
    if sort_key == "name_asc":
        query = query.order_by(User.full_name.asc(), User.id.asc())
    elif sort_key == "name_desc":
        query = query.order_by(User.full_name.desc(), User.id.asc())
    elif sort_key == "code_asc":
        query = query.order_by(User.student_code.asc(), User.username.asc(), User.id.asc())
    elif sort_key == "code_desc":
        query = query.order_by(User.student_code.desc(), User.username.desc(), User.id.asc())
    elif sort_key == "role":
        query = query.order_by(User.role.asc(), User.full_name.asc(), User.id.asc())
    elif sort_key == "created_at_asc":
        query = query.order_by(User.created_at.asc(), User.id.asc())
    else:
        query = query.order_by(User.created_at.desc(), User.id.asc())
    return query


def _sort_exported_users(users: List[User], sort_by: Optional[str]) -> List[User]:
    sort_key = (sort_by or "default").strip().lower()
    if sort_key == "name_asc":
        return sorted(users, key=lambda u: ((u.full_name or "").lower(), u.id))
    if sort_key == "name_desc":
        return sorted(users, key=lambda u: ((u.full_name or "").lower(), u.id), reverse=True)
    if sort_key == "code_asc":
        return sorted(users, key=lambda u: ((u.student_code or u.username or "").lower(), u.id))
    if sort_key == "code_desc":
        return sorted(users, key=lambda u: ((u.student_code or u.username or "").lower(), u.id), reverse=True)
    if sort_key == "role":
        return sorted(users, key=lambda u: (u.role or "", (u.full_name or "").lower(), u.id))
    if sort_key == "created_at_asc":
        return sorted(users, key=lambda u: (u.created_at or datetime.min, u.id))
    return sorted(users, key=lambda u: (u.created_at or datetime.min, u.id), reverse=True)


def _build_user_export_row(
    u: User,
    *,
    has_face: bool,
    temp_password: Optional[str] = None,
) -> dict:
    is_student = u.role == "student"
    return {
        "account_code": u.student_code or u.username,
        "full_name": u.full_name or "",
        "email": u.email or "",
        "class_name": (u.class_name or "") if is_student else "",
        "cohort": (u.cohort or "") if is_student else "",
        "faculty": u.faculty or u.management_scope or "",
        "role_label": _ROLE_LABELS_VN.get(u.role, u.role),
        "account_status": "Hoạt động" if bool(u.is_active) else "Đã khóa",
        "password_status": "Chờ đổi lần đầu" if bool(u.must_change_password) else "Đã thiết lập",
        "face_status": ("Đã có ảnh" if has_face else "Chưa có ảnh") if is_student else "Không áp dụng",
        "note": "",
        "temp_password": temp_password or "",
    }


def _build_users_csv_bytes(rows: List[dict], *, include_temp_password: bool) -> io.BytesIO:
    headers = [
        "STT",
        "Họ và tên",
        "Mã sinh viên",
        "Khoa",
        "Lớp",
        "Vai trò",
        "Mật khẩu",
    ]
    text_buf = io.StringIO()
    writer = csv.writer(text_buf)
    writer.writerow([sanitize_excel_cell(h) for h in headers])
    for idx, item in enumerate(rows, start=1):
        raw_row = [
            idx,
            item["full_name"],
            item["account_code"],
            item["faculty"],
            item["class_name"],
            item["role_label"],
            item["temp_password"] if include_temp_password else "",
        ]
        writer.writerow([sanitize_excel_cell(v) for v in raw_row])
    raw_bytes = ("\ufeff" + text_buf.getvalue()).encode("utf-8")
    return io.BytesIO(raw_bytes)


@router.post("/users/export")
def export_users_admin(
    payload: AdminUsersExportRequest,
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """
    Exports Admin user accounts in one of 3 modes (.xlsx / .csv):
    - `handover_initial` (default, read-only, <=5000 rows): decrypts AES-256-GCM initial one-time password for
      unactivated non-admin accounts; masks activated, legacy, and admin accounts.
    - `reset_handover` (<=500 rows, confirm_reset=true): hashes new 12-char OTPs BEFORE acquiring FOR UPDATE locks,
      optionally skipping already-activated users (`skip_activated=True`), stores encrypted initial password, and revokes old sessions.
    - `directory` (read-only, <=5000 rows): directory export without password column.
    Strictly CWE-1236 safe, rate-limited, Cache-Control: no-store, never leaks password_hash/face_encoding/token_version.
    """
    _USER_EXPORT_LIMITER.consume(
        current_user.id,
        "Bạn xuất danh sách tài khoản quá nhiều lần liên tiếp (tối đa 15 lần / 5 phút). Vui lòng thử lại sau.",
    )

    is_reset = payload.mode == "reset_handover"
    is_initial_handover = payload.mode == "handover_initial"
    include_temp_password = is_reset or is_initial_handover
    if is_reset and not bool(payload.confirm_reset):
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Vui lòng xác nhận đặt lại mật khẩu (confirm_reset=true) trước khi xuất phiếu bàn giao.",
        )

    explicit_ids = [uid.strip() for uid in (payload.user_ids or []) if uid and uid.strip()]
    explicit_ids_unique = list(dict.fromkeys(explicit_ids))
    actor_id = current_user.id
    now_vn = vn_now()
    export_rows: List[dict] = []

    if is_reset:
        # Step 1 (Non-locking pre-fetch): resolve candidate IDs, roles, must_change_password and pre-hash OTPs BEFORE locks
        if explicit_ids_unique:
            if len(explicit_ids_unique) > 500:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Mỗi lần xuất phiếu bàn giao đặt lại mật khẩu chỉ hỗ trợ tối đa 500 tài khoản.",
                )
            pre_rows = (
                db.query(User.id, User.role, User.must_change_password)
                .filter(User.id.in_(explicit_ids_unique))
                .all()
            )
            candidate_ids = [r.id for r in pre_rows]
        else:
            pre_rows = (
                _apply_users_export_filters(
                    db.query(User.id, User.role, User.must_change_password),
                    payload,
                )
                .limit(501)
                .all()
            )
            if len(pre_rows) > 500:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Mỗi lần xuất phiếu bàn giao đặt lại mật khẩu chỉ hỗ trợ tối đa 500 tài khoản. Vui lòng thu hẹp bộ lọc.",
                )
            candidate_ids = [r.id for r in pre_rows]

        if not candidate_ids:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Không tìm thấy tài khoản nào phù hợp để xuất.",
            )
        if any(r.role == "admin" or r.id == actor_id for r in pre_rows):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Không cho phép đặt lại mật khẩu tài khoản Quản trị viên hoặc tài khoản đang đăng nhập.",
            )

        skip_activated = bool(payload.skip_activated)
        pre_reset_ids = [
            r.id
            for r in pre_rows
            if (not skip_activated) or bool(r.must_change_password)
        ]
        pre_plain_list = [generate_safe_temp_password(12) for _ in pre_reset_ids]
        # Release any implicit read transaction before CPU-heavy bcrypt hashing
        db.rollback()
        pre_hash_list = _hash_passwords_batch(pre_plain_list) if pre_plain_list else []
        pre_creds_by_id: Dict[str, Tuple[str, str]] = {
            uid: (pw_plain, pw_hash)
            for uid, pw_plain, pw_hash in zip(pre_reset_ids, pre_plain_list, pre_hash_list)
        }

        # Step 2 (Short atomic lock): reset snapshot and acquire deterministic ORDER BY User.id FOR UPDATE
        db.rollback()
        lock_ids = sorted(set(candidate_ids) | {actor_id})
        locked_users = (
            db.query(User)
            .options(undefer(User.initial_password_enc))
            .filter(User.id.in_(lock_ids))
            .order_by(User.id)
            .populate_existing()
            .with_for_update()
            .all()
        )
        locked_by_id = {u.id: u for u in locked_users}
        locked_actor = _assert_locked_admin_actor(locked_by_id.get(actor_id))

        target_users = [locked_by_id[uid] for uid in candidate_ids if uid in locked_by_id]
        if not target_users:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Không tìm thấy tài khoản nào phù hợp để xuất.",
            )
        if len(target_users) > 500:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Mỗi lần xuất phiếu bàn giao đặt lại mật khẩu chỉ hỗ trợ tối đa 500 tài khoản.",
            )
        if any(u.role == "admin" or u.id == locked_actor.id for u in target_users):
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Không cho phép đặt lại mật khẩu tài khoản Quản trị viên hoặc tài khoản đang đăng nhập.",
            )

        target_users = _sort_exported_users(target_users, payload.sort_by)
        target_ids = [u.id for u in target_users]
        face_uids = {
            r[0]
            for r in db.query(StudentFaceProfile.user_id)
            .filter(StudentFaceProfile.user_id.in_(target_ids))
            .all()
        }

        now_utc = datetime.now(timezone.utc).replace(tzinfo=None)
        reset_user_ids: List[str] = []
        skipped_activated_count = 0

        for u in target_users:
            if skip_activated and not bool(u.must_change_password):
                skipped_activated_count += 1
                export_rows.append(
                    _build_user_export_row(
                        u,
                        has_face=(u.id in face_uids),
                        temp_password="Đã tự đổi mật khẩu",
                    )
                )
                continue

            pre_cred = pre_creds_by_id.get(u.id)
            if pre_cred is None:
                # Concurrent must_change_password flip between Step 1 & Step 2:
                # never run bcrypt while holding FOR UPDATE locks on up to 500 rows.
                dec_pw = (
                    decrypt_initial_password(u.initial_password_enc, u.id)
                    if u.initial_password_enc
                    else None
                )
                export_rows.append(
                    _build_user_export_row(
                        u,
                        has_face=(u.id in face_uids),
                        temp_password=dec_pw or "Cần dùng chế độ Cấp lại MK",
                    )
                )
                continue
            pw_plain, pw_hash = pre_cred

            u.password_hash = pw_hash
            u.initial_password_enc = encrypt_initial_password(pw_plain, u.id)
            u.must_change_password = True
            u.token_version = int(u.token_version or 1) + 1
            reset_user_ids.append(u.id)
            export_rows.append(
                _build_user_export_row(
                    u,
                    has_face=(u.id in face_uids),
                    temp_password=pw_plain,
                )
            )

        if reset_user_ids:
            db.query(RefreshToken).filter(
                RefreshToken.user_id.in_(reset_user_ids),
                RefreshToken.revoked_at.is_(None),
            ).update({RefreshToken.revoked_at: now_utc}, synchronize_session=False)

        audit_detail = (
            f"Định dạng: {payload.format.upper()} | Đặt lại MK dùng 1 lần: {len(reset_user_ids)}"
            + (f" | Giữ nguyên đã kích hoạt: {skipped_activated_count}" if skip_activated else "")
            + " | Đã thu hồi phiên cũ các TK được đặt lại."
        )
        record_audit_log(
            db,
            locked_actor,
            action="Đặt lại MK & xuất phiếu bàn giao tài khoản",
            target=f"{len(target_users)} tài khoản",
            detail=audit_detail,
        )
        db.commit()
    elif is_initial_handover:
        if explicit_ids_unique:
            users_q = (
                db.query(User)
                .options(joinedload(User.face_profile), undefer(User.initial_password_enc))
                .filter(User.id.in_(explicit_ids_unique))
            )
            target_users = _sort_exported_users(users_q.all(), payload.sort_by)
        else:
            users_q = _apply_users_export_filters(
                db.query(User).options(joinedload(User.face_profile), undefer(User.initial_password_enc)),
                payload,
            ).limit(5001)
            target_users = users_q.all()
            if len(target_users) > 5000:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Danh sách xuất vượt quá giới hạn tối đa 5.000 tài khoản. Vui lòng thu hẹp bộ lọc.",
                )

        if not target_users:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Không tìm thấy tài khoản nào phù hợp để xuất.",
            )

        for u in target_users:
            if u.role == "admin":
                pw_col = "Không xuất MK Quản trị viên"
            elif not bool(u.must_change_password):
                pw_col = "Đã tự đổi mật khẩu"
            else:
                dec_pw = (
                    decrypt_initial_password(u.initial_password_enc, u.id)
                    if u.initial_password_enc
                    else None
                )
                pw_col = dec_pw if dec_pw else "Cần dùng chế độ Cấp lại MK"

            export_rows.append(
                _build_user_export_row(
                    u,
                    has_face=(u.face_profile is not None),
                    temp_password=pw_col,
                )
            )

        record_audit_log(
            db,
            current_user,
            action="Xuất phiếu bàn giao tài khoản (kèm MK ban đầu)",
            target=f"{len(target_users)} tài khoản",
            detail=f"Chế độ: Phiếu bàn giao MK ban đầu (chỉ đọc) | Định dạng: {payload.format.upper()}.",
        )
        db.commit()
    else:
        if explicit_ids_unique:
            users_q = (
                db.query(User)
                .options(joinedload(User.face_profile))
                .filter(User.id.in_(explicit_ids_unique))
            )
            target_users = _sort_exported_users(users_q.all(), payload.sort_by)
        else:
            users_q = _apply_users_export_filters(
                db.query(User).options(joinedload(User.face_profile)),
                payload,
            ).limit(5001)
            target_users = users_q.all()
            if len(target_users) > 5000:
                raise HTTPException(
                    status_code=status.HTTP_400_BAD_REQUEST,
                    detail="Danh sách xuất vượt quá giới hạn tối đa 5.000 tài khoản. Vui lòng thu hẹp bộ lọc.",
                )

        if not target_users:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Không tìm thấy tài khoản nào phù hợp để xuất.",
            )

        for u in target_users:
            export_rows.append(
                _build_user_export_row(
                    u,
                    has_face=(u.face_profile is not None),
                    temp_password=None,
                )
            )

        record_audit_log(
            db,
            current_user,
            action="Xuất danh sách tài khoản",
            target=f"{len(target_users)} tài khoản",
            detail=f"Chế độ: Danh bạ (chỉ đọc) | Định dạng: {payload.format.upper()}.",
        )
        db.commit()

    stamp = now_vn.strftime("%Y%m%d_%H%M%S")
    prefix = "danh_sach_tai_khoan_ban_giao" if include_temp_password else "danh_sach_tai_khoan"
    if payload.format == "csv":
        buf = _build_users_csv_bytes(export_rows, include_temp_password=include_temp_password)
        media_type = "text/csv; charset=utf-8"
        filename = f"{prefix}_{stamp}.csv"
    else:
        title_hint = f"Xuất lúc {now_vn.strftime('%d/%m/%Y %H:%M')} | Tổng {len(export_rows)} tài khoản"
        buf = build_users_handover_workbook(
            export_rows,
            include_temp_password=include_temp_password,
            title_hint=title_hint,
            is_reset_handover=is_reset,
        )
        media_type = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
        filename = f"{prefix}_{stamp}.xlsx"

    return StreamingResponse(
        buf,
        media_type=media_type,
        headers={
            "Content-Disposition": f'attachment; filename="{filename}"',
            "Cache-Control": "no-store",
        },
    )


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


def _execute_bulk_import_users_sync(
    filename: str,
    raw_bytes: bytes,
    actor_id: str,
) -> BulkUserImportResponse:
    """Runs Excel/CSV parsing, bcrypt hashing, and MySQL batch inserts off the asyncio event loop."""
    parsed_rows = _parse_user_rows_from_file(filename, raw_bytes)
    if not parsed_rows:
        raise HTTPException(status_code=400, detail="Không tìm thấy dòng dữ liệu nào hợp lệ trong file.")

    db = SessionLocal()
    try:
        actor = db.query(User).filter(User.id == actor_id).first()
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

            if (
                not re.match(r"^[a-zA-Z0-9._-]{3,50}$", username_lower)
                or not re.match(r"^[^@\s]+@[^@\s]+\.[^@\s]+$", email_lower)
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
                        message="Tên đăng nhập hoặc Email sai định dạng (username 3–50 ký tự [a-zA-Z0-9._-], email hợp lệ).",
                    )
                )
                continue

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
                or username_lower.upper() in seen_codes
                or email_lower in seen_emails
                or (
                    student_code_upper
                    and (
                        student_code_upper in seen_codes
                        or student_code_upper.lower() in seen_usernames
                    )
                )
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

            temp_pwd = generate_safe_temp_password(12)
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
            hashes = _hash_passwords_batch([spec["temp_pwd"] for spec in pending_specs])
            for spec, pwd_hash in zip(pending_specs, hashes):
                uid = str(uuid.uuid4())
                new_u = User(
                    id=uid,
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
                    initial_password_enc=encrypt_initial_password(spec["temp_pwd"], uid),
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
            # Security fix: re-verify acting admin with shared row lock right before committing
            locked_actor = (
                db.query(User)
                .filter(User.id == actor_id)
                .populate_existing()
                .with_for_update(read=True)
                .first()
            )
            locked_actor = _assert_locked_admin_actor(locked_actor)
            record_audit_log(
                db,
                locked_actor,
                action="Nhập tài khoản hàng loạt (Excel/CSV)",
                target=filename or "bulk_users",
                detail=f"Tạo mới: {created_count} | Trùng bỏ qua: {skipped_count} | Lỗi: {error_count} (Tổng {len(parsed_rows)} dòng).",
            )
            db.commit()
        else:
            db.rollback()

        # Prioritize error & skipped rows first so large imports never hide failures beyond items[:200]
        status_rank = {"error": 0, "skipped_duplicate": 1, "created": 2}
        sorted_items = sorted(items, key=lambda item: (status_rank.get(item.status, 3), item.row_number))
        return BulkUserImportResponse(
            total_rows=len(parsed_rows),
            created_count=created_count,
            skipped_count=skipped_count,
            error_count=error_count,
            items=sorted_items[:200],
            created_credentials=created_credentials,
        )
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()


@router.post("/users/import", response_model=BulkUserImportResponse)
async def bulk_import_users(
    response: Response,
    file: UploadFile = File(...),
    current_user: User = Depends(require_role(["admin"])),
):
    """
    Fast bulk account creation from Excel (.xlsx) or CSV (.csv) file (SEC-H05):
    - Disallows creating 'admin' accounts via bulk import.
    - Generates cryptographically random temporary passwords per account and returns
      `created_credentials` for secure distribution (`must_change_password=True`).
    - Offloads Excel parsing, bcrypt hashing, and synchronous DB batch inserts to a worker threadpool
      with a dedicated SessionLocal so the asyncio event loop (Kiosk QR) stays responsive.
    """
    try:
        raw_bytes = await file.read(MAX_BULK_IMPORT_BYTES + 1)
    finally:
        await file.close()

    if not raw_bytes:
        raise HTTPException(status_code=400, detail="Tệp tải lên bị trống.")
    if len(raw_bytes) > MAX_BULK_IMPORT_BYTES:
        raise HTTPException(status_code=413, detail="Dung lượng file Excel/CSV vượt quá giới hạn 10MB.")

    result = await run_in_threadpool(
        _execute_bulk_import_users_sync,
        file.filename or "upload.xlsx",
        raw_bytes,
        current_user.id,
    )
    response.headers["Cache-Control"] = "no-store"
    return result


@router.post("/users/bulk-action", response_model=BulkActionResponse)
def bulk_action_users(
    payload: AdminUsersBulkActionRequest,
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """Performs bulk delete / lock / unlock on user accounts (sorted FOR UPDATE, max 500 IDs)."""
    actor_id = current_user.id
    unique_ids = sorted(set(payload.user_ids))
    # Reset REPEATABLE READ snapshot before acquiring User FOR UPDATE locks
    db.rollback()
    active_admin_ids: set[str] = set()
    active_btc_ids: set[str] = set()
    if payload.action in ("delete", "lock"):
        # Global lock order Step 1: User (ORDER BY id) covering targets + actor + all active admins & BTCs
        users_map, active_admin_ids, active_btc_ids, locked_actor = _lock_active_privileged_roles_or_fail(
            db,
            unique_ids,
            actor_id=actor_id,
        )
        current_user = locked_actor
    else:
        lock_ids = sorted(set(unique_ids) | {actor_id})
        locked_users = (
            db.query(User)
            .filter(User.id.in_(lock_ids))
            .order_by(User.id)
            .populate_existing()
            .with_for_update()
            .all()
        )
        locked_by_id = {u.id: u for u in locked_users}
        current_user = _assert_locked_admin_actor(locked_by_id.get(actor_id))
        users_map = {uid: locked_by_id[uid] for uid in unique_ids if uid in locked_by_id}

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
    deletable_users: List[User] = []
    affected_event_ids: List[str] = []
    locked_events: List[Event] = []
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
                        reason=_LAST_ADMIN_ERROR,
                    )
                )
                continue
            if user.role == "btc" and user.id in active_btc_ids and len(active_btc_ids) <= 1:
                skipped.append(
                    BulkActionSkippedItem(
                        id=user.id,
                        label=label,
                        reason=_LAST_BTC_ERROR,
                    )
                )
                continue

            active_admin_ids.discard(user.id)
            active_btc_ids.discard(user.id)
            deletable_users.append(user)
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
                        reason=_LAST_ADMIN_ERROR,
                    )
                )
                continue
            if user.role == "btc" and user.id in active_btc_ids and len(active_btc_ids) <= 1:
                skipped.append(
                    BulkActionSkippedItem(
                        id=user.id,
                        label=label,
                        reason=_LAST_BTC_ERROR,
                    )
                )
                continue
            user.is_active = False
            user.token_version = int(user.token_version or 1) + 1
            active_admin_ids.discard(user.id)
            active_btc_ids.discard(user.id)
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

    freed_waitlist_event_ids: List[str] = []
    if payload.action == "lock" and succeeded_ids:
        now_utc_lock = datetime.now(timezone.utc).replace(tzinfo=None)
        db.query(RefreshToken).filter(
            RefreshToken.user_id.in_(succeeded_ids),
            RefreshToken.revoked_at.is_(None),
        ).update({RefreshToken.revoked_at: now_utc_lock}, synchronize_session=False)
        locked_student_ids = [
            uid for uid in succeeded_ids if uid in users_map and users_map[uid].role == "student"
        ]
        if locked_student_ids:
            freed_waitlist_event_ids.extend(_release_upcoming_student_seats(db, locked_student_ids, vn_now()))

    if payload.action == "delete" and deletable_users:
        deletable_ids = [u.id for u in deletable_users]
        # Query organized & registered/waitlisted events non-locking, then acquire Event (ORDER BY id) FOR UPDATE
        # BEFORE re-attributing Event.organizer_id, touching Attendance/MakeupRequest/EventRegistration, or deleting User rows.
        organized_event_ids = {
            row[0]
            for row in db.query(Event.id)
            .filter(Event.organizer_id.in_(deletable_ids))
            .all()
        }
        reg_event_rows = (
            db.query(EventRegistration.event_id, EventRegistration.status)
            .filter(
                EventRegistration.user_id.in_(deletable_ids),
                EventRegistration.status.in_(("registered", "waitlisted")),
            )
            .distinct()
            .all()
        )
        affected_event_ids = sorted({row[0] for row in reg_event_rows if row[1] == "registered"})
        waitlist_event_ids = {row[0] for row in reg_event_rows if row[1] == "waitlisted"}
        all_event_ids = sorted(organized_event_ids | set(affected_event_ids) | waitlist_event_ids)
        all_locked_events = _lock_affected_events(db, all_event_ids)
        affected_event_id_set = set(affected_event_ids)
        locked_events = [ev for ev in all_locked_events if ev.id in affected_event_id_set]
        # Shared BTC workspace: preserve events by re-attributing FK organizer_id to acting admin (keeping organizer_name label)
        if organized_event_ids:
            db.query(Event).filter(Event.organizer_id.in_(deletable_ids)).update(
                {Event.organizer_id: current_user.id},
                synchronize_session=False,
            )
        for user in deletable_users:
            files_to_cleanup.extend(
                collect_user_files_for_cleanup(db, user.id, fp_map.get(user.id))
            )
            clear_user_reviewer_refs(db, user.id)
            db.delete(user)
            cache_invalidate_ids.append(user.id)
            succeeded_ids.append(user.id)

    action_meta = {
        "delete": ("Xóa tài khoản hàng loạt", "xóa"),
        "lock": ("Khóa tài khoản hàng loạt", "khóa"),
        "unlock": ("Mở khóa tài khoản hàng loạt", "mở khóa"),
    }
    audit_action, verb = action_meta[payload.action]

    try:
        if succeeded_ids:
            if payload.action == "delete" and locked_events:
                db.flush()
                _sync_locked_events(db, locked_events)
            record_audit_log(
                db,
                current_user,
                action=audit_action,
                target=f"{len(succeeded_ids)} tài khoản",
                detail=f"Thành công: {len(succeeded_ids)} | Bỏ qua: {len(skipped)}",
            )
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(
            status_code=409,
            detail="Không thể hoàn tất thao tác hàng loạt vì còn dữ liệu liên quan đang tham chiếu.",
        )

    if payload.action == "delete":
        for uid in cache_invalidate_ids:
            invalidate_embedding_cache(uid)
        for url in files_to_cleanup:
            delete_uploaded_file(url)
        if affected_event_ids:
            promote_waitlist_for_events(db, affected_event_ids)
    elif freed_waitlist_event_ids:
        promote_waitlist_for_events(db, freed_waitlist_event_ids)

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

    actor_id = current_user.id
    # LOGIC-04: Block Admin from locking, demoting, or changing password of themselves via admin panel
    if user_id == actor_id:
        if new_password:
            raise HTTPException(
                status_code=400,
                detail="Không thể tự đổi mật khẩu qua trang quản trị. Vui lòng sử dụng /auth/change-password.",
            )
        if update_data.get("is_active") is False:
            raise HTTPException(status_code=400, detail="Không thể tự khóa tài khoản đang đăng nhập.")
        if "role" in update_data and update_data["role"] != "admin":
            raise HTTPException(status_code=400, detail="Không thể tự hạ quyền quản trị của chính mình.")

    # Reset REPEATABLE READ snapshot before acquiring User FOR UPDATE locks
    db.rollback()
    # Global lock order Step 1: User (ORDER BY id) — ONE sorted query prevents User self-deadlock
    may_lose_active_admin = (
        update_data.get("is_active") is False
        or ("role" in update_data and update_data["role"] != "admin")
    )
    may_lose_active_btc = (
        update_data.get("is_active") is False
        or ("role" in update_data and update_data["role"] != "btc")
    )
    if may_lose_active_admin or may_lose_active_btc:
        users_map, _, _, locked_actor = _lock_active_privileged_roles_or_fail(
            db,
            [user_id],
            actor_id=actor_id,
            enforce_admin_loss_for=({user_id} if may_lose_active_admin else None),
            enforce_btc_loss_for=({user_id} if may_lose_active_btc else None),
        )
        current_user = locked_actor
        user = users_map.get(user_id)
    else:
        lock_ids = sorted({user_id, actor_id})
        locked_users = (
            db.query(User)
            .filter(User.id.in_(lock_ids))
            .order_by(User.id)
            .populate_existing()
            .with_for_update()
            .all()
        )
        locked_by_id = {u.id: u for u in locked_users}
        current_user = _assert_locked_admin_actor(locked_by_id.get(actor_id))
        user = locked_by_id.get(user_id)

    if not user:
        raise HTTPException(status_code=404, detail="Không tìm thấy người dùng.")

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

    effective_role = update_data.get("role", user.role)
    if "student_code" in update_data:
        if effective_role != "student":
            update_data["student_code"] = None
        else:
            raw_sc = update_data["student_code"]
            cleaned_sc = raw_sc.strip().upper() if raw_sc and raw_sc.strip() else None
            if cleaned_sc:
                dup_sc = (
                    db.query(User.id)
                    .filter(
                        or_(
                            User.student_code == cleaned_sc,
                            User.username == cleaned_sc.lower(),
                        ),
                        User.id != user.id,
                    )
                    .first()
                )
                if dup_sc:
                    raise HTTPException(status_code=409, detail="Mã sinh viên này đã thuộc về tài khoản khác.")
            update_data["student_code"] = cleaned_sc

    old_role = user.role
    old_full_name = user.full_name
    revoke_sessions = False
    removed_face_url: Optional[str] = None
    freed_seat_event_ids: List[str] = []
    if new_password:
        target_role = update_data.get("role") or user.role
        user.password_hash = get_password_hash(new_password)
        user.must_change_password = True
        if target_role != "admin":
            user.initial_password_enc = encrypt_initial_password(new_password, user.id)
        else:
            user.initial_password_enc = None
        revoke_sessions = True
    if update_data.get("is_active") is False and user.is_active:
        revoke_sessions = True
        if user.role == "student" and update_data.get("role", user.role) == "student":
            freed_seat_event_ids.extend(_release_upcoming_student_seats(db, [user.id], vn_now()))
    if "role" in update_data and update_data["role"] != user.role:
        new_role = update_data["role"]
        # Never retain reversible initial passwords when promoting an account to Admin
        if new_role == "admin":
            user.initial_password_enc = None
        # Shared BTC workspace: when demoting BTC/Admin to student, lock organized events in ascending Event.id order first
        if new_role == "student":
            organized_event_ids = sorted(
                {
                    row[0]
                    for row in db.query(Event.id)
                    .filter(Event.organizer_id == user.id)
                    .all()
                }
            )
            if organized_event_ids:
                _lock_affected_events(db, organized_event_ids)
                db.query(Event).filter(Event.organizer_id == user.id).update(
                    {Event.organizer_id: current_user.id},
                    synchronize_session=False,
                )

        revoke_sessions = True
        if new_role != "student":
            update_data["student_code"] = None
            if old_role == "student":
                now_vn = vn_now()
                # Cancel any pending waitlist entries for this student when promoted to BTC/Admin
                db.query(EventRegistration).filter(
                    EventRegistration.user_id == user.id,
                    EventRegistration.status == "waitlisted",
                ).update(
                    {EventRegistration.status: "cancelled", EventRegistration.waitlisted_at: None},
                    synchronize_session=False,
                )
                # Global lock order: Event (ORDER BY id) -> EventRegistration -> Attendance -> MakeupRequest
                affected_event_ids = sorted(
                    {
                        row[0]
                        for row in db.query(EventRegistration.event_id)
                        .filter(
                            EventRegistration.user_id == user.id,
                            EventRegistration.status == "registered",
                        )
                        .distinct()
                        .all()
                    }
                )
                if affected_event_ids:
                    locked_events = _lock_affected_events(db, affected_event_ids)
                    event_by_id = {ev.id: ev for ev in locked_events}
                    active_regs = (
                        db.query(EventRegistration)
                        .filter(
                            EventRegistration.user_id == user.id,
                            EventRegistration.event_id.in_(affected_event_ids),
                            EventRegistration.status == "registered",
                        )
                        .order_by(EventRegistration.event_id, EventRegistration.id)
                        .with_for_update()
                        .all()
                    )
                    if active_regs:
                        attended_event_ids = {
                            row[0]
                            for row in db.query(Attendance.event_id)
                            .filter(
                                Attendance.user_id == user.id,
                                Attendance.event_id.in_([r.event_id for r in active_regs]),
                            )
                            .with_for_update()
                            .all()
                        }
                        touched_events: List[Event] = []
                        touched_ids: Set[str] = set()
                        for reg in active_regs:
                            ev = event_by_id.get(reg.event_id)
                            if not ev:
                                continue
                            if compute_effective_status(ev, now_vn) in ("ended", "cancelled") or reg.event_id in attended_event_ids:
                                continue
                            db.delete(reg)
                            if ev.id not in touched_ids:
                                touched_ids.add(ev.id)
                                touched_events.append(ev)
                        if touched_events:
                            db.flush()
                            _sync_locked_events(db, touched_events)
                            freed_seat_event_ids.extend([ev.id for ev in touched_events])

                # Close any pending attendance rows so BTC queues never retain face-less items after role change
                pending_atts = (
                    db.query(Attendance)
                    .filter(
                        Attendance.user_id == user.id,
                        Attendance.validation_status == "PENDING_REVIEW",
                    )
                    .with_for_update()
                    .all()
                )
                for att in pending_atts:
                    att.validation_status = "REJECTED"
                    att.is_valid = False
                    att.reviewer_id = current_user.id
                    att.reviewed_at = now_vn
                    att.note = "Tự động đóng do tài khoản đã chuyển đổi vai trò."

                # Close any pending makeup requests so BTC queues never retain orphaned requests
                pending_makeups = (
                    db.query(MakeupRequest)
                    .filter(
                        MakeupRequest.user_id == user.id,
                        MakeupRequest.status == "PENDING_REVIEW",
                    )
                    .with_for_update()
                    .all()
                )
                for mk in pending_makeups:
                    mk.status = "REJECTED"
                    mk.reviewer_id = current_user.id
                    mk.reviewed_at = now_vn
                    mk.review_note = "Tự động đóng do tài khoản đã chuyển đổi vai trò."

                update_data["class_name"] = None
                update_data["cohort"] = None
                update_data["faculty"] = None

            # Cleanly remove student face profile when promoting/changing student -> btc/admin
            fp = (
                db.query(StudentFaceProfile)
                .filter(StudentFaceProfile.user_id == user.id)
                .populate_existing()
                .with_for_update()
                .first()
            )
            if fp:
                removed_face_url = fp.image_url
                db.delete(fp)
            user.face_encoding = None
            user.face_registered_at = None
            if removed_face_url and user.avatar_url == removed_face_url:
                user.avatar_url = None
        elif new_role == "student" and not user.student_code and "student_code" not in update_data:
            candidate_sc = (user.username or "").strip().upper()
            if (
                candidate_sc
                and len(candidate_sc) <= 20
                and not db.query(User.id)
                .filter(
                    or_(
                        User.student_code == candidate_sc,
                        User.username == candidate_sc.lower(),
                    ),
                    User.id != user.id,
                )
                .first()
            ):
                update_data["student_code"] = candidate_sc

    for field, val in update_data.items():
        setattr(user, field, val)

    # Sync denormalized Event.organizer_name when a BTC or Admin organizer's full_name changes
    if "full_name" in update_data and user.full_name != old_full_name and (
        old_role in ("btc", "admin") or user.role in ("btc", "admin")
    ):
        db.query(Event).filter(Event.organizer_id == user.id).update(
            {Event.organizer_name: user.full_name},
            synchronize_session=False,
        )

    # SEC-05: Increment token_version and revoke refresh tokens to invalidate existing sessions immediately
    if revoke_sessions:
        user.token_version = int(user.token_version or 1) + 1
        now_utc = datetime.now(timezone.utc).replace(tzinfo=None)
        db.query(RefreshToken).filter(
            RefreshToken.user_id == user.id,
            RefreshToken.revoked_at.is_(None),
        ).update({RefreshToken.revoked_at: now_utc}, synchronize_session=False)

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
    target_uid = user.id
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(
            status_code=409,
            detail="Dữ liệu cập nhật bị trùng lặp (Email hoặc Mã sinh viên đã tồn tại).",
        )
    if freed_seat_event_ids:
        promote_waitlist_for_events(db, freed_seat_event_ids)
    db.refresh(user)
    if removed_face_url:
        invalidate_embedding_cache(target_uid)
        delete_uploaded_file(removed_face_url)
    has_init_pw = (
        db.query(User.id)
        .filter(User.id == user.id, User.initial_password_enc.isnot(None))
        .first()
        is not None
    )
    return serialize_user(user, has_initial_password=has_init_pw)


@router.post("/users/{user_id}/reset-password", response_model=MessageResponse)
def reset_user_password(
    user_id: str,
    response: Response,
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """SEC-01: Resets password to a uniform 12-char readable one-time password for ALL roles (FOR UPDATE locked)."""
    actor_id = current_user.id
    if user_id == actor_id:
        raise HTTPException(
            status_code=400,
            detail="Không thể tự đặt lại mật khẩu tài khoản đang đăng nhập tại đây. Hãy dùng mục Hồ sơ cá nhân.",
        )

    # Pre-generate & hash 12-char OTP before acquiring User FOR UPDATE row locks
    default_pw = resolve_default_password("student", None, "")
    new_pw_hash = get_password_hash(default_pw)

    db.rollback()
    lock_ids = sorted({user_id, actor_id})
    locked_users = (
        db.query(User)
        .filter(User.id.in_(lock_ids))
        .order_by(User.id)
        .populate_existing()
        .with_for_update()
        .all()
    )
    locked_by_id = {u.id: u for u in locked_users}
    locked_actor = _assert_locked_admin_actor(locked_by_id.get(actor_id))
    user = locked_by_id.get(user_id)
    if not user:
        raise HTTPException(status_code=404, detail="Không tìm thấy người dùng.")
    if user.id == locked_actor.id:
        raise HTTPException(
            status_code=400,
            detail="Không thể tự đặt lại mật khẩu tài khoản đang đăng nhập tại đây. Hãy dùng mục Hồ sơ cá nhân.",
        )

    user_label = user.student_code or user.username
    user.password_hash = new_pw_hash
    # Never persist reversible initial passwords for Admin accounts (shown once in response only)
    user.initial_password_enc = (
        encrypt_initial_password(default_pw, user.id) if user.role != "admin" else None
    )
    user.must_change_password = True
    user.token_version = int(user.token_version or 1) + 1
    now_utc = datetime.now(timezone.utc).replace(tzinfo=None)
    db.query(RefreshToken).filter(
        RefreshToken.user_id == user.id,
        RefreshToken.revoked_at.is_(None),
    ).update({RefreshToken.revoked_at: now_utc}, synchronize_session=False)

    record_audit_log(
        db,
        locked_actor,
        action="Đặt lại mật khẩu dùng 1 lần",
        target=f"{user_label} ({user.full_name})",
        detail=f"Vai trò: {user.role} | Đã cấp mật khẩu dùng 1 lần, ép đổi khi đăng nhập lại và thu hồi phiên cũ.",
    )
    db.commit()
    response.headers["Cache-Control"] = "no-store"
    return MessageResponse(
        message=f"Đã đặt lại mật khẩu cho {user_label} (bắt buộc đổi ở lần đăng nhập kế tiếp).",
        data={
            "must_change_password": True,
            "temp_password": default_pw,
            "has_initial_password": user.role != "admin",
        },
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
    actor_id = current_user.id
    if user_id == actor_id:
        raise HTTPException(status_code=400, detail="Không thể tự xóa tài khoản đang đăng nhập.")

    # Reset REPEATABLE READ snapshot before acquiring User FOR UPDATE locks
    db.rollback()
    # Global lock order Step 1: User (ORDER BY id) covering target + actor + all active admins & BTCs
    users_map, _, _, locked_actor = _lock_active_privileged_roles_or_fail(
        db,
        [user_id],
        actor_id=actor_id,
        enforce_remaining_for={user_id},
    )
    current_user = locked_actor
    user = users_map.get(user_id)
    if not user:
        raise HTTPException(status_code=404, detail="Không tìm thấy người dùng.")

    # Global lock order Step 2: query organized & registered/waitlisted events non-locking, then lock ALL Event rows
    # in ascending Event.id order BEFORE updating Event.organizer_id, clearing reviewer refs, or deleting User.
    organized_event_ids = {
        row[0]
        for row in db.query(Event.id)
        .filter(Event.organizer_id == user.id)
        .all()
    }
    reg_event_rows = (
        db.query(EventRegistration.event_id, EventRegistration.status)
        .filter(
            EventRegistration.user_id == user.id,
            EventRegistration.status.in_(("registered", "waitlisted")),
        )
        .distinct()
        .all()
    )
    affected_event_ids = sorted({row[0] for row in reg_event_rows if row[1] == "registered"})
    waitlist_event_ids = {row[0] for row in reg_event_rows if row[1] == "waitlisted"}
    all_event_ids = sorted(organized_event_ids | set(affected_event_ids) | waitlist_event_ids)
    all_locked_events = _lock_affected_events(db, all_event_ids)
    affected_event_id_set = set(affected_event_ids)
    locked_events = [ev for ev in all_locked_events if ev.id in affected_event_id_set]

    # Shared BTC workspace: preserve events by re-attributing organizer_id FK to acting admin (keeping organizer_name label)
    if organized_event_ids:
        db.query(Event).filter(Event.organizer_id == user.id).update(
            {Event.organizer_id: current_user.id},
            synchronize_session=False,
        )

    # Capture ALL physical disk files owned by this user before cascade deletion (DEC-03a, LOGIC-05)
    files_to_cleanup = collect_user_files_for_cleanup(db, user.id, user.face_profile)

    label = user.student_code or user.username
    full_name = user.full_name
    email = user.email

    clear_user_reviewer_refs(db, user.id)

    try:
        db.delete(user)
        db.flush()
        if locked_events:
            _sync_locked_events(db, locked_events)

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
    if affected_event_ids:
        promote_waitlist_for_events(db, affected_event_ids)

    for url in files_to_cleanup:
        delete_uploaded_file(url)

    return MessageResponse(message=f"Đã xóa tài khoản {label} khỏi CSDL.")
