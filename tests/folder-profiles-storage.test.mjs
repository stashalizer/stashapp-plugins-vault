/**
 * Folder Profiles — the storage helper's failure paths.
 *
 *   node --test "tests/**\/*.test.mjs"
 *
 * (Do not write the recursive test glob unescaped in this header: the
 * star-slash inside it closes the block comment. See AGENTS.md.)
 *
 * The settings page trusts this module with two rules:
 *
 *   1. A failed read is an error, not "no rules yet" (FP-2). Returning the
 *      defaults made the page look like a clean install and let Save replace
 *      the server's rules with them, with no undo. A failure therefore
 *      rejects, is not memoized, and blocks save() until a read succeeds.
 *   2. A write is applied to memory only after Stash accepts it (FP-3). The
 *      old save() adopted the draft before writing and cloned `current`
 *      lazily, so a failed write left unsaved rules in memory and a
 *      concurrent save could observe a half-updated state. One snapshot per
 *      call is written, adopted on success and discarded on failure.
 *
 * Since 0.3.5 the module also publishes no subscription API (FP-7): the old
 * `subscribe`/`notify` pair had no caller anywhere in the repository, so it
 * was a broadcast of values nobody listened to. `get()` after a resolved
 * `load()`/`save()` is the whole contract the page uses, and that is asserted
 * here rather than assumed.
 *
 * FolderProfilesStorage.js is a browser IIFE over `window.FolderProfilesShared`
 * and `window.csLib`, so it runs in a node:vm sandbox with a minimal csLib
 * stub; values crossing the realm boundary are snapped with JSON.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.join(here, "..", "plugins", "FolderProfiles");
// Normalized so a Windows checkout with CRLF reads the same text (see .gitattributes).
const read = (name) => readFileSync(path.join(pluginDir, name), "utf8").replace(/\r\n?/g, "\n");
const snap = (value) => JSON.parse(JSON.stringify(value));

function loadStorage(options = {}) {
  const reads = [];
  const writes = [];

  const csLib = options.noCsLib
    ? undefined
    : {
        getConfiguration(pluginId, fallback) {
          reads.push([pluginId, snap(fallback)]);
          return options.getConfiguration
            ? options.getConfiguration(pluginId, fallback)
            : Promise.resolve(fallback);
        },
        setConfiguration(pluginId, config) {
          writes.push([pluginId, snap(config)]);
          return options.setConfiguration
            ? options.setConfiguration(pluginId, config)
            : Promise.resolve(true);
        },
      };

  const sandbox = { console };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.window.csLib = csLib;
  vm.createContext(sandbox);
  vm.runInContext(read("FolderProfilesShared.js"), sandbox, { filename: "FolderProfilesShared.js" });
  vm.runInContext(read("FolderProfilesStorage.js"), sandbox, { filename: "FolderProfilesStorage.js" });

  const Store = sandbox.window.FolderProfilesStorage;
  assert.ok(Store, "the storage module registers on window");

  return { Store, reads, writes };
}

const SAVED = {
  enabled: true,
  overwriteStudio: false,
  overwritePerformers: false,
  detect: { performers: true, studios: true, filename: false },
  rules: [
    {
      id: "saved",
      name: "keep",
      enabled: true,
      paths: ["x:/keep"],
      tags: ["Keep"],
      performers: [],
      studio: "",
    },
  ],
};

const DRAFT = {
  enabled: true,
  overwriteStudio: false,
  overwritePerformers: false,
  detect: { performers: true, studios: true, filename: false },
  rules: [
    {
      id: "draft",
      name: "new",
      enabled: true,
      paths: ["x:/new"],
      tags: ["New"],
      performers: [],
      studio: "",
    },
  ],
};

test("a failed load rejects, is not memoized, and a retry reads again", async () => {
  let fail = true;
  const h = loadStorage({
    getConfiguration() {
      if (fail) return Promise.reject(new Error("network down"));
      return Promise.resolve(SAVED);
    },
  });

  await assert.rejects(h.Store.load(), /network down/);
  assert.equal(h.Store.storageMode(), "browser");
  assert.deepEqual(snap(h.Store.get().rules), [], "defaults only — the failed read adopted nothing");

  fail = false;
  const loaded = await h.Store.load();
  assert.equal(h.reads.length, 2, "the failure was not memoized: the retry is a second read");
  assert.equal(h.Store.storageMode(), "server");
  assert.equal(loaded.rules.length, 1);
  assert.equal(loaded.rules[0].id, "saved");
  assert.deepEqual(snap(h.Store.get().rules), snap(loaded.rules), "a successful read is what get() then returns");

  const again = await h.Store.load();
  assert.equal(h.reads.length, 2, "a successful load is memoized for later callers");
  assert.deepEqual(snap(again), snap(loaded));
});

test("save adopts nothing until the write resolves, and writes a sanitized snapshot", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const h = loadStorage({ setConfiguration: () => gate });

  const raw = {
    enabled: true,
    rules: [
      {
        id: "r1",
        paths: " x:/!audio ",
        tags: "Music, BGM",
        performers: "DreamSky",
        studio: "  Studio  ",
      },
    ],
  };

  const pending = h.Store.save(raw);
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(h.writes.length, 1, "the write starts from a snapshot");
  assert.deepEqual(h.writes[0][1].rules[0].paths, ["x:/!audio"], "the write carries the sanitized paths");
  assert.deepEqual(h.writes[0][1].rules[0].tags, ["Music", "BGM"], "string tags are written as an array");
  assert.equal(h.writes[0][1].rules[0].studio, "Studio");
  assert.deepEqual(snap(h.Store.get().rules), [], "get() still returns the old value while the write is in flight");

  release(true);
  const result = await pending;
  assert.equal(result.ok, true);
  assert.equal(result.mode, "server");
  assert.equal(h.Store.storageMode(), "server");
  assert.deepEqual(snap(h.Store.get().rules.map((rule) => rule.id)), ["r1"], "adopt happens only after success");
});

test("a failed save keeps the last saved config and the server mode", async () => {
  const h = loadStorage({
    getConfiguration: () => Promise.resolve(SAVED),
    setConfiguration: () => Promise.reject(new Error("write failed")),
  });
  const loaded = await h.Store.load();
  assert.equal(h.Store.storageMode(), "server");

  const result = await h.Store.save(DRAFT);

  assert.equal(result.ok, false);
  assert.equal(result.mode, "server", "a write failure must not flip the mode to browser");
  assert.equal(result.error.message, "write failed");
  assert.deepEqual(snap(h.Store.get()), snap(loaded), "memory still holds the saved rules, not the draft");
  assert.deepEqual(snap(await h.Store.load()), snap(loaded), "the memoized load still returns the saved rules");
});

test("save is refused until a failed read has been recovered from", async () => {
  let fail = true;
  const h = loadStorage({
    getConfiguration() {
      if (fail) return Promise.reject(new Error("no config"));
      return Promise.resolve(SAVED);
    },
  });

  await assert.rejects(h.Store.load(), /no config/);
  const blocked = await h.Store.save(DRAFT);
  assert.equal(blocked.ok, false);
  assert.match(blocked.error.message, /could not be read/i);
  assert.equal(h.writes.length, 0, "no setConfiguration while the failed read is unresolved");
  assert.deepEqual(snap(h.Store.get().rules), [], "memory still only has defaults");

  fail = false;
  await h.Store.load();
  const allowed = await h.Store.save(DRAFT);
  assert.equal(allowed.ok, true);
  assert.equal(h.writes.length, 1);
  assert.deepEqual(snap(h.Store.get().rules.map((rule) => rule.id)), ["draft"]);
});

test("without csLib load rejects explicitly every time and save reports the missing library", async () => {
  const h = loadStorage({ noCsLib: true });

  await assert.rejects(h.Store.load(), /CommunityScriptsUILibrary is not installed/);
  await assert.rejects(h.Store.load(), /CommunityScriptsUILibrary is not installed/);
  assert.equal(h.reads.length, 0);

  const result = await h.Store.save(DRAFT);
  assert.equal(result.ok, false);
  assert.equal(result.mode, "browser");
  assert.match(result.error.message, /CommunityScriptsUILibrary is not installed/);
  assert.equal(h.writes.length, 0);
});

test("the module publishes no subscription API, because nothing ever subscribed", async () => {
  // FP-7: `subscribe`/`notify`/`listeners` had zero callers in the repository.
  // A publisher with no subscribers is worse than no publisher: it reads like
  // a contract the page depends on, and the one it would have announced
  // (a broadcast after a successful save) was never something the page used —
  // the page calls get() and keeps its own draft.
  const h = loadStorage();
  assert.deepEqual(
    Object.keys(h.Store).sort(),
    ["get", "hasCsLib", "load", "save", "storageMode"],
    "get/load/save/storageMode/hasCsLib is the whole surface"
  );

  const settings = read("FolderProfilesSettings.js");
  const hook = read("FolderProfilesHook.js");
  for (const [name, source] of [["the settings page", settings], ["the hook", hook]]) {
    assert.equal(/\.subscribe\s*\(/.test(source), false, name + " subscribes to nothing");
  }

  // The behaviour the page does depend on still holds: an adopted config is
  // readable through get(), and a failed write leaves the last one in place.
  const loaded = await h.Store.load();
  assert.deepEqual(snap(h.Store.get()), snap(loaded));
});
