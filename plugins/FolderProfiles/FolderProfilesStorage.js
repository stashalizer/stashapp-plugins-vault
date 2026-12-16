/**
 * Folder Profiles — persistence for the rules.
 *
 * The rules live in Stash's plugin configuration (`configurePlugin`), not in
 * localStorage and not in Suite Data, because **the scan hook has to read
 * them**. The hook is a Goja `exec` script: it has no `window`, no filesystem
 * and no access to any browser storage, so `configuration { plugins }` is the
 * only place it can look. Whatever the settings page writes, the hook must be
 * able to see on the next scan.
 *
 * That is why CommunityScriptsUILibrary is a declared dependency here, unlike
 * ExternalLinkGroups where it is optional: csLib is the sanctioned way for a
 * plugin page to call `configurePlugin` with the session's credentials, and
 * without it the page could edit a copy of the rules that the hook never reads.
 * The manifest says `ui.requires`, so a user without csLib is told so by Stash
 * instead of getting a settings page that quietly does nothing.
 *
 * No localStorage mirror on purpose: a browser copy that the hook cannot see
 * would be a convincing lie. `get()` returns the defaults until `load()`
 * resolves, and the page shows a loading state for that moment.
 *
 * License: AGPL-3.0
 */
(function () {
  "use strict";

  var S = window.FolderProfilesShared;
  if (!S) {
    console.error("Folder Profiles: shared module missing; the settings page cannot load.");
    return;
  }

  var current = S.makeDefaultConfig();
  var listeners = [];
  var loading = null;
  var mode = "browser"; // "browser" | "server"
  // True from a failed read until a read or a write succeeds. `save()` refuses
  // to write while it is set: a page that could not read the stored rules must
  // not replace them with the defaults it fell back to.
  var readFailed = false;

  function hasCsLib() {
    return !!(
      window.csLib &&
      typeof window.csLib.getConfiguration === "function" &&
      typeof window.csLib.setConfiguration === "function"
    );
  }

  /** Rebuilt by hand, so a field missing here is missing from every save. */
  function clone(config) {
    var source = config || S.makeDefaultConfig();
    var detect = source.detect || S.makeDefaultConfig().detect;
    return {
      version: S.CONFIG_VERSION,
      enabled: !!source.enabled,
      overwriteStudio: !!source.overwriteStudio,
      overwritePerformers: !!source.overwritePerformers,
      detect: {
        performers: !!detect.performers,
        studios: !!detect.studios,
        filename: !!detect.filename,
      },
      rules: (source.rules || []).map(function (rule) {
        return {
          id: rule.id,
          name: rule.name,
          enabled: !!rule.enabled,
          paths: (rule.paths || []).slice(),
          tags: (rule.tags || []).slice(),
          performers: (rule.performers || []).slice(),
          studio: rule.studio,
        };
      }),
    };
  }

  function notify() {
    var snapshot = clone(current);
    listeners.slice().forEach(function (fn) {
      try {
        fn(snapshot);
      } catch (err) {
        console.error("Folder Profiles: config listener threw", err);
      }
    });
  }

  function adopt(config) {
    current = S.sanitizeConfig(config);
    return current;
  }

  function get() {
    return clone(current);
  }

  function storageMode() {
    return mode;
  }

  /**
   * Read once. Safe to call from every surface: a successful promise is
   * memoized, but a failure is not — it clears `loading` and rejects, so the
   * caller sees the error and a Retry really reads again. Returning the
   * defaults here would make "read failed" indistinguishable from "no rules
   * yet", and a subsequent Save would overwrite the server's rules (FP-2).
   */
  function load() {
    if (loading) return loading;

    if (!hasCsLib()) {
      mode = "browser";
      readFailed = true;
      return Promise.reject(new Error("CommunityScriptsUILibrary is not installed"));
    }

    loading = Promise.resolve()
      .then(function () {
        return window.csLib.getConfiguration(S.CONFIG_KEY, S.makeDefaultConfig());
      })
      .then(function (stored) {
        mode = "server";
        adopt(stored);
        notify();
        readFailed = false;
        return get();
      })
      .catch(function (err) {
        console.error("Folder Profiles: could not read the plugin config", err);
        mode = "browser";
        loading = null;
        readFailed = true;
        throw err;
      });

    return loading;
  }

  /**
   * Persist the whole config. `csLib.setConfiguration` replaces the plugin's
   * entire config map, so the argument is always the complete object — never a
   * partial patch, and never a shallow copy of a draft that still holds React
   * state.
   */
  function save(config) {
    if (!hasCsLib()) {
      mode = "browser";
      return Promise.resolve({ ok: false, mode: mode, error: new Error("CommunityScriptsUILibrary is not installed") });
    }

    // A failed read has to be recovered from before anything is written: the
    // snapshot below would otherwise be built from defaults and replace the
    // server's rules. Saving without ever calling load() still works.
    if (readFailed) {
      return Promise.resolve({
        ok: false,
        mode: mode,
        error: new Error("The plugin configuration could not be read; reload before saving."),
      });
    }

    // One snapshot per call: the write, the adopt on success and the clone sent
    // to Stash are all this value. A failed write therefore changes nothing in
    // memory, and a concurrent save can never observe a half-updated state.
    var snapshot = S.sanitizeConfig(config);

    return Promise.resolve()
      .then(function () {
        return window.csLib.setConfiguration(S.CONFIG_KEY, clone(snapshot));
      })
      .then(function () {
        mode = "server";
        // Only a successful write becomes the in-memory baseline. The hook
        // reads the config on its next scan, so the write is what matters.
        adopt(snapshot);
        notify();
        readFailed = false;
        loading = Promise.resolve(get());
        return { ok: true, mode: mode };
      })
      .catch(function (err) {
        console.error("Folder Profiles: could not save the plugin config", err);
        // `current`/`loading` stay on the last saved value; a save failure is
        // reported to the page, which keeps its dirty draft for a retry.
        return { ok: false, mode: mode, error: err };
      });
  }

  function subscribe(fn) {
    if (typeof fn !== "function") return function () {};
    listeners.push(fn);
    return function () {
      var index = listeners.indexOf(fn);
      if (index !== -1) listeners.splice(index, 1);
    };
  }

  window.FolderProfilesStorage = {
    get: get,
    load: load,
    save: save,
    subscribe: subscribe,
    storageMode: storageMode,
    hasCsLib: hasCsLib,
  };
})();
