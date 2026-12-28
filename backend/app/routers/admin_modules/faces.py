"""
KMA Hub — Admin 1:1 Student Face Photo Management Sub-Router (DEC-03a & DEC-04a)
File: backend/app/routers/admin_modules/faces.py
"""

import os
import tempfile
import zipfile
from typing import List, Optional

from fastapi import APIRouter, Depends, File, Form, HTTPException, Query, UploadFile, status
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session, joinedload
from starlette.concurrency import run_in_threadpool

from ...core.database import SessionLocal, get_db
from ...core.dependencies import require_role
from ...core.time_utils import vn_now
from ...models.models import StudentFaceProfile, User
from ...schemas.schemas import (
    AdminFacesBulkDeleteRequest,
    BulkActionResponse,
    BulkActionSkippedItem,
    BulkFaceItemResult,
    BulkFaceUploadResponse,
    MessageResponse,
    StudentFaceProfileResponse,
)
from ...services.face_ai import (
    extract_embedding_from_image_hook,
    get_ai_engine_status,
    invalidate_embedding_cache,
)
from ...services.system_config_service import escape_like, record_audit_log
from ...services.uploads import (
    MAX_IMAGE_BYTES,
    UPLOAD_ROOT,
    delete_uploaded_file,
    save_image_bytes,
    save_uploaded_image,
)
from .common import (
    MAX_BULK_FACE_FILES,
    MAX_BULK_ZIP_BYTES,
    MAX_BULK_ZIP_UNCOMPRESSED_BYTES,
)

router = APIRouter()


@router.get("/faces", response_model=List[StudentFaceProfileResponse])
def list_student_face_profiles(
    search: Optional[str] = Query(None),
    status_filter: Optional[str] = Query(None, alias="status"),
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """Lists all student accounts and their 1:1 verification face photos."""
    _ = current_user
    query = db.query(User).options(joinedload(User.face_profile)).filter(User.role == "student")
    if search and search.strip():
        s = f"%{escape_like(search.strip())}%"
        query = query.filter(
            (User.student_code.ilike(s, escape="\\"))
            | (User.username.ilike(s, escape="\\"))
            | (User.full_name.ilike(s, escape="\\"))
            | (User.class_name.ilike(s, escape="\\"))
        )
    students = query.order_by(User.student_code.asc(), User.username.asc()).all()

    results = []
    for stu in students:
        fp = stu.face_profile
        has_face = fp is not None
        if status_filter == "enrolled" and not has_face:
            continue
        if status_filter == "missing" and has_face:
            continue
        results.append(
            StudentFaceProfileResponse(
                user_id=stu.id,
                student_code=stu.student_code or stu.username.upper(),
                username=stu.username,
                full_name=stu.full_name,
                email=stu.email,
                class_name=stu.class_name,
                cohort=stu.cohort,
                faculty=stu.faculty,
                is_active=bool(stu.is_active),
                has_face_profile=has_face,
                image_url=fp.image_url if fp else None,
                file_name=fp.file_name if fp else None,
                updated_at=fp.updated_at if fp else None,
            )
        )
    return results


def _extract_zip_candidates_streaming(
    zip_disk_path: str,
    zip_display_name: str,
    student_meta_by_code: dict,
    overwrite: bool,
    remaining_slots: int,
    max_uncompressed_bytes: int,
) -> tuple[List[dict], int, int]:
    """
    SEC-AUD-07 & SEC-L02: Runs inside threadpool over an on-disk temp ZIP file.
    - Checks student MSSV match & overwrite policy BEFORE decompressing each entry.
    - Reads bounded actual decompressed bytes (`MAX_IMAGE_BYTES + 1`) instead of trusting `info.file_size`.
    - Persists matching valid images immediately to disk so peak RAM stays minimal.
    Returns (list of prepared candidate dicts, total_entries_seen, total_actual_uncompressed_bytes).
    """
    candidates: List[dict] = []
    total_seen = 0
    total_actual_bytes = 0
    saved_urls_in_zip: List[str] = []

    try:
        with zipfile.ZipFile(zip_disk_path, "r") as zf:
            for info in zf.infolist():
                if info.is_dir():
                    continue
                norm_path = info.filename.replace("\\", "/")
                if "__MACOSX/" in norm_path or norm_path.startswith("..") or "/../" in norm_path:
                    continue
                base = os.path.basename(norm_path)
                if not base or base.startswith(".") or base.startswith("._"):
                    continue
                if total_seen >= remaining_slots:
                    break

                total_seen += 1
                stem = os.path.splitext(base)[0].strip().upper()
                meta = student_meta_by_code.get(stem)
                if not meta:
                    candidates.append({"kind": "not_found", "fname": base, "stem": stem})
                    continue

                if meta["has_face"] and not overwrite:
                    candidates.append({"kind": "skipped_existing", "fname": base, "stem": stem, "meta": meta})
                    continue

                # Stream bounded decompressed bytes and track ACTUAL bytes read (blocks ZIP bombs)
                chunks: List[bytes] = []
                entry_len = 0
                with zf.open(info, "r") as member_stream:
                    while entry_len <= MAX_IMAGE_BYTES:
                        chunk = member_stream.read(min(262144, (MAX_IMAGE_BYTES + 1) - entry_len))
                        if not chunk:
                            break
                        entry_len += len(chunk)
                        total_actual_bytes += len(chunk)
                        if total_actual_bytes > max_uncompressed_bytes:
                            raise HTTPException(
                                status_code=413,
                                detail="Tổng dung lượng giải nén ZIP thực tế vượt quá 1GB.",
                            )
                        chunks.append(chunk)

                raw_bytes = b"".join(chunks)
                try:
                    new_url, orig_name = save_image_bytes(raw_bytes, base, "faces")
                    saved_urls_in_zip.append(new_url)
                    candidates.append(
                        {
                            "kind": "saved",
                            "fname": base,
                            "stem": stem,
                            "meta": meta,
                            "new_url": new_url,
                            "orig_name": orig_name,
                        }
                    )
                except HTTPException as exc:
                    candidates.append(
                        {
                            "kind": "invalid_file",
                            "fname": base,
                            "stem": stem,
                            "meta": meta,
                            "error": str(exc.detail),
                        }
                    )
    except HTTPException:
        for u in saved_urls_in_zip:
            delete_uploaded_file(u)
        raise
    except zipfile.BadZipFile as exc:
        for u in saved_urls_in_zip:
            delete_uploaded_file(u)
        raise HTTPException(status_code=400, detail=f"Tệp '{zip_display_name}' không phải file ZIP hợp lệ.") from exc
    except Exception:
        for u in saved_urls_in_zip:
            delete_uploaded_file(u)
        raise

    return candidates, total_seen, total_actual_bytes


def _load_student_face_meta_sync() -> tuple[dict, dict]:
    """Loads student metadata snapshot off the asyncio event loop using a dedicated SessionLocal."""
    worker_db = SessionLocal()
    try:
        students = (
            worker_db.query(User)
            .options(joinedload(User.face_profile))
            .filter(User.role == "student")
            .all()
        )
        student_info_by_id = {}
        student_meta_by_code = {}
        for stu in students:
            meta = {
                "user_id": stu.id,
                "student_code": stu.student_code or stu.username,
                "full_name": stu.full_name,
                "has_face": stu.face_profile is not None,
            }
            student_info_by_id[stu.id] = meta
            if stu.student_code:
                student_meta_by_code[stu.student_code.strip().upper()] = meta
            if stu.username:
                student_meta_by_code[stu.username.strip().upper()] = meta
        return student_info_by_id, student_meta_by_code
    finally:
        worker_db.close()


def _commit_bulk_faces_sync(
    *,
    actor_id: str,
    overwrite: bool,
    total_files_seen: int,
    valid_writes: List[dict],
    indexed_items: List[tuple[int, BulkFaceItemResult]],
    skipped_existing_count: int,
    not_found_count: int,
    no_face_count: int,
    error_count: int,
    now,
) -> tuple[BulkFaceUploadResponse, List[str], List[str], dict[str, str]]:
    """Executes Phase 2 DB row locks, upserts, and audit commit off the asyncio event loop."""
    worker_db = SessionLocal()
    success_count = 0
    old_urls_to_delete: List[str] = []
    updated_user_ids: List[str] = []
    final_url_by_user: dict[str, str] = {}
    try:
        if valid_writes:
            valid_writes.sort(key=lambda w: (w["user_id"], w["seq"]))
            target_user_ids = sorted({w["user_id"] for w in valid_writes})
            # Global lock order: lock targets + actor together in ascending User.id order
            all_lock_ids = sorted(set(target_user_ids) | {actor_id})

            locked_user_by_id = {
                u.id: u
                for u in worker_db.query(User)
                .filter(User.id.in_(all_lock_ids))
                .order_by(User.id)
                .populate_existing()
                .with_for_update()
                .all()
            }
            actor = locked_user_by_id.get(actor_id)
            if not actor or not bool(actor.is_active):
                worker_db.rollback()
                raise HTTPException(
                    status_code=status.HTTP_401_UNAUTHORIZED,
                    detail="Tài khoản không tồn tại hoặc đã bị vô hiệu hóa.",
                )
            if actor.role != "admin":
                worker_db.rollback()
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail="Bạn không có quyền thực hiện thao tác quản trị này.",
                )
            locked_fp_by_user_id = {
                fp.user_id: fp
                for fp in worker_db.query(StudentFaceProfile)
                .filter(StudentFaceProfile.user_id.in_(target_user_ids))
                .order_by(StudentFaceProfile.user_id)
                .populate_existing()
                .with_for_update()
                .all()
            }

            for w in valid_writes:
                seq = w["seq"]
                uid = w["user_id"]
                stu_code = w["student_code"]
                stu_name = w["full_name"]
                fname = w["fname"]
                new_url = w["new_url"]
                orig_name = w["orig_name"]
                extracted_vec = w["extracted_vec"]

                old_url: Optional[str] = None
                role_invalid = False
                concurrent_skip = False
                try:
                    with worker_db.begin_nested():
                        locked_student = locked_user_by_id.get(uid)
                        if not locked_student or locked_student.role != "student":
                            role_invalid = True
                        else:
                            locked_fp = locked_fp_by_user_id.get(uid)
                            if locked_fp is not None and not overwrite:
                                concurrent_skip = True
                            else:
                                old_url = locked_fp.image_url if locked_fp else None
                                if locked_fp:
                                    locked_fp.image_url = new_url
                                    locked_fp.file_name = orig_name
                                    locked_fp.face_encoding = extracted_vec
                                    locked_fp.updated_by = actor_id
                                    locked_fp.updated_at = now
                                else:
                                    fp = StudentFaceProfile(
                                        user_id=locked_student.id,
                                        image_url=new_url,
                                        file_name=orig_name,
                                        face_encoding=extracted_vec,
                                        updated_by=actor_id,
                                        created_at=now,
                                        updated_at=now,
                                    )
                                    worker_db.add(fp)
                                    locked_student.face_profile = fp

                                locked_student.face_encoding = extracted_vec
                                locked_student.face_registered_at = now
                                locked_student.avatar_url = new_url
                                worker_db.flush()
                                locked_fp_by_user_id[uid] = locked_student.face_profile
                except IntegrityError:
                    delete_uploaded_file(new_url)
                    error_count += 1
                    indexed_items.append(
                        (
                            seq,
                            BulkFaceItemResult(
                                file_name=fname,
                                student_code=stu_code,
                                full_name=stu_name,
                                status="error",
                                message="Xung đột dữ liệu khi lưu ảnh khuôn mặt (có thể đang được cập nhật đồng thời).",
                            ),
                        )
                    )
                    continue

                if role_invalid:
                    delete_uploaded_file(new_url)
                    error_count += 1
                    indexed_items.append(
                        (
                            seq,
                            BulkFaceItemResult(
                                file_name=fname,
                                student_code=stu_code,
                                full_name=stu_name,
                                status="error",
                                message="Tài khoản không còn là sinh viên hoặc đã bị thay đổi vai trò trong lúc xử lý.",
                            ),
                        )
                    )
                    continue

                if concurrent_skip:
                    delete_uploaded_file(new_url)
                    skipped_existing_count += 1
                    indexed_items.append(
                        (
                            seq,
                            BulkFaceItemResult(
                                file_name=fname,
                                student_code=stu_code,
                                full_name=stu_name,
                                status="skipped_existing",
                                message="Sinh viên đã có ảnh khuôn mặt (bỏ qua do không bật ghi đè).",
                            ),
                        )
                    )
                    continue

                final_url_by_user[uid] = new_url
                updated_user_ids.append(uid)
                if old_url and old_url != new_url:
                    old_urls_to_delete.append(old_url)

                success_count += 1
                indexed_items.append(
                    (
                        seq,
                        BulkFaceItemResult(
                            file_name=fname,
                            student_code=stu_code,
                            full_name=stu_name,
                            status="success",
                            message="Đã gán ảnh khuôn mặt và trích xuất đặc trưng thành công."
                            if extracted_vec
                            else "Đã gán ảnh khuôn mặt thành công.",
                        ),
                    )
                )

        else:
            actor = (
                worker_db.query(User)
                .filter(User.id == actor_id)
                .populate_existing()
                .with_for_update(read=True)
                .first()
            )
            if not actor or not bool(actor.is_active):
                worker_db.rollback()
                raise HTTPException(
                    status_code=status.HTTP_401_UNAUTHORIZED,
                    detail="Tài khoản không tồn tại hoặc đã bị vô hiệu hóa.",
                )
            if actor.role != "admin":
                worker_db.rollback()
                raise HTTPException(
                    status_code=status.HTTP_403_FORBIDDEN,
                    detail="Bạn không có quyền thực hiện thao tác quản trị này.",
                )

        indexed_items.sort(key=lambda pair: pair[0])
        items = [item for _, item in indexed_items]

        record_audit_log(
            worker_db,
            actor,
            action="Nhập hàng loạt ảnh khuôn mặt sinh viên",
            target=f"{total_files_seen} tệp ảnh",
            detail=(
                f"Thành công: {success_count} | Bỏ qua đã có: {skipped_existing_count} | "
                f"Không khớp MSSV: {not_found_count} | Không thấy mặt: {no_face_count} | Lỗi tệp: {error_count}."
            ),
        )
        worker_db.commit()

        resp = BulkFaceUploadResponse(
            total_files=total_files_seen,
            success_count=success_count,
            skipped_existing_count=skipped_existing_count,
            not_found_count=not_found_count,
            no_face_count=no_face_count,
            error_count=error_count,
            items=items[:300],
        )
        return resp, updated_user_ids, old_urls_to_delete, final_url_by_user
    except Exception:
        worker_db.rollback()
        raise
    finally:
        worker_db.close()


def _cleanup_bulk_face_files_sync(urls: List[str]) -> None:
    for u in urls:
        delete_uploaded_file(u)


@router.post("/faces/bulk", response_model=BulkFaceUploadResponse)
async def bulk_upload_student_faces(
    files: List[UploadFile] = File(...),
    overwrite: bool = Form(True),
    current_user: User = Depends(require_role(["admin"])),
):
    """
    Bulk Student Face Photo Upload (ADMIN-DEC-01, SEC-AUD-07, SEC-L02):
    Accepts multiple image files, folder uploads, OR .zip archives containing `<MSSV>.jpg/png/webp`.
    Offloads synchronous DB queries, ZIP extraction, ONNX inference, and DB batch commits to
    worker threads (dedicated SessionLocal) so the asyncio event loop (Kiosk QR) stays responsive.
    """
    if not files:
        raise HTTPException(status_code=400, detail="Vui lòng chọn ít nhất một tệp ảnh hoặc file .zip.")

    # Preload all students + face_profile off the event loop (avoids N+1 & blocking)
    student_info_by_id, student_meta_by_code = await run_in_threadpool(_load_student_face_meta_sync)

    candidates: List[dict] = []
    total_files_seen = 0
    total_zip_uncompressed_bytes = 0
    all_saved_urls: List[str] = []

    try:
        for up in files:
            fname = os.path.basename((up.filename or "").replace("\\", "/"))
            if not fname or fname.startswith("._") or fname.startswith("."):
                await up.close()
                continue
            remaining = MAX_BULK_FACE_FILES - total_files_seen
            if remaining <= 0:
                await up.close()
                break
            ext = os.path.splitext(fname)[1].lower()
            if ext == ".zip":
                remaining_uncompressed = MAX_BULK_ZIP_UNCOMPRESSED_BYTES - total_zip_uncompressed_bytes
                if remaining_uncompressed <= 0:
                    await up.close()
                    raise HTTPException(
                        status_code=413,
                        detail="Tổng dung lượng giải nén ZIP thực tế vượt quá 1GB.",
                    )
                tmp_zip_path = None
                try:
                    tmp_dir = os.path.join(UPLOAD_ROOT, ".tmp")
                    await run_in_threadpool(os.makedirs, tmp_dir, True)
                    tmp_f = await run_in_threadpool(
                        lambda: tempfile.NamedTemporaryFile(dir=tmp_dir, delete=False, suffix=".zip")
                    )
                    tmp_zip_path = tmp_f.name
                    try:
                        written = 0
                        while True:
                            chunk = await up.read(1024 * 1024)
                            if not chunk:
                                break
                            written += len(chunk)
                            if written > MAX_BULK_ZIP_BYTES:
                                raise HTTPException(
                                    status_code=413,
                                    detail=f"Tệp ZIP '{fname}' vượt quá giới hạn 500MB.",
                                )
                            await run_in_threadpool(tmp_f.write, chunk)
                    finally:
                        await run_in_threadpool(tmp_f.close)
                    zip_cands, seen_in_zip, actual_bytes_in_zip = await run_in_threadpool(
                        _extract_zip_candidates_streaming,
                        tmp_zip_path,
                        fname,
                        student_meta_by_code,
                        overwrite,
                        remaining,
                        remaining_uncompressed,
                    )
                    total_files_seen += seen_in_zip
                    total_zip_uncompressed_bytes += actual_bytes_in_zip
                    for c in zip_cands:
                        if c["kind"] == "saved":
                            all_saved_urls.append(c["new_url"])
                    candidates.extend(zip_cands)
                finally:
                    await up.close()
                    if tmp_zip_path and os.path.isfile(tmp_zip_path):
                        try:
                            await run_in_threadpool(os.remove, tmp_zip_path)
                        except OSError:
                            pass
            else:
                total_files_seen += 1
                stem = os.path.splitext(fname)[0].strip().upper()
                meta = student_meta_by_code.get(stem)
                if not meta:
                    await up.close()
                    candidates.append({"kind": "not_found", "fname": fname, "stem": stem})
                    continue
                if meta["has_face"] and not overwrite:
                    await up.close()
                    candidates.append({"kind": "skipped_existing", "fname": fname, "stem": stem, "meta": meta})
                    continue
                try:
                    raw = await up.read(MAX_IMAGE_BYTES + 1)
                finally:
                    await up.close()
                try:
                    new_url, orig_name = await run_in_threadpool(save_image_bytes, raw, fname, "faces")
                    all_saved_urls.append(new_url)
                    candidates.append(
                        {
                            "kind": "saved",
                            "fname": fname,
                            "stem": stem,
                            "meta": meta,
                            "new_url": new_url,
                            "orig_name": orig_name,
                        }
                    )
                except HTTPException as exc:
                    candidates.append(
                        {
                            "kind": "invalid_file",
                            "fname": fname,
                            "stem": stem,
                            "meta": meta,
                            "error": str(exc.detail),
                        }
                    )

        if not candidates:
            raise HTTPException(status_code=400, detail="Không tìm thấy tệp ảnh hợp lệ nào trong danh sách tải lên.")

        now = vn_now()
        engine_status = await run_in_threadpool(get_ai_engine_status)
        ai_ready = bool(engine_status.get("detector_ready") and engine_status.get("recognizer_ready"))

        indexed_items: List[tuple[int, BulkFaceItemResult]] = []
        valid_writes: List[dict] = []
        seen_valid_no_overwrite: set[str] = set()

        skipped_existing_count = 0
        not_found_count = 0
        no_face_count = 0
        error_count = 0

        # Phase 1: Run CPU-bound ONNX embedding extraction for ALL valid candidates
        # BEFORE acquiring any DB row locks (eliminates long locks during inference).
        for seq, cand in enumerate(candidates):
            kind = cand["kind"]
            fname = cand["fname"]
            stem = cand["stem"]

            if kind == "not_found":
                not_found_count += 1
                indexed_items.append(
                    (
                        seq,
                        BulkFaceItemResult(
                            file_name=fname,
                            student_code=stem or "(trống)",
                            status="not_found",
                            message=f"Không tìm thấy sinh viên có MSSV '{stem}' trong CSDL.",
                        ),
                    )
                )
                continue

            meta = cand["meta"]
            stu_info = student_info_by_id[meta["user_id"]]
            stu_id = stu_info["user_id"]
            stu_code = stu_info["student_code"] or stem
            stu_name = stu_info["full_name"]

            if kind == "skipped_existing":
                skipped_existing_count += 1
                indexed_items.append(
                    (
                        seq,
                        BulkFaceItemResult(
                            file_name=fname,
                            student_code=stu_code,
                            full_name=stu_name,
                            status="skipped_existing",
                            message="Sinh viên đã có ảnh khuôn mặt (bỏ qua do không bật ghi đè).",
                        ),
                    )
                )
                continue

            if kind == "invalid_file":
                error_count += 1
                indexed_items.append(
                    (
                        seq,
                        BulkFaceItemResult(
                            file_name=fname,
                            student_code=stu_code,
                            full_name=stu_name,
                            status="invalid_file",
                            message=cand["error"],
                        ),
                    )
                )
                continue

            new_url = cand["new_url"]
            orig_name = cand["orig_name"]

            # Re-check overwrite if duplicate filename for same student appeared earlier in the same batch
            if not overwrite and (stu_info["has_face"] or stu_id in seen_valid_no_overwrite):
                await run_in_threadpool(delete_uploaded_file, new_url)
                skipped_existing_count += 1
                indexed_items.append(
                    (
                        seq,
                        BulkFaceItemResult(
                            file_name=fname,
                            student_code=stu_code,
                            full_name=stu_name,
                            status="skipped_existing",
                            message="Sinh viên đã có ảnh khuôn mặt (bỏ qua do không bật ghi đè).",
                        ),
                    )
                )
                continue

            extracted_vec = await run_in_threadpool(extract_embedding_from_image_hook, new_url)
            if ai_ready and extracted_vec is None:
                await run_in_threadpool(delete_uploaded_file, new_url)
                no_face_count += 1
                indexed_items.append(
                    (
                        seq,
                        BulkFaceItemResult(
                            file_name=fname,
                            student_code=stu_code,
                            full_name=stu_name,
                            status="no_face",
                            message="AI không phát hiện thấy khuôn mặt rõ nét trong ảnh (đã từ chối lưu).",
                        ),
                    )
                )
                continue

            if not overwrite:
                seen_valid_no_overwrite.add(stu_id)
            valid_writes.append(
                {
                    "seq": seq,
                    "user_id": stu_id,
                    "student_code": stu_code,
                    "full_name": stu_name,
                    "fname": fname,
                    "new_url": new_url,
                    "orig_name": orig_name,
                    "extracted_vec": extracted_vec,
                }
            )

        # Phase 2: One short sorted `ORDER BY User.id FOR UPDATE` pass off the event loop
        resp, updated_user_ids, old_urls_to_delete, final_url_by_user = await run_in_threadpool(
            lambda: _commit_bulk_faces_sync(
                actor_id=current_user.id,
                overwrite=overwrite,
                total_files_seen=total_files_seen,
                valid_writes=valid_writes,
                indexed_items=indexed_items,
                skipped_existing_count=skipped_existing_count,
                not_found_count=not_found_count,
                no_face_count=no_face_count,
                error_count=error_count,
                now=now,
            )
        )
    except Exception:
        await run_in_threadpool(_cleanup_bulk_face_files_sync, all_saved_urls)
        raise
    finally:
        for up in files:
            try:
                await up.close()
            except Exception:
                pass

    active_final_urls = set(final_url_by_user.values())
    for uid in set(updated_user_ids):
        invalidate_embedding_cache(uid)
    stale_urls = [old_u for old_u in set(old_urls_to_delete) if old_u not in active_final_urls]
    if stale_urls:
        await run_in_threadpool(_cleanup_bulk_face_files_sync, stale_urls)

    return resp


@router.post("/faces/bulk-delete", response_model=BulkActionResponse)
def bulk_delete_student_face_profiles(
    payload: AdminFacesBulkDeleteRequest,
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """DEC-03a Bulk One-Way Face Deletion: removes ONLY verification photos & encodings (sorted FOR UPDATE, max 500 IDs)."""
    unique_ids = sorted(set(payload.user_ids))
    users_map = {
        u.id: u
        for u in db.query(User)
        .filter(User.id.in_(unique_ids))
        .order_by(User.id)
        .with_for_update()
        .all()
    }
    fp_map = {
        fp.user_id: fp
        for fp in db.query(StudentFaceProfile)
        .filter(StudentFaceProfile.user_id.in_(unique_ids))
        .order_by(StudentFaceProfile.user_id)
        .with_for_update()
        .all()
    }

    succeeded_ids: List[str] = []
    skipped: List[BulkActionSkippedItem] = []
    files_to_cleanup: List[str] = []
    cache_invalidate_ids: List[str] = []

    for uid in unique_ids:
        student = users_map.get(uid)
        if not student:
            skipped.append(
                BulkActionSkippedItem(
                    id=uid,
                    label=str(uid),
                    reason="Không tìm thấy tài khoản sinh viên.",
                )
            )
            continue

        code = student.student_code or student.username.upper()
        label = f"{code} ({student.full_name})"
        fp = fp_map.get(uid)
        if not fp:
            skipped.append(
                BulkActionSkippedItem(
                    id=uid,
                    label=label,
                    reason="Sinh viên này chưa có ảnh khuôn mặt xác minh.",
                )
            )
            continue

        old_url = fp.image_url
        db.delete(fp)
        student.face_encoding = None
        student.face_registered_at = None
        if old_url and student.avatar_url == old_url:
            student.avatar_url = None
        if old_url:
            files_to_cleanup.append(old_url)
        cache_invalidate_ids.append(student.id)
        succeeded_ids.append(student.id)

    if succeeded_ids:
        record_audit_log(
            db,
            current_user,
            action="Xóa ảnh khuôn mặt hàng loạt",
            target=f"{len(succeeded_ids)} sinh viên",
            detail=f"Thành công: {len(succeeded_ids)} | Bỏ qua: {len(skipped)} | Tài khoản sinh viên vẫn được giữ nguyên.",
        )
    db.commit()

    for uid in cache_invalidate_ids:
        invalidate_embedding_cache(uid)
    for url in files_to_cleanup:
        delete_uploaded_file(url)

    return BulkActionResponse(
        message=f"Đã xóa ảnh xác minh khuôn mặt của {len(succeeded_ids)} sinh viên"
        + (f" (bỏ qua {len(skipped)} tài khoản)." if skipped else "."),
        succeeded_count=len(succeeded_ids),
        skipped_count=len(skipped),
        succeeded_ids=succeeded_ids,
        skipped=skipped,
    )


def _check_student_exists_sync(user_id: str) -> None:
    db = SessionLocal()
    try:
        student = db.query(User).filter(User.id == user_id).first()
        if not student:
            raise HTTPException(status_code=404, detail="Không tìm thấy tài khoản sinh viên.")
        if student.role != "student":
            raise HTTPException(status_code=400, detail="Chỉ gán ảnh khuôn mặt xác minh cho tài khoản Sinh viên.")
    finally:
        db.close()


def _upsert_student_face_profile_sync(
    actor_id: str,
    user_id: str,
    new_url: str,
    orig_name: str,
    extracted_vec: Optional[List[float]],
) -> tuple[StudentFaceProfileResponse, Optional[str]]:
    db = SessionLocal()
    old_url: Optional[str] = None
    try:
        now = vn_now()
        actor = db.query(User).filter(User.id == actor_id).first()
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

        student = (
            db.query(User)
            .filter(User.id == user_id)
            .populate_existing()
            .with_for_update()
            .first()
        )
        if not student:
            raise HTTPException(status_code=404, detail="Không tìm thấy tài khoản sinh viên.")
        if student.role != "student":
            raise HTTPException(status_code=400, detail="Chỉ gán ảnh khuôn mặt xác minh cho tài khoản Sinh viên.")

        fp = (
            db.query(StudentFaceProfile)
            .filter(StudentFaceProfile.user_id == student.id)
            .populate_existing()
            .with_for_update()
            .first()
        )
        old_url = fp.image_url if fp else None
        is_update = fp is not None

        if fp:
            fp.image_url = new_url
            fp.file_name = orig_name
            fp.face_encoding = extracted_vec
            fp.updated_by = actor_id
            fp.updated_at = now
        else:
            fp = StudentFaceProfile(
                user_id=student.id,
                image_url=new_url,
                file_name=orig_name,
                face_encoding=extracted_vec,
                updated_by=actor_id,
                created_at=now,
                updated_at=now,
            )
            db.add(fp)

        student.face_encoding = extracted_vec
        student.face_registered_at = now
        student.avatar_url = new_url

        code = student.student_code or student.username.upper()
        record_audit_log(
            db,
            actor,
            action="Cập nhật ảnh khuôn mặt sinh viên" if is_update else "Thêm ảnh khuôn mặt sinh viên",
            target=f"{code} ({student.full_name})",
            detail=f"Tệp: {orig_name} | Liên kết 1-1 với tài khoản {code}.",
        )
        db.commit()
        db.refresh(fp)
        resp = StudentFaceProfileResponse(
            user_id=student.id,
            student_code=code,
            username=student.username,
            full_name=student.full_name,
            email=student.email,
            class_name=student.class_name,
            cohort=student.cohort,
            faculty=student.faculty,
            is_active=bool(student.is_active),
            has_face_profile=True,
            image_url=fp.image_url,
            file_name=fp.file_name,
            updated_at=fp.updated_at,
        )
        return resp, old_url
    except IntegrityError:
        db.rollback()
        raise HTTPException(
            status_code=409,
            detail="Xung đột dữ liệu khi cập nhật ảnh khuôn mặt (có thể đang được xử lý đồng thời). Vui lòng thử lại.",
        )
    except Exception:
        db.rollback()
        raise
    finally:
        db.close()


@router.post("/faces/{user_id}", response_model=StudentFaceProfileResponse)
async def upsert_student_face_profile(
    user_id: str,
    face_image: UploadFile = File(...),
    current_user: User = Depends(require_role(["admin"])),
):
    """
    Admin adds or replaces the single (1:1) verification face photo for a student.
    Runs DB + ONNX extraction off the asyncio event loop (`run_in_threadpool`) so Kiosk QR never stalls.
    """
    actor_id = current_user.id
    await run_in_threadpool(_check_student_exists_sync, user_id)

    new_url, orig_name = await save_uploaded_image(face_image, "faces")
    old_url: Optional[str] = None
    try:
        engine_status = await run_in_threadpool(get_ai_engine_status)
        ai_ready = bool(engine_status.get("detector_ready") and engine_status.get("recognizer_ready"))
        extracted_vec = await run_in_threadpool(extract_embedding_from_image_hook, new_url)
        if ai_ready and extracted_vec is None:
            raise HTTPException(
                status_code=400,
                detail="AI không phát hiện thấy đúng 1 khuôn mặt rõ nét trong ảnh. Vui lòng chọn ảnh chân dung chụp chính diện rõ mặt.",
            )
        resp, old_url = await run_in_threadpool(
            _upsert_student_face_profile_sync,
            actor_id,
            user_id,
            new_url,
            orig_name,
            extracted_vec,
        )
    except Exception:
        delete_uploaded_file(new_url)
        raise

    invalidate_embedding_cache(user_id)
    if old_url and old_url != new_url:
        delete_uploaded_file(old_url)
    return resp


@router.delete("/faces/{user_id}", response_model=MessageResponse)
def delete_student_face_profile(
    user_id: str,
    current_user: User = Depends(require_role(["admin"])),
    db: Session = Depends(get_db),
):
    """
    DEC-03a Strict One-Way Deletion:
    Removes ONLY the student's verification photo & biometric record.
    NEVER deletes or locks the student's user account.
    """
    student = db.query(User).filter(User.id == user_id).with_for_update().first()
    if not student:
        raise HTTPException(status_code=404, detail="Không tìm thấy tài khoản sinh viên.")

    fp = (
        db.query(StudentFaceProfile)
        .filter(StudentFaceProfile.user_id == student.id)
        .with_for_update()
        .first()
    )
    if not fp:
        raise HTTPException(status_code=404, detail="Sinh viên này chưa có ảnh khuôn mặt xác minh.")

    old_url = fp.image_url
    db.delete(fp)
    student.face_encoding = None
    student.face_registered_at = None
    if old_url and student.avatar_url == old_url:
        student.avatar_url = None

    code = student.student_code or student.username.upper()
    record_audit_log(
        db,
        current_user,
        action="Xóa ảnh khuôn mặt sinh viên",
        target=f"{code} ({student.full_name})",
        detail="Đã gỡ ảnh xác minh (tài khoản sinh viên vẫn được giữ nguyên).",
    )
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(
            status_code=409,
            detail="Xung đột dữ liệu khi xóa ảnh khuôn mặt (có thể đang được xử lý đồng thời). Vui lòng thử lại.",
        )
    invalidate_embedding_cache(student.id)

    delete_uploaded_file(old_url)
    return MessageResponse(message=f"Đã xóa ảnh xác minh khuôn mặt của {code} (tài khoản vẫn được giữ nguyên).")
