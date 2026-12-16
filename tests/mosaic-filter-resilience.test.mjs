/**
 * MosaicFilter — panic-screen re-homing/focus/exit, and destructive/save safety.
 *
 *   node --test "tests/**\/*.test.mjs"
 *
 * (Do not write the recursive test glob unescaped in this header: the
 * star-slash inside it closes the block comment. See AGENTS.md.)
 *
 * The overlay's behavior is exercised with a stub DOM in the sibling suites;
 * these checks read the real source/CSS (CRLF-normalized) for the parts that
 * are only meaningful in a real browser/fullscreen:
 *
 *   MF-1  The panic screen mounts inside document.fullscreenElement when one
 *         exists (a body sibling does not paint in fullscreen), is re-homed on
 *         fullscreenchange, takes focus with tabindex=-1, inerts siblings,
 *         restores prior focus, exits on Escape, and has a visible Back button
 *         for touch/keyboard users.
 *   MF-2  Clear preset / Reset need a two-step inline confirmation (5 s), and
 *         persistConfig() resolves a real boolean through a serialized queue;
 *         failed destructive writes roll config/source/layer back instead of
 *         leaving memory ahead of the server.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.join(here, "..", "plugins", "MosaicFilter");

// Windows checkouts used to hand CRLF to readFileSync; normalize so the
// assertions are identical on every platform.
const read = (name) => readFileSync(path.join(pluginDir, name), "utf8").replace(/\r\n?/g, "\n");

const JS = read("MosaicFilter.js");
const CSS = read("MosaicFilter.css");

function sliceBetween(source, startNeedle, endNeedle) {
  const start = source.indexOf(startNeedle);
  assert.ok(start !== -1, startNeedle + " exists");
  const end = source.indexOf(endNeedle, start);
  assert.ok(end !== -1, endNeedle + " follows " + startNeedle);
  return source.slice(start, end);
}

// ---------------------------------------------------------------------------
// MF-1 — panic screen host, focus, inert background, exits
// ---------------------------------------------------------------------------

test("the panic screen mounts inside the fullscreen element when one exists", () => {
  assert.match(JS, /function panicHost\(\) \{\s*return document\.fullscreenElement \|\| document\.body;\s*\}/);
  const toggle = sliceBetween(JS, "function togglePanicScreen() {", "function render() {");
  assert.match(toggle, /panicEl = buildPanicScreen\(\);\s*const host = panicHost\(\);\s*host\.appendChild\(panicEl\);/);
  assert.ok(!/document\.body\.appendChild\(panicEl\)/.test(JS), "the panic screen is never appended straight to body");
  assert.match(toggle, /setPanicBackgroundInert\(host\);/, "background siblings are inerted in the host it actually mounts in");
});

test("fullscreenchange re-homes an active panic screen and keeps it visible/focused", () => {
  const handler = sliceBetween(JS, 'document.addEventListener("fullscreenchange"', "// Safety net for a pill drag");
  assert.match(handler, /if \(panicActive && panicEl\) \{\s*const host = panicHost\(\);\s*if \(panicEl\.parentElement !== host\) \{\s*if \(panicEl\.parentElement\) panicEl\.parentElement\.removeChild\(panicEl\);\s*host\.appendChild\(panicEl\);\s*\}/);
  assert.match(handler, /setPanicBackgroundInert\(host\);/);
  assert.match(handler, /focusPanicEl\(\);/);
  assert.ok(handler.indexOf("panicActive") < handler.indexOf("if (!player) return;"), "panic re-homing runs even when no player is mounted");
});

test("the panic dialog takes focus and restores the previously focused control", () => {
  const build = sliceBetween(JS, "function buildPanicScreen() {", "function togglePanicScreen() {");
  assert.match(build, /root\.setAttribute\("role", "dialog"\);/);
  assert.match(build, /root\.setAttribute\("aria-modal", "true"\);/);
  assert.match(build, /root\.setAttribute\("tabindex", "-1"\);/);

  const toggle = sliceBetween(JS, "function togglePanicScreen() {", "function render() {");
  assert.match(
    toggle,
    /const active = document\.activeElement;\s*panicPrevFocus =\s*active && active !== document\.body && typeof active\.focus === "function" \? active : null;/,
    "only a focusable previously-active element is remembered"
  );
  assert.match(toggle, /focusPanicEl\(\);/, "focus moves to the dialog after mount");
  assert.match(
    sliceBetween(JS, "function focusPanicEl() {", "function buildPanicScreen() {"),
    /panicEl\.focus\(\{ preventScroll: true \}\);[\s\S]*?panicEl\.focus\(\);/,
    "focusPanicEl tries preventScroll and falls back"
  );

  const close = sliceBetween(toggle, "if (panicActive) {", "const video = getVideoElement();");
  assert.match(close, /const prevFocus = panicPrevFocus;/);
  assert.match(close, /restorePanicBackground\(\);/);
  assert.match(close, /if \(prevFocus && prevFocus\.isConnected !== false && typeof prevFocus\.focus === "function"\)/);
  assert.match(close, /prevFocus\.focus\(\{ preventScroll: true \}\);/);
});

test("siblings of the panic screen are inert/aria-hidden and restored on close", () => {
  const setInert = sliceBetween(JS, "function setPanicBackgroundInert(host) {", "function focusPanicEl() {");
  assert.match(setInert, /var siblings = host\.children;/);
  assert.match(setInert, /if \(!el \|\| el === panicEl\) continue;/, "never inert the dialog itself");
  assert.match(setInert, /el\.inert = true;/);
  assert.match(setInert, /el\.setAttribute\("inert", ""\)/);
  assert.match(setInert, /el\.setAttribute\("aria-hidden", "true"\)/);
  assert.match(setInert, /panicInerted\.push\(\{/, "previous values are recorded for restore");

  const restore = sliceBetween(JS, "function restorePanicBackground() {", "// Inert every sibling");
  assert.match(restore, /el\.inert = item\.inert;/);
  assert.match(restore, /if \(item\.inert\) el\.setAttribute\("inert", ""\)/);
  assert.match(restore, /el\.setAttribute\("aria-hidden", item\.ariaHidden\)/);
  assert.match(restore, /panicInerted = \[\];/);
});

test("Escape exits panic first and Back to top is a visible, clickable exit", () => {
  const keydown = sliceBetween(JS, 'document.addEventListener("keydown", function (e) {', "  // Re-position the regions on window resize");
  const panicEscape = keydown.indexOf('if (panicActive && e.key === "Escape")');
  const panicShortcut = keydown.indexOf("e.ctrlKey && e.shiftKey");
  const panelEscape = keydown.indexOf('e.key === "Escape" && panelOpen');
  assert.ok(panicEscape !== -1, "panic Escape guard exists");
  assert.ok(panicEscape < panicShortcut, "Escape is checked before the Ctrl+Shift+X shortcut");
  assert.ok(panicEscape < panelEscape, "and before the panel's own Escape close");
  assert.match(keydown, /if \(panicActive && e\.key === "Escape"\) \{\s*e\.preventDefault\(\);\s*togglePanicScreen\(\);\s*return;\s*\}/);

  const build = sliceBetween(JS, "function buildPanicScreen() {", "function togglePanicScreen() {");
  assert.match(build, /const back = document\.createElement\("button"\);/);
  assert.match(build, /back\.type = "button";/);
  assert.match(build, /back\.className = "mosaic-filter-panic__back";/);
  assert.match(build, /back\.textContent = "Back to top";/);
  assert.match(build, /back\.title = "Return to the previous view";/);
  assert.match(build, /back\.setAttribute\("aria-label", "Return to the previous view"\);/);
  assert.match(build, /back\.addEventListener\("click", function \(\) \{\s*togglePanicScreen\(\);\s*\}\);/);
  assert.ok(build.indexOf("back.addEventListener") < build.indexOf("root.appendChild(page)"), "the Back button is inside the article/page");
});

test("panic CSS suppresses the container ring and styles a visible Back focus ring", () => {
  assert.match(CSS, /\.mosaic-filter-panic:focus \{\s*outline: none;\s*\}/);
  assert.match(CSS, /\.mosaic-filter-panic__back \{[\s\S]*?background: none;[\s\S]*?border: 0;[\s\S]*?cursor: pointer;/);
  assert.match(CSS, /\.mosaic-filter-panic__back:focus-visible \{\s*outline: 2px solid #3366cc;[\s\S]*?outline-offset: 2px;/);
});

// ---------------------------------------------------------------------------
// MF-2 — two-step destructive confirmation and rollback on failed writes
// ---------------------------------------------------------------------------

test("destructive actions arm for 5 seconds and need a matching second click", () => {
  assert.match(JS, /const DESTRUCTIVE_CONFIRM_MS = 5000;/);
  assert.match(JS, /let pendingDestructive = null;/);

  const confirm = sliceBetween(JS, "function confirmDestructiveAction(action, prompt) {", "  // Remember which control had focus");
  assert.match(confirm, /if \(pendingDestructive && pendingDestructive\.action === action\) \{\s*if \(pendingDestructive\.timer\) clearTimeout\(pendingDestructive\.timer\);\s*pendingDestructive = null;\s*return true;/);
  assert.match(confirm, /pendingDestructive = \{\s*action: action,\s*timer: setTimeout\(function \(\) \{[\s\S]*?renderChrome\(\);\s*announce\("Confirmation expired"\);/);
  assert.match(confirm, /\}, DESTRUCTIVE_CONFIRM_MS\),/);
  assert.match(confirm, /renderChrome\(\);\s*announce\(prompt\);\s*return false;/, "first press only re-renders and announces the prompt");

  const clear = sliceBetween(JS, "function clearPendingDestructive(message) {", "/**\n   * Arm a destructive action");
  assert.match(clear, /if \(pendingDestructive\.timer\) clearTimeout\(pendingDestructive\.timer\);/);
  assert.match(clear, /pendingDestructive = null;/);
});

test("panel labels show Confirm clear / Confirm reset while armed", () => {
  const markup = sliceBetween(JS, "function panelMarkup() {", "// --- two-step destructive confirmation");
  assert.match(markup, /pendingDestructive && pendingDestructive\.action === "clear-preset" \? "Confirm clear" : "Clear preset"/);
  assert.match(markup, /pendingDestructive && pendingDestructive\.action === "reset-defaults" \? "Confirm reset" : "Reset"/);
  assert.match(markup, /Click again to confirm clearing this preset/);
  assert.match(markup, /Click again to confirm resetting /);
});

test("first press cannot execute the destructive branch", () => {
  const click = sliceBetween(JS, "function onChromeClick(e) {", "// The slider fires `input` continuously");
  assert.match(click, /case "clear-preset":\s*if \(!confirmDestructiveAction\("clear-preset", "Click again to confirm clearing this preset"\)\) break;\s*clearPresetConfirmed\(\);/, "Clear preset runs only after confirm returns true");
  assert.match(click, /case "reset-defaults": \{\s*if \(!selected\) break;\s*if \(!confirmDestructiveAction\("reset-defaults", "Click again to confirm resetting this filter"\)\) break;\s*resetDefaultsConfirmed\(selected\);/, "Reset runs only after confirm returns true");
  assert.ok(!/delete config\.scenePresets/.test(click), "the destructive mutation lives in the confirmed helper, not the click branch");
  assert.ok(!/resetFilter\(layer/.test(click), "resetFilter lives in the confirmed helper");
});

test("other actions, closing the panel, renders and teardown cancel an armed confirmation", () => {
  const click = sliceBetween(JS, "function onChromeClick(e) {", "// The slider fires `input` continuously");
  assert.match(
    click,
    /if \(\s*pendingDestructive &&\s*action !== "clear-preset" &&\s*action !== "reset-defaults"\s*\) \{\s*clearPendingDestructive\(\);\s*renderChrome\(\);\s*\}/,
    "any other click disarms and rebuilds the labels"
  );
  const setPanel = sliceBetween(JS, "function setPanelOpen(open) {", "function onDocumentPointerDown(e) {");
  assert.match(setPanel, /if \(!open\) clearPendingDestructive\(\);/);
  const render = sliceBetween(JS, "function render() {", "// Setup / teardown");
  assert.match(render, /if \(pendingDestructive\) clearPendingDestructive\(\);/);
  const teardown = sliceBetween(JS, "function teardown() {", "function mountOnPlayer() {");
  assert.match(teardown, /clearPendingDestructive\(\);/);
  assert.match(JS, /toastTimer = setTimeout\(function \(\) \{[\s\S]*?\}, 5000\);/, "toasts stay long enough to read a rollback/expiry notice");
});

test("persistConfig is a serialized queue that resolves a real boolean", () => {
  assert.match(JS, /let saveChain = Promise\.resolve\(true\);/);
  const persist = sliceBetween(JS, "function persistConfig() {", "async function saveNow() {");
  assert.match(persist, /const result = saveChain\.then\(function \(\) \{/);
  assert.match(persist, /return storage\.saveConfig\(config, function \(latest\) \{/, "the queued step reads the live config at execution time");
  assert.match(persist, /\.then\(function \(\) \{\s*return true;\s*\}\)/);
  assert.match(persist, /\.catch\(function \(err\) \{\s*console\.error\("MosaicFilter: failed to save configuration", err\);\s*return false;\s*\}\)/);
  assert.match(persist, /saveChain = result\.then\(function \(\) \{ return true; \}, function \(\) \{ return true; \}\);/);
  assert.match(persist, /return result;/);
  assert.ok(!/(?:let|var|const)\s+saving\b|\bsaving\s*=\s*(?:true|false)\b|\bpendingSave\s*=/.test(JS), "the old fire-and-forget coalescing flags are gone");
  assert.match(sliceBetween(JS, "async function saveNow() {", "async function resolveStudioId"), /return persistConfig\(\);/);
});

test("a failed clear-preset write restores config, source and layer before announcing failure", () => {
  const helper = sliceBetween(JS, "async function clearPresetConfirmed() {", "/** Reset the selected filter to defaults");
  assert.match(helper, /const configSnapshot = JSON\.parse\(JSON\.stringify\(config\)\);/);
  assert.match(helper, /const sourceSnapshot = context\.source;/);
  assert.match(helper, /delete config\.scenePresets\[String\(context\.sceneId\)\]/);
  assert.match(helper, /delete config\.studioPresets\[String\(context\.studioId\)\]/);
  assert.match(helper, /context\.source = presetSource\(/);
  assert.match(helper, /layer = resolveState\(config, context\.sceneId, context\.studioId\);/);
  assert.match(helper, /render\(\);/);
  assert.match(helper, /const ok = await persistConfig\(\);/);
  assert.match(
    helper,
    /if \(!ok\) \{\s*config = configSnapshot;\s*context\.source = sourceSnapshot;\s*layer = resolveState\(config, context\.sceneId, context\.studioId\);\s*render\(\);\s*announce\("Couldn't clear preset \\u2014 change rolled back"\);\s*return;\s*\}/,
    "rollback path restores everything and does not claim success"
  );
  assert.match(helper, /announce\("Preset cleared \\u00b7 " \+ sourceLabel\(\)\);/, "success announcement stays after the await");
});

test("a failed reset-defaults write restores config, source and layer before announcing failure", () => {
  const helper = sliceBetween(JS, "async function resetDefaultsConfirmed(selected) {", "function onChromeClick(e) {");
  assert.match(helper, /const configSnapshot = JSON\.parse\(JSON\.stringify\(config\)\);/);
  assert.match(helper, /const sourceSnapshot = context\.source;/);
  assert.match(helper, /const index = layer\.filters\.indexOf\(selected\);/);
  assert.match(helper, /const name = filterName\(selected, index < 0 \? 0 : index\);/);
  assert.match(helper, /resetFilter\(layer, selected\.id\);\s*render\(\);\s*const ok = await saveNow\(\);/);
  assert.match(
    helper,
    /if \(!ok\) \{\s*config = configSnapshot;\s*context\.source = sourceSnapshot;\s*layer = resolveState\(config, context\.sceneId, context\.studioId\);\s*render\(\);\s*announce\("Couldn't reset \\u2014 change rolled back"\);\s*return;\s*\}/,
    "rollback restores config/source/layer and announces failure"
  );
  assert.match(helper, /announce\(layer\.filters\.length > 1 \? name \+ " reset" : "Reset to defaults"\);/, "success announcement keeps its existing wording");
});
