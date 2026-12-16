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
