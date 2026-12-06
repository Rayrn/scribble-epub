import assert from "node:assert/strict";
import test from "node:test";
import { resolveEpubMetadata } from "../../../extension/lib/run-controller.js";

test("EPUB metadata uses fetched values unless the user supplied overrides", () => {
  const resolved = resolveEpubMetadata({ title: "Fetched Story", author: "Fetched Author" }, {});
  assert.deepEqual(resolved, { seriesTitle: "Fetched Story", author: "Fetched Author" });

  const overridden = resolveEpubMetadata(
    { title: "Fetched Story", author: "Fetched Author" },
    { titleOverride: "Edited Title", authorOverride: "Edited Author" },
  );
  assert.deepEqual(overridden, { seriesTitle: "Edited Title", author: "Edited Author" });
});

test("EPUB metadata has stable fallbacks when both cache and user input are empty", () => {
  assert.deepEqual(resolveEpubMetadata({}, {}), {
    seriesTitle: "Untitled Series",
    author: "Unknown Author",
  });
});
