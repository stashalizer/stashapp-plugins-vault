/**
 * ExternalLinkGroups — the store's write and read discipline (EG-4).
 *
 *   node --test "tests/**\/*.test.mjs"
 *
 * (Do not write the recursive test glob unescaped in this header: the
 * star-slash inside it closes the block comment. See AGENTS.md.)
 *
 * ExternalLinkGroupsStore.js is a browser IIFE over `window.ExternalLinkGroupsShared`,
 * `window.localStorage` and an optional `window.csLib`, so it runs unchanged in
 * a node:vm sandbox with those three stubbed. That is what lets these be
 * behavioural assertions rather than greps:
 *
 *   1. A refused server write must change NOTHING. The store used to adopt the
 *      config before writing, so a failed `setConfiguration` left memory (and
 *      the localStorage mirror) ahead of the server and `get()` answered with
 *      values that had never been saved. One snapshot is now written, and it is
 *      adopted — memory and mirror — only when the write resolves.
 *   2. A failed server READ must be retryable. The memoized `loading` promise
 *      resolved with the browser copy and stayed cached, so a later `load()`
 *      never asked the server again. On failure it is cleared, the browser copy
 *      stays on screen, and `degraded()` is true so the page can say which copy
 *      it is showing instead of claiming everything is in sync.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.join(here, "..", "plugins", "ExternalLinkGroups");
// Normalized so a Windows checkout with CRLF reads the same source.
const read = (name) => readFileSync(path.join(pluginDir, name), "utf8").replace(/\r\n?/g, "\n");
const snap = (value) => JSON.parse(JSON.stringify(value));

const STORAGE_KEY = "externalLinkGroups.config.v1";
const PLUGIN_KEY = "ExternalLinkGroups";

const CONFIG = {
  version: 1,
  hideUrls: false,
  domains: [{ domains: ["onlyfans.com"], enabled: true, separate: true }],
};
const GREETING = {
  version: 1,
  hideUrls: false,
  domains: [{ domains: ["greeting.com"], enabled: true, separate: true }],
};

function loadStore(options = {}) {
  const writes = { local: [], server: [] };
  const reads = { server: 0 };

  const storage = {
    data: Object.assign({}, options.local || {}),
    getItem(key) {
      return Object.prototype.hasOwnProperty.call(this.data, key) ? this.data[key] : null;
    },
    setItem(key, value) {
      this.data[key] = String(value);
      writes.local.push(JSON.parse(String(value)));
    },
  };

  const csLib = options.noCsLib
    ? undefined
    : {
        getConfiguration(pluginId, fallback) {
          reads.server += 1;
          if (options.readFails && options.readFails > 0) {
            options.readFails -= 1;
            return Promise.reject(new Error("read refused"));
          }
          return Promise.resolve(options.server === undefined ? fallback : options.server);
        },
        setConfiguration(pluginId, config) {
          writes.server.push({ pluginId, config: snap(config) });
          if (options.writeFails && options.writeFails > 0) {
            options.writeFails -= 1;
            return Promise.reject(new Error("write refused"));
          }
          return Promise.resolve(true);
        },
      };

  const sandbox = { console };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.localStorage = storage;
  sandbox.csLib = csLib;
  vm.createContext(sandbox);
  vm.runInContext(read("ExternalLinkGroupsShared.js"), sandbox, { filename: "ExternalLinkGroupsShared.js" });
  vm.runInContext(read("ExternalLinkGroupsStore.js"), sandbox, { filename: "ExternalLinkGroupsStore.js" });

  return { Store: sandbox.window.ExternalLinkGroupsStore, storage, writes, reads };
}

test("a refused server write changes nothing in memory, and the browser mirror keeps the last confirmed config", async () => {
  const h = loadStore({ server: CONFIG, writeFails: 1 });
  await h.Store.load();
  assert.equal(h.Store.storageMode(), "server");
  assert.deepEqual(snap(h.Store.get()), CONFIG);

  const localWritesBefore = h.writes.local.length;
  const result = await h.Store.save(GREETING);

  assert.equal(result.ok, false, "the store reports the refusal");
  assert.equal(result.mode, "server", "a failed write does not flip the mode to browser");
  assert.deepEqual(snap(h.Store.get()), CONFIG, "memory still holds the last confirmed config");
  assert.equal(h.writes.local.length, localWritesBefore, "and the browser mirror was not advanced either");
  assert.equal(JSON.parse(h.storage.data[STORAGE_KEY]).domains[0].domains[0], "onlyfans.com", "localStorage too");

  // The retry (the page's "Retry save") is a second write of the same snapshot.
  const retry = await h.Store.save(GREETING);
  assert.equal(retry.ok, true);
  assert.deepEqual(snap(h.Store.get()), GREETING, "only an accepted write is adopted");
  assert.deepEqual(
    h.writes.server.map((w) => w.config.domains[0].domains[0]),
    ["greeting.com", "greeting.com"],
    "the refused attempt and the retry sent the same whole config"
  );
});

test("a successful write adopts the snapshot into memory and the mirror", async () => {
  const h = loadStore({ server: CONFIG });
  await h.Store.load();

  const result = await h.Store.save(GREETING);
  assert.equal(result.ok, true);
  assert.equal(result.mode, "server");
  assert.deepEqual(snap(h.Store.get()), GREETING);
  assert.equal(h.writes.local[h.writes.local.length - 1].domains[0].domains[0], "greeting.com", "the mirror follows the confirmed write");
});

test("a failed read keeps the browser copy and can be retried; the page is told it is degraded", async () => {
  const h = loadStore({
    local: { [STORAGE_KEY]: JSON.stringify(GREETING) },
    server: CONFIG,
    readFails: 1,
  });

  // The browser copy is on screen from the start (primed synchronously).
  assert.deepEqual(snap(h.Store.get()), GREETING, "the local copy is what the first render sees");

  const first = await h.Store.load();
  assert.equal(h.Store.storageMode(), "browser");
  assert.equal(h.Store.degraded(), true, "the page is told the server copy could not be read");
  assert.deepEqual(snap(first), GREETING, "the local copy is kept rather than reset to defaults");

  // The memoized promise was cleared, so a second load really asks again.
  const second = await h.Store.load();
  assert.equal(h.reads.server, 2, "the retry is a second server read");
  assert.equal(h.Store.storageMode(), "server");
  assert.equal(h.Store.degraded(), false, "recovery clears the degraded flag");
  assert.deepEqual(snap(second), CONFIG, "and the server copy replaces the local one");
});

test("a refused write is not a degraded read: the flag speaks only about the copy on screen", async () => {
  const h = loadStore({ server: CONFIG, writeFails: 1 });
  await h.Store.load();
  assert.equal(h.Store.degraded(), false, "the read succeeded, so the server copy is what is shown");

  const refused = await h.Store.save(GREETING);
  assert.equal(refused.ok, false);
  assert.equal(h.Store.degraded(), false, "a refused write is reported by the page, not as a degraded read");

  // And a successful write after a failed read clears the flag: the server is
  // reachable again.
  const k = loadStore({ local: { [STORAGE_KEY]: JSON.stringify(GREETING) }, server: CONFIG, readFails: 1 });
  await k.Store.load();
  assert.equal(k.Store.degraded(), true);
  await k.Store.save(GREETING);
  assert.equal(k.Store.degraded(), false);
});

test("without csLib the store is in browser mode, not degraded", async () => {
  const h = loadStore({ noCsLib: true });
  await h.Store.load();
  assert.equal(h.Store.storageMode(), "browser");
  assert.equal(h.Store.degraded(), false, "no csLib is the normal local-only mode, not a failure");
  const result = await h.Store.save(GREETING);
  assert.equal(result.ok, true);
  assert.deepEqual(snap(h.Store.get()), GREETING, "a browser-only save is adopted synchronously");
});

test("reset goes through the same rule: a refused clear leaves the list alone", async () => {
  const h = loadStore({ server: CONFIG, writeFails: 1 });
  await h.Store.load();

  const refused = await h.Store.reset();
  assert.equal(refused.ok, false);
  assert.deepEqual(snap(h.Store.get()), CONFIG, "nothing was cleared");

  const cleared = await h.Store.reset();
  assert.equal(cleared.ok, true);
  assert.deepEqual(snap(h.Store.get().domains), [], "the second attempt clears it");
});
