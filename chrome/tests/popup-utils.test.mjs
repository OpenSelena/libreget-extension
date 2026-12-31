import test from "node:test";
import assert from "node:assert/strict";

import {
  describeSendError,
  determineState,
  escapeHtml,
  setPendingWildcardEnable,
} from "../popup/popup.js";

const page = (extra) => ({
  tabUrl: "https://example.com/watch",
  snifferEnabled: true,
  media: [],
  ...extra,
});

test("escapeHtml escapes every character that can leave text or an attribute", () => {
  assert.equal(escapeHtml("&"), "&amp;");
  assert.equal(escapeHtml("<"), "&lt;");
  assert.equal(escapeHtml(">"), "&gt;");
  assert.equal(escapeHtml('"'), "&quot;");
  assert.equal(escapeHtml("'"), "&#39;");
  assert.equal(escapeHtml(`<a href="x" title='y'>&</a>`), "&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;");
});

test("escapeHtml renders missing values as nothing", () => {
  assert.equal(escapeHtml(null), "");
  assert.equal(escapeHtml(undefined), "");
  assert.equal(escapeHtml(0), "0");
});

test("determineState is loading until the background answers", () => {
  assert.equal(determineState(null), "loading");
});

test("determineState puts internal pages ahead of anything captured", () => {
  const data = page({
    tabUrl: "chrome://extensions",
    pageDetected: { platform: "youtube" },
    media: [{}],
  });
  assert.equal(determineState(data), "internal_page");
});

test("determineState prefers a known platform over sniffed media", () => {
  const data = page({ pageDetected: { platform: "youtube" }, media: [{}] });
  assert.equal(determineState(data), "known_platform");
});

test("determineState shows detected media even with the sniffer off", () => {
  assert.equal(determineState(page({ media: [{}], snifferEnabled: false })), "media_detected");
});

test("determineState tells a paused sniffer from a listening one", () => {
  assert.equal(determineState(page({ snifferEnabled: false })), "sniffer_off");
  assert.equal(determineState(page()), "listening");
});

test("describeSendError picks a localized message for each failure", (t) => {
  globalThis.chrome = { i18n: { getMessage: (key) => key } };
  t.after(() => delete globalThis.chrome);

  assert.equal(describeSendError("manifest_gone"), "popup_manifest_gone");
  assert.equal(describeSendError("unauthorized"), "popup_err_unauthorized");
  assert.equal(describeSendError("timeout"), "popup_err_timeout");
  assert.equal(describeSendError("http-error"), "popup_err_rejected");
  assert.equal(describeSendError("http-error", "Queue is full"), "Queue is full");
  assert.equal(describeSendError("fetch-failed"), "popup_not_running");
});

test("setPendingWildcardEnable records and clears the toggle awaiting permission", (t) => {
  const calls = [];
  globalThis.chrome = {
    storage: {
      session: {
        set: async (items) => { calls.push(["set", items]); },
        remove: async (key) => { calls.push(["remove", key]); },
      },
    },
  };
  t.after(() => delete globalThis.chrome);

  setPendingWildcardEnable("sniffer");
  setPendingWildcardEnable("deep_search");
  setPendingWildcardEnable(null);

  assert.deepEqual(calls, [
    ["set", { pending_wildcard_enable: "sniffer" }],
    ["set", { pending_wildcard_enable: "deep_search" }],
    ["remove", "pending_wildcard_enable"],
  ]);
});
