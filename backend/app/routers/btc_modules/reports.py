"""
KMA Hub — BTC Student DRL Summary & Events Excel Reports Sub-Router
File: backend/app/routers/btc_modules/reports.py
"""

import re
from typing import Any, Dict, Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import StreamingResponse
from sqlalchemy import or_
from sqlalchemy.orm import Session, contains_eager

from ...core.database import get_db
from ...core.dependencies import require_role
from ...core.time_utils import apply_year_month_filter, vn_now
from ...models.models import Attendance, Event, EventRegistration, User
from ...services.event_helpers import evaluate_student_event_drl, serialize_events_batch
from ...services.excel_report_service import (
    build_drl_summary_workbook,
    build_events_report_workbook,
)
from ...services.system_config_service import (
    derive_semester_label,
    describe_semester_schedule,
    escape_like,
    get_runtime_config,
    parse_semester_bounds,
)
from .common import _enforce_excel_export_rate_limit, _owned_events_query

router = APIRouter()


def _semester_sort_key(label: str) -> tuple:
    parts = (label or "").split()
    term = 2 if parts and parts[0].upper() == "HK2" else 1
    year = 0
    if len(parts) > 1:
        try:
            year = int(parts[1].split("-")[0])
        except (ValueError, IndexError):
            year = 0
    return (year, term)


def _normalize_semester_display(semester: Optional[str]) -> Optional[str]:
    cleaned = (semester or "").strip()
    if not cleaned or cleaned.lower() == "all":
        return None
    parts = cleaned.split()
    if len(parts) == 2:
        return f"{parts[0].upper()} {parts[1]}"
    return cleaned


def _semester_filename_slug(semester: Optional[str]) -> str:
    norm = _normalize_semester_display(semester)
    if not norm:
        return "kma"
    slug = re.sub(r"[^A-Za-z0-9_-]+", "_", norm).strip("_")
    return slug or "kma"


def _compute_drl_summary(
    db: Session,
    current_user: User,
    search: Optional[str] = None,
    cohort: Optional[str] = None,
    class_name: Optional[str] = None,
    semester: Optional[str] = None,
    month: Optional[int] = None,
    year: Optional[int] = None,
) -> Dict[str, Any]:
    """Aggregates per-student DRL points across owned valid events using canonical `evaluate_student_event_drl`."""
    cfg = get_runtime_config(db)
    hk1_start = cfg["hk1_start_month"]
    hk1_end = cfg["hk1_end_month"]
    semester_config = describe_semester_schedule(hk1_start, hk1_end)

    base_ev_query = _owned_events_query(db, current_user).filter(
        Event.status != "cancelled",
        Event.moderation_status != "locked",
    )

    sem_set: set[str] = set()
    current_sem = derive_semester_label(vn_now(), hk1_start, hk1_end)
    if current_sem:
        sem_set.add(current_sem)
    for (ev_start,) in base_ev_query.with_entities(Event.start_time).all():
        lbl = derive_semester_label(ev_start, hk1_start, hk1_end)
        if lbl:
            sem_set.add(lbl)
    available_semesters = sorted(sem_set, key=_semester_sort_key, reverse=True)

    try:
        sem_bounds = parse_semester_bounds(semester, hk1_start, hk1_end)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    ev_query = base_ev_query
    if sem_bounds:
        sem_start, sem_end = sem_bounds
        ev_query = ev_query.filter(Event.start_time >= sem_start, Event.start_time < sem_end)
    ev_query = apply_year_month_filter(ev_query, Event.start_time, year, month)

    events = ev_query.order_by(Event.start_time.desc()).all()
    if not events:
        return {
            "total_students": 0,
            "total_drl_awarded": 0,
            "total_completed_participations": 0,
            "cohorts": [],
            "classes": [],
            "semesters": available_semesters,
            "semester_config": semester_config,
            "items": [],
        }

    event_by_id = {ev.id: ev for ev in events}
    event_ids = list(event_by_id.keys())

    # Full distinct cohorts/classes dropdown lists for the filtered semester/events
    facet_rows = (
        db.query(User.cohort, User.class_name)
        .join(EventRegistration, EventRegistration.user_id == User.id)
        .filter(
            EventRegistration.event_id.in_(event_ids),
            EventRegistration.status == "registered",
        )
        .distinct()
        .all()
    )
    cohorts_set: set[str] = {row[0] for row in facet_rows if row[0]}
    classes_set: set[str] = {row[1] for row in facet_rows if row[1]}

    clean_cohort = (cohort or "").strip()
    clean_class = (class_name or "").strip()
    clean_search = (search or "").strip()

    reg_query = (
        db.query(EventRegistration)
        .join(EventRegistration.user)
        .options(contains_eager(EventRegistration.user))
        .filter(
            EventRegistration.event_id.in_(event_ids),
            EventRegistration.status == "registered",
        )
    )
    if clean_cohort and clean_cohort.lower() != "all":
        reg_query = reg_query.filter(User.cohort == clean_cohort)
    if clean_class and clean_class.lower() != "all":
        reg_query = reg_query.filter(User.class_name == clean_class)
    if clean_search:
        s = f"%{escape_like(clean_search)}%"
        reg_query = reg_query.filter(
            or_(
                User.student_code.ilike(s, escape="\\"),
                User.username.ilike(s, escape="\\"),
                User.full_name.ilike(s, escape="\\"),
                User.class_name.ilike(s, escape="\\"),
                User.cohort.ilike(s, escape="\\"),
                User.faculty.ilike(s, escape="\\"),
            )
        )

    regs = reg_query.all()
    matched_user_ids = list({r.user_id for r in regs})

    valid_phases_by_pair: Dict[tuple, set[str]] = {}
    if matched_user_ids:
        for eid, uid, ctype in (
            db.query(Attendance.event_id, Attendance.user_id, Attendance.check_type)
            .filter(
                Attendance.event_id.in_(event_ids),
                Attendance.user_id.in_(matched_user_ids),
                Attendance.is_valid == True,  # noqa: E712
            )
            .group_by(Attendance.event_id, Attendance.user_id, Attendance.check_type)
            .all()
        ):
            valid_phases_by_pair.setdefault((eid, uid), set()).add(ctype)

    student_agg: Dict[str, Dict[str, Any]] = {}

    for reg in regs:
        u = reg.user
        ev = event_by_id.get(reg.event_id)
        if not u or not ev:
            continue

        entry = student_agg.get(u.id)
        if entry is None:
            entry = {
                "user_id": u.id,
                "student_code": u.student_code or u.username,
                "full_name": u.full_name,
                "class_name": u.class_name or "",
                "cohort": u.cohort or "",
                "department": u.faculty or "",
                "completed_events": 0,
                "registered_events": 0,
                "total_drl": 0,
                "event_titles": [],
            }
            student_agg[u.id] = entry

        entry["registered_events"] += 1
        phases = valid_phases_by_pair.get((ev.id, u.id), set())
        drl_eval = evaluate_student_event_drl(
            valid_phases=phases,
            midcheck_enabled=bool(ev.midcheck_enabled),
            drl_points=ev.drl_points,
            event_blocked=(ev.moderation_status == "locked" or ev.status == "cancelled"),
        )
        if drl_eval["is_completed"]:
            entry["completed_events"] += 1
            entry["total_drl"] += drl_eval["drl_earned"]
            entry["event_titles"].append(ev.title)

    items = sorted(
        student_agg.values(),
        key=lambda x: (-x["total_drl"], -x["completed_events"], x["student_code"] or x["full_name"]),
    )
    return {
        "total_students": len(items),
        "total_drl_awarded": sum(i["total_drl"] for i in items),
        "total_completed_participations": sum(i["completed_events"] for i in items),
        "cohorts": sorted(cohorts_set),
        "classes": sorted(classes_set),
        "semesters": available_semesters,
        "semester_config": semester_config,
        "items": items,
    }


@router.get("/reports/drl-summary")
def get_btc_drl_summary_report(
    search: Optional[str] = Query(None),
    cohort: Optional[str] = Query(None),
    class_name: Optional[str] = Query(None),
    semester: Optional[str] = Query(None),
    month: Optional[int] = Query(None, ge=1, le=12),
    year: Optional[int] = Query(None, ge=2020, le=2100),
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Returns per-student DRL summary across BTC-owned (or all Admin) valid events."""
    return _compute_drl_summary(
        db=db,
        current_user=current_user,
        search=search,
        cohort=cohort,
        class_name=class_name,
        semester=semester,
        month=month,
        year=year,
    )


@router.get("/reports/drl-summary/export")
def export_btc_drl_summary_excel(
    search: Optional[str] = Query(None),
    cohort: Optional[str] = Query(None),
    class_name: Optional[str] = Query(None),
    semester: Optional[str] = Query(None),
    month: Optional[int] = Query(None, ge=1, le=12),
    year: Optional[int] = Query(None, ge=2020, le=2100),
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Exports the Student DRL Summary report as a styled .xlsx workbook."""
    _enforce_excel_export_rate_limit(current_user.id)
    summary = _compute_drl_summary(
        db=db,
        current_user=current_user,
        search=search,
        cohort=cohort,
        class_name=class_name,
        semester=semester,
        month=month,
        year=year,
    )
    sem_cfg = summary["semester_config"]
    sem_display = _normalize_semester_display(semester) or "Tất cả học kỳ"
    meta = {
        "Người xuất báo cáo": f"{current_user.full_name} ({current_user.role.upper()})",
        "Thời điểm xuất": vn_now().strftime("%d/%m/%Y %H:%M"),
        "Học kỳ": sem_display,
        "Mốc học kỳ cấu hình": f"HK1: {sem_cfg['hk1_label']} | HK2: {sem_cfg['hk2_label']}",
        "Bộ lọc Khóa": cohort or "Tất cả",
        "Bộ lọc Lớp": class_name or "Tất cả",
        "Tháng / Năm": f"{month or 'Tất cả'} / {year or 'Tất cả'}",
        "Tổng sinh viên": summary["total_students"],
        "Tổng lượt hoàn thành": summary["total_completed_participations"],
        "Tổng điểm rèn luyện": summary["total_drl_awarded"],
    }
    buf = build_drl_summary_workbook(summary["items"], meta=meta)
    slug = _semester_filename_slug(semester)
    return StreamingResponse(
        buf,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="tong_hop_drl_{slug}.xlsx"'},
    )


@router.get("/reports/events/export")
def export_btc_events_report_excel(
    search: Optional[str] = Query(None),
    semester: Optional[str] = Query(None),
    category_id: Optional[int] = Query(None),
    month: Optional[int] = Query(None, ge=1, le=12),
    year: Optional[int] = Query(None, ge=2020, le=2100),
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Exports BTC-owned (or all Admin) events report as a styled .xlsx workbook."""
    _enforce_excel_export_rate_limit(current_user.id)
    cfg = get_runtime_config(db)
    hk1_start = cfg["hk1_start_month"]
    hk1_end = cfg["hk1_end_month"]
    sem_cfg = describe_semester_schedule(hk1_start, hk1_end)

    try:
        sem_bounds = parse_semester_bounds(semester, hk1_start, hk1_end)
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    query = _owned_events_query(db, current_user)
    if sem_bounds:
        sem_start, sem_end = sem_bounds
        query = query.filter(Event.start_time >= sem_start, Event.start_time < sem_end)
    if category_id:
        query = query.filter(Event.category_id == category_id)
    query = apply_year_month_filter(query, Event.start_time, year, month)
    if search and search.strip():
        s = f"%{escape_like(search.strip())}%"
        query = query.filter(
            or_(
                Event.id.ilike(s, escape="\\"),
                Event.title.ilike(s, escape="\\"),
                Event.location_name.ilike(s, escape="\\"),
                Event.organizer_name.ilike(s, escape="\\"),
            )
        )
    events = query.order_by(Event.start_time.desc()).all()
    serialized = serialize_events_batch(db, events, include_agendas=False)
    sem_display = _normalize_semester_display(semester) or "Tất cả học kỳ"
    meta = {
        "Người xuất báo cáo": f"{current_user.full_name} ({current_user.role.upper()})",
        "Thời điểm xuất": vn_now().strftime("%d/%m/%Y %H:%M"),
        "Học kỳ": sem_display,
        "Mốc học kỳ cấu hình": f"HK1: {sem_cfg['hk1_label']} | HK2: {sem_cfg['hk2_label']}",
        "Tháng / Năm": f"{month or 'Tất cả'} / {year or 'Tất cả'}",
        "Tổng số sự kiện": len(serialized),
    }
    buf = build_events_report_workbook(serialized, meta=meta)
    slug = _semester_filename_slug(semester)
    return StreamingResponse(
        buf,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={"Content-Disposition": f'attachment; filename="bao_cao_su_kien_{slug}.xlsx"'},
    )
