import assert from "node:assert/strict";
import test from "node:test";
import {
  applyNewestCachedChapterIfCurrent,
  canStartBackgroundRun,
  getBackgroundVolumeSignature,
  hydrateCachedSeriesState,
  localOperationOwnsPanel,
  mergeGeneratedVolumes,
  resetRunnerSeriesState,
  restoreContextForNewRunnerRun,
} from "../../../extension/lib/runner-panel-state.js";

test("same-story reruns restore settings on every idle-to-running transition", () => {
  const firstContext = { state: { seriesId: "series-a", startUrl: "/chapter/1" }, chunkSize: 100 };
  const nextContext = { ...firstContext, chunkSize: 50 };
  const restored = [];
  const restore = (context) => restored.push(context);
  assert.equal(restoreContextForNewRunnerRun({ running: false }, { running: true, context: firstContext }, restore), true);
  assert.equal(restoreContextForNewRunnerRun({ running: true }, { running: true, context: nextContext }, restore), false);
  assert.equal(restoreContextForNewRunnerRun({ running: false }, { running: true, context: nextContext }, restore), true);
  assert.deepEqual(restored, [firstContext, nextContext]);
});

test("a reconnecting panel restores context when it missed the idle status between different runs", () => {
  const previous = { running: true, context: { runId: "run-old", state: { seriesId: "series-a" } } };
  const next = { running: true, context: { runId: "run-new", state: { seriesId: "series-b" } } };
  const restored = [];

  assert.equal(restoreContextForNewRunnerRun(previous, next, (context) => restored.push(context)), true);
  assert.deepEqual(restored, [next.context]);
});

test("update and local TOC work own the controls while background status is idle", () => {
  assert.equal(canStartBackgroundRun(false, false), true);
  assert.equal(canStartBackgroundRun(true, false), false);
  assert.equal(canStartBackgroundRun(false, true), false);
  assert.equal(localOperationOwnsPanel(true, false), true);
  assert.equal(localOperationOwnsPanel(true, true), false);
  assert.equal(localOperationOwnsPanel(false, false), false);
});

test("background status replaces only runner volumes and keeps locally packed EPUBs", () => {
  const local = { filename: "Local.epub", blobUrl: "blob:local", background: false };
  const oldRemote = { filename: "Old.epub", blobUrl: "blob:old", background: true };
  const remote = [{ filename: "New.epub", url: "blob:new" }];
  assert.deepEqual(mergeGeneratedVolumes([local, oldRemote], remote), [
    local,
    { filename: "New.epub", blobUrl: "blob:new", background: true },
  ]);
  assert.equal(getBackgroundVolumeSignature(remote), getBackgroundVolumeSignature([...remote]));
});

test("a delayed mocked cache read cannot apply metadata or chapters after selection changes", async () => {
  const state = { seriesId: "series-a", title: "", author: "", coverUrl: "", description: "", genres: [], totalChapters: 0, tocEntries: [] };
  let finishSeriesRead;
  let finishChaptersRead;
  const seriesRead = new Promise((resolve) => { finishSeriesRead = resolve; });
  const chaptersRead = new Promise((resolve) => { finishChaptersRead = resolve; });
  const cache = {
    getSeries: (id) => {
      assert.equal(id, "series-a");
      return seriesRead;
    },
    getChapters: (id) => {
      assert.equal(id, "series-a");
      return chaptersRead;
    },
  };
  const hydration = hydrateCachedSeriesState(state, "series-a", {
    ...cache,
    getSelectedSeriesId: () => state.seriesId,
  });

  state.seriesId = "series-b";
  finishSeriesRead({ title: "Series A", author: "Author A", tocEntries: [{ title: "A1" }] });
  finishChaptersRead([{ title: "Chapter 100", chapterId: "100", url: "/series-a/100" }]);

  assert.deepEqual(await hydration, { applied: false, chapter: null });
  assert.equal(state.title, "");
  assert.deepEqual(state.tocEntries, []);
  assert.equal(state.newestCachedChapter, undefined);
});

test("cache hydration uses mocked reads and applies metadata plus newest chapter for the selected story", async () => {
  const state = { seriesId: "series-a", title: "", author: "", coverUrl: "", description: "", genres: [], totalChapters: 0, tocEntries: [] };
  const calls = [];
  const result = await hydrateCachedSeriesState(state, "series-a", {
    getSelectedSeriesId: () => state.seriesId,
    getSeries: async (id) => {
      calls.push(["series", id]);
      return { title: "Series A", author: "Author A", tocEntries: [{ title: "Chapter 1" }] };
    },
    getChapters: async (id) => {
      calls.push(["chapters", id]);
      return [
        { title: "Chapter 9: Later", chapterId: "9", url: "/series-a/9" },
        { title: "Chapter 2: Earlier", chapterId: "2", url: "/series-a/2" },
      ];
    },
  });

  assert.deepEqual(calls.sort(), [["chapters", "series-a"], ["series", "series-a"]]);
  assert.equal(result.applied, true);
  assert.equal(result.chapter.url, "/series-a/9");
  assert.equal(state.title, "Series A");
  assert.equal(state.author, "Author A");
  assert.deepEqual(state.tocEntries, [{ title: "Chapter 1" }]);
  assert.equal(state.newestCachedChapter.url, "/series-a/9");
});

test("changing runner stories clears the previous newest cached chapter", () => {
  const state = { tocEntries: [{ title: "old TOC" }], newestCachedChapter: { title: "Chapter 99", url: "/old" } };
  resetRunnerSeriesState(state);
  assert.deepEqual(state.tocEntries, []);
  assert.equal(state.newestCachedChapter, null);
});

test("newest cached chapter refresh is scoped to the still-selected story", () => {
  const state = { seriesId: "series-b", newestCachedChapter: { title: "Chapter 99", url: "/series-a/99" } };
  const staleResult = applyNewestCachedChapterIfCurrent(state, "series-a", state.seriesId, [
    { title: "Chapter 100", chapterId: "100", url: "/series-a/100" },
  ]);
  assert.equal(staleResult.applied, false);
  assert.equal(state.newestCachedChapter.url, "/series-a/99");

  state.newestCachedChapter = null;
  const currentResult = applyNewestCachedChapterIfCurrent(state, "series-b", state.seriesId, [
    { title: "Interlude", chapterId: "201", url: "/series-b/interlude" },
    { title: "Chapter 2: Return", chapterId: "202", url: "/series-b/2" },
    { title: "Chapter 10: Later", chapterId: "210", url: "/series-b/10" },
  ]);
  assert.equal(currentResult.applied, true);
  assert.equal(state.newestCachedChapter.url, "/series-b/10");
});

test("newest cached ordering follows series chapter IDs across book numbering resets and interludes", () => {
  const state = { newestCachedChapter: null };
  const result = applyNewestCachedChapterIfCurrent(state, "series-a", "series-a", [
    { title: "Chapter 69: Earlier Book", chapterId: "120", url: "/chapter/120" },
    { title: "Interlude – Royalty", chapterId: "121", url: "/chapter/121" },
    { title: "Chapter 1: New Book", chapterId: "122", url: "/chapter/122" },
    { title: "Announcement!", chapterId: "123", url: "/chapter/123" },
  ]);

  assert.equal(result.chapter.url, "/chapter/123");
  assert.equal(state.newestCachedChapter.url, "/chapter/123");
});

test("cache hydration refreshes chapters when a chapter-tab series has no metadata record", async () => {
  const state = { seriesId: "series-a", title: "Known title", author: "Known author", tocEntries: [] };
  const result = await hydrateCachedSeriesState(state, "series-a", {
    getSelectedSeriesId: () => state.seriesId,
    getSeries: async () => null,
    getChapters: async () => [
      { title: "Chapter 1", chapterId: "1", url: "/series-a/1" },
      { title: "Chapter 2", chapterId: "2", url: "/series-a/2" },
    ],
  });

  assert.equal(result.applied, true);
  assert.equal(result.chapter.url, "/series-a/2");
  assert.equal(state.newestCachedChapter.url, "/series-a/2");
});
