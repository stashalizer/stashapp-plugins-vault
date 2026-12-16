/**
 * AudioSupportStorage — Suite Data presence/ping caching, failure propagation
 * and csLib fallback rules (X-3).
 *
 *   node --test "tests/**\/*.test.mjs"
 *
 * (Do not write the recursive test glob unescaped in this header: the
 * star-slash inside it closes the block comment. See AGENTS.md.)
 *
 * AudioSupportStorage.js is a browser IIFE over `window.csLib` / `fetch` /
 * `window`, so it runs unchanged in a node:vm sandbox. The stub models the two
 * GraphQL queries it makes: `{ plugins { id enabled } }` and
 * `runPluginOperation("SuiteData", args)`.
 *
 * What is locked:
 *   1. Presence/ping errors are transient: `isSuiteDataAvailable()` returns
 *      false without caching, so a later attempt can succeed. Only a
 *      successful plugins query (absent/disabled) or a boolean ping answer is
 *      cached.
 *   2. Once Suite Data is confirmed available, a failed read or write throws
 *      — it never sets suiteAvailable=false and never reads/writes the csLib
 *      mirror, which would serve stale values or overwrite a newer mirror
 *      with an unmerged initial value.
 *   3. Conflict exhaustion throws after 3 merges and never touches csLib.
 *   4. The normal Suite read/write path (with revision updates and the
 *      best-effort csLib mirror after a committed write) still works, and the
 *      csLib fallback only runs when ping() is false.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const storagePath = path.join(here, "..", "plugins", "AudioSupport", "AudioSupportStorage.js");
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

/**
 * Load AudioSupportStorage.js with a fetch stub.
 * `plugins` is a response object or a function returning one (may throw);
 * `op` handles runPluginOperation args.
 */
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
  vm.runInContext(readFileSync(storagePath, "utf8"), sandbox, { filename: "AudioSupportStorage.js" });
  return { Storage: sandbox.window.AudioSupportStorage, calls, sandbox };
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
    op: (args) => ({ ok: true }),
  });

  assert.equal(await h.Storage.isSuiteDataAvailable(), false);
  assert.equal(h.calls.plugins, 1);
  assert.ok(h.calls.errors.some((line) => /presence check failed/.test(line)), "the failure is logged");

  assert.equal(await h.Storage.isSuiteDataAvailable(), true, "the retry can succeed (not cached as unavailable)");
  assert.equal(h.calls.plugins, 2);
  assert.equal(h.calls.ops.filter((args) => args.mode === "ping").length, 1);
  assert.equal(await h.Storage.isSuiteDataAvailable(), true);
  assert.equal(h.calls.plugins, 2, "a confirmed availability is cached");
  assert.equal(h.calls.ops.filter((args) => args.mode === "ping").length, 1);
});

test("a failed ping is not cached either; an explicit boolean ping answer is", async () => {
  let pingCount = 0;
  const h = loadStorage({
    plugins: { plugins: [{ id: "SuiteData", enabled: true }] },
    op: (args) => {
      if (args.mode === "ping") {
        pingCount += 1;
        if (pingCount === 1) throw new Error("timeout");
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
      return Promise.resolve({ audioTagName: "FromCsLib" });
    },
  });
  const h = loadStorage({
    plugins: { plugins: [{ id: "SuiteData", enabled: false }] },
    csLib,
  });

  const config = await h.Storage.loadConfig();
  assert.deepEqual(snap(config), { audioTagName: "FromCsLib" });
  assert.equal(h.calls.ops.length, 0, "no runPluginOperation is sent when SuiteData is disabled");
  assert.deepEqual(csLib.gets, ["AudioSupport"]);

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
      if (args.mode === "get" && args.keys && args.keys[0] === "config") {
        if (failGet) throw new Error("suite read failed");
        return { ok: true, items: { config: { rev: 7, value: { audioTagName: "SuiteValue" } } } };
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
  assert.deepEqual(snap(config), { audioTagName: "SuiteValue" });
  assert.equal(csLib.gets.length, 0, "still no csLib fallback while Suite Data is available");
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

  await assert.rejects(h.Storage.loadKey("queue", "AudioSupportQueue"), /read boom/);
  assert.equal(csLib.gets.length, 0, "no mirror read after Suite failure");

  failRead = false;
  const missing = await h.Storage.loadKey("queue", "AudioSupportQueue");
  assert.equal(missing, null, "Suite Data is authoritative: a missing key does not fall back to csLib");
  assert.equal(csLib.gets.length, 0);

  // With SuiteData disabled, ping() is false and csLib is the fallback.
  const disabledCsLib = makeCsLib({
    getConfiguration(key) {
      this.gets.push(key);
      return Promise.resolve({ legacy: true });
    },
  });
  const fallback = loadStorage({
    plugins: { plugins: [] },
    csLib: disabledCsLib,
  });
  assert.deepEqual(snap(await fallback.Storage.loadKey("queue", "AudioSupportQueue")), { legacy: true });
  assert.deepEqual(disabledCsLib.gets, ["AudioSupportQueue"]);

  const disabledSave = makeCsLib();
  const fallbackSave = loadStorage({ plugins: { plugins: [] }, csLib: disabledSave });
  assert.equal(await fallbackSave.Storage.saveKey("queue", { q: 1 }, "AudioSupportQueue", "test"), true);
  assert.deepEqual(disabledSave.sets, [["AudioSupportQueue", { q: 1 }]]);
  await assert.rejects(fallbackSave.Storage.saveKey("queue", { q: 2 }), /No storage available for key queue/);
});

test("saveKey rejects after 3 conflicts without touching csLib and calls mergeLatest each time", async () => {
  let puts = 0;
  const merges = [];
  const csLib = makeCsLib();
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
  assert.deepEqual(merges, [{ server: 1 }, { server: 2 }, { server: 3 }], "mergeLatest is called on every conflict");
  assert.equal(csLib.sets.length, 0, "conflict exhaustion never falls back to writing csLib");
  assert.equal(h.calls.ops.filter((args) => args.mode === "put").length, 3);
  assert.ok(h.calls.errors.some((line) => /key write failed/.test(line)));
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

  await assert.rejects(h.Storage.saveConfig({ a: 1 }, (latest) => ({ merged: latest }), "test"), /revision conflict after retries/);
  assert.equal(puts, 3);
  assert.equal(csLib.sets.length, 0, "saveConfig never writes csLib after a Suite conflict");
});

test("the normal Suite read/write path updates revisions and mirrors csLib after success", async () => {
  const suite = inMemorySuite();
  const csLib = makeCsLib();
  const h = loadStorage({
    plugins: { plugins: [{ id: "SuiteData", enabled: true }] },
    op: suite.op,
    csLib,
  });

  suite.store.queue = { rev: 4, value: { queue: ["old"], currentIndex: 0, repeat: "off" } };
  const loaded = await h.Storage.loadKey("queue", "AudioSupportQueue");
  assert.deepEqual(snap(loaded), { queue: ["old"], currentIndex: 0, repeat: "off" });

  const saved = await h.Storage.saveKey("queue", { queue: ["new"], currentIndex: 0, repeat: "one" }, "AudioSupportQueue", "test");
  assert.equal(saved, true);
  assert.equal(suite.store.queue.rev, 5, "the revision advanced from the read revision");
  assert.deepEqual(snap(suite.store.queue.value), { queue: ["new"], currentIndex: 0, repeat: "one" });
  assert.deepEqual(csLib.sets, [["AudioSupportQueue", { queue: ["new"], currentIndex: 0, repeat: "one" }]]);

  const configSaved = await h.Storage.saveConfig({ audioTagName: "SuiteTag" }, (latest) => latest, "test");
  assert.equal(configSaved, true);
  assert.equal(suite.store.config.rev, 1);
  assert.deepEqual(snap(suite.store.config.value), { audioTagName: "SuiteTag" });
  assert.deepEqual(csLib.sets[1], ["AudioSupport", { audioTagName: "SuiteTag" }]);

  // A second config save starts from the revision returned by the first.
  await h.Storage.saveConfig({ audioTagName: "Second" }, (latest) => latest, "test");
  assert.equal(suite.store.config.rev, 2);

  // A plain saveKey with no conflict writes the next revision and mirror.
  const queued = await h.Storage.saveKey("queue", { queue: ["next"] }, "AudioSupportQueue", "test");
  assert.equal(queued, true);
  assert.equal(suite.store.queue.rev, 6);
  assert.deepEqual(snap(suite.store.queue.value), { queue: ["next"] });

  assert.deepEqual(h.calls.ops.filter((args) => args.mode === "ping").length, 1, "availability was confirmed once and cached");
});

test("saveKey retries a conflict with mergeLatest, writes the merged value and mirrors it", async () => {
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

test("csLib is resolved at call time, so a late-attached library still works", async () => {
  const h = loadStorage({ plugins: { plugins: [] } }); // no window.csLib at load, SuiteData absent
  h.sandbox.window.csLib = makeCsLib({
    getConfiguration(key) {
      this.gets.push(key);
      return Promise.resolve({ late: true });
    },
  });

  const config = await h.Storage.loadConfig();
  assert.deepEqual(snap(config), { late: true });
});
