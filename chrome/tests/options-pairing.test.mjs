import test from "node:test";
import assert from "node:assert/strict";

import {
  DISCOVERY_HIDE_MS,
  describePairFailure,
  describePairingState,
  resolveTestResultStatus,
} from "../pages/options.js";

test("the connection line hides itself after two seconds", () => {
  assert.equal(DISCOVERY_HIDE_MS, 2000);
});

test("testing the saved endpoint leaves the status line empty", () => {
  for (const result of [{ ok: true, version: "1.0.2" }, { ok: false }]) {
    assert.deepEqual(resolveTestResultStatus(true, result, "http://127.0.0.1:47720"), {
      message: "",
      kind: undefined,
    });
  }
});

test("testing an unsaved endpoint reports on the status line", () => {
  const endpoint = "http://127.0.0.1:47721";
  assert.deepEqual(resolveTestResultStatus(false, { ok: true, version: "1.0.2" }, endpoint), {
    message: "Connected to LibreGet v1.0.2",
    kind: "ok",
  });
  assert.deepEqual(resolveTestResultStatus(false, { ok: true, version: null }, endpoint), {
    message: "Connected to LibreGet",
    kind: "ok",
  });
  assert.deepEqual(resolveTestResultStatus(false, { ok: false }, endpoint), {
    message: `Unreachable: ${endpoint}`,
    kind: "error",
  });
});

test("a failed Pair now with a saved token is not an error and does not poll", () => {
  const result = describePairFailure(true);
  assert.equal(result.kind, undefined);
  assert.equal(result.retry, false);
  assert.match(result.message, /Already paired/);
  assert.match(result.message, /Re-pair/);
});

test("a failed Pair now without a token stays an error and keeps retrying", () => {
  const result = describePairFailure(false);
  assert.equal(result.kind, "error");
  assert.equal(result.retry, true);
  assert.match(result.message, /^No open pairing window found/);
});

test("Pair now is the primary action only while unpaired", () => {
  assert.deepEqual(describePairingState(false), {
    state: "unpaired",
    pairLabel: "Pair now",
    pairClass: "button primary",
  });
  assert.deepEqual(describePairingState(true), {
    state: "paired",
    pairLabel: "Re-pair",
    pairClass: "button",
  });
});
