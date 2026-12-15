"""
KMA Hub — ONNX Face AI & Anti-Spoofing Model Downloader
Downloads:
  1. InsightFace `buffalo_sc` (official release v0.7):
     - det_500m.onnx (SCRFD 500M face detector + 5-point landmarks)
     - w600k_mbf.onnx (ArcFace MobileFaceNet 512-D embeddings)
  2. MiniFASNetV2 passive anti-spoofing ONNX (Silent-Face-Anti-Spoofing):
     - minifasnet_v2.onnx
"""

import hashlib
import logging
import os
import zipfile
import urllib.request
from typing import Dict

logger = logging.getLogger(__name__)

MODELS_DIR = os.path.realpath(os.path.join(os.path.dirname(__file__), "..", "models"))

# Mandatory pinned SHA-256 checksums for ONNX model supply-chain integrity (fail-closed)
EXPECTED_MODEL_SHA256: Dict[str, str] = {
    "det_500m.onnx": "5e4447f50245bbd7966bd6c0fa52938c61474a04ec7def48753668a9d8b4ea3a",
    "w600k_mbf.onnx": "9cc6e4a75f0e2bf0b1aed94578f144d15175f357bdc05e815e5c4a02b319eb4f",
    "minifasnet_v2.onnx": "b32929adc2d9c34b9486f8c4c7bc97c1b69bc0ea9befefc380e4faae4e463907",
}

BUFFALO_SC_URL = "https://github.com/deepinsight/insightface/releases/download/v0.7/buffalo_sc.zip"
MINIFASNET_URLS = [
    "https://huggingface.co/danelcsb/face/resolve/main/minifasnet_v2.onnx",
    "https://huggingface.co/garciafido/minifasnet-v2-anti-spoofing-onnx/resolve/main/2.7_80x80_MiniFASNetV2.onnx",
]


def compute_file_sha256(path: str) -> str:
    """Computes the hex SHA-256 digest of a file in streaming 64KB chunks."""
    h = hashlib.sha256()
    with open(path, "rb") as f:
        while True:
            chunk = f.read(65536)
            if not chunk:
                break
            h.update(chunk)
    return h.hexdigest()


def verify_model_checksum(path: str, expected_map: Dict[str, str] = EXPECTED_MODEL_SHA256) -> str:
    """Computes SHA-256 and fails closed if a pinned digest is missing or does not match."""
    fname = os.path.basename(path)
    expected = (expected_map or {}).get(fname)
    if not expected or not expected.strip():
        raise ValueError(
            f"Missing pinned SHA-256 digest for model '{fname}' in EXPECTED_MODEL_SHA256 (fail-closed)."
        )
    actual = compute_file_sha256(path)
    if actual.lower() != expected.strip().lower():
        raise ValueError(
            f"SHA-256 mismatch for {fname}: expected {expected}, got {actual}"
        )
    return actual


def _download_file(url: str, dest: str) -> None:
    req = urllib.request.Request(url, headers={"User-Agent": "KMA-Hub-ModelDownloader/1.0"})
    with urllib.request.urlopen(req, timeout=120) as resp, open(dest, "wb") as out:
        while True:
            chunk = resp.read(65536)
            if not chunk:
                break
            out.write(chunk)


def ensure_models() -> None:
    os.makedirs(MODELS_DIR, exist_ok=True)
    det_path = os.path.join(MODELS_DIR, "det_500m.onnx")
    rec_path = os.path.join(MODELS_DIR, "w600k_mbf.onnx")
    fas_path = os.path.join(MODELS_DIR, "minifasnet_v2.onnx")

    if not (os.path.isfile(det_path) and os.path.isfile(rec_path)):
        zip_path = os.path.join(MODELS_DIR, "buffalo_sc.zip")
        print(f"Downloading InsightFace buffalo_sc from {BUFFALO_SC_URL} ...")
        _download_file(BUFFALO_SC_URL, zip_path)
        with zipfile.ZipFile(zip_path, "r") as zf:
            for member in zf.namelist():
                base = os.path.basename(member)
                if base in ("det_500m.onnx", "w600k_mbf.onnx"):
                    target = os.path.join(MODELS_DIR, base)
                    with zf.open(member) as src, open(target, "wb") as dst:
                        dst.write(src.read())
                    print(f"Extracted {base} ({os.path.getsize(target) / 1024 / 1024:.2f} MB)")
        try:
            os.remove(zip_path)
        except OSError as exc:
            logger.warning("Failed to remove temporary archive %s: %s", zip_path, exc)
            print(f"WARNING: Could not remove temporary archive {zip_path}: {exc}")
    else:
        print("det_500m.onnx and w600k_mbf.onnx already present.")

    if not os.path.isfile(fas_path):
        downloaded = False
        for url in MINIFASNET_URLS:
            try:
                print(f"Downloading MiniFASNetV2 from {url} ...")
                _download_file(url, fas_path)
                if os.path.getsize(fas_path) > 100_000:
                    print(f"Downloaded minifasnet_v2.onnx ({os.path.getsize(fas_path) / 1024 / 1024:.2f} MB)")
                    downloaded = True
                    break
            except Exception as exc:
                logger.warning("Failed to download MiniFASNetV2 from %s: %s", url, exc)
                print(f"Failed from {url}: {exc}")
                if os.path.isfile(fas_path):
                    try:
                        os.remove(fas_path)
                    except OSError as rm_exc:
                        logger.warning("Failed to clean up partial download %s: %s", fas_path, rm_exc)
        if not downloaded:
            print("WARNING: Could not download minifasnet_v2.onnx; passive anti-spoofing will run in degraded mode.")
    else:
        print("minifasnet_v2.onnx already present.")

    # Inspect all downloaded ONNX models via onnxruntime and verify SHA-256
    import onnxruntime as ort

    for fname in ("det_500m.onnx", "w600k_mbf.onnx", "minifasnet_v2.onnx"):
        fpath = os.path.join(MODELS_DIR, fname)
        if not os.path.isfile(fpath):
            print(f"[MISSING] {fname}")
            continue
        digest = verify_model_checksum(fpath)
        sess = ort.InferenceSession(fpath, providers=["CPUExecutionProvider"])
        ins = [(i.name, i.shape, i.type) for i in sess.get_inputs()]
        outs = [(o.name, o.shape, o.type) for o in sess.get_outputs()]
        print(f"[ONNX OK] {fname} ({os.path.getsize(fpath)/1024/1024:.2f} MB) sha256={digest}")
        print(f"   inputs : {ins}")
        print(f"   outputs: {outs}")


if __name__ == "__main__":
    ensure_models()
