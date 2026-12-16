/**
 * Folder Profiles — the settings stylesheet's primary button.
 *
 * The button used to paint white on `--fp-accent`. Under Carbon Arc that
 * resolves through `--bs-primary` to the theme's signal (#c2a176 by default),
 * where white is 2.43:1, and its hover rule lightened the fill further with
 * `filter: brightness(1.08)`. The button is a plugin component, not a Stash
 * one, so it has to read the theme's own `--ca-arc` / `--ca-arc-ink` pair when
 * it is there and fall back to the host's primary and white when it is not.
 *
 * The stylesheet is asserted as text because proving a paint needs a browser.
 * What can be locked here is that the rule reads those tokens with the stock
 * fallbacks, that no brightness filter returns, and that every shipped
 * signal/ink pair (plus the stock fallback) clears 4.5:1.
 *
 * Run with `node --test "tests/**\/*.test.mjs"` from the repo root.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const plugins = path.join(here, "..", "plugins");

// A Windows checkout used to hand CRLF to `readFileSync`; normalize so the
// assertions read the same text on every platform (see .gitattributes).
const readCss = (...parts) => readFileSync(path.join(plugins, ...parts), "utf8").replace(/\r\n?/g, "\n");

// Comments are stripped before asserting: a comment explaining why the
// brightness filter was removed must not read as the filter itself.
const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, "");

const CSS = stripComments(readCss("FolderProfiles", "FolderProfilesSettings.css"));
const TOKENS = readCss("CarbonArc", "CarbonArcTokens.css");

/** The declaration block of the rule whose selector is exactly `selector`. */
function ruleBody(css, selector) {
  const at = css.indexOf(selector + " {");
  assert.ok(at !== -1, selector + " has a rule of its own");
  const open = css.indexOf("{", at);
  const close = css.indexOf("}", open);
  assert.ok(close !== -1, selector + " closes its block");
  return css.slice(open + 1, close);
}

/** WCAG relative luminance for a #rrggbb colour. */
function luminance(hex) {
  const channels = [1, 3, 5].map((i) => {
    const value = parseInt(hex.slice(i, i + 2), 16) / 255;
    return value <= 0.03928 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
}

/** WCAG contrast ratio between two #rrggbb colours. */
function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

test("the primary button paints theme ink on the theme signal", () => {
  const body = ruleBody(CSS, ".fp-btn--primary");

  assert.match(
    body,
    /color:\s*var\(--ca-arc-ink,\s*#fff\);/,
    "text takes Carbon Arc's ink token, with white only as the stock fallback"
  );
  assert.match(
    body,
    /background:\s*var\(--ca-arc,\s*var\(--bs-primary,\s*#137cbd\)\);/,
    "fill follows Carbon Arc's signal, then the host primary, then Bootstrap's blue"
  );
  assert.match(
    body,
    /border-color:\s*var\(--ca-arc,\s*var\(--bs-primary,\s*#137cbd\)\);/,
    "the border follows the same pair so the edge cannot drift from the fill"
  );

  // White on the bare accent is the regression this guards: under Carbon Arc
  // `#fff` on `--fp-accent` is the 2.43:1 pair, and `--bs-primary` is not a
  // safe text background on its own.
  assert.doesNotMatch(body, /(?:^|[;{\s])color:\s*#fff\s*;/, "white may only be the fallback inside var(), never the declared colour");
  assert.doesNotMatch(body, /background:\s*var\(--fp-accent\)/, "the fill must read the Carbon Arc signal first");
});

test("primary hover gives feedback without lightening the fill", () => {
  const hover = ruleBody(CSS, ".fp-btn--primary:hover:not(:disabled)");

  // A brightness filter multiplies the fill and leaves the text alone: on the
  // stock blue it drops white below 4.5:1, and on Carbon Arc it drags the ink
  // down too. Feedback has to come from a ring that changes no luminance.
  assert.doesNotMatch(CSS, /brightness\(/, "no brightness filter anywhere in the settings sheet");
  assert.doesNotMatch(hover, /\bfilter\s*:/, "the primary hover must not filter its fill");
  assert.match(
    hover,
    /box-shadow:\s*0 0 0 2px\s+var\(--ca-arc-40,\s*rgba\(19,\s*124,\s*189,\s*0\.4\)\);/,
    "hover draws a 40 % signal ring outside the border (12 % is barely visible on the theme's dark canvas)"
  );
});

test("every shipped signal/ink pair clears 4.5:1, and so does the stock fallback", () => {
  // Each accent block in CarbonArcTokens.css declares --ca-arc and its ink on
  // adjacent lines; a custom signal is computed by CarbonArcStore with the
  // same 4.5:1 rule (covered in tests/carbon-arc.test.mjs).
  const pairs = [...TOKENS.matchAll(/--ca-arc:\s*(#[0-9a-f]{6});\s*\n\s*--ca-arc-ink:\s*(#[0-9a-f]{6});/g)];
  assert.ok(pairs.length >= 3, "the accent blocks declare signal and ink as a pair, got " + pairs.length);
  for (const [, arc, ink] of pairs) {
    const ratio = contrast(arc, ink);
    assert.ok(ratio >= 4.5, "ink " + ink + " on signal " + arc + " is " + ratio.toFixed(2) + ":1");
  }

  // Stock Stash: Bootstrap 4's primary with the fallback white, which is what
  // the button reads when Carbon Arc is not loaded.
  const stock = contrast("#ffffff", "#137cbd");
  assert.ok(stock >= 4.5, "white on #137cbd is " + stock.toFixed(2) + ":1");
});

// --- FP-5: focus, the light-host fallbacks and the paused rule ------------

test("a field draws a focus ring instead of taking the outline away", () => {
  // The rule this replaces was `.fp-input:focus { outline: none; box-shadow:
  // 0 0 0 2px rgba(19, 124, 189, 0.25) }`: a hard-coded 25 % blue halo on the
  // one control a keyboard user is looking at, and no outline at all if the
  // halo did not read on the surface behind it.
  assert.doesNotMatch(CSS, /outline:\s*none/, "no rule removes the focus outline");
  assert.doesNotMatch(
    CSS,
    /box-shadow:\s*0 0 0 2px rgba\(19,\s*124,\s*189,\s*0\.25\)/,
    "the hard-coded 25 % blue halo is gone"
  );
  assert.doesNotMatch(
    ruleBody(CSS, ".fp-input:focus"),
    /box-shadow/,
    "and no glow replaces it on the field: the ring and the border are the whole indicator"
  );

  const ring = ruleBody(CSS, ".fp-input:focus-visible");
  assert.match(
    ring,
    /outline:\s*2px solid var\(--fp-accent\);/,
    "a 2 px ring in the accent token — the shape Carbon Arc draws for its own controls"
  );
  assert.doesNotMatch(ring, /box-shadow/, "and no glow, so nothing is painted over the theme's own ring");

  // The accent is the host primary, which Carbon Arc repoints at its signal,
  // so the ring follows arc/patina/dusk/custom instead of staying blue.
  assert.match(ruleBody(CSS, ".fp-page"), /--fp-accent:\s*var\(--bs-primary,\s*#137cbd\);/);
  assert.match(TOKENS, /--bs-primary:\s*var\(--ca-arc\);/, "Carbon Arc hands the ring its signal");

  // A plain :focus still marks the field being typed in, without a ring of its own.
  assert.match(ruleBody(CSS, ".fp-input:focus"), /border-color:\s*var\(--fp-accent\);/);
  assert.doesNotMatch(ruleBody(CSS, ".fp-input:focus"), /outline/);

  // Buttons get the same ring, so a tab through the page never loses the caret.
  assert.match(ruleBody(CSS, ".fp-btn:focus-visible"), /outline:\s*2px solid var\(--fp-accent\);/);
});

test("the hairline and the raised wash survive a light host, and Carbon Arc keeps its own", () => {
  const page = ruleBody(CSS, ".fp-page");

  // 12 % white is invisible on a light host, and the hairline is the only
  // thing that separates a rule card, its fields and the page.
  assert.doesNotMatch(page, /rgba\(255,\s*255,\s*255/, "no white-alpha hairline or wash is left");
  assert.match(
    page,
    /--fp-line:\s*var\(--bs-border-color,\s*rgba\(128,\s*128,\s*128,\s*0\.32\)\);/,
    "a mid-grey hairline is the fallback: it reads on a dark canvas and on a light one"
  );
  assert.match(
    page,
    /--fp-raised:\s*var\(--bs-card-bg,\s*rgba\(128,\s*128,\s*128,\s*0\.08\)\);/,
    "the raised wash follows the host's card surface first"
  );

  // Under Carbon Arc both resolve to the theme's own values rather than to the
  // grey: --ca-line is #2a2e31 (the 12 % wash over #101213 was #2a2c2d) and
  // --ca-card is #1b1e20 (the 4 % wash was ~#18191a).
  assert.match(TOKENS, /--bs-border-color:\s*var\(--ca-line\);/, "Carbon Arc points --bs-border-color at its hairline");
  assert.match(TOKENS, /--bs-card-bg:\s*var\(--ca-card\);/, "and --bs-card-bg at its card surface");
});

test("a paused rule is marked without fading the text that explains it", () => {
  // The regression: `.fp-rule--off { opacity: 0.55 }` took the name, the labels
  // and the hints with it. The muted ink at 55 % over the panel is 2.8:1.
  const off = ruleBody(CSS, ".fp-rule--off");
  assert.doesNotMatch(off, /opacity/, "the card does not wash its own text out");

  // What marks it instead: no fill, a dashed rim, fields in the muted ink, and
  // the name at full ink because it is how the rule is recognised in the list.
  assert.match(off, /background:\s*transparent;/);
  assert.match(off, /border-style:\s*dashed;/);
  assert.match(ruleBody(CSS, ".fp-rule--off .fp-input"), /color:\s*var\(--fp-muted\);/);
  assert.match(ruleBody(CSS, ".fp-rule--off .fp-rule__name"), /color:\s*var\(--fp-text\);/);

  // AA on both hosts the tokens are written for: the muted ink over the stock
  // surface, and over Carbon Arc's canvas (the paused card is transparent) and
  // card surface.
  const muted = contrast("#9aa7ae", "#202b33");
  const caCanvas = contrast("#8c8f90", "#101213");
  const caCard = contrast("#8c8f90", "#1b1e20");
  assert.ok(muted >= 4.5, "stock muted ink on the stock surface is " + muted.toFixed(2) + ":1");
  assert.ok(caCanvas >= 4.5, "Carbon Arc --ca-tx-3 on --ca-canvas is " + caCanvas.toFixed(2) + ":1");
  assert.ok(caCard >= 4.5, "Carbon Arc --ca-tx-3 on --ca-card is " + caCard.toFixed(2) + ":1");

  // The wash this replaces, for the record: 55 % of the same ink on the panel.
  const washed = contrast("#636f77", "#202b33");
  assert.ok(washed < 4.5, "opacity: .55 on the muted ink was " + washed.toFixed(2) + ":1");
});
