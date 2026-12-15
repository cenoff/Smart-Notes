"""Creates .venv next to this file, installs the packages (PyTorch with CUDA when an NVIDIA GPU is present)
and fetches the base model if it is missing. Safe to run again: it skips what is done."""
import os, shutil, subprocess, sys, urllib.request

HERE = os.path.dirname(os.path.abspath(__file__))
VENV = os.path.join(HERE, ".venv")
PY = os.path.join(VENV, "Scripts", "python.exe") if os.name == "nt" else os.path.join(VENV, "bin", "python")
READY = os.path.join(VENV, ".smart-ink-ready")
CUDA_TAGS = ["cu128", "cu126", "cu124", "cu121"]
MODEL_URL = "https://huggingface.co/metrika-labs/PP-OCRv6_medium_rec_cyrillic_onnx/resolve/main/"
for _s in (sys.stdout, sys.stderr):
    _s.reconfigure(encoding="utf-8", errors="replace")


def run(*cmd, check=True):
    print(">", " ".join(cmd), flush=True)
    return subprocess.run(cmd, check=check)


def has_cuda_torch():
    r = subprocess.run([PY, "-c", "import torch,sys; sys.exit(0 if torch.cuda.is_available() else 1)"], capture_output=True)
    return r.returncode == 0


def main():
    if sys.version_info < (3, 9) or sys.version_info >= (3, 15):
        sys.exit(f"Нужен Python 3.10-3.13, а здесь {sys.version.split()[0]}. Установи подходящий с python.org.")
    if sys.version_info >= (3, 14):
        print("ВНИМАНИЕ: Python 3.14+ новый, для PyTorch колёса могут быть не готовы. Если установка упадёт, поставь Python 3.12.")
    if not os.path.exists(PY):
        print("Создаю окружение .venv ...", flush=True)
        run(sys.executable, "-m", "venv", VENV)
    if not os.path.exists(READY):
        run(PY, "-m", "pip", "install", "--upgrade", "pip", "-q")
        run(PY, "-m", "pip", "install", "-q", "numpy", "pillow", "pyyaml", "onnx", "onnx2torch", "onnxruntime")
        if shutil.which("nvidia-smi"):
            for tag in CUDA_TAGS:
                r = run(PY, "-m", "pip", "install", "-q", "--upgrade", "torch", "--index-url", f"https://download.pytorch.org/whl/{tag}", check=False)
                if r.returncode == 0 and has_cuda_torch():
                    print(f"PyTorch с CUDA ({tag}) установлен.", flush=True)
                    break
                run(PY, "-m", "pip", "uninstall", "-y", "torch", check=False)
            else:
                print("Не получилось поставить PyTorch с CUDA, ставлю обычный (будет медленно).", flush=True)
                run(PY, "-m", "pip", "install", "-q", "torch")
        else:
            run(PY, "-m", "pip", "install", "-q", "torch")
        open(READY, "w").write("ok")
    os.makedirs(os.path.join(HERE, "models"), exist_ok=True)
    for name, remote in (("cyr-medium.onnx", "inference.onnx"), ("cyr-medium.yml", "inference.yml")):
        dst = os.path.join(HERE, "models", name)
        if not os.path.exists(dst):
            print(f"Скачиваю базовую модель {name} ...", flush=True)
            urllib.request.urlretrieve(MODEL_URL + remote, dst)
    r = subprocess.run([PY, "-c", "import torch;print('GPU:', torch.cuda.get_device_name(0) if torch.cuda.is_available() else 'нет (CPU/MPS)')"])
    return r.returncode


if __name__ == "__main__":
    sys.exit(main())
