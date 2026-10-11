#!/usr/bin/env bash
# Install the Kokoro-82M speech service for HomePod Speak as a systemd user unit.
#
#   ./install.sh            NVIDIA GPU (onnxruntime-gpu with pip-installed CUDA 13 / cuDNN 9)
#   ./install.sh --cpu      CPU only (works anywhere; slower and much hotter)
#
# Environment overrides:
#   KOKORO_ROOT   install directory (default ~/.local/share/homepod-speak-kokoro)
#   PYTHON        interpreter, 3.10-3.13 (default python3.13, else python3)
#   PIP_INDEX_URL honoured by pip when your network requires a package mirror
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="${KOKORO_ROOT:-$HOME/.local/share/homepod-speak-kokoro}"
device=cuda
case "${1:-}" in
  --cpu) device=cpu ;;
  "") ;;
  *) echo "usage: $0 [--cpu]" >&2; exit 2 ;;
esac

python="${PYTHON:-}"
if [ -z "$python" ]; then
  if command -v python3.13 >/dev/null 2>&1; then python=python3.13; else python=python3; fi
fi
"$python" - <<'PY'
import sys
if not ((3, 10) <= sys.version_info[:2] <= (3, 13)):
    sys.exit(f"kokoro-onnx needs Python 3.10-3.13, found {sys.version.split()[0]}")
PY

model_base="https://github.com/thewh1teagle/kokoro-onnx/releases/download/model-files-v1.1"
models=(
  "kokoro-v1.0.onnx beb0d1848dee9a49da392cc3df26958d46cfa35d321edf434f52949153f0df3a"
  "voices-v1.0.bin bca610b8308e8d99f32e6fe4197e7ec01679264efed0cac9140fe9c29f1fbf7d"
)

echo "==> installing into $root ($device)"
mkdir -p "$root/models"
[ -x "$root/venv/bin/python" ] || "$python" -m venv "$root/venv"
"$root/venv/bin/python" -m pip install --quiet --upgrade pip
if [ "$device" = cuda ]; then
  # --no-deps: the lock is complete, and kokoro-onnx would otherwise pull the
  # CPU onnxruntime over onnxruntime-gpu.
  "$root/venv/bin/python" -m pip install --quiet --no-deps -r "$here/requirements-gpu.lock.txt"
else
  "$root/venv/bin/python" -m pip install --quiet "kokoro-onnx==0.6.1"
fi

for entry in "${models[@]}"; do
  read -r file sum <<<"$entry"
  if [ -f "$root/models/$file" ] && echo "$sum  $root/models/$file" | sha256sum -c --quiet - 2>/dev/null; then
    continue
  fi
  echo "==> downloading $file"
  curl -fsSL -o "$root/models/$file.part" "$model_base/$file"
  echo "$sum  $root/models/$file.part" | sha256sum -c --quiet -
  mv "$root/models/$file.part" "$root/models/$file"
done

install -m 0644 "$here/kokoro_server.py" "$root/kokoro_server.py"
unit_dir="$HOME/.config/systemd/user"
mkdir -p "$unit_dir"
sed -e "s|%h/.local/share/homepod-speak-kokoro|$root|g" \
    -e "s|--device cuda|--device $device|" \
    "$here/homepod-speak-kokoro.service" > "$unit_dir/homepod-speak-kokoro.service"
systemctl --user daemon-reload
systemctl --user enable homepod-speak-kokoro.service
systemctl --user restart homepod-speak-kokoro.service

echo "==> waiting for http://127.0.0.1:8093/healthz"
for _ in $(seq 1 60); do
  if curl -fsS http://127.0.0.1:8093/healthz; then
    echo
    echo "Kokoro is ready. Set the HomePod Speak voice to kokoro:af_heart and enable Kokoro."
    if [ "$(loginctl show-user "$USER" -p Linger --value 2>/dev/null || true)" != yes ]; then
      echo "To start it at boot without a login session, run: sudo loginctl enable-linger $USER"
    fi
    exit 0
  fi
  sleep 1
done
echo "Kokoro did not become healthy; see: journalctl --user -u homepod-speak-kokoro -n 50" >&2
exit 1
