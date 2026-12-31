const PLATFORM_CDN_HOSTS = [
  "cdninstagram.com",
  "fbcdn.net",
  "instagram.fna.fbcdn.net",
  "tiktokcdn.com",
  "musical.ly",
  "tiktokcdn-us.com",
];

const BLOCKED_PATH_PATTERNS = [
  /\/analytics(\/|\?|$)/i,
  /\/pixel(\/|\?|\.|$)/i,
  /\/collect(\/|\?|$)/i,
  /\/beacon(\/|\?|$)/i,
  /\/telemetry(\/|\?|$)/i,
  /\/track(\/|\?|$|er)/i,
  /1x1\.gif$/i,
  /\/spacer\.gif$/i,
  /\/transparent\.gif$/i,
];

import { formatBytes } from "./format-size.js";
import { isAllowedHeader } from "./header-allowlist.js";
import { isDashManifest, isHlsManifest } from "./sniffer-filters.js";
import { isSnifferEnabled, loadSnifferState } from "./sniffer-toggle.js";
import { applyRegexRules, evaluateCapture } from "./capture-rules.js";
import { getCaptureRules, getCompiledRegexRules } from "./capture-store.js";
import {
  classifyStoredPages,
  normalizePageKey,
  storageKeyForPage,
} from "./sniffer-storage.js";
import {
  DEFAULT_BLOCKED_HOSTS,
  USER_BLOCKED_HOSTS_KEY,
  mergeBlocklists,
  isUrlHostBlocked,
} from "./blocked-hosts.js";

let activeBlocklist = mergeBlocklists(DEFAULT_BLOCKED_HOSTS, []);

async function loadUserBlocklist() {
  try {
    const data = await chrome.storage.local.get(USER_BLOCKED_HOSTS_KEY);
    const user = data?.[USER_BLOCKED_HOSTS_KEY];
    activeBlocklist = mergeBlocklists(DEFAULT_BLOCKED_HOSTS, user);
  } catch {
    activeBlocklist = mergeBlocklists(DEFAULT_BLOCKED_HOSTS, []);
  }
}

export function getActiveBlocklist() {
  return activeBlocklist.slice();
}

export async function refreshUserBlocklist() {
  await loadUserBlocklist();
  return getActiveBlocklist();
}

if (typeof chrome !== "undefined" && chrome?.storage?.local) {
  loadUserBlocklist();
  if (chrome.storage.onChanged && typeof chrome.storage.onChanged.addListener === "function") {
    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== "local") return;
      if (!(USER_BLOCKED_HOSTS_KEY in changes)) return;
      loadUserBlocklist();
    });
  }
}

const detectedMedia = new Map();
const pendingRequests = new Map();
const tabPageKeys = new Map();
const persistTimers = new Map();

// Entries are normally removed in onHeadersReceived / onErrorOccurred, but a
// redirected or cancelled request can leave one behind forever. Cap the map and
// drop the oldest half when it fills up; insertion order is chronological.
export const MAX_PENDING_REQUESTS = 4096;
// Infinite-scroll feeds share one query-stripped pageKey for 24h; bounding
// entries, pages, and batching storage writes avoids multi-MB IDB churn.
export const MAX_MEDIA_PER_PAGE = 50;
export const MAX_STORED_PAGES = 100;
export const PERSIST_DEBOUNCE_MS = 1000;
const STALE_PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const STORAGE_EXCLUDED_HEADERS = new Set(["cookie", "authorization"]);
const SESSION_HEADER_PREFIX = "media_auth:";
let lastStalePruneAt = 0;

function getSessionStorage() {
  return globalThis.browser?.storage?.session || globalThis.chrome?.storage?.session || null;
}

function extractSensitiveHeaders(headers) {
  if (!Array.isArray(headers) || headers.length === 0) return [];
  return headers.filter(
    (h) => h && typeof h.name === "string" && STORAGE_EXCLUDED_HEADERS.has(h.name.trim().toLowerCase())
  );
}

function evictStoredPage(pageKey) {
  const timer = persistTimers.get(pageKey);
  if (timer) {
    clearTimeout(timer);
    persistTimers.delete(pageKey);
  }
  chrome.storage.local.remove(storageKeyForPage(pageKey)).catch(() => {});
  const session = getSessionStorage();
  if (session?.remove) {
    session.remove(`${SESSION_HEADER_PREFIX}${pageKey}`).catch(() => {});
  }
}

function reattachSessionHeadersToMap(pageMap, sessionMap) {
  if (!pageMap || !sessionMap || typeof sessionMap !== "object") return;
  for (const [url, entry] of pageMap.entries()) {
    const extra = sessionMap[url];
    if (!Array.isArray(extra) || extra.length === 0 || !entry || typeof entry !== "object") continue;
    const existing = Array.isArray(entry.requestHeaders) ? entry.requestHeaders : [];
    const seen = new Set(existing.map((h) => h?.name?.trim?.().toLowerCase()).filter(Boolean));
    const merged = existing.slice();
    for (const h of extra) {
      const key = h?.name?.trim?.().toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      merged.push(h);
    }
    pageMap.set(url, { ...entry, requestHeaders: merged });
  }
}

export const IGNORED_RESOURCE_TYPES = Object.freeze(
  new Set([
    "stylesheet",
    "font",
    "image",
    "imageset",
    "ping",
    "beacon",
    "csp_report",
    "websocket",
    "speculative",
    "xslt",
    "web_manifest",
  ])
);

const SNIFFABLE_TYPES_COMMON = Object.freeze([
  "main_frame",
  "sub_frame",
  "xmlhttprequest",
  "media",
  "object",
  "other",
]);

const SNIFFABLE_TYPES_FIREFOX = Object.freeze([
  ...SNIFFABLE_TYPES_COMMON,
  "object_subrequest",
]);

export function trimPendingRequests(pending, max = MAX_PENDING_REQUESTS) {
  if (pending.size <= max) return 0;
  const dropCount = Math.floor(pending.size / 2);
  let dropped = 0;
  for (const key of pending.keys()) {
    if (dropped >= dropCount) break;
    pending.delete(key);
    dropped++;
  }
  return dropped;
}

export function trimPageMedia(pageMap, max = MAX_MEDIA_PER_PAGE) {
  if (!pageMap || pageMap.size <= max) return 0;
  const dropCount = pageMap.size - max;
  let dropped = 0;
  for (const key of pageMap.keys()) {
    if (dropped >= dropCount) break;
    pageMap.delete(key);
    dropped++;
  }
  return dropped;
}

export function filterRequestHeaders(headers) {
  if (!Array.isArray(headers) || headers.length === 0) return [];
  return headers.filter((h) => h && typeof h.name === "string" && isAllowedHeader(h.name));
}

export function filterStoredRequestHeaders(headers) {
  return filterRequestHeaders(headers).filter(
    (h) => !STORAGE_EXCLUDED_HEADERS.has(h.name.trim().toLowerCase())
  );
}

export function trimStoredPages(pagesMap, max = MAX_STORED_PAGES, onEvict = null) {
  if (!pagesMap || pagesMap.size <= max) return 0;
  const dropCount = pagesMap.size - max;
  let dropped = 0;
  for (const key of pagesMap.keys()) {
    if (dropped >= dropCount) break;
    pagesMap.delete(key);
    if (onEvict) onEvict(key);
    dropped++;
  }
  return dropped;
}

export function isIgnoredResourceType(type) {
  return typeof type === "string" && IGNORED_RESOURCE_TYPES.has(type);
}

export function compactMediaEntry(entry) {
  if (!entry || typeof entry !== "object") return entry;
  const hasResponseHeaders = Array.isArray(entry.responseHeaders) && entry.responseHeaders.length > 0;
  const rawReq = entry.requestHeaders;
  const hasRequestHeaders = Array.isArray(rawReq) && rawReq.length > 0;
  const filteredReq = hasRequestHeaders ? filterStoredRequestHeaders(rawReq) : null;
  const reqChanged = hasRequestHeaders && filteredReq.length !== rawReq.length;
  if (!hasResponseHeaders && !reqChanged) return entry;
  return {
    ...entry,
    ...(hasRequestHeaders ? { requestHeaders: filteredReq } : {}),
    ...(hasResponseHeaders ? { responseHeaders: [] } : {}),
  };
}

export function needsStoredCompaction(storedEntries, max = MAX_MEDIA_PER_PAGE) {
  if (!Array.isArray(storedEntries)) return false;
  if (storedEntries.length > max) return true;
  return storedEntries.some((pair) => {
    const entry = Array.isArray(pair) ? pair[1] : null;
    return Boolean(entry && compactMediaEntry(entry) !== entry);
  });
}

export function getDetectedMedia(tabId) {
  const pageKey = tabPageKeys.get(tabId);
  if (!pageKey) return new Map();
  return detectedMedia.get(pageKey) || new Map();
}

export function getDetectedMediaForUrl(url) {
  const pageKey = normalizePageKey(url);
  if (!pageKey) return new Map();
  return detectedMedia.get(pageKey) || new Map();
}

export function clearTabMedia(tabId) {
  const pageKey = tabPageKeys.get(tabId);
  if (!pageKey) return;
  detectedMedia.delete(pageKey);
  evictStoredPage(pageKey);
}

export function getMediaCount(tabId) {
  const pageKey = tabPageKeys.get(tabId);
  if (!pageKey) return 0;
  const media = detectedMedia.get(pageKey);
  return media ? media.size : 0;
}

export function getPageKeyForTab(tabId) {
  return tabPageKeys.get(tabId) || null;
}

export function getMediaCountForPage(pageKey) {
  if (!pageKey) return 0;
  const media = detectedMedia.get(pageKey);
  return media ? media.size : 0;
}

function isBlockedHost(url) {
  return isUrlHostBlocked(url, activeBlocklist);
}

function isBlockedPath(url) {
  try {
    const u = new URL(url);
    const target = u.pathname + u.search;
    return BLOCKED_PATH_PATTERNS.some(rx => rx.test(target));
  } catch { return false; }
}

function getContentLength(headers) {
  const header = headers?.find(h => h.name.toLowerCase() === "content-length");
  return header ? parseInt(header.value, 10) : 0;
}

function getContentType(headers) {
  const header = headers?.find(h => h.name.toLowerCase() === "content-type");
  return header?.value || "";
}

function getMediaType(contentType, url) {
  const ct = contentType.toLowerCase();
  if (isHlsManifest(url, contentType)) return "hls";
  if (isDashManifest(url, contentType)) return "dash";
  if (ct.includes("video/")) return "video";
  if (ct.includes("audio/")) return "audio";
  return "media";
}

function isHlsSegment(url, contentType) {
  const ct = contentType.toLowerCase();
  if (ct.includes("mp2t") || ct.includes("mpeg2-ts") || ct.includes("mpeg-ts") || ct.includes("video/mp2t")) {
    return true;
  }
  try {
    const path = new URL(url).pathname.toLowerCase();
    if (path.match(/\/seg-\d+/)) return true;
    if (path.match(/\/segment\d+/)) return true;
    if (path.match(/\/chunk-/)) return true;
    if (path.match(/\/media_\d+/)) return true;
    if (path.endsWith(".ts") && !path.endsWith(".m3u8.ts")) {
      const parts = path.split("/");
      const filename = parts[parts.length - 1];
      if (/^\d+\.ts$/.test(filename) || /^seg[-_]\d+\.ts$/.test(filename)) return true;
      if (/video\d+\.ts/.test(filename)) return true;
    }
  } catch {}
  return false;
}

function isPlatformCdnFragment(url, contentType, contentLength) {
  try {
    const u = new URL(url);
    const host = u.hostname;
    const isPlatformCdn = PLATFORM_CDN_HOSTS.some(cdn => host.includes(cdn));
    if (!isPlatformCdn) return false;
    if (u.searchParams.has("bytestart") || u.searchParams.has("byterange")) return true;
    const ct = contentType.toLowerCase();
    if (ct.includes("octet-stream")) return true;
    const isMetaCdn = host.includes("fbcdn.net") || host.includes("cdninstagram.com");
    if (isMetaCdn && contentLength > 0 && contentLength < 5 * 1024 * 1024) return true;
    return false;
  } catch { return false; }
}

function writePageToStorage(pageKey) {
  const media = detectedMedia.get(pageKey);
  if (!media || media.size === 0) return;
  const sessionHeaders = {};
  const arr = Array.from(media.entries(), ([url, entry]) => {
    const sensitive = extractSensitiveHeaders(entry?.requestHeaders);
    if (sensitive.length > 0) sessionHeaders[url] = sensitive;
    return [url, compactMediaEntry(entry)];
  });
  const payload = { media: arr, savedAt: Date.now() };
  chrome.storage.local.set({ [storageKeyForPage(pageKey)]: payload }).catch(() => {});
  const session = getSessionStorage();
  if (session?.set) {
    const key = `${SESSION_HEADER_PREFIX}${pageKey}`;
    if (Object.keys(sessionHeaders).length > 0) {
      session.set({ [key]: sessionHeaders }).catch(() => {});
    } else if (session.remove) {
      session.remove(key).catch(() => {});
    }
  }
}

async function pruneStaleStoredPagesIfDue() {
  const now = Date.now();
  if (now - lastStalePruneAt < STALE_PRUNE_INTERVAL_MS) return;
  lastStalePruneAt = now;
  try {
    const data = await chrome.storage.local.get(null);
    const { stale } = classifyStoredPages(data, now);
    if (stale.length > 0) {
      await chrome.storage.local.remove(stale).catch(() => {});
      const session = getSessionStorage();
      if (session?.remove) {
        const sessionKeys = stale
          .map((k) => (k.startsWith("media_page:") ? `${SESSION_HEADER_PREFIX}${k.slice("media_page:".length)}` : null))
          .filter(Boolean);
        if (sessionKeys.length > 0) {
          await session.remove(sessionKeys).catch(() => {});
        }
      }
    }
  } catch {}
}

function schedulePersistPage(pageKey) {
  if (persistTimers.has(pageKey)) return;
  const timer = setTimeout(() => {
    persistTimers.delete(pageKey);
    writePageToStorage(pageKey);
    void pruneStaleStoredPagesIfDue();
  }, PERSIST_DEBOUNCE_MS);
  if (typeof timer?.unref === "function") timer.unref();
  persistTimers.set(pageKey, timer);
}

function flushPendingPersists() {
  for (const [pageKey, timer] of persistTimers.entries()) {
    clearTimeout(timer);
    persistTimers.delete(pageKey);
    writePageToStorage(pageKey);
  }
}

async function resolveTabPageKey(tabId) {
  if (tabPageKeys.has(tabId)) return tabPageKeys.get(tabId);
  try {
    const tab = await chrome.tabs.get(tabId);
    const pageKey = normalizePageKey(tab?.url);
    if (pageKey) tabPageKeys.set(tabId, pageKey);
    return pageKey;
  } catch {
    return null;
  }
}

// Folds a stored page back into whatever is already in memory. Restoring by
// replacing the page's Map would lose live detections: the listeners are
// registered synchronously and start recording the moment a request wakes the
// service worker, while this reads every storage key and lands much later. A
// live entry is also the fresher one, so it wins on conflict.
export function mergeStoredMedia(target, pageKey, storedEntries, max = MAX_MEDIA_PER_PAGE) {
  let existing = target.get(pageKey);
  if (!existing) {
    existing = new Map();
    target.set(pageKey, existing);
  }
  if (!Array.isArray(storedEntries) || storedEntries.length === 0) return 0;

  const liveEntries = Array.from(existing.entries());
  const liveUrls = new Set(liveEntries.map(([url]) => url));
  const room = Math.max(0, max - liveEntries.length);
  if (room === 0) return 0;

  // Stored entries sit oldest-first; scan backwards so the newest entries
  // survive an upgrade from uncapped storage, then insert oldest-to-newest.
  const picked = [];
  for (let i = storedEntries.length - 1; i >= 0 && picked.length < room; i--) {
    const pair = storedEntries[i];
    if (!Array.isArray(pair) || !pair[0]) continue;
    const [url, rawEntry] = pair;
    if (liveUrls.has(url)) continue;
    liveUrls.add(url);
    picked.push([url, compactMediaEntry(rawEntry)]);
  }
  if (picked.length === 0) return 0;

  existing.clear();
  for (let i = picked.length - 1; i >= 0; i--) {
    const [url, entry] = picked[i];
    existing.set(url, entry);
  }
  for (const [url, entry] of liveEntries) {
    existing.set(url, entry);
  }
  return picked.length;
}

export async function restoreMedia() {
  try {
    const data = await chrome.storage.local.get(null);
    const session = getSessionStorage();
    const sessionData = session?.get ? await session.get(null).catch(() => ({})) : {};
    const { valid, stale } = classifyStoredPages(data, Date.now());
    const liveEntries = new Map(detectedMedia.entries());
    const liveKeys = new Set(liveEntries.keys());

    valid.sort((a, b) => (a.savedAt || 0) - (b.savedAt || 0));

    const nonLive = [];
    for (const entry of valid) {
      if (liveKeys.has(entry.pageKey)) {
        try {
          mergeStoredMedia(detectedMedia, entry.pageKey, entry.media);
          reattachSessionHeadersToMap(
            detectedMedia.get(entry.pageKey),
            sessionData?.[`${SESSION_HEADER_PREFIX}${entry.pageKey}`]
          );
          if (needsStoredCompaction(entry.media)) {
            schedulePersistPage(entry.pageKey);
          }
        } catch {
          stale.push(entry.storageKey);
        }
      } else {
        nonLive.push(entry);
      }
    }

    const room = Math.max(0, MAX_STORED_PAGES - liveKeys.size);
    const overflowCount = Math.max(0, nonLive.length - room);
    for (let i = 0; i < overflowCount; i++) {
      stale.push(nonLive[i].storageKey);
    }
    const keptNonLive = nonLive.slice(overflowCount);

    // Re-insert kept stored pages oldest-first, then move live pages to the end
    // so live detections are never evicted by stored history.
    const liveSnapshot = Array.from(liveKeys, (key) => [key, detectedMedia.get(key)]);
    detectedMedia.clear();
    for (const entry of keptNonLive) {
      try {
        mergeStoredMedia(detectedMedia, entry.pageKey, entry.media);
        reattachSessionHeadersToMap(
          detectedMedia.get(entry.pageKey),
          sessionData?.[`${SESSION_HEADER_PREFIX}${entry.pageKey}`]
        );
        if (needsStoredCompaction(entry.media)) {
          schedulePersistPage(entry.pageKey);
        }
      } catch {
        stale.push(entry.storageKey);
      }
    }
    for (const [key, map] of liveSnapshot) {
      if (map) detectedMedia.set(key, map);
    }

    if (stale.length > 0) {
      await chrome.storage.local.remove(stale).catch(() => {});
      if (session?.remove) {
        const sessionKeys = stale
          .map((k) => (k.startsWith("media_page:") ? `${SESSION_HEADER_PREFIX}${k.slice("media_page:".length)}` : null))
          .filter(Boolean);
        if (sessionKeys.length > 0) {
          await session.remove(sessionKeys).catch(() => {});
        }
      }
    }
    trimStoredPages(detectedMedia, MAX_STORED_PAGES, evictStoredPage);
    lastStalePruneAt = Date.now();
  } catch {}
}

// Must be called synchronously while the service worker module is evaluated.
// In MV3 an event only wakes a terminated worker back up if its listener was
// registered during that first synchronous pass, so registration can never wait
// on a promise; the enable check lives inside each handler instead.
// Files the entry under the tab's page key and persists the page. Shared by the
// webRequest sniffer and by deep search, which finds media the network layer
// never sees. Resolves to false when the tab has no usable page key (an
// internal page, or a tab that closed while we were looking it up).
export async function recordDetectedMedia(tabId, entry) {
  if (!entry?.url) return false;
  const pageKey = await resolveTabPageKey(tabId);
  if (!pageKey) return false;
  let pageMap = detectedMedia.get(pageKey);
  if (pageMap) {
    detectedMedia.delete(pageKey);
  } else {
    pageMap = new Map();
  }
  detectedMedia.set(pageKey, pageMap);
  if (pageMap.has(entry.url)) pageMap.delete(entry.url);
  pageMap.set(entry.url, entry);
  trimPageMedia(pageMap);
  trimStoredPages(detectedMedia, MAX_STORED_PAGES, evictStoredPage);
  schedulePersistPage(pageKey);
  return true;
}

function registerWebRequestListener(event, handler, filters, specOptions = [undefined]) {
  if (!event || typeof event.addListener !== "function") return;
  for (const filter of filters) {
    for (const spec of specOptions) {
      try {
        if (spec) {
          event.addListener(handler, filter, spec);
        } else {
          event.addListener(handler, filter);
        }
        return;
      } catch {}
    }
  }
}

export function registerSnifferListeners(onMediaDetected) {
  const onSendHeadersHandler = (details) => {
    if (!isSnifferEnabled()) return;
    if (details.tabId < 0) return;
    if (isIgnoredResourceType(details.type)) return;
    if (details.method !== "GET") {
      try {
        const host = new URL(details.url).hostname;
        if (!host.includes("googlevideo")) return;
      } catch { return; }
    }
    if (isBlockedHost(details.url) || isBlockedPath(details.url)) return;

    pendingRequests.set(details.requestId, {
      requestHeaders: filterRequestHeaders(details.requestHeaders),
      tabId: details.tabId,
    });
    trimPendingRequests(pendingRequests);
  };

  const isFirefox =
    (typeof navigator !== "undefined" && /firefox/i.test(navigator.userAgent)) ||
    (typeof browser !== "undefined" && !globalThis.chrome?.app);

  const urlFilter = { urls: ["http://*/*", "https://*/*"] };
  const typedFilter = {
    ...urlFilter,
    types: isFirefox ? SNIFFABLE_TYPES_FIREFOX : SNIFFABLE_TYPES_COMMON,
  };
  const requestFilters = [typedFilter, urlFilter];
  const sendHeadersSpecs = isFirefox
    ? [["requestHeaders"]]
    : [["requestHeaders", "extraHeaders"], ["requestHeaders"]];

  registerWebRequestListener(
    chrome.webRequest.onSendHeaders,
    onSendHeadersHandler,
    requestFilters,
    sendHeadersSpecs
  );

  registerWebRequestListener(
    chrome.webRequest.onHeadersReceived,
    (details) => {
      if (!isSnifferEnabled()) return;
      if (details.tabId < 0) return;
      if (details.statusCode < 200 || details.statusCode >= 300) return;
      if (isIgnoredResourceType(details.type)) return;

      const url = details.url;
      if (isBlockedHost(url) || isBlockedPath(url)) {
        pendingRequests.delete(details.requestId);
        return;
      }

      const contentType = getContentType(details.responseHeaders);
      const contentLength = getContentLength(details.responseHeaders);

      // The user's regex table gets the first and last word. A block rule kills
      // the request outright; an accept rule bypasses every heuristic below,
      // because its whole purpose is to catch what the heuristics miss: an
      // Instagram byte-range fragment, say, which isPlatformCdnFragment drops
      // and which the accept rule rewrites into the URL of the whole file.
      const regexResult = applyRegexRules(url, getCompiledRegexRules());
      if (regexResult?.action === "block") {
        pendingRequests.delete(details.requestId);
        return;
      }

      const captureUrl = regexResult?.action === "accept" ? regexResult.url : url;

      if (!regexResult) {
        if (isPlatformCdnFragment(url, contentType, contentLength)) {
          pendingRequests.delete(details.requestId);
          return;
        }

        const tables = getCaptureRules();
        const verdict = evaluateCapture({
          url,
          contentType,
          contentLength,
          extensions: tables.extensions,
          contentTypes: tables.contentTypes,
        });
        if (!verdict.capture) {
          pendingRequests.delete(details.requestId);
          return;
        }

        if (isHlsSegment(url, contentType)) {
          pendingRequests.delete(details.requestId);
          return;
        }
      }

      const reqData = pendingRequests.get(details.requestId);
      pendingRequests.delete(details.requestId);

      const mediaType = getMediaType(contentType, captureUrl);

      const entry = {
        url: captureUrl,
        contentType,
        contentLength,
        mediaType,
        sizeText: formatBytes(contentLength),
        detectedAt: Date.now(),
        tabId: details.tabId,
        requestHeaders: filterRequestHeaders(reqData?.requestHeaders),
        responseHeaders: [],
      };

      // isSnifferEnabled() above is the optimistic fast path; this is the
      // authoritative one. Nothing is filed until the stored flag is known,
      // so a boot-window request cannot be kept against the user's setting.
      loadSnifferState().then((allowed) => {
        if (!allowed) return null;
        return recordDetectedMedia(details.tabId, entry).then((recorded) => {
          if (recorded) onMediaDetected(details.tabId, entry);
        });
      }).catch(() => {});
    },
    requestFilters,
    [["responseHeaders"]]
  );

  registerWebRequestListener(
    chrome.webRequest.onErrorOccurred,
    (details) => { pendingRequests.delete(details.requestId); },
    requestFilters
  );

  if (chrome.runtime?.onSuspend && typeof chrome.runtime.onSuspend.addListener === "function") {
    chrome.runtime.onSuspend.addListener(flushPendingPersists);
  }

  chrome.tabs.onRemoved.addListener((tabId) => {
    tabPageKeys.delete(tabId);
  });

  if (chrome.tabs.onReplaced && typeof chrome.tabs.onReplaced.addListener === "function") {
    chrome.tabs.onReplaced.addListener((addedTabId, removedTabId) => {
      const pageKey = tabPageKeys.get(removedTabId);
      tabPageKeys.delete(removedTabId);
      if (pageKey) tabPageKeys.set(addedTabId, pageKey);
    });
  }

  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (changeInfo.url) {
      const pageKey = normalizePageKey(changeInfo.url);
      if (pageKey) {
        tabPageKeys.set(tabId, pageKey);
      } else {
        tabPageKeys.delete(tabId);
      }
    } else if (tab?.url && !tabPageKeys.has(tabId)) {
      const pageKey = normalizePageKey(tab.url);
      if (pageKey) tabPageKeys.set(tabId, pageKey);
    }
  });
}
