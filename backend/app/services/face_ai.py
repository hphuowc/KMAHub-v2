"""
KMA Hub — Real ONNX Face AI, Passive Anti-Spoofing (MiniFASNetV2) & Active 2-Frame Liveness Engine
File: backend/app/services/face_ai.py

Models loaded lazily from `backend/models/` with single-thread ONNX Runtime sessions
(designed to run inside `starlette.concurrency.run_in_threadpool` under an asyncio.Semaphore):
  1. `det_500m.onnx`     — InsightFace SCRFD 500M face detector + 5-point landmarks
  2. `w600k_mbf.onnx`    — InsightFace ArcFace MobileFaceNet (512-D L2-normalized embedding)
  3. `minifasnet_v2.onnx`— Silent-Face-Anti-Spoofing MiniFASNetV2 (passive anti-spoofing)
"""

from __future__ import annotations

from collections import OrderedDict
import hashlib
import io
import logging
import math
import os
import threading
from dataclasses import dataclass
from typing import Dict, List, Optional, Tuple

logger = logging.getLogger(__name__)

try:
    import cv2
except ImportError:  # pragma: no cover
    cv2 = None

try:
    import numpy as np
except ImportError:  # pragma: no cover
    np = None

try:
    import onnxruntime as ort
except ImportError:  # pragma: no cover
    ort = None

from .uploads import (
    BACKEND_ROOT,
    resolve_local_image_path,  # Re-exported for backward compatibility
)

MODELS_DIR = os.path.realpath(os.path.join(BACKEND_ROOT, "models"))

# Shared MiniFASNetV2 passive anti-spoofing thresholds (imported by attendance.py)
PASSIVE_STRONG_SPOOF_THRESHOLD = 0.28
PASSIVE_BORDERLINE_THRESHOLD = 0.50

# Official InsightFace 112x112 5-point alignment template
_ARCFACE_DST = (
    np.array(
        [
            [38.2946, 51.6963],
            [73.5318, 51.5014],
            [56.0252, 71.7366],
            [41.5493, 92.3655],
            [70.7299, 92.2041],
        ],
        dtype=np.float32,
    )
    if np is not None
    else None
)

# Piecewise linear calibration: raw ArcFace Cosine similarity -> user-friendly percentage
# Tuned for the 50%-60% admin threshold slider (default 55% == raw cosine 0.42).
_COSINE_CALIBRATION_POINTS: List[Tuple[float, float]] = [
    (0.00, 0.0),
    (0.25, 30.0),
    (0.35, 42.0),
    (0.42, 55.0),
    (0.50, 65.0),
    (0.70, 92.0),
    (0.85, 100.0),
]

_MODEL_LOCK = threading.Lock()
_CACHE_LOCK = threading.Lock()
_MAX_EMBEDDING_CACHE = 2000
_EMBEDDING_CACHE: "OrderedDict[Tuple[str, str], List[float]]" = OrderedDict()


def _cache_get_embedding(cache_key: Tuple[str, str]) -> Optional[List[float]]:
    with _CACHE_LOCK:
        vec = _EMBEDDING_CACHE.get(cache_key)
        if vec is not None:
            _EMBEDDING_CACHE.move_to_end(cache_key)
        return vec


def _cache_put_embedding(cache_key: Tuple[str, str], vec: List[float]) -> None:
    with _CACHE_LOCK:
        _EMBEDDING_CACHE[cache_key] = vec
        _EMBEDDING_CACHE.move_to_end(cache_key)
        while len(_EMBEDDING_CACHE) > _MAX_EMBEDDING_CACHE:
            _EMBEDDING_CACHE.popitem(last=False)

_DET_SESSION = None
_REC_SESSION = None
_FAS_SESSION = None
_SESSIONS_LOADED = False


@dataclass
class DetectedFace:
    bbox: np.ndarray  # [x1, y1, x2, y2]
    score: float
    kps: np.ndarray  # (5, 2): left_eye, right_eye, nose, left_mouth, right_mouth


@dataclass
class FaceVerificationOutcome:
    action: str  # "VALID" | "PENDING_REVIEW" | "RETRY"
    face_valid: bool
    match_percent: float
    raw_cosine: Optional[float]
    liveness_passed: bool
    liveness_score: Optional[float]
    reason: str
    borderline_face: bool = False
    borderline_liveness: bool = False
    fas_score: Optional[float] = None


def compute_image_hashes(img_bytes: bytes) -> Tuple[str, Optional[str]]:
    """
    AC-01: Computes replay-proof exact SHA-256 hex (64 chars) and perceptual 64-bit dHash
    (9x8 grayscale horizontal gradient -> 16-char hex) from raw image bytes.
    """
    sha256_hex = hashlib.sha256(img_bytes or b"").hexdigest()
    dhash_hex: Optional[str] = None
    if not img_bytes:
        return sha256_hex, None

    gray_9x8 = None
    if cv2 is not None and np is not None:
        try:
            arr = np.frombuffer(img_bytes, dtype=np.uint8)
            bgr = cv2.imdecode(arr, cv2.IMREAD_COLOR)
            if bgr is not None and bgr.size > 0:
                gray = cv2.cvtColor(bgr, cv2.COLOR_BGR2GRAY)
                gray_9x8 = cv2.resize(gray, (9, 8), interpolation=cv2.INTER_AREA)
        except Exception:
            gray_9x8 = None

    if gray_9x8 is None:
        try:
            from PIL import Image

            with Image.open(io.BytesIO(img_bytes)) as im:
                g = im.convert("L").resize((9, 8))
                pixels = list(g.getdata())
                bits = 0
                for row in range(8):
                    row_off = row * 9
                    for col in range(8):
                        bits = (bits << 1) | (1 if pixels[row_off + col + 1] > pixels[row_off + col] else 0)
                dhash_hex = f"{bits:016x}"
                return sha256_hex, dhash_hex
        except Exception:
            return sha256_hex, None

    bits = 0
    for row in range(8):
        for col in range(8):
            bits = (bits << 1) | (1 if int(gray_9x8[row, col + 1]) > int(gray_9x8[row, col]) else 0)
    dhash_hex = f"{bits:016x}"
    return sha256_hex, dhash_hex


def hamming_distance_hex(h1: Optional[str], h2: Optional[str]) -> int:
    """AC-01: Returns Hamming bit distance between two hex dHashes (64 on invalid/missing input)."""
    if not h1 or not h2:
        return 64
    s1 = h1.strip().lower()
    s2 = h2.strip().lower()
    if len(s1) != len(s2):
        return 64
    try:
        return (int(s1, 16) ^ int(s2, 16)).bit_count()
    except ValueError:
        return 64


def _create_ort_session(model_path: str):
    if ort is None or not os.path.isfile(model_path):
        return None
    opts = ort.SessionOptions()
    opts.intra_op_num_threads = 1
    opts.inter_op_num_threads = 1
    opts.graph_optimization_level = ort.GraphOptimizationLevel.ORT_ENABLE_ALL
    try:
        return ort.InferenceSession(model_path, sess_options=opts, providers=["CPUExecutionProvider"])
    except Exception as exc:
        logger.warning("Failed to initialize ONNX Runtime session for %s: %s", model_path, exc)
        return None


def _ensure_sessions() -> Tuple[Optional[object], Optional[object], Optional[object]]:
    global _DET_SESSION, _REC_SESSION, _FAS_SESSION, _SESSIONS_LOADED
    if _SESSIONS_LOADED:
        return _DET_SESSION, _REC_SESSION, _FAS_SESSION
    with _MODEL_LOCK:
        if not _SESSIONS_LOADED:
            _DET_SESSION = _create_ort_session(os.path.join(MODELS_DIR, "det_500m.onnx"))
            _REC_SESSION = _create_ort_session(os.path.join(MODELS_DIR, "w600k_mbf.onnx"))
            _FAS_SESSION = _create_ort_session(os.path.join(MODELS_DIR, "minifasnet_v2.onnx"))
            _SESSIONS_LOADED = True
    return _DET_SESSION, _REC_SESSION, _FAS_SESSION


def get_ai_engine_status() -> Dict[str, bool]:
    det, rec, fas = _ensure_sessions()
    deps_ok = cv2 is not None and np is not None and ort is not None
    fas_ok = deps_ok and fas is not None
    return {
        "onnxruntime_available": ort is not None,
        "opencv_available": cv2 is not None,
        "detector_ready": deps_ok and det is not None,
        "recognizer_ready": deps_ok and rec is not None,
        "antispoof_ready": fas_ok,
        "fas_ready": fas_ok,
        "fully_ready": deps_ok and (det is not None and rec is not None and fas is not None),
    }


def invalidate_embedding_cache(user_id: Optional[str] = None) -> None:
    with _CACHE_LOCK:
        if user_id:
            stale_keys = [k for k in _EMBEDDING_CACHE.keys() if k[0] == user_id]
            for k in stale_keys:
                _EMBEDDING_CACHE.pop(k, None)
        else:
            _EMBEDDING_CACHE.clear()


def _load_bgr_image(image_path_or_url: Optional[str]) -> Optional[np.ndarray]:
    if cv2 is None or np is None:
        return None
    path = resolve_local_image_path(image_path_or_url)
    if not path:
        return None
    # Use numpy fromfile + imdecode to safely support Unicode paths on Windows
    try:
        raw = np.fromfile(path, dtype=np.uint8)
        if raw.size == 0:
            return None
        img = cv2.imdecode(raw, cv2.IMREAD_COLOR)
        return img
    except Exception:
        return None


def _distance2bbox(points: np.ndarray, distance: np.ndarray) -> np.ndarray:
    x1 = points[:, 0] - distance[:, 0]
    y1 = points[:, 1] - distance[:, 1]
    x2 = points[:, 0] + distance[:, 2]
    y2 = points[:, 1] + distance[:, 3]
    return np.stack([x1, y1, x2, y2], axis=-1)


def _distance2kps(points: np.ndarray, distance: np.ndarray) -> np.ndarray:
    preds = []
    for i in range(0, distance.shape[1], 2):
        px = points[:, 0] + distance[:, i]
        py = points[:, 1] + distance[:, i + 1]
        preds.append(px)
        preds.append(py)
    return np.stack(preds, axis=-1)


def _nms(dets: np.ndarray, thresh: float = 0.4) -> List[int]:
    x1 = dets[:, 0]
    y1 = dets[:, 1]
    x2 = dets[:, 2]
    y2 = dets[:, 3]
    scores = dets[:, 4]
    areas = np.maximum(0.0, x2 - x1 + 1.0) * np.maximum(0.0, y2 - y1 + 1.0)
    order = scores.argsort()[::-1]
    keep: List[int] = []
    while order.size > 0:
        i = int(order[0])
        keep.append(i)
        xx1 = np.maximum(x1[i], x1[order[1:]])
        yy1 = np.maximum(y1[i], y1[order[1:]])
        xx2 = np.minimum(x2[i], x2[order[1:]])
        yy2 = np.minimum(y2[i], y2[order[1:]])
        w = np.maximum(0.0, xx2 - xx1 + 1.0)
        h = np.maximum(0.0, yy2 - yy1 + 1.0)
        inter = w * h
        ovr = inter / np.maximum(1e-6, areas[i] + areas[order[1:]] - inter)
        inds = np.where(ovr <= thresh)[0]
        order = order[inds + 1]
    return keep


def detect_faces(
    bgr_img: np.ndarray,
    det_size: int = 640,
    score_thresh: float = 0.45,
) -> List[DetectedFace]:
    """Runs InsightFace SCRFD 500M (`det_500m.onnx`) and returns detected faces with 5-point landmarks."""
    det_sess, _, _ = _ensure_sessions()
    if det_sess is None or bgr_img is None or bgr_img.size == 0:
        return []

    img_h, img_w = bgr_img.shape[:2]
    im_ratio = float(img_h) / float(img_w)
    if im_ratio > 1.0:
        new_h = det_size
        new_w = max(1, int(new_h / im_ratio))
    else:
        new_w = det_size
        new_h = max(1, int(new_w * im_ratio))

    det_scale = float(new_h) / float(img_h)
    resized = cv2.resize(bgr_img, (new_w, new_h), interpolation=cv2.INTER_LINEAR)
    canvas = np.zeros((det_size, det_size, 3), dtype=np.uint8)
    canvas[:new_h, :new_w, :] = resized

    rgb = cv2.cvtColor(canvas, cv2.COLOR_BGR2RGB).astype(np.float32)
    blob = (rgb - 127.5) / 128.0
    blob = np.transpose(blob, (2, 0, 1))[np.newaxis, :, :, :]

    input_name = det_sess.get_inputs()[0].name
    outputs = det_sess.run(None, {input_name: blob})

    # SCRFD 500M has 9 outputs: 3 scores, 3 bboxes, 3 kps for strides (8, 16, 32)
    fmc = 3
    strides = (8, 16, 32)
    num_anchors = 2

    scores_list = []
    bboxes_list = []
    kps_list = []

    for idx, stride in enumerate(strides):
        scores = outputs[idx].reshape(-1)
        bbox_preds = outputs[idx + fmc].reshape(-1, 4) * stride
        kps_preds = outputs[idx + fmc * 2].reshape(-1, 10) * stride

        feat_h = det_size // stride
        feat_w = det_size // stride
        yv, xv = np.mgrid[:feat_h, :feat_w]
        anchor_centers = np.stack([xv, yv], axis=-1).astype(np.float32) * stride
        anchor_centers = anchor_centers.reshape(-1, 2)
        if num_anchors > 1:
            anchor_centers = np.repeat(anchor_centers, num_anchors, axis=0)

        pos_inds = np.where(scores >= score_thresh)[0]
        if pos_inds.size == 0:
            continue

        bboxes = _distance2bbox(anchor_centers, bbox_preds)[pos_inds]
        kps = _distance2kps(anchor_centers, kps_preds)[pos_inds].reshape(-1, 5, 2)
        scores_list.append(scores[pos_inds])
        bboxes_list.append(bboxes)
        kps_list.append(kps)

    if not scores_list:
        return []

    all_scores = np.concatenate(scores_list, axis=0)
    all_bboxes = np.concatenate(bboxes_list, axis=0) / det_scale
    all_kps = np.concatenate(kps_list, axis=0) / det_scale

    dets = np.hstack([all_bboxes, all_scores[:, None]]).astype(np.float32)
    keep = _nms(dets, thresh=0.4)

    faces: List[DetectedFace] = []
    for k in keep:
        b = all_bboxes[k]
        b[0] = max(0.0, min(float(img_w - 1), b[0]))
        b[1] = max(0.0, min(float(img_h - 1), b[1]))
        b[2] = max(0.0, min(float(img_w - 1), b[2]))
        b[3] = max(0.0, min(float(img_h - 1), b[3]))
        faces.append(DetectedFace(bbox=b, score=float(all_scores[k]), kps=all_kps[k]))

    # Sort primarily by face bbox area descending (largest foreground face first)
    faces.sort(key=lambda f: (f.bbox[2] - f.bbox[0]) * (f.bbox[3] - f.bbox[1]), reverse=True)
    return faces


def align_and_extract_embedding(bgr_img: np.ndarray, kps: np.ndarray) -> Optional[List[float]]:
    """Aligns face using 5-point Umeyama similarity transform and extracts L2-normalized 512-D ArcFace vector."""
    _, rec_sess, _ = _ensure_sessions()
    if rec_sess is None:
        return None

    src = np.asarray(kps, dtype=np.float32).reshape(5, 2)
    m, _ = cv2.estimateAffinePartial2D(src, _ARCFACE_DST, method=cv2.LMEDS)
    if m is None:
        return None

    aligned = cv2.warpAffine(bgr_img, m, (112, 112), borderValue=0.0)
    rgb = cv2.cvtColor(aligned, cv2.COLOR_BGR2RGB).astype(np.float32)
    blob = (rgb - 127.5) / 127.5
    blob = np.transpose(blob, (2, 0, 1))[np.newaxis, :, :, :]

    input_name = rec_sess.get_inputs()[0].name
    emb = rec_sess.run(None, {input_name: blob})[0][0].astype(np.float32)
    norm = float(np.linalg.norm(emb))
    if norm <= 1e-8:
        return None
    emb = emb / norm
    return [round(float(x), 6) for x in emb.tolist()]


def score_antispoof_minifasnet(bgr_img: np.ndarray, bbox: np.ndarray) -> Optional[float]:
    """
    Runs Silent-Face-Anti-Spoofing MiniFASNetV2 (scale 2.7, 80x80 BGR 0..255).
    Returns real-face probability in [0.0, 1.0], or None if model is unavailable.
    """
    _, _, fas_sess = _ensure_sessions()
    if fas_sess is None or bgr_img is None:
        return None

    src_h, src_w = bgr_img.shape[:2]
    x1, y1, x2, y2 = float(bbox[0]), float(bbox[1]), float(bbox[2]), float(bbox[3])
    bw = max(1.0, x2 - x1)
    bh = max(1.0, y2 - y1)

    scale = min((src_w - 1) / bw, (src_h - 1) / bh, 2.7)
    new_w = bw * scale
    new_h = bh * scale
    cx = x1 + bw / 2.0
    cy = y1 + bh / 2.0

    left_top_x = cx - new_w / 2.0
    left_top_y = cy - new_h / 2.0
    right_bottom_x = cx + new_w / 2.0
    right_bottom_y = cy + new_h / 2.0

    if left_top_x < 0.0:
        right_bottom_x -= left_top_x
        left_top_x = 0.0
    if left_top_y < 0.0:
        right_bottom_y -= left_top_y
        left_top_y = 0.0
    if right_bottom_x > src_w - 1:
        left_top_x -= right_bottom_x - (src_w - 1)
        right_bottom_x = float(src_w - 1)
    if right_bottom_y > src_h - 1:
        left_top_y -= right_bottom_y - (src_h - 1)
        right_bottom_y = float(src_h - 1)

    left = max(0, int(round(left_top_x)))
    top = max(0, int(round(left_top_y)))
    right = min(src_w - 1, int(round(right_bottom_x)))
    bottom = min(src_h - 1, int(round(right_bottom_y)))
    if right <= left or bottom <= top:
        return None

    crop = bgr_img[top : bottom + 1, left : right + 1]
    resized = cv2.resize(crop, (80, 80), interpolation=cv2.INTER_LINEAR).astype(np.float32)
    blob = np.transpose(resized, (2, 0, 1))[np.newaxis, :, :, :]

    input_name = fas_sess.get_inputs()[0].name
    logits = fas_sess.run(None, {input_name: blob})[0][0].astype(np.float64)
    logits = logits - np.max(logits)
    probs = np.exp(logits) / np.sum(np.exp(logits))
    # Silent-Face-Anti-Spoofing 3-class order: [0: fake_print/replay, 1: real, 2: fake_3d/other]
    real_prob = float(probs[1]) if probs.size >= 2 else float(probs[0])
    return round(max(0.0, min(1.0, real_prob)), 4)


def compute_yaw_ratio(kps: np.ndarray) -> float:
    """
    Computes roll-invariant normalized horizontal nose position along the eye-line:
      theta = atan2(re_y - le_y, re_x - le_x)
      ratio = dot(nose - left_eye, [cos(theta), sin(theta)]) / eye_dist
    De-rotating by the eye-line roll angle ensures tilting a flat 2D photo/screen
    in-plane produces ~0 yaw shift and cannot bypass LEFT/RIGHT head-turn liveness.
    Frontal face ≈ 0.50; head turn shifts ratio clearly away from center.
    """
    le_x, le_y = float(kps[0, 0]), float(kps[0, 1])
    re_x, re_y = float(kps[1, 0]), float(kps[1, 1])
    nose_x, nose_y = float(kps[2, 0]), float(kps[2, 1])

    dx = re_x - le_x
    dy = re_y - le_y
    eye_dist = math.hypot(dx, dy)
    if eye_dist < 1e-6:
        return 0.5

    theta = math.atan2(dy, dx)
    ux = math.cos(theta)
    uy = math.sin(theta)
    proj = (nose_x - le_x) * ux + (nose_y - le_y) * uy
    return proj / max(1.0, eye_dist)


def calculate_cosine_similarity(vector_a: List[float], vector_b: List[float]) -> float:
    """Computes cosine similarity in [-1.0, 1.0] between two embedding vectors."""
    if not vector_a or not vector_b or len(vector_a) != len(vector_b):
        return 0.0
    a = np.asarray(vector_a, dtype=np.float32)
    b = np.asarray(vector_b, dtype=np.float32)
    denom = float(np.linalg.norm(a) * np.linalg.norm(b))
    if denom <= 1e-8:
        return 0.0
    return float(np.dot(a, b) / denom)


def cosine_to_calibrated_percent(cosine_sim: float) -> float:
    """
    Maps raw ArcFace cosine similarity into the calibrated 0%..100% scale aligned with
    KMA Hub's 50%..60% admin slider (default 55% == raw cosine 0.42).
    """
    c = float(cosine_sim)
    if c <= _COSINE_CALIBRATION_POINTS[0][0]:
        return 0.0
    if c >= _COSINE_CALIBRATION_POINTS[-1][0]:
        return 100.0
    for (x0, y0), (x1, y1) in zip(_COSINE_CALIBRATION_POINTS[:-1], _COSINE_CALIBRATION_POINTS[1:]):
        if x0 <= c <= x1:
            t = (c - x0) / (x1 - x0)
            return round(y0 + t * (y1 - y0), 2)
    return 0.0


def calibrated_percent_to_cosine(percent: float) -> float:
    """Inverse of cosine_to_calibrated_percent for deriving raw cosine threshold from admin % slider."""
    p = float(percent)
    if p <= _COSINE_CALIBRATION_POINTS[0][1]:
        return _COSINE_CALIBRATION_POINTS[0][0]
    if p >= _COSINE_CALIBRATION_POINTS[-1][1]:
        return _COSINE_CALIBRATION_POINTS[-1][0]
    for (x0, y0), (x1, y1) in zip(_COSINE_CALIBRATION_POINTS[:-1], _COSINE_CALIBRATION_POINTS[1:]):
        if y0 <= p <= y1 and y1 > y0:
            t = (p - y0) / (y1 - y0)
            return round(x0 + t * (x1 - x0), 4)
    return 0.42


def extract_embedding_from_image_hook(image_url: Optional[str]) -> Optional[List[float]]:
    """
    Extracts a real 512-D ArcFace embedding strictly server-side from an image on disk.
    Rejects photos with 0 or >1 faces (`len(faces) != 1`) or face width < 48px.
    Returns None if invalid or ONNX models are unavailable.
    """
    bgr = _load_bgr_image(image_url)
    if bgr is None:
        return None
    faces = detect_faces(bgr, score_thresh=0.45)
    if len(faces) != 1:
        return None
    face_width = float(faces[0].bbox[2] - faces[0].bbox[0])
    if face_width < 48.0:
        return None
    return align_and_extract_embedding(bgr, faces[0].kps)


def _get_or_extract_reference_embedding(
    user_id: Optional[str],
    saved_encoding: Optional[List[float]],
    reference_image_url: Optional[str],
) -> Optional[List[float]]:
    # Always prefer fresh 512-D encoding from DB so cross-worker photo updates take effect immediately.
    if isinstance(saved_encoding, list) and len(saved_encoding) == 512:
        if reference_image_url:
            _cache_put_embedding((user_id or "", reference_image_url), saved_encoding)
        return saved_encoding

    # Lazy upgrade: if DB still has legacy 32-D or NULL encoding, cache by (user_id, reference_image_url)
    # so replacing the reference photo automatically busts stale embeddings across all workers.
    if reference_image_url:
        cache_key = (user_id or "", reference_image_url)
        cached = _cache_get_embedding(cache_key)
        if cached and len(cached) == 512:
            return cached

        fresh = extract_embedding_from_image_hook(reference_image_url)
        if fresh and len(fresh) == 512:
            _cache_put_embedding(cache_key, fresh)
            return fresh
    return None


def verify_attendance_faces_onnx(
    *,
    user_id: Optional[str],
    has_registered_profile: bool,
    reference_image_url: Optional[str],
    user_saved_encoding: Optional[List[float]],
    frame1_url: Optional[str],
    frame2_url: Optional[str],
    challenge_direction: Optional[str],
    min_match_percent: float = 55.0,
    attempt_number: int = 1,
    max_attempts: int = 3,
    allow_demo_auto_pass: bool = False,
) -> FaceVerificationOutcome:
    """
    Full server-side biometric & anti-spoofing verification pipeline (ATT-DEC-01..05):
      1. Validate student has an Admin-registered 1:1 face profile.
      2. Detect face in Frame 1 (frontal) via SCRFD 500M — reject 0 faces or >1 prominent face.
      3. Run MiniFASNetV2 passive anti-spoofing on Frame 1 (and Frame 2 if provided).
      4. Verify Active 2-Frame Head-Turn Liveness (yaw shift >= 0.065 + same person cos >= 0.35).
      5. Extract 512-D ArcFace embedding & compute calibrated cosine similarity against 1:1 profile.
      6. Apply 3-Zone Automatic Triage:
         - VALID          : match >= threshold AND liveness_passed
         - RETRY (1..2)   : clear capture/pose/mismatch failure -> student retries without BTC queue spam
         - PENDING_REVIEW : borderline score/spoof, missing reference embedding, or 3rd failed attempt
    """
    is_final_attempt = int(attempt_number) >= int(max_attempts)
    retry_or_review = "PENDING_REVIEW" if is_final_attempt else "RETRY"

    if not has_registered_profile:
        return FaceVerificationOutcome(
            action="PENDING_REVIEW",
            face_valid=False,
            match_percent=0.0,
            raw_cosine=None,
            liveness_passed=False,
            liveness_score=None,
            reason="Tài khoản chưa có ảnh xác minh khuôn mặt 1:1 (liên hệ Admin cập nhật).",
        )

    if not frame1_url:
        return FaceVerificationOutcome(
            action=retry_or_review,
            face_valid=False,
            match_percent=0.0,
            raw_cosine=None,
            liveness_passed=False,
            liveness_score=None,
            reason="Chưa nhận được ảnh chụp trực tiếp từ camera (Frame 1).",
        )

    engine_state = get_ai_engine_status()
    if not engine_state["fully_ready"]:
        if allow_demo_auto_pass:
            return FaceVerificationOutcome(
                action="VALID",
                face_valid=True,
                match_percent=58.0,
                raw_cosine=0.45,
                liveness_passed=True,
                liveness_score=95.0,
                reason="Mô hình nhận diện khuôn mặt chưa sẵn sàng; áp dụng chế độ dự phòng.",
            )
        return FaceVerificationOutcome(
            action="PENDING_REVIEW",
            face_valid=False,
            match_percent=0.0,
            raw_cosine=None,
            liveness_passed=False,
            liveness_score=None,
            reason="Ảnh đã lưu — máy chủ chưa sẵn sàng model ONNX nên chuyển BTC kiểm tra thủ công.",
        )

    img1 = _load_bgr_image(frame1_url)
    if img1 is None:
        return FaceVerificationOutcome(
            action=retry_or_review,
            face_valid=False,
            match_percent=0.0,
            raw_cosine=None,
            liveness_passed=False,
            liveness_score=None,
            reason="Không thể đọc ảnh Frame 1 từ camera. Vui lòng chụp lại.",
        )

    faces1 = detect_faces(img1, score_thresh=0.45)
    if not faces1:
        return FaceVerificationOutcome(
            action=retry_or_review,
            face_valid=False,
            match_percent=0.0,
            raw_cosine=None,
            liveness_passed=False,
            liveness_score=None,
            reason="Không phát hiện thấy khuôn mặt trong khung hình (Frame 1). Hãy đưa mặt vào giữa và đủ sáng.",
        )

    # Reject if another prominent face (>= 45% area of main face) is in frame
    main_face1 = faces1[0]
    main_area1 = (main_face1.bbox[2] - main_face1.bbox[0]) * (main_face1.bbox[3] - main_face1.bbox[1])
    if len(faces1) > 1:
        sec_area = (faces1[1].bbox[2] - faces1[1].bbox[0]) * (faces1[1].bbox[3] - faces1[1].bbox[1])
        if main_area1 > 0 and (sec_area / main_area1) >= 0.45:
            return FaceVerificationOutcome(
                action=retry_or_review,
                face_valid=False,
                match_percent=0.0,
                raw_cosine=None,
                liveness_passed=False,
                liveness_score=None,
                reason="Phát hiện nhiều hơn 1 khuôn mặt trong khung hình. Vui lòng chỉ để một mình bạn trước camera.",
            )

    if (main_face1.bbox[2] - main_face1.bbox[0]) < 48:
        return FaceVerificationOutcome(
            action=retry_or_review,
            face_valid=False,
            match_percent=0.0,
            raw_cosine=None,
            liveness_passed=False,
            liveness_score=None,
            reason="Khuôn mặt quá nhỏ hoặc quá xa camera. Hãy đưa điện thoại lại gần hơn.",
        )

    emb1 = align_and_extract_embedding(img1, main_face1.kps)
    if not emb1:
        return FaceVerificationOutcome(
            action=retry_or_review,
            face_valid=False,
            match_percent=0.0,
            raw_cosine=None,
            liveness_passed=False,
            liveness_score=None,
            reason="Không thể căn chỉnh đặc trưng khuôn mặt (Frame 1). Hãy nhìn thẳng vào camera.",
        )

    # Passive Anti-Spoofing (MiniFASNetV2) on Frame 1
    fas1 = score_antispoof_minifasnet(img1, main_face1.bbox)
    liveness_score_pct = round(fas1 * 100.0, 2) if fas1 is not None else None

    # Active 2-Frame Liveness Check (Frame 2)
    active_ok = False
    borderline_liveness = False
    liveness_fail_reason = ""
    fas_combined = fas1
    emb2: Optional[List[float]] = None

    if frame2_url:
        img2 = _load_bgr_image(frame2_url)
        faces2 = detect_faces(img2, score_thresh=0.45) if img2 is not None else []
        if not faces2:
            liveness_fail_reason = "Không phát hiện thấy khuôn mặt ở Bước 2 (quay đầu). Hãy quay nhẹ 15°–20° thôi để mắt mũi vẫn rõ."
        else:
            main_face2 = faces2[0]
            main_area2 = (main_face2.bbox[2] - main_face2.bbox[0]) * (main_face2.bbox[3] - main_face2.bbox[1])
            if len(faces2) > 1:
                sec_area2 = (faces2[1].bbox[2] - faces2[1].bbox[0]) * (faces2[1].bbox[3] - faces2[1].bbox[1])
                if main_area2 > 0 and (sec_area2 / main_area2) >= 0.45:
                    liveness_fail_reason = (
                        "Phát hiện nhiều hơn 1 khuôn mặt ở Bước 2 (quay đầu). "
                        "Vui lòng chỉ để một mình bạn trước camera."
                    )
            if not liveness_fail_reason and (main_face2.bbox[2] - main_face2.bbox[0]) < 48:
                liveness_fail_reason = (
                    "Khuôn mặt ở Bước 2 quá nhỏ hoặc quá xa camera. Hãy đưa điện thoại lại gần hơn."
                )

            if not liveness_fail_reason:
                emb2 = align_and_extract_embedding(img2, main_face2.kps)
                same_person_cos = calculate_cosine_similarity(emb1, emb2) if emb2 else 0.0
                yaw1 = compute_yaw_ratio(main_face1.kps)
                yaw2 = compute_yaw_ratio(main_face2.kps)
                yaw_delta = abs(yaw2 - yaw1)

                fas2 = score_antispoof_minifasnet(img2, main_face2.bbox)
                if fas1 is not None and fas2 is not None:
                    fas_combined = round(0.65 * fas1 + 0.35 * fas2, 4)
                    liveness_score_pct = round(fas_combined * 100.0, 2)

                if same_person_cos < 0.35:
                    liveness_fail_reason = "Khuôn mặt giữa Frame 1 và Frame 2 không đồng nhất (nghi ngờ đổi người hoặc ảnh giả)."
                else:
                    # SEC-AUD-05: Enforce signed yaw direction matching server-assigned challenge.
                    # Captured canvas frame is unmirrored: turning head to user's LEFT shifts nose
                    # toward larger x (yaw2 - yaw1 > 0); turning to user's RIGHT shifts nose toward
                    # smaller x (yaw2 - yaw1 < 0).
                    signed_yaw_delta = yaw2 - yaw1
                    expected_dir = (challenge_direction or "").strip().upper()
                    min_yaw_shift = 0.065

                    if expected_dir == "LEFT":
                        if signed_yaw_delta >= min_yaw_shift:
                            active_ok = True
                        elif signed_yaw_delta <= -min_yaw_shift:
                            liveness_fail_reason = (
                                "Bạn vừa quay đầu sang PHẢI trong khi yêu cầu là sang TRÁI. "
                                "Hãy quay nhẹ đầu về phía vai TRÁI của bạn rồi chụp lại."
                            )
                        else:
                            liveness_fail_reason = (
                                f"Chưa ghi nhận chuyển động quay đầu sang TRÁI rõ rệt (độ lệch góc {abs(signed_yaw_delta):.2f}). "
                                "Hãy quay nhẹ đầu 15°–20° về phía vai TRÁI rồi bấm chụp."
                            )
                    elif expected_dir == "RIGHT":
                        if signed_yaw_delta <= -min_yaw_shift:
                            active_ok = True
                        elif signed_yaw_delta >= min_yaw_shift:
                            liveness_fail_reason = (
                                "Bạn vừa quay đầu sang TRÁI trong khi yêu cầu là sang PHẢI. "
                                "Hãy quay nhẹ đầu về phía vai PHẢI của bạn rồi chụp lại."
                            )
                        else:
                            liveness_fail_reason = (
                                f"Chưa ghi nhận chuyển động quay đầu sang PHẢI rõ rệt (độ lệch góc {abs(signed_yaw_delta):.2f}). "
                                "Hãy quay nhẹ đầu 15°–20° về phía vai PHẢI rồi bấm chụp."
                            )
                    else:
                        if yaw_delta < min_yaw_shift:
                            liveness_fail_reason = (
                                f"Chưa ghi nhận chuyển động quay đầu rõ rệt (độ lệch góc {yaw_delta:.2f}). "
                                "Hãy quay nhẹ đầu 15°–20° rồi bấm chụp."
                            )
                        else:
                            active_ok = True
    else:
        liveness_fail_reason = "Thiếu ảnh Bước 2 xác nhận người thật (Liveness)."

    # Evaluate Passive MiniFASNet threshold (SEC-H02: fail-closed when FAS score unavailable)
    passive_strong_spoof = fas_combined is not None and fas_combined < PASSIVE_STRONG_SPOOF_THRESHOLD
    passive_borderline = (
        fas_combined is not None
        and PASSIVE_STRONG_SPOOF_THRESHOLD <= fas_combined < PASSIVE_BORDERLINE_THRESHOLD
    )

    if fas_combined is None and not allow_demo_auto_pass:
        liveness_passed = False
        if not liveness_fail_reason:
            liveness_fail_reason = (
                "Không thể đánh giá chống giả mạo MiniFASNet (thiếu điểm FAS). "
                "Vui lòng chụp lại rõ mặt đủ sáng hoặc chờ BTC đối chiếu."
            )
    elif passive_strong_spoof:
        liveness_passed = False
        liveness_fail_reason = (
            f"Cảnh báo chống giả mạo MiniFASNet ({liveness_score_pct}%): "
            "phát hiện dấu hiệu chụp lại từ màn hình hoặc ảnh in. Vui lòng chụp trực tiếp khuôn mặt thật đủ sáng."
        )
    elif not active_ok:
        liveness_passed = False
    elif passive_borderline:
        liveness_passed = False
        borderline_liveness = True
        liveness_fail_reason = (
            f"Điểm chống giả mạo MiniFASNet ở vùng nghi ngờ ({liveness_score_pct}% < 50%), cần BTC đối chiếu nhanh."
        )
    else:
        liveness_passed = True

    # 1:1 Reference Embedding Comparison
    ref_emb = _get_or_extract_reference_embedding(user_id, user_saved_encoding, reference_image_url)
    if not ref_emb:
        return FaceVerificationOutcome(
            action="PENDING_REVIEW",
            face_valid=False,
            match_percent=0.0,
            raw_cosine=None,
            liveness_passed=liveness_passed,
            liveness_score=liveness_score_pct,
            reason=(
                "Ảnh mẫu 1:1 trong hồ sơ chưa trích xuất được khuôn mặt chuẩn 512-D (Admin cần thay ảnh chân dung rõ mặt); "
                "đã chuyển BTC đối chiếu thủ công."
            ),
            fas_score=fas_combined,
        )

    raw_cos = calculate_cosine_similarity(emb1, ref_emb)
    match_pct = cosine_to_calibrated_percent(raw_cos)
    min_cos = calibrated_percent_to_cosine(float(min_match_percent))

    # AC-08: Verify Frame 2 embedding against 1:1 reference profile too (prevents Frame 2 identity swap)
    if emb2 is not None:
        ref_cos2 = calculate_cosine_similarity(emb2, ref_emb)
        min_ref_cos2 = max(0.32, min_cos - 0.08)
        if ref_cos2 < min_ref_cos2:
            liveness_passed = False
            borderline_liveness = False
            liveness_fail_reason = (
                "Khuôn mặt ở Bước 2 (quay đầu) không khớp với hồ sơ đăng ký."
            )

    border_low = max(38.0, float(min_match_percent) - 13.0)

    face_valid = match_pct >= float(min_match_percent)
    borderline_face = (not face_valid) and (match_pct >= border_low)

    # 3-Zone Automatic Triage Decision
    if face_valid and liveness_passed:
        return FaceVerificationOutcome(
            action="VALID",
            face_valid=True,
            match_percent=match_pct,
            raw_cosine=round(raw_cos, 4),
            liveness_passed=True,
            liveness_score=liveness_score_pct,
            reason=f"Face AI khớp {match_pct}% (≥ {min_match_percent}%, cos={raw_cos:.3f}) | Liveness đạt"
            + (f" ({liveness_score_pct}%)" if liveness_score_pct is not None else ""),
            fas_score=fas_combined,
        )

    # Clear mismatch or failed active liveness / strong spoof -> RETRY on attempts 1..2
    if (not face_valid and not borderline_face) or (not liveness_passed and not borderline_liveness):
        reasons = []
        if not face_valid:
            reasons.append(f"Độ khớp khuôn mặt {match_pct}% thấp hơn ngưỡng {min_match_percent}%")
        if not liveness_passed and liveness_fail_reason:
            reasons.append(liveness_fail_reason)
        return FaceVerificationOutcome(
            action=retry_or_review,
            face_valid=face_valid,
            match_percent=match_pct,
            raw_cosine=round(raw_cos, 4),
            liveness_passed=liveness_passed,
            liveness_score=liveness_score_pct,
            reason="; ".join(reasons),
            borderline_face=borderline_face,
            borderline_liveness=borderline_liveness,
            fas_score=fas_combined,
        )

    # Borderline zone -> PENDING_REVIEW for 1-click BTC side-by-side comparison
    reasons = []
    if borderline_face:
        reasons.append(f"Độ khớp vùng biên {match_pct}% (ngưỡng {min_match_percent}%, cos={raw_cos:.3f})")
    if borderline_liveness and liveness_fail_reason:
        reasons.append(liveness_fail_reason)
    return FaceVerificationOutcome(
        action="PENDING_REVIEW",
        face_valid=face_valid,
        match_percent=match_pct,
        raw_cosine=round(raw_cos, 4),
        liveness_passed=liveness_passed,
        liveness_score=liveness_score_pct,
        reason="; ".join(reasons) or "Cần BTC đối chiếu ảnh trực quan.",
        borderline_face=borderline_face,
        borderline_liveness=borderline_liveness,
        fas_score=fas_combined,
    )
