/**
 * Folder Profiles — the rule model, the path matcher and the write plan.
 *
 * Three surfaces share this file: the settings page (rule editing and the
 * "test a path" box), and — by copy — the Goja hook. The hook cannot load it,
 * because Goja has no `window` and `exec` scripts are not injected the way `ui`
 * scripts are, so `FolderProfilesHook.js` carries its own `normalizePath`,
 * `matchRules` and `planFor`. `tests/folder-profiles.test.mjs` runs one table of
 * cases through both copies and asserts they agree, which is what keeps the
 * duplicate honest.
 *
 * The rule the whole plugin exists to obey: **a write only carries the fields it
 * changes.** Stash reads `tag_ids: null` as "clear the tags", not as "leave them
 * alone" (verified on v0.32.0), so a plugin that always sends the field wipes
 * whatever another `Scene.Create.Post` hook just wrote. Everything below is
 * therefore phrased as "does this actually differ from what is stored", and the
 * hook sends nothing at all when the answer is no.
 *
 * Paths are stored with forward slashes and matched case-insensitively. A rule
 * matches a *directory boundary*: `x:/!audio` covers `x:/!audio/bgm/a.mp3` and
 * not `x:/!audio2/a.mp3`, which a plain substring test would get wrong.
 *
 * License: AGPL-3.0
 */
(function () {
  "use strict";

  var CONFIG_KEY = "FolderProfiles";
  var CONFIG_VERSION = 3;
  var ROUTE = "/plugins/folderprofiles";

  /**
   * Config shape.
   *
   *   { version, enabled, overwriteStudio, overwritePerformers,
   *     detect: { performers, studios, filename },
   *     rules: [{ id, name, enabled, paths, tags, performers, studio }] }
   *
   * `detect` is the main feature: a folder named after a performer or a studio
   * is enough, so a library organised as `x:/<performer>/<work>/file.mp4` needs
   * no configuration at all. `rules` is the escape hatch for the folders that
   * are not named after anything in the library (`!joi`, `bgm`).
   *
   * Detection deliberately ignores **tags**. Folders are named after people and
   * studios; a folder called `69` or `New` is a tag by accident, and one wrong
   * tag on a whole folder is worse than one missing tag. Tags are only applied
   * where a rule names them on purpose.
   *
   * `tags` / `performers` in a rule hold *names*; they are resolved to ids at
   * write time so a renamed tag does not silently stop matching. `studio` is a
   * name too.
   */
  function makeDefaultConfig() {
    return {
      version: CONFIG_VERSION,
      enabled: true,
      overwriteStudio: false,
      overwritePerformers: false,
      // On by default: the plugin's whole point is that a folder named after a
      // performer should just work. `filename` stays off because a file name is
      // far more likely to carry a word that happens to be a name.
      detect: { performers: true, studios: true, filename: false },
      rules: [],
    };
  }

  // --- text -------------------------------------------------------------

  function text(value) {
    if (typeof value === "string") return value;
    if (value === undefined || value === null) return "";
    return String(value);
  }

  /** Comma- or newline-separated names → trimmed, de-duplicated, order kept. */
  function parseList(value) {
    var raw = Array.isArray(value) ? value : text(value).split(/[\n,]/);
    var out = [];
    var seen = {};
    for (var i = 0; i < raw.length; i += 1) {
      var item = text(raw[i]).trim();
      if (!item) continue;
      var key = item.toLowerCase();
      if (seen[key]) continue;
      seen[key] = true;
      out.push(item);
    }
    return out;
  }

  function formatList(items) {
    return (Array.isArray(items) ? items : []).join(", ");
  }

  /** The one canonical form used for comparison: `x:/!audio/bgm`. */
  function normalizePath(value) {
    var path = text(value).trim().replace(/\\/g, "/").replace(/\/{2,}/g, "/");
    while (path.length > 1 && path.charAt(path.length - 1) === "/") {
      path = path.slice(0, -1);
    }
    return path.toLowerCase();
  }

  /** The form that is stored and shown: same slashes, original case, no trailing one. */
  function sanitizePath(value) {
    var path = text(value).trim().replace(/\\/g, "/").replace(/\/{2,}/g, "/");
    while (path.length > 1 && path.charAt(path.length - 1) === "/") {
      path = path.slice(0, -1);
    }
    // Keep a drive root readable: `x:` alone reads like a typo, `x:/` does not.
    if (/^[a-zA-Z]:$/.test(path)) path += "/";
    return path;
  }

  function sanitizePathList(value) {
    var raw = Array.isArray(value) ? value : text(value).split(/[\n,]/);
    var out = [];
    var seen = {};
    for (var i = 0; i < raw.length; i += 1) {
      var path = sanitizePath(raw[i]);
      var key = normalizePath(path);
      if (!key || seen[key]) continue;
      seen[key] = true;
      out.push(path);
    }
    return out;
  }

  // --- config -----------------------------------------------------------

  function sanitizeRule(raw, index) {
    var rule = raw && typeof raw === "object" ? raw : {};
    return {
      // Ids only have to be stable while a page is open (they are React keys),
      // so a missing one is derived from the position instead of a random value
      // — that keeps `sanitizeConfig` deterministic and testable.
      id: text(rule.id).trim() || "rule-" + (index + 1),
      name: text(rule.name).trim(),
      enabled: rule.enabled === undefined ? true : !!rule.enabled,
      paths: sanitizePathList(rule.paths),
      tags: parseList(rule.tags),
      performers: parseList(rule.performers),
      studio: text(rule.studio).trim(),
    };
  }

  function sanitizeConfig(raw) {
    var source = raw && typeof raw === "object" ? raw : {};
    var config = makeDefaultConfig();
    config.enabled = source.enabled === undefined ? true : !!source.enabled;
    config.overwriteStudio = !!source.overwriteStudio;
    config.overwritePerformers = !!source.overwritePerformers;

    // A v1 config has no `detect` key, and a v2 one still carries `tags`.
    // Defaulting to "on" is deliberate: that is the behaviour the plugin is
    // for, and the switches are one click away. `tags` is dropped rather than
    // migrated — detection no longer looks at tags at all.
    var detect = source.detect && typeof source.detect === "object" ? source.detect : {};
    config.detect = {
      performers: detect.performers === undefined ? true : !!detect.performers,
      studios: detect.studios === undefined ? true : !!detect.studios,
      filename: !!detect.filename,
    };

    config.rules = (Array.isArray(source.rules) ? source.rules : [])
      .map(sanitizeRule)
      // A rule without a path can never match; keeping it would only make the
      // settings page look like it is doing something.
      .filter(function (rule) {
        return rule.paths.length > 0;
      });
    return config;
  }

  // --- matching ---------------------------------------------------------

  function pathMatches(normalizedPath, normalizedRule) {
    if (!normalizedRule) return false;
    if (normalizedPath === normalizedRule) return true;
    var prefix =
      normalizedRule.charAt(normalizedRule.length - 1) === "/" ? normalizedRule : normalizedRule + "/";
    return normalizedPath.indexOf(prefix) === 0;
  }

  /**
   * Every enabled rule whose path covers `path`, deepest first. Order matters
   * twice: the studio is taken from the most specific rule, and the settings
   * page lists the winners in that order.
   */
  function matchRules(rules, path) {
    var normalizedPath = normalizePath(path);
    var hits = [];
    if (!normalizedPath || !Array.isArray(rules)) return hits;

    for (var i = 0; i < rules.length; i += 1) {
      var rule = rules[i];
      if (!rule || rule.enabled === false) continue;
      var paths = Array.isArray(rule.paths) ? rule.paths : [];
      for (var p = 0; p < paths.length; p += 1) {
        var normalizedRule = normalizePath(paths[p]);
        if (pathMatches(normalizedPath, normalizedRule)) {
          hits.push({ rule: rule, specificity: normalizedRule.length });
          break;
        }
      }
    }

    hits.sort(function (a, b) {
      return b.specificity - a.specificity;
    });
    return hits;
  }

  /**
   * What a path should carry: the union of every matching rule's tags and
   * performers, and the studio of the deepest matching rule that names one.
   */
  function planFor(rules, path) {
    var hits = matchRules(rules, path);
    var plan = { matched: [], tags: [], performers: [], studio: "" };

    for (var i = 0; i < hits.length; i += 1) {
      var rule = hits[i].rule;
      plan.matched.push(rule.id);
      plan.tags = parseList(plan.tags.concat(rule.tags || []));
      plan.performers = parseList(plan.performers.concat(rule.performers || []));
      if (!plan.studio && rule.studio) plan.studio = rule.studio;
    }

    return plan;
  }

  function hasWork(plan) {
    return !!plan && (plan.tags.length > 0 || plan.performers.length > 0 || !!plan.studio);
  }

  // --- detection: a folder named after something in the library ----------

  /**
   * The names a path offers for matching: every folder below the drive root,
   * deepest first, plus the file name without its extension when asked.
   *
   * Deepest first is not cosmetic — the studio is taken from the first match, so
   * `x:/<studio>/<performer>/file.mp4` picks the folder closest to the file,
   * which is the one the user was being more specific about.
   */
  function pathNames(path, includeFilename) {
    var normalized = text(path).replace(/\\/g, "/");
    var parts = normalized.split("/");
    var file = parts.length > 0 ? parts.pop() : "";
    var names = [];
    var seen = {};

    for (var i = parts.length - 1; i >= 0; i -= 1) {
      var folder = text(parts[i]).trim();
      if (!folder) continue;
      // A drive letter is not a name; neither is a relative-path artefact.
      if (/^[a-zA-Z]:$/.test(folder)) continue;
      if (folder === "." || folder === "..") continue;
      var key = folder.toLowerCase();
      if (seen[key]) continue;
      seen[key] = true;
      names.push(folder);
    }

    if (includeFilename) {
      var base = text(file).replace(/\.[^.]+$/, "").trim();
      if (base) {
        var baseKey = base.toLowerCase();
        if (!seen[baseKey]) {
          seen[baseKey] = true;
          names.unshift(base);
        }
      }
    }

    return names;
  }

  /**
   * `index` maps a lowercased library name to an id:
   *
   *   { performers: { "erena": "9" }, studios: { … } }
   *
   * Both callers build one — the hook from a batched lookup of just the names
   * this path offers, the settings page from a whole-library read — so this
   * function stays pure, takes no Stash API and can be tested on its own.
   *
   * Tags are not part of it on purpose: folders are named after people and
   * studios, and a folder that happens to be called `New` should not tag
   * everything under it.
   *
   * Everything a path matches is applied. The studio is the exception: an item
   * has one, so the deepest match wins rather than the union.
   */
  function detectFromPath(path, index, options) {
    var opts = options || {};
    var sources = index || {};
    var names = pathNames(path, !!opts.filename);
    var result = { names: names, performerIds: [], studioId: null };

    for (var i = 0; i < names.length; i += 1) {
      var key = names[i].toLowerCase();

      if (opts.performers !== false) {
        var performerId = lookupIndex(sources.performers, key);
        if (performerId !== null && result.performerIds.indexOf(performerId) === -1) {
          result.performerIds.push(performerId);
        }
      }

      if (opts.studios !== false && result.studioId === null) {
        result.studioId = lookupIndex(sources.studios, key);
      }
    }

    return result;
  }

  function lookupIndex(map, key) {
    if (!map || !Object.prototype.hasOwnProperty.call(map, key)) return null;
    var value = map[key];
    if (value === undefined || value === null || value === "") return null;
    return value;
  }

  function hasDetection(detect) {
    return !!detect && (!!detect.performers || !!detect.studios);
  }

  // --- the write plan ---------------------------------------------------

  function idKey(value) {
    return text(value).trim();
  }

  /** Stored ids followed by the ones that are new, plus what was actually added. */
  function unionIds(existing, add) {
    var ids = [];
    var seen = {};
    var current = Array.isArray(existing) ? existing : [];
    var extra = Array.isArray(add) ? add : [];
    var i;

    for (i = 0; i < current.length; i += 1) {
      var key = idKey(current[i]);
      if (!key || seen[key]) continue;
      seen[key] = true;
      ids.push(current[i]);
    }

    var added = [];
    for (i = 0; i < extra.length; i += 1) {
      var next = idKey(extra[i]);
      if (!next || seen[next]) continue;
      seen[next] = true;
      ids.push(extra[i]);
      added.push(extra[i]);
    }

    return { ids: ids, added: added };
  }

  function sameIds(a, b) {
    var left = (Array.isArray(a) ? a : []).map(idKey).sort();
    var right = (Array.isArray(b) ? b : []).map(idKey).sort();
    if (left.length !== right.length) return false;
    for (var i = 0; i < left.length; i += 1) {
      if (left[i] !== right[i]) return false;
    }
    return true;
  }

  /**
   * `stored` and `wanted` are `{ tagIds, performerIds, studioId }`. The result is
   * an update-input fragment holding **only the keys that change** — an absent
   * key is the only way to tell Stash "leave this alone".
   */
  function planWrite(stored, wanted, options) {
    var source = stored || {};
    var target = wanted || {};
    var opts = options || {};
    var patch = {};

    var tagIds = unionIds(source.tagIds, target.tagIds);
    if (tagIds.added.length > 0) patch.tag_ids = tagIds.ids;

    var performerIds = Array.isArray(target.performerIds) ? target.performerIds : [];
    if (opts.overwritePerformers) {
      // Replacing is only worth a write when the lists really differ: an empty
      // profile must not clear a human's performers.
      if (performerIds.length > 0 && !sameIds(source.performerIds, performerIds)) {
        patch.performer_ids = performerIds.slice();
      }
    } else {
      var mergedPerformers = unionIds(source.performerIds, performerIds);
      if (mergedPerformers.added.length > 0) patch.performer_ids = mergedPerformers.ids;
    }

    var studioId = idKey(target.studioId);
    if (studioId && studioId !== idKey(source.studioId)) {
      if (opts.overwriteStudio || !idKey(source.studioId)) patch.studio_id = studioId;
    }

    return patch;
  }

  function isEmptyPatch(patch) {
    return !patch || Object.keys(patch).length === 0;
  }

  // --- validation (settings page) ---------------------------------------

  function isAbsolutePath(path) {
    var value = text(path).trim();
    if (!value) return false;
    return /^[a-zA-Z]:[\\/]/.test(value) || value.indexOf("\\\\") === 0 || value.indexOf("/") === 0;
  }

  /**
   * One message per rule, keyed by rule id. The page shows them inline and
   * disables Save while any is set — a rule that cannot match is worse than no
   * rule, because it looks like the scan ignored the profile.
   */
  function validateConfig(config) {
    var errors = {};
    var rules = config && Array.isArray(config.rules) ? config.rules : [];

    for (var i = 0; i < rules.length; i += 1) {
      var rule = rules[i];
      var problem = "";

      if (rule.paths.length === 0) {
        problem = "Add at least one folder.";
      } else if (rule.paths.some(function (path) { return !isAbsolutePath(path); })) {
        problem = "A folder must be an absolute path, e.g. x:/!audio/bgm.";
      } else if (!rule.tags.length && !rule.performers.length && !rule.studio) {
        problem = "Add at least one tag, performer or studio.";
      }

      if (problem) errors[rule.id] = problem;
    }

    return errors;
  }

  window.FolderProfilesShared = {
    CONFIG_KEY: CONFIG_KEY,
    CONFIG_VERSION: CONFIG_VERSION,
    ROUTE: ROUTE,
    makeDefaultConfig: makeDefaultConfig,
    sanitizeConfig: sanitizeConfig,
    sanitizeRule: sanitizeRule,
    sanitizePath: sanitizePath,
    sanitizePathList: sanitizePathList,
    normalizePath: normalizePath,
    parseList: parseList,
    formatList: formatList,
    matchRules: matchRules,
    planFor: planFor,
    hasWork: hasWork,
    pathNames: pathNames,
    detectFromPath: detectFromPath,
    hasDetection: hasDetection,
    planWrite: planWrite,
    isEmptyPatch: isEmptyPatch,
    sameIds: sameIds,
    unionIds: unionIds,
    isAbsolutePath: isAbsolutePath,
    validateConfig: validateConfig,
  };
})();
