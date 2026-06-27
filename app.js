/* ============================================================================
   Oliver McInroy & Co. — Quality Inspection
   Client-side inspection app: form entries + checklist + photos + signature,
   exporting a PDF report (jsPDF) with offline-first, cross-device reliability.
   ========================================================================== */

"use strict";

/* ===== Element Selectors ===== */
const form = document.querySelector("#inspection-form");
const checklistForm = document.querySelector("#checklist-form");
const finishInspectionButton = document.querySelector("#finish-inspection");
const dateInput = document.querySelector("#inspection-date");
const timeInput = document.querySelector("#inspection-time");
const isoInput = document.querySelector("#inspection-iso");
const productNumberInput = document.querySelector("#product-number");
const editTimeBtn = document.querySelector("#edit-time-btn");
const statusMessage = document.querySelector("#status-message");
const inspectionSummary = document.querySelector("#inspection-summary");
const checklistStatus = document.querySelector("#checklist-status");
const photoStatus = document.querySelector("#photo-status");
const photoGroups = document.querySelector("#photo-groups");
const cameraDialog = document.querySelector("#camera-dialog");
const cameraPreview = document.querySelector("#camera-preview");
const cameraCanvas = document.querySelector("#camera-canvas");
const cameraCaptureButton = document.querySelector("#camera-capture");
const cameraCancelButton = document.querySelector("#camera-cancel");
const cameraFlash = document.querySelector("#camera-flash");
const nativeCameraInput = document.querySelector("#native-camera-input");

// Annotation Dialog Selectors
const annotationDialog = document.querySelector("#annotation-dialog");
const annotationCanvas = document.querySelector("#annotation-canvas");
const annotationCloseButton = document.querySelector("#annotation-close");
const annotationClearButton = document.querySelector("#annotation-clear");
const annotationSaveButton = document.querySelector("#annotation-save");
const brushSizeInput = document.querySelector("#brush-size");
const brushColorButtons = document.querySelectorAll(".brush-color-btn");

// Report result dialog
const reportDialog = document.querySelector("#report-dialog");
const reportTitleEl = document.querySelector("#report-title");
const reportDescEl = document.querySelector("#report-desc");
const reportHintEl = document.querySelector("#report-hint");
const reportDownloadBtn = document.querySelector("#report-download");
const reportDoneBtn = document.querySelector("#report-done");

// Navigation and Layout Selectors
const btnNewInspection = document.querySelector("#btn-new-inspection");
const btnViewHistory = document.querySelector("#btn-view-history");
const entryScreen = document.querySelector("#entry-screen");
const checklistScreen = document.querySelector("#checklist-screen");
const photoScreen = document.querySelector("#photo-screen");
const historyScreen = document.querySelector("#history-screen");

// Signature and History Selectors
const signatureCanvas = document.querySelector("#signature-canvas");
const clearSignatureButton = document.querySelector("#clear-signature");
const historyList = document.querySelector("#history-list");

const toastEl = document.querySelector("#toast");

const photoHeadings = [
  "Carton Drop + packaging pictures",
  "Product Compare with counter sample",
  "Product labels",
  "Group picture",
  "Electrical test",
  "Issues found",
];
const CHECKLIST_ITEMS = [
  { key: "cartonDimensions", label: "Carton dimension" },
  { key: "cartonLabeling", label: "Carton labelling" },
  { key: "packaging", label: "Packaging" },
  { key: "productDimensions", label: "Product dimensions" },
  { key: "productHangTags", label: "Product Hang tags, Barcode, Price Labels, etc." },
  { key: "productFunction", label: "Product function as intended" },
  { key: "productMaterials", label: "Product materials" },
  { key: "assemblyInstructionsAvailable", label: "Assembly Instructions Available" },
];

const HISTORY_KEY = "inspection_history";
const MAX_HISTORY = 100; // cap stored records so localStorage can't grow unbounded

const photoStore = new Map();
let currentCameraGroupId = null;
let currentCameraStream = null;
let isOpeningCamera = false;
let nativeCaptureGroupId = null;
let cameraPermissionDenied = false; // once denied, skip straight to native camera

let isCustomTime = false;
let timestampInterval = null;

let isGenerating = false;
let lastReport = null; // { blob, filename } of the most recently generated PDF

/* ============================================================================
   Small utilities
   ========================================================================== */

let toastTimer = null;
function showToast(message, kind = "info", ms = 4200) {
  if (!toastEl) {
    if (kind === "error") console.error(message);
    return;
  }
  toastEl.textContent = message;
  toastEl.className = "toast toast-" + kind;
  toastEl.hidden = false;
  // force reflow so the transition replays
  void toastEl.offsetWidth;
  toastEl.classList.add("toast-show");
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toastEl.classList.remove("toast-show");
    setTimeout(() => { toastEl.hidden = true; }, 250);
  }, ms);
}

function setPhotoStatus(msg) {
  if (photoStatus) photoStatus.textContent = msg;
}

// Safe localStorage helpers — survive private mode, corruption, and quota.
function loadHistory() {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    console.warn("Could not read history:", e);
    return [];
  }
}

// Returns true on success. On quota errors, trims oldest records and retries.
function persistHistory(history) {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify(history));
    return true;
  } catch (e) {
    // QuotaExceededError (or private-mode write block): trim oldest and retry.
    const trimmed = history.slice();
    while (trimmed.length > 1) {
      trimmed.pop(); // history is newest-first, so drop the oldest
      try {
        localStorage.setItem(HISTORY_KEY, JSON.stringify(trimmed));
        showToast("Storage was full — older history records were removed.", "info");
        return true;
      } catch (_) { /* keep trimming */ }
    }
    console.warn("Could not persist history:", e);
    return false;
  }
}

function sanitizeFilename(name) {
  const cleaned = String(name || "")
    .replace(/[^a-z0-9\-_ ]+/gi, "_")
    .replace(/\s+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 80);
  return cleaned || "inspection";
}

const ua = (navigator.userAgent || "").toLowerCase();
const isIOS = /iphone|ipad|ipod/.test(ua) ||
  (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1); // iPadOS
const isAndroid = /android/.test(ua);
const isMobile = isIOS || isAndroid ||
  (navigator.maxTouchPoints > 1 && /mobi|touch/.test(ua));

// In-app browsers (Instagram / Facebook / WhatsApp / etc.) frequently block the
// in-app getUserMedia camera — for these we go straight to the native camera.
function isInAppBrowser() {
  return /(fban|fbav|fb_iab|fbios|instagram|line\/|micromessenger|wechat|whatsapp|snapchat|pinterest|musical_ly|tiktok|twitter|gsa\/)/i
    .test(navigator.userAgent || "");
}

function supportsShowModal(dialogEl) {
  return !!(dialogEl && typeof dialogEl.showModal === "function");
}

// ESC-to-close for the non-native fallback (native showModal handles ESC itself).
function fallbackDialogKeydown(e) {
  if (e.key === "Escape" || e.key === "Esc") {
    e.preventDefault();
    const dlg = e.currentTarget;
    closeDialogSafely(dlg);
  }
}

function openDialogSafely(dialogEl) {
  if (supportsShowModal(dialogEl)) {
    try { dialogEl.showModal(); return true; } catch (e) { /* fall through */ }
  }
  // Fallback for browsers without <dialog>.showModal: emulate modality with a
  // class (fixed/centered + backdrop via CSS), trap focus minimally, and wire
  // ESC, so old in-app webviews still get a usable, accessible dialog.
  dialogEl._restoreFocusEl = document.activeElement;
  dialogEl.setAttribute("open", "");
  dialogEl.setAttribute("role", "dialog");
  dialogEl.setAttribute("aria-modal", "true");
  dialogEl.classList.add("dialog-fallback");
  dialogEl.addEventListener("keydown", fallbackDialogKeydown);
  try {
    const focusable = dialogEl.querySelector(
      'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
    );
    (focusable || dialogEl).focus();
  } catch (e) { /* ignore */ }
  return false;
}
function closeDialogSafely(dialogEl) {
  try {
    if (typeof dialogEl.close === "function" && dialogEl.open && !dialogEl.classList.contains("dialog-fallback")) {
      dialogEl.close();
    } else {
      dialogEl.removeAttribute("open");
      dialogEl.classList.remove("dialog-fallback");
      dialogEl.removeEventListener("keydown", fallbackDialogKeydown);
      const restore = dialogEl._restoreFocusEl;
      if (restore && typeof restore.focus === "function") { try { restore.focus(); } catch (e) { /* ignore */ } }
      dialogEl.dispatchEvent(new Event("close"));
    }
  } catch (e) { /* noop */ }
}

/* ============================================================================
   Camera shutter sound (synthesized — no asset, works offline)
   ========================================================================== */

let audioCtx = null;
function unlockAudio() {
  try {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    if (!audioCtx) audioCtx = new AC();
    if (audioCtx.state === "suspended") audioCtx.resume();
  } catch (e) { /* audio unsupported — ignore */ }
}

function playShutterSound() {
  try {
    unlockAudio();
    if (!audioCtx) return;
    const ctx = audioCtx;
    if (ctx.state === "suspended") { try { ctx.resume(); } catch (e) { /* ignore */ } }
    const now = ctx.currentTime;
    const dur = 0.18;
    const len = Math.max(1, Math.floor(ctx.sampleRate * dur));
    const buffer = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    // A camera shutter is two mechanical clicks: a sharp first snap (mirror up)
    // followed ~75 ms later by a softer second click (mirror down).
    const click2At = 0.075;
    for (let i = 0; i < len; i += 1) {
      const t = i / ctx.sampleRate;
      const e1 = Math.exp(-t * 90);
      const e2 = 0.7 * Math.exp(-Math.max(0, t - click2At) * 70);
      data[i] = (Math.random() * 2 - 1) * (e1 + e2);
    }
    const src = ctx.createBufferSource();
    src.buffer = buffer;
    // Band-pass shapes the noise into a "clicky" body; high-pass removes mush.
    const bandpass = ctx.createBiquadFilter();
    bandpass.type = "bandpass"; bandpass.frequency.value = 3200; bandpass.Q.value = 0.8;
    const highpass = ctx.createBiquadFilter();
    highpass.type = "highpass"; highpass.frequency.value = 900;
    const gain = ctx.createGain();
    gain.gain.value = 0.6;
    src.connect(bandpass); bandpass.connect(highpass); highpass.connect(gain);
    gain.connect(ctx.destination);
    src.start(now);
    src.stop(now + dur + 0.02);
  } catch (e) { /* never block capture on audio failure */ }
}

/* ============================================================================
   Timestamp
   ========================================================================== */

function updateTimestamp() {
  if (isCustomTime) return;
  if (document.hidden) return; // no need to tick while the tab is backgrounded
  const now = new Date();
  const tzOffset = now.getTimezoneOffset() * 60000;
  const localISOTime = (new Date(now - tzOffset)).toISOString().slice(0, -1);
  dateInput.value = localISOTime.split("T")[0];
  const hh = String(now.getHours()).padStart(2, "0");
  const min = String(now.getMinutes()).padStart(2, "0");
  timeInput.value = `${hh}:${min}`;
  isoInput.value = now.toISOString();
}

function startTimestampInterval() {
  dateInput.setAttribute("readonly", "true");
  timeInput.setAttribute("readonly", "true");
  isCustomTime = false;
  updateTimestamp();
  if (timestampInterval) clearInterval(timestampInterval);
  timestampInterval = setInterval(updateTimestamp, 1000);
}

function stopTimestampInterval() {
  if (timestampInterval) { clearInterval(timestampInterval); timestampInterval = null; }
}

// Re-sync the clock the moment the tab becomes visible again (it pauses ticking
// while hidden to save battery/CPU), and release the camera if backgrounded.
let bgCameraCloseTimer = null;
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    // Release the camera only on a *sustained* background — never during the
    // permission prompt or a quick task-switch flutter, which would tear down a
    // just-granted stream and look like "the camera permission didn't work".
    if (isOpeningCamera) return;
    if (cameraDialog && cameraDialog.open) {
      clearTimeout(bgCameraCloseTimer);
      bgCameraCloseTimer = setTimeout(() => {
        if (document.hidden && cameraDialog.open) closeDialogSafely(cameraDialog);
      }, 600);
    }
  } else {
    clearTimeout(bgCameraCloseTimer);
    bgCameraCloseTimer = null;
    if (timestampInterval) updateTimestamp();
  }
});

editTimeBtn.addEventListener("click", () => {
  dateInput.removeAttribute("readonly");
  timeInput.removeAttribute("readonly");
  isCustomTime = true;
  stopTimestampInterval();
  dateInput.focus();
});

dateInput.addEventListener("change", () => { isCustomTime = true; });
timeInput.addEventListener("change", () => { isCustomTime = true; });

productNumberInput.addEventListener("input", () => {
  const start = productNumberInput.selectionStart;
  productNumberInput.value = productNumberInput.value.toUpperCase();
  try { productNumberInput.setSelectionRange(start, start); } catch (e) { /* ignore */ }
});

form.addEventListener("input", () => {
  const fd = new FormData(form);
  const pName = String(fd.get("productName") || "");
  const pNumber = String(fd.get("productNumber") || "");
  const inspector = String(fd.get("inspectorName") || "");
  if (pName || pNumber || inspector) {
    statusMessage.textContent = `Inspection in progress for ${pName || "product"} ${pNumber ? `(${pNumber})` : ""}.`;
    inspectionSummary.textContent = `${pName || "Product"} ${pNumber ? `(${pNumber})` : ""} ${inspector ? `inspected by ${inspector}` : ""}`.trim();
  } else {
    statusMessage.textContent = "";
    inspectionSummary.textContent = "";
  }
});

/* ============================================================================
   Checklist
   ========================================================================== */

// Single source of truth for the "X of N completed" indicator, so it stays
// correct after a reset (where no change event fires) and matches the markup.
function updateChecklistStatus() {
  const total = checklistForm.querySelectorAll("input[type='checkbox']").length || CHECKLIST_ITEMS.length;
  const done = checklistForm.querySelectorAll("input[type='checkbox']:checked").length;
  checklistStatus.textContent = `${done} of ${total} checklist items completed.`;
}

checklistForm.addEventListener("change", () => {
  updateChecklistStatus();
  // :has() fallback — toggle a class so the highlight works on older browsers too.
  checklistForm.querySelectorAll(".check-item-container").forEach((c) => {
    const cb = c.querySelector("input[type='checkbox']");
    c.classList.toggle("is-checked", !!(cb && cb.checked));
  });
});

function buildChecklist() {
  checklistForm.innerHTML = CHECKLIST_ITEMS.map((item) => `
    <div class="check-item-container">
      <label class="check-row">
        <span>${escapeHtml(item.label)}</span>
        <input type="checkbox" name="${item.key}" />
      </label>
      <div class="remark-container">
        <input type="text" class="remark-input" data-key="${item.key}" placeholder="Add remark (note)..." autocomplete="off" />
      </div>
    </div>
  `).join("");
}

/* ============================================================================
   Photo groups
   ========================================================================== */

function buildPhotoGroups() {
  photoGroups.innerHTML = photoHeadings
    .map((heading, index) => `
      <article class="photo-group">
        <h2 class="photo-heading">${escapeHtml(heading)}</h2>
        <div class="photo-controls">
          <div class="photo-actions" style="display: flex; gap: 8px; flex-wrap: wrap;">
            <button class="secondary-button photo-add" data-photo-trigger="${index}" type="button" style="flex: 1; min-width: 110px; min-height: 44px;">Camera</button>
            <label class="secondary-button photo-upload" style="flex: 1; min-width: 110px; min-height: 44px; display: flex; align-items: center; justify-content: center; cursor: pointer; gap: 6px; font-weight: 700;">
              Gallery
              <input type="file" accept="image/jpeg,image/png,image/webp,image/gif,image/*" multiple data-photo-upload="${index}" style="display: none;" />
            </label>
          </div>
          <div class="photo-list" data-photo-list="${index}"></div>
        </div>
      </article>
    `).join("");
  for (let i = 0; i < photoHeadings.length; i += 1) {
    photoStore.set(i, []);
    renderPhotoList(i);
  }
}

function renderPhotoList(groupId) {
  const list = photoGroups.querySelector(`[data-photo-list="${groupId}"]`);
  if (!list) return;
  const photos = photoStore.get(groupId) || [];
  list.innerHTML = photos.map((p, index) => `
    <div class="photo-item-wrapper" data-index="${index}">
      <img class="photo-item" src="${p}" alt="Inspection evidence" loading="lazy" />
      <button type="button" class="photo-delete-btn" aria-label="Delete photo">&times;</button>
    </div>
  `).join("");
}

// Cap photos per section so a long inspection can't exhaust memory on a phone
// (each photo is a ~1200px JPEG held as a data URL) and crash/reload the tab.
const MAX_PHOTOS_PER_GROUP = 12;

function addPhotoToGroup(groupId, dataUrl) {
  const photos = photoStore.get(groupId) || [];
  if (photos.length >= MAX_PHOTOS_PER_GROUP) {
    showToast(`Up to ${MAX_PHOTOS_PER_GROUP} photos per section.`, "info");
    return false;
  }
  photos.push(dataUrl);
  photoStore.set(groupId, photos);
  renderPhotoList(groupId);
  return true;
}

// Upload handler — processes files sequentially to preserve order and bound memory.
photoGroups.addEventListener("change", async (event) => {
  const uploadInput = event.target.closest("[data-photo-upload]");
  if (!uploadInput || !uploadInput.files || uploadInput.files.length === 0) return;
  const groupId = Number(uploadInput.getAttribute("data-photo-upload"));
  const files = Array.from(uploadInput.files);
  uploadInput.value = "";
  let added = 0;
  let capped = false;
  for (const file of files) {
    try {
      const dataUrl = await readFileAsDataURL(file);
      const compressed = await compressImage(dataUrl, 1200, 0.7);
      if (addPhotoToGroup(groupId, compressed)) added += 1; // false when the cap is hit
      else { capped = true; break; }
    } catch (e) {
      console.error("Could not read uploaded image:", e);
    }
  }
  if (added > 0) setPhotoStatus(`${added} image${added > 1 ? "s" : ""} added.`);
  else if (!capped) showToast("Those files could not be read as images.", "error");
});

function readFileAsDataURL(file) {
  return new Promise((resolve, reject) => {
    if (!file || !/^image\//i.test(file.type || "")) {
      reject(new Error("Not an image"));
      return;
    }
    const reader = new FileReader();
    reader.onload = (e) => resolve(e.target.result);
    reader.onerror = () => reject(reader.error || new Error("FileReader failed"));
    reader.readAsDataURL(file);
  });
}

photoGroups.addEventListener("click", (event) => {
  const deleteBtn = event.target.closest(".photo-delete-btn");
  if (deleteBtn) {
    const wrapper = deleteBtn.closest(".photo-item-wrapper");
    const listEl = deleteBtn.closest("[data-photo-list]");
    if (!wrapper || !listEl) return;
    const groupId = Number(listEl.getAttribute("data-photo-list"));
    const photoIdx = Number(wrapper.getAttribute("data-index"));
    const photos = photoStore.get(groupId) || [];
    photos.splice(photoIdx, 1);
    photoStore.set(groupId, photos);
    renderPhotoList(groupId);
    event.stopPropagation();
    event.preventDefault();
    return;
  }

  const clickedPhoto = event.target.closest(".photo-item");
  if (clickedPhoto) {
    const wrapper = clickedPhoto.closest(".photo-item-wrapper");
    const listEl = clickedPhoto.closest("[data-photo-list]");
    if (!wrapper || !listEl) return;
    const groupId = Number(listEl.getAttribute("data-photo-list"));
    const photoIdx = Number(wrapper.getAttribute("data-index"));
    openAnnotationDialog(groupId, photoIdx);
    return;
  }

  const trigger = event.target.closest("[data-photo-trigger]");
  if (trigger) {
    event.preventDefault();
    openCameraForGroup(Number(trigger.getAttribute("data-photo-trigger")));
  }
});

/* ============================================================================
   Camera — in-app (getUserMedia) with native-camera fallback
   ========================================================================== */

function cameraSupported() {
  return !!(window.isSecureContext &&
    navigator.mediaDevices &&
    typeof navigator.mediaDevices.getUserMedia === "function");
}

// Native camera via <input capture> — works on virtually all phones, even when
// getUserMedia is blocked (insecure origin, in-app webview, denied permission).
function openNativeCamera(groupId) {
  if (!nativeCameraInput) {
    showToast("Camera is not available on this device.", "error");
    return;
  }
  nativeCaptureGroupId = groupId;
  nativeCameraInput.value = "";
  nativeCameraInput.click();
}

if (nativeCameraInput) {
  nativeCameraInput.addEventListener("change", async () => {
    const file = nativeCameraInput.files && nativeCameraInput.files[0];
    const groupId = nativeCaptureGroupId;
    nativeCameraInput.value = "";
    nativeCaptureGroupId = null;
    if (!file || groupId === null) return;
    try {
      const dataUrl = await readFileAsDataURL(file);
      const compressed = await compressImage(dataUrl, 1200, 0.7);
      addPhotoToGroup(groupId, compressed);
      playShutterSound();
      setPhotoStatus("Picture captured and saved in app.");
    } catch (e) {
      console.error("Native capture failed:", e);
      showToast("Could not read the captured photo.", "error");
    }
  });
}

async function openCameraForGroup(groupId) {
  if (isOpeningCamera || (cameraDialog && cameraDialog.open)) return;

  // In-app browsers (Instagram/Facebook/WhatsApp/…) usually block the in-app
  // camera and the permission prompt never resolves — use the native camera.
  if (isInAppBrowser()) {
    openNativeCamera(groupId);
    return;
  }

  // Permission was denied this session — but live-check the Permissions API first,
  // because the user may have granted it in browser settings since we last tried.
  // If the API isn't available, reset the flag and let getUserMedia decide.
  if (cameraPermissionDenied) {
    if (navigator.permissions && navigator.permissions.query) {
      try {
        const ps = await navigator.permissions.query({ name: "camera" });
        if (ps.state === "denied") { openNativeCamera(groupId); return; }
        if (ps.state === "granted") cameraPermissionDenied = false;
        // state === "prompt" → fall through and let getUserMedia ask again
      } catch (e) {
        cameraPermissionDenied = false; // API error — try getUserMedia anyway
      }
    } else {
      cameraPermissionDenied = false; // No Permissions API — always try getUserMedia
    }
    if (cameraPermissionDenied) { openNativeCamera(groupId); return; }
  }

  // No in-app camera available → go straight to the native camera.
  if (!cameraSupported()) {
    if (!window.isSecureContext) {
      showToast("Using your device camera. (In-app camera needs HTTPS.)", "info");
    }
    openNativeCamera(groupId);
    return;
  }

  isOpeningCamera = true;
  let stream = null;
  try {
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: "environment" } }, audio: false,
      });
    } catch (e1) {
      // Constraint too strict on some devices — retry with any camera.
      if (e1 && (e1.name === "OverconstrainedError" || e1.name === "NotFoundError")) {
        stream = await navigator.mediaDevices.getUserMedia({ video: true, audio: false });
      } else {
        throw e1;
      }
    }

    currentCameraStream = stream;
    currentCameraGroupId = groupId;
    cameraPreview.srcObject = stream;
    cameraPreview.setAttribute("playsinline", "true");
    cameraPreview.muted = true;

    // If the camera is grabbed by another app / unplugged, recover gracefully.
    stream.getVideoTracks().forEach((t) => {
      t.addEventListener("ended", () => {
        if (cameraDialog.open) {
          showToast("Camera was interrupted. Reopen to continue.", "error");
          closeDialogSafely(cameraDialog);
        }
      });
    });

    openDialogSafely(cameraDialog);
    unlockAudio(); // prime audio within the user gesture for the shutter sound

    await new Promise((resolve) => {
      if (cameraPreview.readyState >= 1) { resolve(); return; }
      const onLoaded = () => { cameraPreview.removeEventListener("loadedmetadata", onLoaded); resolve(); };
      cameraPreview.addEventListener("loadedmetadata", onLoaded);
      // Safety timeout so we never wait forever.
      setTimeout(resolve, 2500);
    });

    try { await cameraPreview.play(); } catch (e) { /* some webviews reject explicit play */ }

    // Only announce "ready" once the video actually has dimensions — on slow
    // devices the 2.5s safety timeout above can fire first, and capture would
    // otherwise no-op while the status falsely says ready.
    if (cameraPreview.videoWidth && cameraPreview.videoHeight) {
      setPhotoStatus("Camera ready.");
    } else {
      setPhotoStatus("Camera is warming up…");
      const onReady = () => {
        if (cameraPreview.videoWidth && cameraPreview.videoHeight) {
          setPhotoStatus("Camera ready.");
          cameraPreview.removeEventListener("loadedmetadata", onReady);
          cameraPreview.removeEventListener("resize", onReady);
        }
      };
      cameraPreview.addEventListener("loadedmetadata", onReady);
      cameraPreview.addEventListener("resize", onReady);
    }
  } catch (err) {
    console.error("Camera error:", err);
    stopCameraTracks(stream);
    closeDialogSafely(cameraDialog);
    handleCameraError(err, groupId);
  } finally {
    isOpeningCamera = false;
  }
}

function handleCameraError(err, groupId) {
  const name = err && err.name;
  if (name === "NotAllowedError" || name === "SecurityError") {
    cameraPermissionDenied = true; // remember so we don't keep re-prompting
    showToast("Camera permission was blocked — opening your device camera instead.", "info");
    openNativeCamera(groupId);
  } else if (name === "NotFoundError" || name === "OverconstrainedError") {
    showToast("No camera detected. You can upload an image instead.", "error");
  } else if (name === "NotReadableError" || name === "AbortError") {
    showToast("The camera is in use by another app. Opening device camera instead.", "info");
    openNativeCamera(groupId);
  } else {
    // Unknown failure — the native camera is the most reliable fallback.
    openNativeCamera(groupId);
  }
}

function stopCameraTracks(stream) {
  const s = stream || currentCameraStream;
  if (s) {
    try { s.getTracks().forEach((t) => t.stop()); } catch (e) { /* ignore */ }
  }
}

// Fully release the camera when the dialog closes (LED off, battery saved,
// permission stays granted so reopening does not re-prompt on HTTPS).
function stopCamera() {
  stopCameraTracks(currentCameraStream);
  currentCameraStream = null;
  currentCameraGroupId = null;
  if (cameraPreview) cameraPreview.srcObject = null;
}

function captureCurrentFrame() {
  if (!currentCameraStream || currentCameraGroupId === null) return;
  const vw = cameraPreview.videoWidth;
  const vh = cameraPreview.videoHeight;
  if (!vw || !vh) { showToast("Camera is still warming up — try again.", "info"); return; }

  let cw = vw, ch = vh;
  const maxCaptureDim = 1200;
  if (cw > maxCaptureDim || ch > maxCaptureDim) {
    if (cw > ch) { ch = Math.round(ch * (maxCaptureDim / cw)); cw = maxCaptureDim; }
    else { cw = Math.round(cw * (maxCaptureDim / ch)); ch = maxCaptureDim; }
  }
  cameraCanvas.width = cw;
  cameraCanvas.height = ch;
  const ctx = cameraCanvas.getContext("2d");
  ctx.drawImage(cameraPreview, 0, 0, cw, ch);
  let dataUrl;
  try {
    dataUrl = cameraCanvas.toDataURL("image/jpeg", 0.7);
  } catch (e) {
    console.error("Capture failed:", e);
    showToast("Could not capture the image on this device.", "error");
    return;
  }

  // Feedback: shutter sound + flash + haptic.
  playShutterSound();
  triggerShutterFlash();
  if (navigator.vibrate) { try { navigator.vibrate(18); } catch (e) { /* ignore */ } }

  addPhotoToGroup(currentCameraGroupId, dataUrl);
  setPhotoStatus("Picture captured and saved in app.");
}

function triggerShutterFlash() {
  if (!cameraFlash) return;
  cameraFlash.classList.remove("flash-anim");
  void cameraFlash.offsetWidth;
  cameraFlash.classList.add("flash-anim");
}

cameraCaptureButton.addEventListener("click", captureCurrentFrame);
cameraCancelButton.addEventListener("click", () => closeDialogSafely(cameraDialog));
cameraDialog.addEventListener("close", stopCamera);
// Closing via the dialog's native backdrop / ESC also triggers "close" above.

window.addEventListener("pagehide", stopCamera);
window.addEventListener("beforeunload", stopCamera);

/* ============================================================================
   Annotation editor
   ========================================================================== */

let isAnnotating = false;
let annoCtx = null;
let currentAnnotationGroupId = null;
let currentAnnotationPhotoIdx = null;
let originalPhotoSrc = null;

const ANNOTATION_MAX_DIM = 1600; // safety cap so the canvas never explodes memory

function openAnnotationDialog(groupId, photoIdx) {
  currentAnnotationGroupId = groupId;
  currentAnnotationPhotoIdx = photoIdx;
  const photos = photoStore.get(groupId) || [];
  originalPhotoSrc = photos[photoIdx];
  if (!originalPhotoSrc) return;

  const img = new Image();
  img.onload = () => {
    let w = img.naturalWidth || 640;
    let h = img.naturalHeight || 480;
    if (w > ANNOTATION_MAX_DIM || h > ANNOTATION_MAX_DIM) {
      if (w > h) { h = Math.round(h * (ANNOTATION_MAX_DIM / w)); w = ANNOTATION_MAX_DIM; }
      else { w = Math.round(w * (ANNOTATION_MAX_DIM / h)); h = ANNOTATION_MAX_DIM; }
    }
    annotationCanvas.width = w;
    annotationCanvas.height = h;
    annoCtx = annotationCanvas.getContext("2d");
    annoCtx.drawImage(img, 0, 0, w, h);

    const activeColorBtn = document.querySelector(".brush-color-btn.active");
    annoCtx.strokeStyle = activeColorBtn ? activeColorBtn.getAttribute("data-color") : "#e74c3c";
    annoCtx.lineWidth = Number(brushSizeInput.value) || 6;
    annoCtx.lineCap = "round";
    annoCtx.lineJoin = "round";

    openDialogSafely(annotationDialog);
  };
  img.onerror = () => showToast("Could not open this image for editing.", "error");
  img.src = originalPhotoSrc;
}

annotationCanvas.addEventListener("mousedown", (e) => {
  if (!annoCtx) return;
  isAnnotating = true;
  annoCtx.beginPath();
  const pos = getMousePos(annotationCanvas, e.clientX, e.clientY);
  annoCtx.moveTo(pos.x, pos.y);
});

annotationCanvas.addEventListener("mousemove", (e) => {
  if (!isAnnotating || !annoCtx) return;
  const pos = getMousePos(annotationCanvas, e.clientX, e.clientY);
  annoCtx.lineTo(pos.x, pos.y);
  annoCtx.stroke();
});

window.addEventListener("mouseup", () => { isAnnotating = false; });

annotationCanvas.addEventListener("touchstart", (e) => {
  e.preventDefault();
  if (e.touches.length > 0) {
    const t = e.touches[0];
    annotationCanvas.dispatchEvent(new MouseEvent("mousedown", { clientX: t.clientX, clientY: t.clientY }));
  }
}, { passive: false });

annotationCanvas.addEventListener("touchmove", (e) => {
  e.preventDefault();
  if (e.touches.length > 0) {
    const t = e.touches[0];
    annotationCanvas.dispatchEvent(new MouseEvent("mousemove", { clientX: t.clientX, clientY: t.clientY }));
  }
}, { passive: false });

annotationCanvas.addEventListener("touchend", () => {
  annotationCanvas.dispatchEvent(new MouseEvent("mouseup", {}));
});

brushColorButtons.forEach((btn) => {
  btn.addEventListener("click", () => {
    brushColorButtons.forEach((b) => b.classList.remove("active"));
    btn.classList.add("active");
    if (annoCtx) annoCtx.strokeStyle = btn.getAttribute("data-color");
  });
});

brushSizeInput.addEventListener("input", () => {
  if (annoCtx) annoCtx.lineWidth = Number(brushSizeInput.value) || 6;
});

annotationClearButton.addEventListener("click", () => {
  if (!annoCtx || !originalPhotoSrc) return;
  const img = new Image();
  img.onload = () => annoCtx.drawImage(img, 0, 0, annotationCanvas.width, annotationCanvas.height);
  img.src = originalPhotoSrc;
});

annotationCloseButton.addEventListener("click", () => closeDialogSafely(annotationDialog));

annotationSaveButton.addEventListener("click", () => {
  if (!annoCtx) return;
  let annotatedDataUrl;
  try {
    annotatedDataUrl = annotationCanvas.toDataURL("image/jpeg", 0.88);
  } catch (e) {
    showToast("Could not save the annotation.", "error");
    return;
  }
  const photos = photoStore.get(currentAnnotationGroupId) || [];
  photos[currentAnnotationPhotoIdx] = annotatedDataUrl;
  photoStore.set(currentAnnotationGroupId, photos);
  renderPhotoList(currentAnnotationGroupId);
  closeDialogSafely(annotationDialog);
});

/* ============================================================================
   Data collection
   ========================================================================== */

function collectInspectionData() {
  const fd = new FormData(form);
  return {
    productName: String(fd.get("productName") || ""),
    productNumber: String(fd.get("productNumber") || ""),
    inspectorName: String(fd.get("inspectorName") || ""),
    buyerName: String(fd.get("buyerName") || ""),
    poNumber: String(fd.get("poNumber") || ""),
    inspectionType: String(fd.get("inspectionType") || ""),
    inspectionResult: String(fd.get("inspectionResult") || ""),
    aql: String(fd.get("aql") || "2.5"),
    date: dateInput.value,
    timestamp: timeInput.value,
    checklist: CHECKLIST_ITEMS.map((item) => ({
      label: item.label,
      checked: Boolean(checklistForm.querySelector(`input[name="${item.key}"]`)?.checked),
      remark: checklistForm.querySelector(`.remark-input[data-key="${item.key}"]`)?.value || "",
    })),
  };
}

/* ============================================================================
   Image helpers
   ========================================================================== */

function ensurePage(doc, y, h) {
  if (y + h <= 280) return y;
  doc.addPage();
  return 16;
}

// Single reusable offscreen canvas. JS is single-threaded, so each onload
// callback runs atomically — safe to share even across concurrent calls.
const _compressCanvas = document.createElement("canvas");

function compressImage(dataUrl, maxDim, quality) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      let w = img.naturalWidth;
      let h = img.naturalHeight;
      if (w > maxDim || h > maxDim) {
        if (w > h) { h = Math.round(h * (maxDim / w)); w = maxDim; }
        else { w = Math.round(w * (maxDim / h)); h = maxDim; }
      }
      _compressCanvas.width = w;
      _compressCanvas.height = h;
      const ctx = _compressCanvas.getContext("2d");
      ctx.clearRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);
      let result;
      try { result = _compressCanvas.toDataURL("image/jpeg", quality); }
      catch (e) { result = dataUrl; }
      img.src = "";
      resolve(result);
    };
    img.onerror = () => { img.src = ""; resolve(dataUrl); };
    img.src = dataUrl;
  });
}

// Flatten a (possibly transparent) signature image onto a white background and
// return a real PNG data-URL — fixes the "black box" signature in the PDF.
function flattenSignatureToPng(dataUrl) {
  return new Promise((resolve) => {
    if (!dataUrl) { resolve(null); return; }
    const img = new Image();
    img.onload = () => {
      const c = document.createElement("canvas");
      c.width = img.naturalWidth || 460;
      c.height = img.naturalHeight || 140;
      const ctx = c.getContext("2d");
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, c.width, c.height);
      ctx.drawImage(img, 0, 0);
      try { resolve(c.toDataURL("image/png")); } catch (e) { resolve(null); }
    };
    img.onerror = () => resolve(null);
    img.src = dataUrl;
  });
}

/* ============================================================================
   Reset
   ========================================================================== */

function resetWorkflow() {
  form.reset();
  checklistForm.reset();
  startTimestampInterval();
  statusMessage.textContent = "";
  updateChecklistStatus(); // restore "0 of N…" instead of leaving it blank
  setPhotoStatus("");
  inspectionSummary.textContent = "";
  for (let i = 0; i < photoHeadings.length; i += 1) {
    photoStore.set(i, []);
    renderPhotoList(i);
  }
  checklistForm.querySelectorAll(".check-item-container.is-checked")
    .forEach((c) => c.classList.remove("is-checked"));
  clearSignature();
}

/* ============================================================================
   PDF building (returns a Blob — saving is handled separately)
   ========================================================================== */

function jsPDFCtor() {
  return (window.jspdf && window.jspdf.jsPDF) ? window.jspdf.jsPDF : null;
}

async function buildInspectionPdf(report, options) {
  const includePhotos = !(options && options.historical);
  const JsPDF = jsPDFCtor();
  if (!JsPDF) throw new Error("PDF engine not loaded");

  const brand = {
    companyName: "Inspection Demo",
    inspectorDept: "Quality Assurance Division",
  };

  const doc = new JsPDF({ unit: "mm", format: "a4" });
  const left = 14;
  const right = 196;
  const width = right - left;
  let y = 14;

  doc.setFillColor(13, 43, 94); doc.rect(0, 0, 210, 28, "F");
  doc.setTextColor(255, 255, 255);
  doc.setFont("helvetica", "bold"); doc.setFontSize(18); doc.text(brand.companyName, left, 14);
  doc.setFont("helvetica", "normal"); doc.setFontSize(10);
  doc.text(brand.inspectorDept, left, 22);

  y = 36;
  doc.setTextColor(31, 41, 55); doc.setDrawColor(209, 213, 219); doc.setFillColor(243, 244, 246);
  doc.roundedRect(left, y, width, 49, 2, 2, "FD");
  doc.setFont("helvetica", "bold"); doc.setFontSize(12); doc.text("Inspection Snapshot", left + 4, y + 7);
  doc.setFont("helvetica", "normal"); doc.setFontSize(10.5);
  doc.text(`Product Name: ${report.productName || ""}`, left + 4, y + 14);
  doc.text(`SKU Number: ${report.productNumber || ""}`, left + 100, y + 14);
  doc.text(`Buyer Name: ${report.buyerName || ""}`, left + 4, y + 21);
  doc.text(`PO No.: ${report.poNumber || ""}`, left + 100, y + 21);
  doc.text(`Inspector Name: ${report.inspectorName || ""}`, left + 4, y + 28);
  doc.text(`Inspection Type: ${report.inspectionType || ""}`, left + 100, y + 28);
  doc.text(`Date: ${report.date || ""}`, left + 4, y + 35);
  doc.text(`Time: ${report.timestamp || ""}`, left + 100, y + 35);
  doc.text(`AQL: ${report.aql || "2.5"}`, left + 100, y + 42);
  doc.setFont("helvetica", "bold");
  doc.text(`Result: ${report.inspectionResult || ""}`, left + 4, y + 42);
  doc.setFont("helvetica", "normal");

  y += 57;
  doc.setFont("helvetica", "bold"); doc.setFontSize(12); doc.text("Checklist Compliance", left, y); y += 5;
  const checklist = Array.isArray(report.checklist) ? report.checklist : [];
  for (const item of checklist) {
    const hasRemark = !!item.remark;
    const boxHeight = hasRemark ? 14 : 8;
    y = ensurePage(doc, y, boxHeight + 2);
    const pass = item.checked;
    doc.setFillColor(pass ? 225 : 245, pass ? 241 : 245, pass ? 229 : 245);
    doc.roundedRect(left, y, width, boxHeight, 1.5, 1.5, "F");
    doc.setTextColor(31, 41, 55); doc.setFont("helvetica", "normal"); doc.setFontSize(10);
    doc.text(doc.splitTextToSize(String(item.label || ""), 160)[0] || "", left + 4, y + 5.2);
    doc.setFont("helvetica", "bold"); doc.setTextColor(pass ? 52 : 120, pass ? 102 : 120, pass ? 66 : 120);
    doc.text(pass ? "PASS" : "N/A", right - 4, y + 5.2, { align: "right" });
    if (hasRemark) {
      doc.setTextColor(75, 85, 99); doc.setFont("helvetica", "italic"); doc.setFontSize(9);
      doc.text(`Remark: ${String(item.remark)}`, left + 8, y + 10.5);
    }
    y += boxHeight + 2;
  }

  y += 14;
  y = ensurePage(doc, y, 12);
  doc.setTextColor(31, 41, 55); doc.setFont("helvetica", "bold"); doc.setFontSize(12);
  doc.text("Visual Evidence", left, y); y += 6;

  if (!includePhotos) {
    y = ensurePage(doc, y, 12);
    doc.setTextColor(75, 85, 99); doc.setFont("helvetica", "italic");
    doc.text("Note: Photo attachments are not stored locally in history to save space.", left + 3, y);
    y += 12;
  } else {
    let totalPhotos = 0;
    for (let i = 0; i < photoHeadings.length; i += 1) totalPhotos += (photoStore.get(i) || []).length;
    let processed = 0;
    for (let i = 0; i < photoHeadings.length; i += 1) {
      const heading = photoHeadings[i];
      const photos = photoStore.get(i) || [];
      y = ensurePage(doc, y, 18);
      doc.setFillColor(243, 244, 246); doc.roundedRect(left, y, width, 8, 1.5, 1.5, "F");
      doc.setFont("helvetica", "bold"); doc.setFontSize(10.2); doc.setTextColor(31, 41, 55);
      doc.text(doc.splitTextToSize(heading, 176), left + 3, y + 5.2);
      y += 9;
      if (!photos.length) {
        y = ensurePage(doc, y, 8);
        doc.setTextColor(75, 85, 99); doc.setFont("helvetica", "normal");
        doc.text("No photos attached.", left + 3, y + 4); y += 11; continue;
      }
      const w = 42; const h = 32; const gap = 3; let col = 0;
      for (const photo of photos) {
        const newY = ensurePage(doc, y, h + 4);
        if (newY !== y) { col = 0; y = newY; }
        const x = left + col * (w + gap);
        try {
          doc.setDrawColor(209, 213, 219); doc.roundedRect(x, y, w, h, 1.2, 1.2, "S");
          const compressed = await compressImage(photo, 600, 0.45);
          doc.addImage(compressed, "JPEG", x, y, w, h);
          processed += 1;
          if (totalPhotos > 1) setPhotoStatus(`Adding photo ${processed} of ${totalPhotos}…`);
        } catch (imgErr) {
          console.error("Failed to add photo to PDF:", imgErr);
          doc.setFillColor(245, 245, 245); doc.roundedRect(x, y, w, h, 1.2, 1.2, "F");
          doc.setTextColor(150, 150, 150); doc.setFontSize(8); doc.text("Image error", x + 8, y + 17);
        }
        col += 1;
        if (col >= 4) { col = 0; y += h + 4; }
      }
      if (col !== 0) y += h + 4;
    }
  }

  // Signature
  y += 4;
  y = ensurePage(doc, y, 40);
  doc.setTextColor(31, 41, 55); doc.setFont("helvetica", "bold"); doc.setFontSize(12);
  doc.text("Authorized Inspector Signature", left, y); y += 6;
  doc.setDrawColor(209, 213, 219); doc.roundedRect(left, y, 60, 25, 1.2, 1.2, "S");

  const rawSig = options && options.historical
    ? report.signature
    : (isSigEmpty ? null : safeSignatureDataUrl());
  const sigData = await flattenSignatureToPng(rawSig);
  if (sigData) {
    try { doc.addImage(sigData, "PNG", left + 2, y + 2, 56, 21); }
    catch (e) { console.error("Failed to add signature image:", e); }
  }
  y += 30;

  // Footer on every page
  const pages = doc.getNumberOfPages();
  for (let p = 1; p <= pages; p += 1) {
    doc.setPage(p);
    doc.setDrawColor(229, 231, 235); doc.line(14, 287, 196, 287);
    doc.setFont("helvetica", "normal"); doc.setFontSize(9); doc.setTextColor(107, 114, 128);
    doc.text(`${brand.companyName}  |  Confidential QA Report`, 14, 292);
    doc.text(`Page ${p} of ${pages}`, 196, 292, { align: "right" });
  }

  const blob = doc.output("blob");
  const filename = `${sanitizeFilename(report.poNumber || report.productName || "inspection")}-inspection-report.pdf`;
  return { blob, filename };
}

function safeSignatureDataUrl() {
  try { return signatureCanvas.toDataURL("image/png"); } catch (e) { return null; }
}

/* ============================================================================
   PDF delivery — robust across iOS Safari, in-app webviews, Android, desktop
   ========================================================================== */

function scheduleRevoke(url) {
  if (!url) return;
  setTimeout(() => { try { URL.revokeObjectURL(url); } catch (e) { /* ignore */ } }, 60000);
}

// For URLs handed to window.open: a fixed timer can revoke the blob while the
// user is still saving from the opened tab/share sheet. Revoke when the user
// leaves the app instead, so the opened document stays valid as long as needed.
function revokeOnPagehide(url) {
  if (!url) return;
  const fn = () => {
    try { URL.revokeObjectURL(url); } catch (e) { /* ignore */ }
    window.removeEventListener("pagehide", fn);
  };
  window.addEventListener("pagehide", fn);
}

function blobToDataURL(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error || new Error("FileReader failed"));
    reader.readAsDataURL(blob);
  });
}

// IMPORTANT: navigator.share() requires "transient activation" (a live user
// gesture). The PDF build is async, so when this runs straight after generation
// the gesture has expired on iOS/Android and share throws. That is why we call
// deliverPdf from a *fresh* tap (the report dialog button) on mobile — see the
// finish flow below. This function is also used directly from button handlers.
async function deliverPdf(blob, filename) {
  if (!blob) return "failed";

  // Can we share an actual file? (Best mobile experience: Save to Files / send.)
  let shareFile = null;
  let canShareFiles = false;
  try {
    shareFile = new File([blob], filename, { type: "application/pdf" });
    canShareFiles = !!(navigator.canShare && navigator.share &&
      navigator.canShare({ files: [shareFile] }));
  } catch (e) { canShareFiles = false; }

  // 1) Mobile → native share sheet first.
  if (isMobile && canShareFiles) {
    try {
      await navigator.share({ files: [shareFile], title: filename });
      return "shared";
    } catch (e) {
      if (e && e.name === "AbortError") return "cancelled";
      // On iOS, the <a download> and window.open fallbacks can't run now — the
      // share already consumed this gesture's activation. Ask the user to tap
      // again (the dialog button re-runs deliverPdf on a fresh gesture).
      if (isIOS) return "blocked";
      // Android: fall through to a direct download (works without activation).
    }
  }

  // 2) Object-URL download (desktop browsers, Android Chrome).
  let url = null;
  try {
    url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.rel = "noopener";
    document.body.appendChild(a);
    a.click();
    a.remove();

    // iOS Safari ignores the download attribute → open the PDF so the user can
    // save it via the share sheet. Keep the blob alive until they leave the app.
    if (isIOS) {
      const w = window.open(url, "_blank");
      if (!w) { scheduleRevoke(url); return "blocked"; }
      revokeOnPagehide(url);
      return "opened";
    }
    scheduleRevoke(url);
    return "downloaded";
  } catch (e) {
    console.error("Download path failed:", e);
  }

  // 3) Desktop without download support but with file share → share.
  if (!isMobile && canShareFiles) {
    try {
      await navigator.share({ files: [shareFile], title: filename });
      return "shared";
    } catch (e) {
      if (e && e.name === "AbortError") return "cancelled";
    }
  }

  // 4) Open the blob URL in a new tab.
  try {
    const created = !url;
    const u = url || URL.createObjectURL(blob);
    const w = window.open(u, "_blank");
    if (w) { revokeOnPagehide(u); return "opened"; }
    if (created) scheduleRevoke(u); // pop-up blocked → don't leak the fresh URL
  } catch (e) { /* ignore */ }

  // 5) Last resort — data-URI download for old webviews where blob URLs fail.
  try {
    const dataUri = await blobToDataURL(blob);
    const a = document.createElement("a");
    a.href = dataUri;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    return "downloaded";
  } catch (e) { /* ignore */ }

  return "failed";
}

function describeDelivery(status) {
  switch (status) {
    case "ready": return "Your report is ready — tap “Download / Share PDF”, then choose “Save to Files”.";
    case "shared": return "Report shared. Choose “Save to Files” to keep a copy.";
    case "downloaded": return "Report downloaded to your device.";
    case "opened": return "Report opened in a new tab — use Share → Save to Files to keep it.";
    case "cancelled": return "Sharing cancelled. Tap “Download / Share PDF” to try again.";
    case "blocked": return "Pop-up blocked. Tap “Download / Share PDF” to open the report.";
    default: return "Could not save automatically. Tap “Download / Share PDF” to retry.";
  }
}

/* ============================================================================
   Finish flow
   ========================================================================== */

function setGenerating(on) {
  isGenerating = on;
  finishInspectionButton.disabled = on;
  finishInspectionButton.textContent = on ? "Generating Report…" : "Generate Report & Finish";
  finishInspectionButton.classList.toggle("is-busy", on);
}

finishInspectionButton.addEventListener("click", async () => {
  if (isGenerating) return;

  if (!jsPDFCtor()) {
    showToast("The PDF engine is still loading. Please try again in a moment.", "error");
    return;
  }

  // Validate required fields using native HTML5 validation.
  if (typeof form.reportValidity === "function" && !form.reportValidity()) {
    showToast("Please complete the required fields before generating the report.", "error");
    return;
  }

  setGenerating(true);
  setPhotoStatus("Generating PDF…");

  const report = collectInspectionData();
  const record = {
    id: Date.now().toString(),
    productName: report.productName,
    productNumber: report.productNumber,
    inspectorName: report.inspectorName,
    buyerName: report.buyerName,
    poNumber: report.poNumber,
    inspectionType: report.inspectionType,
    inspectionResult: report.inspectionResult,
    aql: report.aql,
    date: report.date,
    timestamp: report.timestamp,
    checklist: report.checklist,
    signature: isSigEmpty ? null : safeSignatureDataUrl(),
  };

  // Build + deliver the PDF; only reset after success.
  try {
    const { blob, filename } = await buildInspectionPdf(report, { historical: false });
    lastReport = { blob, filename };
    setPhotoStatus("Report generated.");

    // Save to history only AFTER the PDF built successfully — otherwise a failed
    // build would leave an orphan record, and retrying would create duplicates.
    // A storage failure here must never block delivery of the PDF.
    try {
      const history = loadHistory();
      history.unshift(record);
      if (history.length > MAX_HISTORY) history.length = MAX_HISTORY; // bound growth
      if (!persistHistory(history)) {
        showToast("Could not save to history (storage full), but your PDF is ready.", "info");
      }
    } catch (e) {
      console.warn("History save failed:", e);
    }

    // On iOS, sharing/saving MUST happen inside a live user gesture. The async
    // build above consumes the original tap's activation, so an auto-share here
    // would fail. Instead we present the dialog and let the user tap "Download /
    // Share PDF" (a fresh gesture) to save reliably. Desktop & Android can save
    // automatically via a direct download.
    if (isIOS) {
      showReportDialog("ready");
    } else {
      const status = await deliverPdf(blob, filename);
      showReportDialog(status);
    }
  } catch (e) {
    console.error("PDF generation failed:", e);
    setPhotoStatus("Could not generate the PDF.");
    showToast("Could not generate the PDF: " + (e && e.message ? e.message : "unknown error"), "error", 6000);
  } finally {
    setGenerating(false);
  }
});

function showReportDialog(status) {
  if (!reportDialog) {
    // Fallback if the dialog is unavailable — at least navigate to history.
    resetWorkflow();
    setActiveTab("history");
    return;
  }
  const needsTap = status === "failed" || status === "blocked" ||
    status === "cancelled" || status === "ready";
  reportTitleEl.textContent = needsTap ? "Report Ready" : "Report Generated";
  reportDescEl.textContent = "Your inspection report has been created.";
  reportHintEl.textContent = describeDelivery(status);
  // When the report already saved automatically (desktop/Android), demote the
  // button so users don't tap it and trigger a duplicate download. It still
  // works as a manual "save again". When a tap is required, keep it prominent.
  if (reportDownloadBtn) {
    reportDownloadBtn.textContent = needsTap ? "Download / Share PDF" : "Save again";
  }
  openDialogSafely(reportDialog);
}

if (reportDownloadBtn) {
  reportDownloadBtn.addEventListener("click", async () => {
    if (!lastReport) return;
    reportDownloadBtn.disabled = true;
    const status = await deliverPdf(lastReport.blob, lastReport.filename);
    reportHintEl.textContent = describeDelivery(status);
    reportDownloadBtn.disabled = false;
  });
}
if (reportDoneBtn) {
  reportDoneBtn.addEventListener("click", () => {
    closeDialogSafely(reportDialog);
    resetWorkflow();
    setActiveTab("history");
  });
}

/* ============================================================================
   Signature pad
   ========================================================================== */

let isDrawing = false;
let isSigEmpty = true;
const sigCtx = signatureCanvas.getContext("2d");

function applySignatureStrokeStyle() {
  const dpr = window.devicePixelRatio || 1;
  sigCtx.strokeStyle = "#333333";
  sigCtx.lineWidth = 2.5 * dpr; // backing-store px; ≈2.5 CSS px on screen
  sigCtx.lineCap = "round";
  sigCtx.lineJoin = "round";
}

// Match the canvas backing store to its rendered size × devicePixelRatio so the
// captured signature is crisp and not horizontally distorted on phones (the
// canvas renders narrower than its 460px attribute on most screens).
function resizeSignatureCanvas() {
  if (!signatureCanvas || !sigCtx) return;
  const rect = signatureCanvas.getBoundingClientRect();
  if (!rect.width || !rect.height) return; // not laid out (e.g. on a hidden tab)
  const dpr = window.devicePixelRatio || 1;
  const w = Math.round(rect.width * dpr);
  const h = Math.round(rect.height * dpr);
  if (signatureCanvas.width === w && signatureCanvas.height === h) return; // no change → keep strokes
  signatureCanvas.width = w;  // assigning width/height also clears the canvas
  signatureCanvas.height = h;
  applySignatureStrokeStyle();
  isSigEmpty = true;
}

function initSignaturePad() {
  applySignatureStrokeStyle();

  signatureCanvas.addEventListener("mousedown", startDrawing);
  signatureCanvas.addEventListener("mousemove", draw);
  window.addEventListener("mouseup", stopDrawing);

  let sigResizeTimer = null;
  const onSigResize = () => {
    clearTimeout(sigResizeTimer);
    sigResizeTimer = setTimeout(resizeSignatureCanvas, 200);
  };
  window.addEventListener("resize", onSigResize);
  window.addEventListener("orientationchange", onSigResize);
  resizeSignatureCanvas();

  signatureCanvas.addEventListener("touchstart", (e) => {
    e.preventDefault();
    if (e.touches.length > 0) {
      const t = e.touches[0];
      signatureCanvas.dispatchEvent(new MouseEvent("mousedown", { clientX: t.clientX, clientY: t.clientY }));
    }
  }, { passive: false });

  signatureCanvas.addEventListener("touchmove", (e) => {
    e.preventDefault();
    if (e.touches.length > 0) {
      const t = e.touches[0];
      signatureCanvas.dispatchEvent(new MouseEvent("mousemove", { clientX: t.clientX, clientY: t.clientY }));
    }
  }, { passive: false });

  signatureCanvas.addEventListener("touchend", () => {
    signatureCanvas.dispatchEvent(new MouseEvent("mouseup", {}));
  });
}

function getMousePos(canvasDom, clientX, clientY) {
  const rect = canvasDom.getBoundingClientRect();
  return {
    x: (clientX - rect.left) * (canvasDom.width / rect.width),
    y: (clientY - rect.top) * (canvasDom.height / rect.height),
  };
}

function startDrawing(e) {
  isDrawing = true;
  isSigEmpty = false;
  sigCtx.beginPath();
  const pos = getMousePos(signatureCanvas, e.clientX, e.clientY);
  sigCtx.moveTo(pos.x, pos.y);
}

function draw(e) {
  if (!isDrawing) return;
  const pos = getMousePos(signatureCanvas, e.clientX, e.clientY);
  sigCtx.lineTo(pos.x, pos.y);
  sigCtx.stroke();
}

function stopDrawing() { isDrawing = false; }

function clearSignature() {
  sigCtx.clearRect(0, 0, signatureCanvas.width, signatureCanvas.height);
  isSigEmpty = true;
}

clearSignatureButton.addEventListener("click", clearSignature);

/* ============================================================================
   Navigation
   ========================================================================== */

btnNewInspection.addEventListener("click", () => {
  const fd = new FormData(form);
  const hasData = fd.get("productName") || fd.get("productNumber") || fd.get("inspectorName") || !isSigEmpty;
  if (hasData) {
    if (confirm("Clear current form details and start a new inspection?")) {
      resetWorkflow();
      setActiveTab("new");
    }
  } else {
    setActiveTab("new");
  }
});

btnViewHistory.addEventListener("click", () => setActiveTab("history"));

function setActiveTab(tab) {
  if (tab === "new") {
    btnNewInspection.classList.add("active");
    btnViewHistory.classList.remove("active");
    entryScreen.style.display = "block";
    checklistScreen.style.display = "block";
    photoScreen.style.display = "block";
    historyScreen.style.display = "none";
    if (!isCustomTime) startTimestampInterval();
    resizeSignatureCanvas(); // the canvas had no layout while hidden — size it now
  } else {
    btnNewInspection.classList.remove("active");
    btnViewHistory.classList.add("active");
    entryScreen.style.display = "none";
    checklistScreen.style.display = "none";
    photoScreen.style.display = "none";
    historyScreen.style.display = "block";
    stopTimestampInterval(); // no need to tick while off the entry screen
    renderHistory();
  }
}

/* ============================================================================
   History
   ========================================================================== */

function renderHistory() {
  const history = loadHistory();
  historyList.innerHTML = "";
  if (history.length === 0) return;

  history.forEach((record) => {
    if (!record || typeof record !== "object") return;
    const checklist = Array.isArray(record.checklist) ? record.checklist : [];
    const passedCount = checklist.filter((item) => item && item.checked).length;
    const totalCount = checklist.length;
    const passRate = totalCount > 0 ? Math.round((passedCount / totalCount) * 100) : 0;

    const card = document.createElement("article");
    card.className = "history-card";
    card.innerHTML = `
      <div class="history-card-header">
        <div>
          <h3 class="history-card-title">${escapeHtml(record.productName || "Unnamed Product")} ${record.inspectionType ? `[${escapeHtml(record.inspectionType)}]` : ""}</h3>
          <p class="history-card-subtitle">Result: <strong>${escapeHtml(record.inspectionResult || "N/A")}</strong> | AQL: ${escapeHtml(record.aql || "2.5")} | Inspector: ${escapeHtml(record.inspectorName || "N/A")}</p>
        </div>
        <div class="history-card-meta">
          <div>${escapeHtml(record.date || "")}</div>
          <div>${escapeHtml(record.timestamp || "")}</div>
        </div>
      </div>
      <div class="history-card-details">
        <div class="history-detail-item">Compliance: <span>${passedCount}/${totalCount} (${passRate}%) Passed</span></div>
        <div class="history-detail-item">Signature: <span>${record.signature ? "Signed" : "None"}</span></div>
        <div class="history-detail-item">Buyer: <span>${escapeHtml(record.buyerName || "N/A")}</span></div>
        <div class="history-detail-item">PO No.: <span>${escapeHtml(record.poNumber || "N/A")}</span></div>
      </div>
      <div class="history-card-actions">
        <button class="secondary-button view-pdf-btn" data-id="${escapeHtml(record.id)}" type="button">Download PDF</button>
        <button class="secondary-button delete-btn" data-id="${escapeHtml(record.id)}" type="button" style="border-color: #e5a9a9; color: #a94444;">Delete</button>
      </div>
    `;

    const dlBtn = card.querySelector(".view-pdf-btn");
    dlBtn.addEventListener("click", async () => {
      if (!jsPDFCtor()) { showToast("PDF engine still loading — try again shortly.", "error"); return; }
      dlBtn.disabled = true;
      const prev = dlBtn.textContent;
      dlBtn.textContent = "Preparing…";
      try {
        const { blob, filename } = await buildInspectionPdf(record, { historical: true });
        lastReport = { blob, filename };
        // iOS: saving must run inside a fresh gesture (the async build consumed
        // this tap's activation). Route through the dialog's Download button.
        if (isIOS) {
          showReportDialog("ready");
        } else {
          const status = await deliverPdf(blob, filename);
          showToast(describeDelivery(status), status === "failed" ? "error" : "info");
        }
      } catch (e) {
        console.error("History PDF failed:", e);
        showToast("Could not generate the PDF for this record.", "error");
      } finally {
        dlBtn.disabled = false;
        dlBtn.textContent = prev;
      }
    });

    card.querySelector(".delete-btn").addEventListener("click", () => {
      if (confirm(`Delete inspection record for ${record.productName || "Unnamed Product"}?`)) {
        deleteInspection(record.id);
      }
    });

    historyList.appendChild(card);
  });
}

function deleteInspection(id) {
  const history = loadHistory().filter((item) => item && item.id !== id);
  persistHistory(history);
  renderHistory();
}

function escapeHtml(value) {
  const str = value === null || value === undefined ? "" : String(value);
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/* ============================================================================
   Global error surfacing + service worker
   ========================================================================== */

window.addEventListener("error", (e) => {
  console.error("Unhandled error:", e.error || e.message);
});
window.addEventListener("unhandledrejection", (e) => {
  console.error("Unhandled rejection:", e.reason);
});

if ("serviceWorker" in navigator && window.isSecureContext) {
  // Reload once when an *updated* service worker takes control, so users pick up
  // a new deploy without a manual hard-refresh. We capture whether a controller
  // already existed at load time: on the very first install there is none (so we
  // must NOT reload), but on an update there is (so we reload exactly once).
  const hadControllerAtLoad = !!navigator.serviceWorker.controller;
  let swReloading = false;
  navigator.serviceWorker.addEventListener("controllerchange", () => {
    if (swReloading || !hadControllerAtLoad) return;
    swReloading = true;
    window.location.reload();
  });

  window.addEventListener("load", () => {
    navigator.serviceWorker.register("service-worker.js").catch((e) => {
      console.warn("Service worker registration failed:", e);
    });
  });
}

/* ============================================================================
   Init
   ========================================================================== */

// Prime the audio engine on the very first user interaction, so the shutter
// sound is ready even on browsers that block AudioContext until a gesture.
function primeAudioOnce() {
  unlockAudio();
  window.removeEventListener("pointerdown", primeAudioOnce);
  window.removeEventListener("touchstart", primeAudioOnce);
  window.removeEventListener("keydown", primeAudioOnce);
}

// If the user later grants camera access in site settings, clear the "denied"
// latch so the in-app camera is used again without needing a page reload.
function watchCameraPermission() {
  try {
    if (!navigator.permissions || !navigator.permissions.query) return;
    navigator.permissions.query({ name: "camera" }).then((status) => {
      const sync = () => { if (status.state === "granted") cameraPermissionDenied = false; };
      sync();
      status.onchange = sync;
    }).catch(() => { /* permission name unsupported (e.g. Safari) — ignore */ });
  } catch (e) { /* not supported — ignore */ }
}

function init() {
  form.reset();
  buildChecklist();
  checklistForm.reset();
  updateChecklistStatus();
  buildPhotoGroups();
  initSignaturePad();
  startTimestampInterval();
  watchCameraPermission();

  window.addEventListener("pointerdown", primeAudioOnce, { passive: true });
  window.addEventListener("touchstart", primeAudioOnce, { passive: true });
  window.addEventListener("keydown", primeAudioOnce);

  if (!cameraSupported() && !window.isSecureContext) {
    // Heads-up once, but the native-camera fallback still works.
    console.info("Insecure context: in-app camera disabled; native camera will be used.");
  }

  // ---- Contact Developer dialog ----
  const contactDialog = document.getElementById("contact-dialog");
  const contactClose = document.getElementById("contact-close");

  function openContactDialog() {
    if (contactDialog) openDialogSafely(contactDialog);
  }

  const contactDevBtn = document.getElementById("contact-dev-btn");
  if (contactDevBtn) contactDevBtn.addEventListener("click", openContactDialog);

  if (contactClose) {
    contactClose.addEventListener("click", () => {
      if (contactDialog) closeDialogSafely(contactDialog);
    });
  }

  if (contactDialog) {
    contactDialog.addEventListener("click", (e) => {
      if (e.target === contactDialog) closeDialogSafely(contactDialog);
    });
  }
}

init();
