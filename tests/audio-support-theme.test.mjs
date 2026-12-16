/**
 * AudioSupport — the visual contract with the host theme (AS-5).
 *
 *   node --test "tests/**\/*.test.mjs"
 *
 * (Do not write the recursive test glob unescaped in this header: the
 * star-slash inside it closes the block comment. See AGENTS.md.)
 *
 * The settings page and the player overlay used to carry their own palette:
 * a hard-coded Bootstrap-4 blue in a dozen rgba() tints, `#fff` for text,
 * `sans-serif` for type, a 25 % blue focus glow on two inputs and — on the
 * overlay's speed select — `outline: none`. Under Carbon Arc that reads as a
 * different application, and on a keyboard the focus ring simply was not there.
 *
 * What this locks:
 *
 *   1. Both sheets read the host first (--ca-arc, then --bs-primary, then the
 *      colour they were drawn with) and name no accent of their own.
 *   2. Text on the accent clears 4.5:1 for every shipped signal and for the
 *      stock fallback — white on Carbon Arc's #c2a176 is 2.43:1, which is why
 *      the ink token exists — and the hover that lightened the fill to 3.83:1
 *      is gone.
 *   3. Status inks (danger/success) read the host's --bs-danger/--bs-success
 *      with a fallback that passes on the stock canvas, and the Carbon Arc
 *      values pass on its canvas.
 *   4. Every hover rule is inside `@media (hover: hover) and (pointer: fine)`:
 *      a stuck hover on a touch screen is a state the user cannot leave.
 *   5. A coarse pointer gets its controls: the card's play button is on screen
 *      without a hover, and the transport grows to a thumb.
 *   6. Motion respects prefers-reduced-motion, and focus is one 2px accent ring
 *      for every control (the overlay root is the single documented exception).
 *
 * All of it is stylesheet text: proving a paint needs a browser.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.join(here, "..", "plugins", "AudioSupport");
const read = (name) => readFileSync(path.join(pluginDir, name), "utf8").replace(/\r\n?/g, "\n");

const strip = (css) => css.replace(/\/\*[\s\S]*?\*\//g, "");

const OVERLAY = strip(read("AudioSupport.css"));
const SETTINGS = strip(read("AudioSupportSettings.css"));
const LINKS = strip(read("AudioSupportLinks.css"));
const TOKENS = strip(readFileSync(path.join(pluginDir, "..", "CarbonArc", "CarbonArcTokens.css"), "utf8").replace(/\r\n?/g, "\n"));

/** WCAG relative luminance for a #rrggbb colour. */
function luminance(hex) {
  const channels = [1, 3, 5].map((i) => {
    const value = parseInt(hex.slice(i, i + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

/** The body of the first rule whose selector is exactly `selector`. */
function ruleBody(css, selector) {
  const at = css.indexOf(selector + " {");
  assert.ok(at !== -1, selector + " has a rule");
  const open = css.indexOf("{", at);
  const close = css.indexOf("\n}", open);
  assert.ok(close !== -1, selector + " closes");
  return css.slice(open + 1, close);
}

// --- 1. the palette is read, not owned --------------------------------------

test("both sheets read the host palette first and name no accent of their own", () => {
  assert.match(
    ruleBody(SETTINGS, ".audio-support-settings"),
    /--as-accent: var\(--ca-arc, var\(--bs-primary, #137cbd\)\);/,
    "the settings page: theme signal, then host primary, then the blue it was drawn on"
  );
  assert.match(
    ruleBody(SETTINGS, ".audio-support-settings"),
    /--as-accent-ink: var\(--ca-arc-ink, #fff\);/,
    "and an ink for text on it"
  );
  assert.match(ruleBody(OVERLAY, ":root"), /--as-accent: var\(--ca-arc, var\(--bs-primary, #6ee7ff\)\);/);

  // The tints are Carbon Arc's own derivations of the signal, with the old
  // rgba() values as the fallback for a host that has none.
  for (const [token, fallback] of [
    ["--as-accent-12", "rgba(19, 124, 189, 0.12)"],
    ["--as-accent-24", "rgba(19, 124, 189, 0.24)"],
    ["--as-accent-40", "rgba(19, 124, 189, 0.4)"],
  ]) {
    assert.ok(
      ruleBody(SETTINGS, ".audio-support-settings").includes(token + ": var(--ca-arc" + token.slice(11) + ", " + fallback + ");"),
      token + " reads Carbon Arc's tint and falls back to the stock one"
    );
  }

  // Nothing below the token block names the blue again: a literal would be a
  // colour no theme change could reach.
  for (const literal of [
    "rgba(70, 130, 220",
    "rgba(90, 155, 245",
    "rgba(110, 160, 220",
    "rgba(100, 150, 255",
    "#a8ccff",
  ]) {
    assert.equal(SETTINGS.includes(literal), false, "settings: " + literal + " is gone");
  }
  // The cyan survives once, as the fallback inside the token that replaces it;
  // every rule below reads the token.
  assert.equal((OVERLAY.match(/#6ee7ff/g) || []).length, 1, "overlay: the cyan accent lives in the token block only");
  assert.ok(ruleBody(OVERLAY, ":root").includes("#6ee7ff"), "and that one is the --as-accent fallback");
  assert.equal((OVERLAY.match(/rgba\(110, 231, 255/g) || []).length, 2, "overlay: so do its two tints");

  // Status inks read the host's semantic variables, with the bright fallbacks
  // the page was drawn with.
  assert.match(ruleBody(SETTINGS, ".audio-support-settings"), /--as-danger: var\(--bs-danger, #ff8e8e\);/);
  assert.match(ruleBody(SETTINGS, ".audio-support-settings"), /--as-success: var\(--bs-success, #8eff8e\);/);
  assert.match(ruleBody(SETTINGS, ".audio-support-settings"), /--as-text: var\(--bs-body-color, #f5f8fa\);/);
  assert.match(ruleBody(SETTINGS, ".audio-support-settings"), /font-family: inherit;/);

  for (const [label, css] of [["settings", SETTINGS], ["overlay", OVERLAY], ["links", LINKS]]) {
    assert.equal(css.includes("sans-serif"), false, label + ": the page no longer picks its own typeface");
  }
  // White text went with the stock blue: on the settings page and the tab it
  // was the design, not a necessity.
  for (const [label, css] of [["settings", SETTINGS], ["links", LINKS]]) {
    assert.equal(/color:\s*#fff\s*;/.test(css), false, label + ": white text is the theme's ink now");
  }
  // The overlay is the exception and stays white on purpose: it is drawn over
  // black or over a video frame, where an ink picked for a graphite panel is
  // the wrong answer. Its type still comes from the host.
  assert.match(ruleBody(OVERLAY, ".audio-support-overlay"), /font-family: var\(--bs-body-font-family, inherit\);/);
});

// --- 2. contrast ------------------------------------------------------------

test("text on the accent clears 4.5:1 for every shipped signal and for the stock fallback", () => {
  const pairs = [...TOKENS.matchAll(/--ca-arc:\s*(#[0-9a-f]{6});\s*\n\s*--ca-arc-ink:\s*(#[0-9a-f]{6});/g)];
  assert.ok(pairs.length >= 3, "the accent blocks declare signal and ink as a pair");
  for (const [, arc, ink] of pairs) {
    const ratio = contrast(arc, ink);
    assert.ok(ratio >= 4.5, "ink " + ink + " on signal " + arc + " is " + ratio.toFixed(2) + ":1");
  }

  // The pair the settings page used to paint: white on Carbon Arc's signal.
  assert.ok(contrast("#ffffff", "#c2a176") < 4.5, "white on #c2a176 is the 2.43:1 this fixes");
  // The stock fallback: white on Bootstrap 4's primary.
  assert.ok(contrast("#ffffff", "#137cbd") >= 4.5, "white on #137cbd is the 4.52:1 that still works");
});

test("the primary button's hover no longer lightens its fill under the text", () => {
  // `background: rgba(70, 130, 220, 1)` on hover under white text was 3.83:1.
  assert.ok(contrast("#ffffff", "#4682dc") < 4.5, "white on the old hover fill is 3.83:1");

  // The hover is a ring now — it changes no luminance at all — and the stock
  // primary keeps the 85 % fill that was measured.
  const hover = ruleBody(SETTINGS, ".audio-support-settings__button--primary:hover:not([disabled])");
  assert.match(hover, /box-shadow: 0 0 0 2px var\(--as-accent-40\);/);
  assert.ok(!/background\s*:/.test(hover), "the fill is not touched on hover");
  assert.ok(!/filter\s*:/.test(SETTINGS), "and nothing filters a fill under text");

  // Same shape for the retry button, which had the same failure.
  assert.match(ruleBody(SETTINGS, ".audio-support-settings__retry:hover"), /box-shadow: 0 0 0 2px var\(--as-accent-40\);/);
});

test("status inks pass on both canvases the page is drawn on", () => {
  // Stock Stash (no --bs-* at all): the fallbacks over the stock canvas.
  assert.ok(contrast("#ff8e8e", "#202b33") >= 4.5, "fallback danger on the stock canvas");
  assert.ok(contrast("#8eff8e", "#202b33") >= 4.5, "fallback success on the stock canvas");
  assert.ok(contrast("#f5f8fa", "#202b33") >= 4.5, "fallback body ink on the stock canvas");

  // Carbon Arc: --bs-danger / --bs-success / --bs-body-color resolve to these.
  assert.ok(contrast("#c96a60", "#101213") >= 4.5, "Carbon Arc danger on its canvas");
  assert.ok(contrast("#7f9f79", "#101213") >= 4.5, "Carbon Arc success on its canvas");
  assert.ok(contrast("#e6e4de", "#101213") >= 4.5, "Carbon Arc body ink on its canvas");
  assert.ok(contrast("#8c8f90", "#101213") >= 4.5, "Carbon Arc muted ink on its canvas");

  // The token wiring, so a future -bs- rename cannot silently drop the ink.
  assert.match(TOKENS, /--bs-danger: var\(--ca-danger\);/);
  assert.match(TOKENS, /--bs-success: var\(--ca-ok\);/);
  assert.match(TOKENS, /--bs-body-color: var\(--ca-tx-1\);/);
  assert.match(TOKENS, /--bs-secondary-color: var\(--ca-tx-3\);/);
  assert.match(TOKENS, /--bs-primary: var\(--ca-arc\);/);
});

// --- 3. focus ---------------------------------------------------------------

test("one 2px accent ring for every control, and one documented exception", () => {
  assert.match(
    ruleBody(SETTINGS, ".audio-support-settings :focus-visible"),
    /outline: 2px solid var\(--as-accent\);\s*outline-offset: 2px;/,
    "the settings page draws one ring for everything inside it"
  );
  assert.match(
    OVERLAY,
    /\.audio-support-overlay :focus-visible,\s*\.audio-support-dock :focus-visible \{\s*outline: 2px solid var\(--as-accent\);\s*outline-offset: 2px;/,
    "and so do the overlay and the dock"
  );

  // The speed select used to cancel the outline it inherited.
  assert.equal(/speed-select:focus\s*\{[^}]*outline:\s*none/.test(OVERLAY), false, "the speed select keeps its ring");

  // The overlay root is focused programmatically as a fallback and must not
  // draw a box around a full-screen panel — the single allowed exception.
  for (const [label, css, allowed] of [
    ["settings", SETTINGS, []],
    ["overlay", OVERLAY, [".audio-support-overlay"]],
    ["links", LINKS, []],
  ]) {
    const removals = [...css.matchAll(/^([^{}]*?):focus\s*\{\s*outline: none;/gm)].map((m) => m[1].trim());
    assert.deepEqual(removals, allowed, label + ": only the documented exception removes an outline");
  }
});

// --- 4. hover is gated -------------------------------------------------------

/** Selectors of every rule that says :hover without a hover-capable ancestor. */
function hoverRulesOutsideGate(css) {
  const stack = [];
  const offenders = [];
  let buffer = "";
  for (let i = 0; i < css.length; i += 1) {
    const ch = css[i];
    if (ch === "}") {
      stack.pop();
      buffer = "";
      continue;
    }
    if (ch === ";") {
      buffer = "";
      continue;
    }
    if (ch === "{") {
      const selector = buffer.trim();
      buffer = "";
      if (selector.includes(":hover") && !stack.some((entry) => entry)) {
        offenders.push(selector);
      }
      stack.push(/^@media \(hover: hover\) and \(pointer: fine\)/.test(selector));
      continue;
    }
    buffer += ch;
  }
  return offenders;
}

test("every hover rule sits behind a hover-capable pointer", () => {
  for (const [label, css] of [["overlay", OVERLAY], ["settings", SETTINGS], ["links", LINKS]]) {
    const offenders = hoverRulesOutsideGate(css);
    assert.deepEqual(offenders, [], label + ": a hover rule outside the gate sticks on a touch screen");
    assert.ok(css.includes("@media (hover: hover) and (pointer: fine)"), label + ": the gate is used at all");
  }

  // A rule that mixed :hover with :focus was split, not moved wholesale: the
  // keyboard path has to survive on a device that never hovers.
  assert.match(SETTINGS, /\.audio-support-settings__scene-card-play:focus-within \{\s*opacity: 1;/);
  assert.match(
    SETTINGS,
    /@media \(hover: hover\) and \(pointer: fine\) \{\s*\.audio-support-settings__scene-card:hover \.audio-support-settings__scene-card-play \{/,
    "the hover half is inside the gate"
  );
  assert.match(OVERLAY, /\.audio-support-overlay__opacity-control:focus-within \.audio-support-overlay__opacity-slider \{/, "the slider still opens on focus");
});

// --- 5. coarse pointers and reduced motion -----------------------------------

test("a coarse pointer gets the play button without hovering, and thumb-sized targets", () => {
  const coarse = SETTINGS.match(/@media \(pointer: coarse\) \{([\s\S]*?)\n\}\n/);
  assert.ok(coarse, "the settings page has a coarse-pointer block");
  assert.match(coarse[1], /\.audio-support-settings__scene-card-play \{[\s\S]*?opacity: 1;[\s\S]*?pointer-events: auto;/, "the play button is on screen without a hover");
  assert.match(coarse[1], /width: 36px;/, "and grows past the 32px minimum");

  // The base rule still hides it behind a hover for fine pointers — the two
  // together are what makes it appear on both.
  const base = ruleBody(SETTINGS, ".audio-support-settings__scene-card-play");
  assert.match(base, /opacity: 0;/);
  assert.match(base, /pointer-events: none;/);

  const overlayCoarse = OVERLAY.match(/@media \(pointer: coarse\) \{([\s\S]*?)\n\}\n/);
  assert.ok(overlayCoarse, "and so does the overlay");
  assert.match(overlayCoarse[1], /width: 36px;/, "the transport buttons grow");
  assert.match(overlayCoarse[1], /width: 44px;/, "and the play button more");
});

test("motion is dropped when the system asks for less of it", () => {
  assert.match(SETTINGS, /@media \(prefers-reduced-motion: reduce\) \{/);
  assert.match(SETTINGS, /transition-duration: 0\.01ms !important;/, "transitions collapse instead of running");
  assert.match(SETTINGS, /animation-iteration-count: 1 !important;/, "so the playing pulse stops pulsing");
  assert.match(OVERLAY, /@media \(prefers-reduced-motion: reduce\) \{/);
  assert.match(OVERLAY, /scroll-behavior: auto;/, "and the lyrics panel does not glide");
});
