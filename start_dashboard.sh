#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PORT="${DASHBOARD_PORT:-8088}"
USB_FORWARD=0

for arg in "$@"; do
  case "$arg" in
    --usb)
      USB_FORWARD=1
      ;;
    --help|-h)
      echo "Usage: ./start_dashboard.sh [--usb]"
      echo "  --usb   Also forward UNO Q port 7000 over USB ADB (http://localhost:7000)"
      exit 0
      ;;
  esac
done

if [[ "$USB_FORWARD" -eq 1 ]]; then
  if command -v adb >/dev/null 2>&1; then
    echo "Setting up ADB port forward tcp:7000 -> tcp:7000..."
    adb forward tcp:7000 tcp:7000
  else
    echo "Error: adb not found in PATH." >&2
    exit 1
  fi
fi

(sleep 0.8 && open "http://localhost:${PORT}") >/dev/null 2>&1 &
exec python3 "${SCRIPT_DIR}/dashboard_server.py"
