"""
KMA Hub — Notifications API Router (Per-User Broadcast Read & Delete State — SEC-08)
File: backend/app/routers/notifications.py
"""

from typing import List
from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy.dialects.mysql import insert as mysql_insert
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session
from sqlalchemy import or_, and_

from ..core.database import get_db
from ..core.dependencies import get_current_user
from ..core.time_utils import vn_now
from ..models.models import Notification, NotificationRead, User
from ..schemas.schemas import NotificationResponse, MessageResponse

router = APIRouter(prefix="/notifications", tags=["Notifications"])


def _direct_allowed_roles(current_user: User) -> List[str]:
    """Admins also manage events as organizers, so they receive direct 'btc' organizer notifications."""
    roles = [current_user.role, "all"]
    if current_user.role == "admin":
        roles.append("btc")
    return roles


def _user_notif_scope(current_user: User):
    broadcast_roles = [current_user.role, "all"]
    if current_user.role == "admin":
        broadcast_roles.append("btc")
    direct_roles = _direct_allowed_roles(current_user)
    broadcast_base = Notification.user_id.is_(None)
    if current_user.created_at is not None:
        broadcast_base = and_(broadcast_base, Notification.created_at >= current_user.created_at)
    return or_(
        and_(
            Notification.user_id == current_user.id,
            Notification.target_role.in_(direct_roles),
        ),
        and_(
            broadcast_base,
            Notification.target_role.in_(broadcast_roles),
        ),
    )


def _visible_broadcast_ids(
    db: Session,
    current_user: User,
    *,
    skip_already_read: bool = False,
    skip_already_deleted: bool = False,
) -> List[int]:
    """
    Returns IDs of broadcast notifications visible to `current_user` (matching `_user_notif_scope`),
    optionally skipping broadcasts that already have a matching `NotificationRead` receipt to avoid redundant upserts.
    """
    broadcast_roles = [current_user.role, "all"]
    if current_user.role == "admin":
        broadcast_roles.append("btc")
    broadcast_q = db.query(Notification.id).filter(
        Notification.user_id.is_(None),
        Notification.target_role.in_(broadcast_roles),
    )
    if current_user.created_at is not None:
        broadcast_q = broadcast_q.filter(Notification.created_at >= current_user.created_at)
    if skip_already_read or skip_already_deleted:
        broadcast_q = broadcast_q.outerjoin(
            NotificationRead,
            and_(
                NotificationRead.notification_id == Notification.id,
                NotificationRead.user_id == current_user.id,
            ),
        )
        if skip_already_read:
            broadcast_q = broadcast_q.filter(NotificationRead.notification_id.is_(None))
        elif skip_already_deleted:
            broadcast_q = broadcast_q.filter(
                or_(
                    NotificationRead.notification_id.is_(None),
                    NotificationRead.is_deleted == False,  # noqa: E712
                )
            )
    return [row[0] for row in broadcast_q.all()]


def _upsert_broadcast_reads(
    db: Session,
    user_id: str,
    ids: List[int],
    is_deleted: bool,
) -> None:
    """Bulk upserts per-user `notification_reads` rows for broadcasts (MySQL native + safe fallback)."""
    if not ids:
        return
    now = vn_now()
    rows = [
        {
            "notification_id": nid,
            "user_id": user_id,
            "read_at": now,
            "is_deleted": is_deleted,
        }
        for nid in ids
    ]
    bind = db.get_bind()
    if bind is not None and bind.dialect.name == "mysql":
        for i in range(0, len(rows), 500):
            chunk = rows[i : i + 500]
            if is_deleted:
                stmt = mysql_insert(NotificationRead).values(chunk).on_duplicate_key_update(is_deleted=True)
            else:
                stmt = mysql_insert(NotificationRead).values(chunk).prefix_with("IGNORE")
            db.execute(stmt)
        return

    existing_ids = {
        row[0]
        for row in db.query(NotificationRead.notification_id)
        .filter(
            NotificationRead.user_id == user_id,
            NotificationRead.notification_id.in_(ids),
        )
        .all()
    }
    if is_deleted and existing_ids:
        db.query(NotificationRead).filter(
            NotificationRead.user_id == user_id,
            NotificationRead.notification_id.in_(existing_ids),
        ).update({"is_deleted": True}, synchronize_session=False)
    missing = [r for r in rows if r["notification_id"] not in existing_ids]
    if missing:
        try:
            with db.begin_nested():
                db.bulk_insert_mappings(NotificationRead, missing)
        except IntegrityError:
            for row in missing:
                try:
                    with db.begin_nested():
                        db.add(NotificationRead(**row))
                        db.flush()
                except IntegrityError:
                    if is_deleted:
                        db.query(NotificationRead).filter(
                            NotificationRead.user_id == user_id,
                            NotificationRead.notification_id == row["notification_id"],
                        ).update({"is_deleted": True}, synchronize_session=False)


@router.get("", response_model=List[NotificationResponse])
def get_notifications(
    current_user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """
    Returns recent non-deleted notifications targeting the user or broadcast to their role / all users.
    SEC-08: Broadcast notifications resolve `is_read` and `is_deleted` strictly per-user via
    a single LEFT OUTER JOIN against `notification_reads`.
    """
    rows = (
        db.query(Notification, NotificationRead.notification_id, NotificationRead.is_deleted)
        .outerjoin(
            NotificationRead,
            and_(
                NotificationRead.notification_id == Notification.id,
                NotificationRead.user_id == current_user.id,
            ),
        )
        .filter(
            _user_notif_scope(current_user),
            or_(
                Notification.user_id == current_user.id,
                NotificationRead.notification_id.is_(None),
                NotificationRead.is_deleted == False,  # noqa: E712
            ),
        )
        .order_by(Notification.created_at.desc(), Notification.id.desc())
        .limit(30)
        .all()
    )

    return [
        NotificationResponse(
            id=n.id,
            title=n.title,
            content=n.content,
            type=n.type,
            link=n.link,
            is_read=(
                bool(n.is_read)
                if n.user_id == current_user.id
                else (read_nid is not None and not bool(read_is_deleted))
            ),
            created_at=n.created_at,
        )
        for n, read_nid, read_is_deleted in rows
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
    # 1. Direct notifications owned by this user in their active role
    db.query(Notification).filter(
        Notification.user_id == current_user.id,
        Notification.target_role.in_(_direct_allowed_roles(current_user)),
        Notification.is_read == False,  # noqa: E712
    ).update({"is_read": True}, synchronize_session=False)

    # 2. Broadcast notifications visible to this user's role (skip already-read/deleted receipts)
    broadcast_ids = _visible_broadcast_ids(db, current_user, skip_already_read=True)
    _upsert_broadcast_reads(db, current_user.id, broadcast_ids, is_deleted=False)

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
    # 1. Remove personal notifications owned by this user in their active role
    db.query(Notification).filter(
        Notification.user_id == current_user.id,
        Notification.target_role.in_(_direct_allowed_roles(current_user)),
    ).delete(
        synchronize_session=False
    )

    # 2. Mark all visible broadcast notifications deleted strictly for this user (skip already-deleted receipts)
    broadcast_ids = _visible_broadcast_ids(db, current_user, skip_already_deleted=True)
    _upsert_broadcast_reads(db, current_user.id, broadcast_ids, is_deleted=True)

    db.commit()
    return MessageResponse(message="Đã xóa toàn bộ thông báo.")
