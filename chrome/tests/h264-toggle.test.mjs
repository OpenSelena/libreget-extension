import test from "node:test";
import assert from "node:assert/strict";

async function loadFresh() {
  const url = new URL("../src/h264-toggle.js", import.meta.url);
  url.searchParams.set("_t", String(Math.random()));
  return await import(url.href);
}

test("concurrent isH264Supported probes share one registration and never wipe saved state", async () => {
  const previous = globalThis.chrome;
  const activeIds = new Set();
  const storage = { libreget_h264_enabled: true, libreget_h264_block60: false };
  let registerCalls = 0;

  globalThis.chrome = {
    storage: {
      local: {
        get: async () => ({ ...storage }),
        set: async (patch) => Object.assign(storage, patch),
      },
    },
    scripting: {
      getRegisteredContentScripts: async ({ ids } = {}) =>
        (ids || []).filter((id) => activeIds.has(id)).map((id) => ({ id })),
      registerContentScripts: async (scripts) => {
        registerCalls += 1;
        await new Promise((r) => setTimeout(r, 10));
        for (const s of scripts) {
          if (activeIds.has(s.id)) throw new Error(`duplicate id: ${s.id}`);
          activeIds.add(s.id);
        }
      },
      updateContentScripts: async () => {},
      unregisterContentScripts: async ({ ids } = {}) => {
        for (const id of ids || []) activeIds.delete(id);
      },
    },
  };

  try {
    const mod = await loadFresh();
    const [boot, probe] = await Promise.all([mod.loadH264State(), mod.isH264Supported()]);
    assert.equal(boot.supported, true);
    assert.equal(boot.enabled, true);
    assert.equal(probe, true);
    assert.equal(storage.libreget_h264_enabled, true);
    assert.equal(registerCalls, 2); // 1 probe + 1 actual script registration
  } finally {
    if (previous === undefined) delete globalThis.chrome;
    else globalThis.chrome = previous;
  }
});

test("loadH264State leaves stored preference untouched when probe fails", async () => {
  const previous = globalThis.chrome;
  const storage = { libreget_h264_enabled: true, libreget_h264_block60: false };

  globalThis.chrome = {
    storage: {
      local: {
        get: async () => ({ ...storage }),
        set: async (patch) => Object.assign(storage, patch),
      },
    },
    scripting: {
      registerContentScripts: async () => { throw new Error("transient error"); },
      unregisterContentScripts: async () => {},
    },
  };

  try {
    const mod = await loadFresh();
    const state = await mod.loadH264State();
    assert.equal(state.supported, false);
    assert.equal(state.enabled, false);
    assert.equal(storage.libreget_h264_enabled, true);
  } finally {
    if (previous === undefined) delete globalThis.chrome;
    else globalThis.chrome = previous;
  }
});
