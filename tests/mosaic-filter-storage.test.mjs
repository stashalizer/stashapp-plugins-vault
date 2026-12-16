/**
 * MosaicFilterStorage — Suite Data presence/ping caching, failure propagation
 * and csLib fallback rules (X-3).
 *
 *   node --test "tests/**\/*.test.mjs"
 *
 * (Do not write the recursive test glob unescaped in this header: the
 * star-slash inside it closes the block comment. See AGENTS.md.)
 *
 * MosaicFilterStorage.js is a browser IIFE over `window.csLib` / `fetch` /
 * `window`, so it runs unchanged in a node:vm sandbox. The stub models the two
 * GraphQL queries it makes: `{ plugins { id enabled } }` and
 * `runPluginOperation("SuiteData", args)` for the single "config" record.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const storagePath = path.join(here, "..", "plugins", "MosaicFilter", "MosaicFilterStorage.js");
const snap = (value) => JSON.parse(JSON.stringify(value));

function makeCsLib(overrides = {}) {
  const gets = [];
  const sets = [];
  return {
    gets,
    sets,
    getConfiguration(key) {
      gets.push(key);
      return Promise.resolve(undefined);
    },
    setConfiguration(key, value) {
      sets.push([key, snap(value)]);
      return Promise.resolve(true);
    },
    ...overrides,
  };
}

function loadStorage(options = {}) {
  const calls = { plugins: 0, ops: [], errors: [], warns: [] };
  const pluginsImpl = options.plugins || { plugins: [{ id: "SuiteData", enabled: true }] };
  const opImpl = options.op || (() => ({ ok: true }));

  const fetchStub = async function (url, init) {
    const body = JSON.parse(init.body);
    if (body.query.indexOf("plugins") !== -1) {
      calls.plugins += 1;
      const data = typeof pluginsImpl === "function" ? pluginsImpl(calls) : pluginsImpl;
      return { ok: true, status: 200, json: async () => ({ data }) };
    }
    const args = (body.variables && body.variables.args) || {};
    calls.ops.push(args);
    const result = typeof opImpl === "function" ? opImpl(args, calls) : opImpl;
    return { ok: true, status: 200, json: async () => ({ data: { runPluginOperation: result } }) };
  };

  const sandbox = {
    fetch: fetchStub,
    console: {
      log() {},
      warn(...parts) { calls.warns.push(parts.map(String).join(" ")); },
      error(...parts) { calls.errors.push(parts.map(String).join(" ")); },
    },
    Promise,
    JSON,
    Math,
    Date,
    Object,
    Array,
    String,
    Number,
    Error,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  if (options.csLib !== undefined) sandbox.window.csLib = options.csLib;
  vm.createContext(sandbox);
  vm.runInContext(readFileSync(storagePath, "utf8"), sandbox, { filename: "MosaicFilterStorage.js" });
  return { Storage: sandbox.window.MosaicFilterStorage, calls, sandbox };
}

function inMemorySuite() {
  const store = {};
  return {
    store,
    op(args) {
      if (args.mode === "ping") return { ok: true };
      if (args.mode === "get") {
        const items = {};
        (args.keys || []).forEach(function (key) {
          if (store[key]) items[key] = store[key];
        });
        return { ok: true, items: items };
      }
      if (args.mode === "put") {
        const key = Object.keys(args.items || {})[0];
        const item = args.items[key];
        const current = store[key];
        if (item.base !== (current ? current.rev : 0)) {
          return {
            ok: false,
            conflict: { [key]: { rev: current ? current.rev : 0, value: current ? current.value : null } },
          };
        }
        const rev = (current ? current.rev : 0) + 1;
        store[key] = { rev: rev, value: item.value };
        return { ok: true, revs: { [key]: rev } };
      }
      return { ok: true };
    },
  };
}

test("a failed presence check returns false but is not cached; a retry succeeds", async () => {
  let attempts = 0;
  const h = loadStorage({
    plugins: () => {
      attempts += 1;
      if (attempts === 1) throw new Error("network down");
      return { plugins: [{ id: "SuiteData", enabled: true }] };
    },
    op: () => ({ ok: true }),
  });

  assert.equal(await h.Storage.isSuiteDataAvailable(), false);
  assert.equal(h.calls.plugins, 1);
  assert.ok(h.calls.errors.some((line) => /presence check failed/.test(line)));

  assert.equal(await h.Storage.isSuiteDataAvailable(), true, "the retry can succeed");
  assert.equal(h.calls.plugins, 2);
  assert.equal(h.calls.ops.filter((args) => args.mode === "ping").length, 1);
  assert.equal(await h.Storage.isSuiteDataAvailable(), true);
  assert.equal(h.calls.plugins, 2, "a confirmed availability is cached");
});

test("a failed ping is not cached either; an explicit boolean ping answer is", async () => {
  let pings = 0;
  const h = loadStorage({
    plugins: { plugins: [{ id: "SuiteData", enabled: true }] },
    op: (args) => {
      if (args.mode === "ping") {
        pings += 1;
        if (pings === 1) throw new Error("timeout");
        return { ok: true };
      }
      return { ok: true };
    },
  });

  assert.equal(await h.Storage.isSuiteDataAvailable(), false);
  assert.equal(await h.Storage.isSuiteDataAvailable(), true);
  assert.equal(h.calls.ops.filter((args) => args.mode === "ping").length, 2);
  assert.equal(await h.Storage.isSuiteDataAvailable(), true);
  assert.equal(h.calls.ops.filter((args) => args.mode === "ping").length, 2, "the explicit answer is cached");
});

test("SuiteData absent or disabled is cached false and loadConfig uses csLib", async () => {
  const csLib = makeCsLib({
    getConfiguration(key) {
      this.gets.push(key);
      return Promise.resolve({ default: { filters: [] } });
    },
  });
  const h = loadStorage({
    plugins: { plugins: [{ id: "SuiteData", enabled: false }] },
    csLib,
  });

  const config = await h.Storage.loadConfig();
  assert.deepEqual(snap(config), { default: { filters: [] } });
  assert.equal(h.calls.ops.length, 0, "no runPluginOperation is sent when SuiteData is disabled");
  assert.deepEqual(csLib.gets, ["MosaicFilter"]);

  await h.Storage.loadConfig();
  assert.equal(h.calls.plugins, 1, "the disabled answer is cached");
});

test("an available Suite Data read failure rejects without touching the csLib mirror", async () => {
  let failGet = true;
  const csLib = makeCsLib({
    getConfiguration(key) {
      this.gets.push(key);
      return Promise.resolve({ from: "csLib" });
    },
  });
  const h = loadStorage({
    plugins: { plugins: [{ id: "SuiteData", enabled: true }] },
    op: (args) => {
      if (args.mode === "ping") return { ok: true };
      if (args.mode === "get") {
        if (failGet) throw new Error("suite read failed");
        return { ok: true, items: { config: { rev: 7, value: { default: { filters: ["x"] } } } } };
      }
      return { ok: true };
    },
    csLib,
  });

  await assert.rejects(h.Storage.loadConfig(), /suite read failed/);
  assert.equal(csLib.gets.length, 0, "csLib mirror is not read after a Suite read failure");
  assert.equal(h.calls.ops.filter((args) => args.mode === "put").length, 0);

  failGet = false;
  const config = await h.Storage.loadConfig();
  assert.deepEqual(snap(config), { default: { filters: ["x"] } });
  assert.equal(csLib.gets.length, 0, "still no csLib fallback while Suite Data is available");
});

test("a failed migration write is non-fatal and still returns the csLib legacy copy", async () => {
  const csLib = makeCsLib({
    getConfiguration(key) {
      this.gets.push(key);
      return Promise.resolve({ default: { filters: ["legacy"] } });
    },
  });
  const h = loadStorage({
    plugins: { plugins: [{ id: "SuiteData", enabled: true }] },
    op: (args) => {
      if (args.mode === "ping") return { ok: true };
      if (args.mode === "get") return { ok: true, items: {} };
      if (args.mode === "put") throw new Error("migration refused");
      return { ok: true };
    },
    csLib,
  });

  const config = await h.Storage.loadConfig();
  assert.deepEqual(snap(config), { default: { filters: ["legacy"] } });
  assert.deepEqual(csLib.gets, ["MosaicFilter"]);
  assert.ok(h.calls.warns.some((line) => /migration write failed/.test(line)));
});

test("saveConfig rejects after 3 conflicts without falling back to csLib", async () => {
  const csLib = makeCsLib();
  let puts = 0;
  const merges = [];
  const h = loadStorage({
    plugins: { plugins: [{ id: "SuiteData", enabled: true }] },
    op: (args) => {
      if (args.mode === "ping") return { ok: true };
      if (args.mode === "get") return { ok: true, items: { config: { rev: 3, value: { old: true } } } };
      if (args.mode === "put") {
        puts += 1;
        return { ok: false, conflict: { config: { rev: 4 + puts, value: { server: puts } } } };
      }
      return { ok: true };
    },
    csLib,
  });

  await h.Storage.loadConfig();
  await assert.rejects(
    h.Storage.saveConfig({ mine: true }, (latest) => {
      merges.push(snap(latest));
      return { merged: latest, mine: true };
    }, "test"),
    /revision conflict after retries/
  );

  assert.equal(puts, 3, "three put attempts");
  assert.deepEqual(merges, [{ server: 1 }, { server: 2 }, { server: 3 }], "mergeLatest called on every conflict");
  assert.equal(csLib.sets.length, 0, "conflict exhaustion never falls back to writing csLib");
});

test("saveConfig retries a conflict with mergeLatest and mirrors the merged value", async () => {
  const csLib = makeCsLib();
  const puts = [];
  const h = loadStorage({
    plugins: { plugins: [{ id: "SuiteData", enabled: true }] },
    op: (args) => {
      if (args.mode === "ping") return { ok: true };
      if (args.mode === "get") {
        return { ok: true, items: { config: { rev: 4, value: { default: { filters: ["old"] } } } } };
      }
      if (args.mode === "put") {
        const item = args.items.config;
        puts.push({ base: item.base, value: snap(item.value) });
        if (puts.length === 1) {
          return { ok: false, conflict: { config: { rev: 5, value: { default: { filters: ["server"] } } } } };
        }
        return { ok: true, revs: { config: 6 } };
      }
      return { ok: true };
    },
    csLib,
  });

  await h.Storage.loadConfig();
  const ok = await h.Storage.saveConfig({ default: { filters: ["mine"] } }, (latest) => ({
    default: { filters: ["merged", latest.default.filters[0]] },
  }), "test");

  assert.equal(ok, true);
  assert.deepEqual(puts, [
    { base: 4, value: { default: { filters: ["mine"] } } },
    { base: 5, value: { default: { filters: ["merged", "server"] } } },
  ]);
  assert.deepEqual(csLib.sets, [["MosaicFilter", { default: { filters: ["merged", "server"] } }]]);
});

test("the normal Suite read/write path updates revisions and mirrors csLib", async () => {
  const suite = inMemorySuite();
  const csLib = makeCsLib();
  const h = loadStorage({
    plugins: { plugins: [{ id: "SuiteData", enabled: true }] },
    op: suite.op,
    csLib,
  });

  suite.store.config = { rev: 4, value: { default: { filters: ["a"] } } };
  const loaded = await h.Storage.loadConfig();
  assert.deepEqual(snap(loaded), { default: { filters: ["a"] } });

  assert.equal(await h.Storage.saveConfig({ default: { filters: ["b"] } }, (latest) => latest, "test"), true);
  assert.equal(suite.store.config.rev, 5, "the revision advanced from the read revision");
  assert.deepEqual(snap(suite.store.config.value), { default: { filters: ["b"] } });
  assert.deepEqual(csLib.sets, [["MosaicFilter", { default: { filters: ["b"] } }]]);

  assert.equal(await h.Storage.saveConfig({ default: { filters: ["c"] } }, (latest) => latest, "test"), true);
  assert.equal(suite.store.config.rev, 6, "the second save starts from the updated revision");
  assert.equal(csLib.sets.length, 2);
  assert.equal(h.calls.ops.filter((args) => args.mode === "ping").length, 1, "availability confirmed once and cached");
});

test("csLib is resolved at call time, so a late-attached library still works", async () => {
  const h = loadStorage({ plugins: { plugins: [] } }); // no csLib at load, SuiteData absent
  h.sandbox.window.csLib = makeCsLib({
    getConfiguration(key) {
      this.gets.push(key);
      return Promise.resolve({ late: true });
    },
  });

  const config = await h.Storage.loadConfig();
  assert.deepEqual(snap(config), { late: true });
});
