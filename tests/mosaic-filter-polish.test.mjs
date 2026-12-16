/**
 * MosaicFilter — settings inputs, Discard/guard, preset titles, theme contract,
 * resize coalescing and shortcut scope (MF-4 … MF-7).
 *
 *   node --test "tests/**\/*.test.mjs"
 *
 * (Do not write the recursive test glob unescaped in this header: the
 * star-slash inside it closes the block comment. See AGENTS.md.)
 *
 * MF-4  the number fields clamped on every keystroke: a 5 % width minimum
 *       turned "30" into 5 and then 50. The draft text is now local to the
 *       field and commits on blur / Enter. Presets showed "Scene 1234" only —
 *       they now show the scene/studio name as a link. Discard + beforeunload
 *       guard. A target switch is announced and the caret moves to the
 *       "Editing: …" heading.
 * MF-5  the panel's body text was 10.5–11.5px, the coarse-pointer block only
 *       grew three controls, the accent was a hard-coded cyan (and the selected
 *       rectangle a second literal), and the settings page was its own blue
 *       sans-serif copy with a 3.83:1 hover, a 4.1:1 error colour and four
 *       !important overrides.
 * MF-6  the resize listener ran the whole layout synchronously per event.
 * MF-7  isTypingTarget treated every <input> as a text field (so Alt+M died
 *       while a slider had focus); the quiet action was 4.2:1; radii 5/7px
 *       sat outside the 6/4 scale.
 *
 * The settings page and the overlay have no stateful render test in this
 * repository, so the React paths are asserted on the source; the colour and
 * classification numbers are computed here.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.join(here, "..", "plugins", "MosaicFilter");
// Normalized so a Windows checkout with CRLF reads the same source.
const read = (name) => readFileSync(path.join(pluginDir, name), "utf8").replace(/\r\n?/g, "\n");
const strip = (css) => css.replace(/\/\*[\s\S]*?\*\//g, "");

const SETTINGS_JS = read("MosaicFilterSettings.js");
const SETTINGS_CSS = strip(read("MosaicFilterSettings.css"));
const OVERLAY_CSS = strip(read("MosaicFilter.css"));
const OVERLAY_JS = read("MosaicFilter.js");

function sliceBetween(source, startNeedle, endNeedle) {
  const start = source.indexOf(startNeedle);
  assert.ok(start !== -1, startNeedle + " exists");
  const end = source.indexOf(endNeedle, start);
  assert.ok(end !== -1, endNeedle + " follows " + startNeedle);
  return source.slice(start, end);
}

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

/** #rrggbb of `white` at `alpha` composited over `bg`. */
function blendWhite(alpha, bg) {
  return "#" + [1, 3, 5]
    .map((i) => {
      const value = Math.round(alpha * 255 + (1 - alpha) * parseInt(bg.slice(i, i + 2), 16));
      return value.toString(16).padStart(2, "0");
    })
    .join("");
}

// ---------------------------------------------------------------------------
// MF-4 — number fields
// ---------------------------------------------------------------------------

test("a number field keeps the typed text and clamps only on blur or Enter", () => {
  const field = sliceBetween(SETTINGS_JS, "function NumberField(props) {", "function MosaicFilterSettingsPage() {");

  assert.match(field, /const \[text, setText\] = useState\(String\(props\.value\)\);/, "the draft text is local state");
  assert.match(field, /onChange: function \(e\) \{\s*setEditing\(true\);\s*setText\(e\.target\.value\);\s*\},/, "typing only records the text - no clamp, no onCommit");
  assert.equal(/props\.onCommit/.test(field.slice(field.indexOf("onChange:"), field.indexOf("onBlur:"))), false, "nothing is written to the config while typing");
  assert.match(field, /onBlur: commit,/);
  assert.match(field, /if \(e\.key === "Enter"\) \{\s*e\.preventDefault\(\);\s*commit\(\);\s*\}/, "Enter commits");
  assert.match(field, /else if \(e\.key === "Escape"\) \{\s*setEditing\(false\);\s*setText\(String\(props\.value\)\);\s*\}/, "Escape restores the committed value");

  // commit parses once, falls back to the committed value (never NaN), and
  // clamps within the field's own min/max.
  const commit = sliceBetween(field, "function commit() {", "return h(\"input\", {");
  assert.match(commit, /const parsed = parseInt\(text, 10\);/);
  assert.match(commit, /const next = isNaN\(parsed\) \? props\.value : clamp\(parsed, props\.min, props\.max\);/);
  assert.match(commit, /if \(next !== props\.value\) props\.onCommit\(next\);/, "an unchanged value commits nothing");
  assert.match(field, /min: props\.min,\s*max: props\.max,\s*step: props\.step \|\| 1,/, "min/max/step semantics survive");
});

test("both field helpers go through NumberField instead of clamping in onChange", () => {
  const helpers = sliceBetween(SETTINGS_JS, "function percentField(", "function selectField(");
  assert.equal((helpers.match(/h\(NumberField, \{/g) || []).length, 2, "percentField and pixelField both use it");
  assert.equal(/onChange:/.test(helpers), false, "no handler clamps on a keystroke any more");
  assert.match(helpers, /onCommit: function \(v\) \{ updateField\(\{ \[fieldKey\]: v \/ 100 \}\); \},/, "percent commits a fraction");
  assert.match(helpers, /onCommit: function \(v\) \{ updateField\(\{ \[fieldKey\]: v \}\); \},/, "pixels commit as they are");

  // A reset (or another field) changing the value reaches the input: the draft
  // only wins while the field is being edited.
  assert.match(
    sliceBetween(SETTINGS_JS, "function NumberField(props) {", "function commit() {"),
    /useEffect\(function \(\) \{\s*if \(!editing\) setText\(String\(props\.value\)\);\s*\}, \[props\.value, editing\]\);/
  );
});

// ---------------------------------------------------------------------------
// MF-4 — preset rows: name, link, fallback
// ---------------------------------------------------------------------------

test("preset rows show a resolved name as an in-app link, and fall back to the id", () => {
  assert.match(SETTINGS_JS, /function presetHref\(kind, id\) \{\s*return \(kind === "scene" \? "\/scenes\/" : "\/studios\/"\) \+ id;/, "Stash's own detail routes");
  assert.match(SETTINGS_JS, /function presetIdLabel\(kind, id\) \{\s*return \(kind === "scene" \? "Scene " : "Studio "\) \+ id;/, "the old label is the fallback");

  const list = sliceBetween(SETTINGS_JS, "function presetList(kind, map) {", "return h(\"div\", { className: \"mosaic-filter-settings\", \"data-mosaic-filter-ui\"");
  assert.match(list, /const name = presetNames\[kind \+ ":" \+ id\] \|\| presetIdLabel\(kind, id\);/, "the name, else the id");
  assert.match(list, /h\(Link, \{\s*to: presetHref\(kind, id\),\s*className: "mosaic-filter-settings__preset-link",/, "an in-app link (no new tab)");
  assert.match(list, /key: kind \+ ":" \+ id/, "keys unchanged");
  assert.match(list, /" \u00b7 " \+ map\[id\]\.filters\.length/, "the filter count stays");

  // One aliased lookup per chunk, ids as variables.
  assert.match(SETTINGS_JS, /const NAME_CHUNK = 40;/);
  assert.match(SETTINGS_JS, /\? "n" \+ i \+ ": findScene\(id: \$id" \+ i \+ "\) \{ id title \}"/);
  assert.match(SETTINGS_JS, /: "n" \+ i \+ ": findStudio\(id: \$id" \+ i \+ "\) \{ id name \}"/);
  assert.match(SETTINGS_JS, /variables: presetNamesVariables\(chunk\),/);
  assert.match(SETTINGS_JS, /if \(name\) out\[kind \+ ":" \+ id\] = String\(name\);/, "an id that does not resolve stays absent (falls back)");

  // The lookup is keyed on the id lists, not the config object: editing a value
  // must not send it again.
  assert.match(SETTINGS_JS, /const sceneIdsKey = Object\.keys\(config\.scenePresets\)\.join\(","\);/);
  assert.match(SETTINGS_JS, /\}, \[loaded, sceneIdsKey, studioIdsKey\]\);/);
});

// ---------------------------------------------------------------------------
// MF-4 — Discard and the leave guard
// ---------------------------------------------------------------------------

test("Discard restores the last loaded or saved config", () => {
  assert.match(SETTINGS_JS, /const savedRef = useRef\(null\);/, "the baseline is a ref");
  assert.match(SETTINGS_JS, /savedRef\.current = JSON\.stringify\(normalizeConfig\(stored\)\);/, "set on load (after setLoadError(null))");
  assert.match(SETTINGS_JS, /savedRef\.current = JSON\.stringify\(config\);/, "and after a successful save");

  const discard = sliceBetween(SETTINGS_JS, "function discard() {", "async function save() {");
  assert.match(discard, /const restored = normalizeConfig\(JSON\.parse\(savedRef\.current\)\);/);
  assert.match(discard, /setConfig\(restored\);/);
  assert.match(discard, /setDirty\(false\);/);
  assert.match(discard, /setSaveError\(null\);/);
  assert.match(discard, /if \(target\.kind === "scene" && !restored\.scenePresets\[String\(target\.id\)\]\) \{\s*setTarget\(\{ kind: "default", id: null \}\);/);

  assert.match(SETTINGS_JS, /className: "mosaic-filter-settings__button",\s*disabled: !dirty,\s*onClick: discard,\s*\}, "Discard"\)/, "a Discard button beside Save");
  assert.match(SETTINGS_JS, /disabled: !dirty,\s*onClick: save,/, "Save is untouched");
});

test("a dirty draft raises the beforeunload guard, and a clean one does not", () => {
  const guard = sliceBetween(SETTINGS_JS, "// An unsaved draft lives in this tab only", "// Switching the edited target");
  assert.match(guard, /if \(!dirty\) return undefined;/, "no listener while clean");
  assert.match(guard, /event\.preventDefault\(\);/);
  assert.match(guard, /event\.returnValue = "";/, "Chrome and Edge only honour an empty returnValue");
  assert.match(guard, /window\.addEventListener\("beforeunload", onBeforeUnload\);/);
  assert.match(guard, /return function \(\) \{ window\.removeEventListener\("beforeunload", onBeforeUnload\); \};/, "and it is removed when clean or on unmount");
  assert.match(guard, /\}, \[dirty\]\);/);
});

// ---------------------------------------------------------------------------
// MF-4 — switching the edited target
// ---------------------------------------------------------------------------

test("switching the edited target is announced and the caret moves to the heading", () => {
  const choose = sliceBetween(SETTINGS_JS, "function chooseTarget(next) {", "function retryLoad() {");
  assert.match(choose, /setTarget\(next\);/);
  assert.match(choose, /setAnnouncement\("Editing " \+ targetLabel\(next\) \+ "\."\);/);
  assert.match(choose, /focusHeadingRef\.current = true;/);

  const focusEffect = sliceBetween(SETTINGS_JS, "// Switching the edited target changes what every control below edits", "function chooseTarget(next) {");
  assert.match(focusEffect, /if \(!focusHeadingRef\.current\) return;/);
  assert.match(focusEffect, /const node = headingRef\.current;\s*if \(!node \|\| typeof node\.focus !== "function"\) return;/);
  assert.match(focusEffect, /\}, \[target\]\);/);

  assert.match(SETTINGS_JS, /h\("h2", \{ ref: headingRef, tabIndex: -1, className: "mosaic-filter-settings__target" \},/, "the heading takes programmatic focus only");
  assert.match(SETTINGS_JS, /className: "mosaic-filter-settings__sr",\s*role: "status",\s*"aria-live": "polite",\s*"aria-atomic": "true",/, "a stable polite live region");

  // Every switch goes through it: the preset's Edit, Back to global default,
  // and deleting the layer being edited.
  assert.equal((SETTINGS_JS.match(/chooseTarget\(/g) || []).length, 4, "one definition and three call sites");
  assert.equal(/onClick: function \(\) \{ setTarget\(/.test(SETTINGS_JS), false, "no call site bypasses the announcement");
});

// ---------------------------------------------------------------------------
// MF-5 — the visual contract
// ---------------------------------------------------------------------------

test("panel body text is 12px or more; only the two uppercase-style labels sit at 11px", () => {
  const small = [];
  const lines = OVERLAY_CSS.split("\n");
  let selector = "";
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith(".") && trimmed.endsWith("{")) selector = trimmed.replace(/\s*\{$/, "");
    const m = /font-size:\s*([0-9.]+)px/.exec(line);
    if (m && parseFloat(m[1]) < 12) small.push(selector + " " + m[1] + "px");
  }
  assert.deepEqual(small, [
    ".mosaic-filter-panel__title 11px",
    ".mosaic-filter-panel__source 11px",
  ], "nothing below the 12px body step except the two micro labels");
});

test("the accent is a theme token, and the selected rectangle reads it", () => {
  assert.match(OVERLAY_CSS, /:root \{\s*--mf-accent: var\(--ca-arc, #7cc4ff\);/, "Carbon Arc's signal, else the cyan");
  assert.match(OVERLAY_CSS, /--mf-accent-soft: rgba\(124, 196, 255, 0\.16\);/, "a static fallback");
  assert.match(OVERLAY_CSS, /@supports \(color: color-mix\(in srgb, #ffffff 1%, transparent\)\) \{\s*:root \{\s*--mf-accent-soft: color-mix\(in srgb, var\(--mf-accent\) 16%, transparent\);/, "and a color-mix derivation where supported");

  const selected = sliceBetween(OVERLAY_CSS, ".mosaic-filter-rectangle--selected,", ".mosaic-filter-rectangle__resize {");
  assert.match(selected, /border-color: var\(--mf-accent\);/, "the rectangle reads the token (it could not see the chrome's)");
  assert.match(selected, /box-shadow:\s*0 0 0 1px color-mix\(in srgb, var\(--mf-accent\) 50%, transparent\),[\s\S]*?inset 0 0 0 1px color-mix\(in srgb, var\(--mf-accent\) 25%, transparent\);/, "the two hairlines are derived from it");
  assert.match(selected, /box-shadow:\s*0 0 0 1px rgba\(124, 196, 255, 0\.5\),/, "with the static fallback declared first");

  // No accent literal left on a rule: the only #7cc4ff is the token fallback.
  assert.equal((OVERLAY_CSS.match(/#7cc4ff/g) || []).length, 1, "one literal: the fallback inside the token");
  const chrome = sliceBetween(OVERLAY_CSS, ".mosaic-filter-chrome {", "container-name: mf-chrome;");
  assert.equal(/--mf-accent/.test(chrome), false, "the chrome no longer declares its own accent");
});

test("a coarse pointer grows every control, not just three of them", () => {
  const coarse = sliceBetween(OVERLAY_CSS, "@media (pointer: coarse) {", "@media (max-width: 420px) {");
  for (const [label, pattern] of [
    ["icon button", /\.mosaic-filter-icon-btn,\s*\.mosaic-filter-filters__icon \{\s*width: 32px;\s*min-width: 32px;\s*height: 32px;/],
    ["filter select and add", /\.mosaic-filter-filters__select,\s*\.mosaic-filter-filters__add \{\s*height: 32px;/],
    ["colour well", /\.mosaic-filter-color \{\s*width: 48px;\s*height: 32px;/],
    ["slider row", /\.mosaic-filter-slider \{\s*min-height: 32px;/],
  ]) {
    assert.match(coarse, pattern, label + " has a 32px target");
  }
  assert.match(coarse, /\.mosaic-filter-switch,\s*\.mosaic-filter-seg__btn,\s*\.mosaic-filter-actions__btn \{\s*height: 32px;/, "the original three stay");
});

test("the settings page reads the host palette, draws one ring, and has no !important", () => {
  assert.match(SETTINGS_CSS, /--mfs-accent: var\(--ca-arc, var\(--bs-primary, #137cbd\)\);/, "theme signal, then host primary, then the old blue");
  assert.match(SETTINGS_CSS, /--mfs-accent-ink: var\(--ca-arc-ink, #fff\);/);
  assert.match(SETTINGS_CSS, /--mfs-danger: var\(--bs-danger, #ff8e8e\);/);
  assert.match(SETTINGS_CSS, /font-family: inherit;/, "no sans-serif copy");
  assert.equal(SETTINGS_CSS.includes("sans-serif"), false);

  assert.match(SETTINGS_CSS, /\.mosaic-filter-settings :focus-visible \{\s*outline: 2px solid var\(--mfs-accent\);\s*outline-offset: 2px;/, "one ring for the page");
  assert.equal(/outline:\s*2px solid rgba\(100,\s*150,\s*255/.test(SETTINGS_CSS), false, "the old per-control blue outlines are gone");
  assert.equal(/!important/.test(SETTINGS_CSS), false, "no !important left");
  assert.match(SETTINGS_CSS, /\.mosaic-filter-settings__row \.mosaic-filter-settings__checkbox \{/, "specificity replaced it");
  assert.match(SETTINGS_CSS, /\.mosaic-filter-settings__error \{\s*color: var\(--mfs-danger\);/, "the error uses the token");
  assert.equal(/#d33\b/.test(SETTINGS_CSS), false, "not the 4.1:1 literal");
});

test("the primary button keeps its contrast on hover, and the error ink clears 4.5:1 on both canvases", () => {
  // The hover used to lighten the fill: white on rgba(70,130,220,1).
  assert.ok(contrast("#ffffff", "#4682dc") < 4.5, "white on the old hover fill was 3.83:1");
  assert.match(
    SETTINGS_CSS,
    /\.mosaic-filter-settings__button--primary:hover:not\(\[disabled\]\) \{\s*box-shadow: 0 0 0 2px var\(--mfs-accent-40\);/,
    "hover is a ring now: the fill under the text is the one that was measured"
  );
  // The pair that is painted: ink on accent.
  assert.ok(contrast("#17140f", "#c2a176") >= 4.5, "Carbon Arc ink on its signal");
  assert.ok(contrast("#ffffff", "#137cbd") >= 4.5, "the stock white on the stock blue");
  assert.ok(contrast("#ffffff", "#c2a176") < 4.5, "which is why the ink token exists");

  // Error ink: Carbon Arc's --bs-danger on its canvas, and the fallback on the
  // stock dark canvas.
  assert.ok(contrast("#c96a60", "#101213") >= 4.5, "Carbon Arc danger on the canvas");
  assert.ok(contrast("#ff8e8e", "#202b33") >= 4.5, "fallback danger on the stock canvas");
  assert.ok(contrast("#dd3333", "#101213") < 4.5, "the old #d33 on Carbon Arc was 4.1:1");
});

// ---------------------------------------------------------------------------
// MF-6 — resize is coalesced
// ---------------------------------------------------------------------------

test("the resize listener goes through one rAF instead of laying out per event", () => {
  const layout = sliceBetween(OVERLAY_JS, "function scheduleLayout() {", "window.addEventListener(\"resize\"");
  assert.match(layout, /if \(layoutScheduled\) return;\s*layoutScheduled = true;\s*window\.requestAnimationFrame\(function \(\) \{/, "one frame, like the pointer path");
  assert.match(layout, /layoutScheduled = false;\s*if \(!player\) return;\s*syncPlayerMetrics\(\);\s*renderFilters\(\);[\s\S]*?placeChrome\(\);/, "the same three steps, in the same order");

  const listener = sliceBetween(OVERLAY_JS, "window.addEventListener(\"resize\"", "document.addEventListener(\"fullscreenchange\"");
  assert.match(listener, /if \(!player\) return;\s*scheduleLayout\(\);/, "the listener only schedules");
  assert.equal(/syncPlayerMetrics\(\)|renderFilters\(\)|placeChrome\(\)/.test(listener), false, "and lays out nothing itself");
  assert.match(OVERLAY_JS, /let layoutScheduled = false;/, "the flag is module state beside renderScheduled");
});

// ---------------------------------------------------------------------------
// MF-7 — shortcut scope, quiet contrast, radii
// ---------------------------------------------------------------------------

test("isTypingTarget excludes the input types that cannot take text", () => {
  const block = sliceBetween(OVERLAY_JS, "const NON_TEXT_INPUT_TYPES =", "document.addEventListener(\"keydown\"");
  const regexLiteral = /const NON_TEXT_INPUT_TYPES = (\/[^/]+\/);/.exec(block);
  assert.ok(regexLiteral, "the classification is one regex");
  const NON_TEXT = eval(regexLiteral[1]); // the literal from the source, not a copy

  for (const type of ["range", "checkbox", "radio", "color", "button", "file"]) {
    assert.equal(NON_TEXT.test(type), true, type + " is not a typing target");
  }
  for (const type of ["text", "search", "number", "email", "url", "password", "tel", ""]) {
    assert.equal(NON_TEXT.test(type), false, (type || "(default)") + " can take text");
  }

  assert.match(block, /const tag = el\.tagName\.toLowerCase\(\);\s*if \(tag === "textarea" \|\| tag === "select"\) return true;/, "textarea and select still count");
  assert.match(block, /if \(tag === "input"\) \{\s*const type = String\(el\.type \|\| "text"\)\.toLowerCase\(\);\s*return !NON_TEXT_INPUT_TYPES\.test\(type\);/, "and an input depends on its type");
  assert.match(block, /return el\.isContentEditable === true;/, "contenteditable still counts");
});

test("the quiet action reaches 4.5:1, and radii sit on the 6/4 scale", () => {
  assert.match(OVERLAY_CSS, /--mf-radius-sm: 6px;\s*--mf-radius-xs: 4px;/, "the radius steps are tokens");
  const quiet = sliceBetween(OVERLAY_CSS, ".mosaic-filter-actions__btn--quiet {", ".mosaic-filter-actions__btn--quiet:hover");
  assert.match(quiet, /color: rgba\(255, 255, 255, 0\.5\);/, "50 % white, not 44 %");

  // White at 50 % over the raised panel surface; the 44 % value is kept as the
  // regression record.
  const at44 = contrast(blendWhite(0.44, "#1e2229"), "#1e2229");
  const at50 = contrast(blendWhite(0.5, "#1e2229"), "#1e2229");
  assert.ok(at44 < 4.5, "44 % was " + at44.toFixed(2) + ":1");
  assert.ok(at50 >= 4.5, "50 % is " + at50.toFixed(2) + ":1");

  // 5px and 7px are gone from the chrome's rules.
  assert.equal(/border-radius:\s*5px/.test(OVERLAY_CSS), false, "no 5px radius left");
  assert.equal(/border-radius:\s*7px/.test(OVERLAY_CSS), false, "no 7px radius left");
  assert.match(OVERLAY_CSS, /\.mosaic-filter-switch \{[\s\S]*?border-radius: var\(--mf-radius-sm\);/, "the switch and the segmented control use the 6px step");
  assert.match(OVERLAY_CSS, /\.mosaic-filter-seg \{[\s\S]*?border-radius: var\(--mf-radius-sm\);/);
});
