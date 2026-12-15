"""Builds ~/Documents/Smart Ink data/smart-ink-train.zip: code + the latest words export + base model."""
import os, sys, zipfile

HERE = os.path.dirname(os.path.abspath(__file__))
OUT_DIR = os.path.expanduser("~/Documents/Smart Ink data")
words = sys.argv[1] if len(sys.argv) > 1 else os.path.join(OUT_DIR, "words-dataset.json")
files = {
    "lib.py": "lib.py", "convert.py": "convert.py", "run.py": "run.py", "setup_env.py": "setup_env.py",
    "run.sh": "run.sh", "run.bat": "run.bat", "README.txt": "README.txt",
    "data/real_lines.tsv": os.path.join(HERE, "data", "real_lines.tsv"),
    "models/cyr-medium.onnx": os.path.join(HERE, "models", "cyr-medium.onnx"),
    "models/cyr-medium.yml": os.path.join(HERE, "models", "cyr-medium.yml"),
    "data/words-dataset.json": words,
}
dst = os.path.join(OUT_DIR, "smart-ink-train.zip")
with zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED) as z:
    for arc, src in files.items():
        src = src if os.path.isabs(src) else os.path.join(HERE, src)
        info = zipfile.ZipInfo(f"smart-ink-train/{arc}")
        info.compress_type = zipfile.ZIP_DEFLATED
        info.external_attr = (0o755 if arc.endswith(".sh") else 0o644) << 16
        z.writestr(info, open(src, "rb").read())
print(dst, round(os.path.getsize(dst) / 1e6, 1), "MB")
