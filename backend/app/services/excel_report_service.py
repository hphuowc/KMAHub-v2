"""
KMA Hub — Excel (.xlsx) Report Generation Service (openpyxl)
File: backend/app/services/excel_report_service.py
"""

from datetime import datetime
import io
import re
from typing import Any, Dict, Iterable, List, Optional

from openpyxl import Workbook
from openpyxl.cell import WriteOnlyCell
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter

_FORMULA_PREFIXES = ("=", "+", "-", "@", "\t", "\r", "\n")
_FORMULA_START_CHARS = ("=", "+", "-", "@")
_ILLEGAL_XML_CHARS_RE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f]")

_HEADER_FILL = PatternFill(start_color="8B0000", end_color="8B0000", fill_type="solid")
_KMA_HEADER_FILL = PatternFill(start_color="9B1B1E", end_color="9B1B1E", fill_type="solid")
_HEADER_FONT = Font(name="Calibri", size=11, bold=True, color="FFFFFF")
_BODY_FONT = Font(name="Calibri", size=11, color="111827")
_ALT_ROW_FILL = PatternFill(start_color="F9FAFB", end_color="F9FAFB", fill_type="solid")
_THIN_SIDE = Side(style="thin", color="D1D5DB")
_CELL_BORDER = Border(left=_THIN_SIDE, right=_THIN_SIDE, top=_THIN_SIDE, bottom=_THIN_SIDE)

_STATUS_LABELS = {
    "upcoming": "Sắp diễn ra",
    "ongoing": "Đang diễn ra",
    "ended": "Đã kết thúc",
    "cancelled": "Đã hủy",
}

_REG_STATUS_LABELS = {
    "ATTENDED": "Hoàn thành",
    "PENDING": "Chờ duyệt",
    "ABSENT": "Vắng / Chưa đạt",
    "REGISTERED": "Đã đăng ký",
}


def sanitize_excel_cell(value: Any) -> Any:
    """
    Strips illegal XML 1.0 control characters (preventing openpyxl IllegalCharacterError)
    and prevents Excel/CSV formula injection (CWE-1236) using full Unicode `.lstrip()`.
    """
    if value is None:
        return ""
    if isinstance(value, str):
        cleaned = _ILLEGAL_XML_CHARS_RE.sub("", value)
        if cleaned and (
            cleaned[0] in _FORMULA_PREFIXES
            or cleaned.lstrip()[:1] in _FORMULA_START_CHARS
        ):
            return f"'{cleaned}"
        return cleaned
    return value


def _get_field(obj: Any, key: str, default: Any = "") -> Any:
    if isinstance(obj, dict):
        return obj.get(key, default)
    return getattr(obj, key, default)


def _fmt_dt(val: Any) -> str:
    if not val:
        return ""
    if isinstance(val, datetime):
        return val.strftime("%d/%m/%Y %H:%M")
    if isinstance(val, str):
        try:
            parsed = datetime.fromisoformat(val.replace("Z", "+00:00"))
            return parsed.strftime("%d/%m/%Y %H:%M")
        except ValueError:
            return val
    return str(val)


def _style_and_autosize_sheet(
    ws,
    headers: List[str],
    rows: List[List[Any]],
    center_cols: Optional[set[int]] = None,
    min_width: int = 10,
    max_width: int = 52,
    header_fill: Optional[PatternFill] = None,
) -> None:
    """Streams styled rows into a write-only worksheet with CWE-1236 formula sanitization."""
    center_set = center_cols or set()
    safe_headers = [sanitize_excel_cell(h) for h in headers]
    safe_rows = [[sanitize_excel_cell(v) for v in raw_row] for raw_row in rows]

    col_widths = [len(str(h)) for h in safe_headers]
    for safe_row in safe_rows:
        for col_idx, val in enumerate(safe_row):
            if col_idx >= len(col_widths):
                continue
            text_val = str(val) if val is not None else ""
            longest_line = max((len(line) for line in text_val.splitlines()), default=0)
            if longest_line > col_widths[col_idx]:
                col_widths[col_idx] = longest_line

    # In openpyxl write_only mode, column widths & freeze_panes must be set BEFORE appending rows
    for col_idx, width in enumerate(col_widths, start=1):
        letter = get_column_letter(col_idx)
        ws.column_dimensions[letter].width = max(min_width, min(max_width, width + 4))
    ws.freeze_panes = "A2"

    header_align = Alignment(horizontal="center", vertical="center", wrap_text=True)
    center_align = Alignment(horizontal="center", vertical="center", wrap_text=True)
    left_align = Alignment(horizontal="left", vertical="center", wrap_text=True)

    effective_header_fill = header_fill or _HEADER_FILL
    header_cells = []
    for h_val in safe_headers:
        cell = WriteOnlyCell(ws, value=h_val)
        cell.fill = effective_header_fill
        cell.font = _HEADER_FONT
        cell.alignment = header_align
        cell.border = _CELL_BORDER
        header_cells.append(cell)
    ws.append(header_cells)

    for r_idx, safe_row in enumerate(safe_rows, start=2):
        is_alt = r_idx % 2 == 1
        row_cells = []
        for col_idx, val in enumerate(safe_row, start=1):
            cell = WriteOnlyCell(ws, value=val)
            cell.font = _BODY_FONT
            cell.border = _CELL_BORDER
            if is_alt:
                cell.fill = _ALT_ROW_FILL
            cell.alignment = center_align if col_idx in center_set else left_align
            row_cells.append(cell)
        ws.append(row_cells)

    ws.auto_filter.ref = f"A1:{get_column_letter(len(headers))}{max(1, len(safe_rows) + 1)}"


def _close_write_only_workbook(wb: Optional[Workbook]) -> None:
    """Ensures openpyxl write_only temporary files/writers are deterministically closed (even on error)."""
    if wb is None:
        return
    for ws in list(getattr(wb, "worksheets", []) or []):
        writer = getattr(ws, "_writer", None)
        if writer is not None:
            try:
                writer.close()
            except Exception:
                pass
    try:
        wb.close()
    except Exception:
        pass


def _workbook_to_bytes(wb: Workbook) -> io.BytesIO:
    buf = io.BytesIO()
    wb.save(buf)
    buf.seek(0)
    return buf


def build_drl_summary_workbook(
    items: Iterable[Dict[str, Any]],
    meta: Optional[Dict[str, Any]] = None,
) -> io.BytesIO:
    """Builds the Student DRL Summary workbook (.xlsx)."""
    wb = Workbook(write_only=True)
    try:
        ws = wb.create_sheet(title="TongHopDRL")

        headers = [
            "STT",
            "MSSV",
            "Họ và tên",
            "Lớp",
            "Khóa",
            "Khoa/Đơn vị",
            "Sự kiện đã ĐK",
            "Sự kiện hoàn thành",
            "Tổng ĐRL đạt được",
            "Chi tiết sự kiện hoàn thành",
        ]
        rows: List[List[Any]] = []
        for idx, item in enumerate(items, start=1):
            titles = _get_field(item, "event_titles", []) or []
            detail_str = "; ".join(str(t) for t in titles if t)
            rows.append(
                [
                    idx,
                    _get_field(item, "student_code", ""),
                    _get_field(item, "full_name", ""),
                    _get_field(item, "class_name", ""),
                    _get_field(item, "cohort", ""),
                    _get_field(item, "department", ""),
                    int(_get_field(item, "registered_events", 0) or 0),
                    int(_get_field(item, "completed_events", 0) or 0),
                    int(_get_field(item, "total_drl", 0) or 0),
                    detail_str,
                ]
            )

        _style_and_autosize_sheet(ws, headers, rows, center_cols={1, 2, 4, 5, 7, 8, 9})

        if meta:
            ws_meta = wb.create_sheet(title="ThongTinBaoCao")
            meta_rows = [[str(k), str(v) if v is not None else ""] for k, v in meta.items()]
            _style_and_autosize_sheet(ws_meta, ["Thông số", "Giá trị"], meta_rows)

        return _workbook_to_bytes(wb)
    finally:
        _close_write_only_workbook(wb)


def build_events_report_workbook(
    events: Iterable[Any],
    meta: Optional[Dict[str, Any]] = None,
) -> io.BytesIO:
    """Builds the BTC/Admin Events Report workbook (.xlsx)."""
    wb = Workbook(write_only=True)
    try:
        ws = wb.create_sheet(title="BaoCaoSuKien")

        headers = [
            "STT",
            "Mã sự kiện",
            "Tên sự kiện",
            "Đơn vị tổ chức",
            "Danh mục",
            "Thời gian",
            "Địa điểm",
            "ĐRL",
            "Đã ĐK / Tối đa",
            "Hoàn thành điểm danh",
            "Trạng thái",
        ]
        rows: List[List[Any]] = []
        for idx, ev in enumerate(events, start=1):
            start_s = _fmt_dt(_get_field(ev, "start_time", ""))
            end_s = _fmt_dt(_get_field(ev, "end_time", ""))
            time_range = f"{start_s} - {end_s}" if (start_s or end_s) else ""

            cur_seats = int(_get_field(ev, "current_seats", 0) or 0)
            max_seats = int(_get_field(ev, "max_seats", 0) or 0)
            attended = int(_get_field(ev, "attended_count", 0) or 0)
            drl_pts = int(_get_field(ev, "drl_points", 0) or 0)

            raw_status = str(_get_field(ev, "status", "") or "")
            mod_status = str(_get_field(ev, "moderation_status", "approved") or "approved")
            status_label = _STATUS_LABELS.get(raw_status, raw_status)
            if mod_status == "locked":
                status_label = f"{status_label} (Tạm khóa)" if status_label else "Tạm khóa"

            rows.append(
                [
                    idx,
                    _get_field(ev, "id", ""),
                    _get_field(ev, "title", ""),
                    _get_field(ev, "organizer_name", ""),
                    _get_field(ev, "category_name", ""),
                    time_range,
                    _get_field(ev, "location_name", ""),
                    drl_pts,
                    f"{cur_seats} / {max_seats}",
                    attended,
                    status_label,
                ]
            )

        _style_and_autosize_sheet(ws, headers, rows, center_cols={1, 2, 8, 9, 10, 11})
        if meta:
            ws_meta = wb.create_sheet(title="ThongTinBaoCao")
            meta_rows = [[str(k), str(v) if v is not None else ""] for k, v in meta.items()]
            _style_and_autosize_sheet(ws_meta, ["Thông số", "Giá trị"], meta_rows)
        return _workbook_to_bytes(wb)
    finally:
        _close_write_only_workbook(wb)


def build_event_registrants_workbook(
    event: Any,
    registrants: Iterable[Dict[str, Any]],
) -> io.BytesIO:
    """Builds the per-event Registrants & Attendance workbook (.xlsx)."""
    wb = Workbook(write_only=True)
    try:
        ws = wb.create_sheet(title="DanhSachThamGia")

        headers = [
            "STT",
            "MSSV",
            "Họ tên",
            "Lớp",
            "Khóa",
            "Khoa",
            "Trạng thái ĐK",
            "Check-in",
            "Giữa giờ",
            "Check-out",
            "ĐRL đạt được",
        ]
        rows: List[List[Any]] = []
        for idx, reg in enumerate(registrants, start=1):
            raw_status = str(_get_field(reg, "status", "") or "")
            status_text = _REG_STATUS_LABELS.get(raw_status, raw_status)
            rows.append(
                [
                    idx,
                    _get_field(reg, "student_id", ""),
                    _get_field(reg, "full_name", ""),
                    _get_field(reg, "class_name", ""),
                    _get_field(reg, "cohort", ""),
                    _get_field(reg, "faculty", ""),
                    status_text,
                    _get_field(reg, "checkin_text", "Chưa điểm danh"),
                    _get_field(reg, "midcheck_text", "Không áp dụng"),
                    _get_field(reg, "checkout_text", "Chưa điểm danh"),
                    int(_get_field(reg, "drl_earned", 0) or 0),
                ]
            )

        _style_and_autosize_sheet(ws, headers, rows, center_cols={1, 2, 4, 5, 7, 8, 9, 10, 11})

        ws_info = wb.create_sheet(title="ThongTinSuKien")
        info_rows = [
            ["Mã sự kiện", _get_field(event, "id", "")],
            ["Tên sự kiện", _get_field(event, "title", "")],
            ["Đơn vị tổ chức", _get_field(event, "organizer_name", "")],
            ["Địa điểm", _get_field(event, "location_name", "")],
            ["Thời gian bắt đầu", _fmt_dt(_get_field(event, "start_time", ""))],
            ["Thời gian kết thúc", _fmt_dt(_get_field(event, "end_time", ""))],
            ["Điểm rèn luyện", int(_get_field(event, "drl_points", 0) or 0)],
            ["Điểm danh giữa giờ", "Có (3 lượt)" if bool(_get_field(event, "midcheck_enabled", False)) else "Không (2 lượt)"],
        ]
        _style_and_autosize_sheet(ws_info, ["Thông tin", "Chi tiết"], info_rows)

        return _workbook_to_bytes(wb)
    finally:
        _close_write_only_workbook(wb)


def build_analytics_workbook(
    analytics: Dict[str, Any],
    meta: Optional[Dict[str, Any]] = None,
) -> io.BytesIO:
    """Builds a multi-sheet Deep Analytics Excel workbook (.xlsx) for Admin & BTC."""
    wb = Workbook(write_only=True)
    try:
        ov = analytics.get("overview") or {}
        ws_ov = wb.create_sheet(title="TongQuanVaXuHuong")
        ov_rows: List[List[Any]] = [
            ["Tổng số sự kiện hợp lệ", int(ov.get("total_events", 0) or 0)],
            ["Tổng lượt đăng ký chính thức", int(ov.get("total_registrations", 0) or 0)],
            ["Tổng lượt hoàn thành điểm danh", int(ov.get("total_attended", 0) or 0)],
            ["Tỷ lệ hoàn thành (%)", f"{float(ov.get('completion_rate', 0) or 0):.1f}%"],
            ["Tỷ lệ vắng mặt (%)", f"{float(ov.get('no_show_rate', 0) or 0):.1f}%"],
            ["Sinh viên tham gia (duy nhất)", int(ov.get("unique_students", 0) or 0)],
            ["Tổng ĐRL đã trao", int(ov.get("total_drl_awarded", 0) or 0)],
            ["ĐRL trung bình / SV tham gia", round(float(ov.get("avg_drl_per_student", 0) or 0), 2)],
            ["Tổng sinh viên đang trong danh sách chờ", int(ov.get("total_waitlisted", 0) or 0)],
        ]
        if meta:
            for k, v in meta.items():
                ov_rows.append([str(k), str(v) if v is not None else ""])
        _style_and_autosize_sheet(ws_ov, ["Chỉ số", "Giá trị"], ov_rows)

        ws_trend = wb.create_sheet(title="XuHuongTheoThang")
        trend_rows = [
            [
                item.get("label", ""),
                int(item.get("events_count", 0) or 0),
                int(item.get("registrations", 0) or 0),
                int(item.get("attended", 0) or 0),
                f"{float(item.get('completion_rate', 0) or 0):.1f}%",
                int(item.get("drl_awarded", 0) or 0),
            ]
            for item in (analytics.get("monthly_trend") or [])
        ]
        _style_and_autosize_sheet(
            ws_trend,
            ["Tháng", "Số sự kiện", "Lượt đăng ký", "Hoàn thành điểm danh", "Tỷ lệ hoàn thành", "Tổng ĐRL"],
            trend_rows,
            center_cols={1, 2, 3, 4, 5, 6},
        )

        ws_org = wb.create_sheet(title="TheoKhoaKhoaHocLop")
        org_rows: List[List[Any]] = []
        for group_label, key in [("Khoa", "by_faculty"), ("Khóa", "by_cohort"), ("Lớp", "by_class")]:
            for item in (analytics.get(key) or []):
                org_rows.append(
                    [
                        group_label,
                        item.get("name", ""),
                        int(item.get("unique_students", 0) or 0),
                        int(item.get("registrations", 0) or 0),
                        int(item.get("attended", 0) or 0),
                        f"{float(item.get('completion_rate', 0) or 0):.1f}%",
                        int(item.get("total_drl", 0) or 0),
                        round(float(item.get("avg_drl", 0) or 0), 2),
                    ]
                )
        _style_and_autosize_sheet(
            ws_org,
            ["Phân nhóm", "Tên đơn vị / Lớp", "Số SV", "Lượt ĐK", "Hoàn thành", "Tỷ lệ (%)", "Tổng ĐRL", "ĐRL TB/SV"],
            org_rows,
            center_cols={1, 3, 4, 5, 6, 7, 8},
        )

        ws_cat = wb.create_sheet(title="DanhMucVaSuKien")
        cat_rows = [
            [
                item.get("category_name", ""),
                int(item.get("events_count", 0) or 0),
                int(item.get("registrations", 0) or 0),
                int(item.get("attended", 0) or 0),
                f"{float(item.get('completion_rate', 0) or 0):.1f}%",
                int(item.get("total_drl", 0) or 0),
            ]
            for item in (analytics.get("by_category") or [])
        ]
        _style_and_autosize_sheet(
            ws_cat,
            ["Danh mục sự kiện", "Số sự kiện", "Lượt đăng ký", "Hoàn thành điểm danh", "Tỷ lệ (%)", "Tổng ĐRL"],
            cat_rows,
            center_cols={2, 3, 4, 5, 6},
        )
        return _workbook_to_bytes(wb)
    finally:
        _close_write_only_workbook(wb)


def build_users_handover_workbook(
    rows: Iterable[Dict[str, Any]],
    *,
    include_temp_password: bool = False,
    title_hint: str = "",
) -> io.BytesIO:
    """
    Builds a CWE-1236-sanitized write-only workbook (.xlsx) for Admin Account Directory
    or Password-Reset Handover export matching KMA palette (#9B1B1E).
    """
    wb = Workbook(write_only=True)
    try:
        sheet_title = "PhieuBanGiaoTaiKhoan" if include_temp_password else "DanhSachTaiKhoan"
        ws = wb.create_sheet(title=sheet_title)

        last_col_header = "Mật khẩu bàn giao (đổi lần đầu)" if include_temp_password else "Ghi chú"
        headers = [
            "STT",
            "MSSV / Tên đăng nhập",
            "Họ và tên",
            "Email học viện",
            "Lớp",
            "Khóa",
            "Khoa / Đơn vị",
            "Vai trò",
            "Trạng thái TK",
            "Trạng thái mật khẩu",
            "Ảnh khuôn mặt",
            last_col_header,
        ]

        data_rows: List[List[Any]] = []
        for idx, item in enumerate(rows, start=1):
            last_val = (
                _get_field(item, "temp_password", "")
                if include_temp_password
                else _get_field(item, "note", "")
            )
            data_rows.append(
                [
                    idx,
                    _get_field(item, "account_code", ""),
                    _get_field(item, "full_name", ""),
                    _get_field(item, "email", ""),
                    _get_field(item, "class_name", ""),
                    _get_field(item, "cohort", ""),
                    _get_field(item, "faculty", ""),
                    _get_field(item, "role_label", ""),
                    _get_field(item, "account_status", ""),
                    _get_field(item, "password_status", ""),
                    _get_field(item, "face_status", ""),
                    last_val,
                ]
            )

        _style_and_autosize_sheet(
            ws,
            headers,
            data_rows,
            center_cols={1, 2, 5, 6, 8, 9, 10, 11},
            header_fill=_KMA_HEADER_FILL,
        )

        if include_temp_password:
            ws_guide = wb.create_sheet(title="HuongDanDangNhap")
            guide_rows: List[List[Any]] = []
            if title_hint:
                guide_rows.append(["Thông tin đợt bàn giao", title_hint])
            guide_rows.extend(
                [
                    ["Bước 1 — Truy cập hệ thống", "Đăng nhập cổng KMA Hub bằng MSSV / Tên đăng nhập hoặc Email học viện (@actvn.edu.vn) trong cột B hoặc cột D."],
                    ["Bước 2 — Nhập mật khẩu bàn giao", "Sử dụng đúng mật khẩu tạm tại cột L (phân biệt chữ hoa, chữ thường, không thừa khoảng trắng)."],
                    ["Bước 3 — Bắt buộc đổi mật khẩu", "Ngay sau khi đăng nhập lần đầu, hệ thống sẽ yêu cầu đổi sang mật khẩu cá nhân mới (tối thiểu 8 ký tự, không trùng MSSV/tên đăng nhập/email)."],
                    ["Lưu ý bảo mật phiên đăng nhập", "Mọi phiên đăng nhập cũ của các tài khoản trong phiếu này đã bị thu hồi tự động khi xuất phiếu bàn giao."],
                    ["Quản lý & bảo mật tệp", "Không chia sẻ công khai tệp bàn giao. Sau khi hoàn tất bàn giao cho sinh viên/BTC, hãy lưu trữ an toàn hoặc xóa bản sao không cần thiết."],
                ]
            )
            _style_and_autosize_sheet(
                ws_guide,
                ["Mục", "Hướng dẫn chi tiết"],
                guide_rows,
                max_width=88,
                header_fill=_KMA_HEADER_FILL,
            )

        return _workbook_to_bytes(wb)
    finally:
        _close_write_only_workbook(wb)
