/**
 * SceneRotation — bulk-index backoff, player-only ticking and layout-read-free apply.
 *
 *   node --test "tests/**\/*.test.mjs"
 *
 * (Do not write the recursive test glob unescaped in this header: the
 * star-slash inside it closes the block comment. See AGENTS.md.)
 *
 * The plugin is a vanilla browser overlay over `fetch("/graphql")`, with no
 * DOM stub in this repository. These checks read the real source
 * (CRLF-normalized) for the three Batch 1 performance/failure contracts:
 *
 *   SR-1  A rejected bulk index is retried with exponential backoff and given
 *         up after 3 attempts, so decorate() stops re-issuing a whole-library
 *         findScenes on every sync pass; player scenes fall back to readScene.
 *   SR-2  The sync interval only runs while a player is mounted (startTick /
 *         stopTick), and applyTo's steady-state return reads no layout — only
 *         dataset/style comparisons, with ResizeObserver + load listeners
 *         setting a dirty flag when the box or intrinsic size really changes.
 *   SR-3  Both preload() and resetAll() paginate (page/per_page/sort id ASC)
 *         instead of per_page: -1; resetAll collects every id before writing,
 *         and both guard against unbounded pagination.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.join(here, "..", "plugins", "SceneRotation");

// Windows checkouts used to hand CRLF to readFileSync; normalize so the
// assertions are identical on every platform.
const JS = readFileSync(path.join(pluginDir, "SceneRotation.js"), "utf8").replace(/\r\n?/g, "\n");

function sliceBetween(source, startNeedle, endNeedle) {
  const start = source.indexOf(startNeedle);
  assert.ok(start !== -1, startNeedle + " exists");
  const end = source.indexOf(endNeedle, start);
  assert.ok(end !== -1, endNeedle + " follows " + startNeedle);
  return source.slice(start, end);
}

// ---------------------------------------------------------------------------
// SR-1 — index failure backoff and degradation
// ---------------------------------------------------------------------------

test("the bulk index has attempt/backoff/unavailable state with a 3-attempt cap", () => {
  assert.match(JS, /var INDEX_PAGE_SIZE = 500;/);
  assert.match(JS, /var INDEX_MAX_PAGES = 50;/);
  assert.match(JS, /var INDEX_MAX_ATTEMPTS = 3;/);
  assert.match(JS, /var INDEX_RETRY_BASE_MS = 2000;/);
  assert.match(JS, /var INDEX_RETRY_MAX_MS = 60000;/);
  assert.match(JS, /var indexAttempts = 0;\s*var indexRetryAt = 0;\s*var indexUnavailable = false;/);

  const preload = sliceBetween(JS, "function resetIndexFailure() {", "function writeRotation(");
  assert.match(preload, /if \(indexLoaded\) return Promise\.resolve\(true\);/);
  assert.match(preload, /if \(indexUnavailable\) return Promise\.resolve\(false\);/);
  assert.match(preload, /if \(indexRequest\) return indexRequest;/);
  assert.match(preload, /if \(indexRetryAt > 0 && Date\.now\(\) < indexRetryAt\) return Promise\.resolve\(false\);/);

  assert.match(preload, /\.then\(function \(\) \{\s*indexLoaded = true;\s*resetIndexFailure\(\);\s*return true;/);
  assert.match(preload, /indexAttempts \+= 1;/);
  assert.match(preload, /if \(indexAttempts >= INDEX_MAX_ATTEMPTS\) \{\s*indexUnavailable = true;/, "three consecutive failures give up");
  assert.match(
    preload,
    /indexRetryAt =\s*Date\.now\(\) \+\s*Math\.min\(INDEX_RETRY_MAX_MS, INDEX_RETRY_BASE_MS \* Math\.pow\(2, indexAttempts - 1\)\);/,
    "exponential backoff capped at 60 s"
  );
  assert.match(preload, /\.then\(function \(ok\) \{\s*indexRequest = null;\s*return ok;\s*\}\)/);
});

test("decorate calls preload only when the index is allowed and due", () => {
  const decorate = sliceBetween(JS, "function decorate() {", "// ── Filters-panel guard");
  assert.match(
    decorate,
    /if \(\s*!unknown \|\|\s*indexLoaded \|\|\s*indexUnavailable \|\|\s*indexRequest \|\|\s*Date\.now\(\) < indexRetryAt\s*\) \{\s*return;\s*\}/,
    "decorate stops asking while backoff/unavailable/in-flight"
  );
  assert.ok(!/if \(!unknown \|\| indexLoaded \|\| indexRequest\) return;/.test(decorate), "the old unconditional preload trigger is gone");
  const gateAt = decorate.indexOf("indexUnavailable");
  const preloadAt = decorate.indexOf("preload();");
  assert.ok(gateAt !== -1 && preloadAt > gateAt, "preload() runs after the gate");
});

test("successful loads and resetAll/reload clear the failure state", () => {
  const reset = sliceBetween(JS, "function resetAll() {", "// ── Reconciliation");
  assert.match(reset, /resetIndexFailure\(\);/, "resetAll clears backoff after clearing the field");
  const reload = sliceBetween(JS, 'reload: function () {', "// OPT-IN AND WRITEY");
  assert.match(reload, /indexLoaded = false;\s*resetIndexFailure\(\);\s*cache = Object\.create\(null\);/);
});

// ---------------------------------------------------------------------------
// SR-2 — player-only tick and layout-read-free steady state
// ---------------------------------------------------------------------------

test("the sync interval is controlled by startTick/stopTick, never started globally", () => {
  assert.ok(!/^\s*window\.setInterval\(sync, TICK_MS\);\s*$/m.test(JS), "no top-level unconditional interval remains");
  const startTick = sliceBetween(JS, "function startTick() {", "function sync() {");
  assert.match(startTick, /if \(tickTimer !== null\) return;\s*tickTimer = window\.setInterval\(sync, TICK_MS\);/);
  const stopTick = sliceBetween(JS, "function stopTick() {", "function sync() {");
  assert.match(stopTick, /if \(tickTimer === null\) return;\s*window\.clearInterval\(tickTimer\);\s*tickTimer = null;/);

  const setIntervals = JS.match(/window\.setInterval\(/g) || [];
  assert.equal(setIntervals.length, 1, "only startTick creates the interval");
  assert.ok(
    !/window\.setInterval\(sync, TICK_MS\)/.test(JS.slice(JS.indexOf("var observer = new MutationObserver"), JS.indexOf("window.SceneRotation = {"))),
    "the wiring block never starts an unconditional interval"
  );

  const syncBody = sliceBetween(JS, "function sync() {", "function scheduleSync() {");
  const noPlayer = sliceBetween(syncBody, "if (!player) {", "ensurePositioned(player);");
  assert.match(noPlayer, /stopTick\(\);/, "leaving the player stops the interval");
  assert.match(noPlayer, /unmount\(\);/);
  assert.match(noPlayer, /decorate\(\);/, "stage/media pages still decorate on real sync events");
  assert.match(syncBody, /startTick\(\);/, "a mounted player starts the interval");
  assert.match(sliceBetween(JS, "function unmount() {", "function scheduleSync() {"), /stopTick\(\);/, "unmount also stops the tick");
  assert.match(JS, /var tickTimer = null;/);

  // Real event triggers remain wired.
  for (const event of ['"popstate"', '"stash:location"', '"fullscreenchange"', '"resize"']) {
    assert.ok(JS.includes(event), "event trigger kept: " + event);
  }
  assert.match(JS, /var observer = new MutationObserver\(scheduleSync\);\s*observer\.observe\(document\.body,/);
});

test("applyTo's steady-state return compares datasets/style and reads no layout", () => {
  const applyTo = sliceBetween(JS, "function applyTo(el, deg) {", "// ── Optional: baking");
  const fastReturn = sliceBetween(applyTo, "if (!deg) {", "delete el.dataset.sceneRotationDirty;");
  for (const layoutRead of ["clientWidth", "clientHeight", "naturalWidth", "videoWidth", "naturalHeight", "videoHeight"]) {
    assert.ok(!fastReturn.includes(layoutRead), "fast return must not read " + layoutRead);
  }
  assert.match(
    applyTo,
    /el\.dataset\.sceneRotation === String\(deg\) &&\s*el\.dataset\.sceneRotationDirty !== "1" &&\s*el\.getAttribute\("style"\) === el\.dataset\.sceneRotationStyle/,
    "the layout-free fast-return condition"
  );
  assert.match(applyTo, /delete el\.dataset\.sceneRotationDirty;\s*var spec = rotationFor\(el, deg\);/, "layout reads only happen in rotationFor after the return");
  assert.match(applyTo, /observeMedia\(el\);/);
  assert.ok(!/el\.dataset\.sceneRotationKey =/.test(JS), "the layout-bearing key dataset is no longer written");

  const rotationFor = sliceBetween(JS, "function rotationFor(el, deg) {", "// ResizeObserver invalidates");
  assert.match(rotationFor, /var boxW = el\.clientWidth;/);
  assert.match(rotationFor, /el\.naturalWidth \|\| el\.videoWidth/);
});

test("ResizeObserver, media load listeners and clearRotation maintain the dirty flag", () => {
  assert.match(JS, /if \(resizeObserver \|\| typeof ResizeObserver !== "function"\) return resizeObserver;/);
  const ensure = sliceBetween(JS, "function ensureResizeObserver() {", "function observeMedia(el) {");
  assert.match(ensure, /resizeObserver = new ResizeObserver\(function \(entries\) \{[\s\S]*?target\.dataset\.sceneRotationDirty = "1";[\s\S]*?scheduleSync\(\);/);
  assert.match(ensure, /return resizeObserver;/);
  assert.match(sliceBetween(JS, "function observeMedia(el) {", "function unobserveMedia(el) {"), /observer\.observe\(el\);/);
  assert.match(sliceBetween(JS, "function unobserveMedia(el) {", "function clearRotation(el) {"), /resizeObserver\.unobserve\(el\)/);

  const clear = sliceBetween(JS, "function clearRotation(el) {", "// Apply or clear the rotation");
  assert.match(clear, /unobserveMedia\(el\);/);
  for (const field of ["sceneRotation", "sceneRotationKey", "sceneRotationDirty", "sceneRotationStyle"]) {
    assert.ok(clear.includes("delete el.dataset." + field + ";"), "clearRotation deletes " + field);
  }

  const bindMedia = sliceBetween(JS, "function bindMedia(el) {", "// Rotate everything on the page");
  assert.match(bindMedia, /el\.addEventListener\(el\.tagName === "VIDEO" \? "loadedmetadata" : "load", function \(\) \{\s*el\.dataset\.sceneRotationDirty = "1";\s*scheduleSync\(\);/);
  const decorate = sliceBetween(JS, "function decorate() {", "// ── Filters-panel guard");
  assert.match(decorate, /bindMedia\(el\);/, "decorate binds the dirty-marking media listener");

  const bindVideo = sliceBetween(JS, "function bindVideo() {", "function startTick() {");
  assert.match(bindVideo, /video\.addEventListener\("loadedmetadata", function \(\) \{\s*video\.dataset\.sceneRotationDirty = "1";\s*apply\(\);/);
});

// ---------------------------------------------------------------------------
// SR-3 — pagination instead of per_page: -1
// ---------------------------------------------------------------------------

test("preload reads the index in stable id-sorted pages, not per_page: -1", () => {
  assert.ok(!/per_page:\s*-1/.test(JS), "no query asks for the whole library in one page");
  const fetchPage = sliceBetween(JS, "function fetchIndexPage(page) {", "function preloadIndex() {");
  assert.match(fetchPage, /filter: \{ page: \$page, per_page: " \+\s*INDEX_PAGE_SIZE \+\s*', sort: "id", direction: "ASC" \}/);
  assert.match(fetchPage, /page: page,/);
  assert.match(fetchPage, /filter: \{ custom_fields: \[\{ field: FIELD_KEY, modifier: "NOT_NULL" \}\] \}/);

  const preloadIndex = sliceBetween(JS, "function preloadIndex() {", "function resetIndexFailure() {");
  assert.match(preloadIndex, /if \(scenes\.length < INDEX_PAGE_SIZE\) return true;/);
  assert.match(preloadIndex, /page \+= 1;/);
  assert.match(preloadIndex, /if \(page > INDEX_MAX_PAGES\) \{\s*throw new Error\("bulk index exceeded " \+ INDEX_MAX_PAGES \+ " pages"\);\s*\}/, "bounded pagination fails loudly instead of marking a partial index loaded");
  assert.match(preloadIndex, /return step\(\);/);
});

test("resetAll collects every id page-by-page before writing in chunks", () => {
  const collect = sliceBetween(JS, "function collectIndexedSceneIds() {", "function bulkClearRotation(ids) {");
  assert.match(collect, /filter: \{ page: \$page, per_page: " \+\s*INDEX_PAGE_SIZE \+\s*', sort: "id", direction: "ASC" \}/);
  assert.match(collect, /if \(scenes\.length < INDEX_PAGE_SIZE\) return ids;/);
  assert.match(collect, /if \(page > INDEX_MAX_PAGES\) \{\s*throw new Error\("bulk reset exceeded " \+ INDEX_MAX_PAGES \+ " pages"\);/);
  assert.ok(!/bulkSceneUpdate/.test(collect), "the collection read is read-only");

  const bulk = sliceBetween(JS, "function bulkClearRotation(ids) {", "function resetAll() {");
  assert.match(bulk, /var CHUNK = 500;/);
  assert.match(bulk, /var chunk = ids\.slice\(start, start \+ CHUNK\);/);
  assert.match(bulk, /bulkSceneUpdate\(input: \$input\)/);
  assert.match(bulk, /custom_fields: \{ remove: \[FIELD_KEY, COVER_FIELD_KEY\] \}/);

  const reset = sliceBetween(JS, "function resetAll() {", "// ── Reconciliation");
  const collectCall = reset.indexOf("collectIndexedSceneIds()");
  const bulkCall = reset.indexOf("bulkClearRotation(ids)");
  assert.ok(collectCall !== -1 && bulkCall > collectCall, "all ids are collected before any write");
  assert.match(reset, /if \(!ids\.length\) return 0;/);
  assert.match(reset, /\.catch\(function \(err\) \{\s*console\.error\("SceneRotation: reset failed", err\);\s*return 0;\s*\}\)/, "errors keep the existing catch/log contract");
});
