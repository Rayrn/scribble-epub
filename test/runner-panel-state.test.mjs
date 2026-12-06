import assert from "node:assert/strict";
import test from "node:test";
import {
  applyCachedSeriesIfCurrent,
  applyNewestCachedChapterIfCurrent,
  canStartBackgroundRun,
  getBackgroundVolumeSignature,
  localOperationOwnsPanel,
  mergeGeneratedVolumes,
  resetRunnerSeriesState,
  restoreContextForNewRunnerRun,
} from "../extension/lib/runner-panel-state.js";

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

test("a delayed cache read cannot apply metadata after the selected story changes", async () => {
  const state = { seriesId: "series-a", title: "", author: "", coverUrl: "", description: "", genres: [], totalChapters: 0, tocEntries: [] };
  let finishRead;
  const cachedRead = new Promise((resolve) => { finishRead = resolve; });
  const hydration = cachedRead.then((cached) =>
    applyCachedSeriesIfCurrent(state, "series-a", state.seriesId, cached));

  state.seriesId = "series-b";
  finishRead({ title: "Series A", author: "Author A", tocEntries: [{ title: "A1" }] });

  assert.equal(await hydration, false);
  assert.equal(state.title, "");
  assert.deepEqual(state.tocEntries, []);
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
