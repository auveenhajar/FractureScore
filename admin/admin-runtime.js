/*
 * FS-28 production admin runtime adapter.
 *
 * WARNING: The production Supabase branch is implemented against the reviewed
 * synthetic admin API contract and has NOT been deployed or exercised against
 * a live Supabase project, Auth service, Edge API or real credentials. It
 * contains no embedded endpoints, keys, service-role secrets or clinical data.
 *
 * In fixture mode the existing loopback fixture proxy flow in admin.js is
 * unchanged. In production (mode "supabase") this module owns admin sign-in
 * and session handling through Supabase Auth REST, single-flight token refresh,
 * Bearer-authenticated admin API requests and neutral error results. Auth
 * session material is kept only in browser local storage under the single key
 * "fs_admin_auth_session_v1" (XSS/SPA tradeoff documented in README.md);
 * tokens/expiry/subject are the only persisted fields. Tokens are never placed
 * in URLs or logs. Pure helpers are exported for browser-independent Node
 * tests.
 */
(function (root, factory) {
  "use strict";
  const api = factory();
  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }
  if (root) {
    root.FSAdminRuntime = api;
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const API_CONTRACT_VERSION = "fs15-api-v2";
  const CLIENT_CONTRACT_HEADER = "X-FS-Client-Contract";
  const AUTH_STORAGE_KEY = "fs_admin_auth_session_v1";
  const AUTH_CHANNEL_NAME = "fs_admin_auth_session_sync";
  const AUTH_TOKEN_PATH = "/auth/v1/token";
  const AUTH_LOGOUT_PATH = "/auth/v1/logout";
  const AUTH_USER_PATH = "/auth/v1/user";
  const REFRESH_SKEW_MS = 30000;
  const REQUEST_TIMEOUT_MS = 120000;
  const AUTH_TIMEOUT_MS = 15000;
  const MAX_CREDENTIAL_LENGTH = 4096;
  const MAX_DISPLAY_NAME_LENGTH = 200;
  const SIGN_IN_FAILED_MESSAGE =
    "Sign-in failed. Check your email and password.";
  const PRODUCTION_CONFIG_KEYS = {
    mode: true,
    supabaseUrl: true,
    supabaseAnonKey: true,
    apiBase: true,
    allowedOrigin: true,
    reviewerAppUrl: true,
  };
  const FIXTURE_CONFIG_KEYS = { mode: true };
  const ADMIN_API_PATH = "/functions/v1/research-admin-api";
  const REVIEWER_APP_PATH_SUFFIX = "/research/";
  const PUBLISHABLE_KEY_RE = /^sb_publishable_[A-Za-z0-9_-]{16,}$/;
  const ADMIN_API_PATH_RE =
    /^\/api\/admin\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/;
  // Aligns with the reviewer name-prefill parser: C0/C1 controls, bidi
  // controls (U+061C, U+200E/U+200F, U+202A-U+202E, U+2066-U+2069), zero-width
  // space U+200B, BOM U+FEFF and line/paragraph separators U+2028/U+2029.
  const FORBIDDEN_DISPLAY_NAME_RE =
    /[\u0000-\u001F\u007F-\u009F\u061C\u200B\u200E\u200F\u202A-\u202E\u2066-\u2069\u2028\u2029\uFEFF]/;

  function isPlainObject(value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
  }

  function hasOnlyAllowedKeys(value, allowed) {
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i += 1) {
      if (!Object.prototype.hasOwnProperty.call(allowed, keys[i])) {
        return false;
      }
    }
    return true;
  }

  function validateHttpsOrigin(value) {
    if (typeof value !== "string" || !value || value.length > 2048) {
      return null;
    }
    if (value !== value.trim() || /\s/.test(value)) {
      return null;
    }
    let parsed;
    try {
      parsed = new URL(value);
    } catch (error) {
      return null;
    }
    if (parsed.protocol !== "https:") {
      return null;
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      return null;
    }
    if (parsed.pathname !== "/" && parsed.pathname !== "") {
      return null;
    }
    return parsed.origin;
  }

  function validateSupabaseUrl(value) {
    const origin = validateHttpsOrigin(value);
    if (!origin) {
      return null;
    }
    if (value !== origin) {
      return null;
    }
    return origin;
  }

  function validateAllowedOrigin(value) {
    const origin = validateHttpsOrigin(value);
    if (!origin) {
      return null;
    }
    if (value !== origin) {
      return null;
    }
    return origin;
  }

  function validateApiBase(value) {
    if (typeof value !== "string" || !value || value.length > 2048) {
      return null;
    }
    if (value !== value.trim() || /\s/.test(value)) {
      return null;
    }
    let parsed;
    try {
      parsed = new URL(value);
    } catch (error) {
      return null;
    }
    if (parsed.protocol !== "https:") {
      return null;
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      return null;
    }
    if (parsed.pathname !== ADMIN_API_PATH) {
      return null;
    }
    const normalized = parsed.origin + parsed.pathname;
    if (value !== normalized) {
      return null;
    }
    return normalized;
  }

  function validateReviewerAppUrl(value) {
    if (typeof value !== "string" || !value || value.length > 2048) {
      return null;
    }
    if (value !== value.trim() || /\s/.test(value)) {
      return null;
    }
    if (value.indexOf("?") !== -1 || value.indexOf("#") !== -1) {
      return null;
    }
    let parsed;
    try {
      parsed = new URL(value);
    } catch (error) {
      return null;
    }
    if (parsed.protocol !== "https:") {
      return null;
    }
    if (parsed.username || parsed.password || parsed.search || parsed.hash) {
      return null;
    }
    if (!parsed.pathname) {
      return null;
    }
    const normalized = parsed.origin + parsed.pathname;
    if (value !== normalized) {
      return null;
    }
    if (
      parsed.pathname.length < REVIEWER_APP_PATH_SUFFIX.length ||
      parsed.pathname.slice(-REVIEWER_APP_PATH_SUFFIX.length) !==
        REVIEWER_APP_PATH_SUFFIX
    ) {
      return null;
    }
    return normalized;
  }

  function decodeBase64UrlJson(segment) {
    if (
      typeof segment !== "string" ||
      !segment ||
      !/^[A-Za-z0-9_-]+$/.test(segment)
    ) {
      return null;
    }
    let base64 = segment.replace(/-/g, "+").replace(/_/g, "/");
    while (base64.length % 4 !== 0) {
      base64 += "=";
    }
    try {
      let binary;
      if (typeof atob === "function") {
        binary = atob(base64);
      } else if (typeof Buffer !== "undefined") {
        binary = Buffer.from(base64, "base64").toString("binary");
      } else {
        return null;
      }
      if (typeof TextDecoder !== "function") {
        return null;
      }
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i += 1) {
        bytes[i] = binary.charCodeAt(i);
      }
      return JSON.parse(new TextDecoder().decode(bytes));
    } catch (error) {
      return null;
    }
  }

  function validatePublicKey(value) {
    if (typeof value !== "string") {
      return null;
    }
    if (
      value !== value.trim() ||
      !value ||
      value.length > MAX_CREDENTIAL_LENGTH
    ) {
      return null;
    }
    if (/\s/.test(value)) {
      return null;
    }
    const lowered = value.toLowerCase();
    if (lowered.indexOf("service_role") !== -1) {
      return null;
    }
    if (lowered.indexOf("sb_secret_") === 0) {
      return null;
    }
    if (value.slice(0, 15) === "sb_publishable_") {
      // New Supabase publishable keys: exact prefix plus at least 16
      // URL-safe characters. Reject malformed/arbitrary non-dotted strings.
      return PUBLISHABLE_KEY_RE.test(value) ? value : null;
    }
    if (value.indexOf(".") !== -1) {
      // Legacy Supabase anon keys are three-part JWTs: decode the base64url
      // payload and require role "anon", rejecting service_role or any other
      // role.
      const parts = value.split(".");
      if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) {
        return null;
      }
      const payload = decodeBase64UrlJson(parts[1]);
      if (!isPlainObject(payload) || payload.role !== "anon") {
        return null;
      }
      return value;
    }
    return null;
  }

  /*
   * Validate the public admin runtime configuration. A missing/unloadable
   * runtime config fails closed rather than defaulting to fixture mode; the
   * checked-in admin-runtime-config.js explicitly supplies {mode:"fixture"}.
   * Malformed or incomplete production config also fails closed with a neutral
   * error code.
   */
  function parseAdminRuntimeConfig(rawConfig, locationOrigin) {
    if (rawConfig === undefined || rawConfig === null) {
      return { ok: false, mode: null, error: "invalid_config" };
    }
    if (!isPlainObject(rawConfig)) {
      return { ok: false, mode: null, error: "invalid_config" };
    }
    if (rawConfig.mode === "fixture") {
      if (!hasOnlyAllowedKeys(rawConfig, FIXTURE_CONFIG_KEYS)) {
        return { ok: false, mode: null, error: "invalid_config" };
      }
      return { ok: true, mode: "fixture" };
    }
    if (rawConfig.mode !== "supabase") {
      return { ok: false, mode: null, error: "invalid_config" };
    }
    if (!hasOnlyAllowedKeys(rawConfig, PRODUCTION_CONFIG_KEYS)) {
      return { ok: false, mode: "supabase", error: "invalid_config" };
    }
    const supabaseUrl = validateSupabaseUrl(rawConfig.supabaseUrl);
    const supabaseAnonKey = validatePublicKey(rawConfig.supabaseAnonKey);
    const apiBase = validateApiBase(rawConfig.apiBase);
    if (!supabaseUrl || !supabaseAnonKey || !apiBase) {
      return { ok: false, mode: "supabase", error: "invalid_config" };
    }
    if (new URL(apiBase).origin !== supabaseUrl) {
      return { ok: false, mode: "supabase", error: "invalid_config" };
    }
    if (!Object.prototype.hasOwnProperty.call(rawConfig, "allowedOrigin")) {
      return { ok: false, mode: "supabase", error: "invalid_config" };
    }
    const allowedOrigin = validateAllowedOrigin(rawConfig.allowedOrigin);
    if (!allowedOrigin) {
      return { ok: false, mode: "supabase", error: "invalid_config" };
    }
    if (
      typeof locationOrigin === "string" &&
      locationOrigin &&
      locationOrigin !== allowedOrigin
    ) {
      return { ok: false, mode: "supabase", error: "origin_mismatch" };
    }
    if (!Object.prototype.hasOwnProperty.call(rawConfig, "reviewerAppUrl")) {
      return { ok: false, mode: "supabase", error: "invalid_config" };
    }
    const reviewerAppUrl = validateReviewerAppUrl(rawConfig.reviewerAppUrl);
    if (!reviewerAppUrl) {
      return { ok: false, mode: "supabase", error: "invalid_config" };
    }
    return {
      ok: true,
      mode: "supabase",
      supabaseUrl: supabaseUrl,
      supabaseAnonKey: supabaseAnonKey,
      apiBase: apiBase,
      allowedOrigin: allowedOrigin,
      reviewerAppUrl: reviewerAppUrl,
    };
  }

  function isSupabaseConfig(config) {
    return !!(
      isPlainObject(config) &&
      config.mode === "supabase" &&
      typeof config.supabaseUrl === "string" &&
      typeof config.supabaseAnonKey === "string" &&
      typeof config.apiBase === "string"
    );
  }

  function isOpaqueCredential(value) {
    return (
      typeof value === "string" &&
      value.length > 0 &&
      value.length <= MAX_CREDENTIAL_LENGTH &&
      !/\s/.test(value)
    );
  }

  function buildPasswordTokenRequest(config, email, password) {
    if (!isSupabaseConfig(config)) {
      return null;
    }
    if (
      typeof email !== "string" ||
      !email ||
      email.length > 512 ||
      /\s/.test(email)
    ) {
      return null;
    }
    if (
      typeof password !== "string" ||
      !password ||
      password.length > MAX_CREDENTIAL_LENGTH
    ) {
      return null;
    }
    return {
      url: config.supabaseUrl + AUTH_TOKEN_PATH + "?grant_type=password",
      method: "POST",
      headers: {
        apikey: config.supabaseAnonKey,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ email: email, password: password }),
    };
  }

  function buildRefreshTokenRequest(config, refreshToken) {
    if (!isSupabaseConfig(config) || !isOpaqueCredential(refreshToken)) {
      return null;
    }
    return {
      url: config.supabaseUrl + AUTH_TOKEN_PATH + "?grant_type=refresh_token",
      method: "POST",
      headers: {
        apikey: config.supabaseAnonKey,
        "Content-Type": "application/json",
        Accept: "application/json",
      },
      body: JSON.stringify({ refresh_token: refreshToken }),
    };
  }

  function buildLogoutRequest(config, accessToken) {
    if (!isSupabaseConfig(config) || !isOpaqueCredential(accessToken)) {
      return null;
    }
    return {
      url: config.supabaseUrl + AUTH_LOGOUT_PATH,
      method: "POST",
      headers: {
        apikey: config.supabaseAnonKey,
        Authorization: "Bearer " + accessToken,
        Accept: "application/json",
      },
    };
  }

  function buildUserRequest(config, accessToken) {
    if (!isSupabaseConfig(config) || !isOpaqueCredential(accessToken)) {
      return null;
    }
    return {
      url: config.supabaseUrl + AUTH_USER_PATH,
      method: "GET",
      headers: {
        apikey: config.supabaseAnonKey,
        Authorization: "Bearer " + accessToken,
        Accept: "application/json",
      },
    };
  }

  function isAdminApiPath(path) {
    if (
      typeof path !== "string" ||
      path.length < 11 ||
      path.length > 256
    ) {
      return false;
    }
    if (
      path.indexOf("\\") !== -1 ||
      path.indexOf("\r") !== -1 ||
      path.indexOf("\n") !== -1 ||
      path.indexOf("\x00") !== -1 ||
      path.indexOf("?") !== -1 ||
      path.indexOf("#") !== -1 ||
      path.indexOf("%") !== -1 ||
      path.indexOf("..") !== -1 ||
      path.indexOf("//") !== -1
    ) {
      return false;
    }
    return ADMIN_API_PATH_RE.test(path);
  }

  function buildApiUrl(config, path) {
    if (!isSupabaseConfig(config) || !isAdminApiPath(path)) {
      return null;
    }
    return config.apiBase + path;
  }

  function buildApiRequest(config, accessToken, path, options) {
    if (!isSupabaseConfig(config) || !isOpaqueCredential(accessToken)) {
      return null;
    }
    if (!isAdminApiPath(path)) {
      return null;
    }
    const opts = options || {};
    const method = String(opts.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "POST") {
      return null;
    }
    const hasBody = opts.body !== undefined && opts.body !== null;
    if (method === "GET" && hasBody) {
      return null;
    }
    let serializedBody;
    if (hasBody) {
      if (typeof opts.body === "string") {
        serializedBody = opts.body;
      } else {
        try {
          serializedBody = JSON.stringify(opts.body);
        } catch (error) {
          return null;
        }
      }
      if (typeof serializedBody !== "string") {
        return null;
      }
    }
    const headers = {
      Accept: "application/json",
      "Content-Type": "application/json",
      Authorization: "Bearer " + accessToken,
    };
    headers[CLIENT_CONTRACT_HEADER] = API_CONTRACT_VERSION;
    const request = {
      url: config.apiBase + path,
      method: method,
      headers: headers,
    };
    if (hasBody) {
      request.body = serializedBody;
    }
    return request;
  }

  function isSessionSubject(value) {
    return (
      typeof value === "string" &&
      value.length > 0 &&
      value.length <= 512 &&
      !/\s/.test(value)
    );
  }

  function extractJwtClaims(accessToken) {
    if (typeof accessToken !== "string" || accessToken.indexOf(".") === -1) {
      return null;
    }
    const parts = accessToken.split(".");
    if (parts.length !== 3) {
      return null;
    }
    const payload = decodeBase64UrlJson(parts[1]);
    return isPlainObject(payload) ? payload : null;
  }

  function extractJwtSubject(accessToken) {
    const payload = extractJwtClaims(accessToken);
    if (!payload || !isSessionSubject(payload.sub)) {
      return null;
    }
    return payload.sub;
  }

  function normalizeAuthSession(payload, nowMs) {
    if (!isPlainObject(payload)) {
      return null;
    }
    if (!isOpaqueCredential(payload.access_token)) {
      return null;
    }
    if (!isOpaqueCredential(payload.refresh_token)) {
      return null;
    }
    if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) {
      return null;
    }
    let expiresAt = null;
    if (
      typeof payload.expires_at === "number" &&
      Number.isFinite(payload.expires_at) &&
      payload.expires_at > 0
    ) {
      expiresAt = payload.expires_at * 1000;
    } else if (
      typeof payload.expires_in === "number" &&
      Number.isFinite(payload.expires_in) &&
      payload.expires_in > 0
    ) {
      expiresAt = nowMs + payload.expires_in * 1000;
    }
    if (
      expiresAt === null ||
      !Number.isFinite(expiresAt) ||
      expiresAt <= 0
    ) {
      return null;
    }
    const tokenSubject = extractJwtSubject(payload.access_token);
    let subject = tokenSubject ? "sub:" + tokenSubject : null;
    if (
      !subject &&
      isPlainObject(payload.user) &&
      isSessionSubject(payload.user.id)
    ) {
      subject = "user:" + payload.user.id;
    }
    if (!subject) {
      return null;
    }
    return {
      accessToken: payload.access_token,
      refreshToken: payload.refresh_token,
      expiresAt: Math.round(expiresAt),
      subject: subject,
    };
  }

  function serializeAdminSession(session) {
    if (!isPlainObject(session)) {
      return null;
    }
    if (!isOpaqueCredential(session.accessToken)) {
      return null;
    }
    if (!isOpaqueCredential(session.refreshToken)) {
      return null;
    }
    if (
      typeof session.expiresAt !== "number" ||
      !Number.isFinite(session.expiresAt) ||
      session.expiresAt <= 0
    ) {
      return null;
    }
    if (!isSessionSubject(session.subject)) {
      return null;
    }
    return JSON.stringify({
      access_token: session.accessToken,
      refresh_token: session.refreshToken,
      expires_at: Math.round(session.expiresAt),
      subject: session.subject,
    });
  }

  function deserializeAdminSession(raw) {
    if (typeof raw !== "string" || !raw) {
      return null;
    }
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      return null;
    }
    if (!isPlainObject(parsed)) {
      return null;
    }
    const allowed = {
      access_token: true,
      refresh_token: true,
      expires_at: true,
      subject: true,
    };
    if (!hasOnlyAllowedKeys(parsed, allowed)) {
      return null;
    }
    if (!isOpaqueCredential(parsed.access_token)) {
      return null;
    }
    if (!isOpaqueCredential(parsed.refresh_token)) {
      return null;
    }
    if (
      typeof parsed.expires_at !== "number" ||
      !Number.isFinite(parsed.expires_at) ||
      parsed.expires_at <= 0
    ) {
      return null;
    }
    if (!isSessionSubject(parsed.subject)) {
      return null;
    }
    return {
      accessToken: parsed.access_token,
      refreshToken: parsed.refresh_token,
      expiresAt: Math.round(parsed.expires_at),
      subject: parsed.subject,
    };
  }

  function createAdminSessionStore(storageOption) {
    function getStorage() {
      if (storageOption !== undefined) {
        return storageOption;
      }
      try {
        if (typeof localStorage !== "undefined") {
          return localStorage;
        }
      } catch (error) {
        return null;
      }
      return null;
    }
    function readSession() {
      const storage = getStorage();
      if (!storage || typeof storage.getItem !== "function") {
        return { ok: false, session: null };
      }
      try {
        const raw = storage.getItem(AUTH_STORAGE_KEY);
        if (raw === null || raw === undefined || raw === "") {
          return { ok: true, session: null };
        }
        const session = deserializeAdminSession(raw);
        if (!session) {
          return { ok: false, session: null };
        }
        return { ok: true, session: session };
      } catch (error) {
        return { ok: false, session: null };
      }
    }
    return {
      read: readSession,
      load: function () {
        return readSession().session;
      },
      save: function (session) {
        const storage = getStorage();
        const serialized = serializeAdminSession(session);
        if (
          !serialized ||
          !storage ||
          typeof storage.setItem !== "function"
        ) {
          return false;
        }
        try {
          storage.setItem(AUTH_STORAGE_KEY, serialized);
          return true;
        } catch (error) {
          return false;
        }
      },
      clear: function () {
        const storage = getStorage();
        if (!storage || typeof storage.removeItem !== "function") {
          return false;
        }
        try {
          storage.removeItem(AUTH_STORAGE_KEY);
          return true;
        } catch (error) {
          return false;
        }
      },
      isAvailable: function () {
        const storage = getStorage();
        return Boolean(
          storage &&
            typeof storage.getItem === "function" &&
            typeof storage.setItem === "function" &&
            typeof storage.removeItem === "function"
        );
      },
    };
  }

  function isValidDisplayName(value) {
    if (typeof value !== "string") {
      return false;
    }
    if (FORBIDDEN_DISPLAY_NAME_RE.test(value)) {
      return false;
    }
    const trimmed = value.trim();
    if (!trimmed || trimmed.length > MAX_DISPLAY_NAME_LENGTH) {
      return false;
    }
    return true;
  }

  function buildReviewerInstallLink(reviewerAppUrl, fullName) {
    const base = validateReviewerAppUrl(reviewerAppUrl);
    if (!base) {
      return null;
    }
    if (!isValidDisplayName(fullName)) {
      return null;
    }
    // validated reviewerAppUrl has no query/fragment; still join carefully if
    // a future accepted config ever carries a query string.
    const separator = base.indexOf("?") === -1 ? "?" : "&";
    return base + separator + "welcome=1#name=" + encodeURIComponent(fullName.trim());
  }

  function describeAuthFailure() {
    return SIGN_IN_FAILED_MESSAGE;
  }

  function parseJsonText(text) {
    if (!text) {
      return null;
    }
    try {
      return JSON.parse(text);
    } catch (error) {
      return null;
    }
  }

  function createAdminRuntime(rawConfig, options) {
    const opts = options || {};
    let locationOrigin = opts.locationOrigin;
    if (
      locationOrigin === undefined &&
      typeof location !== "undefined" &&
      location &&
      typeof location.origin === "string"
    ) {
      locationOrigin = location.origin;
    }
    const parsedConfig = parseAdminRuntimeConfig(rawConfig, locationOrigin);
    if (!parsedConfig.ok) {
      return {
        ok: false,
        mode: parsedConfig.mode || null,
        error: parsedConfig.error,
        apiRequest: async function () {
          return {
            ok: false,
            status: 0,
            payload: null,
            network: false,
            timeout: false,
            aborted: false,
            unauthorized: false,
          };
        },
        signIn: async function () {
          return {
            ok: false,
            error: "invalid_config",
            message: SIGN_IN_FAILED_MESSAGE,
          };
        },
        restoreSession: async function () {
          return { ok: false, hadSession: false };
        },
        refreshSession: async function () {
          return { ok: false };
        },
        signOut: async function () {
          return { ok: true };
        },
        clearSession: function () {},
        clearSessionIfGeneration: function () {
          return false;
        },
        hasSession: function () {
          return false;
        },
        getSessionInfo: function () {
          return null;
        },
        getConfig: function () {
          return null;
        },
        onSessionChange: function () {
          return function () {};
        },
        dispose: function () {},
      };
    }
    if (parsedConfig.mode === "fixture") {
      return {
        ok: true,
        mode: "fixture",
        apiRequest: async function () {
          return {
            ok: false,
            status: 0,
            payload: null,
            network: true,
            timeout: false,
            aborted: false,
            unauthorized: false,
          };
        },
        signIn: async function () {
          return {
            ok: false,
            error: "fixture_mode",
            message: SIGN_IN_FAILED_MESSAGE,
          };
        },
        restoreSession: async function () {
          return { ok: false, hadSession: false };
        },
        refreshSession: async function () {
          return { ok: false };
        },
        signOut: async function () {
          return { ok: true };
        },
        clearSession: function () {},
        clearSessionIfGeneration: function () {
          return false;
        },
        hasSession: function () {
          return false;
        },
        getSessionInfo: function () {
          return null;
        },
        getConfig: function () {
          return {
            mode: "fixture",
            apiBase: null,
            allowedOrigin: null,
            reviewerAppUrl: null,
          };
        },
        onSessionChange: function () {
          return function () {};
        },
        dispose: function () {},
      };
    }

    const config = parsedConfig;
    const now =
      typeof opts.now === "function"
        ? opts.now
        : function () {
            return Date.now();
          };
    const fetchImpl =
      typeof opts.fetch === "function"
        ? opts.fetch
        : typeof fetch === "function"
          ? fetch.bind(typeof globalThis !== "undefined" ? globalThis : undefined)
          : null;
    const store = createAdminSessionStore(opts.storage);
    const runtimeId =
      "admin-" +
      Date.now().toString(36) +
      "-" +
      Math.random().toString(36).slice(2);
    const eventTarget =
      opts.window !== undefined
        ? opts.window
        : typeof window !== "undefined"
          ? window
          : null;
    const BroadcastChannelCtor =
      opts.BroadcastChannel !== undefined
        ? opts.BroadcastChannel
        : eventTarget && typeof BroadcastChannel !== "undefined"
          ? BroadcastChannel
          : null;
    const initialRead = store.read();
    let storageOperational = initialRead.ok === true;
    let currentSession = initialRead.session;
    let refreshInFlight = null;
    let sessionGeneration = 0;
    let invalidationGeneration = 0;
    let blockedIdentity = false;
    let broadcastChannel = null;
    const sessionListeners = [];

    function emitSessionChange(type, identityChanged) {
      const payload = {
        type: type,
        identityChanged: Boolean(identityChanged),
      };
      const copy = sessionListeners.slice();
      for (let i = 0; i < copy.length; i += 1) {
        try {
          copy[i](payload);
        } catch (error) {
          // Session-change listeners must not break auth state handling.
        }
      }
    }

    function onSessionChange(handler) {
      if (typeof handler !== "function") {
        return function () {};
      }
      sessionListeners.push(handler);
      return function () {
        const index = sessionListeners.indexOf(handler);
        if (index !== -1) {
          sessionListeners.splice(index, 1);
        }
      };
    }

    function readOperationalStoredSession() {
      if (!storageOperational || !store.isAvailable()) {
        return { usable: false, session: currentSession };
      }
      const read = store.read();
      if (!read.ok) {
        storageOperational = false;
        return { usable: false, session: currentSession };
      }
      return { usable: true, session: read.session };
    }

    function hasNewerValidSession(attemptedAccessTokens) {
      const state = readOperationalStoredSession();
      const candidate = state.usable ? state.session : currentSession;
      if (!candidate) {
        return false;
      }
      return attemptedAccessTokens.indexOf(candidate.accessToken) === -1;
    }

    function applyExternalSession(next) {
      if (blockedIdentity) {
        // While a different-subject session is blocked, non-null external
        // updates are ignored (keep currentSession null and emit no
        // session_updated). Only storage becoming empty clears the block.
        if (next === null) {
          blockedIdentity = false;
          currentSession = null;
          sessionGeneration += 1;
          invalidationGeneration += 1;
          refreshInFlight = null;
        }
        return false;
      }
      const previous = currentSession;
      const previousSubject =
        previous && typeof previous.subject === "string"
          ? previous.subject
          : null;
      if (!sessionDiffers(next, previous)) {
        return false;
      }
      currentSession = next;
      sessionGeneration += 1;
      invalidationGeneration += 1;
      refreshInFlight = null;
      if (!next) {
        emitSessionChange("signed_out", false);
        return true;
      }
      if (
        previousSubject &&
        typeof next.subject === "string" &&
        previousSubject !== next.subject
      ) {
        emitSessionChange("identity_changed", true);
      } else {
        emitSessionChange("session_updated", false);
      }
      return true;
    }

    function sessionDiffers(a, b) {
      if (!a && !b) {
        return false;
      }
      if (!a || !b) {
        return true;
      }
      return (
        a.accessToken !== b.accessToken ||
        a.refreshToken !== b.refreshToken ||
        a.expiresAt !== b.expiresAt ||
        a.subject !== b.subject
      );
    }

    function broadcastSessionEvent(type) {
      try {
        if (
          broadcastChannel &&
          typeof broadcastChannel.postMessage === "function"
        ) {
          broadcastChannel.postMessage({ type: type, senderId: runtimeId });
        }
      } catch (error) {
        // Cross-tab notification is best-effort; storage is authoritative.
      }
    }

    function handleStorageEvent(event) {
      if (!event || event.key !== AUTH_STORAGE_KEY) {
        return;
      }
      const isEmptyValue = event.newValue === null || event.newValue === "";
      if (blockedIdentity) {
        if (!isEmptyValue) {
          return;
        }
        applyExternalSession(null);
        return;
      }
      const next = isEmptyValue
        ? null
        : deserializeAdminSession(event.newValue);
      applyExternalSession(next);
    }

    function handleBroadcastMessage(message) {
      const data = message && message.data;
      if (!isPlainObject(data) || data.senderId === runtimeId) {
        return;
      }
      if (data.type === "signed_out") {
        const read = readOperationalStoredSession();
        if (read.usable) {
          if (blockedIdentity && read.session) {
            return;
          }
          applyExternalSession(read.session || null);
        } else if (!blockedIdentity) {
          // Explicit remote sign-out clears memory even when storage is broken.
          applyExternalSession(null);
        }
        return;
      }
      if (data.type === "session_updated") {
        const read = readOperationalStoredSession();
        if (read.usable) {
          if (blockedIdentity && read.session) {
            return;
          }
          applyExternalSession(read.session || null);
        }
        // If storage is broken, preserve memory-only/blocked session state.
      }
    }

    if (eventTarget && typeof eventTarget.addEventListener === "function") {
      eventTarget.addEventListener("storage", handleStorageEvent);
    }
    if (BroadcastChannelCtor) {
      try {
        broadcastChannel = new BroadcastChannelCtor(AUTH_CHANNEL_NAME);
        if (broadcastChannel) {
          broadcastChannel.onmessage = handleBroadcastMessage;
        }
      } catch (error) {
        broadcastChannel = null;
      }
    }

    function dispose() {
      if (
        eventTarget &&
        typeof eventTarget.removeEventListener === "function"
      ) {
        eventTarget.removeEventListener("storage", handleStorageEvent);
      }
      if (broadcastChannel) {
        try {
          broadcastChannel.onmessage = null;
          if (typeof broadcastChannel.close === "function") {
            broadcastChannel.close();
          }
        } catch (error) {
          // Ignore cleanup failure.
        }
        broadcastChannel = null;
      }
      sessionListeners.length = 0;
    }

    function adoptStoredSession() {
      if (!storageOperational || !store.isAvailable()) {
        // Unavailable/broken storage: stay memory-only; never let an empty or
        // failed storage read wipe the in-memory session.
        return currentSession;
      }
      if (blockedIdentity) {
        if (!store.isAvailable()) {
          currentSession = null;
          return null;
        }
        const blockedRead = store.read();
        if (!blockedRead.ok) {
          storageOperational = false;
          currentSession = null;
          return null;
        }
        if (!blockedRead.session) {
          blockedIdentity = false;
          currentSession = null;
          return null;
        }
        // Keep failing closed while a different-subject stored session remains;
        // do not transparently adopt another admin without explicit sign-in.
        currentSession = null;
        return null;
      }
      const read = store.read();
      if (!read.ok) {
        storageOperational = false;
        return currentSession;
      }
      const stored = read.session;
      if (!stored) {
        if (currentSession) {
          applyExternalSession(null);
        }
        return null;
      }
      if (sessionDiffers(stored, currentSession)) {
        if (
          currentSession &&
          typeof currentSession.subject === "string" &&
          typeof stored.subject === "string" &&
          currentSession.subject !== stored.subject
        ) {
          // External identity changed: fail closed for any in-flight request and
          // notify listeners; do not transparently adopt a different admin.
          currentSession = null;
          blockedIdentity = true;
          sessionGeneration += 1;
          invalidationGeneration += 1;
          refreshInFlight = null;
          emitSessionChange("identity_changed", true);
          return null;
        }
        applyExternalSession(stored);
      }
      return currentSession;
    }

    function clearSessionLocal() {
      currentSession = null;
      if (blockedIdentity) {
        // Never delete another subject's stored key while blocked. Keep the
        // block authoritative unless storage is now actually empty or the user
        // explicitly signs in.
        if (storageOperational && store.isAvailable()) {
          const read = store.read();
          if (!read.ok) {
            storageOperational = false;
          } else if (!read.session) {
            blockedIdentity = false;
          }
        }
        sessionGeneration += 1;
        invalidationGeneration += 1;
        refreshInFlight = null;
        return;
      }
      const cleared = store.clear();
      if (!cleared) {
        storageOperational = false;
      }
      sessionGeneration += 1;
      invalidationGeneration += 1;
      refreshInFlight = null;
    }

    function clearIfTokenMatches(expectedRefreshToken) {
      if (storageOperational && store.isAvailable()) {
        const read = store.read();
        if (!read.ok) {
          storageOperational = false;
        } else {
          const stored = read.session;
          if (stored && stored.refreshToken !== expectedRefreshToken) {
            currentSession = blockedIdentity ? null : stored;
            return false;
          }
          if (stored && stored.refreshToken === expectedRefreshToken) {
            const wasBlocked = blockedIdentity;
            clearSessionLocal();
            if (!wasBlocked) {
              broadcastSessionEvent("signed_out");
            }
            return true;
          }
        }
      }
      if (
        currentSession &&
        currentSession.refreshToken === expectedRefreshToken
      ) {
        const wasBlocked = blockedIdentity;
        clearSessionLocal();
        if (!wasBlocked) {
          broadcastSessionEvent("signed_out");
        }
        return true;
      }
      return true;
    }

    function persistSession(session) {
      currentSession = session;
      blockedIdentity = false;
      const saved = store.save(session);
      storageOperational = saved === true;
      sessionGeneration += 1;
      refreshInFlight = null;
      broadcastSessionEvent("session_updated");
    }

    function performFetch(request, fetchOptions) {
      const fopts = fetchOptions || {};
      if (!fetchImpl || !request || typeof request.url !== "string") {
        return Promise.resolve({
          status: 0,
          payload: null,
          network: true,
          timeout: false,
          aborted: false,
        });
      }
      let controller = fopts.abortController || null;
      let timer = null;
      let timedOut = false;
      if (!controller && typeof AbortController !== "undefined") {
        controller = new AbortController();
      }
      if (controller && controller.signal && controller.signal.aborted) {
        return Promise.resolve({
          status: 0,
          payload: null,
          network: false,
          timeout: false,
          aborted: true,
        });
      }
      const timeoutMs =
        typeof fopts.timeoutMs === "number" && fopts.timeoutMs > 0
          ? fopts.timeoutMs
          : REQUEST_TIMEOUT_MS;
      if (controller && timeoutMs > 0 && typeof setTimeout === "function") {
        timer = setTimeout(function () {
          timedOut = true;
          try {
            controller.abort();
          } catch (error) {
            // Ignore best-effort abort errors.
          }
        }, timeoutMs);
      }
      const init = {
        method: request.method || "GET",
        headers: request.headers || {},
        credentials: "omit",
        cache: "no-store",
        redirect: "error",
        referrerPolicy: "no-referrer",
      };
      if (request.body !== undefined) {
        init.body = request.body;
      }
      if (controller && controller.signal) {
        init.signal = controller.signal;
      }
      return Promise.resolve()
        .then(function () {
          return fetchImpl(request.url, init);
        })
        .then(function (response) {
          return response.text().then(
            function (text) {
              return {
                status: response.status,
                payload: parseJsonText(text),
                network: false,
                timeout: false,
                aborted: false,
              };
            },
            function () {
              return {
                status: 0,
                payload: null,
                network: true,
                timeout: false,
                aborted: false,
              };
            }
          );
        })
        .catch(function () {
          const wasAborted = Boolean(
            controller && controller.signal && controller.signal.aborted
          );
          return {
            status: 0,
            payload: null,
            network: !wasAborted || timedOut,
            timeout: timedOut,
            aborted: wasAborted || timedOut,
          };
        })
        .then(function (result) {
          if (timer) {
            clearTimeout(timer);
            timer = null;
          }
          return result;
        });
    }

    function authRequest(request) {
      if (!request) {
        return Promise.resolve({
          status: 0,
          payload: null,
          network: true,
          timeout: false,
          aborted: false,
        });
      }
      return performFetch(request, { timeoutMs: AUTH_TIMEOUT_MS });
    }

    function refreshTokenNow() {
      if (refreshInFlight) {
        return refreshInFlight;
      }
      const promise = (async function () {
        const before = currentSession;
        const base = adoptStoredSession();
        if (!base || !isOpaqueCredential(base.refreshToken)) {
          if (blockedIdentity) {
            // Keep failing closed without deleting another subject's stored
            // session.
            return { ok: false };
          }
          clearSessionLocal();
          return { ok: false };
        }
        const adoptedNewer = Boolean(
          !before ||
            before.refreshToken !== base.refreshToken ||
            before.accessToken !== base.accessToken ||
            before.expiresAt !== base.expiresAt
        );
        // Another tab/runtime may already have rotated the stored session to a
        // fresh token. Reuse it instead of racing with a second refresh.
        if (adoptedNewer && base.expiresAt - now() > REFRESH_SKEW_MS) {
          return { ok: true, session: base };
        }
        const generation = sessionGeneration;
        const startSubject = base.subject;
        const failedRefreshToken = base.refreshToken;
        const request = buildRefreshTokenRequest(config, failedRefreshToken);
        if (!request) {
          clearIfTokenMatches(failedRefreshToken);
          return { ok: false };
        }
        const result = await authRequest(request);
        // Re-read operational stored/current session after the await. Another
        // tab may have rotated the same-subject session to a newer refresh
        // token (R2) while this refresh was in flight; that valid session must
        // win over a stale refresh response instead of failing closed. Only an
        // empty/signed-out or identity-changed state fails closed.
        const postState = readOperationalStoredSession();
        const candidate = postState.usable ? postState.session : currentSession;
        if (!candidate) {
          currentSession = null;
          return { ok: false };
        }
        if (candidate.subject !== startSubject) {
          // Subject mismatch after refresh (e.g. another tab stored a different
          // admin session without a delivered storage event): fail closed,
          // advance generations, emit identity_changed so admin increments its
          // epoch/skips handleUnauthorized, and leave the other stored session
          // untouched.
          currentSession = null;
          blockedIdentity = true;
          sessionGeneration += 1;
          invalidationGeneration += 1;
          emitSessionChange("identity_changed", true);
          return { ok: false };
        }
        if (candidate.refreshToken !== failedRefreshToken) {
          currentSession = candidate;
          return { ok: true, session: candidate };
        }
        if (generation !== sessionGeneration) {
          // Same-subject valid session still present despite an external
          // generation change: reuse it rather than failing closed.
          currentSession = candidate;
          return { ok: true, session: candidate };
        }
        if (result.status === 200 && !result.network) {
          const next = normalizeAuthSession(result.payload, now());
          if (next) {
            persistSession(next);
            return { ok: true, session: next };
          }
        }
        if (!clearIfTokenMatches(failedRefreshToken)) {
          const stored =
            readOperationalStoredSession().session || currentSession;
          if (stored && stored.subject === startSubject) {
            return { ok: true, session: stored };
          }
          return { ok: false };
        }
        return { ok: false };
      })();
      refreshInFlight = promise;
      promise.then(
        function () {
          if (refreshInFlight === promise) {
            refreshInFlight = null;
          }
        },
        function () {
          if (refreshInFlight === promise) {
            refreshInFlight = null;
          }
        }
      );
      return promise;
    }

    async function ensureFreshSession() {
      const session = adoptStoredSession();
      if (!session) {
        return { ok: false };
      }
      if (session.expiresAt - now() <= REFRESH_SKEW_MS) {
        const refreshed = await refreshTokenNow();
        if (!refreshed.ok) {
          return { ok: false };
        }
        return { ok: true, session: refreshed.session };
      }
      return { ok: true, session: session };
    }

    async function signIn(email, password) {
      const request = buildPasswordTokenRequest(config, email, password);
      if (!request) {
        return {
          ok: false,
          error: "invalid_credentials",
          message: SIGN_IN_FAILED_MESSAGE,
        };
      }
      const generation = sessionGeneration;
      const result = await authRequest(request);
      if (
        result.status === 200 &&
        !result.network &&
        generation === sessionGeneration
      ) {
        const session = normalizeAuthSession(result.payload, now());
        if (session) {
          persistSession(session);
          return { ok: true };
        }
      }
      return {
        ok: false,
        error: "sign_in_failed",
        message: SIGN_IN_FAILED_MESSAGE,
      };
    }

    async function restoreSession() {
      if (blockedIdentity) {
        if (storageOperational && store.isAvailable()) {
          const blockedRead = store.read();
          if (!blockedRead.ok) {
            storageOperational = false;
          } else if (!blockedRead.session) {
            blockedIdentity = false;
            currentSession = null;
          }
        }
        if (blockedIdentity) {
          return { ok: false, hadSession: true };
        }
      }
      let stored = null;
      const initialReadState = readOperationalStoredSession();
      if (initialReadState.usable) {
        stored = initialReadState.session;
      } else if (currentSession) {
        // Unavailable/broken storage: restore from memory-only session rather
        // than wiping it on an empty/failed read.
        stored = currentSession;
      }
      if (!stored) {
        currentSession = null;
        return { ok: false, hadSession: false };
      }
      const initialRefreshToken = stored.refreshToken;
      const restoreInvalidation = invalidationGeneration;
      currentSession = stored;
      const ensured = await ensureFreshSession();
      if (restoreInvalidation !== invalidationGeneration) {
        return { ok: false, hadSession: true };
      }
      if (!ensured.ok) {
        clearIfTokenMatches(initialRefreshToken);
        return { ok: false, hadSession: true };
      }
      let activeSession = ensured.session;
      let userResult = await authRequest(
        buildUserRequest(config, activeSession.accessToken)
      );
      if (restoreInvalidation !== invalidationGeneration) {
        return { ok: false, hadSession: true };
      }
      if (userResult.status === 401) {
        const refreshed = await refreshTokenNow();
        if (
          !refreshed.ok ||
          restoreInvalidation !== invalidationGeneration
        ) {
          return { ok: false, hadSession: true };
        }
        activeSession = refreshed.session;
        userResult = await authRequest(
          buildUserRequest(config, activeSession.accessToken)
        );
        if (restoreInvalidation !== invalidationGeneration) {
          return { ok: false, hadSession: true };
        }
      }
      if (
        userResult.status !== 200 ||
        !isPlainObject(userResult.payload) ||
        typeof userResult.payload.id !== "string" ||
        !userResult.payload.id
      ) {
        clearIfTokenMatches(activeSession.refreshToken);
        return { ok: false, hadSession: true };
      }
      const userId = userResult.payload.id;
      const subject = activeSession.subject;
      if (subject !== "sub:" + userId && subject !== "user:" + userId) {
        clearIfTokenMatches(activeSession.refreshToken);
        return { ok: false, hadSession: true };
      }
      if (restoreInvalidation !== invalidationGeneration) {
        return { ok: false, hadSession: true };
      }
      return { ok: true, hadSession: true };
    }

    async function signOut() {
      const wasBlocked = blockedIdentity;
      const session = wasBlocked ? null : adoptStoredSession();
      const logoutRequest =
        session && isOpaqueCredential(session.accessToken)
          ? buildLogoutRequest(config, session.accessToken)
          : null;
      // Clear local auth synchronously at sign-out start (and bump the
      // generation) so an in-flight refresh cannot persist/resurrect or
      // preserve a rotated token. Logout is best-effort only. If an external
      // different-subject session is blocked, do not delete that other stored
      // session on local sign-out.
      if (wasBlocked) {
        currentSession = null;
        sessionGeneration += 1;
        invalidationGeneration += 1;
        refreshInFlight = null;
      } else {
        clearSessionLocal();
        broadcastSessionEvent("signed_out");
      }
      try {
        if (logoutRequest) {
          await authRequest(logoutRequest);
        }
      } catch (error) {
        // Best-effort server logout; local auth is already cleared.
      }
      return { ok: true };
    }

    async function apiRequest(path, requestOptions) {
      const opts = requestOptions || {};
      const method = String(opts.method || "GET").toUpperCase();
      const abortController = opts.abortController || null;
      if (!isAdminApiPath(path)) {
        return {
          ok: false,
          status: 400,
          payload: null,
          network: false,
          timeout: false,
          aborted: false,
          unauthorized: false,
          retried: false,
        };
      }
      const ensured = await ensureFreshSession();
      if (!ensured.ok) {
        return {
          ok: false,
          status: 401,
          payload: null,
          network: false,
          timeout: false,
          aborted: false,
          unauthorized: true,
          staleUnauthorized: blockedIdentity === true,
          authGeneration: sessionGeneration,
          retried: false,
        };
      }
      function makeRequest(accessToken) {
        return buildApiRequest(config, accessToken, path, {
          method: method,
          body: opts.body,
        });
      }
      function fetchOptions() {
        return {
          abortController: abortController,
          timeoutMs:
            typeof opts.timeoutMs === "number" && opts.timeoutMs > 0
              ? opts.timeoutMs
              : REQUEST_TIMEOUT_MS,
        };
      }
      function normalizeResult(result, retried, staleUnauthorized) {
        return {
          ok: result.status >= 200 && result.status < 300,
          status: result.status,
          payload: result.payload === undefined ? null : result.payload,
          network: !!result.network,
          timeout: !!result.timeout,
          aborted: !!result.aborted,
          unauthorized: result.status === 401,
          staleUnauthorized: !!staleUnauthorized,
          authGeneration: sessionGeneration,
          retried: !!retried,
        };
      }
      const request = makeRequest(ensured.session.accessToken);
      if (!request) {
        return {
          ok: false,
          status: 400,
          payload: null,
          network: false,
          timeout: false,
          aborted: false,
          unauthorized: false,
          staleUnauthorized: false,
          retried: false,
        };
      }
      const attemptedAccessTokens = [ensured.session.accessToken];
      const result = await performFetch(request, fetchOptions());
      if (result.status === 401 && opts.allowRefresh !== false) {
        const refreshed = await refreshTokenNow();
        if (!refreshed.ok) {
          return normalizeResult(
            result,
            false,
            hasNewerValidSession(attemptedAccessTokens)
          );
        }
        const retryRequest = makeRequest(refreshed.session.accessToken);
        if (!retryRequest) {
          return normalizeResult(
            result,
            false,
            hasNewerValidSession(attemptedAccessTokens)
          );
        }
        attemptedAccessTokens.push(refreshed.session.accessToken);
        const retryResult = await performFetch(retryRequest, fetchOptions());
        if (retryResult.status === 401) {
          // Token-matched clear only: a newer rotated session (R2/R3) must not
          // be cleared by a stale 401 from an older access token.
          clearIfTokenMatches(refreshed.session.refreshToken);
        }
        return normalizeResult(
          retryResult,
          true,
          retryResult.status === 401
            ? hasNewerValidSession(attemptedAccessTokens)
            : false
        );
      }
      return normalizeResult(
        result,
        false,
        result.status === 401
          ? hasNewerValidSession(attemptedAccessTokens)
          : false
      );
    }

    function clearSession() {
      const wasBlocked = blockedIdentity;
      clearSessionLocal();
      if (!wasBlocked) {
        broadcastSessionEvent("signed_out");
      }
    }

    function clearSessionIfGeneration(expectedGeneration) {
      if (
        typeof expectedGeneration !== "number" ||
        expectedGeneration !== sessionGeneration
      ) {
        return false;
      }
      const wasBlocked = blockedIdentity;
      clearSessionLocal();
      if (!wasBlocked) {
        broadcastSessionEvent("signed_out");
      }
      return true;
    }

    function hasSession() {
      return Boolean(adoptStoredSession());
    }

    function getSessionInfo() {
      const session = adoptStoredSession();
      if (!session) {
        return null;
      }
      return { subject: session.subject, expiresAt: session.expiresAt };
    }

    function getConfig() {
      return {
        mode: "supabase",
        apiBase: config.apiBase,
        allowedOrigin: config.allowedOrigin,
        reviewerAppUrl: config.reviewerAppUrl,
      };
    }

    return {
      ok: true,
      mode: "supabase",
      apiRequest: apiRequest,
      signIn: signIn,
      restoreSession: restoreSession,
      refreshSession: refreshTokenNow,
      signOut: signOut,
      clearSession: clearSession,
      clearSessionIfGeneration: clearSessionIfGeneration,
      hasSession: hasSession,
      getSessionInfo: getSessionInfo,
      getConfig: getConfig,
      onSessionChange: onSessionChange,
      dispose: dispose,
    };
  }

  return {
    API_CONTRACT_VERSION: API_CONTRACT_VERSION,
    CLIENT_CONTRACT_HEADER: CLIENT_CONTRACT_HEADER,
    AUTH_STORAGE_KEY: AUTH_STORAGE_KEY,
    REFRESH_SKEW_MS: REFRESH_SKEW_MS,
    REQUEST_TIMEOUT_MS: REQUEST_TIMEOUT_MS,
    MAX_DISPLAY_NAME_LENGTH: MAX_DISPLAY_NAME_LENGTH,
    SIGN_IN_FAILED_MESSAGE: SIGN_IN_FAILED_MESSAGE,
    validateHttpsOrigin: validateHttpsOrigin,
    validateSupabaseUrl: validateSupabaseUrl,
    validateApiBase: validateApiBase,
    validatePublicKey: validatePublicKey,
    validateAllowedOrigin: validateAllowedOrigin,
    validateReviewerAppUrl: validateReviewerAppUrl,
    parseAdminRuntimeConfig: parseAdminRuntimeConfig,
    buildPasswordTokenRequest: buildPasswordTokenRequest,
    buildRefreshTokenRequest: buildRefreshTokenRequest,
    buildLogoutRequest: buildLogoutRequest,
    buildUserRequest: buildUserRequest,
    isAdminApiPath: isAdminApiPath,
    buildApiUrl: buildApiUrl,
    buildApiRequest: buildApiRequest,
    normalizeAuthSession: normalizeAuthSession,
    serializeAdminSession: serializeAdminSession,
    deserializeAdminSession: deserializeAdminSession,
    createAdminSessionStore: createAdminSessionStore,
    isValidDisplayName: isValidDisplayName,
    buildReviewerInstallLink: buildReviewerInstallLink,
    describeAuthFailure: describeAuthFailure,
    createAdminRuntime: createAdminRuntime,
  };
});
