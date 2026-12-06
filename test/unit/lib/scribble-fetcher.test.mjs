import assert from "node:assert/strict";
import test from "node:test";
import { ChallengeBlockedError, ScribbleFetcher } from "../../../extension/lib/scribblehub.js";

function replaceGlobal(name, value) {
  const previous = globalThis[name];
  globalThis[name] = value;
  return () => {
    if (previous === undefined) delete globalThis[name];
    else globalThis[name] = previous;
  };
}

test("fetchDocument syncs browser state, sets the referer, and requests a sanitized document", async () => {
  const messages = [];
  const restoreChrome = replaceGlobal("chrome", {
    runtime: { sendMessage: async (message) => { messages.push(message); } },
  });
  const restoreParser = replaceGlobal("DOMParser", class {
    parseFromString(html, type) {
      return {
        html,
        type,
        querySelector(selector) {
          if (selector.includes("#chp_raw")) return {};
          return null;
        },
      };
    }
  });
  const restoreFetch = replaceGlobal("fetch", async () => ({
    ok: true,
    status: 200,
    text: async () => "<div onclick=run()>chapter</div>",
  }));
  try {
    const doc = await new ScribbleFetcher({ delayMs: 1500 }).fetchDocument(
      "https://www.scribblehub.com/read/story/chapter/1/",
      { referer: "https://www.scribblehub.com/read/story/" },
    );
    assert.equal(doc.type, "text/html");
    assert.equal(doc.html, "<div>chapter</div>");
    assert.deepEqual(messages, [
      { type: "FETCHER_SYNC_COOKIES" },
      { type: "FETCHER_SET_HEADERS", refererUrl: "https://www.scribblehub.com/read/story/" },
    ]);
  } finally {
    restoreChrome();
    restoreParser();
    restoreFetch();
  }
});

test("fetchDocument surfaces security challenges and HTTP failures", async () => {
  const restoreChrome = replaceGlobal("chrome", { runtime: { sendMessage: async () => undefined } });
  const restoreParser = replaceGlobal("DOMParser", class {
    parseFromString() {
      return {
        querySelector(selector) {
          if (selector === "title") return { textContent: "Just a moment" };
          return null;
        },
      };
    }
  });
  const restoreFetch = replaceGlobal("fetch", async (_url, options) => ({
    ok: false,
    status: 403,
    text: async () => "challenge",
    options,
  }));
  try {
    await assert.rejects(
      new ScribbleFetcher().fetchDocument("https://www.scribblehub.com/chapter/1"),
      (error) => error instanceof ChallengeBlockedError && error.status === 403,
    );

    globalThis.DOMParser = class {
      parseFromString() {
        return { querySelector: (selector) => selector.includes("#chp_raw") ? {} : null };
      }
    };
    globalThis.fetch = async () => ({
      ok: false, status: 500, text: async () => "<div id='chp_raw'>story</div>",
    });
    await assert.rejects(
      new ScribbleFetcher().fetchDocument("https://www.scribblehub.com/chapter/1"),
      /HTTP 500 fetching/,
    );
  } finally {
    restoreChrome();
    restoreParser();
    restoreFetch();
  }
});

test("polite waits report countdowns, finish at zero, and reject an already aborted wait", async () => {
  const originalRandom = Math.random;
  Math.random = () => 0;
  try {
    const ticks = [];
    const fetcher = new ScribbleFetcher({ delayMs: 1500, onWaitTick: (ms) => ticks.push(ms) });
    fetcher.lastNetworkFetchAt = Date.now() - 1480;
    await fetcher.waitForPoliteSlot(new AbortController().signal);
    assert.ok(ticks.length >= 2);
    assert.equal(ticks.at(-1), 0);

    const controller = new AbortController();
    controller.abort();
    fetcher.delayMs = 5000;
    fetcher.lastNetworkFetchAt = Date.now();
    await assert.rejects(fetcher.waitForPoliteSlot(controller.signal), { name: "AbortError" });
  } finally {
    Math.random = originalRandom;
  }
});

test("fetcher navigation headers surface failures while optional cookie sync stays non-fatal", async () => {
  const messages = [];
  const restoreChrome = replaceGlobal("chrome", {
    runtime: { sendMessage: async (message) => {
      messages.push(message);
      if (message.type !== "FETCHER_SYNC_COOKIES") return { error: "header API unavailable" };
      throw new Error("cookies API unavailable");
    } },
  });
  try {
    const fetcher = new ScribbleFetcher();
    await assert.rejects(fetcher.setNavigationHeaders("/chapter"), /header API unavailable/);
    await assert.rejects(fetcher.clearNavigationHeaders(), /header API unavailable/);
    await fetcher.syncPartitionedCookies();
    assert.deepEqual(messages.map(({ type }) => type), [
      "FETCHER_SET_HEADERS", "FETCHER_CLEAR_HEADERS", "FETCHER_SYNC_COOKIES",
    ]);
  } finally {
    restoreChrome();
  }
});

test("fetchBinary sends the referer and returns content type and bytes", async () => {
  const messages = [];
  const restoreChrome = replaceGlobal("chrome", {
    runtime: { sendMessage: async (message) => { messages.push(message); } },
  });
  const restoreFetch = replaceGlobal("fetch", async (_url, options) => {
    assert.equal(options.credentials, "include");
    return {
      ok: true,
      headers: { get: () => "image/webp; charset=binary" },
      arrayBuffer: async () => new Uint8Array([4, 5]).buffer,
    };
  });
  try {
    const result = await new ScribbleFetcher().fetchBinary("https://cdn.example/cover.webp", {
      referer: "https://www.scribblehub.com/series/1/story/",
    });
    assert.equal(result.contentType, "image/webp");
    assert.deepEqual([...result.bytes], [4, 5]);
    assert.equal(messages[0].refererUrl, "https://www.scribblehub.com/series/1/story/");
    globalThis.fetch = async () => ({
      ok: true, headers: { get: () => null }, arrayBuffer: async () => new ArrayBuffer(0),
    });
    const defaultType = await new ScribbleFetcher().fetchBinary("https://cdn.example/unknown");
    assert.equal(defaultType.contentType, "image/jpeg");
    globalThis.fetch = async () => ({ ok: false, status: 404 });
    await assert.rejects(new ScribbleFetcher().fetchBinary("https://cdn.example/missing"), /HTTP 404 fetching asset/);
  } finally {
    restoreChrome();
    restoreFetch();
  }
});
