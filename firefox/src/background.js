import { extractCookiesForPlatform } from "./cookies.js";
import { detectSupportedMediaUrl } from "./detect.js";
import { captureXiaohongshuVideo, xiaohongshuNoteId } from "./xiaohongshu.js";
import { createActionFeedbackController } from "./action-feedback.js";
import { registerSnifferListeners, getMediaCount, getMediaCountForPage, getDetectedMedia, getDetectedMediaForUrl, getPageKeyForTab, recordDetectedMedia, restoreMedia } from "./media-sniffer.js";
import { summarizeCookies } from "./cookie-summary.js";
import { loadSnifferState, isSnifferEnabled, setSnifferEnabled } from "./sniffer-toggle.js";
import {
  loadDeepSearchState,
  isDeepSearchEnabled,
  isDeepSearchSupported,
  setDeepSearchEnabled,
  shouldSkipDeepSearch,
} from "./deep-search-toggle.js";
import { loadH264State, isH264Enabled, isH264Supported, isBlock60, setH264 } from "./h264-toggle.js";
import { registerContextMenu, getContextMenuId } from "./context-menu.js";
import {
  OPEN_APP_STORAGE_KEY,
  loadOpenAppState,
  isOpenAppEnabled,
  syncOpenAppState,
} from "./open-app-toggle.js";
import { openLibregetScheme } from "./send-via-scheme.js";
import { isSyntheticManifestUrl } from "./synthetic-manifest.js";
import {
  sendViaBridge,
  sendCookiesViaBridge,
  loadBridgeConfig,
  loadAutoCaptureCookies,
  AUTOPAIR_ALARM_NAME,
} from "./bridge-client.js";

const SCHEME_FALLBACK_REASONS = new Set([
  "missing-endpoint",
  "missing-token",
  "no-fetch",
  "fetch-failed",
]);

// Clear any legacy autopair alarm left behind by older builds; pairing now
// happens only when the user opens the options page or clicks Pair now.
if (chrome.alarms?.clear) {
  chrome.alarms.clear(AUTOPAIR_ALARM_NAME).catch(() => {});
}

const PENDING_WILDCARD_KEY = "pending_wildcard_enable";
const permissionsEventsApi =
  globalThis.browser?.permissions || globalThis.chrome?.permissions || null;

// If Firefox closes the popup while the first-time wildcard prompt is open,
// apply the feature the user clicked as soon as the host permission arrives.
if (permissionsEventsApi?.onAdded?.addListener) {
  permissionsEventsApi.onAdded.addListener(async (added) => {
    if (!added?.origins?.includes?.("*://*/*")) return;
    const session = globalThis.browser?.storage?.session || globalThis.chrome?.storage?.session;
    if (!session?.get) return;
    try {
      const data = await session.get(PENDING_WILDCARD_KEY);
      const pending = data?.[PENDING_WILDCARD_KEY];
      if (!pending) return;
      await session.remove?.(PENDING_WILDCARD_KEY);
      if (pending === "sniffer") {
        await setSnifferEnabled(true, { requestPermission: false });
      } else if (pending === "deep_search") {
        await setDeepSearchEnabled(true, { requestPermission: false });
      }
    } catch {}
  });
}

if (chrome.storage?.onChanged) {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local") return;
    if (changes?.[OPEN_APP_STORAGE_KEY]) {
      syncOpenAppState(changes[OPEN_APP_STORAGE_KEY].newValue);
    }
  });
}

const INSTALL_URL = "https://github.com/OpenSelena/libreget/releases/latest";
const PROTOCOL_VERSION = 1;

function getIconPath(iconSet) {
  return {
    16: chrome.runtime.getURL(iconSet[16]),
    24: chrome.runtime.getURL(iconSet[24]),
    32: chrome.runtime.getURL(iconSet[32]),
    48: chrome.runtime.getURL(iconSet[48]),
  };
}

const ACTIVE_ICON_PATHS = Object.freeze({
  16: "icons/active-16.png",
  24: "icons/active-24.png",
  32: "icons/active-32.png",
  48: "icons/active-48.png",
});

const INACTIVE_ICON_PATHS = Object.freeze({
  16: "icons/inactive-16.png",
  24: "icons/inactive-24.png",
  32: "icons/inactive-32.png",
  48: "icons/inactive-48.png",
});

const actionFeedback = createActionFeedbackController({
  setBadgeText: (details) => chrome.action.setBadgeText(details),
  setBadgeBackgroundColor: (details) => chrome.action.setBadgeBackgroundColor(details),
});

// Registered unconditionally, synchronously, before anything awaits: see the
// note on registerSnifferListeners. The stored enable flag is consulted inside
// the handlers, so a disabled sniffer costs one boolean check per request.
registerSnifferListeners(onMediaDetected);

loadSnifferState().catch(() => {});
loadDeepSearchState().catch(() => {});
loadH264State().catch(() => {});
loadOpenAppState().catch(() => {});
restoreMedia().catch(() => {});
registerContextMenu();

if (permissionsEventsApi?.onRemoved?.addListener) {
  permissionsEventsApi.onRemoved.addListener(async (removed) => {
    if (!removed?.origins?.includes?.("*://*/*")) return;
    const session = globalThis.browser?.storage?.session || globalThis.chrome?.storage?.session;
    try {
      await session?.remove?.(PENDING_WILDCARD_KEY);
    } catch {}
    await setDeepSearchEnabled(false, { requestPermission: false }).catch(() => {});
  });
}

chrome.runtime.onInstalled.addListener(async (details) => {
  registerContextMenu();
  refreshActiveTab().catch(() => {});
  // Remove legacy raw cookie/header sink written by earlier versions.
  chrome.storage.local.remove("last_download_metadata").catch(() => {});
  // Surface the pairing page on install/update if this browser has no token yet.
  if (typeof chrome.runtime.openOptionsPage !== "function") return;
  try {
    const cfg = await loadBridgeConfig();
    if (!cfg.token) {
      chrome.runtime.openOptionsPage().catch(() => {});
    }
  } catch {
    if (details?.reason === "install") {
      chrome.runtime.openOptionsPage().catch(() => {});
    }
  }
});

const menusApi =
  globalThis.browser?.menus ||
  globalThis.browser?.contextMenus ||
  globalThis.chrome?.contextMenus;

if (menusApi?.onClicked) {
  menusApi.onClicked.addListener(async (info, tab) => {
    if (info.menuItemId !== getContextMenuId()) return;

    let url = info.linkUrl || info.srcUrl;
    if (!url && info.selectionText) {
      const trimmed = info.selectionText.trim();
      if (/^https?:\/\//i.test(trimmed)) {
        url = trimmed;
      }
    }
    if (!url) {
      url = info.pageUrl || tab?.url;
    }
    if (!url) return;

    const openApp = await loadOpenAppState().catch(() => isOpenAppEnabled());
    const result = await handleSendToApp({
      type: "sendToLibreGet",
      url,
      platform: "generic",
      referer: tab?.url || "",
      openApp,
    });

    if (result.ok) {
      actionFeedback.showSuccessBadge(tab?.id);
    } else {
      actionFeedback.showErrorBadge(tab?.id);
    }
  });
}

chrome.runtime.onStartup.addListener(() => {
  const session = globalThis.browser?.storage?.session || globalThis.chrome?.storage?.session;
  session?.remove?.(PENDING_WILDCARD_KEY)?.catch?.(() => {});
  registerContextMenu();
  loadOpenAppState().catch(() => {});
  refreshActiveTab().catch(() => {});
});

if (chrome.commands && chrome.commands.onCommand) {
  chrome.commands.onCommand.addListener(async (command) => {
    if (command !== "send-to-libreget") return;
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.url) return;
      const detected = detectSupportedMediaUrl(tab.url);
      if (detected?.supported) {
        const openApp = await loadOpenAppState().catch(() => isOpenAppEnabled());
        const result = await handleSendToApp({
          type: "sendToLibreGet",
          url: tab.url,
          platform: detected.platform,
          referer: tab.url,
          openApp,
        });
        if (result?.ok && tab.id !== undefined) {
          actionFeedback.showSuccessBadge(tab.id);
        } else if (tab.id !== undefined) {
          actionFeedback.showErrorBadge(tab.id);
        }
        return;
      }
      if (chrome.action && typeof chrome.action.openPopup === "function") {
        try { await chrome.action.openPopup(); } catch {}
      }
    } catch (error) {
      console.error("[LibreGet] command handler failed:", error);
    }
  });
}

chrome.tabs.onActivated.addListener(() => {
  refreshActiveTab().catch(() => {});
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if ((changeInfo.url || changeInfo.status) && tab?.url) {
    refreshTabAction(tabId, tab).catch((error) => {
      console.error("[LibreGet] Failed to refresh tab action:", error);
    });
  }
  if (changeInfo.status !== "complete" || !tab?.url) return;
  let host;
  try {
    host = new URL(tab.url).hostname;
  } catch {
    return;
  }
  if (!shouldTrackCookieDomain(host)) return;
  const platform = platformForDomain(host);
  if (!platform) return;
  debounceCookieCapture(platform);
});

chrome.windows.onFocusChanged.addListener((windowId) => {
  if (windowId !== chrome.windows.WINDOW_ID_NONE) {
    refreshActiveTab().catch(() => {});
  }
});

function isAllowedDeepSearchUrl(raw) {
  if (typeof raw !== "string" || raw === "") return false;
  if (isSyntheticManifestUrl(raw)) return true;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (chrome.runtime?.id && sender?.id !== chrome.runtime.id) {
    return false;
  }
  if (!msg || typeof msg !== "object") return false;
  if (msg.type === "getDetectedMedia") {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const tabId = tabs[0]?.id;
      const pageUrl = tabs[0]?.url;
      if (!tabId) { sendResponse({ media: [], snifferEnabled: isSnifferEnabled() }); return; }

      const media = pageUrl
        ? getDetectedMediaForUrl(pageUrl)
        : getDetectedMedia(tabId);
      const list = Array.from(media.values()).sort((a, b) => b.detectedAt - a.detectedAt);

      const pageDetected = detectSupportedMediaUrl(pageUrl);

      sendResponse({
        media: list,
        pageDetected,
        snifferEnabled: isSnifferEnabled(),
        tabUrl: pageUrl,
      });
    });
    return true;
  }

  if (msg.type === "getH264") {
    isH264Supported()
      .then((supported) => sendResponse({ enabled: isH264Enabled(), block60: isBlock60(), supported }))
      .catch(() => sendResponse({ enabled: false, block60: isBlock60(), supported: false }));
    return true;
  }

  if (msg.type === "toggleH264") {
    setH264(msg.enabled, msg.block60).then((r) => sendResponse(r)).catch(() => sendResponse({ enabled: isH264Enabled(), block60: isBlock60() }));
    return true;
  }

  if (msg.type === "toggleSniffer") {
    // Background contexts have no user gesture; popup requests permissions first.
    setSnifferEnabled(msg.enabled, { requestPermission: false }).then((result) => {
      const effective = isSnifferEnabled();
      sendResponse({
        ok: result?.ok !== false,
        enabled: effective,
        reason: result?.reason,
      });
    });
    return true;
  }

  if (msg.type === "sendToLibreGet") {
    handleSendToApp(msg).then(sendResponse);
    return true;
  }

  // Deep search runs in the page and finds playlists the network layer never
  // sees as media. The manifest text itself stays in the content script (it can
  // be hundreds of KB); we only fetch it at send time, from the tab that has it.
  if (msg.type === "deep-search-media") {
    const tabId = sender?.tab?.id;
    const senderTabUrl = sender?.tab?.url || "";
    const senderFrameUrl = sender?.url || "";
    if (typeof tabId !== "number") return false;
    if (!isAllowedDeepSearchUrl(msg.url)) return false;
    if (shouldSkipDeepSearch(senderTabUrl)) return false;
    if (senderFrameUrl && senderFrameUrl !== senderTabUrl && shouldSkipDeepSearch(senderFrameUrl)) return false;
    const entry = {
      url: msg.url,
      contentType: msg.format === "dash" ? "application/dash+xml" : "application/x-mpegurl",
      contentLength: 0,
      mediaType: msg.format === "dash" ? "dash" : "hls",
      sizeText: "",
      detectedAt: Date.now(),
      tabId,
      requestHeaders: [],
      responseHeaders: [],
      source: "deep-search",
      hasManifest: Boolean(msg.hasManifest),
      // Which frame holds the text: an iframe player keeps its own copy, and
      // asking the whole tab would take whichever frame answered first.
      frameId: typeof sender?.frameId === "number" ? sender.frameId : 0,
    };
    recordDetectedMedia(tabId, entry).then((recorded) => {
      if (recorded) onMediaDetected(tabId, entry);
    });
    return false;
  }

  if (msg.type === "getDeepSearch") {
    isDeepSearchSupported()
      .then((supported) => sendResponse({ enabled: isDeepSearchEnabled(), supported }))
      .catch(() => sendResponse({ enabled: false, supported: false }));
    return true;
  }

  if (msg.type === "toggleDeepSearch") {
    // Background contexts have no user gesture; popup requests permissions first.
    setDeepSearchEnabled(msg.enabled, { requestPermission: false })
      .then((result) => sendResponse({
        ok: result?.ok !== false,
        enabled: isDeepSearchEnabled(),
        reason: result?.reason,
      }))
      .catch(() => sendResponse({ ok: false, enabled: isDeepSearchEnabled() }));
    return true;
  }
});

// The text lives in the deep-search bridge of the tab that captured it. A tab
// that has since navigated away answers nothing, which is fine: the app falls
// back to fetching the URL, and only a blob-backed playlist is truly lost.
async function fetchManifestText(tabId, frameId, url) {
  if (typeof tabId !== "number") return null;
  try {
    const options = typeof frameId === "number" ? { frameId } : undefined;
    const response = await chrome.tabs.sendMessage(tabId, { type: "getManifestText", url }, options);
    const text = response?.text;
    return typeof text === "string" && text !== "" ? text : null;
  } catch {
    return null;
  }
}

function onMediaDetected(tabId, _entry) {
  if (!isSnifferEnabled()) return;
  updateBadge(tabId);
  const pageKey = getPageKeyForTab(tabId);
  if (!pageKey) return;
  const count = getMediaCountForPage(pageKey);
  chrome.runtime.sendMessage({
    type: "media-detected",
    pageKey,
    count,
  }).catch(() => {});
}

function updateBadge(tabId) {
  const count = getMediaCount(tabId);
  chrome.action.setBadgeText({
    tabId,
    text: count > 0 ? String(count) : "",
  }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({
    tabId,
    color: "#FF9F0A",
  }).catch(() => {});
}

async function handleSendToApp(msg) {
  const platform = msg.platform || "generic";

  let activeTabId;
  let pageTitle = "";
  let pageThumbnail = "";
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    activeTabId = tab?.id;
    pageTitle = tab?.title || "";
    pageThumbnail = tab?.favIconUrl || "";
  } catch {}

  const noteId = xiaohongshuNoteId(msg.url);
  const capture = await captureXiaohongshuVideo(
    msg.tabId ?? activeTabId,
    noteId,
    (options) => chrome.scripting.executeScript(options),
  );
  const url = capture?.url ?? msg.url;
  const referer = capture ? "https://www.xiaohongshu.com/" : msg.referer;

  let cookies = null;
  try {
    const platformCookies = capture ? null : await extractCookiesForPlatform(platform);
    if (platformCookies && platformCookies.length > 0) {
      cookies = platformCookies;
    } else if (!capture) {
      const cookieMap = new Map();

      const cdnCookies = await chrome.cookies.getAll({ url });
      for (const c of cdnCookies) {
        cookieMap.set(`${c.domain}:${c.name}`, c);
      }

      if (msg.referer) {
        try {
          const pageCookies = await chrome.cookies.getAll({ url: msg.referer });
          for (const c of pageCookies) {
            cookieMap.set(`${c.domain}:${c.name}`, c);
          }
        } catch {}
      }

      if (cookieMap.size > 0) {
        cookies = [...cookieMap.values()].map(c => ({
          domain: c.domain,
          httpOnly: c.httpOnly,
          path: c.path,
          secure: c.secure,
          expires: c.expirationDate ? Math.floor(c.expirationDate) : 0,
          name: c.name,
          value: c.value,
          hostOnly: c.hostOnly,
          sameSite: c.sameSite,
        }));
      }
    }
  } catch {}

  const message = { type: "enqueue", url, protocolVersion: PROTOCOL_VERSION };
  if (cookies) message.cookies = cookies;
  if (referer) message.referer = referer;
  if (msg.title) message.title = msg.title;
  else if (pageTitle) message.title = pageTitle;
  if (msg.thumbnail) message.thumbnail = msg.thumbnail;
  else if (pageThumbnail) message.thumbnail = pageThumbnail;
  if (capture) message.mediaType = "video";
  else if (msg.mediaType) message.mediaType = msg.mediaType;
  if (msg.hasManifest) {
    let tabId = msg.tabId;
    if (typeof tabId !== "number") {
      try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        tabId = tab?.id;
      } catch {}
    }
    const manifestText = await fetchManifestText(tabId, msg.frameId, url);
    if (manifestText) {
      message.manifestText = manifestText;
    } else if (isSyntheticManifestUrl(url)) {
      // The text lived in the page and is now gone. A synthetic URL is an
      // identity, not a reachable address, so fail without scheme fallback.
      return { ok: false, reason: "manifest_gone" };
    }
  }
  if (capture) message.contentType = "video/mp4";
  else if (msg.contentType) message.contentType = msg.contentType;
  if (msg.headers) message.headers = msg.headers;
  if (typeof msg.openApp === "boolean") message.openApp = msg.openApp;
  message.pageUrl = msg.referer || "";
  message.userAgent = navigator.userAgent;

  const cookieSummary = summarizeCookies(cookies);

  const bridgeResult = await sendViaBridge(message);
  if (bridgeResult?.ok) {
    return { ok: true, viaBridge: true, cookieSummary };
  }

  // Only fall back to libreget:// when the bridge was not reached at all.
  // Never fall back after a timeout, 401, or HTTP error (avoids double enqueue
  // and silently dropping cookies or bypassing desktop errors).
  if (SCHEME_FALLBACK_REASONS.has(bridgeResult?.reason)) {
    const schemeResult = await openLibregetScheme(url);
    if (schemeResult?.ok) {
      return { ok: true, viaScheme: true, cookieSummary, bridgeReason: bridgeResult?.reason };
    }
    return {
      ok: false,
      reason: bridgeResult?.reason,
      error: bridgeResult?.message || schemeResult?.message || "LibreGet is not reachable",
      bridgeReason: bridgeResult?.reason,
      schemeReason: schemeResult?.reason,
    };
  }
  return {
    ok: false,
    reason: bridgeResult?.reason,
    error: bridgeResult?.message || "LibreGet could not queue this download",
    bridgeReason: bridgeResult?.reason,
  };
}

async function refreshActiveTab() {
  const [tab] = await chrome.tabs.query({
    active: true,
    lastFocusedWindow: true,
  });

  if (tab?.id !== undefined) {
    await refreshTabAction(tab.id, tab);
  }
}

async function refreshTabAction(tabId, tab) {
  if (!tab?.url) {
    return;
  }

  const detected = detectSupportedMediaUrl(tab.url);
  const supported = Boolean(detected?.supported);
  const mediaCount = getMediaCount(tabId);

  try {
    const iconSet = supported ? ACTIVE_ICON_PATHS : INACTIVE_ICON_PATHS;
    await chrome.action.setIcon({ tabId, path: getIconPath(iconSet) });
  } catch (error) {
    if (isTabGoneError(error)) return;
  }

  if (mediaCount > 0) {
    updateBadge(tabId);
  } else {
    try { await actionFeedback.clearBadge(tabId); } catch {}
  }
}

function isTabGoneError(error) {
  const msg = error instanceof Error ? error.message : String(error);
  return msg.includes("No tab with id");
}

const COOKIE_AUTO_CAPTURE_DEBOUNCE_MS = 1500;
const COOKIE_AUTO_CAPTURE_MIN_INTERVAL_MS = 60_000;
const COOKIE_THROTTLE_SESSION_KEY = "cookie_last_sent_at";
const cookieDebounceTimers = new Map();
const cookieLastSentAt = new Map();

async function getCookieLastSentAt(platform) {
  if (chrome.storage?.session?.get) {
    try {
      const data = await chrome.storage.session.get(COOKIE_THROTTLE_SESSION_KEY);
      const map = data?.[COOKIE_THROTTLE_SESSION_KEY];
      if (map && typeof map[platform] === "number") return map[platform];
    } catch {}
  }
  return cookieLastSentAt.get(platform) || 0;
}

async function setCookieLastSentAt(platform, ts) {
  cookieLastSentAt.set(platform, ts);
  if (chrome.storage?.session?.set) {
    try {
      const data = await chrome.storage.session.get(COOKIE_THROTTLE_SESSION_KEY);
      const next = { ...(data?.[COOKIE_THROTTLE_SESSION_KEY] || {}), [platform]: ts };
      await chrome.storage.session.set({ [COOKIE_THROTTLE_SESSION_KEY]: next });
    } catch {}
  }
}

const TRACKED_COOKIE_NAMES = new Set([
  "__Secure-3PAPISID",
  "__Secure-1PAPISID",
  "__Secure-3PSID",
  "__Secure-1PSID",
  "SAPISID",
  "SID",
  "HSID",
  "SSID",
  "APISID",
  "LOGIN_INFO",
  "VISITOR_INFO1_LIVE",
  "PREF",
  "sessionid",
  "ds_user_id",
  "ig_did",
  "auth_token",
  "ct0",
  "kp",
  "tt_webid",
  "twid",
  "loid",
  "edgebucket",
  "oauth_token",
  "sc_anonymous_id",
  "moe_uuid",
  "datadome",
  "skylab_next_access_token_v4",
  "skylab_next_refresh_token_v4",
]);

const TRACKED_DOMAIN_SUFFIXES = [
  ".youtube.com",
  ".instagram.com",
  ".tiktok.com",
  ".x.com",
  ".twitter.com",
  ".reddit.com",
  ".twitch.tv",
  ".vimeo.com",
  ".bilibili.com",
  ".pinterest.com",
  ".hotmart.com",
  ".udemy.com",
  ".rocketseat.com.br",
  ".bsky.app",
  ".bsky.social",
  ".telegram.org",
  ".soundcloud.com",
];

function platformForDomain(domain) {
  const d = (domain || "").toLowerCase();
  if (d.endsWith(".youtube.com") || d === "youtube.com")
    return "youtube";
  if (d.endsWith(".instagram.com") || d.endsWith(".cdninstagram.com")) return "instagram";
  if (d.endsWith(".tiktok.com")) return "tiktok";
  if (d.endsWith(".x.com") || d.endsWith(".twitter.com")) return "twitter";
  if (d.endsWith(".reddit.com")) return "reddit";
  if (d.endsWith(".twitch.tv")) return "twitch";
  if (d.endsWith(".vimeo.com")) return "vimeo";
  if (d.endsWith(".bilibili.com")) return "bilibili";
  if (d.endsWith(".pinterest.com")) return "pinterest";
  if (d.endsWith(".hotmart.com")) return "hotmart";
  if (d.endsWith(".udemy.com")) return "udemy";
  if (d.endsWith(".rocketseat.com.br") || d === "rocketseat.com.br") return "rocketseat";
  if (d.endsWith(".bsky.app") || d.endsWith(".bsky.social")) return "bluesky";
  if (d.endsWith(".telegram.org")) return "telegram";
  if (d.endsWith(".soundcloud.com") || d === "soundcloud.com") return "soundcloud";
  return null;
}

function shouldTrackCookieDomain(domain) {
  if (!domain) return false;
  const d = domain.toLowerCase();
  for (const suffix of TRACKED_DOMAIN_SUFFIXES) {
    if (d === suffix.slice(1) || d.endsWith(suffix)) return true;
  }
  return false;
}

function debounceCookieCapture(platform) {
  if (cookieDebounceTimers.has(platform)) {
    clearTimeout(cookieDebounceTimers.get(platform));
  }
  const timer = setTimeout(() => {
    cookieDebounceTimers.delete(platform);
    void capturePlatformCookies(platform);
  }, COOKIE_AUTO_CAPTURE_DEBOUNCE_MS);
  cookieDebounceTimers.set(platform, timer);
}

async function capturePlatformCookies(platform, force = false) {
  if (!(await loadAutoCaptureCookies())) {
    console.debug("[LibreGet] cookie auto-capture disabled", platform);
    return { ok: false, reason: "disabled" };
  }
  const lastSent = await getCookieLastSentAt(platform);
  if (!force && Date.now() - lastSent < COOKIE_AUTO_CAPTURE_MIN_INTERVAL_MS) {
    console.debug("[LibreGet] cookie capture throttled", platform);
    return { ok: false, reason: "throttled" };
  }
  await setCookieLastSentAt(platform, Date.now());

  let cookies = null;
  try {
    cookies = await extractCookiesForPlatform(platform);
  } catch (e) {
    console.warn("[LibreGet] cookie extract failed", platform, e);
    return { ok: false, reason: "extract_failed", error: e.message };
  }
  if (!cookies || cookies.length === 0) {
    console.debug("[LibreGet] no cookies for platform", platform);
    return { ok: false, reason: "no_cookies" };
  }

  const response = await sendCookiesViaBridge(cookies);
  if (response.ok) {
    console.info("[LibreGet] cookies exported", platform, cookies.length, response);
    return { ok: true, count: cookies.length, response };
  }
  console.warn("[LibreGet] cookie export failed", platform, response.reason ?? response.message);
  return { ok: false, reason: response.reason ?? "bridge_failed", response };
}

if (chrome.cookies?.onChanged) {
  chrome.cookies.onChanged.addListener((change) => {
    const cookie = change.cookie;
    if (!cookie) return;
    if (!TRACKED_COOKIE_NAMES.has(cookie.name)) return;
    if (!shouldTrackCookieDomain(cookie.domain)) return;
    const platform = platformForDomain(cookie.domain);
    if (!platform) return;
    debounceCookieCapture(platform);
  });
}
