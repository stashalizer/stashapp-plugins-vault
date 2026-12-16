/**
 * AudioSupport — failure-state, keyboard-scope and teardown regressions.
 *
 *   node --test "tests/**\/*.test.mjs"
 *
 * (Do not write the recursive test glob unescaped in this header: the
 * star-slash inside it closes the block comment. See AGENTS.md.)
 *
 * Three P1 failure modes, all invisible to the existing suites (which cover
 * the shared link model and the collapsed chip):
 *
 *   1. Init failure stuck on Loading forever: the settings page's early
 *      return `if (loading || !config)` ran before the `error` branch, and
 *      the init catch never set `config`, so the ErrorBox was dead code.
 *      Now loading is checked first, `!config && error` renders a real error
 *      page with Retry, and Retry restarts the whole init effect.
 *   2. Global keydown hijack: onKeyDown only skipped text fields and
 *      preventDefault'ed Space and all four arrows everywhere. It now passes
 *      through interactive targets, modified keys, already-handled events
 *      and auto-repeat, and only owns arrow keys while focus is inside the
 *      overlay (on the root or a non-interactive descendant).
 *   3. Double audio on SPA navigation: detachToDock() starts a second
 *      <audio> on the dock while teardownOverlay() only detached the old
 *      overlay node without pausing/unloading its stream. Teardown now stops
 *      the overlay's own audioEl first and leaves dockAudio alone.
 *
 * No DOM stub here: the assertions read the real sources/CSS (CRLF-normalized)
 * for the shape and ordering of those paths.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.join(here, "..", "plugins", "AudioSupport");

// Windows checkouts used to hand CRLF to readFileSync; normalize so the
// assertions are identical on every platform.
const read = (name) => readFileSync(path.join(pluginDir, name), "utf8").replace(/\r\n?/g, "\n");

const JS = read("AudioSupport.js");
const SETTINGS_JS = read("AudioSupportSettings.js");
const SETTINGS_CSS = read("AudioSupportSettings.css");

function sliceBetween(source, startNeedle, endNeedle) {
  const start = source.indexOf(startNeedle);
  assert.ok(start !== -1, startNeedle + " exists");
  const end = source.indexOf(endNeedle, start);
  assert.ok(end !== -1, endNeedle + " follows " + startNeedle);
  return source.slice(start, end);
}

// ---------------------------------------------------------------------------
// 1. Settings initialisation: retryable, never stuck on Loading
// ---------------------------------------------------------------------------

test("loading and error states are announced to assistive tech", () => {
  assert.match(
    SETTINGS_JS,
    /function Loading\(\) \{\s*return h\("div", \{ className: "audio-support-settings__loading", role: "status" \}, "Loading\\u2026"\);/,
    "Loading is a status region"
  );
  assert.match(
    SETTINGS_JS,
    /function ErrorBox\(props\) \{\s*return h\("div", \{ className: "audio-support-settings__error", role: "alert" \}, props\.message\);/,
    "ErrorBox is an alert"
  );
});

test("init is driven by a retry token and keeps mounted guards", () => {
  const page = sliceBetween(SETTINGS_JS, "function AudioSupportSettingsPage()", "// Route + launcher + top-nav registration");

  assert.match(page, /const \[reloadToken, setReloadToken\] = useState\(0\);/, "a retry token drives the effect");
  assert.match(page, /async function init\(\) \{/, "the full init runs inside the effect");
  assert.match(page, /\}, \[reloadToken\]\);/, "the init effect re-runs when the token changes");
  assert.match(page, /return function \(\) \{ mounted = false; \};/, "mounted cleanup is kept");
  assert.match(page, /setError\(null\);/, "the effect clears a previous error before starting");
  assert.match(page, /if \(!mounted\) return;/, "setState is guarded after every await");
  assert.match(page, /console\.error\("AudioSupport settings: init failed", err\);[\s\S]*?setError\(String\(\(err && err\.message\) \|\| err\)\);[\s\S]*?setLoading\(false\);/, "the catch surfaces the failure instead of swallowing it");

  // The retry handler resets the error, returns to Loading and bumps the token.
  assert.match(
    page,
    /function retryInit\(\) \{[\s\S]*?setError\(null\);[\s\S]*?setLoading\(true\);[\s\S]*?setReloadToken\(function \(token\) \{ return token \+ 1; \}\);/,
    "Retry clears the old error, shows Loading and re-runs init"
  );

  // The full init chain is still present (config, configuration, tag, scenes).
  // AS-7: the library-wide count is no longer part of it — it is fetched when
  // the Generate tab (the only place that shows it) is opened.
  for (const step of ["await loadConfig()", "await queryConfiguration()", "await findTagByName(cfg.audioTagName)", "await findAudioScenes(existingTag.id)"]) {
    assert.ok(page.includes(step), "init still runs " + step);
  }
  assert.equal(page.includes("await loadSceneCounts"), false, "init does not count the whole library any more");
  assert.match(
    page,
    /if \(activeTab !== "generate" \|\| sceneCounts !== null \|\| !tag\) return undefined;/,
    "the count is fetched when the tab that shows it is opened"
  );
});

test("the render order checks loading first, then shows an error page with Retry", () => {
  const page = sliceBetween(SETTINGS_JS, "function AudioSupportSettingsPage()", "// Route + launcher + top-nav registration");

  assert.ok(!/if \(loading \|\| !config\)\s*\{/.test(page), "the old combined early return is gone");

  const loadingAt = page.indexOf("if (loading) {");
  const errorAt = page.indexOf("if (!config && error) {");
  const bareConfigAt = page.indexOf("if (!config) {");
  assert.ok(loadingAt !== -1, "loading is checked");
  assert.ok(errorAt !== -1 && errorAt > loadingAt, "!config && error is checked after loading");
  assert.ok(bareConfigAt > errorAt, "the bare !config fallback cannot swallow the error state");

  const errorBranch = sliceBetween(page, "if (!config && error) {", "if (!config) {");
  assert.match(errorBranch, /h\("h1", \{ className: "audio-support-settings__header" \}, "Audio Support"\)/, "the error state keeps the page header");
  assert.match(errorBranch, /h\(ErrorBox, \{ message: error \}\)/, "the error message is rendered with ErrorBox");
  assert.match(errorBranch, /type: "button", className: "audio-support-settings__retry", onClick: retryInit/, "a real Retry button triggers the retry");
  assert.match(errorBranch, /"Retry"/);
});

test("the loaded page also offers Retry when a later init step fails", () => {
  const page = sliceBetween(SETTINGS_JS, "function AudioSupportSettingsPage()", "// Route + launcher + top-nav registration");
  const main = sliceBetween(page, "error\n        ? h(", "message\n        ? h(");
  assert.match(main, /className: "audio-support-settings__error-row"/);
  assert.match(main, /h\(ErrorBox, \{ message: error \}\)/);
  assert.match(main, /className: "audio-support-settings__retry", onClick: retryInit/);
});

test("the Retry button is styled and has a visible keyboard focus ring", () => {
  assert.match(SETTINGS_CSS, /\.audio-support-settings__error-row \{[\s\S]*?flex-direction: column;/);
  assert.match(SETTINGS_CSS, /\.audio-support-settings__retry \{[\s\S]*?cursor: pointer;/);
  // AS-5: one ring for every control on the page (the per-control rule this
  // used to assert was removed with the rest of the one-off focus outlines).
  assert.match(
    SETTINGS_CSS,
    /\.audio-support-settings :focus-visible \{\s*outline: 2px solid var\(--as-accent\);\s*outline-offset: 2px;/,
    "every control on the page draws the accent ring, Retry included"
  );
  assert.match(
    SETTINGS_CSS,
    /--as-accent: var\(--ca-arc, var\(--bs-primary, #137cbd\)\);/,
    "and the accent is the theme signal, then the host primary, then the stock blue"
  );
  assert.doesNotMatch(SETTINGS_CSS, /outline:\s*none/, "nothing on this page removes the focus outline");
});

// ---------------------------------------------------------------------------
// 2. Global keydown scope
// ---------------------------------------------------------------------------

test("keydown guards run before any shortcut and cover interactive targets", () => {
  const helper = sliceBetween(JS, "function isInteractiveTarget(el) {", "function overlayOwnsArrowKeys()");
  for (const token of ["input", "textarea", "select", "button", "a[href]", "[contenteditable]", '[role="button"]', '[role="slider"]', '[role="link"]']) {
    assert.ok(helper.includes(token), "isInteractiveTarget covers " + token);
  }
  assert.ok(!helper.includes("tabindex"), "the overlay root (tabindex=-1) is not treated as an interactive target");

  const keydown = sliceBetween(JS, "function onKeyDown(e) {", "let keyboardInstalled");
  assert.match(keydown, /if \(e\.defaultPrevented \|\| e\.ctrlKey \|\| e\.metaKey \|\| e\.altKey\) return;/, "handled and modified keys pass through");
  assert.match(keydown, /if \(!audioEl \|\| overlayRoot\.classList\.contains\("audio-support-overlay--collapsed"\)\) return;/, "collapsed early return stays");
  assert.match(keydown, /if \(isEditingText\(\) \|\| isInteractiveTarget\(e\.target\)\) return;/, "text fields and interactive controls keep their keys");
  assert.match(keydown, /if \(e\.repeat\) return;/, "key auto-repeat is ignored");

  const guardsDone = keydown.indexOf("if (e.repeat) return;");
  assert.ok(keydown.indexOf("defaultPrevented") < guardsDone);
  assert.ok(keydown.indexOf("isInteractiveTarget(e.target)") < guardsDone);
  assert.ok(guardsDone < keydown.indexOf('case " "'), "Space is handled only after every guard");
  assert.match(keydown, /case " ":\s*case "Spacebar":\s*e\.preventDefault\(\);/, "Space still toggles playback once the guards pass");

  for (const letter of ["m", "l", "k", "n", "p", "r"]) {
    assert.ok(keydown.includes('case "' + letter + '":'), "single-letter shortcut " + letter + " stays inside the guarded switch");
  }
});

test("arrow keys are owned only while focus is inside the overlay and not on a control", () => {
  const helper = sliceBetween(JS, "function overlayOwnsArrowKeys() {", "function onKeyDown(e) {");
  assert.match(helper, /if \(active === overlayRoot\) return true;/, "the overlay root can take arrows itself");
  assert.match(helper, /if \(overlayRoot\.contains\(active\)\) return !isInteractiveTarget\(active\);/, "a non-interactive descendant inside the overlay counts");
  assert.match(helper, /if \(!active \|\| !overlayRoot\) return false;/);
  assert.match(helper, /return false;/);

  const keydown = sliceBetween(JS, "function onKeyDown(e) {", "let keyboardInstalled");
  assert.match(keydown, /const ownsArrows = overlayOwnsArrowKeys\(\);/, "ownership is evaluated once per keydown");
  for (const key of ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]) {
    assert.match(
      keydown,
      new RegExp('case "' + key + '":\\s*if \\(!ownsArrows\\) return;\\s*e\\.preventDefault\\(\\);'),
      key + " must bail out before preventDefault when the overlay does not own arrows"
    );
  }
  assert.equal((keydown.match(/if \(!ownsArrows\) return;/g) || []).length, 4, "all four arrow cases are gated");
});

// ---------------------------------------------------------------------------
// 3. Teardown stops the overlay's own audio before detaching it
// ---------------------------------------------------------------------------

test("teardownOverlay pauses and unloads audioEl before removing the overlay", () => {
  const teardown = sliceBetween(JS, "function teardownOverlay() {", "async function setupPanel");

  const pauseAt = teardown.indexOf("audioEl.pause()");
  const removeSrcAt = teardown.indexOf('audioEl.removeAttribute("src")');
  const loadAt = teardown.indexOf("audioEl.load()");
  const removeRootAt = teardown.indexOf("removeChild(overlayRoot)");
  assert.ok(pauseAt !== -1, "audioEl.pause() is called");
  assert.ok(removeSrcAt > pauseAt, "src is removed after pausing");
  assert.ok(loadAt > removeSrcAt, "load() resets the element after src removal");
  assert.ok(removeRootAt > loadAt, "the overlay is detached only after the old audio is stopped");

  // Existing cleanup order stays in front of the stop block.
  const endActivityAt = teardown.indexOf("endActivity()");
  const sleepTimerAt = teardown.indexOf("clearTimeout(sleepTimerId)");
  const keyboardAt = teardown.indexOf("removeKeyboardListeners()");
  assert.ok(endActivityAt !== -1 && endActivityAt < sleepTimerAt, "endActivity stays first");
  assert.ok(sleepTimerAt < keyboardAt, "timer cleanup stays before keyboard cleanup");
  assert.ok(keyboardAt < pauseAt, "keyboard cleanup stays before stopping the element");

  // Only the overlay element is touched; the dock element keeps playing.
  assert.ok(!/dockAudio\s*\./.test(teardown), "teardown must not touch dockAudio");
  assert.match(teardown, /if \(audioEl\) \{/, "the stop is scoped to audioEl");
});
