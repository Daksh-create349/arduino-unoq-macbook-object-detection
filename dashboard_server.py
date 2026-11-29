#!/usr/bin/env python3
"""Lightweight localhost HTTP server for the MacBook camera dashboard.

Serves the shared `assets/` UI from http://localhost:<port> (a W3C Secure Context
required by navigator.mediaDevices.getUserMedia) and exposes /local-config.json
to dynamically discover Arduino UNO Q mDNS/USB boards without hardcoding IPs.
"""

from __future__ import annotations

import functools
import http.server
import json
import os
import re
import shutil
import socketserver
import subprocess
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent
ASSETS_DIR = ROOT_DIR / "assets"
DEFAULT_PORT = int(os.getenv("DASHBOARD_PORT", "8088"))


def _discover_unoq_candidates() -> list[dict[str, str]]:
    """Discover UNO Q hostnames dynamically via ADB or macOS mDNS."""
    candidates: list[dict[str, str]] = []
    seen_urls: set[str] = set()

    adb_bin = shutil.which("adb")
    if adb_bin:
        try:
            proc = subprocess.run(
                [adb_bin, "shell", "hostname"],
                capture_output=True,
                text=True,
                timeout=1.5,
            )
            if proc.returncode == 0:
                host = proc.stdout.strip().splitlines()[0].strip()
                if host:
                    mdns_host = host if host.endswith(".local") else f"{host.lower()}.local"
                    url = f"http://{mdns_host}:7000"
                    candidates.append({"url": url, "label": f"{host} (mDNS / LAN)", "source": "adb"})
                    seen_urls.add(url)
        except Exception:
            pass

    dns_sd_bin = shutil.which("dns-sd")
    if dns_sd_bin:
        try:
            proc = subprocess.run(
                [dns_sd_bin, "-t", "1", "-B", "_ssh._tcp", "local."],
                capture_output=True,
                text=True,
                timeout=1.8,
            )
            output = proc.stdout + proc.stderr
            for line in output.splitlines():
                if "Add" in line and "_ssh._tcp." in line:
                    match = re.search(r"_ssh\._tcp\.\s+(.+)$", line)
                    if match:
                        instance = match.group(1).strip()
                        if "uno" in instance.lower() or "arduino" in instance.lower():
                            host = f"{instance.lower()}.local"
                            url = f"http://{host}:7000"
                            if url not in seen_urls:
                                candidates.append({"url": url, "label": f"{instance} (mDNS)", "source": "mdns"})
                                seen_urls.add(url)
        except Exception:
            pass

    return candidates


class DashboardRequestHandler(http.server.SimpleHTTPRequestHandler):
    """Serve static assets with no-store cache headers plus /local-config.json."""

    def end_headers(self) -> None:
        self.send_header("Cache-Control", "no-store")
        super().end_headers()

    def do_GET(self) -> None:
        if self.path.split("?", 1)[0] == "/local-config.json":
            payload = {
                "secureContext": True,
                "discoveredBoards": _discover_unoq_candidates(),
            }
            body = json.dumps(payload).encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
            return
        super().do_GET()

    def log_message(self, format: str, *args) -> None:
        # Keep console clean while still surfacing non-200 errors.
        if args and len(args) >= 2 and str(args[1]) not in ("200", "304"):
            super().log_message(format, *args)


class ReusableTCPServer(socketserver.ThreadingMixIn, socketserver.TCPServer):
    allow_reuse_address = True
    daemon_threads = True


def main() -> None:
    if not ASSETS_DIR.is_dir():
        raise SystemExit(f"Assets directory not found: {ASSETS_DIR}")

    handler = functools.partial(DashboardRequestHandler, directory=str(ASSETS_DIR))
    with ReusableTCPServer(("127.0.0.1", DEFAULT_PORT), handler) as httpd:
        print(f"Arduino UNO Q Dashboard (Secure Context): http://localhost:{DEFAULT_PORT}")
        print("Press Ctrl+C to stop.")
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            print("\nStopping dashboard server.")


if __name__ == "__main__":
    main()
