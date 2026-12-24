import { BarcodeDetector as ZXingBarcodeDetector, prepareZXingModule } from "./vendor/ponyfill.js";

// ---------------------------------------------------------------------------
// Backend URL resolution
// ---------------------------------------------------------------------------
function resolveBackendBase() {
  const params = new URLSearchParams(window.location.search);
  const override = params.get("backend");
  if (override && /^https?:\/\//i.test(override)) {
    return override.replace(/\/+$/, "");
  }
  const configured = (window.APP_CONFIG && window.APP_CONFIG.PRODUCTION_BACKEND_URL || "").trim();
  const isLocal = ["localhost", "127.0.0.1"].includes(window.location.hostname)
    || /^192\.168\.|^10\.|^172\.(1[6-9]|2\d|3[01])\./.test(window.location.hostname);
  if (configured && !isLocal) {
    return configured.replace(/\/+$/, "");
  }
  return window.location.origin.replace(/\/+$/, "");
}

const BACKEND_BASE = resolveBackendBase();
const WS_BASE = BACKEND_BASE.replace(/^http/i, "ws");

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
const $ = (id) => document.getElementById(id);

let toastTimer = null;
function showToast(msg, durationMs = 2600) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), durationMs);
}

function isSafeHttpUrl(text) {
  if (typeof text !== "string") return false;
  try {
    const parsed = new URL(text.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    // Prevent redirect loop back to our own page
    if (parsed.origin === window.location.origin && parsed.pathname === window.location.pathname) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

function formatAge(tsSeconds) {
  if (!tsSeconds) return "暂无";
  const diff = Math.max(0, Math.floor(Date.now() / 1000 - tsSeconds));
  if (diff < 2) return "刚刚";
  if (diff < 60) return `${diff} 秒前`;
  const mins = Math.floor(diff / 60);
  if (mins < 60) return `${mins} 分钟前`;
  return `${Math.floor(mins / 60)} 小时前`;
}

async function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below
    }
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.focus();
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  document.body.removeChild(ta);
  return ok;
}

function getRoomShareUrl(roomId) {
  const url = new URL(window.location.href);
  url.search = "";
  url.hash = "";
  url.searchParams.set("room", roomId);
  const override = new URLSearchParams(window.location.search).get("backend");
  if (override) {
    url.searchParams.set("backend", override);
  }
  return url.toString();
}

function saveHostToken(roomId, token) {
  try {
    localStorage.setItem(`qr_relay_host_${roomId}`, token);
  } catch {
    // Ignore storage errors
  }
}

function loadHostToken(roomId) {
  try {
    return localStorage.getItem(`qr_relay_host_${roomId}`);
  } catch {
    return null;
  }
}

function clearHostToken(roomId) {
  try {
    localStorage.removeItem(`qr_relay_host_${roomId}`);
  } catch {
    // Ignore
  }
}

// ---------------------------------------------------------------------------
// App State
// ---------------------------------------------------------------------------
const state = {
  view: "home", // "home" | "host" | "viewer"
  roomId: null,
  role: null, // "host" | "viewer"
  hostToken: null,
  ws: null,
  reconnectTimer: null,
  reconnectAttempts: 0,
  heartbeatTimer: null,
  intentionalClose: false,

  seq: 0,
  latestPayload: null,
  latestTs: null,
  viewerCount: 0,
  hostOnline: false,

  // Viewer-specific
  autoJumpArmed: false,
  armedSeq: 0,
  showLiveQr: false,

  // Scanner-specific
  scanning: false,
  stream: null,
  videoTrack: null,
  detector: null,
  detectorEngine: null,
  detectorPromise: null,
  scanTimer: null,
  scanBusy: false,
  lastSentPayload: null,
  wakeLock: null,
  zoomMode: "digital",
  digitalZoom: 1,
};

// ---------------------------------------------------------------------------
// View switching
// ---------------------------------------------------------------------------
function setView(name) {
  state.view = name;
  $("view-home").classList.toggle("hidden", name !== "home");
  $("view-host").classList.toggle("hidden", name !== "host");
  $("view-viewer").classList.toggle("hidden", name !== "viewer");
}

function setConnDot(elId, status) {
  const dot = $(elId);
  dot.classList.remove("dot-ok", "dot-warn", "dot-err");
  dot.classList.add(status === "ok" ? "dot-ok" : status === "err" ? "dot-err" : "dot-warn");
}

// ---------------------------------------------------------------------------
// WebSocket Management
// ---------------------------------------------------------------------------
function disconnectWs() {
  state.intentionalClose = true;
  clearTimeout(state.reconnectTimer);
  clearInterval(state.heartbeatTimer);
  if (state.ws) {
    try {
      state.ws.close(1000, "client leave");
    } catch {
      // Ignore
    }
    state.ws = null;
  }
}

function connectWs() {
  if (!state.roomId || !state.role) return;
  clearTimeout(state.reconnectTimer);
  clearInterval(state.heartbeatTimer);
  state.intentionalClose = false;

  const qs = new URLSearchParams({ role: state.role });
  if (state.role === "host" && state.hostToken) {
    qs.set("token", state.hostToken);
  }
  const url = `${WS_BASE}/ws/${encodeURIComponent(state.roomId)}?${qs.toString()}`;
  const dotId = state.role === "host" ? "host-conn-dot" : "viewer-conn-dot";
  setConnDot(dotId, "warn");

  const ws = new WebSocket(url);
  state.ws = ws;

  ws.addEventListener("open", () => {
    state.reconnectAttempts = 0;
    setConnDot(dotId, "ok");
    state.heartbeatTimer = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: "ping" }));
      }
    }, 25000);
  });

  ws.addEventListener("message", (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }
    handleServerMessage(msg);
  });

  ws.addEventListener("close", (event) => {
    clearInterval(state.heartbeatTimer);
    if (state.ws === ws) {
      state.ws = null;
    }
    if (state.intentionalClose) return;

    if (event.code === 4004) {
      showToast("房间不存在或已过期");
      leaveRoom();
      return;
    }
    if (event.code === 4003) {
      showToast("房主凭证已失效");
      clearHostToken(state.roomId);
      leaveRoom();
      return;
    }
    if (event.code === 4001) {
      showToast("该房间已在其他页面以房主身份打开");
      stopScanner();
      return;
    }

    setConnDot(dotId, "err");
    const delay = Math.min(10000, 800 * Math.pow(1.6, state.reconnectAttempts));
    state.reconnectAttempts += 1;
    state.reconnectTimer = setTimeout(connectWs, delay);
  });

  ws.addEventListener("error", () => {
    setConnDot(dotId, "err");
  });
}

function handleServerMessage(msg) {
  switch (msg.type) {
    case "room_state": {
      state.viewerCount = msg.viewer_count || 0;
      state.hostOnline = Boolean(msg.host_online);
      state.seq = msg.seq || 0;
      state.latestPayload = msg.latest_payload || null;
      state.latestTs = msg.latest_ts || null;
      if (state.role === "host") {
        state.lastSentPayload = state.latestPayload;
        renderHostState();
      } else {
        renderViewerState(false);
      }
      break;
    }
    case "stats": {
      state.viewerCount = msg.viewer_count || 0;
      state.hostOnline = Boolean(msg.host_online);
      if (state.role === "host") {
        $("host-viewer-count").textContent = `在线 ${state.viewerCount} 人`;
      } else {
        $("viewer-host-status").textContent = state.hostOnline ? "扫描端在线" : "扫描端暂离";
      }
      break;
    }
    case "qr_update": {
      state.seq = msg.seq;
      state.latestPayload = msg.payload;
      state.latestTs = msg.ts;
      if (state.role === "host") {
        state.lastSentPayload = msg.payload;
        renderHostState();
      } else {
        onViewerQrUpdate(msg);
      }
      break;
    }
    case "push_ack": {
      if (!msg.deduped) {
        if (navigator.vibrate) {
          try { navigator.vibrate(35); } catch { /* ignore */ }
        }
      }
      break;
    }
    case "error": {
      if (msg.message) showToast(msg.message);
      break;
    }
    default:
      break;
  }
}

// ---------------------------------------------------------------------------
// Host Flow
// ---------------------------------------------------------------------------
function enterHostRoom(roomId, hostToken) {
  state.roomId = roomId;
  state.role = "host";
  state.hostToken = hostToken;
  state.seq = 0;
  state.latestPayload = null;
  state.latestTs = null;
  state.lastSentPayload = null;
  saveHostToken(roomId, hostToken);

  // Put ?room=XXXXXX into address bar so WeChat top-right "..." forwards the room URL!
  const shareUrl = getRoomShareUrl(roomId);
  window.history.replaceState(null, "", shareUrl);

  $("host-room-code").textContent = roomId;
  setView("host");
  renderHostState();
  connectWs();
  // Preload QR scanner engine in background while user shares the room link
  ensureDetector().catch(() => {});
}

function renderHostState() {
  $("host-viewer-count").textContent = `在线 ${state.viewerCount} 人`;
  if (state.latestPayload) {
    $("host-push-meta").textContent = `第 ${state.seq} 次 · ${formatAge(state.latestTs)}`;
    $("host-latest-preview").textContent = state.latestPayload;
    $("btn-resend-latest").disabled = false;
  } else {
    $("host-push-meta").textContent = "尚未扫码";
    $("host-latest-preview").textContent = "等待识别二维码...";
    $("btn-resend-latest").disabled = true;
  }
}

function pushPayload(payload, force = false) {
  const clean = (payload || "").trim();
  if (!clean) return;
  if (!force && clean === state.lastSentPayload) return;
  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
    showToast("连接尚未就绪，正在重连...");
    return;
  }
  state.lastSentPayload = clean;
  state.ws.send(JSON.stringify({ type: "push", payload: clean, force }));
}

// ---------------------------------------------------------------------------
// Scanner (Native BarcodeDetector -> zxing-wasm ponyfill, ROI crop, zoom)
// ---------------------------------------------------------------------------
function updateEngineProgress({ visible, label, pct, isError = false }) {
  const wrap = $("engine-progress-wrap");
  if (!wrap) return;
  wrap.classList.toggle("hidden", !visible);
  wrap.classList.toggle("error", Boolean(isError));
  if (label !== undefined) $("engine-progress-label").textContent = label;
  if (pct !== undefined) {
    const clamped = Math.max(0, Math.min(100, Math.round(pct)));
    $("engine-progress-pct").textContent = `${clamped}%`;
    $("engine-progress-bar").style.width = `${clamped}%`;
  }
  if (state.scanning && label) {
    $("scanner-engine-tag").textContent = pct !== undefined && pct < 100 ? `${label} ${Math.round(pct)}%` : label;
  }
}

async function fetchWasmWithProgress(url, onProgress) {
  const resp = await fetch(url);
  if (!resp.ok) {
    throw new Error(`加载扫码引擎失败 (${resp.status})`);
  }
  const RAW_WASM_BYTES = 958792;
  const contentEncoding = resp.headers.get("content-encoding");
  const headerLen = Number(resp.headers.get("content-length") || 0);
  // reader.read() returns decompressed bytes, while Content-Length may reflect gzip/br transfer size
  const totalBytes = !contentEncoding && headerLen >= RAW_WASM_BYTES ? headerLen : RAW_WASM_BYTES;

  if (!resp.body || typeof resp.body.getReader !== "function") {
    onProgress(50);
    const buf = await resp.arrayBuffer();
    onProgress(100);
    return buf;
  }

  const reader = resp.body.getReader();
  const chunks = [];
  let loaded = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    loaded += value.byteLength;
    const pct = Math.min(96, (loaded / Math.max(totalBytes, loaded)) * 96);
    onProgress(pct, loaded, totalBytes);
  }
  const merged = new Uint8Array(loaded);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  onProgress(98, loaded, loaded);
  return merged.buffer;
}

async function ensureDetector() {
  if (state.detector) return state.detector;
  if (state.detectorPromise) return state.detectorPromise;

  state.detectorPromise = (async () => {
    if ("BarcodeDetector" in window) {
      try {
        const formats = await window.BarcodeDetector.getSupportedFormats();
        if (Array.isArray(formats) && formats.includes("qr_code")) {
          state.detector = new window.BarcodeDetector({ formats: ["qr_code"] });
          state.detectorEngine = "原生引擎";
          updateEngineProgress({ visible: false });
          return state.detector;
        }
      } catch {
        // Fall through to zxing-wasm
      }
    }

    updateEngineProgress({ visible: true, label: "正在下载扫码引擎...", pct: 2 });
    const wasmUrl = new URL("./vendor/zxing_reader.wasm", import.meta.url).href;
    const wasmBinary = await fetchWasmWithProgress(wasmUrl, (pct, loaded, total) => {
      const kbText = loaded ? ` (${Math.round(loaded / 1024)}/${Math.round(Math.max(total, loaded) / 1024)} KB)` : "";
      updateEngineProgress({ visible: true, label: `正在下载扫码引擎${kbText}`, pct });
    });

    updateEngineProgress({ visible: true, label: "正在初始化扫码引擎...", pct: 99 });
    await prepareZXingModule({
      overrides: { wasmBinary },
      fireImmediately: true,
    });
    state.detector = new ZXingBarcodeDetector({ formats: ["qr_code"] });
    state.detectorEngine = "WASM 引擎";
    updateEngineProgress({ visible: true, label: "扫码引擎已就绪", pct: 100 });
    setTimeout(() => {
      if (state.detector) {
        updateEngineProgress({ visible: false });
      }
    }, 1200);
    return state.detector;
  })().catch((err) => {
    state.detectorPromise = null;
    updateEngineProgress({
      visible: true,
      label: `扫码引擎加载失败：${err && err.message ? err.message : "请刷新重试"}`,
      pct: 0,
      isError: true,
    });
    throw err;
  });

  return state.detectorPromise;
}

async function acquireWakeLock() {
  if (!("wakeLock" in navigator)) return;
  try {
    state.wakeLock = await navigator.wakeLock.request("screen");
  } catch {
    state.wakeLock = null;
  }
}

function releaseWakeLock() {
  if (state.wakeLock) {
    try { state.wakeLock.release(); } catch { /* ignore */ }
    state.wakeLock = null;
  }
}

const roiCanvas = document.createElement("canvas");
const roiCtx = roiCanvas.getContext("2d", { willReadFrequently: true });

async function startScanner() {
  if (state.scanning) return;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showToast("当前浏览器不支持摄像头，请确认通过 HTTPS 打开");
    return;
  }

  $("scanner-idle").classList.add("hidden");
  $("scanner-active").classList.remove("hidden");
  $("scanner-engine-tag").textContent = state.detector ? `${state.detectorEngine} · 就绪` : "加载扫码引擎中...";

  try {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: { ideal: "environment" },
        width: { ideal: 3840 },
        height: { ideal: 2160 },
      },
    });

    state.stream = stream;
    const video = $("scanner-video");
    video.srcObject = stream;
    await video.play();

    const [track] = stream.getVideoTracks();
    state.videoTrack = track || null;
    setupCameraCapabilities(track);

    state.scanning = true;
    acquireWakeLock();

    await ensureDetector();
    if (!state.scanning) return;
    $("scanner-engine-tag").textContent = `${state.detectorEngine} · 扫码中`;
    scheduleNextScan();
  } catch (err) {
    stopScanner();
    if (err && (err.name === "NotAllowedError" || err.name === "PermissionDeniedError")) {
      showToast("未获得摄像头权限，请在浏览器设置中允许访问相机", 3500);
    } else {
      showToast(`无法打开摄像头：${err && err.message ? err.message : "未知错误"}`, 3500);
    }
  }
}

function applyDigitalZoom(val) {
  state.digitalZoom = val;
  const video = $("scanner-video");
  if (video) {
    video.style.transform = val > 1 ? `scale(${val})` : "";
  }
}

function setupCameraCapabilities(track) {
  const zoomWrap = $("zoom-control-wrap");
  const slider = $("zoom-slider");
  const valueEl = $("zoom-value");

  let caps = null;
  if (track && typeof track.getCapabilities === "function") {
    try {
      caps = track.getCapabilities();
    } catch {
      caps = null;
    }
  }

  if (caps && caps.zoom && caps.zoom.max > caps.zoom.min) {
    state.zoomMode = "hardware";
    applyDigitalZoom(1);
    slider.min = String(caps.zoom.min);
    slider.max = String(Math.min(caps.zoom.max, 6));
    slider.step = String(caps.zoom.step || 0.1);
    const initialZoom = Math.min(Math.max(1, caps.zoom.min), caps.zoom.max);
    slider.value = String(initialZoom);
    valueEl.textContent = `${Number(initialZoom).toFixed(1)}x`;
  } else {
    state.zoomMode = "digital";
    slider.min = "1";
    slider.max = "4";
    slider.step = "0.1";
    slider.value = "1";
    valueEl.textContent = "1.0x";
    applyDigitalZoom(1);
  }

  zoomWrap.classList.remove("hidden");
}

function scheduleNextScan() {
  if (!state.scanning) return;
  state.scanTimer = setTimeout(scanOneFrame, 240);
}

async function scanOneFrame() {
  if (!state.scanning || state.scanBusy) {
    scheduleNextScan();
    return;
  }
  const video = $("scanner-video");
  if (!video.videoWidth || !video.videoHeight || video.readyState < 2) {
    scheduleNextScan();
    return;
  }

  state.scanBusy = true;
  try {
    // Center ROI crop (68% of shorter dimension, narrowed by digitalZoom when hardware zoom is unavailable)
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    const zoomFactor = state.zoomMode === "digital" ? Math.max(1, state.digitalZoom) : 1;
    const baseSide = Math.min(vw, vh) * 0.68;
    const side = Math.max(80, Math.floor(baseSide / zoomFactor));
    const sx = Math.floor((vw - side) / 2);
    const sy = Math.floor((vh - side) / 2);
    const targetSize = Math.min(side, 1080);

    if (roiCanvas.width !== targetSize || roiCanvas.height !== targetSize) {
      roiCanvas.width = targetSize;
      roiCanvas.height = targetSize;
    }
    roiCtx.drawImage(video, sx, sy, side, side, 0, 0, targetSize, targetSize);

    const results = await state.detector.detect(roiCanvas);
    if (Array.isArray(results) && results.length > 0) {
      const value = (results[0].rawValue || "").trim();
      if (value && value !== state.lastSentPayload) {
        const box = $("scan-box");
        if (box) {
          box.classList.add("detected");
          setTimeout(() => box.classList.remove("detected"), 300);
        }
        pushPayload(value, false);
        showToast("已识别并推送新二维码", 1400);
      }
    }
  } catch {
    // Ignore transient frame decode errors
  } finally {
    state.scanBusy = false;
    scheduleNextScan();
  }
}

function stopScanner() {
  state.scanning = false;
  clearTimeout(state.scanTimer);
  state.scanTimer = null;
  state.scanBusy = false;
  releaseWakeLock();

  if (state.stream) {
    for (const track of state.stream.getTracks()) {
      try { track.stop(); } catch { /* ignore */ }
    }
    state.stream = null;
  }
  state.videoTrack = null;
  applyDigitalZoom(1);
  const video = $("scanner-video");
  if (video) video.srcObject = null;

  $("scanner-active").classList.add("hidden");
  $("scanner-idle").classList.remove("hidden");
}

// ---------------------------------------------------------------------------
// Viewer Flow
// ---------------------------------------------------------------------------
function enterViewerRoom(roomId) {
  state.roomId = roomId;
  state.role = "viewer";
  state.hostToken = null;
  state.seq = 0;
  state.latestPayload = null;
  state.latestTs = null;
  state.autoJumpArmed = false;
  state.armedSeq = 0;
  state.showLiveQr = false;

  const shareUrl = getRoomShareUrl(roomId);
  window.history.replaceState(null, "", shareUrl);

  $("viewer-room-code").textContent = roomId;
  $("auto-jump-idle").classList.remove("hidden");
  $("auto-jump-armed").classList.add("hidden");
  $("live-qr-panel").classList.add("hidden");
  $("btn-toggle-qr").textContent = "显示二维码";

  setView("viewer");
  renderViewerState(false);
  connectWs();
}

function onViewerQrUpdate(msg) {
  renderViewerState(true);

  if (state.autoJumpArmed && msg.seq > state.armedSeq) {
    if (isSafeHttpUrl(msg.payload)) {
      state.autoJumpArmed = false;
      showToast("已收到新链接，正在跳转...", 1500);
      // Use location.replace + <meta name="referrer" content="no-referrer"> to avoid leaking Referer or leaving history
      window.location.replace(msg.payload.trim());
      return;
    } else {
      state.autoJumpArmed = false;
      $("auto-jump-idle").classList.remove("hidden");
      $("auto-jump-armed").classList.add("hidden");
      if (!state.showLiveQr) {
        toggleLiveQr(true);
      }
      showToast("收到非网页内容，已为你切换至二维码展示", 3000);
    }
  }
}

function renderQrImage(text) {
  const img = $("live-qr-img");
  const empty = $("live-qr-empty");
  if (!text) {
    img.classList.add("hidden");
    empty.classList.remove("hidden");
    return;
  }
  try {
    const qr = window.qrcode(0, "M");
    qr.addData(text);
    qr.make();
    const dataUrl = qr.createDataURL(8, 12);
    img.src = dataUrl;
    img.classList.remove("hidden");
    empty.classList.add("hidden");
  } catch {
    img.classList.add("hidden");
    empty.textContent = "内容过长，无法生成二维码";
    empty.classList.remove("hidden");
  }
}

function renderViewerState(flashQr) {
  $("viewer-host-status").textContent = state.hostOnline ? "房主在线" : "房主暂离";

  if (state.latestPayload) {
    $("viewer-latest-age").textContent = `第 ${state.seq} 次 · ${formatAge(state.latestTs)}`;
    $("viewer-latest-preview").textContent = state.latestPayload;

    const openLink = $("link-open-latest");
    if (isSafeHttpUrl(state.latestPayload)) {
      openLink.href = state.latestPayload.trim();
      openLink.classList.remove("hidden");
    } else {
      openLink.classList.add("hidden");
    }
  } else {
    $("viewer-latest-age").textContent = "暂无";
    $("viewer-latest-preview").textContent = "等待扫描端开始扫码...";
    $("link-open-latest").classList.add("hidden");
  }

  if (state.showLiveQr) {
    renderQrImage(state.latestPayload);
    $("live-qr-age").textContent = state.latestTs ? `已更新 ${formatAge(state.latestTs)}` : "暂无数据";
    if (flashQr && state.latestPayload) {
      const frame = $("live-qr-frame");
      frame.classList.remove("flash");
      void frame.offsetWidth;
      frame.classList.add("flash");
    }
  }
}

function toggleLiveQr(forceOpen = null) {
  state.showLiveQr = forceOpen === null ? !state.showLiveQr : forceOpen;
  $("live-qr-panel").classList.toggle("hidden", !state.showLiveQr);
  $("btn-toggle-qr").textContent = state.showLiveQr ? "收起二维码" : "显示二维码";
  if (state.showLiveQr) {
    renderViewerState(false);
  }
}

// ---------------------------------------------------------------------------
// Leave room & periodic relative-time refresh
// ---------------------------------------------------------------------------
function leaveRoom() {
  stopScanner();
  disconnectWs();
  state.roomId = null;
  state.role = null;
  state.hostToken = null;
  state.autoJumpArmed = false;

  const cleanUrl = new URL(window.location.href);
  cleanUrl.searchParams.delete("room");
  window.history.replaceState(null, "", cleanUrl.toString());
  setView("home");
}

setInterval(() => {
  if (state.view === "host" && state.latestTs) {
    $("host-push-meta").textContent = `第 ${state.seq} 次 · ${formatAge(state.latestTs)}`;
  } else if (state.view === "viewer" && state.latestTs) {
    $("viewer-latest-age").textContent = `第 ${state.seq} 次 · ${formatAge(state.latestTs)}`;
    if (state.showLiveQr) {
      $("live-qr-age").textContent = `已更新 ${formatAge(state.latestTs)}`;
    }
  }
}, 1000);

// ---------------------------------------------------------------------------
// Event Bindings
// ---------------------------------------------------------------------------
$("btn-create-room").addEventListener("click", async () => {
  const btn = $("btn-create-room");
  btn.disabled = true;
  btn.textContent = "正在创建房间...";
  try {
    const resp = await fetch(`${BACKEND_BASE}/api/rooms`, { method: "POST" });
    if (!resp.ok) {
      const errData = await resp.json().catch(() => ({}));
      throw new Error(errData.detail || `创建失败 (${resp.status})`);
    }
    const data = await resp.json();
    enterHostRoom(data.room_id, data.host_token);
  } catch (err) {
    showToast(err.message || "无法连接服务器，请检查后端配置", 3200);
  } finally {
    btn.disabled = false;
    btn.textContent = "现场扫描";
  }
});

$("form-join-room").addEventListener("submit", async (e) => {
  e.preventDefault();
  const code = $("input-room-code").value.replace(/\D/g, "").slice(0, 6);
  $("input-room-code").value = code;
  if (code.length !== 6) {
    showToast("请输入 6 位数字房间码");
    return;
  }
  await joinRoomByCode(code);
});

async function joinRoomByCode(code) {
  try {
    const resp = await fetch(`${BACKEND_BASE}/api/rooms/${encodeURIComponent(code)}`);
    if (!resp.ok) {
      showToast("房间不存在或已过期");
      return;
    }
    const savedToken = loadHostToken(code);
    if (savedToken) {
      enterHostRoom(code, savedToken);
    } else {
      enterViewerRoom(code);
    }
  } catch {
    showToast("无法连接服务器，请稍后重试");
  }
}

$("btn-host-leave").addEventListener("click", leaveRoom);
$("btn-viewer-leave").addEventListener("click", leaveRoom);

$("host-room-pill").addEventListener("click", async () => {
  if (!state.roomId) return;
  const ok = await copyText(state.roomId);
  showToast(ok ? `已复制房间码 ${state.roomId}` : `房间码：${state.roomId}`);
});

$("btn-share-link").addEventListener("click", async () => {
  if (!state.roomId) return;
  const link = getRoomShareUrl(state.roomId);
  const ok = await copyText(link);
  if (ok) {
    showToast("链接已复制！发给微信好友，或点右上角 ··· 直接转发", 3200);
  } else {
    showToast("复制失败，请直接点微信右上角 ··· 转发本页", 3200);
  }
});

$("btn-start-scan").addEventListener("click", startScanner);
$("btn-stop-scan").addEventListener("click", stopScanner);

$("zoom-slider").addEventListener("input", async (e) => {
  const val = Number(e.target.value);
  $("zoom-value").textContent = `${val.toFixed(1)}x`;
  if (state.zoomMode === "hardware" && state.videoTrack && typeof state.videoTrack.applyConstraints === "function") {
    try {
      await state.videoTrack.applyConstraints({ advanced: [{ zoom: val }] });
    } catch {
      // Some devices reject rapid zoom updates
    }
  } else {
    applyDigitalZoom(val);
  }
});

$("btn-resend-latest").addEventListener("click", () => {
  if (!state.latestPayload) return;
  pushPayload(state.latestPayload, true);
  showToast("已重新推送当前码");
});

$("form-mock-push").addEventListener("submit", (e) => {
  e.preventDefault();
  const input = $("input-mock-url");
  const val = input.value.trim();
  if (!val) {
    showToast("请输入要测试的链接或文本");
    return;
  }
  pushPayload(val, true);
  input.value = "";
  showToast("已发送测试码");
});

$("btn-arm-jump").addEventListener("click", () => {
  state.autoJumpArmed = true;
  state.armedSeq = state.seq;
  $("auto-jump-idle").classList.add("hidden");
  $("auto-jump-armed").classList.remove("hidden");
  showToast("已开启，收到下一个新码将立即跳转");
});

$("btn-cancel-jump").addEventListener("click", () => {
  state.autoJumpArmed = false;
  $("auto-jump-armed").classList.add("hidden");
  $("auto-jump-idle").classList.remove("hidden");
});

$("btn-toggle-qr").addEventListener("click", () => toggleLiveQr());

document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "visible" && state.scanning) {
    acquireWakeLock();
  }
});

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------
(async function init() {
  const params = new URLSearchParams(window.location.search);
  const room = (params.get("room") || "").replace(/\D/g, "").slice(0, 6);
  if (room.length === 6) {
    await joinRoomByCode(room);
  } else {
    setView("home");
    if (BACKEND_BASE !== window.location.origin) {
      const hint = $("home-backend-hint");
      hint.textContent = `后端节点：${BACKEND_BASE}`;
      hint.classList.remove("hidden");
    }
  }
})();
