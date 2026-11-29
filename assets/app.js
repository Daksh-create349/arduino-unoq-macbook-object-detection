/*
 * SPDX-FileCopyrightText: Copyright (C) Arduino s.r.l. and/or its affiliated companies
 *
 * SPDX-License-Identifier: MPL-2.0
 */

(() => {
  'use strict';

  const STORAGE_BOARD_URL_KEY = 'unoq_board_url';
  const MAX_IN_FLIGHT_TIMEOUT_MS = 6000;
  const MAX_LOG_LINES = 150;
  const FPS_WINDOW_MS = 2000;

  const CLASS_PALETTE = [
    '#00b8bf',
    '#19c37d',
    '#f0b429',
    '#5c9eff',
    '#ff7b72',
    '#c28aff',
    '#3dd6c6',
    '#ffa657',
  ];

  const dom = {
    boardForm: document.getElementById('boardForm'),
    boardUrlInput: document.getElementById('boardUrlInput'),
    connectBtn: document.getElementById('connectBtn'),
    connectionBadge: document.getElementById('connectionBadge'),
    connectionText: document.getElementById('connectionText'),
    modelMeta: document.getElementById('modelMeta'),
    contextAlert: document.getElementById('contextAlert'),
    contextAlertMessage: document.getElementById('contextAlertMessage'),

    annotatedPanel: document.getElementById('annotatedPanel'),
    annotatedCanvas: document.getElementById('annotatedCanvas'),
    annotatedPlaceholder: document.getElementById('annotatedPlaceholder'),
    inferenceStatePill: document.getElementById('inferenceStatePill'),
    stageHud: document.getElementById('stageHud'),
    fullscreenBtn: document.getElementById('fullscreenBtn'),

    cameraVideo: document.getElementById('cameraVideo'),
    previewPlaceholder: document.getElementById('previewPlaceholder'),
    cameraMeta: document.getElementById('cameraMeta'),

    toggleCameraBtn: document.getElementById('toggleCameraBtn'),
    cameraSelect: document.getElementById('cameraSelect'),
    resolutionSelect: document.getElementById('resolutionSelect'),
    qualitySelect: document.getElementById('qualitySelect'),
    fpsSlider: document.getElementById('fpsSlider'),
    fpsValue: document.getElementById('fpsValue'),
    confidenceSlider: document.getElementById('confidenceSlider'),
    confidenceInput: document.getElementById('confidenceInput'),
    confidenceResetBtn: document.getElementById('confidenceResetBtn'),

    metricFps: document.getElementById('metricFps'),
    metricLatency: document.getElementById('metricLatency'),
    metricRtt: document.getElementById('metricRtt'),
    metricCount: document.getElementById('metricCount'),
    detectionSummary: document.getElementById('detectionSummary'),
    detectionsList: document.getElementById('detectionsList'),

    toggleConsoleBtn: document.getElementById('toggleConsoleBtn'),
    consoleBody: document.getElementById('consoleBody'),
    consoleCount: document.getElementById('consoleCount'),
    consoleOutput: document.getElementById('consoleOutput'),
    clearConsoleBtn: document.getElementById('clearConsoleBtn'),
  };

  const captureCanvas = document.createElement('canvas');
  const captureCtx = captureCanvas.getContext('2d', { alpha: false });
  const annotatedCtx = dom.annotatedCanvas.getContext('2d');

  const state = {
    socket: null,
    boardUrl: '',
    connected: false,
    streaming: false,
    mediaStream: null,
    selectedDeviceId: '',
    frameCounter: 0,
    inFlight: false,
    inFlightSince: 0,
    lastSentAt: 0,
    rafId: null,
    pendingFrames: new Map(),
    completionTimes: [],
    logLines: 0,
    droppedClientFrames: 0,
  };

  function log(message, level = 'info') {
    const now = new Date();
    const ts = now.toTimeString().slice(0, 8);
    const row = document.createElement('div');
    row.className = 'log-line';

    const tsSpan = document.createElement('span');
    tsSpan.className = 'log-ts';
    tsSpan.textContent = ts;

    const msgSpan = document.createElement('span');
    msgSpan.className = `log-msg ${level}`;
    msgSpan.textContent = message;

    row.appendChild(tsSpan);
    row.appendChild(msgSpan);
    dom.consoleOutput.appendChild(row);

    while (dom.consoleOutput.children.length > MAX_LOG_LINES) {
      dom.consoleOutput.removeChild(dom.consoleOutput.firstChild);
    }
    dom.consoleOutput.scrollTop = dom.consoleOutput.scrollHeight;
    state.logLines = dom.consoleOutput.children.length;
    dom.consoleCount.textContent = `${state.logLines} events`;
  }

  function colorForLabel(label) {
    let hash = 0;
    for (let i = 0; i < label.length; i += 1) {
      hash = (hash * 31 + label.charCodeAt(i)) >>> 0;
    }
    return CLASS_PALETTE[hash % CLASS_PALETTE.length];
  }

  function setConnectionStatus(status, label) {
    dom.connectionBadge.classList.remove('is-connected', 'is-connecting', 'is-disconnected');
    dom.connectionBadge.classList.add(`is-${status}`);
    dom.connectionText.textContent = label;
  }

  function normalizeBoardUrl(raw) {
    const trimmed = (raw || '').trim();
    if (!trimmed) return '';
    let normalized = trimmed;
    if (!/^https?:\/\//i.test(normalized)) {
      const proto = window.location.protocol === 'https:' ? 'https://' : 'http://';
      normalized = `${proto}${normalized}`;
    }
    try {
      const parsed = new URL(normalized);
      if (!parsed.port) {
        parsed.port = '7000';
      }
      return parsed.origin;
    } catch {
      return '';
    }
  }

  async function resolveInitialBoardUrl() {
    const params = new URLSearchParams(window.location.search);
    const paramUrl = normalizeBoardUrl(params.get('board'));
    if (paramUrl) return paramUrl;

    const savedUrl = normalizeBoardUrl(localStorage.getItem(STORAGE_BOARD_URL_KEY));
    if (savedUrl) return savedUrl;

    const host = window.location.hostname;
    const isLocalHost = host === 'localhost' || host === '127.0.0.1' || host === '::1';
    if (!isLocalHost || window.location.port === '7000') {
      return window.location.origin;
    }

    try {
      const resp = await fetch('/local-config.json', { cache: 'no-store' });
      if (resp.ok) {
        const data = await resp.json();
        const discovered = Array.isArray(data.discoveredBoards) ? data.discoveredBoards : [];
        if (discovered.length > 0 && discovered[0].url) {
          log(`Discovered board via ${discovered[0].source}: ${discovered[0].url}`, 'ok');
          return normalizeBoardUrl(discovered[0].url);
        }
      }
    } catch {
      // Running directly from board WebUI or offline static server without /local-config.json
    }

    return '';
  }

  async function checkBoardHealth(url) {
    try {
      const resp = await fetch(`${url}/api/health`, { mode: 'cors', cache: 'no-store' });
      if (!resp.ok) return;
      const data = await resp.json();
      if (data?.model) {
        updateModelMetadata(data.model);
      }
    } catch (err) {
      log(`Health check failed for ${url}: ${err.message}`, 'warn');
    }
  }

  function updateModelMetadata(model) {
    const name = model?.name || 'ObjectDetection';
    const w = model?.image_input_width > 0 ? model.image_input_width : '?';
    const h = model?.image_input_height > 0 ? model.image_input_height : '?';
    const labels = model?.label_count ? `${model.label_count} classes` : 'model ready';
    dom.modelMeta.textContent = `${name} (${w}x${h}, ${labels})`;
  }

  function connectToBoard(rawUrl) {
    const normalized = normalizeBoardUrl(rawUrl);
    if (!normalized) {
      log('Enter a valid Arduino UNO Q URL (e.g., http://<board-name>.local:7000).', 'warn');
      setConnectionStatus('disconnected', 'No Board URL');
      return;
    }

    if (state.socket) {
      state.socket.removeAllListeners();
      state.socket.disconnect();
      state.socket = null;
    }

    state.boardUrl = normalized;
    dom.boardUrlInput.value = normalized;
    localStorage.setItem(STORAGE_BOARD_URL_KEY, normalized);

    setConnectionStatus('connecting', 'Connecting...');
    log(`Connecting to Arduino UNO Q at ${normalized}...`);

    if (typeof io !== 'function') {
      log('Socket.IO client library missing.', 'error');
      setConnectionStatus('disconnected', 'Client Error');
      return;
    }

    const socket = io(normalized, {
      transports: ['websocket', 'polling'],
      reconnection: true,
      reconnectionAttempts: Infinity,
      reconnectionDelay: 800,
      reconnectionDelayMax: 5000,
      timeout: 6000,
    });

    socket.on('connect', () => {
      state.connected = true;
      state.inFlight = false;
      setConnectionStatus('connected', 'Connected');
      log(`WebSocket connected to UNO Q (${socket.io.engine.transport.name}).`, 'ok');
      checkBoardHealth(normalized);
    });

    socket.on('board_info', data => {
      if (data?.model) {
        updateModelMetadata(data.model);
        log(`Board ready: ${data.model.name} (${data.model.label_count} classes).`, 'ok');
      }
    });

    socket.on('detection_result', handleDetectionResult);

    socket.on('detection_error', data => {
      state.inFlight = false;
      const errMsg = data?.error || 'Unknown inference error';
      log(`Inference error (frame ${data?.frame_id ?? '?'}): ${errMsg}`, 'error');
      dom.inferenceStatePill.textContent = 'Error';
      dom.inferenceStatePill.classList.remove('is-live');
    });

    socket.on('disconnect', reason => {
      state.connected = false;
      state.inFlight = false;
      setConnectionStatus('disconnected', 'Disconnected');
      dom.inferenceStatePill.textContent = state.streaming ? 'Waiting Board' : 'Idle';
      dom.inferenceStatePill.classList.remove('is-live');
      log(`Disconnected from UNO Q (${reason}). Reconnecting automatically...`, 'warn');
    });

    socket.on('connect_error', err => {
      state.connected = false;
      setConnectionStatus('connecting', 'Reconnecting...');
      log(`Connection failed (${normalized}): ${err.message}`, 'warn');
    });

    state.socket = socket;
  }

  function validateSecureContext() {
    if (!window.isSecureContext || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      dom.contextAlert.hidden = false;
      dom.contextAlertMessage.textContent =
        `Opened from "${window.location.origin}" which is not a browser Secure Context. ` +
        'MacBook camera access requires http://localhost:8088 (run ./start_dashboard.sh) or HTTPS.';
      dom.toggleCameraBtn.disabled = true;
      log('Camera API unavailable: insecure browser context detected.', 'error');
      return false;
    }
    dom.contextAlert.hidden = true;
    dom.toggleCameraBtn.disabled = false;
    return true;
  }

  async function refreshCameraList() {
    if (!navigator.mediaDevices?.enumerateDevices) return;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      const videoInputs = devices.filter(d => d.kind === 'videoinput');
      const current = state.selectedDeviceId || dom.cameraSelect.value;

      dom.cameraSelect.innerHTML = '';
      if (videoInputs.length === 0) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = 'No camera detected';
        dom.cameraSelect.appendChild(opt);
        return;
      }

      videoInputs.forEach((dev, index) => {
        const opt = document.createElement('option');
        opt.value = dev.deviceId;
        opt.textContent = dev.label || `Camera ${index + 1}`;
        dom.cameraSelect.appendChild(opt);
      });

      const hasMatch = videoInputs.some(d => d.deviceId === current);
      if (hasMatch) {
        dom.cameraSelect.value = current;
      } else {
        const macCam = videoInputs.find(d => /facetime|macbook|built-in/i.test(d.label));
        dom.cameraSelect.value = (macCam || videoInputs[0]).deviceId;
      }
      state.selectedDeviceId = dom.cameraSelect.value;
    } catch (err) {
      log(`Unable to enumerate cameras: ${err.message}`, 'warn');
    }
  }

  function getSelectedResolution() {
    const [w, h] = dom.resolutionSelect.value.split('x').map(Number);
    return { width: w || 416, height: h || 312 };
  }

  async function startCamera() {
    if (!validateSecureContext()) return;

    stopCamera(false);
    const { width, height } = getSelectedResolution();
    const deviceId = dom.cameraSelect.value;

    const constraints = {
      audio: false,
      video: {
        width: { ideal: width },
        height: { ideal: height },
        ...(deviceId ? { deviceId: { exact: deviceId } } : { facingMode: 'user' }),
      },
    };

    try {
      log(`Requesting camera (${width}x${height})...`);
      const stream = await navigator.mediaDevices.getUserMedia(constraints);
      state.mediaStream = stream;
      state.streaming = true;
      dom.cameraVideo.srcObject = stream;
      await dom.cameraVideo.play();

      const track = stream.getVideoTracks()[0];
      const settings = track.getSettings ? track.getSettings() : {};
      if (settings.deviceId) {
        state.selectedDeviceId = settings.deviceId;
      }
      await refreshCameraList();

      const actualW = settings.width || dom.cameraVideo.videoWidth || width;
      const actualH = settings.height || dom.cameraVideo.videoHeight || height;
      dom.cameraMeta.textContent = `${track.label || 'Camera'} (${actualW}x${actualH})`;
      dom.cameraMeta.classList.add('is-live');

      dom.previewPlaceholder.classList.add('is-hidden');
      dom.annotatedPlaceholder.classList.add('is-hidden');
      dom.toggleCameraBtn.textContent = 'Stop Camera';
      dom.toggleCameraBtn.classList.add('is-stop');

      dom.inferenceStatePill.textContent = state.connected ? 'Streaming' : 'Waiting Board';
      dom.inferenceStatePill.classList.toggle('is-live', state.connected);

      log(`Camera started: ${track.label || 'Default'} @ ${actualW}x${actualH}`, 'ok');
      scheduleFrameLoop();
    } catch (err) {
      state.streaming = false;
      let reason = err.message;
      if (err.name === 'NotAllowedError') {
        reason = 'Camera permission denied by user or macOS Privacy settings.';
      } else if (err.name === 'NotFoundError') {
        reason = 'No built-in or connected camera found.';
      } else if (err.name === 'NotReadableError') {
        reason = 'Camera is currently in use by another application.';
      }
      log(`Camera start failed: ${reason}`, 'error');
    }
  }

  function clearPendingBitmaps() {
    for (const entry of state.pendingFrames.values()) {
      if (entry.bitmap && typeof entry.bitmap.close === 'function') {
        entry.bitmap.close();
      }
    }
    state.pendingFrames.clear();
  }

  function stopCamera(resetReadouts = true) {
    state.streaming = false;
    state.inFlight = false;

    if (state.rafId !== null) {
      cancelAnimationFrame(state.rafId);
      state.rafId = null;
    }

    if (state.mediaStream) {
      state.mediaStream.getTracks().forEach(track => track.stop());
      state.mediaStream = null;
    }

    dom.cameraVideo.srcObject = null;
    clearPendingBitmaps();

    dom.toggleCameraBtn.textContent = 'Start Camera';
    dom.toggleCameraBtn.classList.remove('is-stop');
    dom.cameraMeta.textContent = 'Camera off';
    dom.cameraMeta.classList.remove('is-live');
    dom.previewPlaceholder.classList.remove('is-hidden');
    dom.inferenceStatePill.textContent = 'Idle';
    dom.inferenceStatePill.classList.remove('is-live');

    if (resetReadouts) {
      state.completionTimes = [];
      dom.metricFps.textContent = '0.0';
      dom.metricLatency.textContent = '-- ms';
      dom.metricRtt.textContent = '-- ms';
      dom.metricCount.textContent = '0';
      dom.stageHud.textContent = '0 FPS · -- ms · 0 obj';
      dom.annotatedPlaceholder.classList.remove('is-hidden');
      renderDetectionsList([]);
    }
  }

  function scheduleFrameLoop() {
    if (!state.streaming) return;
    state.rafId = requestAnimationFrame(tickFrameLoop);
  }

  function tickFrameLoop(now) {
    if (!state.streaming) return;

    const targetFps = Math.max(1, Number(dom.fpsSlider.value) || 10);
    const minInterval = 1000 / targetFps;

    if (state.inFlight && now - state.inFlightSince > MAX_IN_FLIGHT_TIMEOUT_MS) {
      state.inFlight = false;
      state.droppedClientFrames += 1;
      log(`Inference timeout (> ${MAX_IN_FLIGHT_TIMEOUT_MS}ms); resetting backpressure gate.`, 'warn');
    }

    if (
      state.connected &&
      state.socket &&
      !state.inFlight &&
      now - state.lastSentAt >= minInterval &&
      dom.cameraVideo.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
      dom.cameraVideo.videoWidth > 0
    ) {
      captureAndSendFrame(now);
    }

    scheduleFrameLoop();
  }

  function captureAndSendFrame(now) {
    const target = getSelectedResolution();
    const srcW = dom.cameraVideo.videoWidth;
    const srcH = dom.cameraVideo.videoHeight;
    const scale = Math.min(target.width / srcW, target.height / srcH, 1);
    const outW = Math.max(16, Math.round(srcW * scale));
    const outH = Math.max(16, Math.round(srcH * scale));

    if (captureCanvas.width !== outW || captureCanvas.height !== outH) {
      captureCanvas.width = outW;
      captureCanvas.height = outH;
    }

    captureCtx.drawImage(dom.cameraVideo, 0, 0, outW, outH);

    state.inFlight = true;
    state.inFlightSince = now;
    state.lastSentAt = now;

    const quality = Number(dom.qualitySelect.value) || 0.72;
    const frameId = ++state.frameCounter;
    const confidence = Number(dom.confidenceSlider.value) || 0.5;

    captureCanvas.toBlob(
      async blob => {
        if (!blob || !state.streaming || !state.connected || !state.socket) {
          state.inFlight = false;
          return;
        }
        try {
          const [buffer, bitmap] = await Promise.all([
            blob.arrayBuffer(),
            createImageBitmap(blob),
          ]);

          if (!state.streaming || !state.connected) {
            bitmap.close();
            state.inFlight = false;
            return;
          }

          // Cap stored pending bitmaps to prevent memory growth.
          if (state.pendingFrames.size >= 4) {
            const oldestKey = state.pendingFrames.keys().next().value;
            const oldest = state.pendingFrames.get(oldestKey);
            if (oldest?.bitmap) oldest.bitmap.close();
            state.pendingFrames.delete(oldestKey);
          }

          state.pendingFrames.set(frameId, {
            bitmap,
            width: outW,
            height: outH,
            sentAt: performance.now(),
          });

          state.socket.emit('detect_frame', {
            frame_id: frameId,
            image: new Uint8Array(buffer),
            image_type: 'jpg',
            confidence,
            width: outW,
            height: outH,
            client_ts: Date.now(),
          });
        } catch (err) {
          state.inFlight = false;
          log(`Frame encode error: ${err.message}`, 'warn');
        }
      },
      'image/jpeg',
      quality
    );
  }

  function handleDetectionResult(data) {
    state.inFlight = false;
    if (!state.streaming) return;

    const frameId = data?.frame_id;
    const detections = Array.isArray(data?.detections) ? data.detections : [];
    const entry = state.pendingFrames.get(frameId);

    // Discard older pending bitmaps cleanly.
    for (const [key, item] of state.pendingFrames.entries()) {
      if (key <= frameId) {
        if (key !== frameId && item.bitmap) {
          item.bitmap.close();
        }
        state.pendingFrames.delete(key);
      }
    }

    if (entry?.bitmap) {
      renderAnnotatedFrame(entry.bitmap, entry.width, entry.height, detections);
      const rttMs = performance.now() - entry.sentAt;
      dom.metricRtt.textContent = `${Math.round(rttMs)} ms`;
      entry.bitmap.close();
    }

    const now = performance.now();
    state.completionTimes.push(now);
    while (state.completionTimes.length > 0 && now - state.completionTimes[0] > FPS_WINDOW_MS) {
      state.completionTimes.shift();
    }

    let fps = 0;
    if (state.completionTimes.length >= 2) {
      const elapsed = state.completionTimes[state.completionTimes.length - 1] - state.completionTimes[0];
      if (elapsed > 0) {
        fps = ((state.completionTimes.length - 1) * 1000) / elapsed;
      }
    } else if (state.completionTimes.length === 1) {
      fps = 1;
    }

    const inferMs = typeof data?.inference_ms === 'number' ? data.inference_ms : null;
    dom.metricFps.textContent = fps.toFixed(1);
    dom.metricLatency.textContent = inferMs !== null ? `${Math.round(inferMs)} ms` : '-- ms';
    dom.metricCount.textContent = String(detections.length);
    dom.stageHud.textContent = `${fps.toFixed(1)} FPS · ${inferMs !== null ? Math.round(inferMs) : '--'} ms · ${detections.length} obj`;

    dom.inferenceStatePill.textContent = 'UNO Q Live';
    dom.inferenceStatePill.classList.add('is-live');
    dom.annotatedPlaceholder.classList.add('is-hidden');

    renderDetectionsList(detections);
  }

  function renderAnnotatedFrame(bitmap, width, height, detections) {
    if (dom.annotatedCanvas.width !== width || dom.annotatedCanvas.height !== height) {
      dom.annotatedCanvas.width = width;
      dom.annotatedCanvas.height = height;
    }

    annotatedCtx.drawImage(bitmap, 0, 0, width, height);

    const lineW = Math.max(2, Math.round(Math.max(width, height) / 210));
    const fontSize = Math.max(11, Math.round(Math.max(width, height) / 34));
    annotatedCtx.font = `600 ${fontSize}px "Roboto Mono", monospace`;
    annotatedCtx.textBaseline = 'top';

    for (const det of detections) {
      const box = det.bounding_box_xyxy;
      if (!Array.isArray(box) || box.length !== 4) continue;

      const x1 = Math.max(0, box[0]);
      const y1 = Math.max(0, box[1]);
      const x2 = Math.min(width, box[2]);
      const y2 = Math.min(height, box[3]);
      const bw = Math.max(1, x2 - x1);
      const bh = Math.max(1, y2 - y1);

      const label = String(det.class_name || 'object');
      const conf = Number(det.confidence || 0);
      const color = colorForLabel(label);

      annotatedCtx.strokeStyle = color;
      annotatedCtx.lineWidth = lineW;
      annotatedCtx.strokeRect(x1, y1, bw, bh);

      const text = `${label} ${conf.toFixed(1)}%`;
      const metrics = annotatedCtx.measureText(text);
      const padX = 6;
      const padY = 3;
      const pillW = metrics.width + padX * 2;
      const pillH = fontSize + padY * 2;
      const labelY = y1 - pillH >= 0 ? y1 - pillH : y1;

      annotatedCtx.fillStyle = 'rgba(11, 16, 20, 0.84)';
      annotatedCtx.fillRect(x1, labelY, pillW, pillH);
      annotatedCtx.fillStyle = color;
      annotatedCtx.fillRect(x1, labelY, 3, pillH);
      annotatedCtx.fillStyle = '#e7eef2';
      annotatedCtx.fillText(text, x1 + padX + 1, labelY + padY);
    }
  }

  function renderDetectionsList(detections) {
    dom.detectionSummary.textContent = `${detections.length} active`;
    dom.detectionsList.innerHTML = '';

    if (detections.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'detections-empty';
      empty.textContent = state.streaming ? 'No objects above threshold.' : 'No detections yet.';
      dom.detectionsList.appendChild(empty);
      return;
    }

    const sorted = [...detections].sort((a, b) => Number(b.confidence) - Number(a.confidence));
    for (const det of sorted) {
      const label = String(det.class_name || 'object');
      const conf = Number(det.confidence || 0);
      const color = colorForLabel(label);

      const li = document.createElement('li');
      li.className = 'detection-item';

      const left = document.createElement('div');
      left.className = 'detection-left';

      const swatch = document.createElement('span');
      swatch.className = 'detection-swatch';
      swatch.style.backgroundColor = color;

      const name = document.createElement('span');
      name.className = 'detection-name';
      name.textContent = label;

      const score = document.createElement('span');
      score.className = 'detection-score';
      score.textContent = `${conf.toFixed(1)}%`;

      left.appendChild(swatch);
      left.appendChild(name);
      li.appendChild(left);
      li.appendChild(score);
      dom.detectionsList.appendChild(li);
    }
  }

  function syncConfidence(val) {
    const clamped = Math.max(0.05, Math.min(0.95, Number(val) || 0.5));
    const fixed = clamped.toFixed(2);
    dom.confidenceSlider.value = fixed;
    dom.confidenceInput.value = fixed;
  }

  function bindEvents() {
    dom.boardForm.addEventListener('submit', e => {
      e.preventDefault();
      connectToBoard(dom.boardUrlInput.value);
    });

    dom.toggleCameraBtn.addEventListener('click', () => {
      if (state.streaming) {
        stopCamera(true);
        log('Camera stopped by user.');
      } else {
        startCamera();
      }
    });

    dom.cameraSelect.addEventListener('change', () => {
      state.selectedDeviceId = dom.cameraSelect.value;
      if (state.streaming) {
        startCamera();
      }
    });

    dom.resolutionSelect.addEventListener('change', () => {
      if (state.streaming) {
        startCamera();
      }
    });

    dom.fpsSlider.addEventListener('input', () => {
      dom.fpsValue.textContent = `${dom.fpsSlider.value} FPS`;
    });

    dom.confidenceSlider.addEventListener('input', () => syncConfidence(dom.confidenceSlider.value));
    dom.confidenceInput.addEventListener('change', () => syncConfidence(dom.confidenceInput.value));
    dom.confidenceResetBtn.addEventListener('click', () => syncConfidence(0.5));

    dom.fullscreenBtn.addEventListener('click', async () => {
      try {
        if (!document.fullscreenElement) {
          await dom.annotatedPanel.requestFullscreen();
        } else {
          await document.exitFullscreen();
        }
      } catch (err) {
        log(`Fullscreen toggle failed: ${err.message}`, 'warn');
      }
    });

    dom.toggleConsoleBtn.addEventListener('click', () => {
      const collapsed = dom.consoleBody.classList.toggle('is-collapsed');
      dom.toggleConsoleBtn.setAttribute('aria-expanded', String(!collapsed));
    });

    dom.clearConsoleBtn.addEventListener('click', () => {
      dom.consoleOutput.innerHTML = '';
      state.logLines = 0;
      dom.consoleCount.textContent = '0 events';
    });

    if (navigator.mediaDevices?.addEventListener) {
      navigator.mediaDevices.addEventListener('devicechange', refreshCameraList);
    }

    window.addEventListener('beforeunload', () => {
      stopCamera(false);
      if (state.socket) state.socket.disconnect();
    });
  }

  async function init() {
    bindEvents();
    validateSecureContext();
    await refreshCameraList();

    const initialUrl = await resolveInitialBoardUrl();
    if (initialUrl) {
      connectToBoard(initialUrl);
    } else {
      log('Enter your UNO Q board URL above (e.g. http://<board-name>.local:7000) and click Connect.', 'warn');
    }
  }

  init();
})();
