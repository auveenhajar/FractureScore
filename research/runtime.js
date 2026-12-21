/*
 * FS-24 runtime mode adapter for the existing synthetic reviewer UI.
 *
 * WARNING: The production Supabase branch is implemented against the reviewed
 * synthetic contract and has NOT been deployed or exercised against a live
 * Supabase project, Auth service, Edge API or real credentials. It contains
 * no embedded endpoints, keys, service-role secrets or clinical data.
 *
 * Fixture mode preserves the existing loopback cookie flow in app.js. In
 * production mode this module owns reviewer sign-in/session handling through
 * Supabase Auth REST, Bearer-authenticated API requests and blob asset
 * loading. Auth session material is kept only in browser local storage under a
 * single auth-only key (XSS/SPA tradeoff documented in README.md); scores and
 * task payloads are never persisted here. Tokens are never placed in URLs or
 * logs. Pure helpers are exported for browser-independent Node tests.
 */
(function (root, factory) {
  "use strict";
  if (typeof module === "object" && module.exports) {
    module.exports = factory();
  } else {
    root.FSRuntime = factory();
  }
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const API_CONTRACT_VERSION = "fs15-api-v2";
  const CLIENT_CONTRACT_HEADER = "X-FS-Client-Contract";
  const AUTH_STORAGE_KEY = "fs_auth_session_v1";
  const AUTH_TOKEN_PATH = "/auth/v1/token";
  const AUTH_LOGOUT_PATH = "/auth/v1/logout";
  const AUTH_USER_PATH = "/auth/v1/user";
  const REFRESH_SKEW_MS = 30000;
  const REQUEST_TIMEOUT_MS = 12000;
  const MAX_CREDENTIAL_LENGTH = 4096;
  const NAME_PREFILL_MAX_LENGTH = 200;
  const AUTH_CHANNEL_NAME = "fs_auth_session_sync";
  const CONFIG_KEYS = {
    mode: true,
    supabaseUrl: true,
    supabaseAnonKey: true,
    apiBase: true,
    allowedOrigin: true,
  };
  const FIXTURE_CONFIG_KEYS = { mode: true };
  const RESEARCH_API_PATH = "/functions/v1/research-api";
  const PUBLISHABLE_KEY_RE = /^sb_publishable_[A-Za-z0-9_-]{16,}$/;

  function isPlainObject(value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
  }

  function hasOnlyAllowedKeys(value, allowed) {
    const keys = Object.keys(value);
    for (let i = 0; i < keys.length; i++) {
      if (!Object.prototype.hasOwnProperty.call(allowed, keys[i])) return false;
    }
    return true;
  }

  function validateHttpsOrigin(value) {
    if (typeof value !== "string" || !value || value.length > 2048) return null;
    if (value !== value.trim() || /\s/.test(value)) return null;
    let parsed;
    try {
      parsed = new URL(value);
    } catch (error) {
      return null;
    }
    if (parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    if (parsed.pathname !== "/" && parsed.pathname !== "") return null;
    return parsed.origin;
  }

  function validateSupabaseUrl(value) {
    const origin = validateHttpsOrigin(value);
    if (!origin) return null;
    // Require an exact origin without a trailing slash or path.
    if (value !== origin) return null;
    return origin;
  }

  function validateApiBase(value) {
    if (typeof value !== "string" || !value || value.length > 2048) return null;
    if (value !== value.trim() || /\s/.test(value)) return null;
    let parsed;
    try {
      parsed = new URL(value);
    } catch (error) {
      return null;
    }
    if (parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return null;
    if (parsed.pathname !== RESEARCH_API_PATH) return null;
    const normalized = parsed.origin + parsed.pathname;
    if (value !== normalized) return null;
    return normalized;
  }

  function validateAllowedOrigin(value) {
    const origin = validateHttpsOrigin(value);
    if (!origin) return null;
    if (value !== origin) return null;
    return origin;
  }

  function decodeBase64UrlJson(segment) {
    if (typeof segment !== "string" || !segment || !/^[A-Za-z0-9_-]+$/.test(segment)) {
      return null;
    }
    let base64 = segment.replace(/-/g, "+").replace(/_/g, "/");
    while (base64.length % 4 !== 0) base64 += "=";
    try {
      let binary;
      if (typeof atob === "function") {
        binary = atob(base64);
      } else if (typeof Buffer !== "undefined") {
        binary = Buffer.from(base64, "base64").toString("binary");
      } else {
        return null;
      }
      if (typeof TextDecoder !== "function") return null;
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      return JSON.parse(new TextDecoder().decode(bytes));
    } catch (error) {
      return null;
    }
  }

  function validatePublicKey(value) {
    if (typeof value !== "string") return null;
    if (value !== value.trim() || !value || value.length > MAX_CREDENTIAL_LENGTH) return null;
    if (/\s/.test(value)) return null;
    const lowered = value.toLowerCase();
    if (lowered.indexOf("service_role") !== -1) return null;
    if (lowered.indexOf("sb_secret_") === 0) return null;
    if (value.slice(0, 15) === "sb_publishable_") {
      // New Supabase publishable keys: exact prefix plus at least 16
      // URL-safe characters. Reject malformed/arbitrary non-dotted strings.
      return PUBLISHABLE_KEY_RE.test(value) ? value : null;
    }
    if (value.indexOf(".") !== -1) {
      // Legacy Supabase anon keys are three-part JWTs: decode the base64url
      // payload and require role "anon", rejecting service_role or any other role.
      const parts = value.split(".");
      if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2]) return null;
      const payload = decodeBase64UrlJson(parts[1]);
      if (!isPlainObject(payload) || payload.role !== "anon") return null;
      return value;
    }
    return null;
  }

  /*
   * Validate the public runtime configuration. A missing/unloadable runtime
   * config fails closed rather than defaulting to fixture mode; the checked-in
   * runtime-config.js explicitly supplies {mode:"fixture"}. Malformed or
   * incomplete production config also fails closed with a neutral error code.
   */
  function parseRuntimeConfig(rawConfig, locationOrigin) {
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
    if (!hasOnlyAllowedKeys(rawConfig, CONFIG_KEYS)) {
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
    return {
      ok: true,
      mode: "supabase",
      supabaseUrl: supabaseUrl,
      supabaseAnonKey: supabaseAnonKey,
      apiBase: apiBase,
      allowedOrigin: allowedOrigin,
    };
  }

  function normalizeReviewerName(name) {
    if (typeof name !== "string") return null;
    const normalized = name
      .normalize("NFKC")
      .trim()
      .replace(/\s+/g, " ")
      .toLowerCase();
    return normalized ? normalized : null;
  }

  /*
   * Parse an optional personalized display-name prefill from a URL fragment.
   * Only the exact "#name=<percent-encoded>" form is accepted. Other
   * fragment/query parameters (including any key/token-like fields) are never
   * read or returned. The decoded value must be non-empty, at most 200
   * characters long and free of control, bidi-control, zero-width and BOM
   * characters. Returns null when absent or invalid. The fragment is
   * local-only and is never sent to a server.
   */
  function parseNamePrefillFragment(hash) {
    if (typeof hash !== "string" || !hash || hash.charAt(0) !== "#") return null;
    const fragment = hash.slice(1);
    if (fragment.slice(0, 5) !== "name=") return null;
    const encoded = fragment.slice(5);
    if (!encoded || encoded.indexOf("&") !== -1 || encoded.indexOf("#") !== -1) return null;
    let decoded;
    try {
      decoded = decodeURIComponent(encoded);
    } catch (error) {
      return null;
    }
    if (typeof decoded !== "string") return null;
    if (decoded.length > NAME_PREFILL_MAX_LENGTH) return null;
    if (/[\u0000-\u001F\u007F-\u009F]/.test(decoded)) return null;
    if (/[\u061C\u200B\u200E\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/.test(decoded)) return null;
    if (decoded.indexOf("\u2028") !== -1 || decoded.indexOf("\u2029") !== -1) return null;
    const trimmed = decoded.trim();
    return trimmed ? trimmed : null;
  }

  /*
   * Existing reviewer name-to-identifier derivation: NFKC normalize, trim,
   * collapse whitespace, lowercase, SHA-256, first 40 hex characters, then
   * reviewer-<hex>@example.com. Returns null when derivation is unavailable.
   */
  async function reviewerIdentifier(name, cryptoObj) {
    const normalized = normalizeReviewerName(name);
    if (!normalized) return null;
    const cryptoImpl =
      cryptoObj || (typeof globalThis !== "undefined" ? globalThis.crypto : null);
    if (
      !cryptoImpl ||
      !cryptoImpl.subtle ||
      typeof cryptoImpl.subtle.digest !== "function" ||
      typeof TextEncoder !== "function"
    ) {
      return null;
    }
    try {
      const bytes = new TextEncoder().encode(normalized);
      const digest = await cryptoImpl.subtle.digest("SHA-256", bytes);
      const view = new Uint8Array(digest);
      let hex = "";
      for (let i = 0; i < view.length; i++) {
        hex += view[i].toString(16).padStart(2, "0");
      }
      return "reviewer-" + hex.slice(0, 40) + "@example.com";
    } catch (error) {
      return null;
    }
  }

  function isOpaqueCredential(value) {
    return (
      typeof value === "string" &&
      value.length > 0 &&
      value.length <= MAX_CREDENTIAL_LENGTH &&
      !/\s/.test(value)
    );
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

  function buildPasswordTokenRequest(config, email, password) {
    if (!isSupabaseConfig(config)) return null;
    if (typeof email !== "string" || !email || /\s/.test(email) || email.length > 512) {
      return null;
    }
    if (typeof password !== "string" || !password) return null;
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

  async function buildSignInRequest(config, name, accessKey, cryptoObj) {
    if (typeof accessKey !== "string") return null;
    const password = accessKey.trim();
    if (!password) return null;
    const email = await reviewerIdentifier(name, cryptoObj);
    if (!email) return null;
    return buildPasswordTokenRequest(config, email, password);
  }

  function buildRefreshTokenRequest(config, refreshToken) {
    if (!isSupabaseConfig(config)) return null;
    if (!isOpaqueCredential(refreshToken)) return null;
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
    if (!isSupabaseConfig(config)) return null;
    if (!isOpaqueCredential(accessToken)) return null;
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
    if (!isSupabaseConfig(config)) return null;
    if (!isOpaqueCredential(accessToken)) return null;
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

  function createRuntimeId(cryptoObj) {
    const cryptoImpl =
      cryptoObj || (typeof globalThis !== "undefined" ? globalThis.crypto : null);
    if (cryptoImpl && typeof cryptoImpl.randomUUID === "function") {
      try {
        return "rt-" + cryptoImpl.randomUUID();
      } catch (error) {
        // Fall through to getRandomValues or a unique fallback.
      }
    }
    if (cryptoImpl && typeof cryptoImpl.getRandomValues === "function") {
      try {
        const bytes = new Uint8Array(16);
        cryptoImpl.getRandomValues(bytes);
        let hex = "";
        for (let i = 0; i < bytes.length; i++) {
          hex += bytes[i].toString(16).padStart(2, "0");
        }
        return "rt-" + hex;
      } catch (error) {
        // Fall through to a non-crypto unique fallback.
      }
    }
    return (
      "rt-" +
      Date.now().toString(36) +
      "-" +
      Math.random().toString(36).slice(2) +
      "-" +
      Math.random().toString(36).slice(2)
    );
  }

  function isSessionSubject(value) {
    return (
      typeof value === "string" &&
      value.length > 0 &&
      value.length <= 512 &&
      !/\s/.test(value)
    );
  }

  function extractJwtSubject(accessToken) {
    if (typeof accessToken !== "string" || accessToken.indexOf(".") === -1) return null;
    const parts = accessToken.split(".");
    if (parts.length !== 3) return null;
    const payload = decodeBase64UrlJson(parts[1]);
    if (!isPlainObject(payload) || !isSessionSubject(payload.sub)) return null;
    return payload.sub;
  }

  async function deriveSubject(payload, cryptoImpl) {
    if (!isPlainObject(payload)) return null;
    const tokenSub = extractJwtSubject(payload.access_token);
    if (tokenSub) return "sub:" + tokenSub;
    const userId =
      isPlainObject(payload.user) && isSessionSubject(payload.user.id)
        ? payload.user.id
        : null;
    if (!userId) return null;
    if (
      !cryptoImpl ||
      !cryptoImpl.subtle ||
      typeof cryptoImpl.subtle.digest !== "function" ||
      typeof TextEncoder !== "function"
    ) {
      return null;
    }
    try {
      const bytes = new TextEncoder().encode("fs-auth-subject:" + userId);
      const digest = await cryptoImpl.subtle.digest("SHA-256", bytes);
      const view = new Uint8Array(digest);
      let hex = "";
      for (let i = 0; i < view.length; i++) {
        hex += view[i].toString(16).padStart(2, "0");
      }
      return "user:" + hex.slice(0, 32);
    } catch (error) {
      return null;
    }
  }

  function normalizeAuthSession(payload, nowMs) {
    if (!isPlainObject(payload)) return null;
    if (!isOpaqueCredential(payload.access_token)) return null;
    if (!isOpaqueCredential(payload.refresh_token)) return null;
    if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) return null;
    let expiresAt = null;
    if (typeof payload.expires_at === "number" && Number.isFinite(payload.expires_at) && payload.expires_at > 0) {
      expiresAt = payload.expires_at * 1000;
    } else if (typeof payload.expires_in === "number" && Number.isFinite(payload.expires_in) && payload.expires_in > 0) {
      expiresAt = nowMs + payload.expires_in * 1000;
    }
    if (expiresAt === null || !Number.isFinite(expiresAt) || expiresAt <= 0) return null;
    const tokenSub = extractJwtSubject(payload.access_token);
    let subject = tokenSub ? "sub:" + tokenSub : null;
    if (!subject && isPlainObject(payload.user) && isSessionSubject(payload.user.id)) {
      subject = "user:" + payload.user.id;
    }
    if (!subject) return null;
    return {
      accessToken: payload.access_token,
      refreshToken: payload.refresh_token,
      expiresAt: Math.round(expiresAt),
      subject: subject,
    };
  }

  async function buildAuthSession(payload, nowMs, cryptoImpl) {
    const base = normalizeAuthSession(payload, nowMs);
    if (!base) return null;
    const subject = await deriveSubject(payload, cryptoImpl);
    if (!subject) return null;
    return {
      accessToken: base.accessToken,
      refreshToken: base.refreshToken,
      expiresAt: base.expiresAt,
      subject: subject,
    };
  }

  function serializeSession(session) {
    if (!isPlainObject(session)) return null;
    if (!isOpaqueCredential(session.accessToken)) return null;
    if (!isOpaqueCredential(session.refreshToken)) return null;
    if (typeof session.expiresAt !== "number" || !Number.isFinite(session.expiresAt) || session.expiresAt <= 0) {
      return null;
    }
    if (!isSessionSubject(session.subject)) return null;
    return JSON.stringify({
      access_token: session.accessToken,
      refresh_token: session.refreshToken,
      expires_at: Math.round(session.expiresAt),
      subject: session.subject,
    });
  }

  function deserializeSession(raw) {
    if (typeof raw !== "string" || !raw) return null;
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      return null;
    }
    if (!isPlainObject(parsed)) return null;
    if (!isOpaqueCredential(parsed.access_token)) return null;
    if (!isOpaqueCredential(parsed.refresh_token)) return null;
    if (typeof parsed.expires_at !== "number" || !Number.isFinite(parsed.expires_at) || parsed.expires_at <= 0) {
      return null;
    }
    if (!isSessionSubject(parsed.subject)) return null;
    return {
      accessToken: parsed.access_token,
      refreshToken: parsed.refresh_token,
      expiresAt: Math.round(parsed.expires_at),
      subject: parsed.subject,
    };
  }

  function createSessionStore(storageOption) {
    function getStorage() {
      if (storageOption !== undefined) return storageOption;
      try {
        if (typeof localStorage !== "undefined") return localStorage;
      } catch (error) {
        return null;
      }
      return null;
    }
    return {
      load: function () {
        const storage = getStorage();
        if (!storage || typeof storage.getItem !== "function") return null;
        try {
          return deserializeSession(storage.getItem(AUTH_STORAGE_KEY));
        } catch (error) {
          return null;
        }
      },
      save: function (session) {
        const storage = getStorage();
        const serialized = serializeSession(session);
        if (!serialized || !storage || typeof storage.setItem !== "function") return false;
        try {
          storage.setItem(AUTH_STORAGE_KEY, serialized);
          return true;
        } catch (error) {
          return false;
        }
      },
      clear: function () {
        const storage = getStorage();
        if (!storage || typeof storage.removeItem !== "function") return;
        try {
          storage.removeItem(AUTH_STORAGE_KEY);
        } catch (error) {
          return;
        }
      },
    };
  }

  function isRelativeApiPath(path) {
    if (typeof path !== "string" || path.length < 5 || path.length > MAX_CREDENTIAL_LENGTH) {
      return false;
    }
    if (path.indexOf("/api/") !== 0) return false;
    if (path.indexOf("\\") !== -1 || path.indexOf("\r") !== -1 || path.indexOf("\n") !== -1) {
      return false;
    }
    if (path.indexOf("..") !== -1) return false;
    if (path.indexOf("//") !== -1) return false;
    return true;
  }

  function resolveApiUrl(apiBase, path) {
    if (typeof apiBase !== "string" || !apiBase) return null;
    if (!isRelativeApiPath(path)) return null;
    return apiBase + path;
  }

  function isAssetPath(path) {
    return (
      typeof path === "string" &&
      /^\/api\/asset\/[0-9a-f]{32}\/[0-9a-f]{32}\.(svg|png)$/.test(path)
    );
  }

  function resolveAssetUrl(apiBase, path) {
    if (typeof apiBase !== "string" || !apiBase) return null;
    if (!isAssetPath(path)) return null;
    return apiBase + path;
  }

  function parseJsonText(text) {
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch (error) {
      return null;
    }
  }

  function createRuntime(rawConfig, options) {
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
    const parsedConfig = parseRuntimeConfig(rawConfig, locationOrigin);
    if (!parsedConfig.ok) {
      return {
        ok: false,
        mode: parsedConfig.mode || null,
        error: parsedConfig.error,
        apiRequest: async function () {
          return { status: 400, body: null, networkError: false };
        },
        sendTelemetry: function () {},
        signIn: async function () {
          return { ok: false, error: "invalid_config" };
        },
        restoreSession: async function () {
          return { ok: false, hadSession: false };
        },
        signOut: async function () {
          return { ok: true };
        },
        clearSession: function () {},
        clearSessionIfMatchesCurrent: function () {
          return true;
        },
        fetchAsset: async function () {
          return { ok: false, status: 400, unauthorized: false };
        },
        createObjectUrl: function () {
          return null;
        },
        revokeObjectUrl: function () {},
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
          return { status: 0, body: null, networkError: true };
        },
        sendTelemetry: function () {},
        signIn: async function () {
          return { ok: false, error: "fixture_mode" };
        },
        restoreSession: async function () {
          return { ok: false, hadSession: false };
        },
        signOut: async function () {
          return { ok: true };
        },
        clearSession: function () {},
        clearSessionIfMatchesCurrent: function () {
          return true;
        },
        fetchAsset: async function () {
          return { ok: false, status: 0, unauthorized: false };
        },
        createObjectUrl: function () {
          return null;
        },
        revokeObjectUrl: function () {},
        onSessionChange: function () {
          return function () {};
        },
        dispose: function () {},
      };
    }

    const config = parsedConfig;
    const now =
      typeof opts.now === "function" ? opts.now : function () { return Date.now(); };
    const cryptoImpl =
      opts.crypto || (typeof globalThis !== "undefined" ? globalThis.crypto : null);
    const fetchImpl =
      typeof opts.fetch === "function"
        ? opts.fetch
        : typeof fetch === "function"
          ? fetch.bind(typeof globalThis !== "undefined" ? globalThis : undefined)
          : null;
    const urlApi =
      opts.urlApi || (typeof URL !== "undefined" ? URL : null);
    const store = createSessionStore(opts.storage);
    let currentSession = store.load();
    const runtimeId = createRuntimeId(cryptoImpl);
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
    const sessionListeners = [];
    let broadcastChannel = null;
    let refreshInFlight = null;

    function emitSessionChange(type, identityChanged) {
      const copy = sessionListeners.slice();
      for (let i = 0; i < copy.length; i++) {
        try {
          copy[i]({ type: type, identityChanged: !!identityChanged });
        } catch (error) {
          // Session-change listeners must not break auth state handling.
        }
      }
    }

    function broadcastSessionEvent(type, subject) {
      try {
        if (
          broadcastChannel &&
          typeof broadcastChannel.postMessage === "function"
        ) {
          const payload = { type: type, senderId: runtimeId };
          if (typeof subject === "string" && subject) payload.subject = subject;
          broadcastChannel.postMessage(payload);
        }
      } catch (error) {
        // Cross-tab notification is best-effort; storage events still apply.
      }
    }

    function applyCrossTabSession(next) {
      const previousSubject =
        currentSession && currentSession.subject ? currentSession.subject : null;
      currentSession = next;
      if (previousSubject && next.subject && previousSubject !== next.subject) {
        emitSessionChange("identity_changed", true);
      } else {
        emitSessionChange("session_updated", false);
      }
    }

    function handleStorageEvent(event) {
      if (!event || event.key !== AUTH_STORAGE_KEY) return;
      if (event.newValue === null || event.newValue === "") {
        currentSession = null;
        emitSessionChange("signed_out", false);
        return;
      }
      const next = deserializeSession(event.newValue);
      if (next) {
        applyCrossTabSession(next);
      } else {
        currentSession = null;
        emitSessionChange("signed_out", false);
      }
    }

    function handleBroadcastMessage(message) {
      const data = message && message.data;
      if (!isPlainObject(data) || data.senderId === runtimeId) return;
      if (data.type === "signed_out") {
        const stored = store.load();
        if (stored) {
          applyCrossTabSession(stored);
          return;
        }
        currentSession = null;
        store.clear();
        emitSessionChange("signed_out", false);
        return;
      }
      if (data.type === "session_updated") {
        const stored = store.load();
        if (stored) {
          applyCrossTabSession(stored);
        }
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

    function onSessionChange(handler) {
      if (typeof handler !== "function") return function () {};
      sessionListeners.push(handler);
      return function () {
        const index = sessionListeners.indexOf(handler);
        if (index !== -1) sessionListeners.splice(index, 1);
      };
    }

    function dispose() {
      if (eventTarget && typeof eventTarget.removeEventListener === "function") {
        eventTarget.removeEventListener("storage", handleStorageEvent);
      }
      if (broadcastChannel) {
        try {
          broadcastChannel.onmessage = null;
          if (typeof broadcastChannel.close === "function") broadcastChannel.close();
        } catch (error) {
          // Ignore cleanup failure.
        }
        broadcastChannel = null;
      }
      sessionListeners.length = 0;
    }

    function clearSessionLocal() {
      currentSession = null;
      store.clear();
    }

    function clearSession() {
      const previousSubject =
        currentSession && currentSession.subject ? currentSession.subject : null;
      clearSessionLocal();
      broadcastSessionEvent("signed_out", previousSubject);
    }

    function persistSession(session) {
      currentSession = session;
      store.save(session);
      broadcastSessionEvent("session_updated", session.subject);
    }

    function clearIfTokenMatches(expectedRefreshToken) {
      const stored = store.load();
      if (stored && stored.refreshToken !== expectedRefreshToken) {
        applyCrossTabSession(stored);
        return false;
      }
      if (stored && stored.refreshToken === expectedRefreshToken) {
        clearSession();
      } else {
        currentSession = null;
      }
      return true;
    }

    function clearSessionIfMatchesCurrent() {
      const base = currentSession || store.load();
      if (!base) {
        clearSessionLocal();
        return true;
      }
      return clearIfTokenMatches(base.refreshToken);
    }

    function startTimeout() {
      if (typeof AbortController !== "function") {
        return { controller: null, timer: null };
      }
      const controller = new AbortController();
      const timer = setTimeout(function () {
        try {
          controller.abort();
        } catch (error) {
          return;
        }
      }, REQUEST_TIMEOUT_MS);
      return { controller: controller, timer: timer };
    }

    async function performFetch(request, parseMode) {
      if (!fetchImpl || !request || typeof request.url !== "string") {
        return { status: 0, body: null, blob: null, networkError: true };
      }
      const timeout = startTimeout();
      try {
        const init = {
          method: request.method || "GET",
          headers: request.headers || {},
          credentials: "omit",
          cache: "no-store",
          redirect: "error",
          referrerPolicy: "no-referrer",
        };
        if (request.body !== undefined) init.body = request.body;
        if (timeout.controller) init.signal = timeout.controller.signal;
        const response = await fetchImpl(request.url, init);
        if (parseMode === "json") {
          let text = "";
          try {
            text = await response.text();
          } catch (error) {
            return { status: 0, body: null, networkError: true };
          }
          return { status: response.status, body: parseJsonText(text), networkError: false };
        }
        if (parseMode === "asset") {
          if (response.status !== 200) {
            return { status: response.status, body: null, blob: null, networkError: false };
          }
          if (typeof response.blob !== "function") {
            return { status: 0, body: null, blob: null, networkError: true };
          }
          try {
            const blob = await response.blob();
            return { status: response.status, body: null, blob: blob, networkError: false };
          } catch (error) {
            return { status: 0, body: null, blob: null, networkError: true };
          }
        }
        return { status: response.status, body: null, networkError: false };
      } catch (error) {
        return { status: 0, body: null, blob: null, networkError: true };
      } finally {
        if (timeout.timer) clearTimeout(timeout.timer);
      }
    }

    async function authFetchRequest(request) {
      if (!request) return { status: 400, body: null, networkError: false };
      const result = await performFetch(request, "json");
      return {
        status: result.status,
        body: result.body,
        networkError: !!result.networkError,
      };
    }

    function refreshTokenNow() {
      if (refreshInFlight) return refreshInFlight;
      const promise = (async function () {
        const base = currentSession || store.load();
        if (!base || !isOpaqueCredential(base.refreshToken)) {
          const stored = store.load();
          if (stored) {
            applyCrossTabSession(stored);
            return { ok: true, session: stored };
          }
          clearSessionLocal();
          return { ok: false };
        }
        const failedRefreshToken = base.refreshToken;
        const request = buildRefreshTokenRequest(config, failedRefreshToken);
        if (!request) {
          clearIfTokenMatches(failedRefreshToken);
          return { ok: false };
        }
        const result = await authFetchRequest(request);
        if (result.status === 200) {
          const next = await buildAuthSession(result.body, now(), cryptoImpl);
          if (next) {
            const storedNow = store.load();
            if (!currentSession && !storedNow) {
              // Signed out while the refresh was in flight; never resurrect.
              return { ok: false };
            }
            if (storedNow && storedNow.refreshToken !== failedRefreshToken) {
              applyCrossTabSession(storedNow);
              return { ok: true, session: storedNow };
            }
            persistSession(next);
            return { ok: true, session: next };
          }
        }
        if (!clearIfTokenMatches(failedRefreshToken)) {
          const stored = store.load() || currentSession;
          if (stored) return { ok: true, session: stored };
        }
        return { ok: false };
      })();
      refreshInFlight = promise;
      promise.then(
        function () {
          if (refreshInFlight === promise) refreshInFlight = null;
        },
        function () {
          if (refreshInFlight === promise) refreshInFlight = null;
        },
      );
      return promise;
    }

    async function ensureFreshSession() {
      let session = currentSession || store.load();
      if (!session) return { ok: false };
      currentSession = session;
      if (session.expiresAt - now() <= REFRESH_SKEW_MS) {
        const refreshed = await refreshTokenNow();
        if (!refreshed.ok) return { ok: false };
        return { ok: true, session: refreshed.session };
      }
      return { ok: true, session: session };
    }

    async function signIn(name, accessKey) {
      const request = await buildSignInRequest(config, name, accessKey, cryptoImpl);
      if (!request) return { ok: false, error: "invalid_credentials" };
      const result = await authFetchRequest(request);
      if (result.status === 200) {
        const session = await buildAuthSession(result.body, now(), cryptoImpl);
        if (session) {
          persistSession(session);
          return { ok: true };
        }
      }
      return { ok: false, error: "sign_in_failed" };
    }

    async function restoreSession() {
      const stored = store.load();
      if (!stored) {
        currentSession = null;
        return { ok: false, hadSession: false };
      }
      const initialRefreshToken = stored.refreshToken;
      currentSession = stored;
      const ensured = await ensureFreshSession();
      if (!ensured.ok) {
        if (!clearIfTokenMatches(initialRefreshToken)) {
          return { ok: false, hadSession: true };
        }
        return { ok: false, hadSession: true };
      }
      let activeSession = ensured.session;
      let userResult = await authFetchRequest(
        buildUserRequest(config, activeSession.accessToken),
      );
      if (userResult.status === 401) {
        const refreshed = await refreshTokenNow();
        if (!refreshed.ok) {
          return { ok: false, hadSession: true };
        }
        activeSession = refreshed.session;
        userResult = await authFetchRequest(
          buildUserRequest(config, activeSession.accessToken),
        );
      }
      if (
        userResult.status !== 200 ||
        !isPlainObject(userResult.body) ||
        typeof userResult.body.id !== "string" ||
        !userResult.body.id
      ) {
        if (!clearIfTokenMatches(activeSession.refreshToken)) {
          return { ok: true, hadSession: true };
        }
        return { ok: false, hadSession: true };
      }
      return { ok: true, hadSession: true };
    }

    async function signOut() {
      const session = currentSession || store.load();
      try {
        if (session && isOpaqueCredential(session.accessToken)) {
          const request = buildLogoutRequest(config, session.accessToken);
          if (request) await authFetchRequest(request);
        }
      } catch (error) {
        // Always clear local auth state on sign-out.
      }
      const previousSubject =
        session && session.subject ? session.subject : null;
      clearSessionLocal();
      broadcastSessionEvent("signed_out", previousSubject);
      return { ok: true };
    }

    async function authedRequest(buildRequest, parseMode, allowRefresh) {
      const ensured = await ensureFreshSession();
      if (!ensured.ok) {
        return { status: 401, body: null, blob: null, unauthorized: true, networkError: false };
      }
      const request = buildRequest(ensured.session.accessToken);
      if (!request) {
        return { status: 400, body: null, blob: null, unauthorized: false, networkError: false };
      }
      const result = await performFetch(request, parseMode);
      if (result.status === 401 && allowRefresh !== false) {
        const refreshed = await refreshTokenNow();
        if (!refreshed.ok) {
          return { status: 401, body: null, blob: null, unauthorized: true, networkError: false };
        }
        const retryRequest = buildRequest(refreshed.session.accessToken);
        if (!retryRequest) {
          return { status: 400, body: null, blob: null, unauthorized: false, networkError: false };
        }
        const retryResult = await performFetch(retryRequest, parseMode);
        return Object.assign({}, retryResult, {
          retried: true,
          unauthorized: retryResult.status === 401,
        });
      }
      return Object.assign({}, result, { unauthorized: result.status === 401 });
    }

    async function apiRequest(path, requestOptions) {
      const options = requestOptions || {};
      const url = resolveApiUrl(config.apiBase, path);
      if (!url) return { status: 400, body: null, networkError: false };
      const method = options.method || "GET";
      const body = options.body;
      const buildRequest = function (accessToken) {
        return {
          url: url,
          method: method,
          headers: {
            Accept: "application/json",
            "Content-Type": "application/json",
            Authorization: "Bearer " + accessToken,
            [CLIENT_CONTRACT_HEADER]: API_CONTRACT_VERSION,
          },
          body: body,
        };
      };
      const result = await authedRequest(buildRequest, "json", true);
      return {
        status: result.status,
        body: result.body === undefined ? null : result.body,
        networkError: !!result.networkError,
      };
    }

    function sendTelemetry(path, payload) {
      try {
        const url = resolveApiUrl(config.apiBase, path);
        if (!url || !fetchImpl) return;
        const session = currentSession || store.load();
        if (!session || !isOpaqueCredential(session.accessToken)) return;
        const request = fetchImpl(url, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "application/json",
            Authorization: "Bearer " + session.accessToken,
            [CLIENT_CONTRACT_HEADER]: API_CONTRACT_VERSION,
          },
          body: JSON.stringify(payload),
          credentials: "omit",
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

    async function fetchAsset(path) {
      const url = resolveAssetUrl(config.apiBase, path);
      if (!url) return { ok: false, status: 400, unauthorized: false };
      const buildRequest = function (accessToken) {
        return {
          url: url,
          method: "GET",
          headers: {
            Accept: "image/*",
            Authorization: "Bearer " + accessToken,
            [CLIENT_CONTRACT_HEADER]: API_CONTRACT_VERSION,
          },
        };
      };
      const result = await authedRequest(buildRequest, "asset", true);
      if (result.status === 200 && result.blob) {
        return { ok: true, blob: result.blob };
      }
      return {
        ok: false,
        status: result.status,
        unauthorized: result.status === 401,
      };
    }

    function createObjectUrl(blob) {
      if (!blob || !urlApi || typeof urlApi.createObjectURL !== "function") return null;
      try {
        return urlApi.createObjectURL(blob);
      } catch (error) {
        return null;
      }
    }

    function revokeObjectUrl(url) {
      if (!url || !urlApi || typeof urlApi.revokeObjectURL !== "function") return;
      try {
        urlApi.revokeObjectURL(url);
      } catch (error) {
        return;
      }
    }

    return {
      ok: true,
      mode: "supabase",
      apiRequest: apiRequest,
      sendTelemetry: sendTelemetry,
      signIn: signIn,
      restoreSession: restoreSession,
      refreshSession: refreshTokenNow,
      signOut: signOut,
      clearSession: clearSession,
      clearSessionIfMatchesCurrent: clearSessionIfMatchesCurrent,
      fetchAsset: fetchAsset,
      createObjectUrl: createObjectUrl,
      revokeObjectUrl: revokeObjectUrl,
      onSessionChange: onSessionChange,
      dispose: dispose,
    };
  }

  return {
    API_CONTRACT_VERSION: API_CONTRACT_VERSION,
    CLIENT_CONTRACT_HEADER: CLIENT_CONTRACT_HEADER,
    AUTH_STORAGE_KEY: AUTH_STORAGE_KEY,
    REFRESH_SKEW_MS: REFRESH_SKEW_MS,
    parseRuntimeConfig: parseRuntimeConfig,
    normalizeReviewerName: normalizeReviewerName,
    parseNamePrefillFragment: parseNamePrefillFragment,
    reviewerIdentifier: reviewerIdentifier,
    buildPasswordTokenRequest: buildPasswordTokenRequest,
    buildSignInRequest: buildSignInRequest,
    buildRefreshTokenRequest: buildRefreshTokenRequest,
    buildLogoutRequest: buildLogoutRequest,
    buildUserRequest: buildUserRequest,
    normalizeAuthSession: normalizeAuthSession,
    buildAuthSession: buildAuthSession,
    createRuntimeId: createRuntimeId,
    createSessionStore: createSessionStore,
    isRelativeApiPath: isRelativeApiPath,
    resolveApiUrl: resolveApiUrl,
    isAssetPath: isAssetPath,
    resolveAssetUrl: resolveAssetUrl,
    createRuntime: createRuntime,
  };
});
