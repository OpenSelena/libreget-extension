// Toggles YouTube "Force H.264" by registering or unregistering the MAIN-world
// content script. Persisted in chrome.storage.local across browser restarts.
const STORAGE_KEY = "libreget_h264_enabled";
const STORAGE_60 = "libreget_h264_block60";
const SCRIPT_ID = "libreget-h264ify";
const PROBE_SCRIPT_ID = "libreget-h264ify-probe";
const MATCHES = ["*://*.youtube.com/*", "*://*.youtube-nocookie.com/*"];
const PROBE_MATCHES = ["http://127.0.0.1/__libreget_h264_probe__/*"];

let enabled = false;
let block60 = false;
let mainWorldSupported = null;
let mainWorldProbePromise = null;

export async function isH264Supported() {
  if (mainWorldSupported !== null) return mainWorldSupported;
  if (mainWorldProbePromise) return mainWorldProbePromise;
  if (
    typeof chrome === "undefined" ||
    !chrome.scripting ||
    typeof chrome.scripting.registerContentScripts !== "function" ||
    typeof chrome.scripting.unregisterContentScripts !== "function"
  ) {
    mainWorldSupported = false;
    return false;
  }
  mainWorldProbePromise = (async () => {
    try {
      await chrome.scripting.unregisterContentScripts({ ids: [PROBE_SCRIPT_ID] });
    } catch {}
    try {
      await chrome.scripting.registerContentScripts([
        {
          id: PROBE_SCRIPT_ID,
          js: ["src/h264ify.js"],
          matches: PROBE_MATCHES.slice(),
          runAt: "document_start",
          world: "MAIN",
          persistAcrossSessions: false,
        },
      ]);
      mainWorldSupported = true;
    } catch {
      mainWorldSupported = false;
    }
    try {
      await chrome.scripting.unregisterContentScripts({ ids: [PROBE_SCRIPT_ID] });
    } catch {}
    mainWorldProbePromise = null;
    return mainWorldSupported;
  })();
  return mainWorldProbePromise;
}

export async function loadH264State() {
  const r = await chrome.storage.local.get([STORAGE_KEY, STORAGE_60]);
  const storedEnabled = r[STORAGE_KEY] === true;
  block60 = r[STORAGE_60] === true;
  const supported = await isH264Supported();
  // Never wipe the stored toggle if the probe failed transiently.
  enabled = supported && storedEnabled;
  if (supported) {
    await reconcile();
  }
  return { enabled, block60, supported };
}

export function isH264Enabled() {
  return enabled;
}

export function isBlock60() {
  return block60;
}

async function registered() {
  try {
    const list = await chrome.scripting.getRegisteredContentScripts({ ids: [SCRIPT_ID] });
    return list.length > 0;
  } catch {
    return false;
  }
}

async function reconcile() {
  if (!chrome.scripting?.registerContentScripts) return false;
  const has = await registered();
  try {
    if (enabled && !has) {
      await chrome.scripting.registerContentScripts([
        { id: SCRIPT_ID, js: [block60 ? "src/h264ify-60.js" : "src/h264ify.js"], matches: MATCHES, runAt: "document_start", world: "MAIN", persistAcrossSessions: true },
      ]);
    } else if (enabled && has) {
      await chrome.scripting.updateContentScripts([{ id: SCRIPT_ID, js: [block60 ? "src/h264ify-60.js" : "src/h264ify.js"] }]);
    } else if (!enabled && has) {
      await chrome.scripting.unregisterContentScripts({ ids: [SCRIPT_ID] });
    }
    return true;
  } catch (e) {
    console.warn("[LibreGet] h264ify:", e);
    return false;
  }
}

export async function setH264(value, block60Value) {
  if (typeof block60Value === "boolean") block60 = block60Value;
  const want = Boolean(value);
  if (want && !(await isH264Supported())) {
    enabled = false;
    await chrome.storage.local.set({ [STORAGE_KEY]: false, [STORAGE_60]: block60 });
    return { enabled: false, block60, supported: false, reason: "unsupported" };
  }
  enabled = want;
  const ok = await reconcile();
  if (!ok && enabled) {
    enabled = false;
  }
  await chrome.storage.local.set({ [STORAGE_KEY]: enabled, [STORAGE_60]: block60 });
  return { enabled, block60, supported: mainWorldSupported !== false };
}
