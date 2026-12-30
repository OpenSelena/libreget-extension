export const OPEN_APP_STORAGE_KEY = "libreget_open_app_on_download";

let openApp = true;

export async function loadOpenAppState() {
  const result = await chrome.storage.local.get(OPEN_APP_STORAGE_KEY);
  openApp = result[OPEN_APP_STORAGE_KEY] !== false;
  return openApp;
}

export function isOpenAppEnabled() {
  return openApp;
}

export function syncOpenAppState(value) {
  openApp = value !== false;
  return openApp;
}

export async function setOpenAppEnabled(value) {
  openApp = value;
  await chrome.storage.local.set({ [OPEN_APP_STORAGE_KEY]: value });
}
