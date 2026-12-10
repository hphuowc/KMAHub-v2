"""
KMA Hub — Admin Dashboard, Audit Logs & Login History Sub-Router
File: backend/app/routers/admin_modules/dashboard_logs.py
"""

from typing import List, Optional

from fastapi import APIRouter, Depends, Query
from sqlalchemy import case, func, or_
from sqlalchemy.orm import Session, joinedload

from ...core.database import get_db
from ...core.dependencies import require_role
from ...core.time_utils import apply_year_month_filter
from ...models.models import (
    AuditLog,
    Category,
    Event,
    Location,
    LoginHistory,
    StudentFaceProfile,
    User,
)
from ...schemas.schemas import AuditLogResponse, LoginHistoryResponse
from ...services.system_config_service import apply_audit_action_group_filter, escape_like

router = APIRouter()


@router.get("/dashboard")
def get_admin_dashboard(
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """Returns real-time school-wide statistics and recent audit logs from MySQL."""
    _ = current_user
    user_stats = (
        db.query(
            func.count(User.id).label("total_users"),
            func.coalesce(func.sum(case((User.is_active == False, 1), else_=0)), 0).label("locked_users"),  # noqa: E712
            func.coalesce(func.sum(case((User.role == "student", 1), else_=0)), 0).label("total_students"),
            func.coalesce(func.sum(case((User.role == "btc", 1), else_=0)), 0).label("total_btc"),
        )
        .one()
    )
    event_stats = (
        db.query(
            func.count(Event.id).label("total_events"),
            func.coalesce(func.sum(case((Event.moderation_status == "locked", 1), else_=0)), 0).label("locked_events"),
        )
        .one()
    )
    total_users = int(user_stats.total_users or 0)
    locked_users = int(user_stats.locked_users or 0)
    total_students = int(user_stats.total_students or 0)
    total_btc = int(user_stats.total_btc or 0)
    total_events = int(event_stats.total_events or 0)
    locked_events = int(event_stats.locked_events or 0)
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
    query = apply_year_month_filter(query, AuditLog.created_at, year, month)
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
    query = apply_year_month_filter(query, LoginHistory.logged_in_at, year, month)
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
