/**
 * QuestingAdventurer — legibility floor, focus survival and keyboard access.
 *
 *   node --test "tests/**\/*.test.mjs"
 *
 * (Do not write the recursive test glob unescaped in this header: the
 * star-slash inside it closes the block comment. See AGENTS.md.)
 *
 * The existing suite drives the shared tag-binding model. The overlay itself
 * is a browser IIFE on `window.csLib` with no DOM stub here, so these checks
 * read the overlay/CSS source and compute the numbers that were wrong:
 *
 *   - QA-1: the panel tint over a pure white frame is all the text sits on.
 *     At the old 0.6 floor the tertiary text was 2.41:1. The floor is now
 *     MIN_OPACITY, every load/save path clamps to it, and all three text
 *     tiers must clear 4.5:1 at that floor (computed below from the parsed
 *     tokens and constants, so lowering either side fails the test).
 *   - QA-2: render() wipes the panel and rebuilds it; focus and scroll are
 *     captured and restored, rename and keyboard reorder are real buttons
 *     with wired actions, and boundary reorder buttons hand focus to the
 *     opposite direction instead of dropping it on <body>.
 *   - QA-3: the collapsed chip is a real <button> (aria-expanded /
 *     aria-controls / Tab / Enter / Space), and startPanelDrag still lets it
 *     drag — the regression that turning it into a button would introduce.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.join(here, "..", "plugins", "QuestingAdventurer");

// Windows checkouts used to hand CRLF to readFileSync; normalize so the
// source assertions are identical on every platform.
const read = (name) => readFileSync(path.join(pluginDir, name), "utf8").replace(/\r\n?/g, "\n");

const JS = read("QuestingAdventurer.js");
const SETTINGS_JS = read("QuestingAdventurerSettings.js");
const CSS = read("QuestingAdventurer.css");

// ---------------------------------------------------------------------------
// WCAG helpers — the text is alpha over a tint over a white frame, so every
// layer is composited before the ratio is measured.
// ---------------------------------------------------------------------------

const blend = (fg, bg, alpha) => fg.map((value, i) => value * alpha + bg[i] * (1 - alpha));

function luminance(rgb) {
  const channels = rgb.map((value) => {
    const v = value / 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const hexToRgb = (hex) => [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16));

function jsNumber(source, name) {
  const match = source.match(new RegExp("const " + name + " = ([0-9.]+);"));
  assert.ok(match, name + " is declared as a numeric literal");
  return Number(match[1]);
}

// ---------------------------------------------------------------------------
// QA-1 — opacity floor and text contrast
// ---------------------------------------------------------------------------

test("the opacity floor keeps all three text tiers at 4.5:1 over a white frame", () => {
  const MIN = jsNumber(JS, "MIN_OPACITY");
  const DEFAULT = jsNumber(JS, "DEFAULT_OPACITY");

  assert.ok(MIN >= 0.68, "the floor may not drop below the 0.68 legibility floor, got " + MIN);
  assert.ok(DEFAULT >= MIN, "the default sits at or above the floor");
  assert.equal(jsNumber(SETTINGS_JS, "MIN_OPACITY"), MIN, "the settings page mirrors the floor");
  assert.equal(jsNumber(SETTINGS_JS, "DEFAULT_OPACITY"), DEFAULT, "the settings page mirrors the default");

  const token = (name) => {
    const match = CSS.match(
      new RegExp("--" + name + ":\\s*rgba\\(\\s*([0-9]+),\\s*([0-9]+),\\s*([0-9]+),\\s*([0-9.]+)\\s*\\);")
    );
    assert.ok(match, "--" + name + " is declared as rgba(r, g, b, a)");
    return { rgb: [Number(match[1]), Number(match[2]), Number(match[3])], alpha: Number(match[4]) };
  };
  const text2 = token("qa-text-2");
  const text3 = token("qa-text-3");
  const primaryHex = CSS.match(/--qa-text:\s*(#[0-9a-f]{6});/);
  assert.ok(primaryHex, "--qa-text is a hex colour");

  // The CSS fallback must track the JS default, or the paint before the
  // overlay writes --qa-bg-alpha would disagree with the slider.
  const fallback = CSS.match(/rgba\(13,\s*16,\s*21,\s*var\(--qa-bg-alpha,\s*([0-9.]+)\)\)/);
  assert.ok(fallback, "the panel tint reads --qa-bg-alpha with a CSS fallback");
  assert.equal(Number(fallback[1]), DEFAULT, "the CSS fallback equals DEFAULT_OPACITY");

  // Worst case: the panel over a pure white frame, at the minimum alpha.
  const backdrop = blend([13, 16, 21], [255, 255, 255], MIN);
  const tiers = [
    ["primary", hexToRgb(primaryHex[1]), 1],
    ["secondary", text2.rgb, text2.alpha],
    ["tertiary", text3.rgb, text3.alpha],
  ];
  for (const [label, rgb, alpha] of tiers) {
    const ratio = contrast(blend(rgb, backdrop, alpha), backdrop);
    assert.ok(
      ratio >= 4.5,
      label + " text is " + ratio.toFixed(2) + ":1 at MIN_OPACITY over white (needs 4.5:1)"
    );
  }
});

test("every opacity path clamps to the floor instead of reintroducing 0.6", () => {
  // Slider range and its input handler.
  assert.match(JS, /opacitySlider\.min = String\(MIN_OPACITY\);/, "the slider starts at the floor");
  assert.match(JS, /state\.opacity = Math\.min\(1, Math\.max\(MIN_OPACITY, v\)\);/, "slider input clamps to the floor");

  // Loading a stored config lifts the old 0.6 default to the floor.
  assert.match(JS, /state\.opacity = Math\.min\(1, Math\.max\(MIN_OPACITY, o\)\);/, "stored opacity clamps to the floor");

  // Reset and legacy migration keep the new default, not 0.6.
  assert.match(JS, /state\.opacity = DEFAULT_OPACITY;/, "reset returns to DEFAULT_OPACITY");
  assert.match(
    JS,
    /opacity: typeof legacy\.opacity === "number" \? legacy\.opacity : DEFAULT_OPACITY,/,
    "legacy migration defaults to DEFAULT_OPACITY"
  );

  // The settings page carries opacity through every save; it must not write
  // a sub-floor value that the overlay would only clamp on the next load.
  assert.match(
    SETTINGS_JS,
    /opacity: typeof legacy\.opacity === "number" \? legacy\.opacity : DEFAULT_OPACITY,/,
    "settings legacy migration mirrors the default"
  );
  assert.match(
    SETTINGS_JS,
    /Math\.min\(1, Math\.max\(MIN_OPACITY, stored\.opacity\)\)/,
    "settings saves clamp the preserved opacity to the floor"
  );
});

// ---------------------------------------------------------------------------
// QA-2 — focus / scroll survival, rename and keyboard reorder
// ---------------------------------------------------------------------------

test("render captures focus and scroll before wiping the panel, and restores both", () => {
  assert.match(JS, /function captureRenderState\(panel\) \{/);
  assert.match(
    JS,
    /focused: active && panel\.contains\(active\) \? focusIdentity\(active\) : null/,
    "only focus inside the panel is captured — never page focus"
  );
  assert.match(JS, /scrollTop: panel\.scrollTop/);
  assert.match(JS, /listScrollTop: list \? list\.scrollTop : 0/);

  const captureAt = JS.indexOf("const restore = captureRenderState(panel);");
  const clearAt = JS.indexOf("clearChildren(panel);", captureAt);
  assert.ok(captureAt !== -1, "render() captures state");
  assert.ok(clearAt > captureAt, "capture happens before clearChildren(panel)");

  assert.match(JS, /function applyFocusRestore\(panel, restore\) \{/);
  assert.match(JS, /panel\.scrollTop = restore\.scrollTop;/);
  assert.match(JS, /preventScroll: true/, "restored focus must not scroll the restored offset away");
  const restores = JS.match(/applyFocusRestore\(panel, restore\);/g) || [];
  assert.equal(restores.length, 2, "both the collapsed and the expanded render branch restore focus");

  // Identity and fallback chain.
  assert.match(
    JS,
    /return \[\s*action,\s*el\.dataset\.id \|\| "",\s*el\.dataset\.triggerId \|\| "",\s*el\.dataset\.moveId \|\| "",\s*\]\.join\("\|"\)/,
    "a control's identity is action + id + parent trigger + move (for the manual selects)"
  );
  assert.match(JS, /if \(candidate && !candidate\.disabled\)/);
  assert.match(JS, /relatedFocusIdentities/);
  assert.match(JS, /"rename\|" \+ rest/, "a one-item row hands focus to its rename button");
  assert.match(
    JS,
    /action === "complete-move" \? "uncomplete-move" : "complete-move"/,
    "a completion toggle keeps focus on the same row's swapped button"
  );
  assert.match(JS, /if \(!target\) target = panel;/, "a vanished row parks focus on the panel, not <body>");

  // Collapse/expand focus migration.
  assert.match(JS, /pendingFocus = state\.collapsed \? "chip" : "panel";/);
  assert.match(JS, /pendingFocus === "chip"/);
  assert.match(JS, /pendingFocus === "panel"/);
  assert.match(JS, /panel\.tabIndex = -1;/, "the panel is a programmatic focus fallback");
});

test("rename and up/down reorder are real buttons wired to the existing actions", () => {
  for (const action of ["rename", "move-up", "move-down"]) {
    const count = (JS.match(new RegExp('createRowControl\\(\\s*"' + action + '"', "g")) || []).length;
    assert.equal(count, 2, action + " button is created once for trigger rows and once for move rows");
    assert.match(JS, new RegExp('case "' + action + '":'), action + " has a click-delegation case");
  }
  assert.match(JS, /btn\.type = "button";/, "row controls are explicit buttons");
  assert.match(JS, /btn\.setAttribute\("aria-label", ariaLabel\);/);
  assert.match(JS, /case "rename":\s*if \(id\) \{\s*editingId = id;\s*render\(\);/, "rename enters the existing edit flow");

  // Labels name the object and the direction.
  assert.match(JS, /"Rename trigger " \+ trigger\.name/);
  assert.match(JS, /"Rename move " \+ move\.text/);
  assert.match(JS, /"Move trigger " \+ trigger\.name \+ " up"/);
  assert.match(JS, /"Move trigger " \+ trigger\.name \+ " down"/);
  assert.match(JS, /"Move " \+ move\.text \+ " up"/);
  assert.match(JS, /"Move " \+ move\.text \+ " down"/);

  // Ends of the list disable the matching button.
  assert.match(JS, /triggerPos <= 0/);
  assert.match(JS, /triggerPos === -1 \|\| triggerPos >= triggerSiblings\.length - 1/);
  assert.match(JS, /movePos <= 0/);
  assert.match(JS, /movePos === -1 \|\| movePos >= moveSiblings\.length - 1/);

  // Keyboard reorder reuses reorder() and announces the new position.
  assert.match(JS, /function keyboardReorder\(id, parentId, delta\)/);
  assert.match(JS, /reorder\(id, beforeId, parentId \|\| null\);/);
  assert.match(JS, /" to position " \+ moved\.position \+ " of " \+ moved\.total/);
});

// ---------------------------------------------------------------------------
// QA-3 — collapsed chip is a button, and still drags
// ---------------------------------------------------------------------------

test("the collapsed chip is a keyboard-operable button wired to the panel", () => {
  assert.match(JS, /const PANEL_ID = "questing-adventurer-panel";/);
  assert.match(JS, /const chip = document\.createElement\("button"\);/);
  assert.match(JS, /chip\.type = "button";/);
  assert.match(JS, /chip\.setAttribute\("aria-expanded", "false"\);/);
  assert.match(JS, /chip\.setAttribute\("aria-controls", PANEL_ID\);/);
  assert.match(JS, /"Triggers \(" \+ getActiveTriggerCount\(\) \+ "\)\. Expand panel\. Drag to move\."/);
  assert.match(JS, /panel\.id = PANEL_ID;/, "the panel carries the id aria-controls points at");
  assert.ok(!/const chip = document\.createElement\("div"\)/.test(JS), "the chip must not regress to a div");
});

test("the chip keeps its drag path, threshold and click suppression", () => {
  // startPanelDrag ignores header buttons and inputs, but the chip is itself
  // a button — it has to be exempt or dragging the collapsed panel dies.
  assert.match(
    JS,
    /const pressed = e\.target\.closest\("button"\) \|\| e\.target\.closest\("input"\);\s*if \(pressed && !pressed\.classList\.contains\("questing-adventurer-panel__chip"\)\) return;/
  );
  assert.match(JS, /dataset\.dragThreshold === "true"/, "the 5px click/drag threshold is still read");
  assert.match(
    JS,
    /if \(dragMoved\) \{\s*suppressNextClick = true;\s*queueSave\(\);/,
    "a real drag still suppresses the click that would toggle collapse"
  );
  assert.match(
    JS,
    /if \(suppressNextClick\) \{\s*suppressNextClick = false;\s*return;/,
    "the click delegate still consumes the suppressed click"
  );
});

test("the chip button resets browser styles and exposes a focus ring", () => {
  assert.match(
    CSS,
    /\.questing-adventurer-panel__chip \{[\s\S]*?appearance: none;[\s\S]*?border: 0;[\s\S]*?font: inherit;/,
    "button defaults are cleared so the chip keeps its three-span look"
  );
  // QA-7: the chip's own 1px ghost ring became the panel-wide 2px ring.
  assert.match(CSS, /\.questing-adventurer-panel :focus-visible \{\s*outline: 2px solid var\(--qa-focus\);\s*outline-offset: 2px;/);
  assert.match(CSS, /\.questing-adventurer-panel:focus \{\s*outline: none;/, "the panel container does not draw a ring");
});
