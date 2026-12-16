/**
 * ExternalLinkGroups — the icon resolver's probe budget and queue (EG-5).
 *
 *   node --test "tests/**\/*.test.mjs"
 *
 * (Do not write the recursive test glob unescaped in this header: the
 * star-slash inside it closes the block comment. See AGENTS.md.)
 *
 * ExternalLinkGroupsIcons.js is a browser IIFE: it sniffs `window.Image`,
 * `window.localStorage` and `window.setTimeout`. In a node:vm sandbox all
 * three can be stubbed, which turns "does a page of five new domains open
 * fifteen sockets at once?" into something that can be answered by counting
 * the <img> elements the module actually creates.
 *
 * The two costs:
 *   - Each new domain walked up to three candidates with a 4s deadline each: a
 *     domain where everything hangs was a 12-second wait, and the site's own
 *     /favicon.ico (the one that does hang) ate the first 4s of it. The favicon
 *     now has a 2s budget, the two services 2.5s each — 7s worst case.
 *   - Nothing limited how many domains were resolved at once. Whole chains now
 *     run three at a time; the rest wait their turn.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.join(here, "..", "plugins", "ExternalLinkGroups");
const read = (name) => readFileSync(path.join(pluginDir, name), "utf8").replace(/\r\n?/g, "\n");
const snap = (value) => JSON.parse(JSON.stringify(value));

/** Let the promise chains of the module run. */
async function flush(rounds = 12) {
  for (let i = 0; i < rounds; i += 1) await Promise.resolve();
}

function loadIcons() {
  const probes = []; // every <img> the module created, in order
  const delays = []; // the deadline each probe was given

  function FakeImage() {
    const img = this;
    img.naturalWidth = 0;
    img.naturalHeight = 0;
    img.width = 0;
    img.height = 0;
    img.onload = null;
    img.onerror = null;
    Object.defineProperty(img, "src", {
      set(value) {
        img._src = value;
        probes.push(img);
      },
      get() {
        return img._src;
      },
    });
  }

  let nextTimer = 0;
  const timers = new Map();

  const sandbox = { console };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.Image = FakeImage;
  sandbox.localStorage = { getItem: () => null, setItem: () => {} };
  // Record the deadline and never fire it: a probe in this test is settled by
  // hand, and a real timer would only keep the process alive.
  sandbox.setTimeout = (fn, ms) => {
    nextTimer += 1;
    timers.set(nextTimer, { fn, ms });
    delays.push(ms);
    return nextTimer;
  };
  sandbox.clearTimeout = (id) => {
    timers.delete(id);
  };

  vm.createContext(sandbox);
  vm.runInContext(read("ExternalLinkGroupsShared.js"), sandbox, { filename: "ExternalLinkGroupsShared.js" });
  vm.runInContext(read("ExternalLinkGroupsIcons.js"), sandbox, { filename: "ExternalLinkGroupsIcons.js" });

  return { Icons: sandbox.window.ExternalLinkGroupsIcons, probes, delays, shared: sandbox.window.ExternalLinkGroupsShared };
}

const hostsOf = (probes) => probes.map((img) => (/\/\/[^/]+\/([^/]+)/.exec(img._src) || [])[0] || img._src);

test("a probe of the site's own favicon gets 2s and a probe of a service gets 2.5s", async () => {
  const { Icons, probes, delays, shared } = loadIcons();

  assert.equal(shared.ICON_FAVICON_TIMEOUT_MS, 2000, "the site favicon budget");
  assert.equal(shared.ICON_PROBE_TIMEOUT_MS, 2500, "the service budget (was 4000)");
  assert.ok(shared.ICON_FAVICON_TIMEOUT_MS < shared.ICON_PROBE_TIMEOUT_MS);

  const done = Icons.ensure("slow.example.com");
  await flush();
  assert.equal(probes.length, 1, "the first probe is the site's own favicon");
  assert.match(probes[0]._src, /^https:\/\/slow\.example\.com\/favicon\.ico$/);
  assert.equal(delays[0], 2000, "which is given the shorter deadline");

  // The favicon failed: the next candidate is a service and gets the longer one.
  probes[0].onerror();
  await flush();
  assert.equal(probes.length, 2);
  assert.match(probes[1]._src, /icons\.duckduckgo\.com/);
  assert.equal(delays[1], 2500, "the services keep the longer budget");

  // A real icon on the service ends the chain.
  probes[1].naturalWidth = 16;
  probes[1].naturalHeight = 16;
  probes[1].onload();
  const entry = await done;
  assert.equal(entry.src, probes[1]._src);
});

test("only three domains are probed at once, and the rest wait their turn", async () => {
  const { Icons, probes } = loadIcons();
  assert.equal(Icons.canProbe(), true);

  const domains = ["a.example.com", "b.example.com", "c.example.com", "d.example.com", "e.example.com"];
  const pending = domains.map((d) => Icons.ensure(d));
  await flush();

  assert.equal(probes.length, 3, "three chains run; the other two are queued");
  const started = hostsOf(probes);
  assert.equal(new Set(started).size, 3, "each is a different domain");

  // Let the first chain fail all the way (favicon, DuckDuckGo, Google) so its
  // slot frees up; the fourth domain must start now.
  const first = probes[0];
  first.onerror();
  await flush();
  const ddg = probes[probes.length - 1];
  assert.match(ddg._src, /duckduckgo/);
  ddg.onerror();
  await flush();
  const google = probes[probes.length - 1];
  assert.match(google._src, /google\.com/);

  const before = probes.length;
  google.onerror();
  await flush();
  assert.ok(probes.length > before, "the freed slot starts the next queued domain");
  assert.equal(
    probes.length - before,
    1,
    "exactly one new probe: one slot freed, one chain started"
  );

  // The remaining queued chains are still waiting; nothing else has started.
  // Only the domains under test: the two icon services are hosts of their own.
  const hostsAfter = new Set(
    probes
      .map((img) => (/https:\/\/([^/]+)\//.exec(img._src) || [])[1])
      .filter((host) => host && host.endsWith("example.com"))
  );
  assert.equal(hostsAfter.size, 4, "four domains have been touched: three slots and the one that took the freed slot");
  assert.equal(hostsAfter.has("e.example.com"), false, "the fifth is still queued behind them");
});
