/**
 * QuestingAdventurer — read-failure UX in Settings and save gate in overlay.
 *
 *   node --test "tests/**\/*.test.mjs"
 *
 * (Do not write the recursive test glob unescaped in this header: the
 * star-slash inside it closes the block comment. See AGENTS.md.)
 *
 * A storage read failure must not look like an empty configuration:
 *   - Settings used to catch the read error and `finish([], [], [])`, showing
 *     an empty editor whose next save would overwrite the stored rules. It
 *     now keeps `loaded` pending, stores `loadError`, shows role=alert + Retry
 *     and only renders the editor after a successful read.
 *   - The overlay's loadState() still degrades to defaults so playback is not
 *     blocked, but `stateReadFailed` now makes queueSave() refuse to write
 *     those defaults over the stored config until a load succeeds.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.join(here, "..", "plugins", "QuestingAdventurer");
const read = (name) => readFileSync(path.join(pluginDir, name), "utf8").replace(/\r\n?/g, "\n");

const SETTINGS = read("QuestingAdventurerSettings.js");
const OVERLAY = read("QuestingAdventurer.js");

function sliceBetween(source, startNeedle, endNeedle) {
  const start = source.indexOf(startNeedle);
  assert.ok(start !== -1, startNeedle + " exists");
  const end = source.indexOf(endNeedle, start);
  assert.ok(end !== -1, endNeedle + " follows " + startNeedle);
  return source.slice(start, end);
}

test("settings keeps loadError/reloadToken and a successful finish clears the error", () => {
  assert.match(SETTINGS, /const \[loadError, setLoadError\] = useState\(null\);/);
  assert.match(SETTINGS, /const \[reloadToken, setReloadToken\] = useState\(0\);/);

  const effect = sliceBetween(SETTINGS, "useEffect(function () {\n      let mounted = true;", "useEffect(function () {\n      if (editingId");
  assert.match(effect, /setLoadError\(null\);/, "the effect clears an old error when it starts");
  assert.match(effect, /\}, \[reloadToken\]\);/);

  const finishBody = sliceBetween(effect, "function finish(movesArr, triggersArr, bindingsArr) {", "(async function () {");
  assert.match(finishBody, /setLoadError\(null\);/);
  assert.match(finishBody, /setLoading\(false\);/);
  assert.ok(finishBody.indexOf("setLoadError(null);") < finishBody.indexOf("setLoading(false);"), "success clears the error before leaving Loading");
});

test("the settings catch sets loadError and never finishes with empty lists", () => {
  const effect = sliceBetween(SETTINGS, "useEffect(function () {\n      let mounted = true;", "useEffect(function () {\n      if (editingId");
  const catchBlock = sliceBetween(effect, "} catch (err) {", "})();");
  assert.match(catchBlock, /console\.error\("QuestingAdventurer settings: load failed:", err\);/);
  assert.match(catchBlock, /if \(!mounted\) return;/);
  assert.match(catchBlock, /setLoadError\(String\(\(err && err\.message\) \|\| err\)\);/);
  assert.match(catchBlock, /setLoading\(false\);/);
  assert.ok(!/finish\(\s*\[\],\s*\[\],\s*\[\]\s*\)\s*;/.test(catchBlock), "failure must not render empty arrays as a loaded config");
  assert.ok(!/finish\([^)]*\)\s*;/.test(catchBlock), "finish is only called for a successful read");
  assert.ok(!/latest(Moves|Triggers|TagBindings)\s*=/.test(catchBlock), "the module-level save seed stays untouched on failure");
});

test("Retry clears the error, returns to Loading and re-runs the mount effect", () => {
  const retry = sliceBetween(SETTINGS, "function retryLoad() {", "if (loading) {");
  assert.match(retry, /setLoadError\(null\);/);
  assert.match(retry, /setLoading\(true\);/);
  assert.match(retry, /setReloadToken\(function \(token\) \{ return token \+ 1; \}\);/);

  const render = sliceBetween(
    SETTINGS,
    "if (loading) {",
    'h("h3", { className: "questing-adventurer-settings__section-header" }, "Triggers")'
  );
  const loadingAt = render.indexOf("if (loading) {");
  const errorAt = render.indexOf("if (loadError) {");
  const partnerAt = render.indexOf("if (partnerMode) {");
  assert.ok(loadingAt === 0 && errorAt > loadingAt && partnerAt > errorAt, "Loading, then loadError, then partner mode; the editor is after all three");
  const errorBranch = sliceBetween(render, "if (loadError) {", "if (partnerMode) {");
  assert.match(errorBranch, /className: "questing-adventurer-settings"[\s\S]*?questing-adventurer-settings__header[\s\S]*?"Questing Adventurer"/, "error page keeps the title");
  assert.match(errorBranch, /role: "alert"/);
  assert.match(errorBranch, /"Couldn't load triggers: " \+ loadError/);
  assert.match(errorBranch, /type: "button",\s*className: "questing-adventurer-settings__error-retry",\s*onClick: retryLoad,\s*\}, "Retry"/, "a real Retry button calls retryLoad");
  assert.ok(!/renderTrigger|renderMoveLibrary|footer/.test(errorBranch), "the editor is not rendered while loadError is set");
  assert.match(render.slice(loadingAt, errorAt), /role: "status"/, "Loading is announced as a status");
});

test("settings callers keep storage failures inside try/catch", () => {
  // loadKey("deal") is inside the main try; saveKey("deal") has its own catch.
  const mountEffect = sliceBetween(
    SETTINGS,
    "useEffect(function () {\n      let mounted = true;",
    "useEffect(function () {\n      if (editingId"
  );
  const mount = sliceBetween(mountEffect, "(async function () {", "})();");
  assert.match(mount, /await storage\.loadKey\("deal", DEAL_CS_KEY\)/);
  assert.match(mount, /\} catch \(err\) \{/);
  assert.match(sliceBetween(SETTINGS, "async function createDeal()", "async function copyDealLink"), /try \{[\s\S]*?await storage\.saveKey\("deal"/);
  // saveHardware used to read loadConfig before its try; a rejection was unhandled.
  const saveHardware = sliceBetween(SETTINGS, "async function saveHardware() {", "function testHardware() {");
  assert.match(saveHardware, /try \{\s*const stored = \(await storage\.loadConfig\(\)\) \|\| \{\};/, "saveHardware loads inside its try/catch");
  assert.ok(saveHardware.indexOf("try {") < saveHardware.indexOf("storage.loadConfig()"));
});

test("overlay loadState tracks read failure and queueSave refuses to write defaults", () => {
  assert.match(OVERLAY, /let stateReadFailed = false;/, "module-level read-failure latch exists");

  const loadState = sliceBetween(OVERLAY, "async function loadState() {", "async function queueSave() {");
  const tryBody = sliceBetween(loadState, "try {", "} catch (err) {");
  assert.match(tryBody, /stateReadFailed = false;/, "a successful load clears the latch");
  const catchBody = loadState.slice(loadState.indexOf("} catch (err) {"));
  assert.match(catchBody, /stateReadFailed = true;/);
  assert.match(catchBody, /console\.error\("QuestingAdventurer: failed to load configuration:", err\);/);

  const queueSave = sliceBetween(OVERLAY, "async function queueSave() {", "function findNode(id)");
  assert.match(
    queueSave,
    /^async function queueSave\(\) \{\s*if \(stateReadFailed\) \{\s*\/\/[\s\S]*?console\.warn\("QuestingAdventurer: configuration not loaded; save skipped"\);\s*saving = false;\s*pendingSave = false;\s*return;\s*\}/,
    "the save gate runs first and resets the save flags"
  );
  assert.ok(queueSave.indexOf("if (stateReadFailed)") < queueSave.indexOf("storage.saveConfig("), "the refusal precedes storage.saveConfig");
  assert.match(queueSave, /storage\.saveConfig\(\{/, "normal saves still call storage.saveConfig");
});
