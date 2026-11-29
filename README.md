# Arduino UNO Q — MacBook Live Object Detection (No USB Webcam Required)

Real-time AI object detection for **Arduino UNO Q** users who **do not have a USB webcam**.

Instead of buying an external USB camera, USB-C hub, or relying on a smartphone, this app captures live video directly from your MacBook's built-in camera via the browser `MediaDevices` API, streams compressed JPEG frames over WebSocket (Socket.IO) to your **Arduino UNO Q**, runs all inference on the board using the official **Object Detection Brick** (`arduino:object_detection` / YoloX-Nano), and renders synchronized bounding boxes, labels, confidence scores, and live telemetry in an Arduino-styled dark dashboard.

> **Why this exists:** Most Arduino UNO Q vision examples expect a USB webcam plugged into the board (often needing a powered USB-C hub). This project lets you run real on-board UNO Q object detection immediately using only the built-in camera already on your MacBook.

## Architecture

```text
┌─────────────────────────────────────────────┐       Socket.IO (binary JPEG)       ┌──────────────────────────────────────────────┐
│  MacBook Air M4 (Browser @ localhost:8088)  │ ──────────────────────────────────► │  Arduino UNO Q (:7000, Arduino App Lab App)  │
│                                             │                                     │                                              │
│  • MediaDevices getUserMedia()              │                                     │  • WebUI Brick (FastAPI + Socket.IO + PNA)   │
│  • Offscreen Canvas JPEG compression        │                                     │  • Single-slot latest-frame worker           │
│  • Single-in-flight backpressure & FPS cap  │ ◄────────────────────────────────── │  • ObjectDetection Brick (yolo-x 416×416)    │
│  • frame_id-synced ImageBitmap overlay      │      JSON boxes + latency_ms        │  • ei-obj-detection-runner (:1337 container) │
└─────────────────────────────────────────────┘                                     └──────────────────────────────────────────────┘
```

### Why `http://localhost:8088`?

Modern browsers restrict `navigator.mediaDevices.getUserMedia()` to **Secure Contexts** (`https://` or `http://localhost`). Opening the dashboard via `./start_dashboard.sh` serves the UI on `http://localhost:8088` without requiring self-signed certificate overrides or disabling browser security flags, while connecting directly to your UNO Q over the local network (`http://<board-name>.local:7000`).

## Features

- **100% On-Board Inference**: Reuses `arduino:web_ui` (`WebUI`) and `arduino:object_detection` (`ObjectDetection`) from the official Arduino App Lab *"Detect objects on images"* pattern.
- **Zero Hardcoded IPs**: Dynamically discovers UNO Q mDNS/USB candidates via `/local-config.json` or connects to any user-provided board URL saved in `localStorage`.
- **Dual-Stage Live View**: Smooth native MacBook camera preview alongside a `frame_id`-synchronized annotated detection canvas.
- **End-to-End Backpressure**: Client-side in-flight gating (with watchdog recovery) paired with a server-side single-slot latest-frame worker that drops stale queued frames.
- **Dashboard Controls & Telemetry**:
  - Arduino connection status badge + automatic reconnection
  - Camera start/stop controls + camera device dropdown (`enumerateDevices`)
  - Adjustable resolution (`320×240`, `416×312`, `640×480`, `960×540`), JPEG quality (`55%`, `72%`, `85%`), target FPS (`1–30`), and confidence threshold (`0.05–0.95`)
  - Live FPS, UNO Q inference latency (`ms`), network round-trip (`ms`), detected object count, and sorted confidence breakdown
  - Fullscreen annotated feed mode and collapsible diagnostic console

## Project Structure

```text
.
├── app.yaml                 # Arduino App Lab manifest (web_ui + object_detection)
├── python/
│   └── main.py              # UNO Q backend (WebUI + ObjectDetection + backpressure worker)
├── assets/
│   ├── index.html           # Dashboard HTML
│   ├── style.css            # Clean dark theme with Arduino teal accents
│   ├── app.js               # MediaDevices capture, backpressure, canvas overlay, diagnostics
│   ├── fonts/               # Official Roboto Mono & Open Sans fonts
│   ├── img/                 # Official Arduino SVG logo & favicon
│   └── libs/                # Official socket.io.min.js client
├── dashboard_server.py      # Zero-dependency MacBook localhost Secure Context server
├── start_dashboard.sh       # Launch localhost dashboard on macOS
├── deploy_to_unoq.sh        # Push app to UNO Q & start/restart via arduino-app-cli
└── README.md
```

## Prerequisites

- **Arduino UNO Q** with updated firmware and system software, connected to the same local Wi-Fi/LAN as your MacBook (or connected over USB-C).
- **MacBook** running macOS with Python 3 (`python3`) and **Arduino App Lab** installed.
- `adb` (Android Platform Tools) if deploying from the terminal via `./deploy_to_unoq.sh` (optional if deploying via Arduino App Lab UI).

## Quick Start

### 1. Deploy to Arduino UNO Q

#### Option A: Terminal Deploy via USB-C (`adb`)

```bash
./deploy_to_unoq.sh
```

This pushes `app.yaml`, `python/main.py`, and `assets/` to `/home/arduino/ArduinoApps/macbook-live-object-detection` on the UNO Q, stops any other app using port `7000`, and starts the app via `arduino-app-cli`.

#### Option B: Deploy via Arduino App Lab

1. Open **Arduino App Lab** and connect to your Arduino UNO Q.
2. Open or import this project (`app.yaml`, `python/main.py`, `assets/`).
3. Verify `arduino:web_ui` and `arduino:object_detection` are enabled in `app.yaml`.
4. Click **Run** to build and start the app on the board.

### 2. Launch the Dashboard on MacBook

```bash
./start_dashboard.sh
```

This starts `dashboard_server.py` on `http://localhost:8088` and opens it in your browser.

- If your UNO Q is on the same Wi-Fi/LAN, `/local-config.json` automatically discovers `http://<board-name>.local:7000` (or enter your board URL in the top-right input and click **Connect**).
- To tunnel over USB instead of Wi-Fi:

  ```bash
  ./start_dashboard.sh --usb
  ```

  and connect to `http://localhost:7000`.

### 3. Start Detection

1. Confirm the top-right pill shows **Connected** and displays the loaded `yolo-x` model metadata.
2. Click **Start Camera** and grant camera access when macOS/browser prompts.
3. Tune **Resolution**, **JPEG Quality**, **Target Detection Rate**, and **Confidence Threshold** live.

## Protocol & API Reference

### HTTP

- `GET /api/health` — Returns board status, loaded model metadata (`name`, `model_type`, `image_input_width`, `image_input_height`, `label_count`), and worker stats (`busy`, `processed_frames`, `dropped_frames`).

### Socket.IO Events

| Direction | Event | Payload |
| --- | --- | --- |
| Board → Client | `board_info` | `{ board, model, stats }` emitted on connect |
| Client → Board | `detect_frame` | `{ frame_id, image (binary JPEG / base64), image_type, confidence, width, height, client_ts }` |
| Board → Client | `detection_result` | `{ success, frame_id, client_ts, image_width, image_height, detections, detection_count, inference_ms, queue_wait_ms, dropped_frames, processed_frames }` |
| Board → Client | `detection_error` | `{ frame_id, error }` |

## Measured UNO Q Hardware Performance

Measured on Arduino UNO Q (`yolo-x`, `416×416` model input, 80 COCO classes) over Socket.IO binary JPEG frames:

- **Cold first frame**: `~624–678 ms`
- **Warmed inference**: `~464–478 ms` (`~2.1 FPS`)
- **Queue wait (single-slot worker)**: `< 0.3 ms`

Default dashboard settings (`416 × 312`, `72%` JPEG quality) balance detection accuracy and Wi-Fi payload size while backpressure automatically matches your board's real inference rate.

## Troubleshooting

- **"Secure Context Required for Camera Access"**:
  Browsers block `navigator.mediaDevices.getUserMedia` on plain `http://<board>.local:7000` LAN URLs. Always open the dashboard via `./start_dashboard.sh` (`http://localhost:8088`) or `./start_dashboard.sh --usb` (`http://localhost:7000`).
- **Camera permission denied**:
  Check **System Settings → Privacy & Security → Camera** on macOS, enable your browser, and reload.
- **Connection shows Disconnected / Reconnecting**:
  Verify the app is running on the board:
  ```bash
  adb shell "arduino-app-cli app ps"
  adb shell "arduino-app-cli app logs /home/arduino/ArduinoApps/macbook-live-object-detection"
  ```
  Ensure both MacBook and UNO Q are on the same local network (`ping <board-name>.local`).
- **Port 7000 conflict on UNO Q**:
  Stop other running WebUI apps in Arduino App Lab or via `adb shell "arduino-app-cli app stop <app-id>"`.

## License

Application code and reused Arduino App Lab assets follow the [MPL-2.0](https://www.mozilla.org/en-US/MPL/2.0/) license used by Arduino App Bricks & Examples.
