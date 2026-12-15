#!/bin/sh
# Linux / macOS: ./run.sh            (full run)      ./run.sh --steps 40   (quick check)
cd "$(dirname "$0")" || exit 1
"${PYTHON:-python3}" setup_env.py || exit 1
exec .venv/bin/python run.py "$@"
