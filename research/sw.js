/*
 * FractureScore service worker — app-shell update reliability only.
 *
 * Scope-relative app-shell caching with a network-first, no-store fetch
 * strategy so installed iPhone/Android PWAs receive updated static files
 * without reinstalling. Only same-origin app-shell files are handled here.
 * API responses (/api/), auth endpoints, cross-origin requests and all images
 * (radiographs, icons, any image destination) are never intercepted or cached.
 * No offline API data or clinical images are stored.
 */
"use strict";

const CACHE_PREFIX = "fracturescore-shell-";
const CACHE_NAME = CACHE_PREFIX + "v1";
const SHELL_PATHS = [
  "index.html",
  "styles.css",
  "runtime-config.js",
  "state.js",
  "runtime.js",
  "app.js",
  "manifest.webmanifest",
];
const SHELL_SET = new Set(SHELL_PATHS);
const IMAGE_PATH_RE = /\.(?:png|jpe?g|webp|gif|svg|ico|bmp|avif)$/i;

function shellUrl(path) {
  return new URL(path, self.registration.scope).href;
}

function canonicalShellPath(relativePath) {
  if (relativePath === "" || relativePath === "index.html") return "index.html";
  return relativePath;
}

function isExcludedPath(pathname) {
  if (typeof pathname !== "string" || !pathname) return true;
  if (pathname.indexOf("/api/") !== -1 || pathname === "/api" || pathname.endsWith("/api")) {
    return true;
  }
  if (pathname.indexOf("/auth/") !== -1 || pathname.indexOf("/functions/v1/") !== -1) {
    return true;
  }
  if (IMAGE_PATH_RE.test(pathname)) return true;
  return false;
}

self.addEventListener("install", function (event) {
  event.waitUntil(
    (async function () {
      const cache = await caches.open(CACHE_NAME);
      for (let i = 0; i < SHELL_PATHS.length; i++) {
        const path = SHELL_PATHS[i];
        const url = shellUrl(path);
        try {
          const response = await fetch(url, {
            cache: "no-store",
            credentials: "same-origin",
            redirect: "follow",
          });
          if (response && response.ok && response.type === "basic") {
            await cache.put(url, response.clone());
          }
        } catch (error) {
          // A missing shell file must not block service-worker activation.
        }
      }
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", function (event) {
  event.waitUntil(
    (async function () {
      const keys = await caches.keys();
      for (let i = 0; i < keys.length; i++) {
        const key = keys[i];
        if (key.indexOf(CACHE_PREFIX) === 0 && key !== CACHE_NAME) {
          await caches.delete(key);
        }
      }
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("fetch", function (event) {
  const request = event.request;
  if (!request || request.method !== "GET") return;

  let url;
  try {
    url = new URL(request.url);
  } catch (error) {
    return;
  }
  if (url.origin !== self.location.origin) return;
  if (isExcludedPath(url.pathname)) return;
  if (IMAGE_PATH_RE.test(url.pathname)) return;
  if (request.destination === "image") return;
  if (request.headers && typeof request.headers.has === "function") {
    if (request.headers.has("authorization") || request.headers.has("range")) return;
  }

  let scope;
  try {
    scope = new URL(self.registration.scope);
  } catch (error) {
    return;
  }
  if (url.pathname.indexOf(scope.pathname) !== 0) return;
  const relativePath = url.pathname.slice(scope.pathname.length);
  const canonicalPath = canonicalShellPath(relativePath);
  const isNavigation = request.mode === "navigate";
  if (!SHELL_SET.has(canonicalPath)) return;
  if (canonicalPath === "index.html" && !isNavigation && relativePath === "") return;

  const canonicalUrl = shellUrl(canonicalPath);
  event.respondWith(
    (async function () {
      const cache = await caches.open(CACHE_NAME);
      try {
        const response = await fetch(request, {
          cache: "no-store",
          credentials: "same-origin",
          redirect: "follow",
        });
        if (response && response.ok && response.type === "basic") {
          const copy = response.clone();
          cache.put(canonicalUrl, copy).catch(function () {});
        }
        return response;
      } catch (error) {
        const cached = await cache.match(canonicalUrl, { ignoreSearch: true });
        if (cached) return cached;
        return new Response("Offline", {
          status: 503,
          statusText: "Offline",
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        });
      }
    })(),
  );
});
