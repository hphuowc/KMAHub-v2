"""
KMA Hub — Safe Upload, Protected Media Path Resolution & Disk Cleanup Service
File: backend/app/services/uploads.py
"""

import io
import logging
import os
import re
from threading import Lock
import uuid
from typing import Dict, Optional, Tuple
from fastapi import HTTPException, UploadFile
from starlette.concurrency import run_in_threadpool

logger = logging.getLogger(__name__)

BACKEND_ROOT = os.path.realpath(os.path.join(os.path.dirname(__file__), "..", ".."))
UPLOAD_ROOT = os.path.realpath(os.path.join(BACKEND_ROOT, "uploads"))
FRONTEND_PUBLIC_DIR = os.path.realpath(os.path.join(BACKEND_ROOT, "..", "frontend", "public"))
THUMBS_ROOT = os.path.realpath(os.path.join(UPLOAD_ROOT, ".thumbs"))
ALLOWED_THUMB_SIZES = {128, 256, 512}
PUBLIC_SUBDIRS = {"banners"}
PROTECTED_SUBDIRS = {"faces", "evidences", "attendance"}
ALLOWED_SUBDIRS = PUBLIC_SUBDIRS | PROTECTED_SUBDIRS
MAX_IMAGE_BYTES = 5 * 1024 * 1024  # 5 MB
MAX_IMAGE_PIXELS = 16_000_000  # 16 MP cap to block decompression bombs (SEC-AUD-06)
MAX_IMAGE_DIMENSION = 4096  # Max width or height in pixels

MAGIC_EXTS = {
    "jpg": "image/jpeg",
    "png": "image/png",
    "webp": "image/webp",
}

_SAFE_MEDIA_FILENAME_RE = re.compile(r"^[0-9a-f]{32}\.(jpg|png|webp)$")

_THUMB_LOCKS_GUARD = Lock()
_THUMB_LOCKS: Dict[Tuple[str, int, str], Tuple[Lock, int]] = {}


def _acquire_thumb_lock(lock_key: Tuple[str, int, str]) -> Lock:
    with _THUMB_LOCKS_GUARD:
        entry = _THUMB_LOCKS.get(lock_key)
        if entry is None:
            lock = Lock()
            _THUMB_LOCKS[lock_key] = (lock, 1)
        else:
            lock, refs = entry
            _THUMB_LOCKS[lock_key] = (lock, refs + 1)
        return lock


def _release_thumb_lock(lock_key: Tuple[str, int, str]) -> None:
    with _THUMB_LOCKS_GUARD:
        entry = _THUMB_LOCKS.get(lock_key)
        if entry is not None:
            lock, refs = entry
            if refs <= 1:
                _THUMB_LOCKS.pop(lock_key, None)
            else:
                _THUMB_LOCKS[lock_key] = (lock, refs - 1)


def ensure_upload_dirs() -> None:
    os.makedirs(UPLOAD_ROOT, exist_ok=True)
    for sub in ALLOWED_SUBDIRS:
        os.makedirs(os.path.join(UPLOAD_ROOT, sub), exist_ok=True)


def detect_image_ext(content: bytes) -> str:
    """Validates image magic bytes to prevent spoofed MIME types or script uploads."""
    if len(content) >= 3 and content[:3] == b"\xff\xd8\xff":
        return "jpg"
    if len(content) >= 8 and content[:8] == b"\x89PNG\r\n\x1a\n":
        return "png"
    if len(content) >= 12 and content[:4] == b"RIFF" and content[8:12] == b"WEBP":
        return "webp"
    return ""


def _validate_image_dimensions(content: bytes) -> None:
    """SEC-AUD-06: Inspects image header via Pillow before disk write to block decompression bombs."""
    try:
        from PIL import Image
    except ImportError:
        return

    Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS
    try:
        with Image.open(io.BytesIO(content)) as im:
            w, h = im.size
            if w <= 0 or h <= 0 or (w * h) > MAX_IMAGE_PIXELS or max(w, h) > MAX_IMAGE_DIMENSION:
                raise HTTPException(
                    status_code=400,
                    detail=f"Độ phân giải ảnh quá lớn (tối đa {MAX_IMAGE_DIMENSION}×{MAX_IMAGE_DIMENSION} pixel, không quá 16MP).",
                )
            im.verify()
    except HTTPException:
        raise
    except Image.DecompressionBombError as exc:
        raise HTTPException(
            status_code=400,
            detail="Ảnh vượt quá giới hạn pixel an toàn (nghi ngờ ảnh nén cực lớn).",
        ) from exc
    except Exception as exc:
        raise HTTPException(
            status_code=400,
            detail="Tệp ảnh bị lỗi cấu trúc hoặc không thể đọc được.",
        ) from exc


def validate_image_bytes(content: bytes) -> str:
    """Validates raw image bytes (non-empty, 5MB cap, magic bytes, 16MP/4096px Pillow header) without writing to disk."""
    if not content:
        raise HTTPException(status_code=400, detail="Tệp ảnh trống.")
    if len(content) > MAX_IMAGE_BYTES:
        raise HTTPException(
            status_code=413,
            detail="Dung lượng ảnh vượt quá giới hạn cho phép (tối đa 5MB).",
        )

    ext = detect_image_ext(content)
    if not ext:
        raise HTTPException(
            status_code=400,
            detail="Tệp không phải ảnh hợp lệ. Chỉ chấp nhận định dạng JPG, PNG hoặc WEBP.",
        )

    _validate_image_dimensions(content)
    return ext


async def read_and_validate_uploaded_image(file: UploadFile) -> Tuple[bytes, str]:
    """Reads an UploadFile with bounded MAX_IMAGE_BYTES+1 cap and validates image bytes in memory."""
    try:
        content = await file.read(MAX_IMAGE_BYTES + 1)
    finally:
        await file.close()
    await run_in_threadpool(validate_image_bytes, content)
    return content, (file.filename or "image")


def _sanitize_image_bytes(content: bytes, ext: str) -> bytes:
    """
    F-08: Re-encodes uploaded images through Pillow with EXIF orientation applied
    (`ImageOps.exif_transpose`) and strips all EXIF GPS/device PII metadata & trailing bytes.
    """
    from PIL import Image, ImageOps

    Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS
    try:
        with Image.open(io.BytesIO(content)) as im:
            im = ImageOps.exif_transpose(im)
            out = io.BytesIO()
            if ext == "jpg":
                if im.mode != "RGB":
                    im = im.convert("RGB")
                im.save(out, format="JPEG", quality=90, optimize=True)
            elif ext == "png":
                if im.mode not in ("RGB", "RGBA", "L", "LA"):
                    im = im.convert("RGBA" if "transparency" in im.info else "RGB")
                im.save(out, format="PNG", optimize=True)
            elif ext == "webp":
                if im.mode not in ("RGB", "RGBA"):
                    im = im.convert("RGBA" if "transparency" in im.info else "RGB")
                im.save(out, format="WEBP", quality=90)
            else:
                raise HTTPException(
                    status_code=400,
                    detail="Định dạng ảnh không được hỗ trợ.",
                )
            sanitized = out.getvalue()
            if not sanitized:
                raise HTTPException(status_code=400, detail="Không thể xử lý dữ liệu ảnh tải lên.")
            return sanitized
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(
            status_code=400,
            detail="Tệp ảnh bị lỗi cấu trúc hoặc không thể chuẩn hóa an toàn.",
        ) from exc


def save_image_bytes(content: bytes, orig_filename: str, subdir: str) -> Tuple[str, str]:
    """
    Validates and re-encodes raw image bytes (magic bytes + 5MB cap + 16MP dimension cap + EXIF strip)
    and saves safely under `backend/uploads/<subdir>/`.
    Reused by both single UploadFile handlers and bulk/ZIP face photo imports.
    """
    if subdir not in ALLOWED_SUBDIRS:
        raise HTTPException(status_code=400, detail="Thư mục lưu trữ ảnh không hợp lệ.")

    ext = validate_image_bytes(content)
    sanitized_bytes = _sanitize_image_bytes(content, ext)

    ensure_upload_dirs()
    filename = f"{uuid.uuid4().hex}.{ext}"
    dest_dir = os.path.realpath(os.path.join(UPLOAD_ROOT, subdir))
    dest_path = os.path.realpath(os.path.join(dest_dir, filename))

    if not dest_path.startswith(dest_dir + os.sep):
        raise HTTPException(status_code=400, detail="Đường dẫn tệp không hợp lệ.")

    with open(dest_path, "wb") as f:
        f.write(sanitized_bytes)

    orig_name = os.path.basename(orig_filename or filename)[:150]
    url_prefix = "/api/media" if subdir in PROTECTED_SUBDIRS else "/uploads"
    return f"{url_prefix}/{subdir}/{filename}", orig_name


async def save_uploaded_image(file: UploadFile, subdir: str) -> Tuple[str, str]:
    """
    Safely validates and persists an uploaded image under backend/uploads/<subdir>/.
    - SEC-06: Bounded read (`MAX_IMAGE_BYTES + 1`) prevents unbounded RAM exhaustion (413).
    - SEC-03: Sensitive categories (`faces`, `evidences`, `attendance`) return `/api/media/...`
      protected API URLs instead of unauthenticated static `/uploads/...` URLs.
    Returns (stored_url, safe_original_filename).
    """
    if subdir not in ALLOWED_SUBDIRS:
        raise HTTPException(status_code=400, detail="Thư mục lưu trữ ảnh không hợp lệ.")

    try:
        content = await file.read(MAX_IMAGE_BYTES + 1)
    finally:
        await file.close()
    return await run_in_threadpool(save_image_bytes, content, file.filename or "image", subdir)


def resolve_local_image_path(image_url: Optional[str]) -> Optional[str]:
    """
    Resolves `/api/media/...`, `/uploads/...`, `/images/...`, or an internal disk path
    STRICTLY constrained inside `UPLOAD_ROOT` or `FRONTEND_PUBLIC_DIR` (F-08).
    """
    if not image_url:
        return None

    rel = None
    if image_url.startswith("/api/media/"):
        rel = image_url[len("/api/media/") :].lstrip("/\\")
    elif image_url.startswith("/uploads/"):
        rel = image_url[len("/uploads/") :].lstrip("/\\")
    elif image_url.startswith("/images/"):
        candidate = os.path.realpath(os.path.join(FRONTEND_PUBLIC_DIR, image_url.lstrip("/\\")))
        if candidate.startswith(FRONTEND_PUBLIC_DIR + os.sep) and os.path.isfile(candidate):
            return candidate
        return None
    else:
        # Allow absolute/relative disk path ONLY if canonical realpath stays within allowed media roots
        candidate = os.path.realpath(image_url)
        if (
            candidate.startswith(UPLOAD_ROOT + os.sep)
            or candidate.startswith(FRONTEND_PUBLIC_DIR + os.sep)
        ) and os.path.isfile(candidate):
            return candidate
        return None

    candidate = os.path.realpath(os.path.join(UPLOAD_ROOT, rel))
    if candidate.startswith(UPLOAD_ROOT + os.sep) and os.path.isfile(candidate):
        return candidate
    return None


def validate_protected_media_request(category: str, filename: str) -> Tuple[str, str]:
    """
    SEC-AUD-11: Validates category & UUID filename format and resolves canonical disk path
    WITHOUT probing filesystem existence yet (so RBAC runs before disk existence checks).
    """
    if category not in PROTECTED_SUBDIRS:
        raise HTTPException(status_code=404, detail="Tài nguyên không tồn tại.")
    if not _SAFE_MEDIA_FILENAME_RE.match(filename or ""):
        raise HTTPException(status_code=404, detail="Tệp không hợp lệ.")

    expected_dir = os.path.realpath(os.path.join(UPLOAD_ROOT, category))
    candidate = os.path.realpath(os.path.join(expected_dir, filename))
    if not candidate.startswith(expected_dir + os.sep):
        raise HTTPException(status_code=404, detail="Tệp không hợp lệ.")

    ext = filename.rsplit(".", 1)[-1].lower()
    return candidate, MAGIC_EXTS.get(ext, "application/octet-stream")


def get_or_create_lanczos_thumbnail(
    disk_path: str,
    category: str,
    filename: str,
    size: int,
) -> Tuple[str, str]:
    """
    Generates and caches a high-quality Lanczos anti-aliased square thumbnail so
    ultra-sharp high-res student ID portraits never look pixelated/jagged when
    shrunk into 36px/96px circular avatars by the browser.
    Uses atomic temp-file + os.replace() to prevent torn reads under concurrency (SEC-AUD-11).
    """
    if size not in ALLOWED_THUMB_SIZES:
        return disk_path, MAGIC_EXTS.get(filename.rsplit(".", 1)[-1].lower(), "application/octet-stream")

    try:
        from PIL import Image, ImageOps
    except ImportError:
        return disk_path, MAGIC_EXTS.get(filename.rsplit(".", 1)[-1].lower(), "application/octet-stream")

    Image.MAX_IMAGE_PIXELS = MAX_IMAGE_PIXELS
    os.makedirs(THUMBS_ROOT, exist_ok=True)
    stem = os.path.splitext(filename)[0]
    thumb_name = f"{category}_{size}_{stem}.jpg"
    thumb_path = os.path.realpath(os.path.join(THUMBS_ROOT, thumb_name))
    if not thumb_path.startswith(THUMBS_ROOT + os.sep):
        return disk_path, "image/jpeg"

    try:
        if os.path.isfile(thumb_path) and os.path.getmtime(thumb_path) >= os.path.getmtime(disk_path):
            return thumb_path, "image/jpeg"
    except OSError:
        pass

    lock_key = (category, size, stem)
    key_lock = _acquire_thumb_lock(lock_key)
    tmp_path = None
    try:
        with key_lock:
            if os.path.isfile(thumb_path) and os.path.getmtime(thumb_path) >= os.path.getmtime(disk_path):
                return thumb_path, "image/jpeg"

            centering = (0.5, 0.22) if category == "faces" else (0.5, 0.5)
            with Image.open(disk_path) as im:
                im = ImageOps.exif_transpose(im)
                if im.mode in ("RGBA", "LA", "P"):
                    bg = Image.new("RGB", im.size, (255, 255, 255))
                    if im.mode == "P":
                        im = im.convert("RGBA")
                    bg.paste(im, mask=im.split()[-1] if im.mode in ("RGBA", "LA") else None)
                    im = bg
                elif im.mode != "RGB":
                    im = im.convert("RGB")

                thumb = ImageOps.fit(
                    im,
                    (size, size),
                    method=Image.Resampling.LANCZOS,
                    centering=centering,
                )
                tmp_path = f"{thumb_path}.{uuid.uuid4().hex}.tmp"
                thumb.save(tmp_path, format="JPEG", quality=92, optimize=True, subsampling=0)
            os.replace(tmp_path, thumb_path)
            tmp_path = None
            return thumb_path, "image/jpeg"
    except Exception as exc:
        logger.warning("Failed to generate Lanczos thumbnail for %s: %s", disk_path, exc)
        if tmp_path and os.path.isfile(tmp_path):
            try:
                os.remove(tmp_path)
            except OSError as rm_exc:
                logger.warning("Failed to remove temp thumbnail %s: %s", tmp_path, rm_exc)
        return disk_path, MAGIC_EXTS.get(filename.rsplit(".", 1)[-1].lower(), "application/octet-stream")
    finally:
        _release_thumb_lock(lock_key)


def delete_uploaded_file(image_url: Optional[str]) -> None:
    """
    Safely deletes a file previously saved under `/uploads/<subdir>/<filename>`
    or `/api/media/<subdir>/<filename>`. Ignores static assets (e.g. `/images/...`).
    """
    if not image_url:
        return

    rel = None
    if image_url.startswith("/uploads/"):
        rel = image_url[len("/uploads/"):].lstrip("/\\")
    elif image_url.startswith("/api/media/"):
        rel = image_url[len("/api/media/"):].lstrip("/\\")
    else:
        return

    parts = rel.replace("\\", "/").split("/")
    if len(parts) != 2 or parts[0] not in ALLOWED_SUBDIRS:
        return

    expected_dir = os.path.realpath(os.path.join(UPLOAD_ROOT, parts[0]))
    candidate = os.path.realpath(os.path.join(expected_dir, parts[1]))
    if not candidate.startswith(expected_dir + os.sep):
        return

    try:
        if os.path.isfile(candidate):
            os.remove(candidate)
    except OSError as exc:
        logger.warning("Failed to delete uploaded file %s: %s", candidate, exc)

    # Also remove any cached Lanczos thumbnails for this image
    stem = os.path.splitext(parts[1])[0]
    for sz in ALLOWED_THUMB_SIZES:
        t_path = os.path.realpath(os.path.join(THUMBS_ROOT, f"{parts[0]}_{sz}_{stem}.jpg"))
        if t_path.startswith(THUMBS_ROOT + os.sep) and os.path.isfile(t_path):
            try:
                os.remove(t_path)
            except OSError as exc:
                logger.warning("Failed to delete cached thumbnail %s: %s", t_path, exc)
