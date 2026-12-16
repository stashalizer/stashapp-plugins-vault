/**
 * AudioSupport — the Goja hook's write discipline (AS-9).
 *
 *   node --test "tests/**\/*.test.mjs"
 *
 * (Do not write the recursive test glob unescaped in this header: the
 * star-slash inside it closes the block comment. See AGENTS.md.)
 *
 * AudioSupportHook.js is a Goja `exec` script: top-level `input`, `gql` and
 * `log`, no `window`, and ES5.1 only. That is why these run it in a node:vm
 * sandbox with those three globals and answer `gql.Do` from a router — the
 * assertions are about the requests the hook really builds, not about how the
 * source looks.
 *
 * What is being defended:
 *
 *   1. `tag_ids` is a whole-list replacement. A list built from the read the
 *      hook took on its way in would erase any tag another Scene.Create.Post
 *      hook (or Stash's own auto-tag) added while this one ran. The list is
 *      read again immediately before the write and merged, so it only grows —
 *      the merge is asserted with a scene whose tags changed between the two
 *      reads.
 *   2. An unchanged `AudioMeta` is not rewritten: the write would change
 *      nothing and would still bump `updated_at`.
 *   3. The tagAll loop pages on `sort: "id", direction: "ASC"` — it writes to
 *      the rows it pages over, and the default order is not documented — and
 *      one scene that cannot be written does not end the run.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.join(here, "..", "plugins", "AudioSupport");
// Normalized so a Windows checkout with CRLF reads the same source.
const read = (name) => readFileSync(path.join(pluginDir, name), "utf8").replace(/\r\n?/g, "\n");

/** A Goja-like sandbox around AudioSupportHook.js. */
function loadHook(respond) {
  const calls = [];
  const logged = { info: [], warn: [], error: [], progress: [] };

  const gql = {
    Do(query, variables) {
      calls.push({ query, variables: variables || {} });
      const answer = respond(query, variables || {}, calls);
      if (answer === undefined) throw new Error("the stub does not answer: " + query.replace(/\s+/g, " ").slice(0, 90));
      return answer;
    },
  };
  const log = {
    Info: (m) => logged.info.push(String(m)),
    Warn: (m) => logged.warn.push(String(m)),
    Error: (m) => logged.error.push(String(m)),
    Debug: () => {},
    Progress: (f) => logged.progress.push(f),
  };

  const sandbox = { console, JSON, Date, Math, String, input: { Args: {} }, gql, log };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read("AudioSupportHook.js"), sandbox, { filename: "AudioSupportHook.js" });

  return {
    calls,
    logged,
    run(args) {
      sandbox.input = { Args: args };
      return sandbox.main();
    },
    mutations() {
      return calls.filter((c) => c.query.includes("sceneUpdate"));
    },
  };
}

// Values built inside the sandbox have their own prototypes; compare JSON.
const snap = (value) => JSON.parse(JSON.stringify(value));

const AUDIO_FILE = { video_codec: "", width: 0, duration: 12.5, audio_codec: "mp3", bit_rate: 320 };
const VIDEO_FILE = { video_codec: "h264", width: 1920, duration: 60, audio_codec: "aac", bit_rate: 128 };
const AUDIO_TAG = { id: "5", name: "Audio" };

const isFindSceneTags = (q) => q.includes("FindSceneTags");
const isFindScene = (q) => q.includes("FindScene(") && !q.includes("FindScenes");
const isFindScenes = (q) => q.includes("findScenes");
const isSceneUpdate = (q) => q.includes("sceneUpdate");
const isAllTags = (q) => q.includes("allTags");

test("tagAll merges the tag list it re-reads, so another writer's tag survives", () => {
  const scene = {
    id: "7",
    files: [AUDIO_FILE],
    tags: [{ id: "2", name: "Scan" }],
    custom_fields: {},
  };

  const hook = loadHook((query, variables) => {
    if (isAllTags(query)) return { allTags: [AUDIO_TAG] };
    if (isFindScenes(query)) return { findScenes: { count: 1, scenes: [scene] } };
    if (isFindSceneTags(query)) {
      // The re-read taken just before the write. Something else tagged the
      // scene after the page was fetched: 3 is not in `scene.tags`.
      return { findScene: { id: "7", tags: [{ id: "2" }, { id: "3" }] } };
    }
    if (isSceneUpdate(query)) return { sceneUpdate: { id: variables.input.id } };
    return undefined;
  });

  const out = hook.run({ mode: "tagAll" });

  const tagWrite = hook.mutations().filter((c) => c.variables.input.tag_ids);
  assert.equal(tagWrite.length, 1, "one tag write for the scene");
  assert.deepEqual(
    snap(tagWrite[0].variables.input.tag_ids),
    ["2", "3", "5"],
    "the tag that appeared between the two reads is kept, and Audio is appended"
  );
  assert.match(out.Output, /tagged 1 scene/);
});

test("a scene that is already tagged is left alone, and its unchanged AudioMeta is not rewritten", () => {
  const meta = { audio_codec: "mp3", bit_rate: 320, duration: 12.5 };
  const scene = {
    id: "8",
    files: [AUDIO_FILE],
    tags: [AUDIO_TAG],
    custom_fields: { AudioMeta: JSON.stringify(meta) },
  };

  const hook = loadHook((query) => {
    if (isAllTags(query)) return { allTags: [AUDIO_TAG] };
    if (isFindScenes(query)) return { findScenes: { count: 1, scenes: [scene] } };
    return undefined;
  });

  hook.run({ mode: "tagAll" });
  assert.equal(hook.mutations().length, 0, "nothing changed, so nothing is written (and no updated_at churn)");
});

test("a changed AudioMeta is written, and a differing stored one is rewritten", () => {
  const stale = {
    id: "9",
    files: [AUDIO_FILE],
    tags: [AUDIO_TAG],
    // Same three keys, different bit rate: this is what a re-probe should fix.
    custom_fields: { AudioMeta: JSON.stringify({ audio_codec: "mp3", bit_rate: 192, duration: 12.5 }) },
  };

  const hook = loadHook((query, variables) => {
    if (isAllTags(query)) return { allTags: [AUDIO_TAG] };
    if (isFindScenes(query)) return { findScenes: { count: 1, scenes: [stale] } };
    if (isSceneUpdate(query)) return { sceneUpdate: { id: variables.input.id } };
    return undefined;
  });

  hook.run({ mode: "tagAll" });
  const writes = hook.mutations();
  assert.equal(writes.length, 1, "only the metadata is written: the tag was already there");
  const partial = writes[0].variables.input.custom_fields.partial;
  assert.equal(partial.AudioMeta, JSON.stringify({ audio_codec: "mp3", bit_rate: 320, duration: 12.5 }));
  assert.equal(writes[0].variables.input.tag_ids, undefined, "and the tag list is not sent at all");
});

test("the hook path (Scene.Create.Post) tags once and writes metadata once, in that order", () => {
  const scene = { id: "11", files: [AUDIO_FILE], tags: [{ id: "2" }], custom_fields: {} };
  let sceneReads = 0;

  const hook = loadHook((query, variables) => {
    if (isAllTags(query)) return { allTags: [AUDIO_TAG] };
    if (isFindScene(query)) return { findScene: scene };
    if (isFindSceneTags(query)) {
      sceneReads += 1;
      return { findScene: { id: "11", tags: [{ id: "2" }, { id: "4" }] } };
    }
    if (isSceneUpdate(query)) return { sceneUpdate: { id: variables.input.id } };
    return undefined;
  });

  const out = hook.run({ hookContext: { id: "11" } });

  assert.equal(out.Output, "tagged");
  assert.equal(sceneReads, 1, "the tag list is read again just before the write");
  const writes = hook.mutations();
  assert.equal(writes.length, 2, "one tag write, one metadata write");
  assert.deepEqual(snap(writes[0].variables.input.tag_ids), ["2", "4", "5"], "merged with what the re-read saw");
  assert.ok(writes[1].variables.input.custom_fields.partial.AudioMeta, "then the metadata");
});

test("a scene that already has the tag and the same metadata costs no write at all", () => {
  const meta = { audio_codec: "mp3", bit_rate: 320, duration: 12.5 };
  const scene = {
    id: "12",
    files: [AUDIO_FILE],
    tags: [AUDIO_TAG],
    custom_fields: { AudioMeta: JSON.stringify(meta) },
  };

  const hook = loadHook((query) => {
    if (isAllTags(query)) return { allTags: [AUDIO_TAG] };
    if (isFindScene(query)) return { findScene: scene };
    return undefined;
  });

  const out = hook.run({ hookContext: { id: "12" } });
  assert.equal(out.Output, "already tagged");
  assert.equal(hook.mutations().length, 0);
});

test("a video scene is left completely alone", () => {
  const hook = loadHook((query) => {
    if (isFindScene(query)) return { findScene: { id: "13", files: [VIDEO_FILE], tags: [], custom_fields: {} } };
    return undefined;
  });

  const out = hook.run({ hookContext: { id: "13" } });
  assert.equal(out.Output, "not audio");
  assert.equal(hook.mutations().length, 0, "no tag, no metadata, no request wasted");
});

test("tagAll pages on sort id ASC, and one failing scene does not end the run", () => {
  const audio = (id) => ({ id: id, files: [AUDIO_FILE], tags: [], custom_fields: {} });
  const page = [audio("21"), audio("22"), audio("23")];

  const hook = loadHook((query, variables) => {
    if (isAllTags(query)) return { allTags: [AUDIO_TAG] };
    if (isFindScenes(query)) return { findScenes: { count: 3, scenes: page } };
    if (isFindSceneTags(query)) return { findScene: { id: variables.id, tags: [] } };
    if (isSceneUpdate(query)) {
      if (String(variables.input.id) === "22") throw new Error("write refused");
      return { sceneUpdate: { id: variables.input.id } };
    }
    return undefined;
  });

  const out = hook.run({ mode: "tagAll" });

  const listCall = hook.calls.find((c) => isFindScenes(c.query));
  assert.equal(listCall.variables.filter.sort, "id", "paging is on a stable key");
  assert.equal(listCall.variables.filter.direction, "ASC");

  // All three were attempted in order - the stub records a call before it
  // throws - and 22 failing did not stop 23 from being written.
  const attempted = hook.mutations().filter((c) => c.variables.input.tag_ids).map((c) => String(c.variables.input.id));
  assert.deepEqual(attempted, ["21", "22", "23"], "the scenes around the failure are still processed");
  assert.equal(hook.logged.error.length, 1, "the failure is reported once");
  assert.match(hook.logged.error[0], /scene 22 failed: Error: write refused/);
  assert.match(out.Output, /tagged 2 scene\(s\), 0 already tagged, wrote AudioMeta for 2 scene\(s\), 1 failed/);
  assert.match(out.Output, /3 audio scene\(s\) of 3 scanned/);
  assert.ok(hook.logged.warn.some((line) => /could not be written/.test(line)), "and the run says how to pick them up");
});

test("tagAll stops paging at the count it was given", () => {
  const meta = { audio_codec: "mp3", bit_rate: 320, duration: 12.5 };
  const page = [{ id: "31", files: [AUDIO_FILE], tags: [AUDIO_TAG], custom_fields: { AudioMeta: JSON.stringify(meta) } }];

  const hook = loadHook((query) => {
    if (isAllTags(query)) return { allTags: [AUDIO_TAG] };
    if (isFindScenes(query)) return { findScenes: { count: 1, scenes: page } };
    return undefined;
  });

  const out = hook.run({ mode: "tagAll" });
  const pages = hook.calls.filter((c) => isFindScenes(c.query));
  assert.equal(pages.length, 1, "a page that comes back full still ends the loop when the count is reached");
  assert.match(out.Output, /1 already tagged/);
});
