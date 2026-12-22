/*
 * FS-05 synthetic fixture UI.
 *
 * WARNING: Local loopback synthetic preview only. NOT production code and
 * NOT reviewed for research use. Fabricated data and fixture-only session
 * cookie; no live service, external network or production authentication.
 */
(function () {
  "use strict";

  const FS = window.FSState;
  const appRoot = document.getElementById("app");
  if (!FS || !appRoot) {
    if (appRoot) {
      appRoot.textContent = "Synthetic fixture UI could not start.";
    }
    return;
  }

  const RT =
    window.FSRuntime && typeof window.FSRuntime.createRuntime === "function"
      ? window.FSRuntime.createRuntime(window.FS_RUNTIME_CONFIG)
      : null;
  if (!RT || !RT.ok) {
    document.body.classList.remove("surgeon");
    document.body.classList.add("auth-screen");
    appRoot.innerHTML =
      '<div class="card"><h2>Reviewer application unavailable</h2>' +
      '<p class="muted">The application configuration could not be loaded. Contact the study team.</p></div>';
    return;
  }
  const isFixture = RT.mode === "fixture";

  const SESSION_COOKIE = "fs_synthetic_session";
  const API_TASK = "/api/task";
  const API_CURRENT = "/api/current";
  const API_TASK_START = "/api/task?start=1";
  const API_RECONCILE = "/api/reconcile";
  const API_PROGRESS = "/api/progress";
  const API_SUBMIT = "/api/submit";
  const API_EVENTS = "/api/events";
  const CLIENT_CONTRACT_HEADER = "X-FS-Client-Contract";
  const CLIENT_CONTRACT_VERSION = "fs15-api-v2";
  const OUTDATED_CLIENT_MESSAGE = isFixture
    ? "This synthetic fixture UI is out of date with the local study backend. Update UI and backend together, then reload."
    : "This reviewer application is out of date with the study server. Update UI and server together, then reload.";
  const REQUEST_TIMEOUT_MS = 12000;
  const INSTALL_STORAGE_KEY = "fracturescore-onboarding-v1";
  const DISPLAY_NAME_STORAGE_KEY = "fs_reviewer_display_name_v1";
  const SETUP_PREFILL_STORAGE_KEY = "fs_reviewer_setup_prefill_v1";
  let installPrompt = null;
  let pendingServiceWorkerReload = false;
  let workspaceLoadingScene;

  const ui = {
    screen: "loading",
    tab: "home",
    task: null,
    scores: {},
    comment: "",
    reviewerName: "",
    welcomeDevice: "",
    viewer: { zoom: [], offsets: [], bright: 100, contrast: 100, active: 0 },
    viewerFrame: 0,
    progress: null,
    progressAvailable: false,
    pending: null,
    recoveryConfirmed: null,
    notice: null,
    busy: false,
    scoringSession: false,
    legacyTaskMode: false,
    previewAvailable: false,
    reconcileWarning: false,
    goalCelebrated: null,
    viewLoad: {},
    assetUrls: {},
    assetFailed: {},
    assetGeneration: 0,
    sessionEpoch: 0,
    loadError: "",
    loadErrorOrigin: "",
    setupMessage: "",
    namePrefill: "",
    transitionMessage: "",
    avatarScene: 0,
    telemetry: {
      sessionRef: null,
      seq: 0,
      openedAt: {},
      loaded: {},
      displayed: {},
      deviceCategory: null,
      lastPageHidden: false,
      flushFrame: 0,
    },
  };

  function esc(value) {
    return String(value).replace(/[&<>"']/g, function (character) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[character];
    });
  }

  function hasSelections() {
    const keys = Object.keys(ui.scores);
    for (let i = 0; i < keys.length; i++) {
      if (FS.isAnswered(ui.scores[keys[i]])) return true;
    }
    return false;
  }

  function hasDraft() {
    return hasSelections() || !!(ui.comment && ui.comment.trim());
  }

  function setLive(message) {
    const region = document.getElementById("liveRegion");
    if (region) region.textContent = message ? String(message) : "";
  }

  function bar(completed, assigned) {
    const raw = assigned ? (100 * completed) / assigned : 0;
    const width = Math.max(0, Math.min(100, raw));
    return '<div class="bar"><i style="width:' + width + '%"></i></div>';
  }

  // ===== Local display-name storage (no server PII changes) =====

  function storageGet(key) {
    try {
      if (typeof window.localStorage === "undefined") return null;
      return window.localStorage.getItem(key);
    } catch (error) {
      return null;
    }
  }

  function storageSet(key, value) {
    try {
      if (typeof window.localStorage === "undefined") return false;
      window.localStorage.setItem(key, value);
      return true;
    } catch (error) {
      return false;
    }
  }

  function storageRemove(key) {
    try {
      if (typeof window.localStorage === "undefined") return;
      window.localStorage.removeItem(key);
    } catch (error) {
      return;
    }
  }

  function loadStoredDisplayName() {
    if (isFixture) return "";
    const stored = storageGet(DISPLAY_NAME_STORAGE_KEY);
    const name = FS.sanitizeDisplayName(stored);
    return name || "";
  }

  function saveReviewerDisplayName(name) {
    const sanitized = FS.sanitizeDisplayName(name);
    if (!sanitized) return "";
    ui.reviewerName = sanitized;
    if (!isFixture) storageSet(DISPLAY_NAME_STORAGE_KEY, sanitized);
    return sanitized;
  }

  function clearInMemoryDisplayName() {
    ui.reviewerName = "";
  }

  function clearReviewerDisplayName() {
    clearInMemoryDisplayName();
    storageRemove(DISPLAY_NAME_STORAGE_KEY);
  }

  /*
   * Setup-only prefill from a personalized #name= link is kept under a
   * separate key. It must never overwrite or appear as a signed-in display
   * name; restore success and identity/session changes clear it.
   */
  function loadStoredSetupPrefill() {
    if (isFixture) return "";
    const stored = storageGet(SETUP_PREFILL_STORAGE_KEY);
    const name = FS.sanitizeDisplayName(stored);
    return name || "";
  }

  function saveSetupPrefill(name) {
    const sanitized = FS.sanitizeDisplayName(name);
    if (!sanitized) return "";
    ui.namePrefill = sanitized;
    if (!isFixture) storageSet(SETUP_PREFILL_STORAGE_KEY, sanitized);
    return sanitized;
  }

  function clearSetupPrefill() {
    ui.namePrefill = "";
    storageRemove(SETUP_PREFILL_STORAGE_KEY);
  }

  function currentDisplayName() {
    const progressName =
      ui.progressAvailable && ui.progress ? ui.progress.displayName : "";
    const storedName = ui.reviewerName || loadStoredDisplayName();
    return FS.resolveSignedInDisplayName(progressName, storedName);
  }

  function greetingText() {
    const name = currentDisplayName();
    if (!name) return "Welcome.";
    return "Welcome, " + name.replace(/\.+$/, "") + ".";
  }

  // ===== Welcome / install onboarding =====

  function isStandaloneDisplay() {
    try {
      if (
        typeof window.matchMedia === "function" &&
        window.matchMedia("(display-mode: standalone)").matches
      ) {
        return true;
      }
      return !!(window.navigator && window.navigator.standalone === true);
    } catch (error) {
      return false;
    }
  }

  function resolveOnboarding() {
    let requested = false;
    try {
      requested = new URLSearchParams(window.location.search).has("welcome");
    } catch (error) {
      requested = false;
    }
    if (requested) {
      // Remove the query before installation so a shortcut opens the app
      // itself, while preserving any #name= prefill fragment.
      if (window.history && typeof window.history.replaceState === "function") {
        try {
          window.history.replaceState(
            null,
            "",
            window.location.pathname + window.location.hash,
          );
        } catch (error) {
          // Best-effort query removal.
        }
      }
    }
    if (!requested) return { show: false, requested: false };
    if (storageGet(INSTALL_STORAGE_KEY)) return { show: false, requested: true };
    if (isStandaloneDisplay()) return { show: false, requested: true };
    return { show: true, requested: true };
  }

  function serviceWorkerReloadScreenIsSafe() {
    if (
      ui.screen === "welcome" ||
      ui.screen === "setup" ||
      ui.screen === "scoring" ||
      ui.screen === "loading" ||
      ui.screen === "transition" ||
      ui.screen === "goal" ||
      ui.screen === "caughtup"
    ) {
      return false;
    }
    return (
      ui.screen === "home" ||
      ui.screen === "progress" ||
      ui.screen === "profile" ||
      ui.screen === "loaderror"
    );
  }

  function serviceWorkerReloadHasFormFocus() {
    const active = typeof document !== "undefined" ? document.activeElement : null;
    if (!active) return false;
    const tag = active.tagName ? String(active.tagName).toUpperCase() : "";
    if (/^(INPUT|TEXTAREA|SELECT)$/.test(tag)) return true;
    if (typeof active.closest === "function" && active.closest("form")) return true;
    return false;
  }

  function maybeReloadForServiceWorkerUpdate() {
    if (!pendingServiceWorkerReload) return;
    if (ui.busy || ui.pending) return;
    if (!serviceWorkerReloadScreenIsSafe()) return;
    if (serviceWorkerReloadHasFormFocus()) return;
    pendingServiceWorkerReload = false;
    if (typeof window.location.reload === "function") {
      window.location.reload();
    }
  }

  function registerServiceWorker() {
    if (isFixture) return;
    if (
      typeof navigator === "undefined" ||
      !navigator ||
      !navigator.serviceWorker ||
      typeof navigator.serviceWorker.register !== "function"
    ) {
      return;
    }
    let hadController = !!navigator.serviceWorker.controller;
    try {
      if (typeof navigator.serviceWorker.addEventListener === "function") {
        navigator.serviceWorker.addEventListener("controllerchange", function () {
          if (!hadController) {
            hadController = true;
            return;
          }
          pendingServiceWorkerReload = true;
          maybeReloadForServiceWorkerUpdate();
        });
      }
      const registration = navigator.serviceWorker.register("./sw.js", {
        scope: "./",
        updateViaCache: "none",
      });
      if (registration && typeof registration.then === "function") {
        registration
          .then(function (reg) {
            if (reg && typeof reg.update === "function") {
              return reg.update();
            }
            return null;
          })
          .catch(function () {});
      }
    } catch (error) {
      // Service worker registration is best-effort; scoring works without it.
    }
  }

  // ===== Local relative fixture API transport =====

  async function apiRequest(path, options) {
    if (!isFixture) return RT.apiRequest(path, options || {});
    const opts = options || {};
    const headers = Object.assign({ Accept: "application/json" }, opts.headers || {});
    headers[CLIENT_CONTRACT_HEADER] = CLIENT_CONTRACT_VERSION;
    const controller = typeof AbortController === "function" ? new AbortController() : null;
    const timer = controller ? setTimeout(function () { controller.abort(); }, REQUEST_TIMEOUT_MS) : null;
    try {
      const response = await fetch(path, {
        method: opts.method || "GET",
        headers: headers,
        body: opts.body,
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        referrerPolicy: "no-referrer",
        signal: controller ? controller.signal : undefined,
      });
      const text = await response.text();
      let body = null;
      if (text) {
        try {
          body = JSON.parse(text);
        } catch (error) {
          body = null;
        }
      }
      return { status: response.status, body: body };
    } catch (error) {
      return { status: 0, body: null, networkError: true };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function currentTaskPath() {
    return ui.legacyTaskMode ? API_TASK : API_CURRENT;
  }

  function taskStartPath() {
    return ui.legacyTaskMode ? API_TASK : API_TASK_START;
  }

  function setFixtureCookie(token) {
    document.cookie =
      SESSION_COOKIE + "=" + encodeURIComponent(token) + "; Path=/; SameSite=Strict";
  }

  function clearFixtureCookie() {
    document.cookie = SESSION_COOKIE + "=; Path=/; Max-Age=0; SameSite=Strict";
  }

  function modeText(fixtureText, productionText) {
    return isFixture ? fixtureText : productionText;
  }

  function progressIsAuthoritative(progress) {
    return !isFixture && !!(progress && progress.authoritative === true);
  }

  function showOutdatedClientError() {
    revokeAssetUrls();
    ui.assetGeneration = (ui.assetGeneration || 0) + 1;
    ui.task = null;
    ui.scores = {};
    ui.comment = "";
    ui.viewLoad = {};
    ui.pending = null;
    ui.recoveryConfirmed = null;
    ui.notice = null;
    ui.busy = false;
    ui.transitionMessage = "";
    ui.loadError = OUTDATED_CLIENT_MESSAGE;
    ui.loadErrorOrigin = "boot";
    ui.screen = "loaderror";
    renderAll();
  }

  function handleRuntimeSessionChange(change) {
    if (isFixture || !change) return;
    if (change.type !== "signed_out" && change.type !== "identity_changed") return;
    // Cross-tab session changes clear only this tab's in-memory identity and
    // setup-only prefill; the shared display-name key may now belong to a
    // newly stored session in another tab, so do not delete it here.
    ui.namePrefill = "";
    clearSetupPrefill();
    clearInMemoryDisplayName();
    ui.sessionEpoch = (ui.sessionEpoch || 0) + 1;
    ui.progress = null;
    ui.progressAvailable = false;
    if (change.type === "signed_out" && ui.screen === "setup") {
      // The setup prefill may just have been cleared while its input is on
      // screen; re-render so the visible field no longer shows it.
      if (document.getElementById("reviewerName")) renderAll();
      return;
    }
    showSetup(
      change.type === "identity_changed"
        ? "Reviewer session changed. Sign in again."
        : "Your session ended. Sign in again.",
    );
  }

  function syncFixtureChrome() {
    const banner = document.getElementById("fixtureBanner");
    if (banner) banner.hidden = !isFixture;
    document.title = isFixture ? "FractureScore · Synthetic Fixture" : "FractureScore";
  }

  function handleUnauthorized(fixtureMessage) {
    if (isFixture) {
      clearFixtureCookie();
      ui.namePrefill = "";
      clearSetupPrefill();
      clearReviewerDisplayName();
      showSetup(
        fixtureMessage || "Fixture session unavailable. Enter the current fixture token.",
      );
      return;
    }
    let cleared = true;
    if (typeof RT.clearSessionIfMatchesCurrent === "function") {
      cleared = RT.clearSessionIfMatchesCurrent();
    } else {
      RT.clearSession();
    }
    if (!cleared) {
      // A newer cross-tab session was adopted; clear any setup-only prefill
      // and reload the signed-in display name from protected/session-local
      // storage (identity changes already cleared it in their handler).
      clearSetupPrefill();
      ui.reviewerName = loadStoredDisplayName();
      ui.sessionEpoch = (ui.sessionEpoch || 0) + 1;
      ui.progress = null;
      ui.progressAvailable = false;
      ui.transitionMessage = modeText(
        "Loading synthetic fixture preview…",
        "Loading reviewer workspace…",
      );
      ui.screen = "loading";
      renderAll();
      fetchInitial();
      return;
    }
    ui.namePrefill = "";
    clearSetupPrefill();
    clearReviewerDisplayName();
    showSetup("Your session ended. Sign in again.");
  }

  function revokeAssetUrls() {
    const urls = ui.assetUrls || {};
    const keys = Object.keys(urls);
    for (let i = 0; i < keys.length; i++) {
      const url = urls[keys[i]];
      if (url) {
        try {
          RT.revokeObjectUrl(url);
        } catch (error) {
          // Object URL cleanup is best-effort.
        }
      }
    }
    ui.assetUrls = {};
    ui.assetFailed = {};
  }

  async function fetchSignedAsset(url) {
    // Short-lived stage-scoped signed Storage URL; fetched directly, no bearer.
    try {
      const response = await fetch(url, {
        method: "GET",
        headers: { Accept: "image/*" },
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        referrerPolicy: "no-referrer",
      });
      if (response && response.status === 200 && typeof response.blob === "function") {
        return { ok: true, blob: await response.blob() };
      }
      return { ok: false, status: response ? response.status : 0, unauthorized: false };
    } catch (error) {
      return { ok: false, status: 0, unauthorized: false };
    }
  }

  async function loadAssetsForTask(task) {
    if (isFixture || !task || task.status !== "stage") return { ok: true };
    const generation = ui.assetGeneration;
    const results = await Promise.all(
      task.views.map(async function (view) {
        const result = /^https:\/\//i.test(view.url)
          ? await fetchSignedAsset(view.url)
          : await RT.fetchAsset(view.url);
        return { projection: view.projection, result: result };
      }),
    );
    if (ui.assetGeneration !== generation || ui.task !== task) {
      return { ok: true, stale: true };
    }
    let unauthorized = false;
    let allOk = true;
    for (let i = 0; i < results.length; i++) {
      const entry = results[i];
      const result = entry.result;
      if (result && result.ok && result.blob) {
        const objectUrl = RT.createObjectUrl(result.blob);
        if (objectUrl) {
          ui.assetUrls[entry.projection] = objectUrl;
        } else {
          ui.assetFailed[entry.projection] = true;
          allOk = false;
        }
      } else {
        if (result && result.unauthorized) unauthorized = true;
        ui.assetFailed[entry.projection] = true;
        allOk = false;
      }
    }
    return { ok: allOk, unauthorized: unauthorized };
  }

  // ===== Provisional non-blocking event telemetry =====

  function telemetryNow() {
    if (
      typeof performance === "object" &&
      performance &&
      typeof performance.now === "function"
    ) {
      return performance.now();
    }
    return Date.now();
  }

  function pageIsHidden() {
    return document.visibilityState === "hidden" || document.hidden === true;
  }

  function pageIsVisible() {
    if (pageIsHidden()) return false;
    return document.visibilityState === undefined || document.visibilityState === "visible";
  }

  function resetTelemetrySession() {
    if (
      ui.telemetry.flushFrame &&
      typeof window.cancelAnimationFrame === "function"
    ) {
      window.cancelAnimationFrame(ui.telemetry.flushFrame);
    }
    ui.telemetry.flushFrame = 0;
    ui.telemetry.sessionRef = null;
    ui.telemetry.seq = 0;
    ui.telemetry.openedAt = {};
    ui.telemetry.loaded = {};
    ui.telemetry.displayed = {};
    ui.telemetry.lastPageHidden = false;
  }

  function ensureTelemetry() {
    if (!ui.telemetry.sessionRef) {
      ui.telemetry.sessionRef = FS.generateSessionRef(window.crypto);
    }
    if (!ui.telemetry.deviceCategory) {
      const agent =
        typeof navigator === "object" && navigator && typeof navigator.userAgent === "string"
          ? navigator.userAgent
          : "";
      ui.telemetry.deviceCategory = FS.coarseDeviceCategory(agent);
    }
    return !!ui.telemetry.sessionRef;
  }

  function viewportSize() {
    const width = Math.round(Number(window.innerWidth));
    const height = Math.round(Number(window.innerHeight));
    if (!Number.isInteger(width) || !Number.isInteger(height)) return null;
    return { width: width, height: height };
  }

  function displaySnapshot(element) {
    if (!element || element.isConnected !== true) return null;
    const style =
      typeof window.getComputedStyle === "function" ? window.getComputedStyle(element) : null;
    const rect =
      typeof element.getBoundingClientRect === "function"
        ? element.getBoundingClientRect()
        : null;
    const rects =
      typeof element.getClientRects === "function" ? element.getClientRects().length : 0;
    const viewport = viewportSize() || { width: 0, height: 0 };
    return {
      pageVisible: pageIsVisible(),
      connected: element.isConnected === true,
      display: style ? style.display : "",
      visibility: style ? style.visibility : "",
      offsetParent: element.offsetParent !== null,
      rects: rects,
      rect: rect
        ? {
            top: rect.top,
            left: rect.left,
            right: rect.right,
            bottom: rect.bottom,
            width: rect.width,
            height: rect.height,
          }
        : null,
      viewport: viewport,
    };
  }

  function elementIsActuallyVisible(element) {
    return FS.isElementVisible(displaySnapshot(element));
  }

  function radiographViewElement(projection) {
    const views = document.querySelectorAll(".view");
    for (let i = 0; i < views.length; i++) {
      if (views[i].dataset && views[i].dataset.projection === projection) return views[i];
    }
    return null;
  }

  function radiographImageElement(view) {
    if (!view || typeof view.querySelector !== "function") return null;
    return view.querySelector("img");
  }

  function projectionImageIsActuallyVisible(projection) {
    const view = radiographViewElement(projection);
    const image = radiographImageElement(view);
    return FS.isImageDisplayed(displaySnapshot(view), displaySnapshot(image));
  }

  function scoringStageIsVisible() {
    const assessment = document.getElementById("assessment");
    const rating = document.querySelector(".rating-card");
    return elementIsActuallyVisible(assessment) || elementIsActuallyVisible(rating);
  }

  function sendTelemetryPayload(payload) {
    if (!payload) return;
    try {
      if (!isFixture) {
        RT.sendTelemetry(API_EVENTS, payload);
        return;
      }
      const request = fetch(API_EVENTS, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "X-FS-Client-Contract": CLIENT_CONTRACT_VERSION,
        },
        body: JSON.stringify(payload),
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        referrerPolicy: "no-referrer",
        keepalive: true,
      });
      if (request && typeof request.catch === "function") request.catch(function () {});
    } catch (error) {
      // Best-effort observation only; never show feedback or affect scoring.
    }
  }

  function telemetryElapsed(stage) {
    const opened = ui.telemetry.openedAt[stage];
    if (typeof opened !== "number") return null;
    return FS.clampElapsedMs(telemetryNow() - opened);
  }

  function sendStageTelemetry(eventType, projection) {
    try {
      const task = ui.task;
      if (!task || task.status !== "stage") return;
      if (!ensureTelemetry()) return;
      if (ui.telemetry.seq >= FS.MAX_CLIENT_SEQ) return;
      const clientEventId = FS.generateClientEventId(window.crypto);
      if (!clientEventId) return;
      const seq = ui.telemetry.seq + 1;
      const viewport = viewportSize();
      const payload = FS.buildTelemetryEvent({
        clientEventId: clientEventId,
        sessionRef: ui.telemetry.sessionRef,
        stage: task.stage,
        eventType: eventType,
        projection: projection,
        clientSeq: seq,
        elapsedMs: telemetryElapsed(task.stage),
        clientTime: new Date().toISOString(),
        deviceCategory: ui.telemetry.deviceCategory,
        viewportWidth: viewport ? viewport.width : undefined,
        viewportHeight: viewport ? viewport.height : undefined,
      });
      if (!payload) return;
      ui.telemetry.seq = seq;
      sendTelemetryPayload(payload);
    } catch (error) {
      return;
    }
  }

  function telemetryHasPending(task) {
    if (!task || task.status !== "stage") return false;
    return FS.hasPendingTelemetry(
      ui.telemetry.openedAt,
      ui.telemetry.loaded,
      ui.telemetry.displayed,
      task.stage,
      task.views,
    );
  }

  function flushTelemetryVisibility() {
    try {
      const task = ui.task;
      if (!task || task.status !== "stage" || ui.screen !== "scoring") return;
      if (!telemetryHasPending(task)) return;
      if (!pageIsVisible()) return;
      if (!scoringStageIsVisible()) return;
      if (!Object.prototype.hasOwnProperty.call(ui.telemetry.openedAt, task.stage)) {
        ui.telemetry.openedAt[task.stage] = telemetryNow();
        sendStageTelemetry("stage_opened", null);
      }
      for (let i = 0; i < task.views.length; i++) {
        const projection = task.views[i].projection;
        const key = task.stage + ":" + projection;
        if (!ui.telemetry.loaded[key] || ui.telemetry.displayed[key]) continue;
        if (!projectionImageIsActuallyVisible(projection)) continue;
        ui.telemetry.displayed[key] = true;
        sendStageTelemetry("image_displayed", projection);
      }
    } catch (error) {
      return;
    }
  }

  function requestTelemetryFlush() {
    try {
      const task = ui.task;
      if (!task || task.status !== "stage" || ui.screen !== "scoring") return;
      if (!telemetryHasPending(task)) return;
      if (ui.telemetry.flushFrame) return;
      if (typeof window.requestAnimationFrame !== "function") {
        flushTelemetryVisibility();
        return;
      }
      ui.telemetry.flushFrame = window.requestAnimationFrame(function () {
        ui.telemetry.flushFrame = 0;
        flushTelemetryVisibility();
      });
    } catch (error) {
      return;
    }
  }

  function beginStageTelemetry(task) {
    if (!task || task.status !== "stage") return;
    flushTelemetryVisibility();
    requestTelemetryFlush();
  }

  function recordImageDisplayed(projection) {
    const task = ui.task;
    if (!task || task.status !== "stage") return;
    let assigned = false;
    for (let i = 0; i < task.views.length; i++) {
      if (task.views[i].projection === projection) {
        assigned = true;
        break;
      }
    }
    if (!assigned) return;
    const key = task.stage + ":" + projection;
    ui.telemetry.loaded[key] = true;
    flushTelemetryVisibility();
  }

  function scoringTelemetryActive() {
    return !!(
      ui.screen === "scoring" &&
      ui.task &&
      ui.task.status === "stage" &&
      Object.prototype.hasOwnProperty.call(ui.telemetry.openedAt, ui.task.stage)
    );
  }

  function handleVisibilityChange() {
    const hidden = pageIsHidden();
    const transition = FS.visibilityTransition(ui.telemetry.lastPageHidden, hidden);
    ui.telemetry.lastPageHidden = hidden;
    try {
      if (hidden) {
        if (transition.eventType === "page_hidden" && scoringTelemetryActive()) {
          sendStageTelemetry("page_hidden", null);
        }
        return;
      }
      flushTelemetryVisibility();
      if (transition.eventType === "page_visible" && scoringTelemetryActive()) {
        sendStageTelemetry("page_visible", null);
      }
    } catch (error) {
      return;
    }
  }

  // ===== Task and participation state =====

  function applyTask(task) {
    revokeAssetUrls();
    ui.assetGeneration = (ui.assetGeneration || 0) + 1;
    ui.previewAvailable = false;
    ui.reconcileWarning = false;
    if (task.status === "stage") {
      ui.task = task;
      ui.scores = {};
      ui.comment = "";
      ui.viewLoad = FS.initialViewStates(task.views);
      ui.viewer = {
        zoom: task.views.map(function () { return 1; }),
        offsets: task.views.map(function () { return [0, 0]; }),
        bright: 100,
        contrast: 100,
        active: 0,
      };
    } else {
      ui.task = null;
      ui.scores = {};
      ui.comment = "";
      ui.viewLoad = {};
      ui.viewer = { zoom: [], offsets: [], bright: 100, contrast: 100, active: 0 };
    }
    ui.pending = null;
    ui.recoveryConfirmed = null;
    ui.notice = null;
  }

  async function fetchProgress(options) {
    const opts = options || {};
    const res = await apiRequest(API_PROGRESS);
    if (res.status === 401) {
      ui.progress = null;
      ui.progressAvailable = false;
      return { unauthorized: true };
    }
    if (res.status === 426) {
      ui.progress = null;
      ui.progressAvailable = false;
      return { outdated: true };
    }
    if (res.status === 200) {
      const progress = FS.sanitizeProgress(res.body, {
        expectedAuthoritative: !isFixture,
      });
      if (progress) {
        ui.progress = progress;
        ui.progressAvailable = true;
        // Non-lock loads seed an already-reached date so reload/recovery paths
        // do not replay the celebration; confirmed locks evaluate it once.
        if (opts.evaluateGoal) {
          return { ok: true, goalOutcome: evaluateGoalAfterProgress() };
        }
        seedGoalCelebrationFromProgress();
        return { ok: true };
      }
    }
    // Non-200, malformed or network/timeout responses leave progress
    // unavailable without blocking the caller's scoring flow.
    ui.progress = null;
    ui.progressAvailable = false;
    return { ok: false };
  }

  function currentDayKey() {
    try {
      return new Date().toISOString().slice(0, 10);
    } catch (error) {
      return "";
    }
  }

  // Prefer the authoritative server study_day. Only fixture previews without
  // that field fall back to the local UTC date; production never fabricates a
  // study day for celebration dedupe.
  function goalCelebrationDayKey() {
    if (ui.progressAvailable && ui.progress && ui.progress.studyDay) {
      return ui.progress.studyDay;
    }
    return isFixture ? currentDayKey() : "";
  }

  function seedGoalCelebrationFromProgress() {
    if (!ui.progressAvailable) return;
    const status = FS.dailyGoalStatus(ui.progress);
    if (!status.available || !status.reached) return;
    const key = FS.goalCelebrationKey(goalCelebrationDayKey(), status.goal);
    if (key) ui.goalCelebrated = key;
  }

  function evaluateGoalAfterProgress() {
    const outcome = FS.evaluateGoalCelebration(
      ui.progressAvailable ? ui.progress : null,
      ui.goalCelebrated,
      goalCelebrationDayKey(),
    );
    if (outcome.lastKey) ui.goalCelebrated = outcome.lastKey;
    return outcome;
  }

  async function refreshAvailabilityAfterGoal() {
    if (ui.legacyTaskMode) return { ok: true };
    const res = await apiRequest(API_CURRENT);
    if (res.status === 401) return { unauthorized: true };
    if (res.status === 426) return { outdated: true };
    if (
      res.status === 200 &&
      res.body &&
      typeof res.body === "object" &&
      !Array.isArray(res.body)
    ) {
      if (res.body.status === "available" || res.body.status === "complete") {
        ui.previewAvailable = res.body.status === "available";
        return { ok: true };
      }
      if (res.body.status === "stage") {
        ui.previewAvailable = true;
        return { ok: true };
      }
    }
    if (ui.progress && ui.progress.hasCurrentTask) ui.previewAvailable = true;
    return { ok: false };
  }

  async function reconcileExpiredAudit() {
    const res = await apiRequest(API_RECONCILE, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: "{}",
    });
    if (res.status === 401) return { unauthorized: true };
    if (res.status === 426) return { outdated: true };
    if (res.status !== 200) return { ok: false };
    return { ok: true };
  }

  async function retryReconcile() {
    if (ui.busy) return;
    const epoch = ui.sessionEpoch;
    ui.busy = true;
    const audit = await reconcileExpiredAudit();
    if (ui.sessionEpoch !== epoch) return;
    ui.busy = false;
    if (audit.unauthorized) {
      handleUnauthorized();
      return;
    }
    if (audit.outdated) {
      ui.loadError = OUTDATED_CLIENT_MESSAGE;
      ui.loadErrorOrigin = "boot";
      ui.screen = "loaderror";
      renderAll();
      return;
    }
    ui.reconcileWarning = !audit.ok;
    renderAll();
  }

  async function fetchInitial() {
    const epoch = ui.sessionEpoch;
    let res = await apiRequest(API_CURRENT);
    if (ui.sessionEpoch !== epoch) return;
    if (res.status === 404 || res.status === 405) {
      ui.legacyTaskMode = true;
      res = await apiRequest(API_TASK);
      if (ui.sessionEpoch !== epoch) return;
    } else {
      ui.legacyTaskMode = false;
    }
    if (res.status === 401) {
      handleUnauthorized(
        "Fixture session was not accepted. Enter a valid fixture token.",
      );
      return;
    }
    if (res.status === 426) {
      ui.loadError = OUTDATED_CLIENT_MESSAGE;
      ui.loadErrorOrigin = "boot";
      ui.screen = "loaderror";
      renderAll();
      return;
    }
    if (res.status !== 200) {
      ui.loadError = modeText(
        "Unable to load the synthetic fixture preview.",
        "Unable to load the reviewer workspace.",
      );
      ui.loadErrorOrigin = "boot";
      ui.screen = "loaderror";
      renderAll();
      return;
    }
    const summary =
      !ui.legacyTaskMode &&
      res.body &&
      typeof res.body === "object" &&
      !Array.isArray(res.body) &&
      (res.body.status === "available" || res.body.status === "complete");
    if (summary) {
      applyTask({ status: "complete" });
      ui.previewAvailable = res.body.status === "available";
      const audit = await reconcileExpiredAudit();
      if (ui.sessionEpoch !== epoch) return;
      if (audit.unauthorized) {
        handleUnauthorized();
        return;
      }
      if (audit.outdated) {
        ui.loadError = OUTDATED_CLIENT_MESSAGE;
        ui.loadErrorOrigin = "boot";
        ui.screen = "loaderror";
        renderAll();
        return;
      }
      ui.reconcileWarning = !audit.ok;
      const progress = await fetchProgress();
      if (ui.sessionEpoch !== epoch) return;
      if (progress && progress.unauthorized) {
        handleUnauthorized();
        return;
      }
      if (progress && progress.outdated) {
        showOutdatedClientError();
        return;
      }
      ui.tab = "home";
      ui.screen = "home";
      renderAll();
      window.scrollTo(0, 0);
      return;
    }
    const task = FS.sanitizeTask(res.body);
    if (!task) {
      ui.loadError = modeText(
        "The synthetic fixture response was not in the expected format.",
        "The study server response was not in the expected format.",
      );
      ui.loadErrorOrigin = "boot";
      ui.screen = "loaderror";
      renderAll();
      return;
    }
    applyTask(task);
    const progress = await fetchProgress();
    if (ui.sessionEpoch !== epoch) return;
    if (progress && progress.unauthorized) {
      handleUnauthorized();
      return;
    }
    if (progress && progress.outdated) {
      showOutdatedClientError();
      return;
    }
    ui.tab = "home";
    ui.screen = "home";
    renderAll();
    window.scrollTo(0, 0);
  }

  function showSetup(message) {
    ui.sessionEpoch = (ui.sessionEpoch || 0) + 1;
    revokeAssetUrls();
    ui.assetGeneration = (ui.assetGeneration || 0) + 1;
    ui.task = null;
    ui.scores = {};
    ui.comment = "";
    ui.viewLoad = {};
    ui.pending = null;
    ui.recoveryConfirmed = null;
    ui.notice = null;
    ui.busy = false;
    ui.scoringSession = false;
    ui.previewAvailable = false;
    ui.reconcileWarning = false;
    ui.goalCelebrated = null;
    ui.tab = "home";
    ui.transitionMessage = "";
    ui.loadError = "";
    ui.loadErrorOrigin = "";
    ui.setupMessage = message || "";
    resetTelemetrySession();
    ui.screen = "setup";
    setLive("");
    renderAll();
    window.scrollTo(0, 0);
  }

  // ===== Rendering =====

  function renderAll() {
    syncFixtureChrome();
    const reviewerScreens = [
      "home",
      "progress",
      "profile",
      "scoring",
      "goal",
      "caughtup",
      "transition",
      "loaderror",
    ];
    document.body.classList.toggle("surgeon", reviewerScreens.indexOf(ui.screen) !== -1);
    const workspaceLoading = !isFixture && ui.screen === "loading";
    document.body.classList.toggle("workspace-loading", workspaceLoading);
    if (!workspaceLoading) workspaceLoadingScene = undefined;
    document.body.classList.toggle(
      "auth-screen",
      ui.screen === "setup" || ui.screen === "welcome",
    );
    const headerLabel = document.getElementById("headerLabel");
    if (headerLabel) {
      headerLabel.textContent =
        ui.screen === "setup" || ui.screen === "welcome" || ui.screen === "loading"
          ? ""
          : isFixture
            ? "Synthetic fixture"
            : "";
    }
    renderNav(["home", "progress", "profile", "caughtup"].indexOf(ui.screen) !== -1);

    let result;
    if (ui.screen === "welcome") result = renderWelcome();
    else if (ui.screen === "setup") result = renderSetup();
    else if (ui.screen === "loading") result = isFixture ? renderTransition() : renderWorkspaceLoading();
    else if (ui.screen === "transition") result = renderTransition();
    else if (ui.screen === "loaderror") result = renderLoadError();
    else if (ui.screen === "home") result = renderHome();
    else if (ui.screen === "progress") result = renderProgress();
    else if (ui.screen === "profile") result = renderProfile();
    else if (ui.screen === "goal") result = renderGoalReached();
    else if (ui.screen === "caughtup") result = renderCaughtUp();
    else if (ui.screen === "scoring") result = renderScoring();
    else result = renderHome();
    maybeReloadForServiceWorkerUpdate();
    return result;
  }

  function renderNav(show) {
    const nav = document.getElementById("reviewNav");
    if (!nav) return;
    nav.hidden = !show;
    if (!show) {
      nav.innerHTML = "";
      return;
    }
    const icons = {
      home: '<path d="m3 10 9-7 9 7v10H3z M9 20v-7h6v7"/>',
      progress: '<path d="M4 20V10m8 10V4m8 16v-7"/>',
      profile: '<circle cx="12" cy="8" r="4"/><path d="M4 21v-2a8 8 0 0 1 16 0v2"/>',
    };
    const labels = ["Home", "Progress", "Profile"];
    nav.innerHTML = ["home", "progress", "profile"]
      .map(
        function (tab, index) {
          return (
            '<button type="button" data-tab="' +
            tab +
            '" class="' +
            (ui.tab === tab ? "active" : "") +
            '"><svg viewBox="0 0 24 24">' +
            icons[tab] +
            "</svg>" +
            labels[index] +
            "</button>"
          );
        },
      )
      .join("");
  }

  function consumeNamePrefillFragment() {
    if (isFixture) return "";
    let fragmentName = "";
    if (!ui.namePrefill && window.location && window.location.hash) {
      try {
        const runtimeApi = window.FSRuntime;
        if (runtimeApi && typeof runtimeApi.parseNamePrefillFragment === "function") {
          fragmentName =
            runtimeApi.parseNamePrefillFragment(window.location.hash) || "";
        }
      } catch (error) {
        fragmentName = "";
      }
      if (fragmentName) ui.namePrefill = fragmentName;
    }
    if (
      window.location &&
      window.location.hash &&
      window.history &&
      typeof window.history.replaceState === "function"
    ) {
      try {
        window.history.replaceState(
          null,
          "",
          window.location.pathname + window.location.search,
        );
      } catch (error) {
        // Best-effort fragment removal; the fragment is never sent to a server.
      }
    }
    return ui.namePrefill;
  }

  const shareIcon =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8"><path d="M12 15V2m-5 5 5-5 5 5M7 10H4v12h16V10h-3"/></svg>';
  const iosSteps = [
    [
      "Open the Share menu",
      "In Safari, tap the Share icon. On some versions, open the More (…) menu first.",
    ],
    ["Add to Home Screen", "Scroll down in the Share menu and tap Add to Home Screen."],
    [
      "Confirm installation",
      "Keep the name FractureScore. If shown, enable Open as Web App, then tap Add.",
    ],
    ["Open FractureScore", "Return to your Home screen and tap the FractureScore icon."],
  ];

  function renderWelcome() {
    const art = [
      '<div class="mock-address">auveenhajar.github.io</div><div class="mock-page"><div class="mini-brand">◈</div><b>FractureScore</b></div><div class="mock-toolbar"><span>‹</span><span>›</span><span class="tap-target">' +
        shareIcon +
        "</span><span>▢</span></div>",
      '<div class="mock-page"><div class="mini-brand">◈</div><b>FractureScore</b></div><div class="mock-sheet"><div class="handle"></div><div class="mock-line">Copy</div><div class="mock-line">Add Bookmark</div><div class="mock-line tap-target">Add to Home Screen <b>⊞</b></div></div>',
      '<div class="mock-top"><span>Cancel</span><b class="tap-target">Add</b></div><h3>Add to Home Screen</h3><div class="mock-line"><div class="mini-brand">◈</div> FractureScore</div><div class="mock-line">Open as Web App <span>●</span></div>',
      '<div class="mock-home"><div class="home-icon tap-target"><img src="icon.png" alt=""><small>FractureScore</small></div></div>',
    ];
    let body;
    if (!ui.welcomeDevice) {
      body =
        '<h2>FractureScore</h2><p class="muted">Independent fracture healing assessments, wherever you are.</p>' +
        '<h3 class="install-heading">Install on your phone</h3>' +
        '<button class="role-choice" type="button" data-action="welcome-device" data-device="iphone"><b>iPhone</b><small>Install using Safari</small><span>→</span></button>' +
        '<button class="role-choice" type="button" data-action="welcome-device" data-device="android"><b>Android</b><small>Install using Chrome</small><span>→</span></button>';
    } else if (ui.welcomeDevice === "iphone") {
      body =
        '<button class="install-back" type="button" data-action="welcome-device" data-device="">← Choose device</button>' +
        "<h2>Install on iPhone</h2><p class=\"muted\">Follow these four steps in Safari.</p>" +
        iosSteps
          .map(function (step, index) {
            return (
              '<section class="install-card"><small>STEP ' +
              (index + 1) +
              " OF 4</small><h3>" +
              esc(step[0]) +
              '</h3><p class="muted">' +
              esc(step[1]) +
              '</p><div class="phone-demo" aria-hidden="true">' +
              art[index] +
              "</div></section>"
            );
          })
          .join("");
    } else {
      body =
        '<button class="install-back" type="button" data-action="welcome-device" data-device="">← Choose device</button>' +
        "<h2>Install on Android</h2>" +
        '<button class="primary auth-button" type="button" data-action="install-android">Install FractureScore ↓</button>' +
        '<div id="androidFallback" class="install-steps" hidden>Open Chrome’s ⋮ menu, choose <b>Install app</b> or <b>Add to Home screen</b>, then confirm.</div>' +
        '<p id="installStatus" role="status"></p>';
    }
    appRoot.innerHTML =
      '<section class="auth-shell install-shell"><div class="auth-brand">◈</div>' +
      body +
      "</section>";
  }

  function finishWelcome() {
    safeSetStorage(INSTALL_STORAGE_KEY, "1");
    ui.welcomeDevice = "";
    if (ui.screen !== "welcome") return;
    if (isFixture) {
      ui.transitionMessage = "Loading synthetic fixture preview…";
      ui.screen = "loading";
      renderAll();
      fetchInitial();
      return;
    }
    ui.transitionMessage = "Loading reviewer workspace…";
    ui.screen = "loading";
    renderAll();
    restoreReviewerSession();
  }

  function safeSetStorage(key, value) {
    return storageSet(key, value);
  }

  async function installAndroid() {
    if (!installPrompt) {
      const fallback = document.getElementById("androidFallback");
      if (fallback) fallback.hidden = false;
      return;
    }
    const prompt = installPrompt;
    installPrompt = null;
    try {
      await prompt.prompt();
      const choice = await prompt.userChoice;
      const status = document.getElementById("installStatus");
      if (choice && choice.outcome === "accepted") {
        safeSetStorage(INSTALL_STORAGE_KEY, "1");
        if (status) status.textContent = "Open FractureScore from your home screen.";
      } else if (status) {
        status.textContent =
          "Installation cancelled. You can try again using the Chrome menu.";
      }
    } catch (error) {
      const fallback = document.getElementById("androidFallback");
      if (fallback) fallback.hidden = false;
    }
  }

  function handleBeforeInstallPrompt(event) {
    if (event && typeof event.preventDefault === "function") event.preventDefault();
    installPrompt = event || null;
  }

  function handleAppInstalled() {
    safeSetStorage(INSTALL_STORAGE_KEY, "1");
    const status = document.getElementById("installStatus");
    if (status) status.textContent = "Open FractureScore from your home screen.";
    if (ui.screen === "welcome") finishWelcome();
  }

  function renderSetup() {
    const message = ui.setupMessage
      ? '<p id="setupError" class="note-bubble" role="alert">' + esc(ui.setupMessage) + "</p>"
      : "";
    if (!isFixture) {
      const namePrefill =
        consumeNamePrefillFragment() || loadStoredSetupPrefill() || "";
      appRoot.innerHTML =
        '<section class="auth-shell"><div class="auth-brand">◈</div>' +
        "<h2>Reviewer Sign-In</h2>" +
        message +
        '<form id="reviewerLoginForm"><label for="reviewerName">Reviewer Name' +
        '<input id="reviewerName" type="text" autocomplete="username" spellcheck="false" maxlength="200" required ' +
        'placeholder="Dr. Johnny Appleseed" value="' +
        esc(namePrefill) +
        '"></label>' +
        '<label for="reviewerAccessKey">Access Key' +
        '<input id="reviewerAccessKey" type="password" autocomplete="current-password" spellcheck="false" maxlength="256" required></label>' +
        '<button class="primary auth-button" type="submit">Sign in →</button></form></section>';
      const form = document.getElementById("reviewerLoginForm");
      if (form) form.addEventListener("submit", handleReviewerLoginSubmit);
      return;
    }
    appRoot.innerHTML =
      '<section class="auth-shell"><div class="auth-brand">◈</div>' +
      "<h2>Synthetic fixture session</h2>" +
      '<p class="muted">Isolated local loopback preview. This is not a login to any real service.</p>' +
      '<div class="warning"><b>FIXTURE TOKEN WARNING — NOT PRODUCTION AUTHENTICATION.</b> ' +
      "Paste only the fabricated token printed by the local loopback synthetic adapter. " +
      "It is stored as a fixture-only browser cookie for local relative requests; " +
      "do not use real credentials, clinical data, deployed hosts or external networks.</div>" +
      message +
      '<form id="fixtureForm"><label for="fixtureToken">Fixture session token' +
      '<input id="fixtureToken" type="password" autocomplete="off" spellcheck="false" maxlength="256" required ' +
      'placeholder="Fabricated token from loopback server output"></label>' +
      '<button class="primary auth-button" type="submit">Open fixture session →</button></form>' +
      '<p class="fixture-note">Not reviewed for research use · fabricated fixtures only.</p></section>';
    const form = document.getElementById("fixtureForm");
    if (form) form.addEventListener("submit", handleFixtureSubmit);
  }

  function renderWorkspaceLoading() {
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    workspaceLoadingScene ??= 1 + Math.floor(Math.random() * 4);
    appRoot.innerHTML =
      '<div class="workspace-loader" role="status"><div aria-hidden="true">' +
      surgeonArt(reduceMotion ? 0 : workspaceLoadingScene) +
      '</div><p>Loading<span class="loading-dots" aria-hidden="true">...</span></p></div>';
  }

  function renderTransition() {
    const title = ui.transitionMessage || "Loading…";
    appRoot.innerHTML =
      '<div class="card"><h3>' +
      esc(title) +
      '</h3><p class="muted">' +
      modeText("Synthetic fixture preview.", "Reviewer workspace.") +
      "</p></div>";
  }

  function renderLoadError() {
    const fallback = modeText(
      "Unable to load the synthetic fixture preview.",
      "Unable to load the reviewer workspace.",
    );
    const note = modeText(
      "Synthetic fixture preview only. This screen does not confirm any response was saved.",
      "This screen does not confirm any response was saved.",
    );
    const clearLabel = modeText("Clear fixture session", "Sign out");
    appRoot.innerHTML =
      '<div class="card"><h2>' +
      esc(ui.loadError || fallback) +
      '</h2><p class="muted">' +
      esc(note) +
      "</p>" +
      '<div class="actions"><button type="button" class="primary workspace-action" data-action="retry-load">Retry loading</button>' +
      '<button type="button" class="workspace-action" data-action="clear-session">' +
      esc(clearLabel) +
      "</button></div></div>";
  }

  function renderHome() {
    const progress = ui.progressAvailable ? ui.progress : null;
    const goalStatus = FS.dailyGoalStatus(progress);
    const hasTask = !!(ui.task && ui.task.status === "stage") || ui.previewAvailable;
    const started = !!(progress && progress.completedTasks > 0);
    const startLabel = started ? "Continue Scoring →" : "Start Scoring →";
    const startButton = hasTask
      ? '<button class="primary start" type="button" data-action="start">' + startLabel + "</button>"
      : '<button class="primary start" type="button" disabled>' +
        modeText("No fixture assessments currently available", "No assessments currently available") +
        "</button>";
    let goalCard;
    if (progress && goalStatus.available) {
      if (!goalStatus.hasGoal) {
        goalCard =
          '<div class="card"><p class="muted">No recommended daily goal is set. Eligible assessments remain available without a daily cap.</p></div>';
      } else {
        const tagText = goalStatus.reached
          ? "Daily goal reached!"
          : goalStatus.percent + "% of daily goal";
        goalCard =
          '<div class="card"><div class="row"><b>Today\'s assessments</b><span class="tag">' +
          esc(tagText) +
          '</span></div><div class="metric" style="margin-top:8px">' +
          goalStatus.completed +
          "/" +
          goalStatus.goal +
          '</div><p class="muted">assessments completed today</p>' +
          bar(goalStatus.completed, goalStatus.goal) +
          "</div>";
      }
    } else if (progress) {
      goalCard =
        '<div class="card"><p class="muted">' +
        esc(
          modeText(
            "Daily progress is not provided by this fixture.",
            "Daily progress is unavailable right now.",
          ),
        ) +
        "</p></div>";
    } else {
      goalCard =
        '<div class="card"><p class="muted">' +
        esc(
          modeText(
            "Non-authoritative fixture participation preview is unavailable right now.",
            "Daily progress is unavailable right now.",
          ),
        ) +
        "</p></div>";
    }
    let streakCard = "";
    if (progress && Number.isInteger(progress.streakDays)) {
      const phrases = progress.streakDays
        ? ["You’re on a roll.", "Consistency looks good on you.", "Keep that fire burning."]
        : progress.completedTasks
          ? ["A fresh spark starts today.", "Even the best fires need rekindling.", "Time to reignite."]
          : ["Every fire starts with a spark.", "Ready to light the first flame.", "One assessment is all it takes."];
      const phrase = phrases[Math.floor(Date.now() / 86400000) % phrases.length];
      streakCard =
        '<div class="card streak">' +
        fireArt(progress.streakDays) +
        "<div><h3>" +
        progress.streakDays +
        ' day streak</h3><p class="muted">' +
        esc(phrase) +
        "</p></div></div>";
    }
    const reconcileCard = ui.reconcileWarning
      ? '<div class="card"><b>Expiry check</b>' +
        '<p class="muted" style="margin-top:8px">Expiry check could not be confirmed. Your assessment list may be out of date.</p>' +
        '<div class="actions"><button type="button" class="workspace-action" data-action="retry-reconcile">Retry expiry check</button></div></div>'
      : "";
    const fixtureNote = isFixture
      ? '<p class="fixture-note">Synthetic fixture preview — non-authoritative fixture data, not research progress.</p>'
      : "";
    appRoot.innerHTML =
      '<div class="welcome"><h2>' +
      esc(greetingText()) +
      "</h2></div>" +
      startButton +
      reconcileCard +
      streakCard +
      goalCard +
      fixtureNote;
  }

  function renderProgress() {
    const progress = ui.progressAvailable ? ui.progress : null;
    const authoritative = progressIsAuthoritative(progress);
    let body;
    if (progress) {
      const totalLabel = authoritative
        ? "Total Assessments Completed"
        : "Total Assessments Completed (fixture)";
      body =
        '<div class="progress-tiles"><div class="card progress-tile">' +
        statArt("clipboard") +
        "<div><small>" +
        esc(totalLabel) +
        '</small><div class="metric">' +
        progress.completedTasks +
        "</div></div></div></div>" +
        '<div class="card"><div class="row"><b>Overall progress</b></div>' +
        bar(progress.completedTasks, progress.assignedTasks) +
        '<p class="muted">' +
        esc(
          modeText(
            progress.completedTasks +
              " / " +
              progress.assignedTasks +
              " fixture assessments",
            progress.completedTasks + " / " + progress.assignedTasks + " assessments",
          ),
        ) +
        '</p><p class="muted">Every completed assessment counts.</p></div>';
    } else {
      body =
        '<div class="card">' +
        esc(
          modeText(
            "Fixture participation preview is unavailable right now.",
            "Progress is unavailable right now.",
          ),
        ) +
        "</div>";
    }
    const fixtureNote = isFixture
      ? '<p class="fixture-note">Synthetic fixture preview — non-authoritative fixture data, not research progress.</p>'
      : "";
    appRoot.innerHTML = '<h2 class="progress-heading">Progress</h2>' + body + fixtureNote;
  }

  function renderProfile() {
    const displayName = currentDisplayName();
    const title = isFixture
      ? displayName || "Synthetic fixture session"
      : displayName || "Physician Reviewer";
    const subtitle = isFixture
      ? "Physician Reviewer · Fixture preview"
      : "Physician Reviewer";
    const signOutLabel = modeText("Clear fixture session", "Sign out");
    const fixtureWarning = isFixture
      ? '<div class="card"><b>Fixture warning</b><p class="muted" style="margin-top:8px">' +
        "This local synthetic preview is not production software and has not been reviewed for research use. " +
        "Fabricated fixtures only; no live service, credentials, clinical data or real participant information.</p></div>"
      : "";
    appRoot.innerHTML =
      '<div class="card profile-card"><button id="avatarButton" type="button" class="avatar-button" ' +
      'data-action="cycle-avatar" aria-label="Change surgeon animation">' +
      surgeonArt() +
      "</button><h2>" +
      esc(title) +
      '</h2><p class="muted">' +
      esc(subtitle) +
      "</p>" +
      '<button type="button" class="profile-signout" data-action="clear-session">' +
      '<svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="2">' +
      '<path d="M10 17l5-5-5-5m5 5H3m9-8h7v16h-7"/></svg> ' +
      esc(signOutLabel) +
      "</button></div>" +
      fixtureWarning;
  }

  function renderCaughtUp() {
    const note = isFixture
      ? '<p class="fixture-note">Synthetic fixture preview — non-authoritative fixture data.</p>'
      : "";
    appRoot.innerHTML =
      '<div class="card"><h2>Review workspace</h2>' +
      note +
      '<button type="button" class="primary" data-action="finish-day">Finish for today</button></div>';
  }

  function renderGoalReached() {
    const status = FS.dailyGoalStatus(ui.progressAvailable ? ui.progress : null);
    if (!status.available || !status.reached) {
      ui.screen = "home";
      return renderHome();
    }
    const extraCopy =
      status.extra > 0
        ? " You have completed " +
          status.extra +
          " beyond the daily goal — extra participation is always welcome."
        : " There is no cap — you can keep scoring while assessments are available.";
    const fixtureNote = isFixture
      ? '<p class="fixture-note">Synthetic fixture preview only — non-authoritative fixture data, not research progress.</p>'
      : "";
    appRoot.innerHTML =
      '<div class="card streak goal-card">' +
      fireArt(status.completed) +
      "<div><h2>Daily goal reached!</h2>" +
      "<p>Congratulations! You completed " +
      status.completed +
      " / " +
      status.goal +
      ' assessments today.</p><p class="muted">' +
      esc(extraCopy.trim()) +
      "</p></div></div>" +
      '<div class="card"><div class="row"><b>Today\'s assessments</b>' +
      '<span class="tag">Daily goal reached!</span></div>' +
      bar(status.completed, status.goal) +
      '<p class="muted">' +
      status.completed +
      "/" +
      status.goal +
      " assessments completed today</p>" +
      fixtureNote +
      "</div>" +
      '<div class="actions">' +
      '<button type="button" class="primary" data-action="continue-scoring">Continue scoring →</button>' +
      '<button type="button" class="workspace-action" data-action="finish-day">Finish for today</button>' +
      "</div>";
    setLive(
      "Daily goal reached! " + status.completed + " of " + status.goal + " assessments completed today.",
    );
  }

  function renderScoring() {
    const task = ui.task;
    if (!task || task.status !== "stage") {
      ui.screen = "home";
      return renderHome();
    }
    const views = task.views;
    ui.viewLoad = FS.initialViewStates(views);
    const twoViews = views.length === 2;
    const toggle = twoViews
      ? '<div class="radiograph-toggle" role="group" aria-label="Radiograph view">' +
        views
          .map(
            function (view, index) {
              const label = view.projection === "AP" ? "AP view" : "Lateral view";
              return (
                '<button type="button" data-action="select-view" data-index="' +
                index +
                '" aria-pressed="' +
                (index === 0) +
                '">' +
                label +
                "</button>"
              );
            },
          )
          .join("") +
        "</div>"
      : "";
    const panels = views
      .map(
        function (view, index) {
          const label = view.projection === "AP" ? "AP" : "Lateral";
          const assetSrc = isFixture
            ? view.url
            : (ui.assetUrls && ui.assetUrls[view.projection]) || "";
          const altText = isFixture
            ? label + " view (fabricated synthetic image)"
            : label + " view";
          return (
            '<div class="radiograph-panel ' +
            (index === 0 ? "current-view" : "") +
            '" data-projection="' +
            esc(view.projection) +
            '"><div class="view" data-i="' +
            index +
            '" data-projection="' +
            esc(view.projection) +
            '"><img draggable="false" alt="' +
            esc(altText) +
            '"' +
            (assetSrc ? ' src="' + esc(assetSrc) + '"' : "") +
            '><span class="view-message" role="status">Loading ' +
            label +
            ' image…</span></div>' +
            '<p style="text-align:center;margin:8px">' +
            label +
            " view</p></div>"
          );
        },
      )
      .join("");

    appRoot.innerHTML =
      '<div class="row scoring-toolbar" style="margin-bottom:16px">' +
      '<button type="button" class="workspace-action" data-action="back-home">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="m12 19-7-7 7-7M5 12h14"/></svg> Back to home</button>' +
      "<b>" +
      esc(modeText("Fixture preview · not authoritative", "Reviewer workspace")) +
      "</b></div>" +
      '<div class="card" id="assessment"><div class="row"><h3>Assessment</h3></div>' +
      toggle +
      '<div class="grid radiograph-grid">' +
      panels +
      "</div>" +
      '<div id="assetError" class="note-bubble" role="status" hidden>' +
      "<span>" +
      esc(
        modeText(
          "One or more synthetic images could not be loaded. Scoring and submission stay disabled until you reload the assessment.",
          "One or more images could not be loaded. Scoring and submission stay disabled until you reload the assessment.",
        ),
      ) +
      "</span> " +
      '<button type="button" class="workspace-action" data-action="reload-task">Reload assessment</button></div>' +
      '<div class="row viewer-controls">' +
      '<label class="zoom-control">Zoom <input id="zoomControl" type="range" min="1" max="4" step=".01" value="' +
      (ui.viewer.zoom[0] || 1) +
      '"></label>' +
      '<label>Brightness <input id="brightnessControl" type="range" min="40" max="180" value="' +
      ui.viewer.bright +
      '"></label>' +
      '<label>Contrast <input id="contrastControl" type="range" min="40" max="200" value="' +
      ui.viewer.contrast +
      '"></label>' +
      '<button type="button" class="workspace-action" data-action="reset-view">' +
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
      '<path d="M3 12a9 9 0 1 1 2.6 6.4M3 12V5m0 7h7"/></svg> Reset view</button>' +
      "</div></div>" +
      '<div class="card rating-card"><div id="scoring"></div>' +
      '<div class="comment-field" id="commentField"><label class="note-label" id="commentLabel" for="comment">Comments (optional).</label>' +
      '<textarea id="comment" name="comment" rows="3" maxlength="' +
      FS.MAX_COMMENT_LENGTH +
      '" placeholder="Image quality or scoring concern">' +
      esc(ui.comment || "") +
      '</textarea><p id="commentHelp" class="note-bubble" role="status" hidden>' +
      "Please explain why the selected cortex or cortices cannot be scored.</p></div>" +
      '<div id="submitNotice" class="warning" role="status" hidden></div>' +
      '<div class="row rating-footer" style="margin-top:16px"><div id="scoringStatus" class="muted"></div>' +
      '<button id="submit" type="button" class="primary" data-action="submit">Submit &amp; next →</button></div>' +
      "</div>";

    beginStageTelemetry(task);
    document.querySelectorAll(".view").forEach(bindRadiographViewer);
    document.querySelectorAll(".view img").forEach(function (img) {
      const viewEl = img.parentElement;
      const projection = viewEl ? viewEl.dataset.projection : "";
      const report = function (loaded) {
        const view = viewElement(projection);
        if (!view || view.querySelector("img") !== img) return;
        if (loaded) markViewLoaded(projection);
        else markViewFailed(projection);
      };
      img.addEventListener("load", function () {
        report(true);
      });
      img.addEventListener("error", function () {
        report(false);
      });
      if (img.complete) {
        if (isFixture || img.getAttribute("src")) report(img.naturalWidth > 0);
      }
    });
    if (!isFixture) {
      views.forEach(function (view) {
        if (ui.assetFailed && ui.assetFailed[view.projection]) {
          markViewFailed(view.projection);
        }
      });
    }
    const zoomInput = document.getElementById("zoomControl");
    if (zoomInput) {
      zoomInput.addEventListener("input", function (event) {
        setViewerZoom(Number(event.target.value));
      });
    }
    const brightnessInput = document.getElementById("brightnessControl");
    if (brightnessInput) {
      brightnessInput.addEventListener("input", function (event) {
        ui.viewer.bright = Number(event.target.value);
        updateView();
      });
    }
    const contrastInput = document.getElementById("contrastControl");
    if (contrastInput) {
      contrastInput.addEventListener("input", function (event) {
        ui.viewer.contrast = Number(event.target.value);
        updateView();
      });
    }
    const commentInput = document.getElementById("comment");
    if (commentInput) {
      commentInput.value = ui.comment || "";
      commentInput.addEventListener("input", function (event) {
        ui.comment = event.target.value;
        syncCommentField();
        syncSubmitButton();
      });
    }
    syncAssetErrorBanner();
    renderScoringNotice();
    drawScores();
    updateView();
  }

  function currentViews() {
    return ui.task && ui.task.status === "stage" ? ui.task.views : [];
  }

  function imagesLoaded() {
    return !!(ui.task && ui.task.status === "stage" && FS.allViewsLoaded(ui.viewLoad, ui.task.views));
  }

  function syncAssetErrorBanner() {
    const box = document.getElementById("assetError");
    if (!box) return;
    box.hidden = !FS.anyViewError(ui.viewLoad, currentViews());
  }

  function viewElement(projection) {
    const views = currentViews();
    for (let i = 0; i < views.length; i++) {
      if (views[i].projection === projection) {
        return document.querySelector('.view[data-projection="' + projection + '"]');
      }
    }
    return null;
  }

  function markViewLoaded(projection) {
    if (!ui.task || ui.task.status !== "stage") return;
    if (ui.viewLoad[projection] === "error") return;
    ui.viewLoad = FS.recordViewState(ui.viewLoad, projection, "loaded");
    const view = viewElement(projection);
    if (view) {
      const message = view.querySelector(".view-message");
      if (message) message.hidden = true;
      const image = view.querySelector("img");
      if (image) image.style.visibility = "";
    }
    syncAssetErrorBanner();
    renderScoringNotice();
    drawScores();
    updateView();
    recordImageDisplayed(projection);
  }

  function markViewFailed(projection) {
    if (!ui.task || ui.task.status !== "stage") return;
    ui.viewLoad = FS.recordViewState(ui.viewLoad, projection, "error");
    const view = viewElement(projection);
    if (view) {
      const message = view.querySelector(".view-message");
      if (message) {
        message.textContent = "Image unavailable";
        message.hidden = false;
      }
      const image = view.querySelector("img");
      if (image) image.style.visibility = "hidden";
    }
    syncAssetErrorBanner();
    renderScoringNotice();
    drawScores();
  }

  function drawScores() {
    const host = document.getElementById("scoring");
    const task = ui.task;
    if (!host || !task || task.status !== "stage") return;
    const locked = ui.busy || !!ui.pending || !imagesLoaded();
    host.innerHTML = task.cortices
      .map(
        function (cortex) {
          const meta = FS.CORTEX_META[cortex];
          const selected = ui.scores[cortex];
          const buttons = FS.SCORE_VALUES.map(
            function (value) {
              const active = selected === value;
              const attrValue = value === "N/A" ? "N/A" : String(value);
              const valueLabel =
                value === "N/A"
                  ? "N/A, " + FS.SCORE_LABELS["N/A"]
                  : String(value) + ", " + FS.SCORE_LABELS[value];
              const ariaLabel = meta.name + ", " + meta.view + ", " + valueLabel;
              return (
                '<button type="button" class="' +
                (active ? "active" : "") +
                '" aria-pressed="' +
                active +
                '" aria-label="' +
                esc(ariaLabel) +
                '" data-action="choose-score" data-cortex="' +
                esc(cortex) +
                '" data-score="' +
                attrValue +
                '"' +
                (locked ? " disabled" : "") +
                "><strong>" +
                (value === "N/A" ? "N/A" : value) +
                "</strong></button>"
              );
            },
          ).join("");
          const definition =
            selected === undefined || selected === null
              ? "Select a score to view its definition."
              : FS.SCORE_LABELS[selected];
          return (
            '<div class="cortex-row"><div><span class="cortex-name" id="cortex-name-' +
            esc(cortex) +
            '">' +
            esc(meta.name) +
            '</span><span class="cortex-view" id="cortex-view-' +
            esc(cortex) +
            '">' +
            esc(meta.view) +
            '</span></div><div class="score-wrap"><div class="score" role="group" aria-labelledby="cortex-name-' +
            esc(cortex) +
            " cortex-view-" +
            esc(cortex) +
            '">' +
            buttons +
            '</div><p class="score-helper">' +
            esc(definition) +
            "</p></div></div>"
          );
        },
      )
      .join("");
    syncCommentField();
    syncSubmitButton();
  }

  function syncCommentField() {
    const field = document.getElementById("commentField");
    const label = document.getElementById("commentLabel");
    const input = document.getElementById("comment");
    const help = document.getElementById("commentHelp");
    if (!field || !label || !input || !help) return;
    const task = ui.task;
    const required = !!(
      task &&
      task.status === "stage" &&
      FS.hasUnassessable(task.cortices, ui.scores)
    );
    field.classList.toggle("comment-required", required);
    label.textContent = required ? "Comments (required)." : "Comments (optional).";
    input.disabled = !!(ui.busy || ui.pending);
    input.required = required;
    input.setAttribute(
      "aria-invalid",
      required && !String(ui.comment || "").trim() ? "true" : "false",
    );
    help.hidden = !required;
    if (input.value !== (ui.comment || "")) input.value = ui.comment || "";
  }

  function syncSubmitButton() {
    const button = document.getElementById("submit");
    const status = document.getElementById("scoringStatus");
    const task = ui.task;
    if (!button || !task || task.status !== "stage") return;
    const loaded = FS.allViewsLoaded(ui.viewLoad, task.views);
    const failed = FS.anyViewError(ui.viewLoad, task.views);
    const allowed = FS.submissionAllowed(
      ui.viewLoad,
      task.views,
      task.cortices,
      ui.scores,
      ui.comment,
    );
    button.disabled = ui.busy || !!ui.pending || !allowed;
    button.textContent = ui.busy ? "Please wait…" : "Submit & next →";
    if (status) {
      status.textContent = failed
        ? "Image unavailable — reload assessment."
        : !loaded
          ? "Loading images…"
          : "";
    }
  }

  function retryAllowedNow() {
    return !!(
      ui.pending &&
      FS.canRetryPending(ui.pending, ui.recoveryConfirmed, ui.viewLoad, currentViews())
    );
  }

  function editAllowedNow() {
    return !!(
      ui.pending &&
      FS.canEditPending(ui.pending, ui.recoveryConfirmed, ui.viewLoad, currentViews())
    );
  }

  function renderScoringNotice() {
    const box = document.getElementById("submitNotice");
    if (!box) return;
    const notice = ui.notice;
    if (!notice) {
      box.hidden = true;
      box.innerHTML = "";
      return;
    }
    box.hidden = false;
    box.className = notice.tone === "alert" ? "note-bubble" : "warning";
    const disabled = ui.busy ? " disabled" : "";
    const retryDisabled = ui.busy || !retryAllowedNow() ? " disabled" : "";
    const editDisabled = ui.busy || !editAllowedNow() ? " disabled" : "";
    const buttons = [];
    if (notice.canCheck) {
      buttons.push(
        '<button type="button" class="primary workspace-action" data-action="check-receipt"' +
          disabled +
          ">Check save status</button>",
      );
    }
    if (notice.canRetry) {
      buttons.push(
        '<button type="button" class="primary workspace-action" data-action="retry-submit"' +
          retryDisabled +
          ">Retry response</button>",
      );
    }
    if (notice.canEdit) {
      buttons.push(
        '<button type="button" class="workspace-action" data-action="edit-response"' +
          editDisabled +
          ">Edit responses</button>",
      );
    }
    if (notice.canReload) {
      buttons.push(
        '<button type="button" class="workspace-action" data-action="validate-current"' +
          disabled +
          ">Load current assessment</button>",
      );
    }
    if (notice.canDismiss) {
      buttons.push(
        '<button type="button" class="workspace-action" data-action="dismiss-notice"' +
          disabled +
          ">Dismiss</button>",
      );
    }
    box.innerHTML =
      "<p>" +
      esc(notice.message) +
      "</p>" +
      (buttons.length ? '<div class="actions">' + buttons.join("") + "</div>" : "");
    setLive(notice.message);
  }

  function refreshScoringFeedback() {
    renderScoringNotice();
    drawScores();
  }

  // ===== Actions =====

  function showTab(tab) {
    if (ui.busy) return;
    if (["home", "progress", "profile"].indexOf(tab) === -1) return;
    if (tab === "profile" && ui.tab !== "profile") {
      ui.avatarScene = (ui.avatarScene + 1 + Math.floor(Math.random() * 4)) % 5;
    }
    revokeAssetUrls();
    ui.assetGeneration = (ui.assetGeneration || 0) + 1;
    ui.tab = tab;
    ui.scoringSession = false;
    ui.screen = tab;
    renderAll();
    window.scrollTo(0, 0);
  }

  async function startScoring() {
    const legacyStage = !!(ui.legacyTaskMode && ui.task && ui.task.status === "stage");
    const currentStage = !ui.legacyTaskMode &&
      (ui.previewAvailable || !!(ui.task && ui.task.status === "stage"));
    if (ui.busy || (!legacyStage && !currentStage)) return;
    const epoch = ui.sessionEpoch;
    if (ui.legacyTaskMode) {
      if (!isFixture && ui.task && ui.task.status === "stage") {
        ui.busy = true;
        const assets = await loadAssetsForTask(ui.task);
        if (ui.sessionEpoch !== epoch) return;
        if (assets.stale) return;
        ui.busy = false;
        if (assets.unauthorized) {
          handleUnauthorized();
          return;
        }
      }
      ui.tab = "home";
      ui.scoringSession = true;
      ui.screen = "scoring";
      renderAll();
      window.scrollTo(0, 0);
      return;
    }
    ui.busy = true;
    const res = await apiRequest(API_TASK_START);
    if (ui.sessionEpoch !== epoch) return;
    if (res.status === 401) {
      ui.busy = false;
      handleUnauthorized();
      return;
    }
    if (res.status === 426) {
      ui.busy = false;
      ui.loadError = OUTDATED_CLIENT_MESSAGE;
      ui.loadErrorOrigin = "start";
      ui.screen = "loaderror";
      renderAll();
      return;
    }
    if (res.status !== 200) {
      ui.busy = false;
      ui.loadError = modeText(
        "Unable to start the synthetic fixture assessment.",
        "Unable to start the assessment.",
      );
      ui.loadErrorOrigin = "start";
      ui.screen = "loaderror";
      renderAll();
      return;
    }
    const task = FS.sanitizeTask(res.body);
    if (!task) {
      ui.busy = false;
      ui.loadError = modeText(
        "The synthetic fixture response was not in the expected format.",
        "The study server response was not in the expected format.",
      );
      ui.loadErrorOrigin = "start";
      ui.screen = "loaderror";
      renderAll();
      return;
    }
    applyTask(task);
    if (!isFixture && task.status === "stage") {
      const assets = await loadAssetsForTask(task);
      if (ui.sessionEpoch !== epoch) return;
      if (assets.stale) return;
      if (assets.unauthorized) {
        ui.busy = false;
        handleUnauthorized();
        return;
      }
    }
    const progress = await fetchProgress();
    if (ui.sessionEpoch !== epoch) return;
    if (progress && progress.unauthorized) {
      ui.busy = false;
      handleUnauthorized();
      return;
    }
    if (progress && progress.outdated) {
      showOutdatedClientError();
      return;
    }
    ui.busy = false;
    if (task.status === "complete") {
      ui.scoringSession = false;
      ui.tab = "home";
      ui.screen = "home";
    } else {
      ui.tab = "home";
      ui.scoringSession = true;
      ui.screen = "scoring";
    }
    renderAll();
    window.scrollTo(0, 0);
  }

  async function continueScoring() {
    if (ui.busy) return;
    const epoch = ui.sessionEpoch;
    ui.busy = true;
    ui.scoringSession = true;
    ui.transitionMessage = "Loading next assessment…";
    ui.screen = "transition";
    renderAll();
    const res = await apiRequest(taskStartPath());
    if (ui.sessionEpoch !== epoch) return;
    if (res.status === 401) {
      ui.busy = false;
      handleUnauthorized();
      return;
    }
    if (res.status === 426) {
      ui.busy = false;
      ui.transitionMessage = "";
      ui.loadError = OUTDATED_CLIENT_MESSAGE;
      ui.loadErrorOrigin = "resume";
      ui.screen = "loaderror";
      renderAll();
      return;
    }
    if (res.status !== 200) {
      ui.busy = false;
      ui.transitionMessage = "";
      ui.loadError = modeText(
        "Unable to load the synthetic fixture assessment.",
        "Unable to load the assessment.",
      );
      ui.loadErrorOrigin = "resume";
      ui.screen = "loaderror";
      renderAll();
      return;
    }
    const task = FS.sanitizeTask(res.body);
    if (!task) {
      ui.busy = false;
      ui.transitionMessage = "";
      ui.loadError = modeText(
        "The synthetic fixture response was not in the expected format.",
        "The study server response was not in the expected format.",
      );
      ui.loadErrorOrigin = "resume";
      ui.screen = "loaderror";
      renderAll();
      return;
    }
    applyTask(task);
    if (!isFixture && task.status === "stage") {
      const assets = await loadAssetsForTask(task);
      if (ui.sessionEpoch !== epoch) return;
      if (assets.stale) return;
      if (assets.unauthorized) {
        ui.busy = false;
        ui.transitionMessage = "";
        handleUnauthorized();
        return;
      }
    }
    const progress = await fetchProgress();
    if (ui.sessionEpoch !== epoch) return;
    if (progress && progress.unauthorized) {
      ui.busy = false;
      handleUnauthorized();
      return;
    }
    if (progress && progress.outdated) {
      showOutdatedClientError();
      return;
    }
    ui.busy = false;
    ui.transitionMessage = "";
    if (task.status === "complete") {
      ui.scoringSession = false;
      ui.tab = "home";
      ui.screen = "caughtup";
    } else {
      ui.tab = "home";
      ui.scoringSession = true;
      ui.screen = "scoring";
    }
    renderAll();
    window.scrollTo(0, 0);
  }

  function finishDay() {
    if (ui.busy) return;
    revokeAssetUrls();
    ui.assetGeneration = (ui.assetGeneration || 0) + 1;
    ui.pending = null;
    ui.recoveryConfirmed = null;
    ui.notice = null;
    ui.scores = {};
    ui.comment = "";
    ui.scoringSession = false;
    ui.tab = "home";
    ui.screen = "home";
    setLive("");
    renderAll();
    window.scrollTo(0, 0);
  }

  function backHome() {
    if (ui.busy) return;
    if (
      ui.pending &&
      ui.notice &&
      ["uncertain", "conflict", "receipt_unavailable", "recovery_loading", "recovery_unavailable"].indexOf(
        ui.notice.kind,
      ) !== -1
    ) {
      return;
    }
    if (hasDraft() && !window.confirm("Discard this unfinished assessment?")) return;
    revokeAssetUrls();
    ui.assetGeneration = (ui.assetGeneration || 0) + 1;
    ui.pending = null;
    ui.recoveryConfirmed = null;
    ui.notice = null;
    ui.scores = {};
    ui.comment = "";
    if (ui.task && ui.task.status === "stage") {
      ui.viewLoad = FS.initialViewStates(ui.task.views);
      ui.viewer = {
        zoom: ui.task.views.map(function () { return 1; }),
        offsets: ui.task.views.map(function () { return [0, 0]; }),
        bright: 100,
        contrast: 100,
        active: 0,
      };
    } else {
      ui.viewLoad = {};
    }
    ui.scoringSession = false;
    ui.tab = "home";
    ui.screen = "home";
    renderAll();
    window.scrollTo(0, 0);
  }

  async function clearSession() {
    if (ui.busy) return;
    ui.namePrefill = "";
    clearSetupPrefill();
    clearReviewerDisplayName();
    if (!isFixture) {
      ui.busy = true;
      try {
        await RT.signOut();
      } catch (error) {
        // Local session clearing still completes in the runtime.
      }
      ui.busy = false;
      ui.progress = null;
      ui.progressAvailable = false;
      showSetup("Signed out.");
      return;
    }
    clearFixtureCookie();
    ui.progress = null;
    ui.progressAvailable = false;
    showSetup("Fixture session cleared. Enter a fixture token to start again.");
  }

  function chooseScore(cortex, value) {
    if (ui.busy || ui.pending || !imagesLoaded() || !ui.task || ui.task.status !== "stage") return;
    if (ui.notice && (ui.notice.kind === "invalid" || ui.notice.kind === "key_error")) {
      ui.notice = null;
      renderScoringNotice();
    }
    ui.scores = FS.toggleScore(ui.task.cortices, ui.scores, cortex, value);
    drawScores();
  }

  function dismissNotice() {
    if (ui.busy || ui.pending || !ui.notice || !ui.notice.canDismiss) return;
    ui.notice = null;
    refreshScoringFeedback();
  }

  function editResponse() {
    if (
      ui.busy ||
      !ui.pending ||
      !ui.notice ||
      ui.notice.kind !== "recovery_confirmed" ||
      !editAllowedNow()
    ) {
      return;
    }
    ui.pending = null;
    ui.recoveryConfirmed = null;
    ui.notice = null;
    refreshScoringFeedback();
  }

  function retryPendingSubmission() {
    if (
      ui.busy ||
      !ui.pending ||
      !ui.notice ||
      ui.notice.kind !== "recovery_confirmed" ||
      !retryAllowedNow()
    ) {
      return;
    }
    sendSubmission(ui.pending);
  }

  async function handleFixtureSubmit(event) {
    event.preventDefault();
    if (!isFixture) return;
    const input = document.getElementById("fixtureToken");
    const token = input ? input.value.trim() : "";
    if (!token) return;
    if (input) input.value = "";
    resetTelemetrySession();
    ui.goalCelebrated = null;
    setFixtureCookie(token);
    ui.transitionMessage = "Loading synthetic fixture preview…";
    ui.screen = "loading";
    renderAll();
    await fetchInitial();
  }

  async function handleReviewerLoginSubmit(event) {
    event.preventDefault();
    if (ui.busy || isFixture) return;
    const nameInput = document.getElementById("reviewerName");
    const keyInput = document.getElementById("reviewerAccessKey");
    const name = nameInput ? nameInput.value.trim() : "";
    const accessKey = keyInput ? keyInput.value : "";
    if (keyInput) keyInput.value = "";
    if (!name || !accessKey.trim()) {
      showSetup("Sign-in failed. Check your reviewer name and access key.");
      return;
    }
    ui.busy = true;
    ui.setupMessage = "";
    const result = await RT.signIn(name, accessKey);
    ui.busy = false;
    if (!result || !result.ok) {
      showSetup("Sign-in failed. Check your reviewer name and access key.");
      return;
    }
    saveReviewerDisplayName(name);
    clearSetupPrefill();
    ui.namePrefill = "";
    resetTelemetrySession();
    ui.goalCelebrated = null;
    ui.progress = null;
    ui.progressAvailable = false;
    ui.transitionMessage = "Loading reviewer workspace…";
    ui.screen = "loading";
    renderAll();
    await fetchInitial();
  }

  async function retryLoadError() {
    if (ui.busy) return;
    const action = FS.loadErrorRetryAction(ui.loadErrorOrigin);
    ui.loadError = "";
    ui.loadErrorOrigin = "";
    if (action === "start") {
      return startScoring();
    }
    if (action === "resume") {
      return reloadTask({ confirmFirst: false });
    }
    ui.busy = true;
    ui.transitionMessage = modeText(
      "Loading synthetic fixture preview…",
      "Loading reviewer workspace…",
    );
    ui.screen = "transition";
    renderAll();
    await fetchInitial();
    ui.busy = false;
  }

  async function reloadTask(options) {
    const opts = options || {};
    if (ui.busy) return;
    if (
      opts.confirmFirst &&
      hasDraft() &&
      !window.confirm("Reload this assessment? Unsubmitted selections will be cleared.")
    ) {
      return;
    }
    revokeAssetUrls();
    ui.assetGeneration = (ui.assetGeneration || 0) + 1;
    const epoch = ui.sessionEpoch;
    ui.busy = true;
    ui.task = null;
    ui.scores = {};
    ui.comment = "";
    ui.viewLoad = {};
    ui.pending = null;
    ui.recoveryConfirmed = null;
    ui.notice = null;
    ui.transitionMessage = "Loading assessment…";
    ui.screen = "transition";
    renderAll();
    const res = await apiRequest(taskStartPath());
    if (ui.sessionEpoch !== epoch) return;
    if (res.status === 401) {
      ui.busy = false;
      handleUnauthorized();
      return;
    }
    if (res.status === 426) {
      ui.busy = false;
      ui.transitionMessage = "";
      ui.loadError = OUTDATED_CLIENT_MESSAGE;
      ui.loadErrorOrigin = "resume";
      ui.screen = "loaderror";
      renderAll();
      return;
    }
    if (res.status !== 200) {
      ui.busy = false;
      ui.transitionMessage = "";
      ui.loadError = modeText(
        "Unable to load the synthetic fixture assessment.",
        "Unable to load the assessment.",
      );
      ui.loadErrorOrigin = "resume";
      ui.screen = "loaderror";
      renderAll();
      return;
    }
    const task = FS.sanitizeTask(res.body);
    if (!task) {
      ui.busy = false;
      ui.transitionMessage = "";
      ui.loadError = modeText(
        "The synthetic fixture response was not in the expected format.",
        "The study server response was not in the expected format.",
      );
      ui.loadErrorOrigin = "resume";
      ui.screen = "loaderror";
      renderAll();
      return;
    }
    applyTask(task);
    if (!isFixture && task.status === "stage") {
      const assets = await loadAssetsForTask(task);
      if (ui.sessionEpoch !== epoch) return;
      if (assets.stale) return;
      if (assets.unauthorized) {
        ui.busy = false;
        ui.transitionMessage = "";
        handleUnauthorized();
        return;
      }
    }
    const progress = await fetchProgress();
    if (ui.sessionEpoch !== epoch) return;
    if (progress && progress.unauthorized) {
      ui.busy = false;
      handleUnauthorized();
      return;
    }
    if (progress && progress.outdated) {
      showOutdatedClientError();
      return;
    }
    ui.busy = false;
    ui.transitionMessage = "";
    if (task.status === "complete") {
      if (ui.scoringSession) {
        ui.scoringSession = false;
        ui.screen = "caughtup";
      } else {
        ui.tab = "home";
        ui.screen = "home";
      }
    } else {
      ui.screen = ui.scoringSession ? "scoring" : "home";
    }
    renderAll();
    window.scrollTo(0, 0);
  }

  // ===== Submission, receipt lookup and neutral transitions =====

  function submitCurrentResponse() {
    if (ui.busy || ui.pending || ui.screen !== "scoring" || !ui.task || ui.task.status !== "stage") {
      return;
    }
    if (
      !FS.submissionAllowed(
        ui.viewLoad,
        ui.task.views,
        ui.task.cortices,
        ui.scores,
        ui.comment,
      )
    ) {
      syncSubmitButton();
      return;
    }
    const key = FS.generateRequestKey(window.crypto);
    if (!key) {
      ui.notice = {
        kind: "key_error",
        tone: "alert",
        message: "This browser could not create a submission key. Nothing was submitted.",
        canDismiss: true,
      };
      refreshScoringFeedback();
      return;
    }
    const payload = FS.buildSubmission(
      ui.task.stage,
      key,
      ui.task.cortices,
      ui.scores,
      ui.comment,
    );
    if (!payload) {
      ui.notice = {
        kind: "invalid",
        tone: "alert",
        message: "Some responses were not accepted. Please review your selections and try again.",
        canDismiss: true,
      };
      refreshScoringFeedback();
      return;
    }
    sendSubmission(payload);
  }

  async function sendSubmission(payload) {
    if (ui.busy || !imagesLoaded()) return;
    const epoch = ui.sessionEpoch;
    ui.pending = payload;
    ui.recoveryConfirmed = null;
    ui.notice = null;
    ui.busy = true;
    refreshScoringFeedback();
    const res = await apiRequest(API_SUBMIT, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(payload),
    });
    if (ui.sessionEpoch !== epoch) return;
    ui.busy = false;
    const outcome = FS.classifySubmitResult(res);
    if (outcome.kind === "locked") {
      await handleLocked(res);
      return;
    }
    if (outcome.kind === "unauthorized") {
      ui.pending = null;
      ui.notice = null;
      handleUnauthorized();
      return;
    }
    if (outcome.kind === "outdated") {
      ui.pending = null;
      ui.recoveryConfirmed = null;
      ui.notice = null;
      showOutdatedClientError();
      return;
    }
    if (outcome.kind === "unavailable") {
      ui.pending = null;
      ui.recoveryConfirmed = null;
      ui.notice = null;
      ui.task = null;
      ui.scores = {};
      ui.comment = "";
      ui.viewLoad = {};
      ui.scoringSession = false;
      ui.loadError = "This assessment is no longer available. Load the current assessment to continue.";
      ui.loadErrorOrigin = "read-only";
      ui.screen = "loaderror";
      renderAll();
      return;
    }
    if (outcome.kind === "conflict") {
      ui.recoveryConfirmed = null;
      ui.notice = {
        kind: "conflict",
        tone: "alert",
        message:
          "Your response was not confirmed as saved because this assessment changed or was already submitted. Check save status or load the current assessment before retrying.",
        canCheck: true,
        canReload: true,
      };
      refreshScoringFeedback();
      return;
    }
    if (outcome.kind === "invalid") {
      ui.pending = null;
      ui.notice = {
        kind: "invalid",
        tone: "alert",
        message: "Some responses were not accepted. Please review your selections and try again.",
        canDismiss: true,
      };
      refreshScoringFeedback();
      return;
    }
    ui.recoveryConfirmed = null;
    ui.notice = {
      kind: "uncertain",
      tone: "alert",
      message:
        "We couldn't confirm whether your response was saved. Check the save status before trying again.",
      canCheck: true,
      canReload: true,
    };
    refreshScoringFeedback();
  }

  async function checkReceiptStatus() {
    if (ui.busy || !ui.pending) return;
    const path = FS.buildReceiptPath(ui.pending);
    if (!path) {
      ui.recoveryConfirmed = null;
      ui.notice = {
        kind: "receipt_unavailable",
        tone: "alert",
        message: "Save status could not be checked for this response. Load the current assessment before retrying.",
        canReload: true,
      };
      refreshScoringFeedback();
      return;
    }
    const epoch = ui.sessionEpoch;
    ui.busy = true;
    ui.recoveryConfirmed = null;
    refreshScoringFeedback();
    const res = await apiRequest(path);
    if (ui.sessionEpoch !== epoch) return;
    ui.busy = false;
    const outcome = FS.classifyReceiptResult(res);
    if (outcome.kind === "locked") {
      await handleLocked();
      return;
    }
    if (outcome.kind === "unauthorized") {
      ui.pending = null;
      ui.notice = null;
      handleUnauthorized();
      return;
    }
    if (outcome.kind === "outdated") {
      ui.pending = null;
      ui.recoveryConfirmed = null;
      ui.notice = null;
      showOutdatedClientError();
      return;
    }
    if (outcome.kind === "not_locked") {
      // A false receipt is not enough to retry or edit: validate that this
      // exact stage handle is still the fresh server-side current assessment.
      await validateCurrentAssessment();
      return;
    }
    const notFound = outcome.code === "not_found";
    ui.notice = {
      kind: "receipt_unavailable",
      tone: "alert",
      message: notFound
        ? "Save status is not available for this assessment. Load the current assessment to continue."
        : "Save status could not be checked. Try again before resubmitting.",
      canCheck: !notFound,
      canReload: true,
    };
    refreshScoringFeedback();
  }

  async function validateCurrentAssessment() {
    if (ui.busy || !ui.pending || ui.screen !== "scoring") return;
    const epoch = ui.sessionEpoch;
    ui.recoveryConfirmed = null;
    ui.busy = true;
    ui.notice = {
      kind: "recovery_loading",
      tone: "warning",
      message: "Loading the current assessment to confirm its status before retrying.",
      canReload: true,
    };
    refreshScoringFeedback();
    const res = await apiRequest(currentTaskPath());
    if (ui.sessionEpoch !== epoch) return;
    if (res.status === 401) {
      ui.busy = false;
      ui.pending = null;
      ui.notice = null;
      handleUnauthorized();
      return;
    }
    if (res.status === 426) {
      ui.busy = false;
      ui.pending = null;
      ui.notice = null;
      ui.loadError = OUTDATED_CLIENT_MESSAGE;
      ui.loadErrorOrigin = "read-only";
      ui.screen = "loaderror";
      renderAll();
      return;
    }
    if (res.status !== 200) {
      ui.busy = false;
      ui.notice = {
        kind: "recovery_unavailable",
        tone: "alert",
        message:
          "The current assessment could not be loaded. Load the current assessment before retrying.",
        canReload: true,
      };
      refreshScoringFeedback();
      return;
    }
    const summary =
      !ui.legacyTaskMode &&
      res.body &&
      typeof res.body === "object" &&
      !Array.isArray(res.body) &&
      (res.body.status === "available" || res.body.status === "complete");
    if (summary) {
      applyTask({ status: "complete" });
      ui.previewAvailable = res.body.status === "available";
      const audit = await reconcileExpiredAudit();
      if (ui.sessionEpoch !== epoch) return;
      if (audit.unauthorized) {
        ui.busy = false;
        handleUnauthorized();
        return;
      }
      if (audit.outdated) {
        ui.busy = false;
        ui.loadError = OUTDATED_CLIENT_MESSAGE;
        ui.loadErrorOrigin = "boot";
        ui.screen = "loaderror";
        renderAll();
        return;
      }
      ui.reconcileWarning = !audit.ok;
      const progress = await fetchProgress();
      if (ui.sessionEpoch !== epoch) return;
      if (progress && progress.unauthorized) {
        ui.busy = false;
        handleUnauthorized();
        return;
      }
      if (progress && progress.outdated) {
        showOutdatedClientError();
        return;
      }
      ui.busy = false;
      if (res.body.status === "complete" && ui.scoringSession) {
        ui.scoringSession = false;
        ui.screen = "caughtup";
      } else {
        ui.scoringSession = false;
        ui.tab = "home";
        ui.screen = "home";
      }
      renderAll();
      window.scrollTo(0, 0);
      return;
    }
    const task = FS.sanitizeTask(res.body);
    if (!task) {
      ui.busy = false;
      ui.notice = {
        kind: "recovery_unavailable",
        tone: "alert",
        message:
          "The current assessment response was not in the expected format. Load the current assessment before retrying.",
        canReload: true,
      };
      refreshScoringFeedback();
      return;
    }
    const resolution = FS.resolveRecovery(task, ui.pending);
    if (resolution.kind === "invalid") {
      ui.busy = false;
      ui.notice = {
        kind: "recovery_unavailable",
        tone: "alert",
        message:
          "The current assessment could not be confirmed. Load the current assessment before retrying.",
        canReload: true,
      };
      refreshScoringFeedback();
      return;
    }
    if (resolution.kind === "same_stage") {
      ui.busy = false;
      ui.recoveryConfirmed = resolution.confirmedStage;
      ui.notice = {
        kind: "recovery_confirmed",
        tone: "warning",
        message:
          "Your response was not saved; the current assessment is still available. You can retry the same response, edit your selections, or load the current assessment.",
        canRetry: true,
        canEdit: true,
        canReload: true,
      };
      refreshScoringFeedback();
      return;
    }
    // Complete or a different current stage handle: discard stale selections.
    applyTask(task);
    if (!isFixture && ui.legacyTaskMode && ui.scoringSession && task.status === "stage") {
      const assets = await loadAssetsForTask(task);
      if (ui.sessionEpoch !== epoch) return;
      if (assets.stale) return;
      if (assets.unauthorized) {
        ui.busy = false;
        handleUnauthorized();
        return;
      }
    }
    const progress = await fetchProgress();
    if (ui.sessionEpoch !== epoch) return;
    if (progress && progress.unauthorized) {
      ui.busy = false;
      handleUnauthorized();
      return;
    }
    if (progress && progress.outdated) {
      showOutdatedClientError();
      return;
    }
    ui.busy = false;
    if (task.status === "complete") {
      if (ui.scoringSession) {
        ui.scoringSession = false;
        ui.screen = "caughtup";
      } else {
        ui.tab = "home";
        ui.screen = "home";
      }
    } else if (ui.legacyTaskMode) {
      ui.screen = ui.scoringSession ? "scoring" : "home";
    } else {
      ui.scoringSession = false;
      ui.tab = "home";
      ui.screen = "home";
    }
    renderAll();
    window.scrollTo(0, 0);
  }

  async function handleLocked(submitResult) {
    const epoch = ui.sessionEpoch;
    revokeAssetUrls();
    ui.assetGeneration = (ui.assetGeneration || 0) + 1;
    ui.pending = null;
    ui.recoveryConfirmed = null;
    ui.notice = null;
    ui.task = null;
    ui.scores = {};
    ui.comment = "";
    ui.viewLoad = {};
    // Use the authoritative progress returned by the confirmed submission so no
    // extra progress request (and no "Updating progress" screen) is needed.
    const serverProgress =
      submitResult && submitResult.body ? submitResult.body.progress : null;
    if (serverProgress) {
      const sanitized = FS.sanitizeProgress(serverProgress, {
        expectedAuthoritative: !isFixture,
      });
      if (sanitized) {
        ui.progress = sanitized;
        ui.progressAvailable = true;
      }
    }
    ui.busy = true;
    ui.transitionMessage = "Loading next assessment…";
    ui.screen = "transition";
    renderAll();
    const goalOutcome = ui.progressAvailable
      ? evaluateGoalAfterProgress()
      : { status: FS.dailyGoalStatus(null), celebrate: false };
    if (goalOutcome.celebrate) {
      const availability = await refreshAvailabilityAfterGoal();
      if (ui.sessionEpoch !== epoch) return;
      if (availability.unauthorized) {
        ui.busy = false;
        handleUnauthorized();
        return;
      }
      if (availability.outdated) {
        ui.busy = false;
        ui.transitionMessage = "";
        ui.loadError = OUTDATED_CLIENT_MESSAGE;
        ui.loadErrorOrigin = "boot";
        ui.screen = "loaderror";
        renderAll();
        return;
      }
      ui.busy = false;
      ui.transitionMessage = "";
      ui.scoringSession = true;
      ui.screen = "goal";
      renderAll();
      window.scrollTo(0, 0);
      return;
    }
    const res = await apiRequest(taskStartPath());
    if (ui.sessionEpoch !== epoch) return;
    if (res.status === 401) {
      ui.busy = false;
      handleUnauthorized();
      return;
    }
    if (res.status === 426) {
      ui.busy = false;
      ui.transitionMessage = "";
      ui.loadError = OUTDATED_CLIENT_MESSAGE;
      ui.loadErrorOrigin = "resume";
      ui.screen = "loaderror";
      renderAll();
      return;
    }
    if (res.status !== 200) {
      ui.busy = false;
      ui.transitionMessage = "";
      ui.loadError = "Saved, but the next assessment could not be loaded.";
      ui.loadErrorOrigin = "resume";
      ui.screen = "loaderror";
      renderAll();
      return;
    }
    const task = FS.sanitizeTask(res.body);
    if (!task) {
      ui.busy = false;
      ui.transitionMessage = "";
      ui.loadError = modeText(
        "The synthetic fixture response was not in the expected format.",
        "The study server response was not in the expected format.",
      );
      ui.loadErrorOrigin = "resume";
      ui.screen = "loaderror";
      renderAll();
      return;
    }
    applyTask(task);
    if (!isFixture && task.status === "stage") {
      const assets = await loadAssetsForTask(task);
      if (ui.sessionEpoch !== epoch) return;
      if (assets.stale) return;
      if (assets.unauthorized) {
        ui.busy = false;
        ui.transitionMessage = "";
        handleUnauthorized();
        return;
      }
    }
    ui.busy = false;
    ui.transitionMessage = "";
    if (task.status === "complete") {
      if (ui.scoringSession) {
        ui.scoringSession = false;
        ui.screen = "caughtup";
      } else {
        ui.tab = "home";
        ui.screen = "home";
      }
    } else {
      ui.screen = ui.scoringSession ? "scoring" : "home";
    }
    renderAll();
    window.scrollTo(0, 0);
  }

  // ===== Radiograph viewer =====

  function selectRadiograph(index) {
    const views = ui.task && ui.task.views ? ui.task.views : [];
    if (!Number.isInteger(index) || index < 0 || index >= views.length) return;
    ui.viewer.active = index;
    document.querySelectorAll(".radiograph-panel").forEach(function (panel, panelIndex) {
      panel.classList.toggle("current-view", index === panelIndex);
    });
    document.querySelectorAll(".radiograph-toggle button").forEach(function (button, buttonIndex) {
      button.setAttribute("aria-pressed", String(index === buttonIndex));
    });
    syncZoomSlider(index);
    updateView();
    flushTelemetryVisibility();
  }

  function bindRadiographViewer(el) {
    const index = Number(el.dataset.i);
    const points = new Map();
    const local = function (event) {
      return { x: event.clientX, y: event.clientY };
    };
    const geometry = function () {
      const values = Array.from(points.values());
      if (values.length === 2) {
        return {
          x: (values[0].x + values[1].x) / 2,
          y: (values[0].y + values[1].y) / 2,
          d: Math.hypot(values[0].x - values[1].x, values[0].y - values[1].y),
        };
      }
      return values[0];
    };
    function scaleAt(value, x, y, dx, dy) {
      const state = ui.viewer;
      if (!state.zoom[index]) state.zoom[index] = 1;
      if (!state.offsets[index]) state.offsets[index] = [0, 0];
      const oldZoom = state.zoom[index];
      const z = Math.max(1, Math.min(4, value));
      const rect = el.getBoundingClientRect();
      const cx = x - rect.left - rect.width / 2;
      const cy = y - rect.top - rect.height / 2;
      const offX = dx || 0;
      const offY = dy || 0;
      state.offsets[index] = [
        cx - ((cx - state.offsets[index][0]) * z) / oldZoom + offX,
        cy - ((cy - state.offsets[index][1]) * z) / oldZoom + offY,
      ];
      state.zoom[index] = z;
      if (z === 1) state.offsets[index] = [0, 0];
      syncZoomSlider(index);
      updateView();
    }
    el.addEventListener("pointerdown", function (event) {
      if ((event.pointerType === "mouse" && event.button !== 0) || points.size >= 2) return;
      event.preventDefault();
      points.set(event.pointerId, local(event));
      el.setPointerCapture(event.pointerId);
      el.classList.add("dragging");
    });
    el.addEventListener("pointermove", function (event) {
      if (!points.has(event.pointerId)) return;
      const before = geometry();
      points.set(event.pointerId, local(event));
      const after = geometry();
      if (points.size === 2 && before.d > 0) {
        scaleAt(
          (ui.viewer.zoom[index] * after.d) / before.d,
          before.x,
          before.y,
          after.x - before.x,
          after.y - before.y,
        );
      } else if (ui.viewer.zoom[index] > 1) {
        ui.viewer.offsets[index][0] += after.x - before.x;
        ui.viewer.offsets[index][1] += after.y - before.y;
        updateView();
      }
    });
    const end = function (event) {
      points.delete(event.pointerId);
      if (!points.size) el.classList.remove("dragging");
    };
    ["pointerup", "pointercancel", "lostpointercapture"].forEach(function (name) {
      el.addEventListener(name, end);
    });
    el.addEventListener(
      "wheel",
      function (event) {
        if (!event.ctrlKey && !event.metaKey) return;
        event.preventDefault();
        const delta =
          event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? el.clientHeight : 1);
        scaleAt(ui.viewer.zoom[index] * Math.exp(-delta * 0.008), event.clientX, event.clientY);
      },
      { passive: false },
    );
    el.addEventListener("dblclick", function (event) {
      event.preventDefault();
      scaleAt(ui.viewer.zoom[index] > 1 ? 1 : 2, event.clientX, event.clientY);
    });
    el.addEventListener("dragstart", function (event) {
      event.preventDefault();
    });
    const image = el.querySelector("img");
    if (image) image.addEventListener("load", updateView);
  }

  function syncZoomSlider(index) {
    const slider = document.getElementById("zoomControl");
    if (slider) slider.value = ui.viewer.zoom[index] || 1;
  }

  function setViewerZoom(value) {
    const z = Math.max(1, Math.min(4, Number(value) || 1));
    const count = ui.viewer.zoom.length;
    for (let i = 0; i < count; i++) {
      const ratio = z / (ui.viewer.zoom[i] || 1);
      if (z === 1) {
        ui.viewer.offsets[i] = [0, 0];
      } else {
        ui.viewer.offsets[i] = ui.viewer.offsets[i].map(function (offset) {
          return offset * ratio;
        });
      }
      ui.viewer.zoom[i] = z;
    }
    updateView();
  }

  function resetViewState() {
    ui.viewer.bright = 100;
    ui.viewer.contrast = 100;
    const count = ui.viewer.zoom.length;
    for (let i = 0; i < count; i++) {
      ui.viewer.zoom[i] = 1;
      ui.viewer.offsets[i] = [0, 0];
    }
  }

  function resetViewerControls() {
    resetViewState();
    const zoomInput = document.getElementById("zoomControl");
    if (zoomInput) zoomInput.value = "1";
    const brightnessInput = document.getElementById("brightnessControl");
    if (brightnessInput) brightnessInput.value = "100";
    const contrastInput = document.getElementById("contrastControl");
    if (contrastInput) contrastInput.value = "100";
    updateView();
  }

  function updateView() {
    if (ui.viewerFrame) return;
    ui.viewerFrame = requestAnimationFrame(function () {
      ui.viewerFrame = 0;
      document.querySelectorAll(".view img").forEach(function (image) {
        const el = image.parentElement;
        const index = Number(el.dataset.i);
        const z = ui.viewer.zoom[index] || 1;
        if (!ui.viewer.offsets[index]) ui.viewer.offsets[index] = [0, 0];
        if (!el.clientWidth || !image.offsetWidth) return;
        const maxX = Math.max(0, (image.offsetWidth * z - el.clientWidth) / 2);
        const maxY = Math.max(0, (image.offsetHeight * z - el.clientHeight) / 2);
        const offset = ui.viewer.offsets[index];
        offset[0] = Math.max(-maxX, Math.min(maxX, offset[0]));
        offset[1] = Math.max(-maxY, Math.min(maxY, offset[1]));
        el.classList.toggle("is-zoomed", z > 1);
        image.style.transform =
          "translate3d(" + offset[0] + "px," + offset[1] + "px,0) scale(" + z + ")";
        const filter = "brightness(" + ui.viewer.bright + "%) contrast(" + ui.viewer.contrast + "%)";
        if (image.style.filter !== filter) image.style.filter = filter;
      });
    });
  }

  // ===== Participation artwork =====

  function fireArt(n) {
    const flame =
      '<path class="flame" fill="#f28a32" d="M50 8C61 31 83 40 77 62C74 80 62 83 50 83C29 83 17 67 25 49C30 38 39 33 40 21C47 26 49 34 49 39C56 27 53 17 50 8Z"/>' +
      '<path class="flame inner" fill="#ffd064" d="M51 40C53 53 66 57 65 69C64 79 57 83 49 83C38 83 32 74 36 65C40 58 47 52 51 40Z"/>';
    const embers =
      '<g fill="#8b9ba5"><circle class="ember" cx="38" cy="72" r="3"/><circle class="ember" cx="52" cy="68" r="2"/><circle class="ember" cx="63" cy="75" r="3"/></g>' +
      '<path d="M31 78Q50 66 69 78" stroke="#444e55" stroke-width="6" fill="none"/>';
    return (
      '<svg class="fireart" viewBox="0 0 100 100" aria-hidden="true">' +
      '<ellipse cx="50" cy="85" rx="35" ry="7" fill="#dce5eb"/>' +
      '<path d="M24 79L73 91M76 79L27 91" stroke="#75564a" stroke-width="9" stroke-linecap="round"/>' +
      (n ? flame : embers) +
      "</svg>"
    );
  }

  function statArt(kind) {
    const icon =
      kind === "calendar"
        ? '<rect x="23" y="26" width="34" height="31" rx="4"/><path d="M23 35h34M31 22v8m18-8v8"/><path class="art-check" d="m32 45 6 6 11-12"/>'
        : '<rect x="25" y="23" width="30" height="37" rx="4"/><path d="M33 23v-4h14v4M32 34h16"/><path class="art-check" d="m32 45 6 6 11-12"/>';
    return (
      '<svg class="stat-art" viewBox="0 0 80 80"><rect x="12" y="15" width="56" height="54" rx="12" fill="#dceeed"/>' +
      '<g stroke="#147f80" stroke-width="3" fill="none" stroke-linecap="round" stroke-linejoin="round">' +
      icon +
      "</g></svg>"
    );
  }

  function baseSurgeonArt(scene) {
    const props = [
      "",
      '<g class="drill-prop"><path d="M69 87h25v12H69z" fill="#526d80"/><path d="M76 98h9v13h-9z" fill="#526d80"/><path d="M94 93h18" stroke="#173b59" stroke-width="3"/><circle cx="72" cy="102" r="7" fill="#edc2a2"/><path class="tool-spark" d="M113 86v-5m2 13h4m-6 5 3 4" stroke="#d69a38" stroke-width="2"/></g>',
      '<g class="glasses-prop" fill="#e7f5fa" fill-opacity=".55" stroke="#365b70" stroke-width="2"><rect x="35" y="46" width="23" height="17" rx="5"/><rect x="62" y="46" width="23" height="17" rx="5"/><path d="M58 51h4"/><g class="splatter" fill="#a83e45" stroke="none"><circle cx="42" cy="51" r="3"/><circle cx="74" cy="55" r="4"/><circle cx="80" cy="49" r="2"/></g></g><g class="relief" fill="#779ca4"><text x="87" y="35" font-size="9">Phew!</text></g>',
      '<g class="mallet-prop"><path d="M85 62v42" stroke="#987653" stroke-width="7" stroke-linecap="round"/><rect x="69" y="54" width="32" height="14" rx="4" fill="#607782"/><circle cx="85" cy="99" r="7" fill="#edc2a2"/></g>',
      '<g class="coffee-prop"><path d="M76 83h20l-3 22H79z" fill="#fff" stroke="#9ab6be"/><path d="M75 83h22v5H75z" fill="#173b59"/><path d="M84 79q-5-5 0-9m7 9q-5-5 0-9" fill="none" stroke="#9ab6be" stroke-width="2"/><circle cx="76" cy="96" r="6" fill="#edc2a2"/></g>',
    ];
    return (
      '<svg class="surgeon-art scene-' +
      scene +
      '" viewBox="0 0 120 120"><rect x="2" y="2" width="116" height="116" rx="24" fill="#e1f1f1"/>' +
      '<path d="M18 113Q20 84 60 84T102 113" fill="#147f80"/>' +
      '<rect x="49" y="75" width="22" height="22" rx="8" fill="#d6a481"/>' +
      '<ellipse cx="60" cy="54" rx="29" ry="34" fill="#edc2a2"/>' +
      '<path d="M30 45Q22 12 60 12T90 45Q60 35 30 45" fill="#258c92"/>' +
      '<path d="M32 62L88 62 82 83Q60 98 38 83Z" fill="#f6fbfc" stroke="#a8c8ce"/>' +
      '<path d="M38 70h44m-40 7h36" stroke="#a8c8ce"/>' +
      '<g class="surgeon-eyes" fill="#173b59"><ellipse cx="48" cy="53" rx="3" ry="4"/><ellipse cx="72" cy="53" rx="3" ry="4"/></g>' +
      (props[scene] || "") +
      "</svg>"
    );
  }

  function surgeonArt(scene = ui.avatarScene) {
    if (scene === 0) return baseSurgeonArt(scene);
    const dur = scene === 1 || scene === 3 ? "4s" : "7s";
    const anim = function (attr, values, times) {
      return (
        '<animate attributeName="' +
        attr +
        '" values="' +
        values.join(";") +
        '" keyTimes="' +
        times.join(";") +
        '" dur="' +
        dur +
        '" repeatCount="indefinite"/>'
      );
    };
    const move = function (points, times) {
      return (
        '<animateTransform attributeName="transform" type="translate" values="' +
        points
          .map(function (point) {
            return point.join(" ");
          })
          .join(";") +
        '" keyTimes="' +
        times.join(";") +
        '" dur="' +
        dur +
        '" repeatCount="indefinite"/>'
      );
    };
    function limb(side, poses, times, prop) {
      const shoulder = side === 1 ? [87, 91] : [33, 91];
      const wrists = poses.map(function (point) {
        return point.slice(2);
      });
      return (
        '<g transform="translate(' +
        wrists[0].join(" ") +
        ')">' +
        move(wrists, times) +
        (prop || "") +
        '<ellipse rx="5.5" ry="6" fill="#edc2a2"/></g>'
      );
    }
    let base = baseSurgeonArt(scene);
    let body = base.slice(
      base.indexOf('<path d="M18 113'),
      base.indexOf(
        '<g class="' + ["", "drill-prop", "glasses-prop", "mallet-prop", "coffee-prop"][scene] + '"',
      ),
    );
    let mask = "";
    if (scene === 4) {
      const start = body.indexOf('<path d="M32 62');
      const end = body.indexOf('<g class="surgeon-eyes"');
      mask = body.slice(start, end);
      body = body.slice(0, start) + body.slice(end);
      body += '<path d="M54 72q6 4 12 0" stroke="#965f49" stroke-width="2" fill="none"/>';
    }
    let extra = "";
    if (scene === 1 || scene === 3) {
      const t = scene === 1 ? [0, 0.2, 0.35, 0.8, 0.95, 1] : [0, 0.2, 0.3, 0.45, 0.55, 0.7, 0.8, 0.95, 1];
      const rest = [97, 105, 94, 103];
      const up = [99, 82, 96, 57];
      const down = [98, 106, 76, 111];
      const poses = scene === 1 ? [rest, up, down, down, rest, rest] : [rest, up, down, up, down, up, down, rest, rest];
      const angles = scene === 1 ? [0, 0, 95, 95, 0, 0] : [0, 0, 105, 0, 105, 0, 105, 0, 0];
      const prop =
        scene === 1
          ? '<rect x="-13" y="-22" width="25" height="13" rx="3" fill="#526d80"/><rect x="-6" y="-11" width="9" height="16" rx="2" fill="#526d80"/><path d="M12 -16h14" stroke="#173b59" stroke-width="3"/>'
          : '<path d="M0 4V-30" stroke="#987653" stroke-width="5" stroke-linecap="round"/><rect x="-13" y="-34" width="26" height="12" rx="3" fill="#607782"/>';
      extra = limb(
        1,
        poses,
        t,
        '<g><animateTransform attributeName="transform" type="rotate" values="' +
          angles.join(";") +
          '" keyTimes="' +
          t.join(";") +
          '" dur="' +
          dur +
          '" repeatCount="indefinite"/>' +
          prop +
          "</g>",
      );
    }
    if (scene === 2) {
      const t = [0, 0.22, 0.34, 0.48, 0.55, 0.65, 0.75, 1];
      const rest = [98, 105, 96, 110];
      const grab = [100, 76, 85, 53];
      const low = [99, 104, 85, 107];
      extra = limb(1, [rest, rest, grab, low, low, grab, rest, rest], t);
      const gtimes = [0, 0.34, 0.48, 0.55, 0.65, 1];
      const gp = [[0, 0], [0, 0], [0, 54], [0, 54], [0, 0], [0, 0]];
      const glasses =
        '<g fill="#e7f5fa" fill-opacity=".55" stroke="#365b70" stroke-width="2"><rect x="35" y="46" width="23" height="17" rx="5"/><rect x="62" y="46" width="23" height="17" rx="5"/><path d="M58 51h4"/>';
      extra =
        glasses +
        move(gp, gtimes) +
        '<g fill="#a83e45" stroke="none" opacity="0">' +
        anim("opacity", [0, 0, 1, 1, 0, 0], [0, 0.12, 0.15, 0.49, 0.55, 1]) +
        '<path d="M42 48l3 3 5-1-2 4 2 4-5-1-4 3-1-5-4-2zM72 48l4 4 5-2-1 5 3 3-6 1-3 3-2-5-5-3z"/></g></g>' +
        '<g fill="#a83e45" opacity="0">' +
        anim("opacity", [0, 0, 1, 0, 0], [0, 0.1, 0.13, 0.16, 1]) +
        move([[20, 40], [20, 40], [0, 0], [0, 0], [0, 0]], [0, 0.1, 0.13, 0.16, 1]) +
        '<circle cx="44" cy="53" r="3"/><circle cx="75" cy="54" r="3"/><circle cx="81" cy="48" r="1.5"/></g>' +
        extra;
    }
    if (scene === 4) {
      const t = [0, 0.12, 0.25, 0.35, 0.55, 0.65, 0.78, 0.9, 1];
      const l = [22, 105, 26, 110];
      const g = [20, 77, 33, 66];
      const d = [24, 104, 33, 93];
      const r = [98, 105, 94, 110];
      const sip = [96, 92, 70, 87];
      extra =
        "<g>" +
        move(
          [[0, 0], [0, 0], [0, 27], [0, 27], [0, 27], [0, 27], [0, 0], [0, 0], [0, 0]],
          t,
        ) +
        mask +
        "</g>" +
        limb(-1, [l, g, d, l, l, d, g, l, l], t) +
        limb(
          1,
          [r, r, r, sip, sip, r, r, r, r],
          t,
          '<path d="M-12 -15h20l-3 22h-14z" fill="white" stroke="#9ab6be"/><path d="M-13 -16h22v4h-22z" fill="#173b59"/>',
        );
    }
    return (
      '<svg class="surgeon-art articulated scene-' +
      scene +
      '" viewBox="0 0 120 120"><defs><clipPath id="avatarClip"><rect x="2" y="2" width="116" height="116" rx="24"/></clipPath></defs>' +
      '<rect x="2" y="2" width="116" height="116" rx="24" fill="#e1f1f1"/><g clip-path="url(#avatarClip)">' +
      '<g transform="translate(5 4) scale(.92)"><g class="articulated-body">' +
      body +
      extra +
      "</g></g></g></svg>"
    );
  }

  function cycleAvatar() {
    ui.avatarScene = (ui.avatarScene + 1) % 5;
    const button = document.getElementById("avatarButton");
    if (button) button.innerHTML = surgeonArt();
  }

  // ===== Event wiring =====

  function handleAction(action, element) {
    if (action === "welcome-device") {
      ui.welcomeDevice = element.dataset.device || "";
      renderAll();
      window.scrollTo(0, 0);
      return;
    }
    if (action === "install-android") return installAndroid();
    if (action === "start") return startScoring();
    if (action === "continue-scoring") return continueScoring();
    if (action === "finish-day") return finishDay();
    if (action === "back-home") return backHome();
    if (action === "choose-score") {
      const raw = element.dataset.score;
      return chooseScore(element.dataset.cortex, raw === "N/A" ? "N/A" : Number(raw));
    }
    if (action === "select-view") return selectRadiograph(Number(element.dataset.index));
    if (action === "reset-view") return resetViewerControls();
    if (action === "reload-task") return reloadTask({ confirmFirst: ui.screen === "scoring" });
    if (action === "retry-load") return retryLoadError();
    if (action === "retry-reconcile") return retryReconcile();
    if (action === "validate-current") return validateCurrentAssessment();
    if (action === "clear-session") return clearSession();
    if (action === "cycle-avatar") return cycleAvatar();
    if (action === "submit") return submitCurrentResponse();
    if (action === "check-receipt") return checkReceiptStatus();
    if (action === "retry-submit") return retryPendingSubmission();
    if (action === "edit-response") return editResponse();
    if (action === "dismiss-notice") return dismissNotice();
    if (action === "go-home") {
      if (ui.busy) return;
      ui.scoringSession = false;
      ui.tab = "home";
      ui.screen = "home";
      renderAll();
      window.scrollTo(0, 0);
    }
  }

  function handleKeydown(event) {
    if (ui.screen !== "scoring" || !ui.task || ui.task.status !== "stage") return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    const tag = event.target && event.target.tagName ? event.target.tagName : "";
    if (/INPUT|TEXTAREA|SELECT|BUTTON/.test(tag)) return;
    if (ui.busy || ui.pending || !imagesLoaded()) return;
    const cortex = FS.nextUnanswered(ui.task.cortices, ui.scores);
    if (cortex && /^[1-4nN]$/.test(event.key)) {
      const value = event.key.toLowerCase() === "n" ? "N/A" : Number(event.key);
      chooseScore(cortex, value);
      event.preventDefault();
    } else if (event.key === "Enter" && !cortex) {
      event.preventDefault();
      submitCurrentResponse();
    }
  }

  async function restoreReviewerSession() {
    const epoch = ui.sessionEpoch;
    const restored = await RT.restoreSession();
    if (ui.sessionEpoch !== epoch) return;
    if (!restored || !restored.ok) {
      showSetup(
        restored && restored.hadSession ? "Your session ended. Sign in again." : "",
      );
      return;
    }
    // A restored session is authoritative over any #name= setup prefill:
    // discard the setup-only prefill and load the signed-in local name.
    clearSetupPrefill();
    ui.reviewerName = loadStoredDisplayName();
    resetTelemetrySession();
    ui.goalCelebrated = null;
    ui.progress = null;
    ui.progressAvailable = false;
    await fetchInitial();
  }

  function boot() {
    appRoot.addEventListener("click", function (event) {
      const target = event.target && event.target.closest ? event.target.closest("[data-action]") : null;
      if (!target || !appRoot.contains(target) || target.disabled) return;
      handleAction(target.dataset.action, target);
    });
    const nav = document.getElementById("reviewNav");
    if (nav) {
      nav.addEventListener("click", function (event) {
        const target = event.target && event.target.closest ? event.target.closest("[data-tab]") : null;
        if (!target) return;
        showTab(target.dataset.tab);
      });
    }
    document.addEventListener("keydown", handleKeydown);
    document.addEventListener("visibilitychange", handleVisibilityChange);
    window.addEventListener("scroll", requestTelemetryFlush, { passive: true });
    window.addEventListener("resize", requestTelemetryFlush);
    window.addEventListener("pagehide", revokeAssetUrls);
    window.addEventListener("beforeunload", revokeAssetUrls);
    window.addEventListener("beforeinstallprompt", handleBeforeInstallPrompt);
    window.addEventListener("appinstalled", handleAppInstalled);
    if (typeof RT.onSessionChange === "function") {
      RT.onSessionChange(handleRuntimeSessionChange);
    }
    ensureTelemetry();
    syncFixtureChrome();
    registerServiceWorker();
    ui.reviewerName = isFixture ? "" : loadStoredDisplayName();
    if (!isFixture) {
      const prefill = consumeNamePrefillFragment();
      if (prefill) saveSetupPrefill(prefill);
    }
    const onboarding = resolveOnboarding();
    if (onboarding.show) {
      ui.welcomeDevice = "";
      ui.screen = "welcome";
      renderAll();
      window.scrollTo(0, 0);
      return;
    }
    if (isFixture) {
      ui.transitionMessage = "Loading synthetic fixture preview…";
      ui.screen = "loading";
      renderAll();
      fetchInitial();
      return;
    }
    ui.transitionMessage = "Loading reviewer workspace…";
    ui.screen = "loading";
    renderAll();
    restoreReviewerSession();
  }

  boot();
})();
