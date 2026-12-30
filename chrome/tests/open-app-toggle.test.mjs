import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";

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

test("background.js hydrates openApp on wake, click, command, and storage change", () => {
  const bg = fs.readFileSync(new URL("../src/background.js", import.meta.url), "utf8");

  assert.match(bg, /changes\?\.\[OPEN_APP_STORAGE_KEY\]/);
  assert.match(bg, /syncOpenAppState\(changes\[OPEN_APP_STORAGE_KEY\]\.newValue\)/);
  assert.match(bg, /\nloadOpenAppState\(\)\.catch\(\(\) => \{\}\);/);
  const awaits = bg.match(/await loadOpenAppState\(\)/g) ?? [];
  assert.equal(awaits.length, 2);
  assert.doesNotMatch(bg, /openApp:\s*isOpenAppEnabled\(\)/);
});
