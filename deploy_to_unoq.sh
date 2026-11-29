#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_SLUG="macbook-live-object-detection"
REMOTE_APP_DIR="/home/arduino/ArduinoApps/${APP_SLUG}"

if ! command -v adb >/dev/null 2>&1; then
  echo "Error: adb is required to deploy via USB." >&2
  exit 1
fi

if ! adb get-state >/dev/null 2>&1; then
  echo "Error: No Arduino UNO Q detected over ADB. Connect USB-C or use Arduino App Lab." >&2
  exit 1
fi

echo "Deploying '${APP_SLUG}' to UNO Q at ${REMOTE_APP_DIR}..."
adb shell "mkdir -p ${REMOTE_APP_DIR}/python ${REMOTE_APP_DIR}/assets"
adb push "${SCRIPT_DIR}/app.yaml" "${REMOTE_APP_DIR}/app.yaml" >/dev/null
adb push "${SCRIPT_DIR}/python/main.py" "${REMOTE_APP_DIR}/python/main.py" >/dev/null
adb push "${SCRIPT_DIR}/assets/." "${REMOTE_APP_DIR}/assets/" >/dev/null

echo "Stopping any other running apps holding port 7000..."
RUNNING_IDS="$(adb shell "arduino-app-cli app ps --format json 2>/dev/null" | python3 -c '
import base64, json, sys
raw = sys.stdin.read().strip()
if not raw:
    sys.exit(0)
try:
    data = json.loads(raw)
except Exception:
    sys.exit(0)
apps = data.get("apps", data) if isinstance(data, dict) else data
if isinstance(apps, list):
    for a in apps:
        if isinstance(a, dict) and a.get("id") and a.get("status") in ("running", "starting"):
            raw_id = a["id"]
            try:
                decoded = base64.b64decode(raw_id + "===").decode("utf-8")
            except Exception:
                decoded = raw_id
            if "macbook-live-object-detection" not in decoded:
                print(decoded)
' || true)"

for app_id in ${RUNNING_IDS}; do
  echo "Stopping ${app_id}..."
  adb shell "arduino-app-cli app stop '${app_id}' >/dev/null 2>&1 || true"
done

echo "Starting / restarting ${REMOTE_APP_DIR} on UNO Q..."
adb shell "arduino-app-cli app restart '${REMOTE_APP_DIR}'"

echo "Current app status:"
adb shell "arduino-app-cli app ps"
