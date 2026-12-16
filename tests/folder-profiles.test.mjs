/**
 * Folder Profiles — the rule model, folder-name detection and the scan hook.
 *
 * Three things are being defended here, and they are different in kind:
 *
 *   1. **The matcher.** `x:/!audio` must cover `x:/!audio/bgm/song.mp3` and must
 *      not cover `x:/!audio2/song.mp3` — the plugin this one replaces used a
 *      substring test and got that wrong. Studio precedence (deepest rule wins)
 *      and the union of tags/performers across matches are asserted too.
 *
 *   2. **Detection.** A folder named after a performer, studio or tag has to be
 *      enough, matched exactly and case-insensitively, with `ignore_auto_tag`
 *      honoured. This is the feature the plugin exists for now; the rules are
 *      the escape hatch.
 *
 *   3. **The write.** Stash reads `tag_ids: null` as "clear the tags", not as
 *      "leave them alone", so the hook must send a field only when it changes
 *      something, and must send no mutation at all when nothing changes. That is
 *      a behavioral assertion on the real hook file with a stubbed `gql`, not a
 *      source-text grep: the bug this plugin exists to fix was a plugin that
 *      looked correct and cleared tags on every scan.
 *
 * The hook carries its own copy of `normalizePath` / `matchRules` / `planFor` /
 * `pathNames` / `detectFromPath` (Goja has no `window`), so one table of cases
 * is run through both copies and the answers are compared. That is the only
 * thing keeping the duplicate honest.
 *
 * Run with `node --test "tests/**\/*.test.mjs"` from the repo root.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.join(here, "..", "plugins", "FolderProfiles");
const read = (...parts) => readFileSync(path.join(pluginDir, ...parts), "utf8");

/** Values built inside a sandbox have their own prototypes; compare JSON. */
const snap = (value) => JSON.parse(JSON.stringify(value));

/** The shared module runs in a browser IIFE; it only needs `window`. */
function loadShared() {
  const sandbox = { console };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read("FolderProfilesShared.js"), sandbox, { filename: "FolderProfilesShared.js" });
  return sandbox.window.FolderProfilesShared;
}

/**
 * The hook is a Goja `exec` script: top-level `input`, `gql` and `log`. Its
 * `main()` runs at load, so the stub has to answer that first call — a `mode`
 * the hook does not recognise, which returns "no action" and touches nothing.
 *
 * `responses` is a list of `[needle, handler]`: every entry whose needle appears
 * in the query string answers it, and the answers are merged. Merging rather
 * than first-match-wins is what lets one response describe a request that now
 * carries both the config and the object. A query nothing matches throws, so a
 * request the test did not expect fails loudly instead of returning undefined.
 */
function loadHook(responses = []) {
  const calls = [];

  const gql = {
    Do(query, variables) {
      calls.push({ query, variables });
      let merged = null;
      for (const [needle, handler] of responses) {
        if (query.includes(needle)) {
          merged = Object.assign(merged || {}, handler(variables || {}, query));
        }
      }
      if (!merged) throw new Error("unexpected query: " + query.replace(/\s+/g, " ").slice(0, 120));
      return merged;
    },
  };

  const warnings = [];
  const log = {
    Info() {},
    Warn(message) {
      warnings.push(message);
    },
    Error(message) {
      warnings.push(message);
    },
    Debug() {},
  };

  const sandbox = {
    console,
    input: { Args: { mode: "noop" } },
    gql,
    log,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(read("FolderProfilesHook.js"), sandbox, { filename: "FolderProfilesHook.js" });

  return {
    ctx: sandbox,
    calls,
    warnings,
    /** Run main() again with a fresh argument object. */
    run(args) {
      sandbox.input = { Args: args };
      return sandbox.main();
    },
    mutations() {
      return calls.filter((call) => call.query.includes("Update"));
    },
    lookups() {
      return calls.filter((call) => /f\d+: find/.test(call.query));
    },
  };
}

const RULES = [
  {
    id: "a",
    name: "audio",
    enabled: true,
    paths: ["x:/!audio"],
    tags: ["Music"],
    performers: [],
    studio: "",
  },
  {
    id: "b",
    name: "bgm",
    enabled: true,
    paths: ["x:/!audio/bgm"],
    tags: ["BGM"],
    performers: ["DreamSky"],
    studio: "DreamSky",
  },
  {
    id: "off",
    name: "switched off",
    enabled: false,
    paths: ["x:/!audio"],
    tags: ["ShouldNotApply"],
    performers: [],
    studio: "",
  },
];

const DETECT_OFF = { performers: false, studios: false, filename: false };

function config(overrides = {}) {
  return {
    enabled: true,
    overwriteStudio: false,
    overwritePerformers: false,
    // Rule tests switch detection off so each one asserts a single mechanism;
    // the detection tests switch it on explicitly.
    detect: DETECT_OFF,
    rules: RULES,
    ...overrides,
  };
}

/**
 * The hook fetches the plugin config **and** the object in one request
 * (`hookQuery`), so the stub merges every handler whose needle appears in the
 * query instead of taking the first one. That keeps each test's expectations
 * side by side with what it asserts, without every case having to know that the
 * two are now the same round trip.
 */
function configResponse(cfg) {
  return () => ({ configuration: { plugins: { FolderProfiles: cfg } } });
}

/**
 * The hook resolves names in **one** batched request with aliased fields
 * (`f0: findPerformers(...)`, variable `v0`), so the stub has to read the query
 * rather than answer a fixed needle. `table` maps a lowercased name to an id, or
 * to `{ id, ignore }` for the `ignore_auto_tag` case.
 */
function lookupResponse(table) {
  return (variables, query) => {
    const out = {};
    const pattern = /f(\d+): (findPerformers|findStudios|findTags)\(/g;
    let match;

    while ((match = pattern.exec(query)) !== null) {
      const alias = match[1];
      const kind =
        match[2] === "findPerformers" ? "performers" : match[2] === "findStudios" ? "studios" : "tags";
      const name = String(variables["v" + alias] || "").toLowerCase();
      const value = (table[kind] || {})[name];

      let entry = null;
      if (value !== undefined) {
        entry =
          typeof value === "object"
            ? { id: value.id, ignore_auto_tag: !!value.ignore }
            : { id: value, ignore_auto_tag: false };
      }

      out["f" + alias] = { [kind]: entry ? [entry] : [] };
    }

    return out;
  };
}

const IDS = {
  tags: { music: "101", bgm: "102" },
  performers: { dreamsky: "201", erena: "9" },
  studios: { dreamsky: "301", ankiimmd: "12" },
};

// --- the matcher ---------------------------------------------------------

test("a rule covers a folder boundary and nothing that merely starts the same way", () => {
  const S = loadShared();

  assert.equal(S.normalizePath("x:\\!audio\\bgm\\a.mp3"), "x:/!audio/bgm/a.mp3");
  assert.equal(S.normalizePath("X:/!Audio/BGM/"), "x:/!audio/bgm");

  const matches = (rule, file) => S.matchRules([{ id: "r", enabled: true, paths: [rule] }], file).length === 1;

  assert.ok(matches("x:/!audio", "x:/!audio/bgm/song.mp3"), "a file below the folder matches");
  assert.ok(matches("x:\\!audio", "x:/!audio/song.mp3"), "either slash direction works");
  assert.ok(matches("x:/!audio/bgm", "x:/!audio/bgm"), "the folder itself matches");
  assert.ok(!matches("x:/!audio", "x:/!audio2/song.mp3"), "a sibling with a shared prefix does not");
  assert.ok(!matches("x:/!audio/bgm", "x:/!audio/song.mp3"), "a parent folder does not match a child rule");
});

test("the deepest matching rule supplies the studio, and tags union across matches", () => {
  const S = loadShared();
  const plan = S.planFor(RULES, "x:/!audio/bgm/song.mp3");

  assert.deepEqual(snap(plan.matched), ["b", "a"], "deepest first");
  assert.deepEqual(snap(plan.tags), ["BGM", "Music"]);
  assert.deepEqual(snap(plan.performers), ["DreamSky"]);
  assert.equal(plan.studio, "DreamSky");
  assert.equal(plan.tags.includes("ShouldNotApply"), false, "a switched-off rule contributes nothing");
});

test("no rule, no work", () => {
  const S = loadShared();
  const plan = S.planFor(RULES, "y:/elsewhere/song.mp3");

  assert.deepEqual(snap(plan.matched), []);
  assert.equal(S.hasWork(plan), false);
});

// --- detection -----------------------------------------------------------

test("a path offers its folders deepest first, and the drive is not a name", () => {
  const S = loadShared();

  assert.deepEqual(snap(S.pathNames("x:\\!joi\\ivy\\dance.mp4", false)), ["ivy", "!joi"]);
  assert.deepEqual(snap(S.pathNames("x:/!joi/ivy/dance.mp4", false)), ["ivy", "!joi"]);
  assert.deepEqual(snap(S.pathNames("x:\\!joi\\ivy\\dance.mp4", true)), ["dance", "ivy", "!joi"]);
  assert.deepEqual(snap(S.pathNames("x:\\file.mp4", false)), [], "a file at the drive root offers nothing");
  assert.deepEqual(snap(S.pathNames("", false)), []);
  // The same folder twice is one candidate, not two lookups.
  assert.deepEqual(snap(S.pathNames("x:/ivy/ivy/a.mp4", false)), ["ivy"]);
});

test("a folder named like a performer or a studio is enough", () => {
  const S = loadShared();
  const index = {
    performers: { ivy: "9" },
    studios: { ankiimmd: "12" },
  };

  const found = S.detectFromPath("x:/AnkiiMMD/Ivy/clip.mp4", index, {});

  assert.deepEqual(snap(found.performerIds), ["9"]);
  assert.deepEqual(snap(found.studioId), "12");
  assert.equal("tagIds" in found, false, "detection does not report tags at all");
});

test("a folder named after a tag is ignored", () => {
  const S = loadShared();
  // Folders are named after people and studios; a folder that happens to be
  // called "69" or "New" must not tag everything under it.
  const index = { performers: {}, studios: {}, tags: { "69": "69", new: "5" } };

  const found = S.detectFromPath("x:/69/New/clip.mp4", index, {});

  assert.deepEqual(snap(found), { names: ["New", "69"], performerIds: [], studioId: null });
});

test("detection is exact, so a longer name in the library does not match", () => {
  const S = loadShared();
  const index = { performers: { "poison ivy": "77" }, studios: {} };

  const found = S.detectFromPath("x:/ivy/a.mp4", index, {});

  assert.deepEqual(snap(found.performerIds), [], "'ivy' must not match 'Poison Ivy'");
});

test("everything a path matches is added, but a studio is the deepest match only", () => {
  const S = loadShared();
  const index = {
    performers: { ivy: "9", dance: "10" },
    studios: { outer: "1", inner: "2" },
  };

  const found = S.detectFromPath("x:/outer/inner/dance/ivy/a.mp4", index, {});

  assert.deepEqual(snap(found.performerIds), ["9", "10"], "both folder names are performers");
  assert.equal(found.studioId, "2", "the folder closest to the file wins");
});

test("each switch can be turned off on its own", () => {
  const S = loadShared();
  const index = { performers: { ivy: "9" }, studios: { ivy: "1" } };

  const noStudios = S.detectFromPath("x:/ivy/a.mp4", index, { studios: false });
  assert.equal(noStudios.studioId, null);
  assert.deepEqual(snap(noStudios.performerIds), ["9"]);

  const none = S.detectFromPath("x:/ivy/a.mp4", index, { performers: false, studios: false });
  assert.deepEqual(snap(none), { names: ["ivy"], performerIds: [], studioId: null });
});

test("the file name is only a candidate when it is asked for", () => {
  const S = loadShared();
  const index = { performers: { ivy: "9" }, studios: {} };

  assert.deepEqual(snap(S.detectFromPath("x:/a/ivy.mp4", index, {}).performerIds), []);
  assert.deepEqual(snap(S.detectFromPath("x:/a/ivy.mp4", index, { filename: true }).performerIds), ["9"]);
});

test("a v1 config gains detection, and the switches survive a round trip", () => {
  const S = loadShared();

  const upgraded = S.sanitizeConfig({ enabled: true, rules: [] });
  assert.deepEqual(snap(upgraded.detect), { performers: true, studios: true, filename: false });

  const kept = S.sanitizeConfig({
    enabled: true,
    detect: { performers: false, studios: true, tags: false, filename: true },
    rules: [],
  });
  // A v2 config still carries `tags`; it is dropped, not migrated.
  assert.deepEqual(snap(kept.detect), { performers: false, studios: true, filename: true });
  assert.equal(S.CONFIG_VERSION, 3);
});

// --- the write -----------------------------------------------------------

test("a write carries only the fields that change", () => {
  const S = loadShared();

  const patch = S.planWrite(
    { tagIds: ["28"], performerIds: [], studioId: null },
    { tagIds: ["101", "102"], performerIds: ["201"], studioId: "301" },
    {}
  );

  assert.deepEqual(snap(patch), {
    tag_ids: ["28", "101", "102"],
    performer_ids: ["201"],
    studio_id: "301",
  });

  // Nothing new to add: no tag_ids key at all, which is the only way to say
  // "leave the tags alone". A `null` here would clear them.
  const unchanged = S.planWrite(
    { tagIds: ["28", "101"], performerIds: ["201"], studioId: "301" },
    { tagIds: ["101"], performerIds: ["201"], studioId: "301" },
    {}
  );
  assert.deepEqual(snap(unchanged), {});
  assert.equal(S.isEmptyPatch(unchanged), true);
});

test("a studio a human picked survives unless replacing is switched on", () => {
  const S = loadShared();
  const stored = { tagIds: [], performerIds: [], studioId: "999" };
  const wanted = { tagIds: [], performerIds: [], studioId: "301" };

  assert.deepEqual(snap(S.planWrite(stored, wanted, {})), {}, "kept by default");
  assert.deepEqual(snap(S.planWrite(stored, wanted, { overwriteStudio: true })), { studio_id: "301" });
});

test("performers merge by default and are replaced only when asked", () => {
  const S = loadShared();
  const stored = { tagIds: [], performerIds: ["777"], studioId: null };
  const wanted = { tagIds: [], performerIds: ["201"], studioId: null };

  assert.deepEqual(snap(S.planWrite(stored, wanted, {})), { performer_ids: ["777", "201"] });
  assert.deepEqual(snap(S.planWrite(stored, wanted, { overwritePerformers: true })), { performer_ids: ["201"] });
  // An empty profile must never clear a human's performers, even in replace mode.
  assert.deepEqual(
    snap(S.planWrite(stored, { tagIds: [], performerIds: [], studioId: null }, { overwritePerformers: true })),
    {}
  );
});

// --- the hook ------------------------------------------------------------

test("the scan hook applies rules and keeps the tags another hook already wrote", () => {
  const hook = loadHook([
    ["configuration", configResponse(config())],
    ["f0: find", lookupResponse(IDS)],
    [
      "findScene",
      () => ({
        findScene: {
          id: "7678",
          files: [{ path: "x:\\!audio\\bgm\\Bass Down Low.mp3" }],
          tags: [{ id: "28" }],
          performers: [],
          studio: null,
        },
      }),
    ],
    ["sceneUpdate", () => ({ sceneUpdate: { id: "7678" } })],
  ]);

  const result = hook.run({ hookContext: { id: "7678", type: "Scene.Create.Post" } });

  assert.equal(result.Output, "scene 7678: updated");
  assert.equal(hook.mutations().length, 1, "exactly one write");

  const input = hook.mutations()[0].variables.input;
  assert.deepEqual(snap(input), {
    // Stored ids first, then the profile's — deepest rule first, so BGM (102)
    // precedes Music (101). The order is not meaningful to Stash, only the set.
    tag_ids: ["28", "102", "101"],
    performer_ids: ["201"],
    studio_id: "301",
    id: "7678",
  });

  // The bug this plugin exists to fix: no field is ever sent as null.
  for (const [key, value] of Object.entries(input)) {
    assert.notEqual(value, null, key + " must never be sent as null");
  }
});

test("with no rules at all, the folder names alone label the scene", () => {
  const hook = loadHook([
    [
      "configuration",
      configResponse(config({ rules: [], detect: { performers: true, studios: true, filename: false } })),
    ],
    ["f0: find", lookupResponse(IDS)],
    [
      "findScene",
      () => ({
        findScene: {
          id: "1",
          files: [{ path: "x:\\AnkiiMMD\\Erena\\clip.mp4" }],
          tags: [],
          performers: [],
          studio: null,
        },
      }),
    ],
    ["sceneUpdate", () => ({ sceneUpdate: { id: "1" } })],
  ]);

  const result = hook.run({ hookContext: { id: "1", type: "Scene.Create.Post" } });

  assert.equal(result.Output, "scene 1: updated");
  assert.deepEqual(snap(hook.mutations()[0].variables.input), {
    performer_ids: ["9"],
    studio_id: "12",
    id: "1",
  });
});

test("a rule wins the studio over the folder it was written for", () => {
  const rules = [
    { id: "r", name: "rule", enabled: true, paths: ["x:/AnkiiMMD"], tags: [], performers: [], studio: "DreamSky" },
  ];
  const hook = loadHook([
    [
      "configuration",
      configResponse(config({ rules, detect: { performers: false, studios: true, filename: false } })),
    ],
    ["f0: find", lookupResponse(IDS)],
    [
      "findScene",
      () => ({
        findScene: { id: "2", files: [{ path: "x:/AnkiiMMD/Erena/clip.mp4" }], tags: [], performers: [], studio: null },
      }),
    ],
    ["sceneUpdate", () => ({ sceneUpdate: { id: "2" } })],
  ]);

  hook.run({ hookContext: { id: "2", type: "Scene.Create.Post" } });

  assert.equal(
    hook.mutations()[0].variables.input.studio_id,
    "301",
    "DreamSky from the rule, not AnkiiMMD from the folder"
  );
});

test("an entity marked ignore auto tag is skipped, exactly as Stash's auto-tag skips it", () => {
  const hook = loadHook([
    [
      "configuration",
      configResponse(config({ rules: [], detect: { performers: true, studios: false, filename: false } })),
    ],
    ["f0: find", lookupResponse({ performers: { erena: { id: "9", ignore: true } }, studios: {}, tags: {} })],
    [
      "findScene",
      () => ({ findScene: { id: "3", files: [{ path: "x:/Erena/clip.mp4" }], tags: [], performers: [], studio: null } }),
    ],
    ["sceneUpdate", () => ({ sceneUpdate: { id: "3" } })],
  ]);

  const result = hook.run({ hookContext: { id: "3", type: "Scene.Create.Post" } });

  assert.equal(result.Output, "scene 3: nomatch");
  assert.equal(hook.mutations().length, 0);
});

test("a scene that already matches is not written at all", () => {
  const hook = loadHook([
    ["configuration", configResponse(config())],
    ["f0: find", lookupResponse(IDS)],
    [
      "findScene",
      () => ({
        findScene: {
          id: "1",
          files: [{ path: "x:/!audio/bgm/song.mp3" }],
          tags: [{ id: "101" }, { id: "102" }],
          performers: [{ id: "201" }],
          studio: { id: "301" },
        },
      }),
    ],
    ["sceneUpdate", () => ({ sceneUpdate: { id: "1" } })],
  ]);

  const result = hook.run({ hookContext: { id: "1", type: "Scene.Create.Post" } });

  assert.equal(result.Output, "scene 1: unchanged");
  assert.equal(hook.mutations().length, 0, "no mutation, so no updated_at churn");
});

test("a path with no rule and no matching folder name writes nothing", () => {
  const hook = loadHook([
    ["configuration", configResponse(config())],
    ["f0: find", lookupResponse(IDS)],
    [
      "findScene",
      () => ({ findScene: { id: "2", files: [{ path: "y:/elsewhere/a.mp4" }], tags: [], performers: [], studio: null } }),
    ],
    ["sceneUpdate", () => ({ sceneUpdate: { id: "2" } })],
  ]);

  const result = hook.run({ hookContext: { id: "2", type: "Scene.Create.Post" } });

  assert.equal(result.Output, "scene 2: nomatch");
  assert.equal(hook.mutations().length, 0);
});

test("a rule name that does not exist is skipped and reported, never created", () => {
  const hook = loadHook([
    [
      "configuration",
      configResponse(
        config({
          rules: [
            { id: "a", name: "typo", enabled: true, paths: ["x:/!audio"], tags: ["NoSuchTag"], performers: [], studio: "" },
          ],
        })
      ),
    ],
    ["f0: find", lookupResponse(IDS)],
    [
      "findScene",
      () => ({ findScene: { id: "3", files: [{ path: "x:/!audio/a.mp3" }], tags: [], performers: [], studio: null } }),
    ],
    ["sceneUpdate", () => ({ sceneUpdate: { id: "3" } })],
  ]);

  const result = hook.run({ hookContext: { id: "3", type: "Scene.Create.Post" } });

  assert.equal(result.Output, "scene 3: nomatch", "nothing resolvable, so nothing to write");
  assert.equal(hook.mutations().length, 0);
  assert.ok(
    hook.warnings.some((line) => line.includes("NoSuchTag")),
    "the missing name is logged so it can be fixed"
  );
  assert.equal(
    hook.calls.some((call) => call.query.includes("tagCreate")),
    false,
    "the hook never creates tags"
  );
});

test("a disabled plugin writes nothing", () => {
  const hook = loadHook([
    ["configuration", configResponse(config({ enabled: false }))],
    [
      "findScene",
      () => ({ findScene: { id: "4", files: [{ path: "x:/!audio/a.mp3" }], tags: [], performers: [], studio: null } }),
    ],
    ["sceneUpdate", () => ({ sceneUpdate: { id: "4" } })],
  ]);

  const result = hook.run({ hookContext: { id: "4", type: "Scene.Create.Post" } });

  // "disabled" is now reported per object: the hook no longer reads the config
  // up front, so the status carries the id it was checked against.
  assert.equal(result.Output, "scene 4: disabled");
  assert.equal(hook.mutations().length, 0);
});

test("images and galleries are routed to their own mutations", () => {
  const hook = loadHook([
    ["configuration", configResponse(config())],
    ["f0: find", lookupResponse(IDS)],
    [
      "findImage",
      () => ({
        findImage: {
          id: "9",
          visual_files: [{ path: "x:/!audio/bgm/cover.jpg" }],
          tags: [],
          performers: [],
          studio: null,
        },
      }),
    ],
    [
      "findGallery",
      () => ({
        findGallery: {
          id: "8",
          folder: null,
          files: [{ path: "x:/!audio/bgm/pack.zip" }],
          tags: [],
          performers: [],
          studio: null,
        },
      }),
    ],
    ["imageUpdate", () => ({ imageUpdate: { id: "9" } })],
    ["galleryUpdate", () => ({ galleryUpdate: { id: "8" } })],
  ]);

  hook.run({ hookContext: { id: "9", type: "Image.Create.Post" } });
  hook.run({ hookContext: { id: "8", type: "Gallery.Create.Post" } });

  assert.deepEqual(
    hook.mutations().map((call) => (call.query.includes("imageUpdate") ? "image" : "gallery")),
    ["image", "gallery"]
  );
});

test("the backfill task is a dry run unless it was asked not to be", () => {
  const hook = loadHook([
    ["configuration", configResponse(config())],
    ["f0: find", lookupResponse(IDS)],
    [
      "findScenes",
      () => ({
        findScenes: {
          count: 1,
          scenes: [{ id: "5", files: [{ path: "x:/!audio/bgm/a.mp3" }], tags: [], performers: [], studio: null }],
        },
      }),
    ],
    ["findImages", () => ({ findImages: { count: 0, images: [] } })],
    ["findGalleries", () => ({ findGalleries: { count: 0, galleries: [] } })],
    ["sceneUpdate", () => ({ sceneUpdate: { id: "5" } })],
  ]);

  const preview = hook.run({ mode: "backfill" });
  assert.match(preview.Output, /DRY RUN/);
  assert.equal(hook.mutations().length, 0, "a dry run writes nothing");

  const applied = hook.run({ mode: "backfill", dryRun: false });
  assert.doesNotMatch(applied.Output, /DRY RUN/);
  assert.equal(hook.mutations().length, 1, "the real run writes");
});

test("one lookup request serves every name a path offers", () => {
  const hook = loadHook([
    [
      "configuration",
      configResponse(config({ rules: [], detect: { performers: true, studios: true, filename: false } })),
    ],
    ["f0: find", lookupResponse(IDS)],
    [
      "findScene",
      () => ({
        findScene: { id: "6", files: [{ path: "x:/AnkiiMMD/Erena/clip.mp4" }], tags: [], performers: [], studio: null },
      }),
    ],
    ["sceneUpdate", () => ({ sceneUpdate: { id: "6" } })],
  ]);

  hook.run({ hookContext: { id: "6", type: "Scene.Create.Post" } });

  const lookups = hook.lookups();
  assert.equal(lookups.length, 1, "two folders x two kinds, one request");
  // AnkiiMMD and Erena against performers and studios only — tags are a rule's job.
  assert.equal((lookups[0].query.match(/f\d+: find/g) || []).length, 4, "f0..f3");
  assert.equal(/findTags/.test(lookups[0].query), false, "detection never asks about tags");
});

test("the hook costs two requests: config and object together, then one lookup", () => {
  const hook = loadHook([
    ["configuration", configResponse(config())],
    ["f0: find", lookupResponse(IDS)],
    [
      "findScene",
      () => ({
        findScene: {
          id: "1",
          files: [{ path: "x:/!audio/bgm/song.mp3" }],
          tags: [{ id: "101" }, { id: "102" }],
          performers: [{ id: "201" }],
          studio: { id: "301" },
        },
      }),
    ],
    ["sceneUpdate", () => ({ sceneUpdate: { id: "1" } })],
  ]);

  hook.run({ hookContext: { id: "1", type: "Scene.Create.Post" } });

  assert.equal(hook.calls.length, 2, "a config read of its own would make it three");
  assert.equal(hook.calls[0].query.includes("configuration"), true, "the first carries the config");
  assert.equal(hook.calls[0].query.includes("findScene(id:"), true, "and the object");
  assert.equal(/f\d+: find/.test(hook.calls[0].query), false, "and nothing else");
});

test("the backfill pages on a stable key", () => {
  const hook = loadHook([
    ["configuration", configResponse(config())],
    ["f0: find", lookupResponse(IDS)],
    [
      "findScenes",
      () => ({
        findScenes: {
          count: 1,
          scenes: [{ id: "5", files: [{ path: "x:/!audio/bgm/a.mp3" }], tags: [], performers: [], studio: null }],
        },
      }),
    ],
    ["findImages", () => ({ findImages: { count: 0, images: [] } })],
    ["findGalleries", () => ({ findGalleries: { count: 0, galleries: [] } })],
    ["sceneUpdate", () => ({ sceneUpdate: { id: "5" } })],
  ]);

  hook.run({ mode: "backfill", target: "scene" });

  const list = hook.calls.find((call) => call.query.includes("findScenes"));
  assert.equal(list.variables.filter.sort, "id", "the default order is undocumented, and this pass writes while it pages");
  assert.equal(list.variables.filter.direction, "ASC");
});

test("a string \"false\" is a real run, not a silent dry run", () => {
  const hook = loadHook([
    ["configuration", configResponse(config())],
    ["f0: find", lookupResponse(IDS)],
    [
      "findScenes",
      () => ({
        findScenes: {
          count: 1,
          scenes: [{ id: "5", files: [{ path: "x:/!audio/bgm/a.mp3" }], tags: [], performers: [], studio: null }],
        },
      }),
    ],
    ["findImages", () => ({ findImages: { count: 0, images: [] } })],
    ["findGalleries", () => ({ findGalleries: { count: 0, galleries: [] } })],
    ["sceneUpdate", () => ({ sceneUpdate: { id: "5" } })],
  ]);

  const out = hook.run({ mode: "backfill", target: "scene", dryRun: "false" });

  assert.doesNotMatch(out.Output, /DRY RUN/, "runPluginTask can hand over the string, not the boolean");
  assert.equal(hook.mutations().length, 1);
});

test("one object that cannot be written does not end the backfill", () => {
  const hook = loadHook([
    ["configuration", configResponse(config())],
    ["f0: find", lookupResponse(IDS)],
    [
      "findScenes",
      () => ({
        findScenes: {
          count: 2,
          scenes: [
            { id: "10", files: [{ path: "x:/!audio/bgm/a.mp3" }], tags: [], performers: [], studio: null },
            { id: "11", files: [{ path: "x:/!audio/bgm/b.mp3" }], tags: [], performers: [], studio: null },
          ],
        },
      }),
    ],
    ["findImages", () => ({ findImages: { count: 0, images: [] } })],
    ["findGalleries", () => ({ findGalleries: { count: 0, galleries: [] } })],
    [
      "sceneUpdate",
      (variables) => {
        // The second object is deleted mid-run; `gql.Do` throws on GraphQL errors.
        if (variables.input.id === "11") throw new Error("scene is gone");
        return { sceneUpdate: { id: variables.input.id } };
      },
    ],
  ]);

  const out = hook.run({ mode: "backfill", target: "scene", dryRun: false });

  assert.match(out.Output, /INCOMPLETE/, "a partial run says so in the first sentence");
  assert.match(out.Output, /1 failed/);
  assert.equal(hook.mutations().length, 2, "both objects were attempted, not just the first");
  assert.equal(hook.mutations()[0].variables.input.id, "10", "and the good one was written first");
  assert.ok(
    hook.warnings.some((line) => line.includes("scene 11 failed")),
    "the failure is reported with its id"
  );
});

// --- the duplicate matcher ----------------------------------------------

test("the hook's matcher and the shared matcher agree", () => {
  const S = loadShared();
  const hook = loadHook([["configuration", configResponse(config())]]);

  const paths = [
    "x:/!audio/bgm/a.mp3",
    "x:\\!audio\\bgm\\a.mp3",
    "x:/!AUDIO/BGM/a.mp3",
    "x:/!audio2/a.mp3",
    "x:/!audio/a.mp3",
    "x:/!audio",
    "x:/!audio/bgm",
    "y:/elsewhere/a.mp3",
    "",
  ];

  for (const probe of paths) {
    assert.equal(
      JSON.stringify(hook.ctx.planFor(RULES, probe)),
      JSON.stringify(S.planFor(RULES, probe)),
      "matchers disagree on " + JSON.stringify(probe)
    );
    assert.equal(
      JSON.stringify(hook.ctx.pathNames(probe, true)),
      JSON.stringify(S.pathNames(probe, true)),
      "pathNames disagree on " + JSON.stringify(probe)
    );
  }
});

test("the hook's detection and the shared detection agree", () => {
  const S = loadShared();
  const hook = loadHook([["configuration", configResponse(config())]]);
  const index = {
    performers: { ivy: "9", dance: "10", "poison ivy": "77" },
    studios: { outer: "1", inner: "2" },
  };

  const paths = [
    "x:/outer/inner/dance/ivy/a.mp4",
    "x:/ivy/a.mp4",
    "x:/a/ivy.mp4",
    "x:/69/x/a.mp4",
    "x:/nothing/a.mp4",
  ];

  for (const probe of paths) {
    for (const options of [{}, { filename: true }, { performers: false, studios: false }]) {
      assert.equal(
        JSON.stringify(hook.ctx.detectFromPath(probe, index, options)),
        JSON.stringify(S.detectFromPath(probe, index, options)),
        "detection disagrees on " + JSON.stringify(probe) + " " + JSON.stringify(options)
      );
    }
  }
});

// --- dirty config parity (FP-3 measured drift) ----------------------------

test("dirty rules are cleaned identically on both sides before matching", () => {
  const S = loadShared();
  const hook = loadHook([["configuration", configResponse(config())]]);

  // A hand-edited or imported config: non-object rows, whitespace around a
  // path, string lists where arrays belong, missing fields, empty paths and a
  // bare drive root. Shared sanitizes these; the hook's configFrom now has to
  // produce the same shape, or the scan and the settings preview disagree.
  const dirty = {
    enabled: true,
    detect: DETECT_OFF,
    rules: [
      null,
      "not a rule",
      {
        id: "  ",
        name: "  audio  ",
        paths: " x:/!audio ",
        tags: "BGM, Music",
        performers: "DreamSky, erena, dreamsky",
        studio: "  DreamSky  ",
      },
      {
        id: 7,
        paths: ["x:\\!audio\\bgm", " X:/!AUDIO/BGM/ "],
        tags: ["BGM", "bgm", " ", "Music"],
        performers: "  ",
        studio: 42,
      },
      { id: "empty", paths: [], tags: ["Ignored"] },
      { id: "no-path", tags: "BGM" },
      { paths: "z:", tags: "Root" },
    ],
  };

  const shared = S.sanitizeConfig(dirty);
  const fromHook = hook.ctx.configFrom({ FolderProfiles: dirty });

  // 4 valid rules survive: two string-path rules, the indexed fallback id and
  // the drive-root rule. Non-objects and rules without paths are dropped.
  assert.deepEqual(snap(fromHook.rules), snap(shared.rules), "the hook and Shared clean a dirty config identically");
  assert.deepEqual(
    snap(shared.rules.map((rule) => rule.id)),
    ["rule-3", "7", "rule-7"],
    "the fallback id uses the rule's original index (Shared maps, then filters)"
  );
  assert.deepEqual(snap(shared.rules[0].paths), ["x:/!audio"], "whitespace around a string path is trimmed");
  assert.deepEqual(snap(shared.rules[0].tags), ["BGM", "Music"], "a string list is split on commas, never into characters");
  assert.deepEqual(snap(shared.rules[0].performers), ["DreamSky", "erena"], "names dedupe case-insensitively, first spelling kept");
  assert.equal(shared.rules[0].enabled, true, "a missing enabled flag defaults to true");
  assert.deepEqual(snap(shared.rules[1].paths), ["x:/!audio/bgm"], "duplicate paths (case/slash variants) collapse");
  assert.deepEqual(snap(shared.rules[2].paths), ["z:/"], "a bare drive root gets its slash");

  // Both matchers agree on the cleaned rules, and the string-path rule with a
  // dirty path value and string tags really matches the file.
  const probes = [" x:/!audio/a.mp3 ", "x:/!audio/bgm/a.mp3", "x:/foo/a.mp3", "z:/anything/a.mp3", "y:/elsewhere/a.mp3"];
  for (const probe of probes) {
    const sharedPlan = snap(S.planFor(shared.rules, probe));
    const hookPlan = snap(hook.ctx.planFor(fromHook.rules, probe));
    assert.deepEqual(hookPlan, sharedPlan, "matchers disagree on " + JSON.stringify(probe));
    assert.equal(
      hook.ctx.normalizePath(probe),
      S.normalizePath(probe),
      "normalizePath disagrees on " + JSON.stringify(probe)
    );
  }

  const plan = snap(S.planFor(shared.rules, " x:/!audio/a.mp3 "));
  assert.deepEqual(plan.matched, ["rule-3"], "the trimmed string path matches, and the leading/trailing probe spaces are ignored");
  assert.deepEqual(plan.tags, ["BGM", "Music"]);
  assert.deepEqual(plan.performers, ["DreamSky", "erena"]);
  assert.equal(plan.studio, "DreamSky");
  assert.deepEqual(snap(S.planFor(shared.rules, "x:/!audio/bgm/a.mp3")).matched, ["7", "rule-3"], "the deeper rule wins first");

  assert.equal(hook.ctx.matchRules(fromHook.rules, "x:/!audio/a.mp3").length, 1, "the hook matches the string-path rule");
  assert.equal(hook.ctx.matchRules(fromHook.rules, "x:/!audio/a.mp3")[0].rule.id, "rule-3");
});

// --- the manifest --------------------------------------------------------

test("the manifest declares the hooks, tasks and dependency it needs", () => {
  const yml = read("FolderProfiles.yml");

  assert.match(yml, /^name: Folder Profiles$/m);
  // Without `interface: js` Stash forks the script as a native binary and every
  // hook fails with "is not a valid Win32 application" — the plugin then looks
  // installed and silently does nothing.
  assert.match(yml, /^interface: js$/m);
  assert.match(yml, /^exec:\s*\n\s*- FolderProfilesHook\.js$/m);

  for (const trigger of ["Scene.Create.Post", "Image.Create.Post", "Gallery.Create.Post"]) {
    assert.ok(yml.includes("- " + trigger), "hooks on " + trigger);
  }

  assert.equal((yml.match(/mode: backfill/g) || []).length, 2, "a preview and a real run");
  assert.ok(yml.includes("dryRun: true"), "the preview is the one with dryRun: true");
  assert.ok(yml.includes("dryRun: false"), "the real run has to say so explicitly");

  assert.ok(yml.includes("- CommunityScriptsUILibrary"), "the settings page needs csLib");
  assert.match(yml, /^# requires: CommunityScriptsUILibrary$/m, "and the index comment agrees");
});

test("the description is a quoted scalar, so Stash can parse the manifest", () => {
  const yml = read("FolderProfiles.yml");
  const line = yml.split(/\r?\n/).find((entry) => entry.startsWith("description:"));

  assert.ok(line, "the manifest has a description");
  // A plain YAML scalar cannot contain ": " — yaml.v2 reads the second colon as
  // a new mapping key and Stash refuses the whole manifest.
  assert.equal(line.trim().slice("description:".length).trim().startsWith('"'), true);
  assert.equal(line.trim().endsWith('"'), true);
});
