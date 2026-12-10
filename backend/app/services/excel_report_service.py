"""
KMA Hub — Excel (.xlsx) Report Generation Service (openpyxl)
File: backend/app/services/excel_report_service.py
"""

from datetime import datetime
import io
from typing import Any, Dict, Iterable, List, Optional

from openpyxl import Workbook
from openpyxl.styles import Alignment, Border, Font, PatternFill, Side
from openpyxl.utils import get_column_letter

_FORMULA_PREFIXES = ("=", "+", "-", "@", "\t", "\r", "\n")
_FORMULA_START_CHARS = ("=", "+", "-", "@")

_HEADER_FILL = PatternFill(start_color="8B0000", end_color="8B0000", fill_type="solid")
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
    """Prevents Excel/CSV formula injection (CWE-1236) by prefixing dangerous leading chars."""
    if value is None:
        return ""
    if isinstance(value, str):
        if value and (
            value[0] in _FORMULA_PREFIXES
            or value.lstrip(" \t\r\n")[:1] in _FORMULA_START_CHARS
        ):
            return f"'{value}"
        return value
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
) -> None:
    center_set = center_cols or set()
    ws.append([sanitize_excel_cell(h) for h in headers])
    ws.row_dimensions[1].height = 26

    col_widths = [len(str(h)) for h in headers]

    for col_idx in range(1, len(headers) + 1):
        cell = ws.cell(row=1, column=col_idx)
        cell.fill = _HEADER_FILL
        cell.font = _HEADER_FONT
        cell.alignment = Alignment(horizontal="center", vertical="center", wrap_text=True)
        cell.border = _CELL_BORDER

    for r_idx, raw_row in enumerate(rows, start=2):
        safe_row = [sanitize_excel_cell(v) for v in raw_row]
        ws.append(safe_row)
        is_alt = r_idx % 2 == 1
        for col_idx, val in enumerate(safe_row, start=1):
            cell = ws.cell(row=r_idx, column=col_idx)
            cell.font = _BODY_FONT
            cell.border = _CELL_BORDER
            if is_alt:
                cell.fill = _ALT_ROW_FILL
            horiz = "center" if col_idx in center_set else "left"
            cell.alignment = Alignment(horizontal=horiz, vertical="center", wrap_text=True)

            text_val = str(val) if val is not None else ""
            longest_line = max((len(line) for line in text_val.splitlines()), default=0)
            if longest_line > col_widths[col_idx - 1]:
                col_widths[col_idx - 1] = longest_line

    for col_idx, width in enumerate(col_widths, start=1):
        letter = get_column_letter(col_idx)
        ws.column_dimensions[letter].width = max(min_width, min(max_width, width + 4))

    ws.freeze_panes = "A2"
    ws.auto_filter.ref = f"A1:{get_column_letter(len(headers))}{max(1, len(rows) + 1)}"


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
    wb = Workbook()
    ws = wb.active
    ws.title = "TongHopDRL"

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


def build_events_report_workbook(
    events: Iterable[Any],
    meta: Optional[Dict[str, Any]] = None,
) -> io.BytesIO:
    """Builds the BTC/Admin Events Report workbook (.xlsx)."""
    wb = Workbook()
    ws = wb.active
    ws.title = "BaoCaoSuKien"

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


def build_event_registrants_workbook(
    event: Any,
    registrants: Iterable[Dict[str, Any]],
) -> io.BytesIO:
    """Builds the per-event Registrants & Attendance workbook (.xlsx)."""
    wb = Workbook()
    ws = wb.active
    ws.title = "DanhSachThamGia"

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
