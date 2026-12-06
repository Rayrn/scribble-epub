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
