"""
KMA Hub — Admin Dashboard, Audit Logs & Login History Sub-Router
File: backend/app/routers/admin_modules/dashboard_logs.py
"""

from typing import List, Optional

from fastapi import APIRouter, Depends, Query
from sqlalchemy import extract, or_
from sqlalchemy.orm import Session, joinedload

from ...core.database import get_db
from ...core.dependencies import require_role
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
