import test from "node:test";
import assert from "node:assert/strict";

async function loadBridge() {
  const windowListeners = new Map();
  const runtimeListeners = [];
  const sent = [];

  const win = {
    addEventListener(type, fn) {
      windowListeners.set(type, fn);
    },
  };
  globalThis.window = win;
  globalThis.location = { origin: "https://video.example.com", href: "https://video.example.com/watch?v=1" };
  globalThis.chrome = {
    runtime: {
      sendMessage: (msg) => {
        sent.push(msg);
        return Promise.resolve();
      },
      onMessage: {
        addListener(fn) {
          runtimeListeners.push(fn);
        },
      },
    },
  };

  const modUrl = new URL("../src/deep-search-bridge.js", import.meta.url);
  modUrl.searchParams.set("_t", String(Math.random()));
  await import(modUrl.href);

  const onWindowMessage = windowListeners.get("message");
  const onRuntimeMessage = runtimeListeners[0];
  return {
    win,
    sent,
    post(data, origin = "https://video.example.com", source = win) {
      onWindowMessage({ source, origin, data });
    },
    getManifest(url) {
      let answer;
      onRuntimeMessage({ type: "getManifestText", url }, {}, (res) => {
        answer = res;
      });
      return answer?.text ?? null;
    },
  };
}

test("deep-search-bridge enforces byte cap, scheme check, and uses location.href", async () => {
  const previous = { window: globalThis.window, location: globalThis.location, chrome: globalThis.chrome };
  try {
    const bridge = await loadBridge();

    bridge.post({
      source: "libreget-deep-search",
      kind: "manifest",
      url: "javascript:alert(1)",
      format: "hls",
      text: "#EXTM3U",
      pageUrl: "https://evil.example/",
    });
    assert.equal(bridge.sent.length, 0);

    const oversized = "#EXTM3U\n" + "a".repeat(1_500_001);
    bridge.post({
      source: "libreget-deep-search",
      kind: "manifest",
      url: "https://deep-search.libreget.invalid/video.example.com/1.m3u8",
      format: "hls",
      text: oversized,
      pageUrl: "https://spoofed.example/",
    });
    assert.equal(bridge.sent.length, 0);
    assert.equal(bridge.getManifest("https://deep-search.libreget.invalid/video.example.com/1.m3u8"), null);

    bridge.post({
      source: "libreget-deep-search",
      kind: "manifest",
      url: "https://cdn.example.com/master.m3u8",
      format: "hls",
      text: "#EXTM3U\n#EXTINF:4,\nseg.ts",
      pageUrl: "https://spoofed.example/",
    });
    assert.equal(bridge.sent.length, 1);
    assert.equal(bridge.sent[0].pageUrl, "https://video.example.com/watch?v=1");
    assert.equal(bridge.sent[0].hasManifest, true);
    assert.equal(bridge.getManifest("https://cdn.example.com/master.m3u8"), "#EXTM3U\n#EXTINF:4,\nseg.ts");
  } finally {
    globalThis.window = previous.window;
    globalThis.location = previous.location;
    globalThis.chrome = previous.chrome;
  }
});

test("deep-search-bridge evicts oldest manifests when total byte budget is exceeded", async () => {
  const previous = { window: globalThis.window, location: globalThis.location, chrome: globalThis.chrome };
  try {
    const bridge = await loadBridge();
    const chunk = "#EXTM3U\n" + "x".repeat(1_200_000);
    for (let i = 0; i < 8; i++) {
      bridge.post({
        source: "libreget-deep-search",
        kind: "manifest",
        url: `https://cdn.example.com/m${i}.m3u8`,
        format: "hls",
        text: chunk,
      });
    }
    assert.equal(bridge.getManifest("https://cdn.example.com/m0.m3u8"), null);
    assert.equal(bridge.getManifest("https://cdn.example.com/m7.m3u8"), chunk);
  } finally {
    globalThis.window = previous.window;
    globalThis.location = previous.location;
    globalThis.chrome = previous.chrome;
  }
});
