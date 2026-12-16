/**
 * SceneVersions — independent load/save errors, Show more recovery and tab patch props.
 *
 *   node --test "tests/**\/*.test.mjs"
 *
 * (Do not write the recursive test glob unescaped in this header: the
 * star-slash inside it closes the block comment. See AGENTS.md.)
 *
 * The plugin has no DOM/React harness in this repository; it is a browser IIFE
 * registered on PluginApi. These checks read the real source (CRLF-normalized)
 * for the three P1 contracts that are easy to regress:
 *
 *   SV-1  loadError and saveError are separate states. A failed save shows an
 *         inline alert and keeps the draft/list/suggestions + an enabled Save
 *         button (the old shared `error` replaced the tab with a load-error
 *         Retry that refetched and discarded the draft).
 *   SV-4  handleShowMoreSuggestions catches a rejected page request, warns /
 *         toasts, leaves suggestionPage and the pool untouched and always
 *         clears suggestionLoadingMore so the next click retries.
 *   SV-5  both ScenePage patches merge into props instead of returning bare
 *         [{ children }], which stripped `scene` from later tab plugins.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.join(here, "..", "plugins", "SceneVersions");

// Windows checkouts used to hand CRLF to readFileSync; normalize so the
// assertions are identical on every platform.
const JS = readFileSync(path.join(pluginDir, "SceneVersions.js"), "utf8").replace(/\r\n?/g, "\n");

function sliceBetween(source, startNeedle, endNeedle) {
  const start = source.indexOf(startNeedle);
  assert.ok(start !== -1, startNeedle + " exists");
  const end = source.indexOf(endNeedle, start);
  assert.ok(end !== -1, endNeedle + " follows " + startNeedle);
  return source.slice(start, end);
}

const tab = sliceBetween(JS, "function RelatedScenesTab(props) {", "// ── Settings-page section");

// ---------------------------------------------------------------------------
// SV-1 — loadError vs saveError
// ---------------------------------------------------------------------------

test("load and save failures are tracked by two independent states", () => {
  assert.match(tab, /var _loadErrorState = useState\(null\);\s*var loadError = _loadErrorState\[0\];\s*var setLoadError = _loadErrorState\[1\];/);
  assert.match(tab, /var _saveErrorState = useState\(null\);\s*var saveError = _saveErrorState\[0\];\s*var setSaveError = _saveErrorState\[1\];/);
  assert.ok(!/\bsetError\b/.test(tab), "the old shared setError state is gone");
  assert.ok(!/\bvar error\b/.test(tab), "no single shared error variable remains");
});

test("only a load failure replaces the tab; save failures stay inline", () => {
  const render = sliceBetween(tab, "// ── Render", "// Related scenes list");
  const loadingAt = render.indexOf("if (loading) {");
  const loadErrorAt = render.indexOf("if (loadError) {");
  assert.ok(loadingAt !== -1 && loadErrorAt > loadingAt, "loading is checked first, then loadError");
  assert.ok(!/if \(error\)/.test(render), "the old generic error early return is gone");

  const loadState = sliceBetween(tab, "if (loadError) {", "\n    return h(");
  assert.match(loadState, /Couldn\\u2019t load related scenes/, "the load-error heading is unchanged");
  assert.match(loadState, /"Retry"/, "the load-error Retry button is kept");
  assert.match(loadState, /setLoadError\(err\.message \|\| String\(err\)\)/, "Retry failures stay in loadError");
  assert.ok(!/saveError/.test(loadState), "the load-error view does not depend on saveError");

  const inline = sliceBetween(tab, "// Save failures", "// Related scenes list");
  assert.match(inline, /saveError/, "the main view checks saveError");
  assert.match(inline, /Alert,\s*\{\s*variant: "danger", className: "scene-versions-alert", role: "alert" \}/, "the save error is an alert-styled inline box");
  assert.match(inline, /Couldn\\u2019t save: your changes are still in this draft \\u2014 press Save to try again\./, "a plain-language message leads the alert");
  assert.match(inline, /h\(\s*"details",\s*\{ className: "scene-versions-alert__detail" \},\s*h\("summary", null, "Error details"\),\s*h\("span", null, saveError\)\s*\)/, "the raw error is secondary inside <details>");
});

test("handleSave only touches saveError and leaves the draft intact on failure", () => {
  const handleSave = sliceBetween(tab, "var handleSave = useCallback(function () {", "var handleDiscard = useCallback(function () {");

  assert.match(handleSave, /setSaving\(true\);\s*\/\/[\s\S]*?setSaveError\(null\);/, "a save attempt clears the previous save error");
  assert.ok(!/setLoadError/.test(handleSave), "handleSave never clears or sets loadError");
  assert.match(handleSave, /\.catch\(function \(err\) \{\s*console\.error\("SceneVersions: save failed", err\);[\s\S]*?setSaveError\(err\.message \|\| String\(err\)\);[\s\S]*?setSaving\(false\);[\s\S]*?Toast\.error\("Failed to save related scenes"\);/, "a failed save keeps saving=false, records saveError and toasts");
  const failure = handleSave.slice(handleSave.indexOf(".catch(function (err) {"));
  for (const forbidden of [/setDirty\(/, /setRelatedIds\(/, /setRelatedScenes\(/, /setLoadError\(/]) {
    assert.ok(!forbidden.test(failure), "the save failure branch must not touch the draft/load state: " + forbidden);
  }
  assert.equal((handleSave.match(/setSaveError\(null\)/g) || []).length, 2, "success clears saveError as well as the start of the attempt");
});

test("Discard clears saveError and its reload failure goes to loadError", () => {
  const discard = sliceBetween(tab, "var handleDiscard = useCallback(function () {", "var handleAddSuggestion = useCallback(");
  assert.match(discard, /setSaveError\(null\);/);
  assert.match(discard, /\.catch\(function \(err\) \{\s*console\.error\("SceneVersions: discard reload failed", err\);\s*setLoadError\(err\.message \|\| String\(err\)\);/, "discard reload failure is a load error");
  assert.ok(!/setSaveError\(err/.test(discard), "discard reload failure is not a save error");
});

test("the Save button stays retryable after a save failure", () => {
  // The Save button disables only for clean/saving; saveError never disables it.
  const saveButton = sliceBetween(tab, "disabled: !dirty || saving,\n              onClick: handleSave,", "saving\n              ? h(");
  assert.ok(saveButton.length >= 0);
  assert.match(tab, /disabled: !dirty \|\| saving,\s*onClick: handleSave,/, "Save is disabled only by clean state or an in-flight save");
  assert.ok(!/disabled: !dirty \|\| saving \|\| saveError/.test(tab), "saveError must not disable the retry button");
});

// ---------------------------------------------------------------------------
// SV-4 — Show more must recover from a rejected page request
// ---------------------------------------------------------------------------

test("Show more catches failures, keeps pagination untouched and always clears loadingMore", () => {
  const showMore = sliceBetween(tab, "function handleShowMoreSuggestions() {", "// ── Render");

  assert.match(showMore, /setSuggestionLoadingMore\(true\);/, "the in-flight flag is set");
  assert.match(showMore, /fetchSuggestionPage\(folderPath, nextPage\)\s*\.then\(function \(result\) \{/);
  assert.match(showMore, /\.catch\(function \(err\) \{\s*if \(!mountedRef\.current\) return;[\s\S]*?console\.warn\("SceneVersions: failed to load more suggestions", err\);[\s\S]*?Toast\.error\("Couldn't load more suggestions"\);/, "the rejection is handled");
  assert.match(showMore, /\.then\(function \(\) \{\s*if \(mountedRef\.current\) setSuggestionLoadingMore\(false\);\s*\}\);/, "loadingMore resets on both success and failure");

  const failure = sliceBetween(showMore, ".catch(function (err) {", ".then(function () {");
  for (const forbidden of [/setSuggestionPage\(/, /setSuggestionPool\(/, /setSuggestionHasMore\(/, /setSuggestionVisible\(/]) {
    assert.ok(!forbidden.test(failure), "failure path must not advance pagination or merge data: " + forbidden);
  }

  assert.match(
    tab,
    /var mountedRef = useRef\(true\);\s*useEffect\(function \(\) \{\s*mountedRef\.current = true;\s*return function \(\) \{\s*mountedRef\.current = false;\s*\};\s*\}, \[\]\);/,
    "the request is guarded against setState after unmount"
  );
});

// ---------------------------------------------------------------------------
// SV-5 — tab patches merge props for later plugins
// ---------------------------------------------------------------------------

test("both ScenePage patches preserve incoming props for later tab plugins", () => {
  const tabsPatch = sliceBetween(JS, 'PluginApi.patch.before("ScenePage.Tabs", function (props) {', "PluginApi.patch.before(\"ScenePage.TabContent\"");
  const contentPatch = sliceBetween(JS, 'PluginApi.patch.before("ScenePage.TabContent", function (props) {', "PluginApi.patch.after(\"SceneCard.Overlays\"");
  for (const [label, patch] of [["ScenePage.Tabs", tabsPatch], ["ScenePage.TabContent", contentPatch]]) {
    assert.match(
      patch,
      /return \[Object\.assign\(\{\}, props, \{ children: newChildren \}\)\];/,
      label + " must merge into a copy of props"
    );
    assert.ok(!/return \[\{ children: newChildren \}\]/.test(patch), label + " must not return bare { children }");
    assert.match(patch, /catch \(e\) \{[\s\S]*?return \[props\];/, label + " keeps the error branch returning props");
    assert.match(patch, /insertAfterDetailsTab\(/, label + " still inserts after the details tab");
  }
  assert.ok(!/return \[\{ children: newChildren \}\]/.test(JS), "no patch returns a bare children object");
  const insert = sliceBetween(JS, "function insertAfterDetailsTab(childrenArray, newElement) {", "try {\n    PluginApi.patch.before(\"ScenePage.Tabs\"");
  assert.ok(!/\bprops\b/.test(insert), "insertAfterDetailsTab takes only the children array, not the replaced props");
});
