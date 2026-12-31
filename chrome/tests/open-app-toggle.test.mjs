import test from "node:test";
import assert from "node:assert/strict";

function makeChromeStub(storage = {}) {
  const backing = { ...storage };
  return {
    storage: {
      local: {
        get: async (key) => {
          if (typeof key === "string") {
            return key in backing ? { [key]: backing[key] } : {};
          }
          return { ...backing };
        },
        set: async (obj) => {
          Object.assign(backing, obj);
        },
      },
    },
    __backing: backing,
  };
}

async function loadModuleFresh() {
  const url = new URL("../src/open-app-toggle.js", import.meta.url);
  url.searchParams.set("_t", String(Math.random()));
  return await import(url.href);
}

test("loadOpenAppState defaults to true when unset", async () => {
  globalThis.chrome = makeChromeStub();
  const mod = await loadModuleFresh();

  assert.equal(await mod.loadOpenAppState(), true);
  assert.equal(mod.isOpenAppEnabled(), true);
});

test("loadOpenAppState restores false from storage", async () => {
  globalThis.chrome = makeChromeStub({ libreget_open_app_on_download: false });
  const mod = await loadModuleFresh();

  assert.equal(mod.isOpenAppEnabled(), true);
  assert.equal(await mod.loadOpenAppState(), false);
  assert.equal(mod.isOpenAppEnabled(), false);
});

test("setOpenAppEnabled and syncOpenAppState update cached state", async () => {
  globalThis.chrome = makeChromeStub();
  const mod = await loadModuleFresh();

  await mod.setOpenAppEnabled(false);
  assert.equal(globalThis.chrome.__backing[mod.OPEN_APP_STORAGE_KEY], false);
  assert.equal(mod.isOpenAppEnabled(), false);

  assert.equal(mod.syncOpenAppState(true), true);
  assert.equal(mod.isOpenAppEnabled(), true);
  assert.equal(mod.syncOpenAppState(false), false);
  assert.equal(mod.isOpenAppEnabled(), false);
  assert.equal(mod.syncOpenAppState(undefined), true);
});

test("loadOpenAppState hydrates once and tracks storage changes", async () => {
  const backing = { libreget_open_app_on_download: false };
  globalThis.chrome = makeChromeStub(backing);
  const mod = await loadModuleFresh();
  assert.equal(await mod.loadOpenAppState(), false);
  assert.equal(mod.syncOpenAppState(true), true);
  assert.equal(mod.isOpenAppEnabled(), true);
  assert.equal(mod.syncOpenAppState(false), false);
  assert.equal(mod.isOpenAppEnabled(), false);
});
