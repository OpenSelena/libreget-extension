// Portions adapted from cat-catch (catch-script/search.js)
// Copyright (c) xifangczy — https://github.com/xifangczy/cat-catch
// Licensed under GPL-3.0, same as this project.
//
// Isolated-world half of deep search. It is the only side that can talk to
// `chrome.*`, so it takes the manifests the MAIN world posts, keeps their text
// in this frame's memory, and tells the background that a playlist exists.
//
// The text itself never goes over the extension message channel: a playlist can
// be hundreds of kilobytes and the background has no use for it until the user
// actually asks to download. It is fetched back on demand with
// `getManifestText`.
(function libregetDeepSearchBridge() {
  "use strict";

  const MESSAGE_SOURCE = "libreget-deep-search";
  const MESSAGE_KIND = "manifest";
  const MAX_MANIFESTS = 64;
  // Keeps every manifest under desktop v1.0.1's 2 MiB JSON body limit after escaping.
  const MAX_MANIFEST_BYTES = 1_500_000;
  const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
  const encoder = typeof TextEncoder === "function" ? new TextEncoder() : null;

  if (typeof chrome === "undefined" || !chrome.runtime) return;

  // Insertion-ordered, so the first key is always the oldest entry.
  const manifests = new Map();
  let totalBytes = 0;

  function byteLength(text) {
    return encoder ? encoder.encode(text).byteLength : text.length * 2;
  }

  function isAllowedManifestUrl(raw) {
    if (typeof raw !== "string" || raw === "") return false;
    try {
      const parsed = new URL(raw);
      return parsed.protocol === "http:" || parsed.protocol === "https:";
    } catch {
      return false;
    }
  }

  function deleteManifest(url) {
    const existing = manifests.get(url);
    if (typeof existing === "string") {
      totalBytes -= byteLength(existing);
      manifests.delete(url);
    }
  }

  function rememberManifest(url, text) {
    if (!isAllowedManifestUrl(url)) return false;
    if (typeof text !== "string" || text === "") return false;
    const size = byteLength(text);
    if (size > MAX_MANIFEST_BYTES) return false;
    // Re-inserting moves the entry to the end, keeping it away from eviction.
    if (manifests.has(url)) deleteManifest(url);
    manifests.set(url, text);
    totalBytes += size;
    while (manifests.size > MAX_MANIFESTS || totalBytes > MAX_TOTAL_BYTES) {
      const oldest = manifests.keys().next().value;
      deleteManifest(oldest);
    }
    return true;
  }

  function getManifestText(url) {
    if (!isAllowedManifestUrl(url)) return null;
    const text = manifests.get(url);
    return typeof text === "string" ? text : null;
  }

  function notifyBackground(payload) {
    try {
      const sent = chrome.runtime.sendMessage(payload);
      if (sent && typeof sent.catch === "function") sent.catch(() => {});
    } catch {
      // The service worker may be gone or the context invalidated; a lost
      // notification is never worth throwing inside a page.
    }
  }

  function onWindowMessage(event) {
    // Only messages this window posted to itself, from this exact origin, are
    // ours. Anything from a frame, an opener or a cross-origin sender is data
    // we did not produce and is dropped before it is looked at.
    if (event.source !== window) return;
    if (event.origin !== location.origin) return;
    const data = event.data;
    if (!data || typeof data !== "object") return;
    if (data.source !== MESSAGE_SOURCE) return;
    if (data.kind !== MESSAGE_KIND) return;

    const url = typeof data.url === "string" ? data.url : "";
    if (!isAllowedManifestUrl(url)) return;
    const text = typeof data.text === "string" && data.text !== "" ? data.text : null;
    const stored = text ? rememberManifest(url, text) : false;
    if (!stored && url.startsWith("https://deep-search.libreget.invalid/")) return;

    notifyBackground({
      type: "deep-search-media",
      url,
      format: data.format === "dash" ? "dash" : "hls",
      hasManifest: stored,
      textLength: stored && text ? text.length : 0,
      pageUrl: location.href,
    });
  }

  try {
    window.addEventListener("message", onWindowMessage);
  } catch {
    // ignore
  }

  try {
    chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
      if (!message || message.type !== "getManifestText") return undefined;
      try {
        sendResponse({ text: getManifestText(message.url) });
      } catch {
        // ignore
      }
      // The answer comes straight out of memory, but `true` keeps the channel
      // valid for callers that expect an asynchronous reply.
      return true;
    });
  } catch {
    // ignore
  }
})();
