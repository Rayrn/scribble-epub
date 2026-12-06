#!/usr/bin/env bash
set -euo pipefail

# Mirrors ./extension/ to a Windows folder so Windows Chrome can "Load unpacked"
# without WSL UNC path issues.
# Usage: ./sync-to-windows.sh [target_dir]

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC_DIR="${SCRIPT_DIR}/extension"

if [[ $# -ge 1 ]]; then
  DEST_DIR="$1"
else
  WIN_USER="$(cmd.exe /c "echo %USERNAME%" 2>/dev/null | tr -d '\r\n' || true)"
  if [[ -z "${WIN_USER}" ]]; then
    echo "Usage: $0 /mnt/c/Users/<YourWindowsUser>/scribble-epub-extension" >&2
    exit 1
  fi
  DEST_DIR="/mnt/c/Users/${WIN_USER}/scribble-epub-extension"
fi

mkdir -p "${DEST_DIR}"
cp -R "${SRC_DIR}/." "${DEST_DIR}/"

echo "Synced extension to: ${DEST_DIR}"
if command -v wslpath >/dev/null 2>&1; then
  echo "Load unpacked in Chrome from: $(wslpath -w "${DEST_DIR}")"
fi
