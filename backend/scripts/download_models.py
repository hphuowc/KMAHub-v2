"""
KMA Hub — ONNX Face AI & Anti-Spoofing Model Downloader
Downloads:
  1. InsightFace `buffalo_sc` (official release v0.7):
     - det_500m.onnx (SCRFD 500M face detector + 5-point landmarks)
     - w600k_mbf.onnx (ArcFace MobileFaceNet 512-D embeddings)
  2. MiniFASNetV2 passive anti-spoofing ONNX (Silent-Face-Anti-Spoofing):
     - minifasnet_v2.onnx
"""

import os
import sys
import zipfile
import urllib.request

MODELS_DIR = os.path.realpath(os.path.join(os.path.dirname(__file__), "..", "models"))

BUFFALO_SC_URL = "https://github.com/deepinsight/insightface/releases/download/v0.7/buffalo_sc.zip"
MINIFASNET_URLS = [
    "https://huggingface.co/danelcsb/face/resolve/main/minifasnet_v2.onnx",
    "https://huggingface.co/garciafido/minifasnet-v2-anti-spoofing-onnx/resolve/main/2.7_80x80_MiniFASNetV2.onnx",
]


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
        except OSError:
            pass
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
                print(f"Failed from {url}: {exc}")
                if os.path.isfile(fas_path):
                    os.remove(fas_path)
        if not downloaded:
            print("WARNING: Could not download minifasnet_v2.onnx; passive anti-spoofing will run in degraded mode.")
    else:
        print("minifasnet_v2.onnx already present.")

    # Inspect all downloaded ONNX models via onnxruntime
    import onnxruntime as ort

    for fname in ("det_500m.onnx", "w600k_mbf.onnx", "minifasnet_v2.onnx"):
        fpath = os.path.join(MODELS_DIR, fname)
        if not os.path.isfile(fpath):
            print(f"[MISSING] {fname}")
            continue
        sess = ort.InferenceSession(fpath, providers=["CPUExecutionProvider"])
        ins = [(i.name, i.shape, i.type) for i in sess.get_inputs()]
        outs = [(o.name, o.shape, o.type) for o in sess.get_outputs()]
        print(f"[ONNX OK] {fname} ({os.path.getsize(fpath)/1024/1024:.2f} MB)")
        print(f"   inputs : {ins}")
        print(f"   outputs: {outs}")


if __name__ == "__main__":
    ensure_models()
