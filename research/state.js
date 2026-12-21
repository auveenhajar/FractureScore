/*
 * FS-05 synthetic fixture UI state helpers.
 *
 * WARNING: Fabricated local synthetic preview only. Not production code and
 * not reviewed for research use. No credentials, endpoints or score sums live
 * here. Pure functions only so they can be checked without a browser.
 */
(function (root, factory) {
  "use strict";
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.FSState = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const PROJECTIONS = ["AP", "lateral"];
  const CORTICES = ["medial", "lateral", "anterior", "posterior"];
  const CORTEX_META = {
    medial: { name: "Medial cortex", view: "AP view", projection: "AP" },
    lateral: { name: "Lateral cortex", view: "AP view", projection: "AP" },
    anterior: { name: "Anterior cortex", view: "lateral view", projection: "lateral" },
    posterior: { name: "Posterior cortex", view: "lateral view", projection: "lateral" },
  };
  const SCORE_VALUES = [1, 2, 3, 4, "N/A"];
  const SCORE_LABELS = {
    1: "No callus",
    2: "Nonbridging callus",
    3: "Bridging callus",
    4: "Remodeled cortex",
    "N/A": "Unscorable",
  };
  const MOBILE_LABELS = {
    1: "1 · No callus",
    2: "2 · Nonbridging callus",
    3: "3 · Bridging callus",
    4: "4 · Remodeled cortex",
    "N/A": "N/A · Unscorable",
  };
  const STAGE_RE = /^[0-9a-f]{32}$/;
  const ASSET_RE = /^[0-9a-f]{32}$/;
  const MAX_REQUEST_KEY = 128;
  const MAX_COMMENT_LENGTH = 2000;
  const MAX_DISPLAY_NAME_LENGTH = 200;
  const STUDY_DAY_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
  const STUDY_TIMEZONE_RE = /^[A-Za-z][A-Za-z0-9_+\-]*(?:\/[A-Za-z0-9_+\-]+)*$/;
  const EVENT_TYPES = ["stage_opened", "image_displayed", "page_hidden", "page_visible"];
  const DEVICE_CATEGORIES = ["desktop", "mobile", "tablet"];
  const MAX_CLIENT_SEQ = 1000000;
  const MAX_ELAPSED_MS = 86400000;
  const MAX_VIEWPORT = 10000;
  const EVENT_ID_RE =
    /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
  const SESSION_REF_RE = /^[0-9a-f]{16,64}$/;
  const CLIENT_TIME_RE =
    /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.[0-9]{1,6})?Z$/;

  function isAnswered(value) {
    return value === 1 || value === 2 || value === 3 || value === 4 || value === "N/A";
  }

  function isValidStudyDay(value) {
    if (typeof value !== "string" || !STUDY_DAY_RE.test(value)) return false;
    const year = Number(value.slice(0, 4));
    const month = Number(value.slice(5, 7));
    const day = Number(value.slice(8, 10));
    if (year < 1 || month < 1 || month > 12) return false;
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    return day >= 1 && day <= days[month - 1];
  }

  function isValidStudyTimezone(value) {
    if (typeof value !== "string" || !value || value.length > 64) return false;
    if (value !== value.trim()) return false;
    return STUDY_TIMEZONE_RE.test(value);
  }

  /*
   * Sanitize an optional display name from the study server/preview or the
   * local login field. Rejects empty, overlong and control/bidi/zero-width
   * values instead of inventing a fallback.
   */
  function sanitizeDisplayName(value) {
    if (typeof value !== "string") return null;
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > MAX_DISPLAY_NAME_LENGTH) return null;
    if (/[\u0000-\u001F\u007F-\u009F]/.test(trimmed)) return null;
    if (/[\u061C\u200B\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/.test(trimmed)) return null;
    if (trimmed.indexOf("\u2028") !== -1 || trimmed.indexOf("\u2029") !== -1) return null;
    return trimmed;
  }

  /*
   * Resolve the signed-in display name only from authenticated/server or
   * previously signed-in local storage. Setup prefill is deliberately not
   * accepted here so a personalized link cannot masquerade as an active
   * session identity.
   */
  function resolveSignedInDisplayName(progressDisplayName, storedDisplayName) {
    const fromProgress = sanitizeDisplayName(progressDisplayName);
    if (fromProgress) return fromProgress;
    const fromStorage = sanitizeDisplayName(storedDisplayName);
    return fromStorage || "";
  }

  function hasUnassessable(applicable, scores) {
    if (!Array.isArray(applicable) || !scores || typeof scores !== "object") return false;
    for (let i = 0; i < applicable.length; i++) {
      if (scores[applicable[i]] === "N/A") return true;
    }
    return false;
  }

  /*
   * Validate the optional free-text comment. Any applicable cortex marked
   * "N/A" makes a non-empty trimmed comment required. Mirrors Edge/Postgres
   * comment rules: reject NUL/DEL and C0 controls except tab/LF/CR, trim,
   * then bound trimmed Unicode code points to 2000.
   */
  function validateComment(applicable, scores, comment) {
    const required = hasUnassessable(applicable, scores);
    if (comment !== undefined && comment !== null && typeof comment !== "string") {
      return { valid: false, required: required, trimmed: "", reason: "type" };
    }
    const raw = typeof comment === "string" ? comment : "";
    for (let i = 0; i < raw.length; i++) {
      const code = raw.charCodeAt(i);
      if (
        code === 0x00 ||
        (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) ||
        code === 0x7f
      ) {
        return { valid: false, required: required, trimmed: "", reason: "control" };
      }
    }
    const trimmed = raw.trim();
    if (required && !trimmed) {
      return { valid: false, required: required, trimmed: trimmed, reason: "required" };
    }
    let chars = 0;
    for (const character of trimmed) {
      chars += 1;
      if (chars > MAX_COMMENT_LENGTH) {
        return { valid: false, required: required, trimmed: trimmed, reason: "too_long" };
      }
    }
    return { valid: true, required: required, trimmed: trimmed, reason: null };
  }

  function isValidRequestKey(key) {
    return typeof key === "string" && key.length >= 1 && key.length <= MAX_REQUEST_KEY;
  }

  function assetUrlFor(stage, asset, format) {
    return "/api/asset/" + stage + "/" + asset + "." + format;
  }

  /*
   * Extract only contract fields from GET /api/task. Unknown top-level or
   * nested fields are dropped; asset URLs must be the exact local relative
   * paths for this stage handle; the projection set and cortex set
   * must agree. Returns null on anything unexpected.
   */
  function sanitizeTask(payload) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
    if (payload.status === "complete") return { status: "complete" };
    if (payload.status !== "stage") return null;

    const stage = payload.stage;
    if (typeof stage !== "string" || !STAGE_RE.test(stage)) return null;

    if (!payload.views || typeof payload.views !== "object" || Array.isArray(payload.views)) {
      return null;
    }
    const viewKeys = Object.keys(payload.views);
    if (!viewKeys.length) return null;
    if (viewKeys.some((key) => PROJECTIONS.indexOf(key) === -1)) return null;

    if (!Array.isArray(payload.cortices) || !payload.cortices.length) return null;
    const seenCortices = new Set();
    for (let i = 0; i < payload.cortices.length; i++) {
      const cortex = payload.cortices[i];
      if (typeof cortex !== "string" || !Object.prototype.hasOwnProperty.call(CORTEX_META, cortex)) {
        return null;
      }
      if (seenCortices.has(cortex)) return null;
      seenCortices.add(cortex);
    }

    const views = [];
    for (let i = 0; i < PROJECTIONS.length; i++) {
      const projection = PROJECTIONS[i];
      if (!Object.prototype.hasOwnProperty.call(payload.views, projection)) continue;
      const raw = payload.views[projection];
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
      if (typeof raw.asset !== "string" || !ASSET_RE.test(raw.asset)) return null;
      if (raw.url !== assetUrlFor(stage, raw.asset, "svg")) return null;
      if (raw.png_url !== assetUrlFor(stage, raw.asset, "png")) return null;
      views.push({
        projection: projection,
        asset: raw.asset,
        url: raw.url,
        pngUrl: raw.png_url,
      });
    }
    if (views.length !== viewKeys.length) return null;

    const impliedCortices = [];
    if (views.some((view) => view.projection === "AP")) {
      impliedCortices.push("medial", "lateral");
    }
    if (views.some((view) => view.projection === "lateral")) {
      impliedCortices.push("anterior", "posterior");
    }
    if (payload.cortices.length !== impliedCortices.length) return null;
    for (let i = 0; i < impliedCortices.length; i++) {
      if (!seenCortices.has(impliedCortices[i])) return null;
    }

    return {
      status: "stage",
      stage: stage,
      views: views,
      cortices: impliedCortices,
    };
  }

  /*
   * Accept only participation aggregates with explicit, truthful authority:
   * authoritative:false for local/synthetic fixtures, authoritative:true for
   * the production study server. Missing or non-boolean authority is rejected
   * rather than inferred, and every count/remaining invariant is enforced.
   */
  function sanitizeProgress(payload, options) {
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
    if (payload.authoritative !== false && payload.authoritative !== true) return null;
    if (options && typeof options === "object") {
      if (
        options.expectedAuthoritative !== undefined &&
        payload.authoritative !== options.expectedAuthoritative
      ) {
        return null;
      }
    }
    if (typeof payload.has_current_task !== "boolean") return null;
    const fields = ["completed_tasks", "assigned_tasks", "remaining_tasks"];
    for (let i = 0; i < fields.length; i++) {
      const value = payload[fields[i]];
      if (!Number.isInteger(value) || value < 0) return null;
    }
    if (payload.completed_tasks > payload.assigned_tasks) return null;
    if (payload.remaining_tasks !== payload.assigned_tasks - payload.completed_tasks) return null;
    let scheduledLaterTasks;
    if (payload.future_scheduled_tasks !== undefined) {
      if (
        !Number.isInteger(payload.future_scheduled_tasks) ||
        payload.future_scheduled_tasks < 0 ||
        payload.future_scheduled_tasks > payload.remaining_tasks
      ) {
        return null;
      }
      scheduledLaterTasks = payload.future_scheduled_tasks;
    }
    const result = {
      completedTasks: payload.completed_tasks,
      assignedTasks: payload.assigned_tasks,
      remainingTasks: payload.remaining_tasks,
      hasCurrentTask: payload.has_current_task,
      authoritative: payload.authoritative,
    };
    if (scheduledLaterTasks !== undefined) {
      result.futureScheduledTasks = scheduledLaterTasks;
    }
    // Legacy local adapters omit daily fields; keep the old shape unchanged
    // when they are absent. Backend progress may add a recommended daily goal
    // and the current UTC day's completed count.
    if (payload.daily_goal !== undefined && payload.daily_goal !== null) {
      if (!Number.isInteger(payload.daily_goal) || payload.daily_goal < 0 || payload.daily_goal > 10000) {
        return null;
      }
      result.dailyGoal = payload.daily_goal;
    }
    if (payload.completed_today !== undefined && payload.completed_today !== null) {
      if (!Number.isInteger(payload.completed_today) || payload.completed_today < 0) {
        return null;
      }
      if (payload.completed_today > payload.completed_tasks) return null;
      result.completedToday = payload.completed_today;
    }
    // Optional authoritative study-day fields. Invalid values reject the
    // progress payload rather than being guessed or fabricated client-side.
    if (payload.streak_days !== undefined) {
      if (
        !Number.isInteger(payload.streak_days) ||
        payload.streak_days < 0 ||
        payload.streak_days > payload.completed_tasks
      ) {
        return null;
      }
      result.streakDays = payload.streak_days;
    }
    if (payload.study_day !== undefined) {
      if (!isValidStudyDay(payload.study_day)) return null;
      result.studyDay = payload.study_day;
    }
    if (payload.study_timezone !== undefined) {
      if (!isValidStudyTimezone(payload.study_timezone)) return null;
      result.studyTimezone = payload.study_timezone;
    }
    if (payload.display_name !== undefined) {
      const displayName = sanitizeDisplayName(payload.display_name);
      if (!displayName) return null;
      result.displayName = displayName;
    }
    return result;
  }

  /*
   * Recommended daily goal status from sanitized progress. The goal is a
   * participation-only recommendation, never a cap; completed counts may
   * exceed it. Missing legacy daily fields make the status unavailable rather
   * than inventing a goal or day count. Goal value 0 means no recommendation.
   */
  function dailyGoalStatus(progress) {
    const unavailable = {
      available: false,
      completed: 0,
      goal: null,
      hasGoal: false,
      reached: false,
      extra: 0,
      percent: 0,
    };
    if (!progress || typeof progress !== "object" || Array.isArray(progress)) return unavailable;
    const goal = progress.dailyGoal;
    const completed = progress.completedToday;
    if (!Number.isInteger(goal) || goal < 0 || goal > 10000) return unavailable;
    if (!Number.isInteger(completed) || completed < 0) return unavailable;
    const hasGoal = goal > 0;
    const reached = hasGoal && completed >= goal;
    const extra = reached ? completed - goal : 0;
    const percent = hasGoal ? Math.min(100, Math.round((completed / goal) * 100)) : 0;
    return {
      available: true,
      completed: completed,
      goal: goal,
      hasGoal: hasGoal,
      reached: reached,
      extra: extra,
      percent: percent,
    };
  }

  function goalCelebrationKey(dayKey, goal) {
    if (!isValidStudyDay(dayKey)) return null;
    if (!Number.isInteger(goal) || goal <= 0 || goal > 10000) return null;
    // Celebrate at most once per authoritative study day; a same-day goal
    // threshold change does not trigger a second congratulation.
    return dayKey;
  }

  /*
   * Decide whether reaching the recommended daily goal should be celebrated
   * once for the current UTC date. lastKey stores the previous celebrated
   * "YYYY-MM-DD" date; repeated renders, over-goal completions and same-day
   * goal threshold changes do not celebrate again, while a new date with a
   * positive reached goal can celebrate once.
   */
  function evaluateGoalCelebration(progress, lastKey, dayKey) {
    const status = dailyGoalStatus(progress);
    const previous = typeof lastKey === "string" && lastKey ? lastKey : null;
    if (!status.available || !status.reached) {
      return { status: status, celebrate: false, key: previous, lastKey: previous };
    }
    const key = goalCelebrationKey(dayKey, status.goal);
    if (!key) {
      return { status: status, celebrate: false, key: previous, lastKey: previous };
    }
    return {
      status: status,
      celebrate: previous !== key,
      key: key,
      lastKey: key,
    };
  }

  function validateScores(applicable, scores) {
    const missing = [];
    if (!Array.isArray(applicable) || !applicable.length) {
      return { complete: false, missing: [] };
    }
    for (let i = 0; i < applicable.length; i++) {
      const cortex = applicable[i];
      const value = scores && typeof scores === "object" ? scores[cortex] : undefined;
      if (!isAnswered(value)) missing.push(cortex);
    }
    return { complete: missing.length === 0, missing: missing };
  }

  function initialViewStates(views) {
    const states = {};
    if (!Array.isArray(views)) return states;
    for (let i = 0; i < views.length; i++) {
      const view = views[i];
      if (!view || typeof view !== "object") continue;
      if (PROJECTIONS.indexOf(view.projection) === -1) continue;
      states[view.projection] = "loading";
    }
    return states;
  }

  function recordViewState(states, projection, outcome) {
    const next = {};
    if (states && typeof states === "object" && !Array.isArray(states)) {
      for (let i = 0; i < PROJECTIONS.length; i++) {
        const key = PROJECTIONS[i];
        if (states[key] === "loading" || states[key] === "loaded" || states[key] === "error") {
          next[key] = states[key];
        }
      }
    }
    if (PROJECTIONS.indexOf(projection) === -1) return next;
    if (outcome !== "loaded" && outcome !== "error") return next;
    next[projection] = outcome;
    return next;
  }

  function allViewsLoaded(states, views) {
    if (!Array.isArray(views) || !views.length) return false;
    if (!states || typeof states !== "object" || Array.isArray(states)) return false;
    for (let i = 0; i < views.length; i++) {
      const view = views[i];
      if (!view || PROJECTIONS.indexOf(view.projection) === -1) return false;
      if (states[view.projection] !== "loaded") return false;
    }
    return true;
  }

  function anyViewError(states, views) {
    if (!Array.isArray(views) || !views.length) return false;
    if (!states || typeof states !== "object" || Array.isArray(states)) return false;
    for (let i = 0; i < views.length; i++) {
      const view = views[i];
      if (view && states[view.projection] === "error") return true;
    }
    return false;
  }

  function submissionAllowed(viewStates, views, applicable, scores, comment) {
    return (
      allViewsLoaded(viewStates, views) &&
      validateScores(applicable, scores).complete &&
      validateComment(applicable, scores, comment).valid
    );
  }

  /*
   * Compare a freshly fetched /api/task against the unconfirmed pending
   * payload. Only an exact current stage handle match confirms the same
   * unlocked assessment; complete or a different handle discards stale
   * local scores.
   */
  function resolveRecovery(task, pending) {
    if (!pending || typeof pending !== "object" || Array.isArray(pending)) {
      return { kind: "invalid", keepPending: true, keepScores: true, confirmedStage: null };
    }
    if (typeof pending.expected_stage !== "string" || !STAGE_RE.test(pending.expected_stage)) {
      return { kind: "invalid", keepPending: true, keepScores: true, confirmedStage: null };
    }
    if (!isValidRequestKey(pending.request_key)) {
      return { kind: "invalid", keepPending: true, keepScores: true, confirmedStage: null };
    }
    if (!task || typeof task !== "object" || Array.isArray(task)) {
      return { kind: "invalid", keepPending: true, keepScores: true, confirmedStage: null };
    }
    if (task.status === "complete") {
      return { kind: "complete", keepPending: false, keepScores: false, confirmedStage: null };
    }
    if (task.status !== "stage" || typeof task.stage !== "string" || !STAGE_RE.test(task.stage)) {
      return { kind: "invalid", keepPending: true, keepScores: true, confirmedStage: null };
    }
    if (task.stage === pending.expected_stage) {
      return {
        kind: "same_stage",
        keepPending: true,
        keepScores: true,
        confirmedStage: task.stage,
      };
    }
    return { kind: "changed_stage", keepPending: false, keepScores: false, confirmedStage: null };
  }

  function pendingConfirmed(pending, confirmedStage) {
    return !!(
      pending &&
      typeof pending === "object" &&
      !Array.isArray(pending) &&
      typeof pending.expected_stage === "string" &&
      STAGE_RE.test(pending.expected_stage) &&
      isValidRequestKey(pending.request_key) &&
      typeof confirmedStage === "string" &&
      confirmedStage === pending.expected_stage
    );
  }

  function canRetryPending(pending, confirmedStage, viewStates, views) {
    if (!pendingConfirmed(pending, confirmedStage)) return false;
    return allViewsLoaded(viewStates, views);
  }

  function canEditPending(pending, confirmedStage, viewStates, views) {
    if (!pendingConfirmed(pending, confirmedStage)) return false;
    return allViewsLoaded(viewStates, views);
  }

  function nextUnanswered(applicable, scores) {
    if (!Array.isArray(applicable)) return null;
    for (let i = 0; i < applicable.length; i++) {
      const cortex = applicable[i];
      const value = scores && typeof scores === "object" ? scores[cortex] : undefined;
      if (!isAnswered(value)) return cortex;
    }
    return null;
  }

  function toggleScore(applicable, scores, cortex, value) {
    const next = {};
    if (Array.isArray(applicable) && scores && typeof scores === "object") {
      for (let i = 0; i < applicable.length; i++) {
        const name = applicable[i];
        if (isAnswered(scores[name])) next[name] = scores[name];
      }
    }
    if (!Array.isArray(applicable) || applicable.indexOf(cortex) === -1) return next;
    if (!Object.prototype.hasOwnProperty.call(CORTEX_META, cortex)) return next;
    if (!isAnswered(value)) return next;
    if (next[cortex] === value) {
      delete next[cortex];
    } else {
      next[cortex] = value;
    }
    return next;
  }

  /*
   * Build the exact POST /api/submit body. Only expected_stage, request_key,
   * the currently applicable cortices and an optional trimmed comment are
   * included; "N/A" stays distinct from an absent cortex. A non-empty comment
   * is required whenever any applicable cortex is "N/A".
   */
  function buildSubmission(stage, requestKey, applicable, scores, comment) {
    if (typeof stage !== "string" || !STAGE_RE.test(stage)) return null;
    if (!isValidRequestKey(requestKey)) return null;
    if (!Array.isArray(applicable) || !applicable.length) return null;
    const seen = new Set();
    const cortices = {};
    for (let i = 0; i < applicable.length; i++) {
      const cortex = applicable[i];
      if (typeof cortex !== "string" || !Object.prototype.hasOwnProperty.call(CORTEX_META, cortex)) {
        return null;
      }
      if (seen.has(cortex)) return null;
      seen.add(cortex);
      const value = scores && typeof scores === "object" ? scores[cortex] : undefined;
      if (!isAnswered(value)) return null;
      cortices[cortex] = value;
    }
    const commentCheck = validateComment(applicable, scores, comment);
    if (!commentCheck.valid) return null;
    const payload = {
      expected_stage: stage,
      request_key: requestKey,
      cortices: cortices,
    };
    if (commentCheck.trimmed) {
      payload.comment = commentCheck.trimmed;
    }
    return payload;
  }

  function buildReceiptPath(pending) {
    if (!pending || typeof pending !== "object" || Array.isArray(pending)) return null;
    const stage = pending.expected_stage;
    const key = pending.request_key;
    if (typeof stage !== "string" || !STAGE_RE.test(stage)) return null;
    if (!isValidRequestKey(key)) return null;
    return (
      "/api/receipt?expected_stage=" +
      encodeURIComponent(stage) +
      "&request_key=" +
      encodeURIComponent(key)
    );
  }

  function hexRequestKey(bytes) {
    if (!bytes || typeof bytes.length !== "number" || bytes.length < 16) return null;
    let out = "fs-syn-";
    for (let i = 0; i < 16; i++) {
      const byte = bytes[i];
      if (!Number.isInteger(byte) || byte < 0 || byte > 255) return null;
      out += byte.toString(16).padStart(2, "0");
    }
    return isValidRequestKey(out) ? out : null;
  }

  function generateRequestKey(cryptoObj) {
    if (!cryptoObj || typeof cryptoObj.getRandomValues !== "function") return null;
    const bytes = new Uint8Array(16);
    try {
      cryptoObj.getRandomValues(bytes);
    } catch (error) {
      return null;
    }
    return hexRequestKey(bytes);
  }

  function classifySubmitResult(result) {
    if (!result || result.networkError || !Number.isInteger(result.status) || result.status === 0) {
      return { kind: "uncertain", code: "network" };
    }
    const status = result.status;
    const body = result.body;
    if (status === 401) return { kind: "unauthorized", code: "unauthorized" };
    if (status === 404) return { kind: "unavailable", code: "not_available" };
    if (status === 409) return { kind: "conflict", code: "conflict" };
    if (status === 426) return { kind: "outdated", code: "client_outdated" };
    if (status === 200) {
      if (body && typeof body === "object" && !Array.isArray(body) && body.status === "locked") {
        return { kind: "locked", code: "locked" };
      }
      return { kind: "uncertain", code: "unexpected_response" };
    }
    if (status === 400 || status === 413 || status === 415) {
      return { kind: "invalid", code: "invalid_submission" };
    }
    return { kind: "uncertain", code: status >= 500 ? "server_error" : "unexpected_status" };
  }

  function loadErrorRetryAction(reason) {
    if (reason === "start") return "start";
    if (reason === "resume" || reason === "reload") return "resume";
    return "read-only";
  }

  function classifyReceiptResult(result) {
    if (!result || result.networkError || !Number.isInteger(result.status) || result.status === 0) {
      return { kind: "unavailable", code: "network" };
    }
    const status = result.status;
    const body = result.body;
    if (status === 401) return { kind: "unauthorized", code: "unauthorized" };
    if (status === 404) return { kind: "unavailable", code: "not_found" };
    if (status === 426) return { kind: "outdated", code: "client_outdated" };
    if (status === 200) {
      if (body && typeof body === "object" && !Array.isArray(body) && typeof body.locked === "boolean") {
        return { kind: body.locked ? "locked" : "not_locked", code: body.locked ? "locked" : "not_locked" };
      }
      return { kind: "unavailable", code: "unexpected_response" };
    }
    return { kind: "unavailable", code: status >= 500 ? "server_error" : "unexpected_status" };
  }

  /*
   * Provisional privacy-minimizing telemetry builders. These helpers emit
   * only the fixed allowlist and ignore all other fields.
   */
  function hexOpaqueId(bytes) {
    if (!bytes || typeof bytes.length !== "number" || bytes.length !== 16) return null;
    let out = "";
    for (let i = 0; i < 16; i++) {
      const byte = bytes[i];
      if (!Number.isInteger(byte) || byte < 0 || byte > 255) return null;
      out += byte.toString(16).padStart(2, "0");
    }
    return out;
  }

  function generateOpaqueId(cryptoObj) {
    if (!cryptoObj || typeof cryptoObj.getRandomValues !== "function") return null;
    const bytes = new Uint8Array(16);
    try {
      cryptoObj.getRandomValues(bytes);
    } catch (error) {
      return null;
    }
    return hexOpaqueId(bytes);
  }

  function generateSessionRef(cryptoObj) {
    return generateOpaqueId(cryptoObj);
  }

  function generateClientEventId(cryptoObj) {
    return generateOpaqueId(cryptoObj);
  }

  function coarseDeviceCategory(userAgent) {
    if (typeof userAgent !== "string" || !userAgent) return null;
    if (/iPad|Tablet|PlayBook|Silk/i.test(userAgent)) return "tablet";
    if (/Android/i.test(userAgent) && !/Mobile/i.test(userAgent)) return "tablet";
    if (/Mobi|iPhone|iPod|Android/i.test(userAgent)) return "mobile";
    return "desktop";
  }

  function clampElapsedMs(value) {
    if (typeof value !== "number" || !Number.isFinite(value)) return null;
    if (value <= 0) return 0;
    if (value >= MAX_ELAPSED_MS) return MAX_ELAPSED_MS;
    return Math.round(value);
  }

  function isValidClientTime(value) {
    if (typeof value !== "string" || value.length < 20 || value.length > 40) return false;
    const match = CLIENT_TIME_RE.exec(value);
    if (!match) return false;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const minute = Number(match[5]);
    const second = Number(match[6]);
    if (year < 1 || month < 1 || month > 12) return false;
    if (hour > 23 || minute > 59 || second > 59) return false;
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    return day >= 1 && day <= days[month - 1];
  }

  function isElementVisible(snapshot) {
    if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) return false;
    if (snapshot.pageVisible !== true) return false;
    if (snapshot.connected !== true) return false;
    if (snapshot.display === "none") return false;
    if (snapshot.visibility === "hidden" || snapshot.visibility === "collapse") return false;
    if (snapshot.offsetParent !== true) return false;
    if (!Number.isFinite(snapshot.rects) || snapshot.rects <= 0) return false;
    const rect = snapshot.rect;
    const viewport = snapshot.viewport;
    if (!rect || typeof rect !== "object" || Array.isArray(rect)) return false;
    if (!viewport || typeof viewport !== "object" || Array.isArray(viewport)) return false;
    const values = [
      rect.top,
      rect.left,
      rect.right,
      rect.bottom,
      rect.width,
      rect.height,
      viewport.width,
      viewport.height,
    ];
    for (let i = 0; i < values.length; i++) {
      if (!Number.isFinite(values[i])) return false;
    }
    if (rect.width <= 0 || rect.height <= 0) return false;
    if (viewport.width <= 0 || viewport.height <= 0) return false;
    return (
      rect.right > 0 &&
      rect.left < viewport.width &&
      rect.bottom > 0 &&
      rect.top < viewport.height
    );
  }

  function visibilityTransition(lastHidden, hidden) {
    const wasHidden = lastHidden === true;
    const isHidden = hidden === true;
    if (wasHidden === isHidden) return { changed: false, hidden: isHidden, eventType: null };
    return {
      changed: true,
      hidden: isHidden,
      eventType: isHidden ? "page_hidden" : "page_visible",
    };
  }

  function isImageDisplayed(viewSnapshot, imageSnapshot) {
    return isElementVisible(viewSnapshot) && isElementVisible(imageSnapshot);
  }

  function hasPendingTelemetry(openedAt, loaded, displayed, stage, views) {
    if (!openedAt || typeof openedAt !== "object" || Array.isArray(openedAt)) return true;
    if (!Object.prototype.hasOwnProperty.call(openedAt, stage)) return true;
    if (!Array.isArray(views)) return false;
    for (let i = 0; i < views.length; i++) {
      const view = views[i];
      const projection = view && typeof view === "object" ? view.projection : null;
      if (typeof projection !== "string") continue;
      const key = stage + ":" + projection;
      const wasLoaded =
        loaded && typeof loaded === "object" && !Array.isArray(loaded) && loaded[key] === true;
      const wasDisplayed =
        displayed &&
        typeof displayed === "object" &&
        !Array.isArray(displayed) &&
        displayed[key] === true;
      if (wasLoaded && !wasDisplayed) return true;
    }
    return false;
  }

  function buildTelemetryEvent(options) {
    if (!options || typeof options !== "object" || Array.isArray(options)) return null;
    const clientEventId = options.clientEventId;
    if (typeof clientEventId !== "string" || !EVENT_ID_RE.test(clientEventId)) return null;
    const normalizedEventId = clientEventId.toLowerCase();
    const sessionRef = options.sessionRef;
    if (typeof sessionRef !== "string" || !SESSION_REF_RE.test(sessionRef)) return null;
    const stage = options.stage;
    if (typeof stage !== "string" || !STAGE_RE.test(stage)) return null;
    const eventType = options.eventType;
    if (typeof eventType !== "string" || EVENT_TYPES.indexOf(eventType) === -1) return null;
    const clientSeq = options.clientSeq;
    if (!Number.isInteger(clientSeq) || clientSeq < 1 || clientSeq > MAX_CLIENT_SEQ) return null;
    const projection = options.projection;
    let projectionValue = null;
    if (eventType === "image_displayed") {
      if (projection !== "AP" && projection !== "lateral") return null;
      projectionValue = projection;
    } else if (projection !== undefined && projection !== null) {
      return null;
    }
    const payload = {
      client_event_id: normalizedEventId,
      session_ref: sessionRef,
      stage: stage,
      event_type: eventType,
      client_seq: clientSeq,
    };
    if (projectionValue) payload.projection = projectionValue;
    const elapsed = clampElapsedMs(options.elapsedMs);
    if (elapsed !== null) payload.elapsed_ms = elapsed;
    const clientTime = options.clientTime;
    if (isValidClientTime(clientTime)) {
      payload.client_time = clientTime;
    }
    const deviceCategory = options.deviceCategory;
    if (
      typeof deviceCategory === "string" &&
      DEVICE_CATEGORIES.indexOf(deviceCategory) !== -1
    ) {
      payload.device_category = deviceCategory;
    }
    const width = options.viewportWidth;
    const height = options.viewportHeight;
    if (
      Number.isInteger(width) &&
      Number.isInteger(height) &&
      width >= 1 &&
      width <= MAX_VIEWPORT &&
      height >= 1 &&
      height <= MAX_VIEWPORT
    ) {
      payload.viewport_width = width;
      payload.viewport_height = height;
    }
    return payload;
  }

  return {
    PROJECTIONS: PROJECTIONS,
    CORTICES: CORTICES,
    CORTEX_META: CORTEX_META,
    SCORE_VALUES: SCORE_VALUES,
    SCORE_LABELS: SCORE_LABELS,
    MOBILE_LABELS: MOBILE_LABELS,
    MAX_COMMENT_LENGTH: MAX_COMMENT_LENGTH,
    isAnswered: isAnswered,
    isValidStudyDay: isValidStudyDay,
    isValidStudyTimezone: isValidStudyTimezone,
    sanitizeDisplayName: sanitizeDisplayName,
    resolveSignedInDisplayName: resolveSignedInDisplayName,
    hasUnassessable: hasUnassessable,
    validateComment: validateComment,
    isValidRequestKey: isValidRequestKey,
    sanitizeTask: sanitizeTask,
    sanitizeProgress: sanitizeProgress,
    dailyGoalStatus: dailyGoalStatus,
    goalCelebrationKey: goalCelebrationKey,
    evaluateGoalCelebration: evaluateGoalCelebration,
    validateScores: validateScores,
    initialViewStates: initialViewStates,
    recordViewState: recordViewState,
    allViewsLoaded: allViewsLoaded,
    anyViewError: anyViewError,
    submissionAllowed: submissionAllowed,
    resolveRecovery: resolveRecovery,
    pendingConfirmed: pendingConfirmed,
    canRetryPending: canRetryPending,
    canEditPending: canEditPending,
    nextUnanswered: nextUnanswered,
    toggleScore: toggleScore,
    buildSubmission: buildSubmission,
    buildReceiptPath: buildReceiptPath,
    hexRequestKey: hexRequestKey,
    generateRequestKey: generateRequestKey,
    classifySubmitResult: classifySubmitResult,
    classifyReceiptResult: classifyReceiptResult,
    loadErrorRetryAction: loadErrorRetryAction,
    EVENT_TYPES: EVENT_TYPES,
    DEVICE_CATEGORIES: DEVICE_CATEGORIES,
    MAX_CLIENT_SEQ: MAX_CLIENT_SEQ,
    MAX_ELAPSED_MS: MAX_ELAPSED_MS,
    MAX_VIEWPORT: MAX_VIEWPORT,
    hexOpaqueId: hexOpaqueId,
    generateSessionRef: generateSessionRef,
    generateClientEventId: generateClientEventId,
    coarseDeviceCategory: coarseDeviceCategory,
    clampElapsedMs: clampElapsedMs,
    isValidClientTime: isValidClientTime,
    isElementVisible: isElementVisible,
    visibilityTransition: visibilityTransition,
    isImageDisplayed: isImageDisplayed,
    hasPendingTelemetry: hasPendingTelemetry,
    buildTelemetryEvent: buildTelemetryEvent,
  };
});
