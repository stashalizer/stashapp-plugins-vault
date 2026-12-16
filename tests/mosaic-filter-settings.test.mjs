/**
 * MosaicFilter — settings-page load failure state (X-3 / MF-3 minimal part).
 *
 *   node --test "tests/**\/*.test.mjs"
 *
 * (Do not write the recursive test glob unescaped in this header: the
 * star-slash inside it closes the block comment. See AGENTS.md.)
 *
 * The settings page used to catch a failed storage.loadConfig, log it and
 * still setLoaded(true): the page then rendered an editable default config,
 * and one Save could replace the stored default layer with it. These checks
 * read the real source (CRLF-normalized) for the split loading/error flow.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const settingsPath = path.join(here, "..", "plugins", "MosaicFilter", "MosaicFilterSettings.js");

// Windows checkouts used to hand CRLF to readFileSync; normalize so the
// assertions are identical on every platform.
const JS = readFileSync(settingsPath, "utf8").replace(/\r\n?/g, "\n");

function sliceBetween(source, startNeedle, endNeedle) {
  const start = source.indexOf(startNeedle);
  assert.ok(start !== -1, startNeedle + " exists");
  const end = source.indexOf(endNeedle, start);
  assert.ok(end !== -1, endNeedle + " follows " + startNeedle);
  return source.slice(start, end);
}

test("a failed load is its own state and never falls through to loaded=true", () => {
  assert.match(JS, /const \[loadError, setLoadError\] = useState\(null\);/);
  assert.match(JS, /const \[reloadToken, setReloadToken\] = useState\(0\);/);

  const effect = sliceBetween(JS, "useEffect(function () {", "function retryLoad() {");
  assert.match(effect, /\}, \[reloadToken\]\);/);
  assert.match(
    effect,
    /const stored = await storage\.loadConfig\(\);\s*if \(cancelled\) return;\s*setConfig\(normalizeConfig\(stored\)\);\s*setLoaded\(true\);\s*setLoadError\(null\);/,
    "only a successful read installs the config and marks the page loaded"
  );

  const catchBlock = sliceBetween(effect, "} catch (err) {", "})();");
  assert.match(catchBlock, /console\.error\("MosaicFilter settings: failed to read configuration", err\);/);
  assert.match(catchBlock, /setLoadError\(String\(\(err && err\.message\) \|\| err\)\);/);
  assert.ok(!/setLoaded\(true\)\s*;/.test(catchBlock), "the failure path must not mark the page loaded");
  assert.match(catchBlock, /setLoaded\(false\);/, "and explicitly leaves it unloaded");
  assert.ok(
    !/setLoaded\(true\)\s*;/.test(effect.slice(effect.indexOf("} catch (err) {"))),
    "no setLoaded(true) runs after the catch fallthrough either"
  );
});

test("Retry clears the error, returns to Loading and re-runs the load effect", () => {
  const retry = sliceBetween(JS, "function retryLoad() {", "if (!loaded || loadError)");
  assert.match(retry, /setLoadError\(null\);/);
  assert.match(retry, /setLoaded\(false\);/);
  assert.match(retry, /setReloadToken\(function \(token\) \{ return token \+ 1; \}\);/);

  const errorBranch = sliceBetween(JS, "if (!loaded || loadError) {", "function percentField");
  assert.match(errorBranch, /if \(loadError\) \{/, "the error branch is selected before Loading");
  assert.match(errorBranch, /h\("h1", null, "Mosaic Filter"\)/, "the error state keeps the page title");
  assert.match(errorBranch, /className: "mosaic-filter-settings__error", role: "alert"/, "the error is a role=alert message");
  assert.match(errorBranch, /"Couldn't load mosaic filter settings: " \+ loadError/);
  assert.match(errorBranch, /type: "button",\s*className: "mosaic-filter-settings__button mosaic-filter-settings__button--primary",\s*onClick: retryLoad,\s*\}, "Retry"\)/, "a real Retry button calls retryLoad");
  assert.match(errorBranch, /"Loading\u2026"/, "the loading state remains for the non-error branch");
});

test("the editor and Save stay unreachable until a load succeeds", () => {
  const early = sliceBetween(JS, "if (!loaded || loadError) {", "function percentField");
  assert.ok(!/mosaic-filter-settings__actions/.test(early), "no editor actions in the loading/error return");
  assert.ok(!/onClick: save/.test(early), "Save is not rendered before the load succeeds");

  const full = sliceBetween(JS, "if (!loaded || loadError) {", "PluginApi.patch.before");
  // Everything editable is after the early return (regionRow is called only in the main return).
  const earlyEnd = full.indexOf("function percentField");
  const editorAt = full.indexOf("function regionRow");
  assert.ok(earlyEnd !== -1 && editorAt > earlyEnd, "the editor helpers render only in the loaded page");
  assert.match(full.slice(earlyEnd), /disabled: !dirty,\s*onClick: save,/, "Save still lives in the loaded form");
});
