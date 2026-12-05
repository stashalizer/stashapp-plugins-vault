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
const read = (name) => readFileSync(path.join(pluginDir, name), "utf8");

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

  assert.match(yml, /^version: 0\.10\.0$/m);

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
