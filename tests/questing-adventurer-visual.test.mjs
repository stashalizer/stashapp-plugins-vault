/**
 * QuestingAdventurer — quest-log save cost (QA-6) and the visual contract
 * (QA-7).
 *
 *   node --test "tests/**\/*.test.mjs"
 *
 * (Do not write the recursive test glob unescaped in this header: the
 * star-slash inside it closes the block comment. See AGENTS.md.)
 *
 * QA-6  every 800 ms debounce deep-copied the whole log
 *       (JSON.parse(JSON.stringify(questLog)) — up to 200 sessions x 2000
 *       events) and wrote it back whether or not anything had changed since the
 *       last write. The snapshot is now shallow (only the live session is
 *       copied) and a revision counter decides whether there is anything to
 *       write at all, without serializing the log to find out. The stored
 *       shape is unchanged: { schema, sessions } with the same caps, the same
 *       per-session merge on conflict and the same legacy upgrade on load.
 * QA-7  focus rings were a 1px ghost or missing outright, 25 hover rules were
 *       un-gated (sticky on touch), body text was 10-11.5px and two controls
 *       were shorter than a pointer target; the panel declared itself three
 *       times with two different overflow values, and the settings page was a
 *       #fff sans-serif island with rem/em sizing and a 640px breakpoint.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.join(here, "..", "plugins", "QuestingAdventurer");
const read = (name) => readFileSync(path.join(pluginDir, name), "utf8").replace(/\r\n?/g, "\n");
const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, "");

const JS = read("QuestingAdventurer.js");
const CSS_RAW = read("QuestingAdventurer.css");
const CSS = stripComments(CSS_RAW);
const SETTINGS_CSS_RAW = read("QuestingAdventurerSettings.css");
const SETTINGS_CSS = stripComments(SETTINGS_CSS_RAW);

function sliceBetween(source, startNeedle, endNeedle) {
  const start = source.indexOf(startNeedle);
  assert.ok(start !== -1, startNeedle + " exists");
  const end = source.indexOf(endNeedle, start);
  assert.ok(end !== -1, endNeedle + " follows " + startNeedle);
  return source.slice(start, end);
}

// ---------------------------------------------------------------------------
// QA-6 — the quest log snapshot and the skip
// ---------------------------------------------------------------------------

test("the snapshot copies the live session only; everything else is shared", () => {
  const snapshot = sliceBetween(JS, "function snapshotQuestLog() {", "function flushQuestLogSave() {");
  assert.match(snapshot, /const sessions = questLog\.sessions\.map\(function \(session\) \{/, "one pass over the session list, not a deep copy");
  assert.match(snapshot, /if \(session !== currentSession\) return session;/, "an ended session is shared, not cloned");
  assert.match(snapshot, /return Object\.assign\(\{\}, session, \{ events: session\.events\.slice\(\) \}\);/, "only the session being written to is copied");
  assert.match(snapshot, /return \{ schema: LOG_SCHEMA, sessions: sessions \};/, "the stored shape is unchanged");

  const flush = sliceBetween(JS, "function flushQuestLogSave() {", "function scheduleQuestLogSave(immediate) {");
  assert.equal(/JSON\.parse\(JSON\.stringify\(questLog\)\)/.test(flush), false, "no deep copy of the whole log any more");
  assert.match(flush, /const snapshot = snapshotQuestLog\(\);/, "the flush uses it");
});

test("a flush with nothing new since the last write sends nothing", () => {
  assert.match(JS, /let logRevision = 0;/, "a change counter");
  assert.match(JS, /let logSavedRevision = 0;/, "and the counter of the last write that landed");
  assert.match(JS, /function markLogDirty\(\) \{\s*logRevision \+= 1;\s*\}/);

  const flush = sliceBetween(JS, "function flushQuestLogSave() {", "function scheduleQuestLogSave(immediate) {");
  const early = flush.indexOf("if (logRevision === logSavedRevision) return;");
  assert.ok(early !== -1, "the skip exists");
  assert.ok(early < flush.indexOf("storage.saveKey("), "and runs before anything is read or written");
  assert.match(flush, /const revision = logRevision;/, "the revision the snapshot speaks for is captured");
  assert.match(
    flush,
    /\}\)\.then\(function \(\) \{\s*logSaving = false;[\s\S]{0,200}?if \(revision > logSavedRevision\) logSavedRevision = revision;/,
    "only a landed write advances the saved revision"
  );
  const catchBlock = flush.slice(flush.indexOf("}).catch(function (err) {"));
  assert.equal(/logSavedRevision = revision/.test(catchBlock), false, "a failed write leaves it dirty, so the next flush retries");
});

test("every mutation of the log bumps the revision, and load sets the baseline", () => {
  assert.match(JS, /session\.events\.push\(event\);\s*markLogDirty\(\);/, "a recorded event");
  assert.match(JS, /questLog\.sessions\.push\(session\);\s*markLogDirty\(\);/, "a new session");
  assert.match(JS, /currentSession\.endedAt = Date\.now\(\);\s*markLogDirty\(\);/, "a session ending");

  const load = sliceBetween(JS, "async function loadQuestLog() {", "function ensureSession() {");
  assert.match(load, /markLogDirty\(\);\s*logSavedRevision = logRevision;/, "what was just read is the server's copy: nothing is owed until something changes");
});

test("trimQuestLog looks at the live session only, and the stored format is untouched", () => {
  const trim = sliceBetween(JS, "function trimQuestLog() {", "function recordEvent(type, data) {");
  assert.match(trim, /if \(currentSession\) trimSessionEvents\(currentSession\);/, "one check per event, not one per stored session");
  assert.equal(/for \(const session of questLog\.sessions\)/.test(trim), false);

  // Compatibility: the caps, the schema and the conflict merge are as they were.
  assert.match(JS, /const LOG_SCHEMA = 2;/);
  assert.match(JS, /const MAX_SESSIONS = 200;/);
  assert.match(JS, /const MAX_EVENTS_PER_SESSION = 2000;/);
  const flush = sliceBetween(JS, "function flushQuestLogSave() {", "function scheduleQuestLogSave(immediate) {");
  assert.match(flush, /const merged = normalizeQuestLog\(latest\);/, "the conflict merge still normalizes what is on the server (and upgrades legacy sessions)");
  assert.match(flush, /for \(const s of snapshot\.sessions\) byId\[s\.id\] = s;/, "and the snapshot still wins per session id");
  assert.match(flush, /return \{ schema: LOG_SCHEMA, sessions: sessions\.slice\(-MAX_SESSIONS\) \};/);
});

// ---------------------------------------------------------------------------
// QA-7 — panel structure
// ---------------------------------------------------------------------------

test("the panel is declared once, scrolls vertically only, and keeps its containment", () => {
  const base = sliceBetween(CSS, "\n.questing-adventurer-panel {", "\n}");
  assert.match(base, /min-width: 240px;[\s\S]*?max-width: 800px;[\s\S]*?min-height: 80px;[\s\S]*?max-height: 90vh;/, "the resize bounds live in the base block");
  assert.match(base, /overflow-x: hidden;\s*overflow-y: auto;/, "vertical scroll only: no horizontal scrollbar for a long name");
  assert.match(base, /container-type: inline-size;/, "and the container type is declared with them");
  assert.equal(/max-height: none/.test(CSS), false, "the old 'grow forever' line is gone");

  // One top-level declaration of the base selector; the only other match is the
  // @supports feature query and the collapsed override (its own selector).
  assert.equal((CSS.match(/\n\.questing-adventurer-panel \{/g) || []).length, 1, "one base block");
  // The two nested ones are feature/token overrides, not a second base block:
  // the @supports backdrop-filter block and the coarse-pointer --qa-ctl token.
  assert.equal((CSS.match(/\n  \.questing-adventurer-panel \{/g) || []).length, 2, "only the @supports and the coarse-pointer override remain nested");
  assert.match(CSS, /@supports \(backdrop-filter: blur\(1px\)\) or \(-webkit-backdrop-filter: blur\(1px\)\) \{\s*\.questing-adventurer-panel \{/);
  assert.match(CSS, /@media \(pointer: coarse\) \{\s*\.questing-adventurer-panel \{\s*--qa-ctl: 30px;/);
  assert.equal(/overflow: auto;/.test(CSS), false, "no two-axis overflow left");

  // Regression checklist: the collapsed override still comes last and resets
  // the containment so the chip can shrink.
  const collapsedAt = CSS.indexOf(".questing-adventurer-panel--collapsed {\n  min-width: 0;");
  assert.ok(collapsedAt > CSS.indexOf("container-type: inline-size;"), "the collapsed override still follows the base sizing rules");
  const collapsed = CSS.slice(collapsedAt, CSS.indexOf("}", collapsedAt));
  assert.match(collapsed, /container-type: normal;/);
  assert.match(collapsed, /width: fit-content;/);
});

// ---------------------------------------------------------------------------
// QA-7 — focus, hover, type and targets
// ---------------------------------------------------------------------------

test("one 2px focus ring replaces the ghost rings and the outline:none list", () => {
  assert.match(CSS, /--qa-focus: var\(--ca-arc, var\(--qa-accent\)\);/, "the ring colour follows the theme");
  assert.match(CSS, /\.questing-adventurer-panel :focus-visible \{\s*outline: 2px solid var\(--qa-focus\);\s*outline-offset: 2px;/, "one rule for every control in the panel");
  assert.equal((CSS.match(/outline: 1px solid/g) || []).length, 0, "no 1px ghost rings left");
  const outlines = CSS.match(/outline: none;/g) || [];
  assert.equal(outlines.length, 1, "outline:none survives only on the panel container");
  assert.match(CSS, /\.questing-adventurer-panel:focus \{\s*outline: none;/, "which is the programmatic-focus container, not a control");
  assert.equal(/outline: none/.test(CSS.slice(CSS.indexOf("__opacity-slider"))), false, "the opacity slider has a ring now");
});

test("every hover rule is gated behind a real hover capability", () => {
  const mediaAt = CSS.indexOf("@media (hover: hover) and (pointer: fine) {");
  assert.ok(mediaAt !== -1, "one gated block");
  const outside = CSS.slice(0, mediaAt);
  assert.equal((outside.match(/:hover/g) || []).length, 0, "no :hover state outside the gate");
  const gated = CSS.slice(mediaAt);
  // The split mixed rules kept their keyboard half outside.
  assert.equal((CSS.match(/:focus-within/g) || []).length >= 2, true, "the focus-within halves stay where they were");
  assert.equal(/\.questing-adventurer-panel__opacity-control:focus-within \.questing-adventurer-panel__opacity-slider \{/.test(outside), true);
  assert.equal((gated.match(/:hover/g) || []).length >= 26, true, "all 26 hover rules moved in");
  assert.equal(/data-action="delete-move"\]:hover/.test(CSS), false, "the stale delete-move selector (renamed to detach-move in 0.16.4) is gone");
  assert.match(gated, /data-action="detach-move"\]:hover/, "and the danger hover points at the real action");
});

test("panel text is 12px or more; the 11px step is only micro labels and badges", () => {
  const sizes = [];
  const re = /font-size:\s*([0-9.]+)px/g;
  let m;
  while ((m = re.exec(CSS))) sizes.push(parseFloat(m[1]));
  assert.equal(sizes.some((v) => v > 0 && v < 11), false, "nothing between 0 and 11px: " + JSON.stringify(sizes.filter((v) => v > 0 && v < 11)));
  // font-size: 0 (no unit) is the complete button hiding its glyph until done.
  assert.equal((CSS.match(/font-size: 0;/g) || []).length, 1, "font-size: 0 exists only on the complete button");

  for (const [label, needle] of [
    ["header button", /\.questing-adventurer-panel__header button \{[\s\S]*?font-size: 12px;/],
    ["quest log", /\.questing-adventurer-panel__quest-log \{[\s\S]*?font-size: 12px;/],
    ["quest log row", /\.questing-adventurer-panel__quest-log-row \{[\s\S]*?font-size: 12px;/],
    ["library empty", /\.questing-adventurer-panel__library-empty \{[\s\S]*?font-size: 12px;/],
    ["prompt button", /\.questing-adventurer-panel__prompt-actions button \{[\s\S]*?font-size: 12px;/],
  ]) {
    assert.match(CSS, needle, label + " is at the 12px body step");
  }
  // The upper-case micro labels stay at 11.
  for (const label of ["header-title", "quest-log-header", "library-header", "prompt-label"]) {
    assert.match(CSS, new RegExp("\\.questing-adventurer-panel__" + label + " \\{[\\s\\S]*?font-size: 11px;"), label + " is an 11px micro label");
  }
});

test("the tick and the trigger picker are 24px targets, 32px on touch", () => {
  const done = sliceBetween(CSS, ".questing-adventurer-panel__controls .questing-adventurer-panel__complete-button {", "}");
  assert.match(done, /height: clamp\(24px, 4\.6cqi, 28px\);/, "24px floor on the most-pressed control");
  assert.match(done, /width: clamp\(24px, 4\.6cqi, 28px\);/);

  const coarse = sliceBetween(CSS, "@media (pointer: coarse) {", "\n}\n");
  assert.match(coarse, /\.questing-adventurer-panel__complete-button \{\s*width: 32px;\s*height: 32px;\s*\}/, "32px on a coarse pointer, not the old 22px");

  const picker = sliceBetween(CSS, ".questing-adventurer-panel__library-trigger-picker {", "}");
  assert.match(picker, /height: 24px;/);
});

// ---------------------------------------------------------------------------
// QA-7 — the settings page
// ---------------------------------------------------------------------------

test("the settings page takes the host palette and the host font", () => {
  assert.match(SETTINGS_CSS, /--qa-set-accent: var\(--ca-arc, var\(--bs-primary, #93b8e0\)\);/, "theme signal, then host primary, then the old blue");
  assert.match(SETTINGS_CSS, /--qa-set-text: var\(--bs-body-color, #f1f5f9\);/);
  assert.match(SETTINGS_CSS, /font-family: inherit;/, "no sans-serif island");
  assert.equal(/sans-serif/.test(SETTINGS_CSS), false);
  assert.equal(/#fff\b/.test(SETTINGS_CSS), false, "no literal white");
  assert.equal(/font-size:\s*[0-9.]+(rem|em)/.test(SETTINGS_CSS), false, "no rem/em font sizes: px only, so a theme's root size cannot rescale the page");
});

test("the settings page has one ring, gated hover, a 760px breakpoint and a touch step", () => {
  const rings = SETTINGS_CSS.match(/:focus-visible\s*\{[^}]*outline/g) || [];
  assert.equal(rings.length, 1, "one focus-visible ring rule");
  assert.match(SETTINGS_CSS, /\.questing-adventurer-settings :focus-visible \{\s*outline: 2px solid var\(--qa-set-accent\);\s*outline-offset: 2px;/);

  const mediaAt = SETTINGS_CSS.indexOf("@media (hover: hover) and (pointer: fine) {");
  assert.ok(mediaAt !== -1);
  assert.equal((SETTINGS_CSS.slice(0, mediaAt).match(/:hover/g) || []).length, 0, "no hover state outside the gate");
  assert.equal((SETTINGS_CSS.match(/@media \(max-width: 760px\)/g) || []).length, 1, "the breakpoint moved from 640px to 760px");
  assert.equal(/max-width: 640px/.test(SETTINGS_CSS), false);
  assert.match(SETTINGS_CSS, /@media \(pointer: coarse\) \{\s*\.questing-adventurer-settings__controls button \{\s*min-width: 32px;\s*min-height: 32px;/, "32px targets on touch");
  assert.match(SETTINGS_CSS, /@media \(prefers-reduced-motion: reduce\) \{/, "and a reduced-motion block");
});

test("active is no longer carried by colour alone", () => {
  const active = sliceBetween(SETTINGS_CSS, ".questing-adventurer-settings__active-btn {", "}");
  assert.match(active, /border: 1px solid currentColor;/, "a border as well as the tint");
  assert.match(active, /font-weight: 700;/, "and a weight, on top of the ● / ○ glyph the button carries");
  assert.match(SETTINGS_CSS, /\.questing-adventurer-settings__inactive-btn \{[\s\S]*?border: 1px solid transparent;/, "the inactive twin has no border, so the difference is structural");
});
