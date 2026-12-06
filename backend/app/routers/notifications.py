"""
KMA Hub — Notifications API Router (Per-User Broadcast Read & Delete State — SEC-08)
File: backend/app/routers/notifications.py
"""

from typing import List
from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session
from sqlalchemy import or_, and_

from ..core.database import get_db
from ..core.dependencies import get_current_user
from ..core.time_utils import vn_now
from ..models.models import Notification, NotificationRead, User
from ..schemas.schemas import NotificationResponse, MessageResponse

router = APIRouter(prefix="/notifications", tags=["Notifications"])


def _user_notif_scope(current_user: User):
    broadcast_base = Notification.user_id.is_(None)
    if current_user.created_at is not None:
        broadcast_base = and_(broadcast_base, Notification.created_at >= current_user.created_at)
    return or_(
        Notification.user_id == current_user.id,
        and_(broadcast_base, Notification.target_role == current_user.role),
        and_(broadcast_base, Notification.target_role == "all"),
    )


@router.get("", response_model=List[NotificationResponse])
def get_notifications(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Returns recent non-deleted notifications targeting the user or broadcast to their role / all users.
    SEC-08: Broadcast notifications resolve `is_read` and `is_deleted` strictly per-user via `notification_reads`.
    """
    deleted_broadcast_ids = [
        row[0]
        for row in db.query(NotificationRead.notification_id)
        .filter(
            NotificationRead.user_id == current_user.id,
            NotificationRead.is_deleted == True,  # noqa: E712
        )
        .all()
    ]

    q = db.query(Notification).filter(_user_notif_scope(current_user))
    if deleted_broadcast_ids:
        q = q.filter(
            or_(
                Notification.user_id == current_user.id,
                ~Notification.id.in_(deleted_broadcast_ids),
            )
        )

    notifs = q.order_by(Notification.created_at.desc()).limit(30).all()

    broadcast_ids = [n.id for n in notifs if n.user_id is None]
    read_broadcast_ids = set()
    if broadcast_ids:
        read_broadcast_ids = {
            row[0]
            for row in db.query(NotificationRead.notification_id)
            .filter(
                NotificationRead.user_id == current_user.id,
                NotificationRead.notification_id.in_(broadcast_ids),
                NotificationRead.is_deleted == False,  # noqa: E712
            )
            .all()
        }

    return [
        NotificationResponse(
            id=n.id,
            title=n.title,
            content=n.content,
            type=n.type,
            link=n.link,
            is_read=bool(n.is_read) if n.user_id == current_user.id else (n.id in read_broadcast_ids),
            created_at=n.created_at,
        )
        for n in notifs
    ]


@router.post("/{notif_id}/read", response_model=MessageResponse)
def mark_notification_read(
    notif_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Marks a single notification as read without mutating shared broadcast state (SEC-08)."""
    notif = (
        db.query(Notification)
        .filter(Notification.id == notif_id, _user_notif_scope(current_user))
        .first()
    )
    if not notif:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Không tìm thấy thông báo hoặc bạn không có quyền truy cập.",
        )

    if notif.user_id == current_user.id:
        notif.is_read = True
        db.commit()
    else:
        existing_read = (
            db.query(NotificationRead)
            .filter(
                NotificationRead.notification_id == notif.id,
                NotificationRead.user_id == current_user.id,
            )
            .first()
        )
        if not existing_read:
            try:
                db.add(
                    NotificationRead(
                        notification_id=notif.id,
                        user_id=current_user.id,
                        read_at=vn_now(),
                        is_deleted=False,
                    )
                )
                db.commit()
            except IntegrityError:
                db.rollback()
    return MessageResponse(message="Đã đánh dấu đã đọc.")


@router.post("/read-all", response_model=MessageResponse)
def mark_all_read(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Marks all notifications visible to the current user as read (per-user for broadcasts — SEC-08)."""
    # 1. Direct notifications owned by this user
    db.query(Notification).filter(
        Notification.user_id == current_user.id,
        Notification.is_read == False,  # noqa: E712
    ).update({"is_read": True}, synchronize_session=False)

    # 2. Broadcast notifications visible to this user's role
    broadcast_ids = [
        row[0]
        for row in db.query(Notification.id)
        .filter(
            Notification.user_id.is_(None),
            Notification.target_role.in_([current_user.role, "all"]),
        )
        .all()
    ]
    if broadcast_ids:
        already_recorded = {
            row[0]
            for row in db.query(NotificationRead.notification_id)
            .filter(
                NotificationRead.user_id == current_user.id,
                NotificationRead.notification_id.in_(broadcast_ids),
            )
            .all()
        }
        now = vn_now()
        for nid in broadcast_ids:
            if nid not in already_recorded:
                try:
                    with db.begin_nested():
                        db.add(
                            NotificationRead(
                                notification_id=nid,
                                user_id=current_user.id,
                                read_at=now,
                                is_deleted=False,
                            )
                        )
                        db.flush()
                except IntegrityError:
                    pass

    db.commit()
    return MessageResponse(message="Đã đánh dấu tất cả đã đọc.")


@router.delete("/{notif_id}", response_model=MessageResponse)
def delete_notification(
    notif_id: int,
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Deletes a single notification for the current user:
    - Personal notification (`user_id == current_user.id`): deleted directly from `notifications`.
    - Broadcast notification (`user_id IS NULL`): soft-deleted strictly per-user via `notification_reads.is_deleted = True`
      so other users' inboxes are never affected.
    """
    notif = (
        db.query(Notification)
        .filter(Notification.id == notif_id, _user_notif_scope(current_user))
        .first()
    )
    if not notif:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="Không tìm thấy thông báo hoặc bạn không có quyền xóa.",
        )

    if notif.user_id == current_user.id:
        db.delete(notif)
        db.commit()
    else:
        existing_row = (
            db.query(NotificationRead)
            .filter(
                NotificationRead.notification_id == notif.id,
                NotificationRead.user_id == current_user.id,
            )
            .first()
        )
        if existing_row:
            existing_row.is_deleted = True
            db.commit()
        else:
            try:
                db.add(
                    NotificationRead(
                        notification_id=notif.id,
                        user_id=current_user.id,
                        read_at=vn_now(),
                        is_deleted=True,
                    )
                )
                db.commit()
            except IntegrityError:
                db.rollback()
                db.query(NotificationRead).filter(
                    NotificationRead.notification_id == notif.id,
                    NotificationRead.user_id == current_user.id,
                ).update({"is_deleted": True}, synchronize_session=False)
                db.commit()

    return MessageResponse(message="Đã xóa thông báo.")


@router.delete("", response_model=MessageResponse)
def delete_all_notifications(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Clears all notifications visible to the current user:
    - Personal notifications are hard-deleted.
    - Broadcast notifications are marked `is_deleted = True` strictly for `current_user.id`.
    """
    # 1. Remove personal notifications owned by this user
    db.query(Notification).filter(Notification.user_id == current_user.id).delete(
        synchronize_session=False
    )

    # 2. Mark all visible broadcast notifications deleted strictly for this user
    broadcast_ids = [
        row[0]
        for row in db.query(Notification.id)
        .filter(
            Notification.user_id.is_(None),
            Notification.target_role.in_([current_user.role, "all"]),
        )
        .all()
    ]
    if broadcast_ids:
        existing_rows = (
            db.query(NotificationRead.notification_id)
            .filter(
                NotificationRead.user_id == current_user.id,
                NotificationRead.notification_id.in_(broadcast_ids),
            )
            .all()
        )
        existing_ids = {row[0] for row in existing_rows}
        if existing_ids:
            db.query(NotificationRead).filter(
                NotificationRead.user_id == current_user.id,
                NotificationRead.notification_id.in_(existing_ids),
            ).update({"is_deleted": True}, synchronize_session=False)

        now = vn_now()
        for nid in broadcast_ids:
            if nid not in existing_ids:
                try:
                    with db.begin_nested():
                        db.add(
                            NotificationRead(
                                notification_id=nid,
                                user_id=current_user.id,
                                read_at=now,
                                is_deleted=True,
                            )
                        )
                        db.flush()
                except IntegrityError:
                    pass

    db.commit()
    return MessageResponse(message="Đã xóa toàn bộ thông báo.")
