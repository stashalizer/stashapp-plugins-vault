/**
 * ExternalLinkGroupsStore — persistence for the plugin config.
 *
 * CommunityScriptsUILibrary is optional here, for the same reason it is
 * optional in CarbonArcStore: `ui.requires` is treated as mandatory by Stash,
 * so declaring csLib would stop the whole plugin from loading for users who do
 * not have it. Instead:
 *
 *   - when `window.csLib` answers, the config lives in the plugin
 *     configuration (`configurePlugin`), so it follows the user across
 *     browsers and devices;
 *   - otherwise it is written to localStorage and the settings page says so.
 *
 * localStorage is always written as a mirror, so the synchronous `get()` used
 * by the first render has something to work with before the async server read
 * returns. The server wins on load **unless** it has no domains and the
 * browser copy has some — that is the "installed csLib after configuring"
 * case, and silently dropping a configured list would be the worst outcome.
 *
 * License: AGPL-3.0
 */
(function () {
  "use strict";

  var S = window.ExternalLinkGroupsShared;
  if (!S) {
    console.error("ExternalLinkGroups: shared module missing; config will not persist.");
    return;
  }

  var current = S.makeDefaultConfig();
  var listeners = [];
  var loading = null;
  var mode = "browser"; // "browser" | "server"
  // csLib is present but the server copy could not be READ, so what is on
  // screen is the browser copy. Distinct from "csLib is not installed": one is
  // a failure to recover from, the other is the normal browser-only mode, and
  // the settings page words them differently. A refused WRITE is not this
  // state — the page reports that in its own save bar, with its own Retry.
  var degraded = false;

  function hasCsLib() {
    return !!(
      window.csLib &&
      typeof window.csLib.getConfiguration === "function" &&
      typeof window.csLib.setConfiguration === "function"
    );
  }

  function clone(config) {
    return {
      version: config.version,
      // Rebuilt by hand, so every field of the schema has to be listed here —
      // a field that is dropped here is dropped from every `get()` and every
      // write, and reads exactly like "the setting does not stick".
      hideUrls: !!config.hideUrls,
      domains: config.domains.map(function (entry) {
        return {
          domains: entry.domains.slice(),
          enabled: entry.enabled,
          separate: entry.separate,
        };
      }),
    };
  }

  function readLocal() {
    try {
      var raw = window.localStorage.getItem(S.CONFIG_STORAGE_KEY);
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch (err) {
      // Private mode, quota, corrupt JSON — all non-fatal, defaults are fine.
      return null;
    }
  }

  function writeLocal(config) {
    try {
      window.localStorage.setItem(S.CONFIG_STORAGE_KEY, JSON.stringify(config));
      return true;
    } catch (err) {
      return false;
    }
  }

  function notify() {
    var snapshot = clone(current);
    listeners.slice().forEach(function (fn) {
      try {
        fn(snapshot);
      } catch (err) {
        console.error("ExternalLinkGroups: config listener threw", err);
      }
    });
  }

  function adopt(config) {
    current = S.sanitizeConfig(config);
    writeLocal(current);
    return current;
  }

  function get() {
    return clone(current);
  }

  function storageMode() {
    return mode;
  }

  /** True when the server copy could not be read and the browser copy is what is on screen. */
  function isDegraded() {
    return degraded;
  }

  /**
   * Read the persisted config once.
   *
   * The browser copy is adopted first, synchronously, so the page has something
   * to draw. A server read that then succeeds replaces it; a server read that
   * FAILS keeps the browser copy, sets `degraded` (the page says it is on the
   * local copy rather than pretending it is in sync) and drops the memoized
   * promise — otherwise the failure would be cached for the life of the tab and
   * a retry could never read the server again.
   */
  function load() {
    if (loading) return loading;

    var local = readLocal();
    if (local) adopt(local);

    if (!hasCsLib()) {
      mode = "browser";
      degraded = false;
      return Promise.resolve(get());
    }

    loading = Promise.resolve()
      .then(function () {
        return window.csLib.getConfiguration(S.CONFIG_KEY, S.makeDefaultConfig());
      })
      .then(function (stored) {
        mode = "server";
        degraded = false;
        var server = S.sanitizeConfig(stored);

        if (server.domains.length === 0 && current.domains.length > 0) {
          // Browser copy predates csLib; push it up instead of discarding it.
          return window.csLib
            .setConfiguration(S.CONFIG_KEY, clone(current))
            .then(function () {
              return get();
            });
        }

        adopt(server);
        notify();
        return get();
      })
      .catch(function (err) {
        console.error("ExternalLinkGroups: could not read plugin config", err);
        // Keep the browser copy on screen, but say so. `loading = null` makes
        // the next load() a real retry: a memoized rejected-or-fallback promise
        // would make "Retry" a no-op.
        loading = null;
        mode = "browser";
        degraded = true;
        return get();
      });

    return loading;
  }

  /**
   * Persist the whole config object. `csLib.setConfiguration` replaces the
   * plugin's entire config map, so the argument is always the full object —
   * never a partial patch.
   *
   * One snapshot per call: the write, the adopt on success and the browser
   * mirror are that value. Nothing in memory or in localStorage moves until the
   * server (or the browser-only path) accepts it — the old code adopted first,
   * so a refused write left memory ahead of the server and `get()` returned
   * values that had never been saved.
   */
  function save(config) {
    var snapshot = S.sanitizeConfig(config);

    if (!hasCsLib()) {
      mode = "browser";
      degraded = false;
      adopt(snapshot);
      notify();
      return Promise.resolve({ ok: true, mode: mode });
    }

    return Promise.resolve()
      .then(function () {
        return window.csLib.setConfiguration(S.CONFIG_KEY, clone(snapshot));
      })
      .then(function () {
        mode = "server";
        degraded = false;
        adopt(snapshot);
        notify();
        return { ok: true, mode: mode };
      })
      .catch(function (err) {
        console.error("ExternalLinkGroups: could not save plugin config", err);
        // Memory and the browser mirror keep the last confirmed config, and the
        // mode does not flip to "browser": csLib is still there, its write was
        // refused. `degraded` is left alone — it speaks about the READ path
        // (whether the browser copy is on screen because the server copy could
        // not be read), and the page already reports a refused write in its
        // own save bar with a Retry. The draft stays dirty.
        return { ok: false, mode: mode, error: err };
      });
  }

  function reset() {
    return save(S.makeDefaultConfig());
  }

  function subscribe(fn) {
    if (typeof fn !== "function") return function () {};
    listeners.push(fn);
    return function () {
      var index = listeners.indexOf(fn);
      if (index !== -1) listeners.splice(index, 1);
    };
  }

  // Prime synchronously so the first render already sees the browser copy.
  var primed = readLocal();
  if (primed) current = S.sanitizeConfig(primed);

  window.ExternalLinkGroupsStore = {
    get: get,
    load: load,
    save: save,
    reset: reset,
    subscribe: subscribe,
    storageMode: storageMode,
    degraded: isDegraded,
    hasCsLib: hasCsLib,
  };
})();
