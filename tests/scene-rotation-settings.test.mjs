/**
 * SceneRotation — settings entry and placement (SR-4), overlay bar and keyboard
 * (SR-5).
 *
 *   node --test "tests/**\/*.test.mjs"
 *
 * (Do not write the recursive test glob unescaped in this header: the
 * star-slash inside it closes the block comment. See AGENTS.md.)
 *
 * SR-4  the controls lived in the Filters tab and placement was switchable only
 *       from the console (window.SceneRotation.placement). SceneRotationSettings.js
 *       adds one Settings > Tools row with the same three choices, written
 *       through the same API; it is optional — without PluginApi it returns
 *       quietly and the overlay (which has no PluginApi dependency) is
 *       untouched.
 * SR-5  the focus ring was a hard-coded cyan, the overlay default sat in the
 *       same corner as QuestingAdventurer's panel at the same z-index, the
 *       resting opacity was 0.35, buttons were 22px, and the only way to reset
 *       the position or rotate from the keyboard was to tab to a specific
 *       button.
 *
 * SceneRotationSettings.js is an IIFE over window.PluginApi + localStorage, so
 * it runs in a node:vm sandbox with both stubbed — that is what makes the
 * "changing a radio calls placement()" check behavioural rather than a grep.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.join(here, "..", "plugins", "SceneRotation");
const read = (name) => readFileSync(path.join(pluginDir, name), "utf8").replace(/\r\n?/g, "\n");
const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, "");

const JS = read("SceneRotation.js");
const SETTINGS_JS = read("SceneRotationSettings.js");
const CSS = stripComments(read("SceneRotation.css"));
const YML = read("SceneRotation.yml");

function sliceBetween(source, startNeedle, endNeedle) {
  const start = source.indexOf(startNeedle);
  assert.ok(start !== -1, startNeedle + " exists");
  const end = source.indexOf(endNeedle, start);
  assert.ok(end !== -1, endNeedle + " follows " + startNeedle);
  return source.slice(start, end);
}

// ---------------------------------------------------------------------------
// SR-4 — the settings row
// ---------------------------------------------------------------------------

test("the manifest loads the overlay first, then the optional settings script, with no requires", () => {
  const order = sliceBetween(YML, "javascript:", "css:");
  const overlayAt = order.indexOf("- SceneRotation.js");
  const settingsAt = order.indexOf("- SceneRotationSettings.js");
  assert.ok(overlayAt !== -1 && settingsAt > overlayAt, "SceneRotation.js loads before SceneRotationSettings.js");
  assert.equal(/^\s*requires:/m.test(YML), false, "no ui.requires: the plugin still has no mandatory dependency");
  // The overlay must stay free of PluginApi / csLib.
  assert.equal(/PluginApi|csLib/.test(stripComments(JS)), false, "SceneRotation.js keeps its zero-dependency baseline");
});

/** Render the stubbed element tree: function components are called, arrays flattened. */
function renderTree(node) {
  if (!node || typeof node !== "object") return node;
  if (Array.isArray(node)) return node.map(renderTree);
  if (typeof node.type === "function") {
    return renderTree(node.type(Object.assign({}, node.props, { children: node.children })));
  }
  return Object.assign({}, node, { children: (node.children || []).map(renderTree) });
}

function collect(node, predicate, out = []) {
  if (!node || typeof node !== "object") return out;
  if (Array.isArray(node)) { node.forEach((n) => collect(n, predicate, out)); return out; }
  if (predicate(node)) out.push(node);
  (node.children || []).forEach((n) => collect(n, predicate, out));
  return out;
}

/** Run the settings script in a sandbox. `pluginApi` false = a host without one. */
function loadSettings(options = {}) {
  const storage = { data: Object.assign({}, options.storage || {}) };
  storage.getItem = (key) => (key in storage.data ? storage.data[key] : null);
  storage.setItem = (key, value) => { storage.data[key] = String(value); };

  const patches = {};
  const placementCalls = [];
  const sandbox = { console };
  sandbox.window = sandbox;
  sandbox.localStorage = storage;
  if (options.pluginApi !== false) {
    sandbox.PluginApi = {
      React: {
        createElement(type, props) {
          return { type, props: props || {}, children: Array.prototype.slice.call(arguments, 2) };
        },
        useState(init) {
          const value = typeof init === "function" ? init() : init;
          return [value, function (next) { sandbox.__lastSet = next; }];
        },
      },
      patch: {
        before(name, fn) {
          patches[name] = (patches[name] || []).concat(fn);
        },
      },
    };
  }
  if (options.overlay !== false) {
    sandbox.SceneRotation = { placement: (mode) => { placementCalls.push(mode); return mode; } };
  }
  vm.createContext(sandbox);
  vm.runInContext(SETTINGS_JS, sandbox, { filename: "SceneRotationSettings.js" });
  return { sandbox, storage, patches, placementCalls };
}

test("without PluginApi the settings script returns quietly and registers nothing", () => {
  const h = loadSettings({ pluginApi: false });
  assert.deepEqual(Object.keys(h.patches), [], "no patch is attempted");
  // And the guard is the first thing the file does.
  assert.match(
    SETTINGS_JS,
    /var PluginApi = window\.PluginApi;\s*if \(!PluginApi \|\| !PluginApi\.React \|\| !PluginApi\.patch \|\| typeof PluginApi\.patch\.before !== "function"\) \{\s*\/\/[^\n]*\n(?:\s*\/\/[^\n]*\n)*\s*return;\s*\}/,
    "a missing PluginApi is a clean early return"
  );
});

test("a radio change persists the choice and tells the overlay", () => {
  const h = loadSettings();
  assert.equal((h.patches.SettingsToolsSection || []).length, 1, "patches SettingsToolsSection once");

  // Stash renders the section twice: the first call gets the row, the second passes through.
  const enhanced = h.patches.SettingsToolsSection[0]({ children: [] });
  assert.equal(enhanced.length, 1);
  assert.equal(enhanced[0].children.length, 1, "the row was appended");
  const passthrough = h.patches.SettingsToolsSection[0]({ children: [] });
  assert.equal(passthrough[0].children.length, 0, "the second render (Scene Tools) is untouched");

  // Render the row (calling the function component) and find the radios.
  const tree = renderTree(enhanced[0].children[0]);
  const radios = collect(tree, (node) => node.type === "input");

  assert.equal(radios.length, 3, "three placement choices");
  assert.deepEqual(radios.map((r) => r.props.value), ["filters", "overlay", "off"]);
  for (const radio of radios) {
    assert.equal(radio.props.type, "radio");
    assert.equal(radio.props.name, "scene-rotation-placement", "one radio group");
  }
  assert.deepEqual(radios.map((r) => r.props.checked), [true, false, false], "default localStorage state checks Filters tab");

  // Picking "overlay" goes through the console API (which persists) immediately.
  radios[1].props.onChange();
  assert.deepEqual(h.placementCalls, ["overlay"], "SceneRotation.placement('overlay') is called");
});

test("stored placement is read back, and the API-less path still persists", () => {
  const stored = loadSettings({ storage: { "SceneRotation.placement": "off" } });
  const row = renderTree(stored.patches.SettingsToolsSection[0]({ children: [] })[0].children[0]);
  const checked = collect(row, (node) => node.type === "input" && node.props.checked).map((n) => n.props.value);
  assert.deepEqual(checked, ["off"], "the stored mode is the checked one");

  // No window.SceneRotation (the overlay failed to load): the choice is still written.
  const noOverlay = loadSettings({ overlay: false });
  const rowEl = renderTree(noOverlay.patches.SettingsToolsSection[0]({ children: [] })[0].children[0]);
  const inputs = collect(rowEl, (node) => node.type === "input");
  inputs[2].props.onChange();
  assert.equal(noOverlay.storage.data["SceneRotation.placement"], "off", "localStorage is written when the API is absent");
});

test("the row has its own labels and hints, and the settings CSS gives the radios a ring", () => {
  for (const text of ["Filters tab", "On-player overlay", "Off"]) {
    assert.ok(SETTINGS_JS.includes('label: "' + text + '"'), "visible label: " + text);
  }
  assert.match(SETTINGS_JS, /role: "radiogroup", "aria-label": "Rotation controls placement"/);
  assert.match(SETTINGS_JS, /h\("h3", null, "Scene Rotation"\)/);
  assert.ok(CSS.includes(".scene-rotation-settings__option input:focus-visible"), "the radios draw a visible focus ring");
  assert.ok(CSS.includes(".scene-rotation-settings__hint"), "and the hint is styled");
});

// ---------------------------------------------------------------------------
// SR-5 — the overlay bar
// ---------------------------------------------------------------------------

test("the focus ring follows the theme instead of a hard-coded cyan", () => {
  const ring = sliceBetween(CSS, ".scene-rotation-bar__button:focus-visible", "}");
  assert.match(ring, /outline: 2px solid var\(--ca-arc, #4fc3f7\);/, "Carbon Arc's signal, cyan as the fallback");
  assert.equal(/outline: 2px solid #4fc3f7/.test(CSS), false, "no literal ring left");
  assert.match(CSS, /\.scene-rotation-bar__button:focus-visible,\s*\.scene-rotation-bar__grip:focus-visible \{/, "the grip (now focusable) gets the same ring");
});

test("the overlay default is bottom-left, clear of QuestingAdventurer and the control bar", () => {
  assert.match(JS, /var CONTROL_BAR_RESERVED = 44;/, "a strip reserved for the videojs control bar");
  const def = sliceBetween(JS, "function defaultBarPos() {", "function placeBar() {");
  assert.match(def, /x: Math\.max\(0, Math\.min\(1, BAR_INSET \/ width\)\)/, "left-aligned");
  assert.match(
    def,
    /y: Math\.max\(0, Math\.min\(1, \(height - barH - BAR_INSET - CONTROL_BAR_RESERVED\) \/ height\)\)/,
    "bottom-aligned, above the reserved strip"
  );
  assert.equal(/x: 1, y: 0/.test(def), false, "the top-right default is gone");
  assert.match(JS, /top-right is where\s*\n?\s*\*?\s*QuestingAdventurer|QuestingAdventurer/, "the reason is recorded next to it");
  // placeBar clears the CSS bottom fallback so inline top does not stretch the bar.
  assert.match(sliceBetween(JS, "function placeBar() {", "function onGripDown"), /bar\.style\.bottom = "auto";/);
  const base = sliceBetween(CSS, ".scene-rotation-bar {", "}");
  assert.match(base, /bottom: 52px;/, "the pre-JS fallback is bottom-anchored too");
  assert.match(base, /top: auto;/);
  assert.match(base, /z-index: 10;/, "z-index unchanged");
});

test("targets are 24px, 32px on touch, and the resting opacity is measured", () => {
  const base = sliceBetween(CSS, ".scene-rotation-bar {", "}");
  assert.match(base, /opacity: 0\.45;/, "resting opacity up from 0.35");
  assert.match(base, /background: rgba\(0, 0, 0, 0\.62\);/, "and a deeper fill to carry the contrast");
  assert.match(CSS, /\.scene-rotation-bar:hover,\s*\.scene-rotation-bar:focus-within,\s*\.scene-rotation-bar--dragging \{\s*opacity: 1;/, "hover/focus/drag stays fully opaque");

  assert.match(sliceBetween(CSS, ".scene-rotation-bar__button {", "}"), /width: 24px;\s*height: 24px;/, "button 24px on desktop");
  assert.match(sliceBetween(CSS, ".scene-rotation-bar__grip {", "}"), /height: 24px;/, "grip 24px tall");
  assert.match(CSS, /@media \(pointer: coarse\) \{[\s\S]*?\.scene-rotation-bar__button \{\s*width: 32px;\s*height: 32px;/, "32px on a coarse pointer");
  assert.equal(/@media \(max-width: 640px\)/.test(CSS), false, "the width breakpoint was replaced by the pointer query");
  assert.match(CSS, /@media \(prefers-reduced-motion: reduce\) \{\s*\.scene-rotation-bar \{\s*transition: none;/, "reduced motion turns the fade off");

  // The measurement the comment quotes: white text on the bar's fill, the whole
  // bar composited at its opacity over a mid-grey (#808080) frame.
  const lin = (v) => { v /= 255; return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
  const lum = (rgb) => 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
  const contrast = (a, b) => { const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x); return (hi + 0.05) / (lo + 0.05); };
  const measure = (opacity, fill) => {
    const video = 128;
    const bg = Math.round(video * (1 - fill) * opacity + video * (1 - opacity));
    const text = Math.round(255 * opacity + video * (1 - opacity));
    return contrast([text, text, text], [bg, bg, bg]);
  };
  const oldRest = measure(0.35, 0.55);
  const newRest = measure(0.45, 0.62);
  const focused = measure(1, 0.62);
  assert.ok(oldRest < 3, "the old 0.35/0.55 rest measured " + oldRest.toFixed(2) + ":1");
  assert.ok(newRest > oldRest, "0.45/0.62 improves it: " + newRest.toFixed(2) + ":1");
  assert.ok(focused >= 4.5, "and hover/focus (opacity 1) clears AA: " + focused.toFixed(2) + ":1");
});

test("the cluster is keyboard-operable: R rotates, 0 clears, the grip resets on Enter", () => {
  const keys = sliceBetween(JS, "function onBarKeyDown(event) {", "function onGripKeyDown(event) {");
  assert.match(keys, /if \(key === "r" \|\| key === "R"\) \{[\s\S]*?rotateBy\(event\.shiftKey \? 270 : 90\);/, "R clockwise, Shift+R counter-clockwise");
  assert.match(keys, /if \(key === "0"\) \{[\s\S]*?set\(0\);/, "0 clears");
  assert.match(keys, /event\.stopPropagation\(\);/, "and videojs's own key handling never sees them");
  assert.match(JS, /bar\.addEventListener\("keydown", onBarKeyDown\);/, "wired on the cluster");
  assert.match(JS, /bar\.setAttribute\("aria-keyshortcuts", "R Shift\+R 0"\);/, "announced to assistive tech");

  const grip = sliceBetween(JS, "function onGripKeyDown(event) {", "function onBarClick(event) {");
  assert.match(grip, /if \(event\.key !== "Enter" && event\.key !== " "\) return;/);
  assert.match(grip, /resetBarPos\(\);/);
  assert.match(JS, /<span class="scene-rotation-bar__grip" role="button" tabindex="0"/, "the grip is in the tab order");
  assert.match(JS, /aria-label="Move the rotation bar\. Press Enter to reset its position"/, "with a name and the instruction");
  assert.match(JS, /grip\.addEventListener\("keydown", onGripKeyDown\);/, "and its keyboard twin is wired");
  // The pointer path is untouched.
  assert.match(JS, /grip\.addEventListener\("dblclick", function \(event\) \{[\s\S]*?resetBarPos\(\);/);
  assert.match(JS, /grip\.addEventListener\("pointerdown", onGripDown\);/);
});
