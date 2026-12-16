/**
 * Tests for AudioSupportShared — the soundtrack-link model and scene labels.
 *
 *   node --test tests/
 *
 * No dependencies and no bundler: AudioSupportShared.js is a browser IIFE that
 * only touches `window`, so it runs unchanged inside a node:vm sandbox. The
 * alternative — pulling in jsdom or a DOM shim — would test a different object
 * than the one Stash loads.
 *
 * Values that cross the realm boundary (everything the sandbox creates) are
 * converted with `snap()` before a strict comparison, because a strict deep
 * equality also compares prototypes and the sandbox has its own Object/Array.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.join(here, "..", "plugins", "AudioSupport");
const sharedPath = path.join(pluginDir, "AudioSupportShared.js");
// Normalized so a Windows checkout with CRLF reads the same text (see .gitattributes).
const read = (name) => readFileSync(path.join(pluginDir, name), "utf8").replace(/\r\n?/g, "\n");

function loadShared() {
  const sandbox = { window: {} };
  vm.runInNewContext(readFileSync(sharedPath, "utf8"), sandbox, { filename: sharedPath });
  return sandbox.window.AudioSupportShared;
}

const S = loadShared();
const snap = (value) => JSON.parse(JSON.stringify(value));
const stripComments = (source) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");

// --- link keys -------------------------------------------------------------

test("linkKey encodes an audio scene id and rejects anything else", () => {
  assert.equal(S.linkKey(6432), "BGM_6432");
  assert.equal(S.linkKey("6432"), "BGM_6432");
  assert.equal(S.linkKey(" 6432 "), "BGM_6432", "surrounding whitespace is trimmed");

  for (const bad of [null, undefined, "", "abc", "64a32", "-1", "1.5", 0, "0", "06432", {}, []]) {
    assert.equal(S.linkKey(bad), null, "rejects " + JSON.stringify(bad));
  }
});

test("a non-canonical id never becomes a second key for the same scene", () => {
  // "06432" would resolve to scene 6432 but a reverse lookup asks for
  // `BGM_6432`, so such a key would be invisible and look deleted.
  assert.equal(S.linkKey("06432"), null);
  assert.equal(S.parseLinkKey("BGM_06432"), null);
  assert.equal(S.parseLinkKey("BGM_0"), null);
});

test("linkKey respects the 64 character custom field name limit", () => {
  const longId = "9".repeat(S.MAX_FIELD_NAME_LENGTH);
  assert.equal(S.linkKey(longId), null, "prefix + id must stay within the limit");

  const fits = "9".repeat(S.MAX_FIELD_NAME_LENGTH - S.LINK_PREFIX.length);
  assert.equal(S.linkKey(fits), "BGM_" + fits);
});

test("parseLinkKey is the inverse of linkKey and ignores foreign keys", () => {
  assert.equal(S.parseLinkKey("BGM_6432"), "6432");
  assert.equal(S.parseLinkKey(S.linkKey("77")), "77");

  for (const foreign of ["AudioMeta", "AudioLyrics", "RelatedScenes", "BGM_", "BGM_abc", "bgm_6432", "XBGM_6432", 42, null, undefined]) {
    assert.equal(S.parseLinkKey(foreign), null, "ignores " + JSON.stringify(foreign));
  }
});

test("linkedAudioIds reads only our keys, dedupes and sorts numerically", () => {
  const fields = {
    BGM_6432: "1",
    BGM_100: "1",
    BGM_9: "1",
    AudioMeta: '{"audio_codec":"mp3"}',
    RelatedScenes: '["12"]',
    AudioBookmarks: "[]",
  };

  assert.deepEqual(snap(S.linkedAudioIds(fields)), ["9", "100", "6432"], "numeric, not lexicographic");
  assert.deepEqual(snap(S.linkedAudioIds({})), []);
  assert.deepEqual(snap(S.linkedAudioIds(null)), []);
  assert.deepEqual(snap(S.linkedAudioIds(undefined)), []);
  assert.deepEqual(snap(S.linkedAudioIds("BGM_1")), [], "a non-object is not a field map");
});

test("isLinked answers for one audio id only", () => {
  const fields = { BGM_6432: "1", AudioMeta: "{}" };

  assert.equal(S.isLinked(fields, 6432), true);
  assert.equal(S.isLinked(fields, "6432"), true);
  assert.equal(S.isLinked(fields, 6433), false);
  assert.equal(S.isLinked(null, 6432), false);
  assert.equal(S.isLinked(fields, "abc"), false);
});

test("diffLinkIds reports what to add and what to remove", () => {
  assert.deepEqual(snap(S.diffLinkIds(["1", "2"], ["2", "3"])), { add: ["3"], remove: ["1"] });
  assert.deepEqual(snap(S.diffLinkIds([], ["1"])), { add: ["1"], remove: [] });
  assert.deepEqual(snap(S.diffLinkIds(["1"], [])), { add: [], remove: ["1"] });
  assert.deepEqual(snap(S.diffLinkIds(["1", "1"], ["1"])), { add: [], remove: [] }, "duplicates collapse");
  assert.deepEqual(snap(S.diffLinkIds(null, null)), { add: [], remove: [] });
});

// --- GraphQL inputs --------------------------------------------------------

test("linkInput writes one partial key per audio id", () => {
  assert.deepEqual(snap(S.linkInput(101, [6432, "6500"])), {
    id: "101",
    custom_fields: {
      partial: { BGM_6432: "1", BGM_6500: "1" },
    },
  });

  // partial, never full: AudioMeta / AudioLyrics / RelatedScenes on the same
  // scene must survive a link write.
  assert.equal(Object.prototype.hasOwnProperty.call(S.linkInput(101, [1]).custom_fields, "full"), false);
});

test("linkInput skips invalid ids and returns null when nothing is left", () => {
  assert.deepEqual(snap(S.linkInput(101, ["abc", 6432])), {
    id: "101",
    custom_fields: { partial: { BGM_6432: "1" } },
  });
  assert.equal(S.linkInput(101, []), null);
  assert.equal(S.linkInput(101, ["abc", null]), null);
});

test("unlinkInput removes keys instead of emptying them", () => {
  assert.deepEqual(snap(S.unlinkInput(101, [6432, 6432])), {
    id: "101",
    custom_fields: { remove: ["BGM_6432"] },
  });
  assert.equal(S.unlinkInput(101, []), null);
  assert.equal(S.unlinkInput(101, ["nope"]), null);
});

test("reverseSceneFilter is a NOT_NULL lookup on the audio's key", () => {
  assert.deepEqual(snap(S.reverseSceneFilter(6432)), {
    custom_fields: [{ field: "BGM_6432", modifier: "NOT_NULL" }],
  });
  assert.equal(S.reverseSceneFilter("abc"), null);
});

test("the picker filters split audio from video by video_codec", () => {
  assert.deepEqual(snap(S.audioSceneFilter("")), { video_codec: { value: "", modifier: "EQUALS" } });
  assert.deepEqual(snap(S.videoSceneFilter("")), { video_codec: { value: "", modifier: "NOT_EQUALS" } });

  // A search term narrows by path, not title: Stash leaves audio titles empty.
  assert.deepEqual(snap(S.audioSceneFilter("  phonk ")), {
    video_codec: { value: "", modifier: "EQUALS" },
    path: { value: "phonk", modifier: "INCLUDES" },
  });
  assert.deepEqual(snap(S.videoSceneFilter("op.27")), {
    video_codec: { value: "", modifier: "NOT_EQUALS" },
    path: { value: "op.27", modifier: "INCLUDES" },
  });
});

// --- scene labels ----------------------------------------------------------

test("getSceneDisplayName prefers the file's base name without extension", () => {
  assert.equal(S.getSceneDisplayName({ files: [{ path: "D:\\Music\\Album\\01 - Track.flac" }] }), "01 - Track");
  assert.equal(S.getSceneDisplayName({ files: [{ path: "/media/audio/song.mp3" }] }), "song");
  assert.equal(S.getSceneDisplayName({ files: [{ path: "x:\\!audio\\bgm\\Ahegao-[Bemax]-Drift Phonk 2022.mp3" }] }), "Ahegao-[Bemax]-Drift Phonk 2022");
});

test("getSceneDisplayName falls back to the title, then to a literal", () => {
  assert.equal(S.getSceneDisplayName({ files: [], title: "C:\\imports\\track.m4a" }), "track");
  assert.equal(S.getSceneDisplayName({ files: [{ path: "" }], title: "Op. 27 No. 2" }), "Op. 27 No. 2", "dots that are not an extension stay");
  assert.equal(S.getSceneDisplayName({ files: [{ path: "" }], title: "" }), "Audio");
  assert.equal(S.getSceneDisplayName(null), "Audio");
});

test("splitPath normalizes Windows separators", () => {
  assert.deepEqual(snap(S.splitPath("D:\\Music\\Album\\01.flac")), ["D:", "Music", "Album", "01.flac"]);
  assert.deepEqual(snap(S.splitPath("/a/b/c")), ["", "a", "b", "c"]);
  assert.deepEqual(snap(S.splitPath("")), []);
  assert.equal(S.getBaseName("D:\\Music\\01.flac"), "01.flac");
  assert.equal(S.getBaseName(""), "");
});

test("formatDuration renders m:ss and h:mm:ss", () => {
  assert.equal(S.formatDuration(0), "0:00");
  assert.equal(S.formatDuration(9.7), "0:09");
  assert.equal(S.formatDuration(112.33), "1:52");
  assert.equal(S.formatDuration(3661), "1:01:01");
  assert.equal(S.formatDuration(null), "");
  assert.equal(S.formatDuration(-5), "");
  assert.equal(S.formatDuration("abc"), "");
});

// --- audio detection -------------------------------------------------------

test("isAudioScene matches the hook's predicate", () => {
  assert.equal(S.isAudioScene({ files: [{ video_codec: "", width: 0 }] }), true);
  assert.equal(S.isAudioScene({ files: [{ video_codec: null, width: null }] }), true);
  assert.equal(S.isAudioScene({ files: [{ video_codec: undefined, width: undefined }] }), true);
  assert.equal(S.isAudioScene({ files: [{ video_codec: "h264", width: 1920 }] }), false);
  assert.equal(S.isAudioScene({ files: [] }), false, "a scene with no file is not audio");
  assert.equal(S.isAudioScene({}), false);
  assert.equal(S.isAudioScene(null), false);
});

// --- module hygiene --------------------------------------------------------

test("the shared module stays pure: no DOM, no network, no plugin globals", () => {
  const source = stripComments(read("AudioSupportShared.js"));

  for (const forbidden of ["document", "window.PluginApi", "PluginApi", "csLib", "fetch(", "XMLHttpRequest", "localStorage", "AudioSupportStorage"]) {
    assert.equal(source.includes(forbidden), false, "must not reference " + forbidden);
  }
});

test("the manifest loads the shared module first and ships the links surface", () => {
  const yml = read("AudioSupport.yml");

  assert.match(yml, /^version: 0\.10\.5$/m);

  const scripts = yml
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("- AudioSupport") && line.endsWith(".js"));
  const index = (name) => scripts.indexOf("- " + name);

  assert.ok(index("AudioSupportShared.js") >= 0, "the shared module is listed");
  assert.ok(index("AudioSupportLinks.js") >= 0, "the links surface is listed");
  assert.ok(
    index("AudioSupportShared.js") < index("AudioSupport.js") &&
      index("AudioSupportShared.js") < index("AudioSupportSettings.js") &&
      index("AudioSupportShared.js") < index("AudioSupportLinks.js"),
    "the shared module must load before every surface that reads it"
  );
  assert.ok(yml.includes("- AudioSupportLinks.css"), "the links stylesheet is listed");
  assert.ok(yml.includes("mode: cleanLinks"), "the cleanup task is registered");
});

test("the manifest description is a quoted scalar", () => {
  const line = read("AudioSupport.yml")
    .split(/\r?\n/)
    .find((entry) => entry.startsWith("description:"));

  assert.ok(line, "the manifest has a description");
  const value = line.trim().slice("description:".length).trim();
  assert.equal(value.startsWith('"'), true);
  assert.equal(value.endsWith('"'), true);
});

test("the links stylesheet stays inside its own selector prefix", () => {
  const clean = read("AudioSupportLinks.css").replace(/\/\*[\s\S]*?\*\//g, "");

  const selectors = [];
  let buffer = "";

  for (const char of clean) {
    if (char === "{") {
      selectors.push(buffer.trim());
      buffer = "";
    } else if (char === "}" || char === ";") {
      buffer = "";
    } else {
      buffer += char;
    }
  }

  const rules = selectors.filter(Boolean);
  assert.ok(rules.length > 0, "the stylesheet has rules");

  for (const rule of rules) {
    if (rule.startsWith("@")) {
      assert.match(rule, /^@media\s/, "the only at-rule allowed is a media query: " + rule);
      continue;
    }
    for (const part of rule.split(",")) {
      assert.ok(
        part.trim().startsWith(".audio-support-links"),
        "every selector must be scoped: " + part.trim()
      );
    }
  }

  // A theme remaps --bs-* variables; defining our own tokens here would fight it.
  assert.equal(/--[a-z-]+\s*:/.test(clean), false, "the stylesheet defines no design tokens");
});

// --- backend hook ----------------------------------------------------------

test("the cleanup task is dispatched and stays ES5.1", () => {
  const hook = read("AudioSupportHook.js").replace(/\r\n/g, "\n");

  assert.ok(hook.includes('input.Args.mode === "cleanLinks"'), "main dispatches the mode");
  assert.ok(hook.includes("function handleCleanLinks()"), "the handler exists");
  assert.ok(
    /custom_fields:\s*\{\s*remove:\s*keys/.test(hook),
    "it unlinks with remove, not an empty value"
  );

  // The Goja VM is ES5.1 only: no arrow functions, const/let, template literals
  // or async. One of these in the hook fails at load and the plugin goes silent.
  for (const [label, pattern] of [
    ["arrow function", /=>/],
    ["const", /\bconst\s/],
    ["let", /\blet\s/],
    ["template literal", /`/],
    ["async", /\basync\b/],
  ]) {
    assert.equal(pattern.test(hook), false, "hook must not use " + label);
  }
});

// --- Soundtrack tab (AS-8) --------------------------------------------------
//
// The tab is a React component over an Apollo client, so these read the source
// for the shape of the paths the browser takes. What is asserted is the
// contract the audit asked for: an error is never shown with the empty
// sentence, a link is never removed by one click, the lists say how many rows
// they are showing and can ask for more, and focus lands on something.

const LINKS = read("AudioSupportLinks.js");
const LINKS_CSS = read("AudioSupportLinks.css");

function branch(source, startNeedle, endNeedle) {
  const start = source.indexOf(startNeedle);
  assert.ok(start !== -1, startNeedle + " exists");
  const end = source.indexOf(endNeedle, start);
  assert.ok(end !== -1, endNeedle + " follows " + startNeedle);
  return source.slice(start, end);
}

test("a failed load is an alert with Retry, and never the empty sentence", () => {
  const loadBranch = branch(LINKS, "loadError\n          ? h(", ": loading && !rows.length");

  assert.match(loadBranch, /Alert,\s*\{ variant: "danger", role: "alert", className: "audio-support-links__alert" \}/, "the failure is an alert");
  assert.match(loadBranch, /onClick: function \(\) \{ load\(\); \}/, "and Retry reads again");
  assert.match(loadBranch, /"Retry"/);
  assert.ok(
    !loadBranch.includes("audio-support-links__empty"),
    "a load that failed must not also claim there is no soundtrack linked"
  );

  // The empty paragraph is the last resort of the same chain, so it can only
  // be reached when the error and the loading branches did not match.
  const emptyAt = LINKS.indexOf('h("p", { className: "audio-support-links__empty" }, emptyText)');
  const errorAt = LINKS.indexOf("loadError\n          ? h(");
  assert.ok(emptyAt > errorAt, "the empty sentence sits behind the error branch");
  assert.match(LINKS, /\n\s+: h\("p", \{ className: "audio-support-links__empty" \}, emptyText\)\n/, "and is the final else of that chain");
});

test("a failed write keeps the list on screen and can be retried with the same input", () => {
  // One `error` state for both a failed load and a failed write used to wipe
  // the list: the rows are still true when a write fails, so they stay.
  assert.match(LINKS, /var s2b = useState\(null\);\s*var writeError = s2b\[0\];/, "a write failure has its own state");
  assert.match(LINKS, /pendingWrite\.current = \{ input: input, done: done, focusAfter: focusAfter \};/);

  const failPath = branch(LINKS, '.catch(function (err) {\n          console.error("AudioSupport links: write failed", err);', ".then(function () {");
  assert.match(failPath, /setWriteError\("Could not save the change; the link is unchanged\."\);/, "the message says nothing was written");
  assert.ok(!failPath.includes("setLoadError"), "a failed write does not replace the list");

  const retry = branch(LINKS, "function retryWrite() {", "function handleLink(");
  assert.match(retry, /applyWrite\(last\.input, last\.done, last\.focusAfter\);/, "Retry re-sends the same input");

  // The write error sits above the list, in its own row with a Retry button.
  const writeBranch = branch(LINKS, "writeError\n          ? h(", "loadError\n          ? h(");
  assert.match(writeBranch, /role: "alert"/);
  assert.match(writeBranch, /onClick: retryWrite/);
});

test("a link is never removed by one click: Unlink asks first, and Esc backs out", () => {
  // With nothing to undo, the confirm is inline in the row it belongs to.
  assert.match(LINKS, /var s18 = useState\(null\);\s*var confirmId = s18\[0\];/);
  assert.match(LINKS, /props\.confirming\s*\?\s*h\(\s*React\.Fragment/, "the row swaps its button set while confirming");
  assert.match(LINKS, /props\.busy \? "Working\\u2026" : "Confirm unlink"/, "the second click is labelled for what it does");
  assert.match(LINKS, /"Keep " \+ name \+ " linked"/, "and Cancel names what it keeps");
  assert.match(LINKS, /onClick: props\.onAskConfirm/, "the first button only asks");
  assert.match(LINKS, /onClick: props\.onConfirm/, "the write is on the confirm button");
  assert.match(LINKS, /onClick: props\.onCancel/);

  // Esc cancels, on the row that owns the confirm.
  assert.match(
    LINKS,
    /if \(event\.key === "Escape" && confirming\) \{\s*event\.stopPropagation\(\);\s*cancelUnlink\(id\);/,
    "Esc puts the row back"
  );
  // And the confirm state is cleared before the write, so a failure leaves the
  // row in its resting state with the link still there.
  const confirmUnlinkFn = branch(LINKS, "function confirmUnlink(targetId, index) {", "if (!sceneId) return null;");
  assert.match(confirmUnlinkFn, /setConfirmId\(null\);\s*applyWrite\(input, "Unlinked\.", /);
});

test("focus follows the row: into Confirm, back to Unlink, to a neighbour, or to the search box", () => {
  // Ids are derived from the scene id so a neighbour can be focused by name
  // after the list has been re-read.
  assert.match(LINKS, /function unlinkId\(rowId\) \{ return "audio-support-links-unlink-" \+ rowId; \}/);
  assert.match(LINKS, /function confirmUnlinkId\(rowId\) \{ return "audio-support-links-confirm-" \+ rowId; \}/);
  assert.match(LINKS, /function linkId\(rowId\) \{ return "audio-support-links-link-" \+ rowId; \}/);
  assert.match(LINKS, /var SEARCH_INPUT_ID = "audio-support-links-search";/);

  assert.match(LINKS, /function askUnlink\(targetId\) \{\s*setConfirmId\(String\(targetId\)\);\s*setFocusTarget\(confirmUnlinkId\(targetId\)\);/, "asking moves the caret to Confirm");
  assert.match(LINKS, /function cancelUnlink\(targetId\) \{\s*setConfirmId\(null\);\s*setFocusTarget\(unlinkId\(targetId\)\);/, "cancelling puts it back on Unlink");

  // After a delete the caret goes to the row that slid into place, or the one
  // above it, and to the search box when the list is now empty.
  const confirmUnlinkFn = branch(LINKS, "function confirmUnlink(targetId, index) {", "if (!sceneId) return null;");
  assert.match(confirmUnlinkFn, /var neighbour = rows\[index \+ 1\] \|\| rows\[index - 1\];/);
  assert.match(confirmUnlinkFn, /applyWrite\(input, "Unlinked\.", neighbour \? unlinkId\(neighbour\.id\) : SEARCH_INPUT_ID\);/);

  // A link lands the caret in the search box: the picker re-filters a moment
  // later and the row it was on is about to go.
  assert.match(LINKS, /applyWrite\(input, "Linked\.", SEARCH_INPUT_ID\);/);

  // The focus itself happens after the render that produced the node.
  assert.match(LINKS, /useEffect\(function \(\) \{\s*if \(!focusTarget\) return;\s*setFocusTarget\(null\);\s*focusById\(focusTarget\);\s*\}, \[focusTarget\]\);/);
  assert.match(LINKS, /if \(focusAfter\) setFocusTarget\(focusAfter\);/, "the write handler hands over the target");
});

test("row buttons name the scene, not just its title", () => {
  assert.match(
    LINKS,
    /var name = \(shared\.getSceneDisplayName\(row\) \|\| "Untitled"\) \+ " \(scene " \+ id \+ "\)";/,
    "the accessible name carries the id as well as the name"
  );
  assert.match(LINKS, /"aria-label": "Unlink " \+ name,/);
  assert.match(LINKS, /"aria-label": "Confirm unlink " \+ name,/);
  assert.match(LINKS, /"aria-label": "Link " \+ name,/);
  assert.match(LINKS, /"aria-label": "Keep " \+ name \+ " linked",/);
});

test("both lists say how many rows they are showing, and can load more", () => {
  // The count comes from the query, not from the length of one page.
  assert.match(LINKS, /var s10 = useState\(LIST_PAGE_SIZE\);\s*var listLimit = s10\[0\];/);
  assert.match(LINKS, /var s11 = useState\(PICKER_PAGE_SIZE\);\s*var pickerLimit = s11\[0\];/);
  assert.match(LINKS, /setListLimit\(listLimit \+ LIST_PAGE_SIZE\)/, "the linked list asks for the next page");
  assert.match(LINKS, /setPickerLimit\(pickerLimit \+ PICKER_PAGE_SIZE\)/, "and so does the picker");
  assert.match(LINKS, /per_page: listLimit,/, "the linked list's page size is the state, not a constant");
  assert.match(LINKS, /per_page: pickerLimit, sort: "path"/, "and the picker's too");
  assert.match(LINKS, /\[sceneId, listLimit\]/, "a new page size re-reads the list");
  // AS-9: the search effect's dependencies are primitives only. `rows` (a new
  // array after every write) and `scene` (a new object after every re-read)
  // were both in there, so each link or unlink bought a second query 300 ms
  // later for a list the user had not touched.
  assert.match(LINKS, /\[sceneId, hasScene, isAudio, term, pickerLimit, searchNonce\]/, "and re-runs the search");
  assert.match(LINKS, /var hasScene = !!scene;/, "the scene is passed in as a boolean, not as its object identity");
  assert.equal(/\[[^\]]*\brows\b[^\]]*\]/.test(LINKS), false, "no effect lists rows as a dependency any more");

  // "Showing N of M" is only offered while there is more to ask for.
  assert.match(LINKS, /var listPageable = isAudio && rows\.length < total;/);
  assert.match(LINKS, /"Showing " \+ rows\.length \+ " of " \+ total/);
  assert.match(LINKS, /pickerFetched < pickerTotal/, "the picker's pager is tied to the count");
  assert.match(LINKS, /"Showing " \+ pickerFetched \+ " of " \+ pickerTotal/);
  assert.match(LINKS, /setPickerTotal\(result\.count\)/, "the count the query returned is kept");
  // What was fetched is the server's row count, kept whole: which of those rows
  // is on screen is decided at render time (see the next test).
  assert.match(LINKS, /setPickerRows\(result\.scenes\);/, "the picker keeps the rows the server returned");
  assert.match(LINKS, /var pickerFetched = pickerRows\.length;/, "and counts them, rather than counting a filtered copy");
});

test("the picker tells 'nothing matched' from 'already linked' from 'this scene'", () => {
  assert.match(LINKS, /var s16 = useState\(null\);\s*var searchError = s16\[0\];/, "a failed search has its own state");
  const catchPath = branch(LINKS, '.catch(function (err) {\n              // A search that failed is not a search with no matches', ".then(function () {");
  assert.match(catchPath, /setSearchError\("Could not search the library\./, "the failure is reported as a failure");
  assert.match(catchPath, /setPickerRows\(\[\]\);/, "with no rows kept for it");

  // The empty sentence is chosen from the counts, never from "the list is empty".
  assert.match(LINKS, /pickerFetched === 0\) \{\s*pickerEmptyText = "No scenes match that path\.";/);
  assert.match(
    LINKS,
    /hiddenAll === pickerHiddenSelf && pickerHiddenSelf > 0\) \{\s*pickerEmptyText = "The only scene matching that path is this one — a scene cannot be linked to itself\.";/,
    "the current scene being filtered out is its own sentence"
  );
  assert.match(LINKS, /" already linked\.";/, "and so is 'everything here is already linked'");

  // AS-9: the two hidden counts are derived at render time, from the rows the
  // search returned and the linked set the list holds — so linking a row makes
  // it vanish from the picker without a second query.
  assert.match(LINKS, /var visibleRows = pickerRows\.filter\(function \(candidate\) \{/, "what is on screen is filtered at render time");
  assert.match(LINKS, /var pickerHiddenSelf = 0;\s*for \(var s = 0; s < pickerRows\.length; s\+\+\)/, "the current scene is counted, not assumed");
  assert.match(LINKS, /var pickerHiddenLinked = Math\.max\(0, pickerFetched - visibleRows\.length - pickerHiddenSelf\);/);
  assert.match(LINKS, /linkedNow\[sceneId\] = true;/, "and the current scene counts as linked");

  // A search error renders its own alert with Retry, in place of the empty text.
  const searchBranch = branch(LINKS, "searchError\n          ? h(", ": searching");
  assert.match(searchBranch, /role: "alert"/);
  assert.match(searchBranch, /setSearchNonce\(searchNonce \+ 1\)/, "Retry asks again");
  assert.match(searchBranch, /"Retry"/);

  // The pager styles exist for the row that says so.
  assert.match(LINKS_CSS, /\.audio-support-links__pager \{/);
  assert.match(LINKS_CSS, /\.audio-support-links__error-row \{/);
});

// --- query discipline (AS-9) ------------------------------------------------

test("the two components on a scene page share one findScene", () => {
  // The tab label (for the count) and the pane (for the list) both want the
  // same scene, and each used to issue its own query. One short cache covers
  // both; a write drops the entry so the next read is fresh.
  assert.match(LINKS, /var SCENE_CACHE_MS = 15000;/);
  assert.match(LINKS, /var sceneCache = \{\};/);
  assert.match(LINKS, /function forgetScene\(sceneId\) \{\s*delete sceneCache\[String\(sceneId\)\];\s*\}/);
  assert.match(
    LINKS,
    /function queryScene\(sceneId, fresh\) \{[\s\S]{0,400}?if \(!fresh && hit && now - hit\.at < SCENE_CACHE_MS\) \{\s*return hit\.promise;\s*\}/,
    "a fresh-enough read is reused"
  );

  // A failed read is not cached: the next caller has to try again.
  assert.match(LINKS, /promise\.then\(null, function \(\) \{\s*forgetScene\(key\);\s*\}\);/, "a rejection drops the entry");

  // Both surfaces ask through it, and only through it.
  const callSites = (LINKS.match(/queryScene\(/g) || []).length;
  assert.equal(callSites, 3, "one definition and two callers (label and pane)");

  // A write invalidates before the list is re-read, so the list is never built
  // from a scene read that predates the write.
  const writePath = branch(LINKS, "writeLinks(input)", "function retryWrite()");
  assert.match(writePath, /forgetScene\(sceneId\);\s*return load\(\);/, "the write drops the cached scene before reloading");
});

test("the linked-scene lookup sends ids as variables, not as query text", () => {
  assert.match(LINKS, /return "s" \+ index \+ ": findScene\(id: \$id" \+ index \+ "\) \{ " \+ SCENE_FIELDS \+ " \}";/);
  assert.match(LINKS, /return "\$id" \+ index \+ ": ID!";/);
  assert.match(LINKS, /return "query AudioSupportLinksByIds\(" \+ definitions \+ "\) \{ " \+ fields \+ " \}";/);
  assert.equal(
    /findScene\(id: "/.test(branch(LINKS, "function buildScenesByIdsQuery", "function scenesByIdsVariables")),
    false,
    "no id is concatenated into the document any more"
  );

  // The values travel in `variables`, one per alias.
  assert.match(LINKS, /function scenesByIdsVariables\(ids\) \{[\s\S]{0,200}?variables\["id" \+ i\] = String\(ids\[i\]\);/);
  assert.match(LINKS, /query: gql\(buildScenesByIdsQuery\(chunk\)\),\s*variables: scenesByIdsVariables\(chunk\),/, "and are passed to Apollo");

  // The guard stays: the ids are still checked before they reach a query.
  assert.match(LINKS, /function canonicalId\(value\) \{[\s\S]{0,200}?return \/\^\[1-9\]\[0-9\]\*\$\/\.test\(id\) \? id : null;/);
  assert.match(LINKS, /var id = canonicalId\(ids\[w\]\);\s*if \(id !== null\) wanted\.push\(id\);/, "and fetchScenesByIds filters through it");
});
