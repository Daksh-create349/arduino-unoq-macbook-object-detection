# SPDX-FileCopyrightText: Copyright (C) Arduino s.r.l. and/or its affiliated companies
#
# SPDX-License-Identifier: MPL-2.0

"""Arduino UNO Q backend for real-time MacBook camera object detection.

Reuses the official Arduino WebUI and ObjectDetection Bricks with single-slot
latest-frame backpressure so inference never queues stale frames on the board.
"""

import base64
import os
import threading
import time
from typing import Any

from arduino.app_bricks.object_detection import ObjectDetection
from arduino.app_bricks.web_ui import WebUI
from arduino.app_utils import App, Logger
from starlette.middleware.base import BaseHTTPMiddleware
from starlette.responses import Response

logger = Logger("LiveObjectDetection")

# Low base threshold so client-side threshold adjustments down to 0.05 work reliably.
object_detection = ObjectDetection(confidence=0.05)

use_tls = os.getenv("UNOQ_USE_TLS", "0") == "1"
ui = WebUI(use_tls=use_tls)


class _PrivateNetworkAccessMiddleware(BaseHTTPMiddleware):
    """Allow browsers running on localhost to reach the board on the local network."""

    async def dispatch(self, request, call_next):
        if (
            request.method == "OPTIONS"
            and request.headers.get("access-control-request-private-network") == "true"
        ):
            origin = request.headers.get("origin", "*")
            req_headers = request.headers.get("access-control-request-headers", "*")
            return Response(
                status_code=204,
                headers={
                    "Access-Control-Allow-Origin": origin,
                    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
                    "Access-Control-Allow-Headers": req_headers,
                    "Access-Control-Allow-Private-Network": "true",
                    "Access-Control-Max-Age": "600",
                    "Vary": "Origin, Access-Control-Request-Private-Network",
                },
            )
        response = await call_next(request)
        response.headers["Access-Control-Allow-Private-Network"] = "true"
        return response


ui.app.add_middleware(_PrivateNetworkAccessMiddleware)


def _get_model_metadata() -> dict[str, Any]:
    info = getattr(object_detection, "_model_info", None)
    if not info:
        return {
            "name": "ObjectDetection",
            "model_type": "object_detection",
            "image_input_width": -1,
            "image_input_height": -1,
            "label_count": 0,
        }
    return {
        "name": getattr(info, "name", "ObjectDetection"),
        "model_type": getattr(info, "model_type", "object_detection"),
        "image_input_width": getattr(info, "image_input_width", -1),
        "image_input_height": getattr(info, "image_input_height", -1),
        "label_count": getattr(info, "label_count", 0),
    }


class _LatestFrameInferenceWorker:
    """Single-slot latest-frame worker providing backpressure on UNO Q."""

    def __init__(self) -> None:
        self._cond = threading.Condition()
        self._pending: dict[str, Any] | None = None
        self._busy = False
        self._stop = False
        self._dropped_frames = 0
        self._processed_frames = 0
        self._thread = threading.Thread(target=self._run, name="unoq-inference-worker", daemon=True)
        self._thread.start()

    @property
    def is_busy(self) -> bool:
        with self._cond:
            return self._busy

    def submit(self, job: dict[str, Any]) -> None:
        with self._cond:
            if self._pending is not None:
                self._dropped_frames += 1
            self._pending = job
            self._cond.notify()

    def stats(self) -> dict[str, Any]:
        with self._cond:
            return {
                "busy": self._busy,
                "processed_frames": self._processed_frames,
                "dropped_frames": self._dropped_frames,
            }

    def stop(self) -> None:
        with self._cond:
            self._stop = True
            self._cond.notify_all()

    def _run(self) -> None:
        while True:
            with self._cond:
                while self._pending is None and not self._stop:
                    self._cond.wait()
                if self._stop:
                    return
                job = self._pending
                self._pending = None
                self._busy = True

            try:
                self._process_job(job)
            except Exception as exc:
                logger.exception(f"Inference worker error: {exc}")
                ui.send_message(
                    "detection_error",
                    {
                        "frame_id": job.get("frame_id"),
                        "error": str(exc),
                    },
                    room=job.get("sid"),
                )
            finally:
                with self._cond:
                    self._busy = False
                    self._processed_frames += 1

    def _process_job(self, job: dict[str, Any]) -> None:
        sid = job["sid"]
        frame_id = job["frame_id"]
        image_bytes = job["image_bytes"]
        image_type = job["image_type"]
        confidence = job["confidence"]
        width = job["width"]
        height = job["height"]
        client_ts = job["client_ts"]
        received_at = job["received_at"]

        infer_start = time.perf_counter()
        results = object_detection.detect(image_bytes, image_type=image_type, confidence=confidence)
        infer_ms = (time.perf_counter() - infer_start) * 1000.0
        queue_wait_ms = (infer_start - received_at) * 1000.0

        if results is None:
            ui.send_message(
                "detection_error",
                {
                    "frame_id": frame_id,
                    "error": "No detection output returned by Edge Impulse runner.",
                },
                room=sid,
            )
            return

        detections = results.get("detection", [])
        with self._cond:
            dropped = self._dropped_frames
            processed = self._processed_frames + 1

        payload = {
            "success": True,
            "frame_id": frame_id,
            "client_ts": client_ts,
            "image_width": width,
            "image_height": height,
            "detections": detections,
            "detection_count": len(detections),
            "inference_ms": round(infer_ms, 2),
            "queue_wait_ms": round(queue_wait_ms, 2),
            "dropped_frames": dropped,
            "processed_frames": processed,
        }
        ui.send_message("detection_result", payload, room=sid)


worker = _LatestFrameInferenceWorker()


def _decode_image_payload(raw_image: Any) -> bytes | None:
    if isinstance(raw_image, (bytes, bytearray, memoryview)):
        return bytes(raw_image)
    if isinstance(raw_image, str):
        encoded = raw_image.split(",", 1)[1] if "," in raw_image else raw_image
        return base64.b64decode(encoded)
    return None


def _clamp_confidence(raw_conf: Any) -> float:
    try:
        val = float(raw_conf)
    except (TypeError, ValueError):
        return 0.5
    return max(0.05, min(0.99, val))


def on_connect(sid: str) -> None:
    logger.info(f"Dashboard connected: {sid}")
    ui.send_message(
        "board_info",
        {
            "board": "Arduino UNO Q",
            "model": _get_model_metadata(),
            "stats": worker.stats(),
        },
        room=sid,
    )


def on_disconnect(sid: str) -> None:
    logger.info(f"Dashboard disconnected: {sid}")


def on_detect_frame(sid: str, data: dict[str, Any]) -> None:
    if not isinstance(data, dict):
        ui.send_message("detection_error", {"error": "Invalid frame payload."}, room=sid)
        return

    raw_image = data.get("image")
    if not raw_image:
        ui.send_message(
            "detection_error",
            {"frame_id": data.get("frame_id"), "error": "Empty frame payload."},
            room=sid,
        )
        return

    try:
        image_bytes = _decode_image_payload(raw_image)
    except Exception as exc:
        ui.send_message(
            "detection_error",
            {"frame_id": data.get("frame_id"), "error": f"Image decode failed: {exc}"},
            room=sid,
        )
        return

    if not image_bytes:
        ui.send_message(
            "detection_error",
            {"frame_id": data.get("frame_id"), "error": "Image bytes empty."},
            room=sid,
        )
        return

    image_type = str(data.get("image_type", "jpg")).lower()
    if image_type not in ("jpg", "jpeg", "png"):
        image_type = "jpg"

    worker.submit(
        {
            "sid": sid,
            "frame_id": data.get("frame_id"),
            "image_bytes": image_bytes,
            "image_type": image_type,
            "confidence": _clamp_confidence(data.get("confidence", 0.5)),
            "width": int(data.get("width", 0) or 0),
            "height": int(data.get("height", 0) or 0),
            "client_ts": data.get("client_ts"),
            "received_at": time.perf_counter(),
        }
    )


def health_endpoint() -> dict[str, Any]:
    return {
        "ok": True,
        "board": "Arduino UNO Q",
        "model": _get_model_metadata(),
        "stats": worker.stats(),
    }


ui.on_connect(on_connect)
ui.on_disconnect(on_disconnect)
ui.on_message("detect_frame", on_detect_frame)
ui.expose_api("GET", "/api/health", health_endpoint)

logger.info(f"ObjectDetection model loaded: {_get_model_metadata()}")
App.run()
