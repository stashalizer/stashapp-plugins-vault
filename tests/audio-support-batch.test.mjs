/**
 * AudioSupport — paged reads, deferred counts and the cover batch (AS-7).
 *
 *   node --test "tests/**\/*.test.mjs"
 *
 * (Do not write the recursive test glob unescaped in this header: the
 * star-slash inside it closes the block comment. See AGENTS.md.)
 *
 * Three costs the settings page used to pay without saying so:
 *
 *   1. `findScenes` with `per_page: 500` and no second page: a library with
 *      more audio scenes than that was cut off silently, in the By Tag grid
 *      and in both cover tasks. The read now pages on `sort: "title"` and
 *      reports `truncated` so the page can say so.
 *   2. Two library-wide `countScenes` queries on every visit, for numbers that
 *      are only shown on the Generate tab. The count is now fetched when that
 *      tab is opened (and again after something changes the numbers).
 *   3. A cover batch of up to a few thousand scenes that re-rendered the page
 *      once per scene, re-encoded the same placeholder 500 times and could not
 *      be stopped. One cached image, a throttled counter, a Cancel flag and a
 *      per-outcome summary.
 *
 * The settings page is a React component over Apollo with no DOM stub in this
 * repository, so these read the source (CRLF-normalized) for the shape of each
 * path; tests/audio-support-covers.test.mjs covers the pure half of the same
 * feature in a sandbox.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.join(here, "..", "plugins", "AudioSupport");
const read = (name) => readFileSync(path.join(pluginDir, name), "utf8").replace(/\r\n?/g, "\n");
const stripComments = (source) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

const SETTINGS = read("AudioSupportSettings.js");
const CODE = stripComments(SETTINGS);

test("scene reads page through the whole library and report a truncated list", () => {
  assert.match(SETTINGS, /async function fetchAllScenes\(sceneFilter\) \{/);
  assert.match(
    CODE,
    /filter: \{ per_page: SCENE_PAGE_SIZE, page: page, sort: "title", direction: "ASC" \}/,
    "pages on a stable sort, like every other paged read in this repository"
  );
  assert.match(CODE, /for \(let page = 1; page <= SCENE_PAGE_MAX; page \+= 1\) \{/, "walks the pages up to a stated ceiling");
  assert.match(CODE, /return \{ scenes: scenes, count: count, truncated: false \};/);
  assert.match(CODE, /return \{ scenes: scenes, count: count, truncated: count > scenes\.length \};/);

  // No fixed single page is left anywhere: the 500 was the silent cap.
  assert.equal(/per_page: 500/.test(CODE), false, "no read asks for one fixed page any more");

  // Both readers go through the pager and hand back its object.
  assert.match(CODE, /async function findAudioScenes\(tagId\) \{\s*return fetchAllScenes\(\{ tags: \{ value: \[tagId\], modifier: "INCLUDES" \} \}\);/);
  assert.match(
    CODE,
    /async function findAudioScenesMissingCover\(tagId\) \{\s*return fetchAllScenes\(\{\s*tags: \{ value: \[tagId\], modifier: "INCLUDES" \},\s*is_missing: "cover",\s*\}\);/
  );
});

test("a truncated read is shown, not swallowed", () => {
  assert.match(SETTINGS, /const \[scenesTruncated, setScenesTruncated\] = useState\(false\);/);
  assert.match(SETTINGS, /setScenesTruncated\(found\.truncated\);/, "the init stores what the read reported");
  assert.match(
    SETTINGS,
    /scenesTruncated\s*\n?\s*\? h\(\s*"p",\s*\{ className: "audio-support-settings__hint audio-support-settings__truncated", role: "status" \},/,
    "and the page says so in a status line"
  );
});

test("the library-wide count waits for the tab that shows it", () => {
  // init no longer asks: it invalidates.
  const init = SETTINGS.slice(SETTINGS.indexOf("async function init() {"), SETTINGS.indexOf("init();\n      return function () { mounted = false; };"));
  assert.ok(init.length > 0, "init is still a function in the effect");
  assert.equal(init.includes("loadSceneCounts"), false, "init does not count the whole library");
  assert.match(init, /setSceneCounts\(null\);/, "it clears a stale count instead");

  assert.match(
    SETTINGS,
    /if \(activeTab !== "generate" \|\| sceneCounts !== null \|\| !tag\) return undefined;/,
    "the count is fetched when the Generate tab is opened"
  );
  assert.match(SETTINGS, /\}, \[activeTab, sceneCounts, tag\]\);/, "and re-runs when any of those change");

  // loadSceneCounts is called from exactly one place now.
  assert.equal((SETTINGS.match(/await loadSceneCounts\(|loadSceneCounts\(tag\.id\)/g) || []).length, 1, "one call site");
});

test("the cover batch builds the default placeholder once per run", () => {
  assert.match(SETTINGS, /let defaultCoverCache = null;/);
  assert.match(
    SETTINGS,
    /function cachedDefaultCover\(\) \{\s*if \(!defaultCoverCache\) defaultCoverCache = generateDefaultCover\(640\);\s*return defaultCoverCache;\s*\}/,
    "one canvas encode per page, not one per scene"
  );

  const loop = SETTINGS.slice(SETTINGS.indexOf("const cover = cachedDefaultCover();"), SETTINGS.indexOf("progress.flush();"));
  assert.ok(loop.includes("await updateSceneCover(target[i].id, cover);"), "the loop reuses that one image");
  assert.equal(
    (SETTINGS.match(/generateDefaultCover\(640\)/g) || []).length,
    1,
    "the generator is called from the cache only - not once per scene"
  );
});

test("progress goes through a throttle instead of a render per scene", () => {
  assert.match(SETTINGS, /function createProgressThrottle\(emit, intervalMs\) \{/);
  assert.match(SETTINGS, /const interval = intervalMs \|\| 100;/);
  assert.match(SETTINGS, /timer = window\.setTimeout\(flushNow, wait\);/, "trailing update: the last text is never lost");
  assert.match(SETTINGS, /flush: function \(\) \{/, "and a final flush at the end of the batch");

  // Nothing sets the counter directly any more: the two handlers hand the
  // setter to the throttle and then only call progress.set / progress.flush.
  assert.deepEqual(SETTINGS.match(/setCoverProgress\("/g) || [], [], "no direct call with a message anywhere");
  assert.equal((CODE.match(/setCoverProgress\(/g) || []).length, 0, "and the setter is never called by name");
  assert.equal((CODE.match(/createProgressThrottle\(setCoverProgress, 100\)/g) || []).length, 2, "it is only handed to the throttle, once per handler");
  assert.equal((SETTINGS.match(/progress\.set\(/g) || []).length >= 4, true, "both loops feed the throttle");
  assert.equal((SETTINGS.match(/progress\.flush\(\);/g) || []).length, 2, "and flush once at the end");
});

test("the batch can be cancelled, and says what it did", () => {
  assert.match(SETTINGS, /const cancelBatch = useRef\(false\);/);
  assert.match(SETTINGS, /const \[batch, setBatch\] = useState\(null\);/, "the running batch is state, so the button can show");

  // Both loops check the flag between scenes.
  assert.equal((SETTINGS.match(/if \(cancelBatch\.current\) \{/g) || []).length, 2, "generate and extract both check");
  assert.match(SETTINGS, /cancelBatch\.current = true;/, "the Cancel button sets the flag");
  assert.match(SETTINGS, /"Cancel"/, "and there is a button to set it");
  assert.match(SETTINGS, /setBatch\("generate"\);|setBatch\("extract"\);/, "each handler marks itself running");
  assert.match(SETTINGS, /setBatch\(null\);/, "and clears it in finally / at the end");

  // The summaries carry failures and cancellation, not just a happy count.
  assert.match(SETTINGS, /if \(failed > 0\) msg \+= " " \+ failed \+ " could not be written\.";/);
  assert.match(SETTINGS, /if \(cancelled\) msg \+= " Cancelled after " \+ \(done \+ failed\) \+ " of " \+ target\.length \+ "\.";/);
  assert.match(SETTINGS, /shared\.coverSummary\(stats\)/, "the extraction summary is still the shared one");
  assert.match(SETTINGS, /\(cancelled \? " Cancelled after " \+ processed \+ " of " \+ stats\.total \+ " scene\(s\)\." : ""\)/);

  // One failing write is counted, not thrown out of the batch.
  assert.match(SETTINGS, /console\.warn\("AudioSupport: could not write the default cover for scene " \+ target\[i\]\.id, err\);\s*failed \+= 1;/);
});

test("the batch is announced at milestones, not per scene", () => {
  assert.match(SETTINGS, /const \[batchAnnouncement, setBatchAnnouncement\] = useState\(""\);/);
  assert.match(
    SETTINGS,
    /h\(\s*"p",\s*\{ className: "audio-support-settings__sr-only", role: "status", "aria-live": "polite" \},\s*props\.announcement\s*\)/,
    "a polite status region of its own"
  );
  // The visible counter is not the live region: it changes far too often.
  assert.match(
    SETTINGS,
    /\{ className: "audio-support-settings__progress audio-support-settings__progress--center", "aria-hidden": "true" \}/,
    "the counter is hidden from assistive tech"
  );
  assert.match(SETTINGS, /let nextMilestone = 0\.25;/, "milestones at quarters");
  assert.match(SETTINGS, /nextMilestone \+= 0\.25;/, "once per quarter of the batch");
  assert.match(SETTINGS, /setBatchAnnouncement\(msg\);/, "and the result is announced at the end");
});

test("the launcher's status line does not wrap the dismiss button", () => {
  // The message box holds a dismiss button: a live region around it would make
  // a screen reader read a control group as status text.
  assert.match(
    SETTINGS,
    /h\("span", \{ role: "status", "aria-live": "polite" \}, message\)/,
    "the text is the live region"
  );
});

test("the batch styles exist for the new rows", () => {
  const CSS = stripComments(read("AudioSupportSettings.css"));
  assert.match(CSS, /\.audio-support-settings__sr-only \{/, "the visually hidden region");
  assert.match(CSS, /\.audio-support-settings__batch \{/, "the Cancel row");
  assert.match(CSS, /\.audio-support-settings__truncated \{/, "the truncation warning");
  assert.match(CSS, /\.audio-support-settings__sr-only \{[\s\S]*?clip-path: inset\(50%\);/, "hidden without leaving the tree");
});
