/**
 * AudioSupport — the collapsed overlay chip's keyboard path and drag guard.
 *
 *   node --test "tests/**\/*.test.mjs"
 *
 * (Do not write the recursive test glob unescaped in this header: the
 * star-slash inside it closes the block comment. See AGENTS.md.)
 *
 * The collapsed overlay used to be a <div>: a pointer-only drag handle with a
 * click listener, unreachable by Tab and unactivatable by Enter/Space, while
 * onKeyDown returns immediately in the collapsed state. It is now a real
 * <button type="button"> (aria-expanded / aria-controls, focus migrated to it
 * on collapse and to the play button on expand) that still drags — the
 * startPanelDrag guard has to exempt it or turning it into a button kills the
 * drag path.
 *
 * The overlay has no DOM stub in tests/, so these checks read the overlay and
 * stylesheet source (CRLF-normalized) and assert the contract that keeps the
 * button, the drag exemption and the focus hand-off from regressing.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.join(here, "..", "plugins", "AudioSupport");

// Windows checkouts used to hand CRLF to readFileSync; normalize so the
// assertions read the same source on every platform.
const read = (name) => readFileSync(path.join(pluginDir, name), "utf8").replace(/\r\n?/g, "\n");

const JS = read("AudioSupport.js");
const CSS = read("AudioSupport.css");

// ---------------------------------------------------------------------------
// Collapsed chip is a real button
// ---------------------------------------------------------------------------

test("the collapsed chip is a keyboard-operable button wired to the overlay", () => {
  assert.match(JS, /const OVERLAY_ID = "audio-support-overlay";/);
  assert.ok(!/const chip = document\.createElement\("div"\)/.test(JS), "the chip must not regress to a div");
  assert.match(JS, /const chip = document\.createElement\("button"\);/);
  assert.match(JS, /chip\.type = "button";/);
  assert.match(JS, /chip\.dataset\.dragThreshold = "true";/);
  assert.match(JS, /chip\.title = "Click to expand \\u00b7 Drag to move";/);
  assert.match(JS, /chip\.textContent = "\\u266a Audio";/);
  assert.match(JS, /chip\.setAttribute\("aria-expanded", "false"\);/);
  assert.match(JS, /chip\.setAttribute\("aria-controls", OVERLAY_ID\);/);
  assert.match(JS, /chip\.setAttribute\("aria-label", "Audio panel\. Expand panel\. Drag to move\."\);/);

  // The overlay root carries the id aria-controls points at and is a
  // programmatic focus fallback when no control can take focus.
  assert.match(JS, /overlayRoot\.id = OVERLAY_ID;/);
  assert.match(JS, /overlayRoot\.tabIndex = -1;/);
});

test("expanding uses the chip's native click and reuses the cached scene/audio", () => {
  // Native activation fires click for Enter and Space; no keydown handling is
  // added for expand, and onKeyDown keeps its collapsed early return.
  assert.match(JS, /chip\.addEventListener\("click", function \(e\) \{[\s\S]*?state\.collapsed = false;[\s\S]*?pendingFocus = "panel";[\s\S]*?saveNow\(\);/);
  assert.match(JS, /if \(p && cachedScene && cachedAudioFile\) \{\s*renderExpanded\(overlayRoot, cachedScene, cachedAudioFile\);/);
  assert.match(
    JS,
    /if \(!audioEl \|\| overlayRoot\.classList\.contains\("audio-support-overlay--collapsed"\)\) return;/,
    "onKeyDown keeps its collapsed early return"
  );

  // Collapsed layout invariants survive the element swap.
  const collapsedStart = JS.indexOf("function renderCollapsed(panel) {");
  assert.ok(collapsedStart !== -1, "renderCollapsed exists");
  const collapsedBody = JS.slice(collapsedStart, JS.indexOf("function renderExpanded(", collapsedStart));
  assert.match(collapsedBody, /panel\.classList\.add\("audio-support-overlay--collapsed"\);/);
  assert.match(collapsedBody, /panel\.style\.top = state\.panelPos\.top \+ "px";/);
  assert.match(collapsedBody, /panel\.style\.right = state\.panelPos\.right \+ "px";/);
  assert.match(collapsedBody, /panel\.style\.left = "auto";/);
  assert.match(collapsedBody, /panel\.style\.bottom = "auto";/);
});

// ---------------------------------------------------------------------------
// Focus migration — collapse to the chip, expand to the play button
// ---------------------------------------------------------------------------

test("focus moves to the chip on collapse and to the play button on expand", () => {
  // The only two focus intents: header Collapse button -> chip, chip -> panel.
  const intents = (JS.match(/pendingFocus = "[a-z]+";/g) || []).sort();
  assert.deepEqual(intents, ['pendingFocus = "chip";', 'pendingFocus = "panel";']);

  // Header Collapse: user-triggered, so it asks for the chip.
  assert.match(
    JS,
    /closeBtn\.addEventListener\("click", function \(\) \{\s*state\.collapsed = true;[\s\S]*?pendingFocus = "chip";\s*saveNow\(\);\s*renderCollapsed\(overlayRoot\);/,
    "the Collapse button hands focus to the new chip"
  );

  // renderCollapsed consumes the intent after appending the chip.
  assert.match(
    JS,
    /const shouldFocusChip = pendingFocus === "chip";\s*pendingFocus = null;\s*if \(shouldFocusChip\) focusElement\(chip\);/,
    "the chip takes focus when collapsing from inside the panel"
  );

  // renderExpanded consumes the intent: play button first, then the first
  // enabled control, then the overlay root (panel) itself.
  assert.match(
    JS,
    /const shouldFocusPanel = pendingFocus === "panel";\s*pendingFocus = null;\s*if \(shouldFocusPanel\) \{[\s\S]*?built\.playBtn[\s\S]*?panel\.querySelector\("button:not\(\[disabled\]\), input:not\(\[disabled\]\)"\)[\s\S]*?panel;[\s\S]*?focusElement\(target\);/,
    "expanding puts focus on the play button (or the overlay fallback)"
  );
  assert.match(JS, /function focusElement\(el\) \{[\s\S]*?el\.focus\(\{ preventScroll: true \}\);/);

  // Initial mount passes through the same renderers with pendingFocus null
  // and never asks either one to grab focus from the page.
  const setupStart = JS.indexOf("async function setupPanel(playerEl)");
  assert.ok(setupStart !== -1, "setupPanel exists");
  const setupBody = JS.slice(setupStart, JS.indexOf("function tryInject()", setupStart));
  assert.ok(!/pendingFocus\s*=/.test(setupBody), "setupPanel never sets a focus intent");
  assert.match(setupBody, /if \(state\.collapsed\) \{\s*renderCollapsed\(overlayRoot\);/);

  // Teardown clears both one-shot flags so a stale intent cannot leak into
  // the next scene's overlay.
  const teardownStart = JS.indexOf("function teardownOverlay()");
  assert.ok(teardownStart !== -1, "teardownOverlay exists");
  const teardownBody = JS.slice(teardownStart, JS.indexOf("async function setupPanel", teardownStart));
  assert.match(teardownBody, /pendingFocus = null;\s*suppressNextClick = false;/);
});

// ---------------------------------------------------------------------------
// Drag path — chip button is exempt from the guard, other buttons are not
// ---------------------------------------------------------------------------

test("startPanelDrag exempts only the chip button and keeps the drag semantics", () => {
  assert.match(
    JS,
    /const pressed = e\.target\.closest\("button"\) \|\| e\.target\.closest\("input"\);\s*if \(pressed && !pressed\.classList\.contains\("audio-support-overlay__chip"\)\) return;/,
    "the button guard excludes the chip and still rejects every other button/input"
  );
  assert.match(JS, /if \(e\.button !== undefined && e\.button !== 0\) return;/);
  assert.match(JS, /suppressNextClick = false;\s*e\.preventDefault\(\);/, "a fresh press clears stale suppression");
  assert.match(JS, /const threshold = e\.currentTarget\.dataset && e\.currentTarget\.dataset\.dragThreshold === "true";/);
  assert.match(JS, /if \(threshold && !dragMoved\) \{\s*if \(Math\.hypot\(dx, dy\) < 5\) return;\s*dragMoved = true;/, "the 5px click/drag threshold stays");
  assert.match(JS, /if \(dragMoved\) \{\s*\/\/ The click the browser fires[\s\S]*?suppressNextClick = true;\s*saveNow\(\);/, "a real drag suppresses the click after pointerup");
});

test("a drag never expands the panel, but a short click and keyboard activation do", () => {
  assert.match(
    JS,
    /if \(suppressNextClick && e\.detail !== 0\) \{\s*suppressNextClick = false;\s*return;/,
    "the post-drag click is eaten while keyboard activation (detail 0) is not"
  );
  // The chip is the only startPanelDrag binding, and its pointerdown listener
  // still uses the shared drag function.
  assert.match(JS, /chip\.addEventListener\("pointerdown", startPanelDrag\);/);
  assert.match(
    JS,
    /function onEnd\(\) \{[\s\S]*?if \(dragMoved\) \{[\s\S]*?suppressNextClick = true;/,
    "the drag end sets the suppression flag only after real movement"
  );
});

// ---------------------------------------------------------------------------
// Stylesheet — button chrome reset and a visible focus ring
// ---------------------------------------------------------------------------

test("the chip button resets browser chrome and has a visible focus ring", () => {
  assert.match(
    CSS,
    /\.audio-support-overlay__chip \{[\s\S]*?appearance: none;[\s\S]*?margin: 0;[\s\S]*?padding: 0;[\s\S]*?border: 0;[\s\S]*?background: none;[\s\S]*?font: inherit;/,
    "button defaults are cleared so the chip keeps its inline text look"
  );
  assert.match(CSS, /\.audio-support-overlay__chip \{[\s\S]*?cursor: move;[\s\S]*?touch-action: none;/, "drag cursor and touch-action survive");
  // AS-5: the ring reads the accent token instead of naming a colour, and the
  // same ring is restated for every control in the overlay at the end of the
  // sheet (the overlay and the dock share --as-accent).
  assert.match(
    CSS,
    /\.audio-support-overlay__chip:focus-visible \{\s*outline: 2px solid var\(--as-accent\);\s*outline-offset: 2px;/,
    "keyboard focus is visible"
  );
  assert.match(
    CSS,
    /\.audio-support-overlay :focus-visible,\s*\.audio-support-dock :focus-visible \{\s*outline: 2px solid var\(--as-accent\);\s*outline-offset: 2px;/,
    "every control in the overlay and the dock gets the same ring"
  );
  assert.match(
    CSS,
    /--as-accent: var\(--ca-arc, var\(--bs-primary, #6ee7ff\)\);/,
    "the ring follows the theme signal, then the host primary, then the cyan the player was drawn with"
  );
  assert.match(CSS, /\.audio-support-overlay:focus \{\s*outline: none;/, "the overlay root focus fallback draws no box");

  // The root is the only rule allowed to remove the outline: a control without
  // one is a control a keyboard cannot see. Comments sit above that rule, so
  // they have to come off before the selector is read.
  const withoutComments = CSS.replace(/\/\*[\s\S]*?\*\//g, "");
  const removals = [...withoutComments.matchAll(/^([^{}]*?):focus\s*\{\s*outline: none;/gm)].map((m) => m[1].trim());
  assert.deepEqual(removals, [".audio-support-overlay"], "no control loses its outline");
});
