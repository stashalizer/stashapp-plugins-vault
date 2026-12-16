/**
 * AudioSupportStorage — optional Suite Data storage with csLib fallback.
 *
 * Three logical records are used:
 *   config  — overlay/settings preferences
 *   queue   — play queue
 *   activity— small buffer of playback positions (optional)
 *
 * Suite Data is optional and must stay undeclared as a dependency: presence is
 * confirmed with a `plugins` query before the first runPluginOperation call,
 * because Stash panics when the mutation is sent an id that is not loaded.
 *
 * Failures are split by whether they mean "Suite Data is not usable here" or
 * "this request failed":
 *   - a successful plugins query saying SuiteData is absent/disabled, or an
 *     explicit ping answer, is cached in suiteAvailable;
 *   - a network/GraphQL error while checking or pinging is returned as false
 *     to callers but is NOT cached, so the next operation retries;
 *   - once Suite Data is confirmed available, read/write failures throw
 *     instead of flipping to the csLib mirror. Falling back to the old mirror
 *     would keep serving a stale copy and later writes would only update the
 *     mirror, leaving the newer Suite Data value stranded.
 */
(function () {
  "use strict";

  var PLUGIN_ID = "AudioSupport";
  var SUITE_ID = "SuiteData";
  var CONFIG_KEY = "AudioSupport";
  var suiteAvailable = null;
  var revisions = {};

  // Resolve csLib at call time rather than at IIFE evaluation: this script can
  // load before the library is attached, and reading window.csLib later also
  // keeps the fallback working if it appears after the first pass.
  function csLibApi() {
    var lib = window.csLib;
    if (!lib) throw new Error("CommunityScriptsUILibrary is not installed");
    return lib;
  }

  function graphql(query, variables) {
    return fetch("/graphql", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ query: query, variables: variables || {} }),
    }).then(function (response) {
      if (!response.ok) throw new Error("GraphQL HTTP " + response.status);
      return response.json();
    }).then(function (payload) {
      if (payload.errors && payload.errors.length) {
        throw new Error(payload.errors.map(function (e) { return e.message; }).join("; "));
      }
      return payload.data;
    });
  }

  function suiteOp(args) {
    return graphql(
      'mutation ($args: Map) { runPluginOperation(plugin_id: "' + SUITE_ID + '", args: $args) }',
      { args: args }
    ).then(function (data) {
      if (!data || typeof data.runPluginOperation !== "object" || data.runPluginOperation === null) {
        throw new Error("Suite Data did not answer");
      }
      return data.runPluginOperation;
    });
  }

  // Stash's runPluginOperation panics on an unknown plugin id, so confirm the
  // plugin is installed and enabled before sending the first operation. The ID
  // comparison is exact on purpose: Stash matches plugin IDs case-sensitively.
  // Only a successful plugins query answers here; query errors propagate so
  // ping() does not cache a transient failure as "not installed".
  async function suiteInstalled() {
    var data = await graphql("query { plugins { id enabled } }");
    var list = (data && data.plugins) || [];
    for (var i = 0; i < list.length; i++) {
      if (list[i] && list[i].id === SUITE_ID) return list[i].enabled !== false;
    }
    return false;
  }

  async function ping() {
    if (suiteAvailable !== null) return suiteAvailable;
    var installed;
    try {
      installed = await suiteInstalled();
    } catch (err) {
      // Transient: answer false to this caller but keep suiteAvailable null so
      // the next operation can try again.
      console.error("AudioSupportStorage: Suite Data presence check failed", err);
      return false;
    }
    if (!installed) {
      suiteAvailable = false;
      return false;
    }
    try {
      var result = await suiteOp({ mode: "ping" });
      if (result && typeof result.ok === "boolean") {
        suiteAvailable = result.ok;
        return suiteAvailable;
      }
      console.error("AudioSupportStorage: Suite Data ping returned no boolean ok");
      return false;
    } catch (err) {
      console.error("AudioSupportStorage: Suite Data ping failed", err);
      return false;
    }
  }

  async function readKey(key) {
    var result = await suiteOp({ mode: "get", plugin: PLUGIN_ID, keys: [key] });
    if (result && result.items && result.items[key]) return result.items[key];
    return null;
  }

  async function putKey(key, value, base, by) {
    var items = {};
    items[key] = { value: value, base: base };
    var result = await suiteOp({
      mode: "put",
      plugin: PLUGIN_ID,
      by: by || "Audio Support",
      items: items,
    });
    if (result && result.ok) return { ok: true, rev: result.revs && result.revs[key] };
    if (result && result.ok === false) {
      var conflict = result.conflict && result.conflict[key];
      return { ok: false, rev: conflict ? conflict.rev : null, value: conflict ? conflict.value : null };
    }
    throw new Error("Unexpected Suite Data put response");
  }

  async function loadConfig() {
    if (await ping()) {
      // Read failures propagate: falling back to the csLib mirror here would
      // keep running on a stale copy while Suite Data holds the newer value.
      var record = await readKey("config");
      if (record) {
        revisions.config = record.rev;
        return record.value || {};
      }
      var legacy = (await csLibApi().getConfiguration(CONFIG_KEY)) || {};
      if (Object.keys(legacy).length > 0) {
        // Migration is best-effort: a failure/conflict leaves the legacy copy
        // in use and must not fail the read.
        try {
          var migrated = await putKey("config", legacy, 0, "Audio Support migration");
          if (migrated.ok) revisions.config = migrated.rev;
        } catch (err) {
          console.warn("AudioSupportStorage: config migration write failed", err);
        }
      }
      return legacy;
    }
    return (await csLibApi().getConfiguration(CONFIG_KEY)) || {};
  }

  async function saveConfig(value, mergeLatest, by) {
    if (await ping()) {
      var base = typeof revisions.config === "number" ? revisions.config : 0;
      var next = value;
      for (var attempt = 0; attempt < 3; attempt++) {
        var result = await putKey("config", next, base, by);
        if (result.ok) {
          revisions.config = result.rev;
          try {
            await csLibApi().setConfiguration(CONFIG_KEY, next);
          } catch (e) {
            console.warn("AudioSupportStorage: config mirror write failed", e);
          }
          return true;
        }
        base = result.rev;
        next = typeof mergeLatest === "function" ? mergeLatest(result.value) : next;
      }
      // No outer catch: conflict exhaustion throws to the caller and never
      // falls back to writing the csLib mirror.
      throw new Error("Suite Data revision conflict after retries");
    }
    await csLibApi().setConfiguration(CONFIG_KEY, value);
    return true;
  }

  async function loadKey(key, csKey) {
    if (await ping()) {
      // Read failures propagate (no suiteAvailable=false, no stale csLib
      // mirror); a missing key is simply null because Suite Data is
      // authoritative. The csLib fallback only exists when ping() is false.
      var record = await readKey(key);
      if (record) return record.value;
      return null;
    }
    if (csKey) {
      var legacy = await csLibApi().getConfiguration(csKey);
      if (legacy !== undefined && legacy !== null) return legacy;
    }
    return null;
  }

  async function saveKey(key, value, csKey, by, mergeLatest) {
    if (await ping()) {
      try {
        var record = await readKey(key);
        var base = record ? record.rev : 0;
        var next = value;
        for (var attempt = 0; attempt < 3; attempt++) {
          var result = await putKey(key, next, base, by);
          if (result.ok) {
            if (csKey) {
              // Mirror after a committed Suite Data write. Failure here is
              // only a warning: the authoritative write already succeeded.
              try {
                await csLibApi().setConfiguration(csKey, next);
              } catch (e) {
                console.warn("AudioSupportStorage: key mirror write failed", key, e);
              }
            }
            return true;
          }
          base = result.rev;
          next = typeof mergeLatest === "function" ? mergeLatest(result.value) : next;
        }
        throw new Error("Suite Data revision conflict after retries");
      } catch (err) {
        // Read failure, put failure or conflict exhaustion: log and rethrow.
        // Writing csLib here would save the unmerged initial value over a
        // newer mirror, and flipping suiteAvailable would hide the outage.
        console.error("AudioSupportStorage: key write failed", key, err);
        throw err;
      }
    }
    if (csKey) {
      await csLibApi().setConfiguration(csKey, value);
      return true;
    }
    throw new Error("No storage available for key " + key);
  }

  window.AudioSupportStorage = {
    loadConfig: loadConfig,
    saveConfig: saveConfig,
    loadKey: loadKey,
    saveKey: saveKey,
    isSuiteDataAvailable: ping,
  };
})();
