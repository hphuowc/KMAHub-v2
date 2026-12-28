"""
KMA Hub — BTC Student DRL Summary & Events Excel Reports Sub-Router
File: backend/app/routers/btc_modules/reports.py
"""

from collections import defaultdict
import re
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import StreamingResponse
from sqlalchemy import func, or_
from sqlalchemy.orm import Session, contains_eager

from ...core.database import get_db
from ...core.dependencies import require_role
from ...core.time_utils import apply_year_month_filter, vn_now
from ...models.models import Attendance, Category, Event, EventRegistration, User
from ...services.event_helpers import (
    compute_effective_status,
    evaluate_student_event_drl,
    serialize_events_batch,
)
from ...services.excel_report_service import (
    build_analytics_workbook,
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
        headers={
            "Content-Disposition": f'attachment; filename="tong_hop_drl_{slug}.xlsx"',
            "Cache-Control": "no-store",
        },
    )


@router.get("/reports/events/export")
def export_btc_events_report_excel(
    search: Optional[str] = Query(None),
    semester: Optional[str] = Query(None),
    category_id: Optional[int] = Query(None),
    organizer_id: Optional[str] = Query(None),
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
    if organizer_id and organizer_id.strip() and organizer_id.strip().lower() != "all":
        query = query.filter(Event.organizer_id == organizer_id.strip())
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
        headers={
            "Content-Disposition": f'attachment; filename="bao_cao_su_kien_{slug}.xlsx"',
            "Cache-Control": "no-store",
        },
    )


def _compute_deep_analytics(
    db: Session,
    current_user: User,
    semester: Optional[str] = None,
    category_id: Optional[int] = None,
    organizer_id: Optional[str] = None,
    month: Optional[int] = None,
    year: Optional[int] = None,
) -> Dict[str, Any]:
    """Computes deep multi-dimensional analytics across valid events for Admin & BTC."""
    cfg = get_runtime_config(db)
    hk1_start = cfg["hk1_start_month"]
    hk1_end = cfg["hk1_end_month"]
    semester_config = describe_semester_schedule(hk1_start, hk1_end)
    now = vn_now()

    base_ev_query = _owned_events_query(db, current_user).filter(
        Event.status != "cancelled",
        Event.moderation_status != "locked",
    )

    sem_set: set[str] = set()
    current_sem = derive_semester_label(now, hk1_start, hk1_end)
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
    if category_id:
        ev_query = ev_query.filter(Event.category_id == category_id)
    if organizer_id and organizer_id.strip() and organizer_id.strip().lower() != "all":
        ev_query = ev_query.filter(Event.organizer_id == organizer_id.strip())
    ev_query = apply_year_month_filter(ev_query, Event.start_time, year, month)

    events = ev_query.order_by(Event.start_time.asc()).all()
    if not events:
        return {
            "semesters": available_semesters,
            "semester_config": semester_config,
            "overview": {
                "total_events": 0,
                "total_registrations": 0,
                "total_attended": 0,
                "completion_rate": 0.0,
                "no_show_rate": 0.0,
                "total_drl_awarded": 0,
                "unique_students": 0,
                "avg_drl_per_student": 0.0,
                "total_waitlisted": 0,
            },
            "monthly_trend": [],
            "by_faculty": [],
            "by_cohort": [],
            "by_class": [],
            "by_category": [],
            "top_events": [],
            "high_noshow_events": [],
        }

    event_by_id = {ev.id: ev for ev in events}
    event_ids = list(event_by_id.keys())
    cat_ids = list({ev.category_id for ev in events if ev.category_id})
    cat_names: Dict[int, str] = (
        {c.id: c.name for c in db.query(Category.id, Category.name).filter(Category.id.in_(cat_ids)).all()}
        if cat_ids
        else {}
    )

    waitlist_total = int(
        db.query(func.count(EventRegistration.id))
        .filter(
            EventRegistration.event_id.in_(event_ids),
            EventRegistration.status == "waitlisted",
        )
        .scalar()
        or 0
    )

    regs = (
        db.query(EventRegistration)
        .join(EventRegistration.user)
        .options(contains_eager(EventRegistration.user))
        .filter(
            EventRegistration.event_id.in_(event_ids),
            EventRegistration.status == "registered",
        )
        .all()
    )

    valid_phases_by_pair: Dict[tuple[str, str], set[str]] = defaultdict(set)
    for eid, uid, ctype in (
        db.query(Attendance.event_id, Attendance.user_id, Attendance.check_type)
        .filter(Attendance.event_id.in_(event_ids), Attendance.is_valid == True)  # noqa: E712
        .all()
    ):
        valid_phases_by_pair[(eid, uid)].add(ctype)

    monthly_buckets: Dict[str, Dict[str, Any]] = {}
    category_buckets: Dict[int, Dict[str, Any]] = {}
    event_stats: Dict[str, Dict[str, Any]] = {}

    for ev in events:
        eff_st = compute_effective_status(ev, now)
        m_key = ev.start_time.strftime("%Y-%m") if ev.start_time else "0000-00"
        m_lbl = ev.start_time.strftime("%m/%Y") if ev.start_time else "N/A"
        mb = monthly_buckets.setdefault(
            m_key,
            {"key": m_key, "label": m_lbl, "events_count": 0, "registrations": 0, "attended": 0, "drl_awarded": 0},
        )
        mb["events_count"] += 1

        cid = int(ev.category_id or 0)
        cb = category_buckets.setdefault(
            cid,
            {
                "category_id": cid,
                "category_name": cat_names.get(cid, "Khác"),
                "events_count": 0,
                "registrations": 0,
                "attended": 0,
                "total_drl": 0,
            },
        )
        cb["events_count"] += 1

        event_stats[ev.id] = {
            "event_id": ev.id,
            "title": ev.title,
            "organizer_name": ev.organizer_name,
            "category_name": cat_names.get(cid, "Khác"),
            "start_time": ev.start_time,
            "status": eff_st,
            "drl_points": int(ev.drl_points or 0),
            "max_seats": int(ev.max_seats or 0),
            "registrations": 0,
            "attended": 0,
            "total_drl": 0,
        }

    def _new_org_bucket(name: str) -> Dict[str, Any]:
        return {
            "name": name,
            "student_ids": set(),
            "registrations": 0,
            "attended": 0,
            "total_drl": 0,
        }

    faculty_buckets: Dict[str, Dict[str, Any]] = {}
    cohort_buckets: Dict[str, Dict[str, Any]] = {}
    class_buckets: Dict[str, Dict[str, Any]] = {}

    total_regs = 0
    total_attended = 0
    total_drl_awarded = 0
    unique_registered_students: set[str] = set()

    for reg in regs:
        ev = event_by_id.get(reg.event_id)
        u = reg.user
        if not ev or not u:
            continue
        total_regs += 1
        unique_registered_students.add(u.id)

        drl_eval = evaluate_student_event_drl(
            valid_phases=valid_phases_by_pair.get((ev.id, u.id), set()),
            midcheck_enabled=bool(ev.midcheck_enabled),
            drl_points=ev.drl_points,
            event_blocked=False,
        )
        is_done = bool(drl_eval["is_completed"])
        drl_val = int(drl_eval["drl_earned"] or 0)
        if is_done:
            total_attended += 1
            total_drl_awarded += drl_val

        m_key = ev.start_time.strftime("%Y-%m") if ev.start_time else "0000-00"
        monthly_buckets[m_key]["registrations"] += 1
        monthly_buckets[m_key]["attended"] += 1 if is_done else 0
        monthly_buckets[m_key]["drl_awarded"] += drl_val

        cid = int(ev.category_id or 0)
        category_buckets[cid]["registrations"] += 1
        category_buckets[cid]["attended"] += 1 if is_done else 0
        category_buckets[cid]["total_drl"] += drl_val

        es = event_stats[ev.id]
        es["registrations"] += 1
        es["attended"] += 1 if is_done else 0
        es["total_drl"] += drl_val

        fac_name = (u.faculty or "").strip() or "Chưa phân khoa"
        coh_name = (u.cohort or "").strip() or "Chưa rõ khóa"
        cls_name = (u.class_name or "").strip() or "Chưa phân lớp"
        for buckets_map, label in (
            (faculty_buckets, fac_name),
            (cohort_buckets, coh_name),
            (class_buckets, cls_name),
        ):
            b = buckets_map.setdefault(label, _new_org_bucket(label))
            b["student_ids"].add(u.id)
            b["registrations"] += 1
            if is_done:
                b["attended"] += 1
                b["total_drl"] += drl_val

    def _finalize_org_list(buckets_map: Dict[str, Dict[str, Any]]) -> List[Dict[str, Any]]:
        out = []
        for b in buckets_map.values():
            u_cnt = len(b["student_ids"])
            regs_c = b["registrations"]
            att_c = b["attended"]
            out.append(
                {
                    "name": b["name"],
                    "unique_students": u_cnt,
                    "registrations": regs_c,
                    "attended": att_c,
                    "completion_rate": round((att_c / regs_c) * 100.0, 1) if regs_c > 0 else 0.0,
                    "total_drl": b["total_drl"],
                    "avg_drl": round(b["total_drl"] / u_cnt, 2) if u_cnt > 0 else 0.0,
                }
            )
        out.sort(key=lambda x: (-x["total_drl"], -x["attended"], -x["registrations"], x["name"]))
        return out

    monthly_trend = []
    for m_key in sorted(monthly_buckets.keys()):
        mb = monthly_buckets[m_key]
        regs_c = mb["registrations"]
        att_c = mb["attended"]
        monthly_trend.append(
            {
                **mb,
                "completion_rate": round((att_c / regs_c) * 100.0, 1) if regs_c > 0 else 0.0,
            }
        )

    by_category = []
    for cb in category_buckets.values():
        regs_c = cb["registrations"]
        att_c = cb["attended"]
        by_category.append(
            {
                **cb,
                "completion_rate": round((att_c / regs_c) * 100.0, 1) if regs_c > 0 else 0.0,
            }
        )
    by_category.sort(key=lambda x: (-x["registrations"], -x["events_count"], x["category_name"]))

    enriched_ev_list = []
    for es in event_stats.values():
        regs_c = es["registrations"]
        att_c = es["attended"]
        no_show_c = max(0, regs_c - att_c)
        comp_rate = round((att_c / regs_c) * 100.0, 1) if regs_c > 0 else 0.0
        ns_rate = round((no_show_c / regs_c) * 100.0, 1) if regs_c > 0 else 0.0
        enriched_ev_list.append(
            {
                **es,
                "completion_rate": comp_rate,
                "no_show_count": no_show_c,
                "no_show_rate": ns_rate,
            }
        )

    top_events = sorted(
        enriched_ev_list,
        key=lambda x: (-x["attended"], -x["registrations"], x["title"]),
    )[:8]

    high_noshow_events = sorted(
        [
            e
            for e in enriched_ev_list
            if e["registrations"] >= 1 and e["status"] in ("ended", "ongoing") and e["no_show_count"] > 0
        ],
        key=lambda x: (-x["no_show_rate"], -x["no_show_count"], x["title"]),
    )[:8]

    completion_rate = round((total_attended / total_regs) * 100.0, 1) if total_regs > 0 else 0.0
    started_regs = sum(
        e["registrations"] for e in enriched_ev_list if e["status"] in ("ended", "ongoing")
    )
    started_noshow = sum(
        e["no_show_count"] for e in enriched_ev_list if e["status"] in ("ended", "ongoing")
    )
    no_show_rate = round((started_noshow / started_regs) * 100.0, 1) if started_regs > 0 else 0.0
    denom_students = len(unique_registered_students)

    return {
        "semesters": available_semesters,
        "semester_config": semester_config,
        "overview": {
            "total_events": len(events),
            "total_registrations": total_regs,
            "total_attended": total_attended,
            "completion_rate": completion_rate,
            "no_show_rate": no_show_rate,
            "total_drl_awarded": total_drl_awarded,
            "unique_students": len(unique_registered_students),
            "avg_drl_per_student": round(total_drl_awarded / denom_students, 2) if denom_students > 0 else 0.0,
            "total_waitlisted": waitlist_total,
        },
        "monthly_trend": monthly_trend,
        "by_faculty": _finalize_org_list(faculty_buckets),
        "by_cohort": _finalize_org_list(cohort_buckets),
        "by_class": _finalize_org_list(class_buckets),
        "by_category": by_category,
        "top_events": top_events,
        "high_noshow_events": high_noshow_events,
    }


@router.get("/reports/analytics")
def get_btc_deep_analytics(
    semester: Optional[str] = Query(None),
    category_id: Optional[int] = Query(None),
    organizer_id: Optional[str] = Query(None),
    month: Optional[int] = Query(None, ge=1, le=12),
    year: Optional[int] = Query(None, ge=2020, le=2100),
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Returns deep analytics by month, faculty, cohort, class, category, and event performance."""
    return _compute_deep_analytics(
        db=db,
        current_user=current_user,
        semester=semester,
        category_id=category_id,
        organizer_id=organizer_id,
        month=month,
        year=year,
    )


@router.get("/reports/analytics/export")
def export_btc_deep_analytics_excel(
    semester: Optional[str] = Query(None),
    category_id: Optional[int] = Query(None),
    organizer_id: Optional[str] = Query(None),
    month: Optional[int] = Query(None, ge=1, le=12),
    year: Optional[int] = Query(None, ge=2020, le=2100),
    current_user: User = Depends(require_role(["btc", "admin"])),
    db: Session = Depends(get_db),
):
    """Exports the multi-sheet Deep Analytics report as a styled .xlsx workbook."""
    _enforce_excel_export_rate_limit(current_user.id)
    analytics = _compute_deep_analytics(
        db=db,
        current_user=current_user,
        semester=semester,
        category_id=category_id,
        organizer_id=organizer_id,
        month=month,
        year=year,
    )
    sem_cfg = analytics["semester_config"]
    sem_display = _normalize_semester_display(semester) or "Tất cả học kỳ"
    meta = {
        "Người xuất báo cáo": f"{current_user.full_name} ({current_user.role.upper()})",
        "Thời điểm xuất": vn_now().strftime("%d/%m/%Y %H:%M"),
        "Học kỳ": sem_display,
        "Mốc học kỳ cấu hình": f"HK1: {sem_cfg['hk1_label']} | HK2: {sem_cfg['hk2_label']}",
        "Tháng / Năm": f"{month or 'Tất cả'} / {year or 'Tất cả'}",
    }
    buf = build_analytics_workbook(analytics, meta=meta)
    slug = _semester_filename_slug(semester)
    return StreamingResponse(
        buf,
        media_type="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        headers={
            "Content-Disposition": f'attachment; filename="thong_ke_chuyen_sau_{slug}.xlsx"',
            "Cache-Control": "no-store",
        },
    )
