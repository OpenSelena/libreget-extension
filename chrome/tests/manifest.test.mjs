import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const manifestUrl = new URL("../manifest.json", import.meta.url);

async function readManifest() {
  return JSON.parse(await readFile(manifestUrl, "utf8"));
}

test("declares popup as default action", async () => {
  const manifest = await readManifest();

  assert.equal(manifest.action.default_popup, "popup/popup.html");
});

test("declares the 48px toolbar icon for the inactive action state", async () => {
  const manifest = await readManifest();

  assert.equal(manifest.action.default_icon["48"], "icons/inactive-48.png");
});

test("declares cookies permission for cookie forwarding", async () => {
  const manifest = await readManifest();

  assert.ok(manifest.permissions.includes("cookies"));
});

test("declares webRequest permission for media sniffing", async () => {
  const manifest = await readManifest();

  assert.ok(manifest.permissions.includes("webRequest"));
});

test("declares storage permission for sniffer toggle", async () => {
  const manifest = await readManifest();

  assert.ok(manifest.permissions.includes("storage"));
});

test("declares platform-scoped host_permissions instead of a wildcard", async () => {
  const manifest = await readManifest();

  assert.ok(Array.isArray(manifest.host_permissions), "host_permissions must be an array");
  assert.ok(
    !manifest.host_permissions.includes("*://*/*"),
    "host_permissions must not ship a wildcard by default",
  );

  const requiredPatterns = [
    "*://*.hotmart.com/*",
    "*://*.youtube.com/*",
    "*://youtu.be/*",
    "*://*.instagram.com/*",
    "*://*.tiktok.com/*",
    "*://*.twitter.com/*",
    "*://*.x.com/*",
    "*://*.twimg.com/*",
    "*://*.reddit.com/*",
    "*://*.twitch.tv/*",
    "*://*.pinterest.com/*",
    "*://*.pinimg.com/*",
    "*://bsky.app/*",
    "*://t.me/*",
    "*://*.vimeo.com/*",
    "*://*.udemy.com/*",
    "*://*.bilibili.com/*",
  ];
  for (const pattern of requiredPatterns) {
    assert.ok(
      manifest.host_permissions.includes(pattern),
      `host_permissions missing required pattern ${pattern}`,
    );
  }
});

test("declares wildcard host access in optional_host_permissions for media sniffer", async () => {
  const manifest = await readManifest();

  assert.ok(
    Array.isArray(manifest.optional_host_permissions),
    "optional_host_permissions must be an array",
  );
  assert.ok(manifest.optional_host_permissions.includes("*://*/*"));
});

test("declares the send-to-libreget command with Alt+O default shortcut", async () => {
  const manifest = await readManifest();

  assert.ok(manifest.commands, "manifest.commands block missing");
  const command = manifest.commands["send-to-libreget"];
  assert.ok(command, "send-to-libreget command missing");
  assert.equal(command.suggested_key?.default, "Alt+O");
  assert.ok(typeof command.description === "string" && command.description.length > 0);
});

test("declares host permission for Rocketseat so its cookies can be captured", async () => {
  const manifest = await readManifest();
  assert.ok(manifest.host_permissions.includes("*://*.rocketseat.com.br/*"));
});

test("does not declare management permission anywhere", async () => {
  const manifest = await readManifest();

  assert.ok(
    !manifest.permissions.includes("management"),
    "management must not be a required permission",
  );
  assert.ok(
    !(manifest.optional_permissions ?? []).includes("management"),
    "management must not be requested after removing ext-backup",
  );
});

test("does not add declarativeNetRequest or a wildcard host permission", async () => {
  const manifest = await readManifest();

  const required = [...manifest.permissions, ...(manifest.optional_permissions ?? [])];
  assert.ok(!required.some((p) => p.startsWith("declarativeNetRequest")));
  assert.ok(!manifest.host_permissions.includes("<all_urls>"));
});

test("declares scripting permission so deep search can register content scripts", async () => {
  const manifest = await readManifest();

  assert.ok(manifest.permissions.includes("scripting"));
});

test("the firefox manifest keeps the permissions deep search depends on", async () => {
  const firefox = JSON.parse(
    await readFile(new URL("../../firefox/manifest.json", import.meta.url), "utf8")
  );

  assert.ok(firefox.permissions.includes("scripting"));
  assert.ok(firefox.permissions.includes("menus"));
  assert.ok(!firefox.permissions.includes("contextMenus"));
  assert.ok(firefox.optional_host_permissions.includes("*://*/*"));
  assert.ok(firefox.host_permissions.includes("*://*.twimg.com/*"));
  assert.ok(firefox.host_permissions.includes("*://*.pinimg.com/*"));
  assert.ok(!firefox.host_permissions.includes("*://*.ytimg.com/*"));
  // background.scripts type: "module" requires 112+; optional_host_permissions
  // and MAIN-world content scripts require Firefox 128+.
  assert.equal(firefox.browser_specific_settings.gecko.strict_min_version, "128.0");
});

test("neither manifest declares unused ytimg host permission", async () => {
  const chrome = await readManifest();
  assert.ok(!chrome.host_permissions.includes("*://*.ytimg.com/*"));
});
