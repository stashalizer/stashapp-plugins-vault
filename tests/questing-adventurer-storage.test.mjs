/**
 * QuestingAdventurerStorage — Suite Data presence/ping caching, failure
 * propagation and csLib fallback rules (X-3).
 *
 *   node --test "tests/**\/*.test.mjs"
 *
 * (Do not write the recursive test glob unescaped in this header: the
 * star-slash inside it closes the block comment. See AGENTS.md.)
 *
 * QuestingAdventurerStorage.js is a browser IIFE over `window.csLib` / `fetch`
 * / `window`, so it runs unchanged in a node:vm sandbox. The stub models the
 * two GraphQL queries it makes: `{ plugins { id enabled } }` and
 * `runPluginOperation("SuiteData", args)` for the "config" and per-key records.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const storagePath = path.join(here, "..", "plugins", "QuestingAdventurer", "QuestingAdventurerStorage.js");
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
  vm.runInContext(readFileSync(storagePath, "utf8"), sandbox, { filename: "QuestingAdventurerStorage.js" });
  return { Storage: sandbox.window.QuestingAdventurerStorage, calls, sandbox };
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

  assert.equal(await h.Storage.isSuiteDataAvailable(), true);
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

test("SuiteData absent or disabled is cached false and config/key fall back to csLib", async () => {
  const csLib = makeCsLib({
    getConfiguration(key) {
      this.gets.push(key);
      if (key === "QuestingAdventurer") return Promise.resolve({ moves: [], triggers: [] });
      return Promise.resolve({ legacy: key });
    },
  });
  const h = loadStorage({ plugins: { plugins: [{ id: "SuiteData", enabled: false }] }, csLib });

  assert.deepEqual(snap(await h.Storage.loadConfig()), { moves: [], triggers: [] });
  assert.equal(h.calls.ops.length, 0, "no runPluginOperation when SuiteData is disabled");
  assert.deepEqual(csLib.gets, ["QuestingAdventurer"]);

  assert.deepEqual(snap(await h.Storage.loadKey("deal", "QuestingAdventurerDeal")), { legacy: "QuestingAdventurerDeal" });
  assert.equal(await h.Storage.saveKey("deal", { code: "x" }, "QuestingAdventurerDeal", "test"), true);
  assert.deepEqual(csLib.sets, [["QuestingAdventurerDeal", { code: "x" }]]);
  await assert.rejects(h.Storage.saveKey("deal", { code: "y" }), /No storage available for key deal/);

  await h.Storage.loadConfig();
  assert.equal(h.calls.plugins, 1, "the disabled answer is cached");
});

test("an available Suite Data config read failure rejects without touching csLib", async () => {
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
        return { ok: true, items: { config: { rev: 7, value: { moves: ["m1"], triggers: ["t1"] } } } };
      }
      return { ok: true };
    },
    csLib,
  });

  await assert.rejects(h.Storage.loadConfig(), /suite read failed/);
  assert.equal(csLib.gets.length, 0, "csLib mirror is not read after a Suite read failure");
  assert.equal(h.calls.ops.filter((args) => args.mode === "put").length, 0);

  failGet = false;
  assert.deepEqual(snap(await h.Storage.loadConfig()), { moves: ["m1"], triggers: ["t1"] });
  assert.equal(csLib.gets.length, 0, "still no csLib fallback while Suite Data is available");
});

test("a failed migration write is non-fatal and still returns the csLib legacy copy", async () => {
  const csLib = makeCsLib({
    getConfiguration(key) {
      this.gets.push(key);
      return Promise.resolve({ moves: ["legacy"], triggers: [] });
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

  assert.deepEqual(snap(await h.Storage.loadConfig()), { moves: ["legacy"], triggers: [] });
  assert.deepEqual(csLib.gets, ["QuestingAdventurer"]);
  assert.ok(h.calls.warns.some((line) => /migration write failed/.test(line)));
});

test("loadKey propagates Suite read failures and only falls back to csLib when ping is false", async () => {
  let failRead = true;
  const csLib = makeCsLib({
    getConfiguration(key) {
      this.gets.push(key);
      return Promise.resolve({ legacy: true });
    },
  });
  const h = loadStorage({
    plugins: { plugins: [{ id: "SuiteData", enabled: true }] },
    op: (args) => {
      if (args.mode === "ping") return { ok: true };
      if (args.mode === "get") {
        if (failRead) throw new Error("read boom");
        return { ok: true, items: {} };
      }
      return { ok: true };
    },
    csLib,
  });

  await assert.rejects(h.Storage.loadKey("deal", "QuestingAdventurerDeal"), /read boom/);
  assert.equal(csLib.gets.length, 0, "no mirror read after a Suite read failure");

  failRead = false;
  assert.equal(await h.Storage.loadKey("deal", "QuestingAdventurerDeal"), null, "a missing key is null (Suite is authoritative)");
  assert.equal(csLib.gets.length, 0);
});

test("saveKey rejects after 3 conflicts without touching csLib and calls mergeLatest each time", async () => {
  const csLib = makeCsLib();
  let puts = 0;
  const merges = [];
  const h = loadStorage({
    plugins: { plugins: [{ id: "SuiteData", enabled: true }] },
    op: (args) => {
      if (args.mode === "ping") return { ok: true };
      if (args.mode === "get") return { ok: true, items: {} };
      if (args.mode === "put") {
        puts += 1;
        return { ok: false, conflict: { queue: { rev: puts, value: { server: puts } } } };
      }
      return { ok: true };
    },
    csLib,
  });

  await assert.rejects(
    h.Storage.saveKey("queue", { queue: [] }, "AudioSupportQueue", "test", (latest) => {
      merges.push(snap(latest));
      return { merged: latest, queue: [] };
    }),
    /revision conflict after retries/
  );

  assert.equal(puts, 3, "three put attempts");
  assert.deepEqual(merges, [{ server: 1 }, { server: 2 }, { server: 3 }], "mergeLatest called on every conflict");
  assert.equal(csLib.sets.length, 0, "conflict exhaustion never falls back to writing csLib");
  assert.ok(h.calls.errors.some((line) => /key write failed/.test(line)));
});

test("saveKey retries a conflict with mergeLatest and mirrors the merged value", async () => {
  const csLib = makeCsLib();
  const puts = [];
  const h = loadStorage({
    plugins: { plugins: [{ id: "SuiteData", enabled: true }] },
    op: (args) => {
      if (args.mode === "ping") return { ok: true };
      if (args.mode === "get") {
        return { ok: true, items: { queue: { rev: 5, value: { queue: ["old"] } } } };
      }
      if (args.mode === "put") {
        const item = args.items.queue;
        puts.push({ base: item.base, value: snap(item.value) });
        if (puts.length === 1) {
          return { ok: false, conflict: { queue: { rev: 6, value: { queue: ["server"] } } } };
        }
        return { ok: true, revs: { queue: 7 } };
      }
      return { ok: true };
    },
    csLib,
  });

  const ok = await h.Storage.saveKey("queue", { queue: ["mine"] }, "AudioSupportQueue", "test", (latest) => ({
    queue: ["merged", latest.queue[0]],
  }));

  assert.equal(ok, true);
  assert.deepEqual(puts, [
    { base: 5, value: { queue: ["mine"] } },
    { base: 6, value: { queue: ["merged", "server"] } },
  ]);
  assert.deepEqual(csLib.sets, [["AudioSupportQueue", { queue: ["merged", "server"] }]], "the mirror gets the merged value, not the initial one");
});

test("saveConfig rejects after 3 conflicts without falling back to csLib", async () => {
  const csLib = makeCsLib();
  let puts = 0;
  const h = loadStorage({
    plugins: { plugins: [{ id: "SuiteData", enabled: true }] },
    op: (args) => {
      if (args.mode === "ping") return { ok: true };
      if (args.mode === "put") {
        puts += 1;
        return { ok: false, conflict: { config: { rev: puts, value: { server: puts } } } };
      }
      return { ok: true };
    },
    csLib,
  });

  await assert.rejects(h.Storage.saveConfig({ moves: [] }, (latest) => latest, "test"), /revision conflict after retries/);
  assert.equal(puts, 3);
  assert.equal(csLib.sets.length, 0, "saveConfig never writes csLib after a Suite conflict");
});

test("the normal Suite read/write path updates revisions and mirrors csLib", async () => {
  const suite = inMemorySuite();
  const csLib = makeCsLib();
  const h = loadStorage({
    plugins: { plugins: [{ id: "SuiteData", enabled: true }] },
    op: suite.op,
    csLib,
  });

  suite.store.config = { rev: 4, value: { moves: ["a"], triggers: [] } };
  suite.store.queue = { rev: 2, value: { queue: ["s1"] } };

  assert.deepEqual(snap(await h.Storage.loadConfig()), { moves: ["a"], triggers: [] });
  assert.deepEqual(snap(await h.Storage.loadKey("queue", "AudioSupportQueue")), { queue: ["s1"] });

  assert.equal(await h.Storage.saveConfig({ moves: ["b"], triggers: [] }, (latest) => latest, "test"), true);
  assert.equal(suite.store.config.rev, 5, "config revision advanced from the read revision");
  assert.deepEqual(csLib.sets[0], ["QuestingAdventurer", { moves: ["b"], triggers: [] }]);

  assert.equal(await h.Storage.saveKey("queue", { queue: ["s2"] }, "AudioSupportQueue", "test"), true);
  assert.equal(suite.store.queue.rev, 3, "key revision advanced from the read revision");
  assert.deepEqual(csLib.sets[1], ["AudioSupportQueue", { queue: ["s2"] }]);

  assert.equal(await h.Storage.saveConfig({ moves: ["c"], triggers: [] }, (latest) => latest, "test"), true);
  assert.equal(suite.store.config.rev, 6, "second save starts from the updated revision");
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

  assert.deepEqual(snap(await h.Storage.loadConfig()), { late: true });
  assert.deepEqual(snap(await h.Storage.loadKey("deal", "QuestingAdventurerDeal")), { late: true });
});
