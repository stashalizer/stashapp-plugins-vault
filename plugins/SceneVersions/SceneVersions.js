/**
 * SceneVersions — Related Scenes tab for the Stash scene page.
 *
 * Architecture:
 * - Adds a "Related Scenes" tab to the scene page via PluginApi.patch.before
 *   on "ScenePage.Tabs" and "ScenePage.TabContent".
 * - Stores bidirectional links in scene custom_fields under the key
 *   "RelatedScenes" (a JSON-serialised array of scene ID strings). Stash's
 *   custom_fields store only supports scalar values, so the id list is
 *   JSON.stringify'd before writing and JSON.parse'd on read.
 * - ALWAYS uses custom_fields.partial for writes to avoid clobbering other
 *   custom fields.
 * - Self-links are prevented: the scene picker excludes the current scene,
 *   and syncBidirectional filters it out before computing diffs.
 * - No csLib dependency — pure PluginApi (React + Apollo).
 * - Patch surface constraint: SceneDetailPanel/SceneEditPanel are NOT
 *   patchable, so we inject a dedicated tab instead.
 */
(function () {
  "use strict";

  if (!window.PluginApi) {
    console.error("SceneVersions: PluginApi not available");
    return;
  }

  var PluginApi = window.PluginApi;
  var React = PluginApi.React;
  var GQL = PluginApi.GQL;
  var libraries = PluginApi.libraries;
  var components = PluginApi.components;
  var hooks = PluginApi.hooks;
  var gql = libraries.Apollo && libraries.Apollo.gql;
  // The Apollo Client instance is NOT libraries.Apollo (that's the
  // @apollo/client namespace: gql, useQuery, etc.). The live client is
  // exposed via StashService.getClient(). Use it for query/mutate calls.
  var apolloClient = PluginApi.utils.StashService.getClient();
  var h = React.createElement;
  var useState = React.useState;
  var useEffect = React.useEffect;
  var useRef = React.useRef;
  var useCallback = React.useCallback;
  var useMemo = React.useMemo;
  var Tab = libraries.Bootstrap.Tab;
  var Nav = libraries.Bootstrap.Nav;
  var Button = libraries.Bootstrap.Button;
  var Badge = libraries.Bootstrap.Badge;
  var Alert = libraries.Bootstrap.Alert;
  var Spinner = libraries.Bootstrap.Spinner;
  var Link = libraries.ReactRouterDOM.Link;
  // The settings page's collapse buttons are plain FontAwesome chevrons; the
  // icon set is exposed through libraries, not through components.
  var FontAwesomeIcon =
    libraries.ReactFontAwesome && libraries.ReactFontAwesome.FontAwesomeIcon;
  var faChevronDown = libraries.FontAwesomeSolid && libraries.FontAwesomeSolid.faChevronDown;
  var faChevronUp = libraries.FontAwesomeSolid && libraries.FontAwesomeSolid.faChevronUp;

  var RELATED_KEY = "RelatedScenes";
  var TAB_KEY = "scene-versions-panel";
  var PLUGIN_ID = "SceneVersions";
  // Name of the saved filter this plugin registers for library-wide browsing.
  var VERSION_FILTER_NAME = "Scene Versions: has alternate cut";

  // ── Data layer ──────────────────────────────────────────────────────
  //
  // Stash's custom_fields store only supports scalar values (string, int,
  // float, bool). Arrays and objects are rejected by the backend with
  // "unsupported custom field value type: []interface {}" (see
  // pkg/sqlite/custom_fields.go:getSQLValueFromCustomFieldInput). We
  // therefore serialise the RelatedScenes id list to a JSON string before
  // writing, and parse it back on read. This keeps the bidirectional-link
  // logic working while staying within the scalar-only constraint.

  function encodeIds(ids) {
    return JSON.stringify(ids);
  }

  function decodeIds(raw) {
    // Current format: a JSON string.
    if (typeof raw === "string") {
      try {
        var parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) return parsed.map(String);
      } catch (e) {
        // fall through to legacy handling
      }
    }
    // Legacy format: a bare array (only possible if written by an older
    // plugin version before the backend rejected arrays — in practice
    // never persisted, but tolerate it if present in cache).
    if (Array.isArray(raw)) return raw.map(String);
    return [];
  }

  async function readRelatedIds(sceneId) {
    var data = await apolloClient.query({
      query: GQL.FindSceneDocument,
      variables: { id: sceneId },
      fetchPolicy: "no-cache",
    });
    var raw = data.data.findScene?.custom_fields?.[RELATED_KEY];
    return decodeIds(raw);
  }

  // The same slim selection FolderScenesDocument fetches: everything the cards,
  // the folder path and the comparison table read, nothing else.
  var RelatedScenesDocument = gql`
    query SceneVersionsRelatedScenes($ids: [ID!]!, $perPage: Int!) {
      findScenes(ids: $ids, filter: { per_page: $perPage }) {
        scenes {
          id
          title
          date
          paths {
            screenshot
          }
          studio {
            name
          }
          files {
            path
            duration
            width
            height
            video_codec
            bit_rate
          }
        }
      }
    }
  `;
  // One request per chunk of ids instead of one per id: a scene with ten
  // versions used to cost 1 + 10 round trips on open and another 10 on Discard.
  var RELATED_SCENES_CHUNK = 100;

  async function loadScenesByIds(ids) {
    if (!ids || ids.length === 0) return [];
    var byId = {};
    for (var start = 0; start < ids.length; start += RELATED_SCENES_CHUNK) {
      var chunk = ids.slice(start, start + RELATED_SCENES_CHUNK);
      try {
        var res = await apolloClient.query({
          query: RelatedScenesDocument,
          variables: { ids: chunk.map(String), perPage: chunk.length },
          fetchPolicy: "no-cache",
        });
        var scenes =
          (res && res.data && res.data.findScenes && res.data.findScenes.scenes) || [];
        for (var i = 0; i < scenes.length; i++) {
          var scene = scenes[i];
          if (!scene || scene.id === undefined || scene.id === null) continue;
          byId[String(scene.id)] = scene;
        }
      } catch (err) {
        // The same degradation the per-id catch gave: a failed read loses that
        // chunk of scenes, it does not fail the tab (the load error state is
        // for a failed RelatedScenes read, not for a missing peer).
        console.warn("SceneVersions: could not load related scenes", err);
      }
    }
    // The caller renders them in the saved order, so map the answer back onto
    // the ids that were asked for; an id the server did not return is skipped.
    var out = [];
    for (var k = 0; k < ids.length; k++) {
      var found = byId[String(ids[k])];
      if (found) out.push(found);
    }
    return out;
  }

  async function writeRelatedIds(sceneId, ids) {
    await apolloClient.mutate({
      mutation: GQL.SceneUpdateDocument,
      variables: {
        input: {
          id: sceneId,
          custom_fields: {
            partial: {
              [RELATED_KEY]: encodeIds(ids),
            },
          },
        },
      },
    });
  }

  // ── Cleanup protection ──────────────────────────────────────────────
  // There is no ecosystem-wide ignore tag. These are the documented defaults
  // for the two cleaners with the clearest tag contracts. The labels are
  // intentionally exact, including the upstream "Addtional" spelling.
  var PROTECTION_TAG_NAMES = [
    "Ignore:Smart Resolve",
    "Addtional Files Deleter: Scenes/Images: Ignore",
  ];
  var protectionTagSetup = null;
  var protectionTagReported = false;

  // { id, created } — `created` is what lets a save tell the user that a tag it
  // did not have before now exists in the library.
  async function findOrCreateTag(name) {
    var found = await apolloClient.query({
      query: gql`
        query SceneVersionsFindTag($name: String!) {
          findTags(
            tag_filter: { name: { value: $name, modifier: EQUALS } }
            filter: { per_page: 1 }
          ) {
            tags { id name }
          }
        }
      `,
      variables: { name: name },
      fetchPolicy: "no-cache",
    });
    var existing = found && found.data && found.data.findTags && found.data.findTags.tags;
    if (existing && existing.length > 0) return { id: existing[0].id, created: false };
    var created = await apolloClient.mutate({
      mutation: gql`
        mutation SceneVersionsCreateTag($name: String!) {
          tagCreate(input: { name: $name }) { id name }
        }
      `,
      variables: { name: name },
    });
    return { id: created.data.tagCreate.id, created: true };
  }

  /**
   * Find or create the two protection tags and report what happened.
   *
   * Returns { ids, created, failed }: `ids` to tag the scenes with, `created`
   * the names this call added to the tag library, `failed` the names that could
   * not be created (logged — the caller turns them into a toast). The ids are
   * cached; `created` / `failed` are one-shot, because creating tags in the
   * library is a side effect the user should hear about once, not on every
   * save. A total failure clears the cache so the next save retries.
   */
  async function getProtectionTagStatus() {
    if (!protectionTagSetup) {
      protectionTagSetup = Promise.all(
        PROTECTION_TAG_NAMES.map(function (name) {
          return findOrCreateTag(name).then(
            function (result) {
              return { name: name, id: result.id, created: result.created };
            },
            function (err) {
              console.warn("SceneVersions: could not create protection tag \u201c" + name + "\u201d", err);
              return { name: name, id: null, failed: true };
            }
          );
        })
      ).then(function (results) {
        var anyOk = results.some(function (r) {
          return r.id !== null;
        });
        if (!anyOk) protectionTagSetup = null;
        return results;
      });
    }
    var results = await protectionTagSetup;
    var report = { ids: [], created: [], failed: [] };
    results.forEach(function (r) {
      if (r.id === null) report.failed.push(r.name);
      else {
        report.ids.push(r.id);
        if (r.created) report.created.push(r.name);
      }
    });
    if (protectionTagReported) {
      report.created = [];
      report.failed = [];
    } else if (report.created.length > 0 || report.failed.length > 0) {
      protectionTagReported = true;
    }
    return report;
  }

  async function applyProtectionTags(sceneId, tagIds) {
    try {
      if (!tagIds) tagIds = (await getProtectionTagStatus()).ids;
      if (!tagIds || tagIds.length === 0) return;
      var result = await apolloClient.query({
        query: gql`
          query SceneVersionsSceneTags($id: ID!) {
            findScene(id: $id) { id tags { id } }
          }
        `,
        variables: { id: String(sceneId) },
        fetchPolicy: "no-cache",
      });
      var scene = result && result.data && result.data.findScene;
      if (!scene) return;
      var existing = (scene.tags || []).map(function (t) { return String(t.id); });
      var merged = existing.slice();
      for (var i = 0; i < tagIds.length; i++) {
        var id = String(tagIds[i]);
        if (merged.indexOf(id) === -1) merged.push(id);
      }
      if (merged.length === existing.length) return;
      await apolloClient.mutate({
        mutation: GQL.SceneUpdateDocument,
        variables: { input: { id: String(sceneId), tag_ids: merged } },
      });
    } catch (err) {
      console.warn("SceneVersions: could not apply protection tags to " + sceneId, err);
    }
  }

  async function syncBidirectional(currentSceneId, newIds, originalIds) {
    // Filter out self-link from both sets
    var filteredNew = excludeSelf(newIds, currentSceneId);
    var filteredOrig = excludeSelf(originalIds, currentSceneId);

    var newSet = new Set(filteredNew);
    var origSet = new Set(filteredOrig);

    var added = filteredNew.filter(function (id) {
      return !origSet.has(id);
    });
    var removed = filteredOrig.filter(function (id) {
      return !newSet.has(id);
    });

    // Best-effort peer writes — one failure must not block the others
    // or the current scene's write.
    var peerTasks = [];
    for (var i = 0; i < added.length; i++) {
      peerTasks.push(addBackLink(added[i], currentSceneId));
    }
    for (var j = 0; j < removed.length; j++) {
      peerTasks.push(removeBackLink(removed[j], currentSceneId));
    }
    // Counted, not discarded: the peer writes are best-effort, but "best
    // effort" that nobody hears about reads as "everything worked".
    var peerResults = await Promise.allSettled(peerTasks);
    var failedPeers = 0;
    for (var p = 0; p < peerResults.length; p++) {
      if (peerResults[p].status === "rejected" || peerResults[p].value === false) failedPeers += 1;
    }

    // Always write the current scene last, regardless of peer failures.
    await writeRelatedIds(currentSceneId, filteredNew);

    var protection = { created: [], failed: [] };
    if (filteredNew.length > 0) {
      // The tag setup is read once here so its one-shot report reaches the
      // caller; the per-scene call then only writes tag_ids.
      var status = await getProtectionTagStatus();
      protection.created = status.created;
      protection.failed = status.failed;
      if (status.ids.length > 0) {
        var protectTasks = [applyProtectionTags(currentSceneId, status.ids)];
        for (var k = 0; k < added.length; k++) {
          protectTasks.push(applyProtectionTags(added[k], status.ids));
        }
        await Promise.allSettled(protectTasks);
      }
    }

    // What the save actually did, for the toast: which protection tags it had
    // to create, which it could not, and how many peers did not take the
    // back-link. The current scene's own write already succeeded either way.
    return { createdTags: protection.created, failedTags: protection.failed, failedPeers: failedPeers };
  }

  // true = the peer now points back (or already did), false = the write
  // failed. The boolean is what lets syncBidirectional count failures.
  async function addBackLink(peerId, currentSceneId) {
    try {
      var existing = await readRelatedIds(peerId);
      if (existing.indexOf(currentSceneId) === -1) {
        existing.push(currentSceneId);
        await writeRelatedIds(peerId, existing);
      }
      return true;
    } catch (err) {
      console.error("SceneVersions: failed to add back-link to " + peerId, err);
      return false;
    }
  }

  async function removeBackLink(peerId, currentSceneId) {
    try {
      var existing = await readRelatedIds(peerId);
      var filtered = existing.filter(function (eid) {
        return eid !== currentSceneId;
      });
      if (filtered.length !== existing.length) {
        await writeRelatedIds(peerId, filtered);
      }
      return true;
    } catch (err) {
      console.error("SceneVersions: failed to remove back-link from " + peerId, err);
      return false;
    }
  }

  // ── Helpers ─────────────────────────────────────────────────────────

  function excludeSelf(ids, sceneId) {
    return ids.filter(function (id) {
      return id !== sceneId;
    });
  }

  /**
   * Load related scene IDs and full scene objects for a given scene.
   * Calls the provided handlers at each stage so callers can wire in
   * their own state setters, cancellation checks, and side effects.
   */
  function loadRelatedScenes(sceneId, handlers) {
    return readRelatedIds(sceneId)
      .then(function (ids) {
        var filtered = excludeSelf(ids, sceneId);
        if (handlers.onIds) handlers.onIds(filtered);
        return loadScenesByIds(filtered);
      })
      .then(function (scenes) {
        if (handlers.onScenes) handlers.onScenes(scenes || []);
      })
      .catch(function (err) {
        if (handlers.onError) handlers.onError(err);
      });
  }

  function shallowEqual(a, b) {
    if (a === b) return true;
    if (!Array.isArray(a) || !Array.isArray(b)) return false;
    if (a.length !== b.length) return false;
    for (var i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  function sceneTitle(scene) {
    if (scene.title) return scene.title;
    if (scene.files && scene.files.length > 0) {
      var path = scene.files[0].path;
      var parts = path.replace(/\\/g, "/").split("/");
      return parts[parts.length - 1];
    }
    return "Untitled";
  }

  /**
   * Derive the folder path of the current scene's first file.
   *
   * The path is kept in its ORIGINAL separator form (no `\` -> `/`
   * normalisation) because the Stash backend builds the LIKE pattern
   * from `folders.path || <filepath.Separator> || files.basename` and
   * matches it against the raw value we send. On Windows the DB stores
   * backslashes, so normalising to `/ here would make the INCLUDES
   * criterion match nothing (the pre-0.3.0 suggestions list had this
   * exact bug — it was always empty on Windows). We only split on BOTH
   * separators to find the basename, then rejoin the folder parts
   * with the same separator the original path used.
   */
  function getFolderPath(scene) {
    if (!scene.files || scene.files.length === 0) return null;
    var path = scene.files[0].path;
    // Detect the dominant separator in the original path.
    var sep = path.indexOf("\\") !== -1 ? "\\" : "/";
    // Split on either separator so mixed paths still work, then
    // rejoin with the original separator.
    var parts = path.split(/[\\/]/);
    parts.pop(); // drop the filename
    return parts.join(sep) + sep;
  }

  /**
   * Build a duck-typed path criterion for SceneIDSelect's `extraCriteria`.
   *
   * SceneSelect spreads `extraCriteria` into `filter.criteria` and then
   * calls `makeFilter()`, which invokes each criterion's
   * `applyToCriterionInput(output)` to write `{ path: { value, modifier } }`
   * into the scene_filter. We only need that one method, so a minimal
   * duck-typed object is enough — no need to import the real
   * PathCriterion class (which isn't exposed on PluginApi anyway).
   *
   * Restricting the picker to the current scene's folder makes the
   * common "same performer/studio lives in one folder" workflow
   * discoverable without paging through every scene in the library.
   * Cross-folder links can still be added via the suggestions list or
   * by removing this criterion in a future toggle.
   */
  function makeFolderCriterion(folderPath) {
    return {
      criterionOption: { type: "path" },
      modifier: "INCLUDES",
      value: folderPath,
      applyToCriterionInput: function (output) {
        output.path = { value: folderPath, modifier: "INCLUDES" };
      },
    };
  }

  // ── Folder suggestions: bounded pages + filename ranking ────────────
  //
  // The folder criterion is a loose `INCLUDES` substring match (see
  // AGENTS.md), so a library where many scenes share one directory can
  // return hundreds of hits — and the old implementation rendered every
  // single one of them. Three changes keep the list small and relevant:
  //
  // 1. A dedicated slim document instead of `GQL.FindScenesDocument`.
  //    The generated document pulls a full scene (files with
  //    fingerprints, performers, tags, …), so fetching 200 of them cost
  //    far more than the handful of fields this list renders. The slim
  //    selection does include the file's media fields, because a
  //    suggestion added without saving is rendered by the comparison
  //    table too — it must not show dashes there. The document also
  //    returns `count`, which is what tells us whether another page
  //    exists.
  // 2. Client-side ranking by filename similarity to the current scene.
  //    The backend can only sort by path/date/etc. — it cannot sort by
  //    "looks like this filename" — and `INCLUDES` ORs the
  //    whitespace-separated terms of its value, so a name prefix cannot
  //    be used as a prefilter either. Ranking therefore runs over the
  //    loaded pool.
  // 3. The list renders a few rows at a time. "Show more" first reveals
  //    the rest of the loaded pool, and only fetches the next backend
  //    page once that pool is exhausted.

  var SUGGESTION_PAGE_SIZE = 200;
  var SUGGESTION_INITIAL_VISIBLE = 6;
  var SUGGESTION_VISIBLE_STEP = 6;
  // Same-directory hits outrank `INCLUDES` false positives from
  // subfolders whose path merely contains this folder string.
  var SUGGESTION_SAME_DIR_BONUS = 0.05;
  // Name-similar files sit next to each other in path order, so the
  // useful candidates are around the current scene's own position. If it
  // is not in the first page, scan a few more (serially, stopping as soon
  // as it shows up) before ranking — otherwise a folder whose scenes are
  // all in one directory would rank against an unrelated slice of itself.
  var SUGGESTION_MAX_SCAN_PAGES = 3;

  var FolderScenesDocument = gql`
    query SceneVersionsFolderScenes($folderPath: String!, $page: Int!, $perPage: Int!) {
      findScenes(
        scene_filter: { path: { value: $folderPath, modifier: INCLUDES } }
        filter: { page: $page, per_page: $perPage, sort: "path" }
      ) {
        count
        scenes {
          id
          title
          date
          paths {
            screenshot
          }
          studio {
            name
          }
          files {
            path
            duration
            width
            height
            video_codec
            bit_rate
          }
        }
      }
    }
  `;

  /** Basename of the scene's first file (no directory part). */
  function sceneFileName(scene) {
    var file = scene && scene.files && scene.files[0];
    if (!file || !file.path) return "";
    var parts = String(file.path).split(/[\\/]/);
    return parts[parts.length - 1] || "";
  }

  /**
   * Lowercase, drop the extension, collapse every run of separators and
   * punctuation to a single space. Kept Unicode-aware so CJK filenames
   * are not erased into an empty string (which would score everything
   * 0 and silently disable the ranking).
   */
  function normalizeFileName(name) {
    if (!name) return "";
    var stem = String(name).replace(/\.[^./\\]+$/, "");
    try {
      return stem.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    } catch (e) {
      return stem.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    }
  }

  function bigramSet(normalized) {
    var grams = new Set();
    for (var i = 0; i < normalized.length - 1; i++) {
      grams.add(normalized.substr(i, 2));
    }
    return grams;
  }

  /**
   * Filename similarity in [0, 1].
   *
   * Versions of one scene usually share a stem and differ in a suffix
   * ("… (1080p)" vs "… (4K)"), and their tokens mostly overlap, so the
   * score mixes token overlap (weight 0.5), shared prefix (0.35 — the
   * strongest signal for "same title, different cut") and character
   * bigrams (0.15, which still rewards partial word matches).
   */
  function similarityScore(target, candidate) {
    if (!target || !candidate) return 0;
    if (target === candidate) return 1;

    var targetTokens = target.split(" ").filter(Boolean);
    var candidateTokens = candidate.split(" ").filter(Boolean);
    var candidateSet = new Set(candidateTokens);
    var sharedTokens = 0;
    targetTokens.forEach(function (t) {
      if (candidateSet.has(t)) sharedTokens++;
    });
    var tokenTotal = targetTokens.length + candidateTokens.length;
    var tokenScore = tokenTotal > 0 ? (2 * sharedTokens) / tokenTotal : 0;

    var shortest = Math.min(target.length, candidate.length);
    var prefixLength = 0;
    while (
      prefixLength < shortest &&
      target.charAt(prefixLength) === candidate.charAt(prefixLength)
    ) {
      prefixLength++;
    }
    var prefixScore =
      prefixLength / Math.max(target.length, candidate.length);

    var targetGrams = bigramSet(target);
    var candidateGrams = bigramSet(candidate);
    var sharedGrams = 0;
    targetGrams.forEach(function (g) {
      if (candidateGrams.has(g)) sharedGrams++;
    });
    var gramTotal = targetGrams.size + candidateGrams.size;
    var gramScore = gramTotal > 0 ? (2 * sharedGrams) / gramTotal : 0;

    return 0.5 * tokenScore + 0.35 * prefixScore + 0.15 * gramScore;
  }

  /**
   * Fetch one page of the folder's scenes, sorted by path.
   *
   * `hasMore` comes from the server-side `count` when it is present and
   * falls back to "the page came back full" otherwise. A failed page is
   * reported as `{ failed: true, scenes: [] }` rather than thrown: the
   * suggestion list is a convenience, and losing it must never break
   * the tab.
   */
  async function fetchSuggestionPage(folderPath, page) {
    if (!folderPath) return { scenes: [], hasMore: false, total: 0 };
    try {
      var result = await apolloClient.query({
        query: FolderScenesDocument,
        variables: {
          folderPath: folderPath,
          page: page,
          perPage: SUGGESTION_PAGE_SIZE,
        },
        fetchPolicy: "no-cache",
      });
      var payload = result && result.data && result.data.findScenes;
      var scenes = (payload && payload.scenes) || [];
      var total = payload && typeof payload.count === "number" ? payload.count : null;
      return {
        scenes: scenes,
        total: total || 0,
        hasMore:
          total !== null
            ? page * SUGGESTION_PAGE_SIZE < total
            : scenes.length === SUGGESTION_PAGE_SIZE,
      };
    } catch (err) {
      console.error("SceneVersions: folder suggestion query failed", err);
      return { scenes: [], hasMore: false, total: 0, failed: true };
    }
  }

  /** Append a page to the pool, dropping ids already present. */
  function mergeScenePool(existing, incoming) {
    var seen = new Set(
      existing.map(function (s) {
        return String(s.id);
      })
    );
    var merged = existing.slice();
    (incoming || []).forEach(function (s) {
      var id = String(s.id);
      if (seen.has(id)) return;
      seen.add(id);
      merged.push(s);
    });
    return merged;
  }

  function getPrimaryHash(scene) {
    if (!scene || !Array.isArray(scene.files) || scene.files.length === 0) return null;
    var files = scene.files;
    var primary = scene.primary_file_id
      ? files.find(function (f) { return String(f.id) === String(scene.primary_file_id); })
      : files[0];
    var fps = primary && primary.fingerprints;
    if (!Array.isArray(fps)) return null;
    var phash = fps.find(function (f) { return f.type === "phash" && f.value; });
    return phash ? phash.value : null;
  }

  async function fetchPhashSuggestions(scene, excludeIds) {
    var hash = getPrimaryHash(scene);
    if (!hash) {
      try {
        var current = await apolloClient.query({
          query: gql`
            query SceneVersionsCurrentHash($id: ID!) {
              findScene(id: $id) {
                id
                files { id fingerprints { type value } }
              }
            }
          `,
          variables: { id: String(scene.id) },
          fetchPolicy: "no-cache",
        });
        var currentScene = current && current.data && current.data.findScene;
        hash = getPrimaryHash(currentScene);
      } catch (err) {
        console.warn("SceneVersions: current pHash lookup failed", err);
      }
    }
    if (!hash) return { needsHash: true, scenes: [] };
    var excludeSet = new Set(excludeIds.map(String));
    try {
      var result = await apolloClient.query({
        query: gql`
          query SceneVersionsPhash($hash: String!) {
            findScenes(
              scene_filter: { phash_distance: { value: $hash, modifier: EQUALS, distance: 8 } }
              filter: { per_page: 20, sort: "path" }
            ) {
              scenes {
                id title date
                files { id path duration width height video_codec bit_rate }
                paths { screenshot }
              }
            }
          }
        `,
        variables: { hash: hash },
        fetchPolicy: "no-cache",
      });
      var scenes = (result && result.data && result.data.findScenes && result.data.findScenes.scenes) || [];
      return {
        needsHash: false,
        scenes: scenes.filter(function (s) { return !excludeSet.has(String(s.id)); }),
      };
    } catch (err) {
      console.warn("SceneVersions: pHash suggestions failed", err);
      return { needsHash: false, scenes: [] };
    }
  }

  function sceneFileSummary(scene) {
    var file = scene && scene.files && scene.files[0];
    if (!file) return { duration: "\u2014", resolution: "\u2014", codec: "\u2014", bitrate: "\u2014" };
    return {
      duration: typeof file.duration === "number" ? Math.round(file.duration) + "s" : "\u2014",
      resolution: file.width && file.height ? file.width + "\u00d7" + file.height : "\u2014",
      codec: file.video_codec || "\u2014",
      bitrate: file.bit_rate ? Math.round(file.bit_rate / 1000) + " kbps" : "\u2014",
    };
  }

  // ── Count sync (tab label <-> tab content) ──────────────────────────
  //
  // The tab label (rendered in the ScenePage.Tabs patch) and the tab
  // content (RelatedScenesTab, rendered in ScenePage.TabContent) are two
  // separate component instances. To keep the count badge in the tab
  // label live while the user edits/saves inside the tab, we use a tiny
  // module-level pub/sub keyed by scene id. RelatedScenesTab emits the
  // current related-ids length whenever it changes; the label subscribes
  // and re-renders. The label also does its own read on mount so it shows
  // the count before the user ever opens the tab.

  var countListeners = {};

  function onCountChange(sceneId, fn) {
    var key = String(sceneId);
    if (!countListeners[key]) countListeners[key] = new Set();
    countListeners[key].add(fn);
    return function () {
      var set = countListeners[key];
      if (set) set.delete(fn);
    };
  }

  function emitCountChange(sceneId, count) {
    var set = countListeners[String(sceneId)];
    if (set) set.forEach(function (fn) { fn(count); });
  }

  // ── Card badge (batched) ────────────────────────────────────────────
  // SceneCard does not receive custom_fields by default, so the badge asks
  // for the current page's ids in one query instead of issuing one query per
  // card.

  var badgeCache = {};
  var badgePending = {};
  var badgeSubscribers = {};
  var badgeTimer = null;

  function notifyBadge(sceneId) {
    var subs = badgeSubscribers[sceneId];
    if (!subs) return;
    subs.forEach(function (fn) { fn(badgeCache[sceneId] || 0); });
  }

  function flushBadgeBatch() {
    badgeTimer = null;
    var ids = Object.keys(badgePending);
    if (ids.length === 0) return;
    ids.forEach(function (id) { delete badgePending[id]; });
    apolloClient.query({
      query: gql`
        query SceneVersionsBadgeBatch($ids: [ID!]!) {
          findScenes(ids: $ids) {
            scenes { id custom_fields }
          }
        }
      `,
      variables: { ids: ids },
      fetchPolicy: "no-cache",
    }).then(function (result) {
      var scenes = (result && result.data && result.data.findScenes && result.data.findScenes.scenes) || [];
      var seen = {};
      scenes.forEach(function (s) {
        var count = decodeIds(s.custom_fields && s.custom_fields[RELATED_KEY]).length;
        badgeCache[String(s.id)] = count;
        seen[String(s.id)] = true;
        notifyBadge(String(s.id));
      });
      ids.forEach(function (id) {
        if (!seen[id]) {
          badgeCache[id] = 0;
          notifyBadge(id);
        }
      });
    }).catch(function (err) {
      console.warn("SceneVersions: badge batch failed", err);
      ids.forEach(function (id) {
        badgeCache[id] = 0;
        notifyBadge(id);
      });
    });
  }

  function requestBadge(sceneId) {
    var id = String(sceneId);
    if (badgeCache[id] !== undefined) return;
    badgePending[id] = true;
    if (!badgeTimer) badgeTimer = setTimeout(flushBadgeBatch, 30);
  }

  function VersionBadge(props) {
    var sceneId = String(props.sceneId);
    var initial = badgeCache[sceneId];
    var pair = React.useState(initial === undefined ? 0 : initial);
    var count = pair[0];
    var setCount = pair[1];
    React.useEffect(function () {
      var id = String(props.sceneId);
      function onCount(n) { setCount(n); }
      if (!badgeSubscribers[id]) badgeSubscribers[id] = new Set();
      badgeSubscribers[id].add(onCount);
      requestBadge(id);
      return function () {
        var subs = badgeSubscribers[id];
        if (subs) subs.delete(onCount);
      };
    }, [props.sceneId]);
    if (!count) return null;
    // bg="secondary" rather than bg="info": Carbon Arc remaps .badge-secondary
    // and .badge-primary but not Bootstrap 4's .badge-info, so the card badge
    // was a bright cyan chip on the warm theme. The class keeps the pill shape.
    return h(Badge, {
      pill: true,
      bg: "secondary",
      className: "scene-versions-card-badge",
      title: count + " related version" + (count === 1 ? "" : "s"),
    }, "Versions " + count);
  }

  // ── Saved filter (library-wide entry point) ─────────────────────────
  //
  // Stash has no URL route for "open the Scenes list with saved filter X":
  // `ListFilterModel.configureFromQueryString` reads only
  // perPage/sortby/sortdir/disp/q/p/z/c, and the criteria encoding behind
  // `c` is an internal format. So a button cannot take the user to the
  // results — all this plugin can do is create the filter once and say
  // where to pick it up. That is why the affordance lives on the settings
  // page as a one-time setup step instead of inside the scene tab as an
  // action: it is library-wide, it writes to the database, and it stays
  // true long after the current scene is closed.

  function findVersionFilter() {
    return apolloClient
      .query({
        query: gql`
          query SceneVersionsSavedFilters {
            findSavedFilters(mode: SCENES) { id name }
          }
        `,
        fetchPolicy: "no-cache",
      })
      .then(function (res) {
        var filters = (res && res.data && res.data.findSavedFilters) || [];
        var match = filters.filter(function (f) {
          return f.name === VERSION_FILTER_NAME;
        });
        return match[0] || null;
      });
  }

  /**
   * How many scenes the filter would return.
   *
   * `NOT_NULL` on a custom field means "the field is present", which is
   * exactly the filter's own semantics — including scenes whose list was
   * emptied to `"[]"` by unlinking (see AGENTS.md). Counting it the same
   * way keeps the number shown here equal to what Stash will show.
   */
  function countVersionedScenes() {
    return apolloClient
      .query({
        query: gql`
          query SceneVersionsCount($field: String!) {
            findScenes(
              scene_filter: { custom_fields: [{ field: $field, value: [], modifier: NOT_NULL }] }
              filter: { per_page: 1 }
            ) {
              count
            }
          }
        `,
        variables: { field: RELATED_KEY },
        fetchPolicy: "no-cache",
      })
      .then(function (res) {
        var count = res && res.data && res.data.findScenes && res.data.findScenes.count;
        return typeof count === "number" ? count : 0;
      });
  }

  /**
   * Create the saved filter if it is missing.
   *
   * Resolves with `{ created, existed, total }`. Never creates a filter
   * that would match nothing: an empty saved filter is noise in every
   * user's dropdown, and "0 results" is not something the UI can explain
   * away after the fact.
   */
  async function ensureVersionFilter() {
    var total = await countVersionedScenes();
    var existing = await findVersionFilter();
    if (existing) return { created: false, existed: true, total: total };
    if (total === 0) return { created: false, existed: false, total: 0 };
    await apolloClient.mutate({
      mutation: gql`
        mutation SceneVersionsSaveFilter($input: SaveFilterInput!) {
          saveFilter(input: $input) { id name }
        }
      `,
      variables: {
        input: {
          mode: "SCENES",
          name: VERSION_FILTER_NAME,
          object_filter: {
            custom_fields: [
              { field: RELATED_KEY, value: [], modifier: "NOT_NULL" },
            ],
          },
        },
      },
    });
    return { created: true, existed: false, total: total };
  }

  // ── Tab label (count badge) ─────────────────────────────────────────

  /**
   * Renders the "Related Scenes" tab link text plus a count badge.
   * Queries the related-ids count on mount (so the user sees the number
   * without opening the tab) and subscribes to live updates from the tab
   * content via emitCountChange.
   */
  function RelatedScenesTabLabel(props) {
    var sceneId = String(props.scene.id);
    var _a = useState(null);
    var count = _a[0];
    var setCount = _a[1];
    useEffect(
      function () {
        var cancelled = false;
        readRelatedIds(sceneId)
          .then(function (ids) {
            if (cancelled) return;
            var filtered = excludeSelf(ids, sceneId);
            setCount(filtered.length);
          })
          .catch(function () {
            if (!cancelled) setCount(0);
          });
        var unsub = onCountChange(sceneId, function (n) {
          if (!cancelled) setCount(n);
        });
        return function () {
          cancelled = true;
          unsub();
        };
      },
      [sceneId]
    );
    return h(
      React.Fragment,
      null,
      "Related Scenes",
      count !== null && count > 0
        ? h(
            Badge,
            {
              pill: true,
              bg: "secondary",
              className: "scene-versions-tab-count",
            },
            String(count)
          )
        : null
    );
  }

  // ── React component ─────────────────────────────────────────────────

  function RelatedScenesTab(props) {
    var scene = props.scene;
    var _a = useState([]);
    var relatedIds = _a[0];
    var setRelatedIds = _a[1];
    var _b = useState([]);
    var relatedScenes = _b[0];
    var setRelatedScenes = _b[1];
    var _c = useState(true);
    var loading = _c[0];
    var setLoading = _c[1];
    var _d = useState(false);
    var saving = _d[0];
    var setSaving = _d[1];
    // SV-1: loading and saving are separate failure domains. A save failure
    // keeps the loaded scene list and the user's draft on screen; only a
    // load failure may replace the whole tab (Retry then reloads from the
    // server and would discard a draft).
    var _loadErrorState = useState(null);
    var loadError = _loadErrorState[0];
    var setLoadError = _loadErrorState[1];
    var _saveErrorState = useState(null);
    var saveError = _saveErrorState[0];
    var setSaveError = _saveErrorState[1];
    var _f = useState(false);
    var dirty = _f[0];
    var setDirty = _f[1];
    var loadedIdsRef = useRef([]);
    // Announce "Unsaved changes" when the draft becomes dirty, not on every
    // render while it stays dirty, and clear it the moment it is clean again.
    useEffect(
      function () {
        if (dirty && !wasDirtyRef.current) setLiveMessage("Unsaved changes.");
        else if (!dirty && wasDirtyRef.current) setLiveMessage("");
        wasDirtyRef.current = dirty;
      },
      [dirty]
    );
    // Focus hand-off after a list change. One-shot: the pending target is
    // consumed and cleared in the same pass. Losing the pressed button must
    // not drop focus on <body>.
    useEffect(function () {
      var pending = pendingFocusRef.current;
      if (!pending) return;
      pendingFocusRef.current = null;
      var node = null;
      if (pending.kind === "card-remove" && pending.id) {
        node = document.querySelector(
          '.scene-versions-card[data-scene-id="' + pending.id + '"] .scene-versions-remove'
        );
      } else if (pending.kind === "suggestion-add" && pending.id) {
        node = document.querySelector(
          '.scene-versions-suggestion[data-scene-id="' + pending.id + '"] .scene-versions-suggestion__add'
        );
      }
      if (!node) {
        // Nothing left in the list to land on: hand the caret to the picker
        // (or, if even that is missing, the edit region itself).
        node =
          document.querySelector(".scene-versions-picker input, .scene-versions-picker button, .scene-versions-picker [tabindex]") ||
          document.querySelector(".scene-versions-edit");
      }
      if (node && typeof node.focus === "function") {
        try {
          node.focus({ preventScroll: true });
        } catch (err) {
          node.focus();
        }
      }
    });
    // Guards the async "Show more suggestions" request: a rejected promise
    // used to leave suggestionLoadingMore true forever (no catch), which kept
    // the Show more button disabled for the rest of the tab's life.
    var mountedRef = useRef(true);
    useEffect(function () {
      mountedRef.current = true;
      return function () {
        mountedRef.current = false;
      };
    }, []);
    var _g = useState([]); // loaded pool of same-folder candidates
    var suggestionPool = _g[0];
    var setSuggestionPool = _g[1];
    var _h = useState(false); // first page in flight
    var suggestionsLoading = _h[0];
    var setSuggestionsLoading = _h[1];
    var _i = useState(SUGGESTION_INITIAL_VISIBLE);
    var suggestionVisible = _i[0];
    var setSuggestionVisible = _i[1];
    var _j = useState(1); // number of the last backend page fetched
    var suggestionPage = _j[0];
    var setSuggestionPage = _j[1];
    var _k = useState(false); // backend reported more pages
    var suggestionHasMore = _k[0];
    var setSuggestionHasMore = _k[1];
    var _l = useState(false); // next page in flight
    var suggestionLoadingMore = _l[0];
    var setSuggestionLoadingMore = _l[1];
    var _m = useState(false);
    var compareOpen = _m[0];
    var setCompareOpen = _m[1];
    var _n = useState([]);
    var phashSuggestions = _n[0];
    var setPhashSuggestions = _n[1];
    // SV-7: what the tab's polite live region says. Set on the transition into
    // "unsaved" (once, not on every render while dirty) and cleared when the
    // draft is saved or discarded.
    var _live = useState("");
    var liveMessage = _live[0];
    var setLiveMessage = _live[1];
    var wasDirtyRef = useRef(false);
    // SV-6: where focus should land after the next render, because the control
    // that was just pressed (an Add or a Remove) is about to disappear.
    var pendingFocusRef = useRef(null);
    var Toast = hooks.useToast();

    // Restrict the scene picker to the current scene's folder so the
    // common "same performer/studio lives in one folder" workflow is
    // discoverable. Recomputed only when the scene changes.
    var folderCriteria = useMemo(
      function () {
        var folderPath = getFolderPath(scene);
        if (!folderPath) return [];
        return [makeFolderCriterion(folderPath)];
      },
      [scene]
    );

    // Load on mount
    useEffect(
      function () {
        var cancelled = false;
        setLoading(true);
        setLoadError(null);
        setSaveError(null);
        loadRelatedScenes(scene.id, {
          onIds: function (filtered) {
            if (cancelled) return;
            loadedIdsRef.current = filtered.slice();
            setRelatedIds(filtered);
            setDirty(false);
            emitCountChange(scene.id, filtered.length);
          },
          onScenes: function (scenes) {
            if (cancelled) return;
            setRelatedScenes(scenes);
            setLoading(false);
          },
          onError: function (err) {
            if (cancelled) return;
            console.error("SceneVersions: load failed", err);
            setLoadError(err.message || String(err));
            setLoading(false);
          },
        });
        return function () {
          cancelled = true;
        };
      },
      [scene.id]
    );

    // Keep the tab-label count badge in sync with the current edit state.
    // Fires whenever relatedIds changes (initial load, picker selection,
    // remove, add-suggestion, discard). The save handler also emits after
    // the persisted list is committed.
    useEffect(
      function () {
        emitCountChange(scene.id, relatedIds.length);
      },
      [scene.id, relatedIds]
    );

    // Load the first batch of same-folder candidates in the background.
    // Keyed on the scene only: already-linked scenes are excluded at
    // render time, so linking one must not re-run the query and reset the
    // pagination the user just expanded.
    useEffect(
      function () {
        var cancelled = false;
        var folderPath = getFolderPath(scene);
        setSuggestionPool([]);
        setSuggestionVisible(SUGGESTION_INITIAL_VISIBLE);
        setSuggestionPage(1);
        setSuggestionHasMore(false);
        setSuggestionLoadingMore(false);
        if (!folderPath) {
          setSuggestionsLoading(false);
          return;
        }
        setSuggestionsLoading(true);
        (async function () {
          var page = 1;
          var pool = [];
          var hasMore = false;
          while (!cancelled && page <= SUGGESTION_MAX_SCAN_PAGES) {
            var result = await fetchSuggestionPage(folderPath, page);
            if (cancelled) return;
            pool = mergeScenePool(pool, result.scenes);
            hasMore = !!result.hasMore;
            page++;
            var foundCurrent = pool.some(function (s) {
              return String(s.id) === String(scene.id);
            });
            if (!hasMore || foundCurrent) break;
          }
          if (cancelled) return;
          setSuggestionPool(pool);
          setSuggestionPage(page - 1);
          setSuggestionHasMore(hasMore);
          setSuggestionsLoading(false);
        })();
        return function () {
          cancelled = true;
        };
      },
      [scene.id]
    );

    useEffect(
      function () {
        var cancelled = false;
        fetchPhashSuggestions(scene, [scene.id].concat(relatedIds))
          .then(function (result) {
            if (cancelled) return;
            setPhashSuggestions(result);
          })
          .catch(function () {
            if (!cancelled) setPhashSuggestions({ needsHash: false, scenes: [] });
          });
        return function () { cancelled = true; };
      },
      [scene.id, relatedIds]
    );

    // Rank the loaded pool by filename similarity to this scene, so the
    // rows shown first are the plausible versions and not simply the
    // alphabetically first files of the folder.
    var currentFolderPath = useMemo(
      function () {
        return getFolderPath(scene);
      },
      [scene]
    );
    var currentFileName = useMemo(
      function () {
        return normalizeFileName(sceneFileName(scene));
      },
      [scene]
    );
    var rankedSuggestions = useMemo(
      function () {
        var excluded = new Set([String(scene.id)].concat(relatedIds.map(String)));
        var scored = [];
        suggestionPool.forEach(function (s) {
          if (excluded.has(String(s.id))) return;
          var score = similarityScore(currentFileName, normalizeFileName(sceneFileName(s)));
          if (currentFolderPath && getFolderPath(s) === currentFolderPath) {
            score = Math.min(1, score + SUGGESTION_SAME_DIR_BONUS);
          }
          scored.push({ scene: s, score: score, name: sceneFileName(s) });
        });
        scored.sort(function (a, b) {
          if (b.score !== a.score) return b.score - a.score;
          return a.name.localeCompare(b.name);
        });
        return scored.map(function (entry) {
          return entry.scene;
        });
      },
      [suggestionPool, relatedIds, scene.id, currentFolderPath, currentFileName]
    );

    var visibleSuggestions = rankedSuggestions.slice(0, suggestionVisible);
    var hiddenSuggestionCount = rankedSuggestions.length - visibleSuggestions.length;
    var canShowMoreSuggestions =
      hiddenSuggestionCount > 0 || suggestionHasMore;

    var handleSelect = useCallback(function (scenes) {
      var ids = scenes.map(function (s) {
        return String(s.id);
      });
      setRelatedIds(ids);
      setRelatedScenes(scenes);
      setDirty(!shallowEqual(ids, loadedIdsRef.current));
    }, []);

    var handleRemove = useCallback(function (removeId) {
      var newIds = relatedIds.filter(function (id) {
        return id !== removeId;
      });
      // Focus goes to the next card's Remove, else the previous card's, else
      // the picker — the pressed button is about to be unmounted.
      var at = relatedScenes.findIndex(function (s) {
        return String(s.id) === removeId;
      });
      var neighbour = at === -1 ? null : relatedScenes[at + 1] || relatedScenes[at - 1] || null;
      pendingFocusRef.current = neighbour
        ? { kind: "card-remove", id: String(neighbour.id) }
        : { kind: "picker" };
      setRelatedIds(newIds);
      setDirty(!shallowEqual(newIds, loadedIdsRef.current));
      setRelatedScenes(function (prev) {
        return prev.filter(function (s) {
          return String(s.id) !== removeId;
        });
      });
    }, [relatedIds, relatedScenes]);

    var handleSave = useCallback(function () {
      setSaving(true);
      // Only the save error is cleared: a load error would not be reachable
      // here (the tab is replaced by the load-error view) and must not be
      // hidden if it ever is.
      setSaveError(null);
      syncBidirectional(scene.id, relatedIds, loadedIdsRef.current)
        .then(function (result) {
          loadedIdsRef.current = relatedIds.slice();
          setDirty(false);
          setSaving(false);
          setSaveError(null);
          Toast.success("Related scenes updated");
          // SV-3: creating the protection tags is a visible side effect on the
          // tag library, so the save that caused it says so — once.
          var created = (result && result.createdTags) || [];
          if (created.length > 0) {
            Toast.info(
              "Created protection tag" + (created.length === 1 ? "" : "s") + ": " + created.join(", ")
            );
          }
          var failedTags = (result && result.failedTags) || [];
          if (failedTags.length > 0) {
            Toast.warning(
              "Could not create the protection tag: " + failedTags.join(", ") +
                ". The link was saved; the cleaners may not skip these scenes."
            );
          }
          // SV-7: peer writes are best-effort, but a failure is reported
          // rather than only logged: this scene's own link did land.
          var failedPeers = (result && result.failedPeers) || 0;
          if (failedPeers > 0) {
            Toast.warning(
              failedPeers + " back-link update" + (failedPeers === 1 ? "" : "s") +
                " failed \u2014 this scene was saved, but the other scene may not show the link yet."
            );
          }
        })
        .catch(function (err) {
          console.error("SceneVersions: save failed", err);
          // The draft, the suggestions and the loaded list stay exactly as
          // they are, so Save can be pressed again to retry.
          setSaveError(err.message || String(err));
          setSaving(false);
          Toast.error("Failed to save related scenes");
        });
    }, [scene.id, relatedIds]);

    var handleDiscard = useCallback(function () {
      var saved = loadedIdsRef.current.slice();
      setRelatedIds(saved);
      setDirty(false);
      setSaveError(null);
      loadScenesByIds(saved)
        .then(function (scenes) {
          setRelatedScenes(scenes || []);
        })
        .catch(function (err) {
          console.error("SceneVersions: discard reload failed", err);
          setLoadError(err.message || String(err));
        });
    }, []);

    var handleAddSuggestion = useCallback(function (suggestedScene) {
      var sid = String(suggestedScene.id);
      // Only add if not already in the list
      if (relatedIds.indexOf(sid) !== -1) return;
      // The row that was clicked leaves the suggestion list, so the caret goes
      // to the next suggestion's Add (or the one above it, or the picker when
      // that was the last suggestion).
      var at = visibleSuggestions.findIndex(function (s) {
        return String(s.id) === sid;
      });
      var next = at === -1 ? null : visibleSuggestions[at + 1] || visibleSuggestions[at - 1] || null;
      pendingFocusRef.current = next
        ? { kind: "suggestion-add", id: String(next.id) }
        : { kind: "picker" };
      var newIds = relatedIds.concat([sid]);
      setRelatedIds(newIds);
      setDirty(!shallowEqual(newIds, loadedIdsRef.current));
      // Also add the scene object so it appears in the card list immediately
      setRelatedScenes(function (prev) {
        return prev.concat([suggestedScene]);
      });
    }, [relatedIds, visibleSuggestions]);

    /**
     * Reveal the next slice of candidates.
     *
     * While the loaded pool still has hidden rows, this is pure UI
     * pagination — no request. Only once the pool is exhausted (and the
     * backend count says there are more pages) does it fetch the next
     * page and rank the enlarged pool again.
     */
    function handleShowMoreSuggestions() {
      if (suggestionLoadingMore) return;
      if (hiddenSuggestionCount > 0) {
        setSuggestionVisible(suggestionVisible + SUGGESTION_VISIBLE_STEP);
        return;
      }
      if (!suggestionHasMore) return;
      var folderPath = getFolderPath(scene);
      if (!folderPath) return;
      var nextPage = suggestionPage + 1;
      setSuggestionLoadingMore(true);
      fetchSuggestionPage(folderPath, nextPage)
        .then(function (result) {
          if (!mountedRef.current) return;
          setSuggestionPool(function (prev) {
            return mergeScenePool(prev, result.scenes);
          });
          setSuggestionPage(nextPage);
          setSuggestionHasMore(!!result.hasMore);
          setSuggestionVisible(suggestionVisible + SUGGESTION_VISIBLE_STEP);
        })
        .catch(function (err) {
          if (!mountedRef.current) return;
          // Keep suggestionPage untouched and merge nothing, so the next
          // click retries the same page; reset the in-flight flag in the
          // trailing then so Show more is never stuck disabled.
          console.warn("SceneVersions: failed to load more suggestions", err);
          Toast.error("Couldn't load more suggestions");
        })
        .then(function () {
          if (mountedRef.current) setSuggestionLoadingMore(false);
        });
    }

    // ── Render ──────────────────────────────────────────────────────

    // Loading state
    if (loading) {
      return h(
        "div",
        { className: "scene-versions-loading" },
        // The spinner is decoration; the text is the status. Having role=status
        // AND aria-hidden on the same node cancelled both out.
        h(Spinner, {
          animation: "border",
          size: "sm",
          "aria-hidden": "true",
        }),
        h("span", { role: "status" }, "Loading related scenes\u2026")
      );
    }

    // Error state — only a failed load replaces the tab. A save failure is
    // shown inline in the normal view so the draft survives.
    if (loadError) {
      return h(
        "div",
        { className: "scene-versions-tab" },
        h(
          Alert,
          { variant: "danger", className: "scene-versions-alert" },
          h(
            "p",
            { className: "mb-2" },
            h("strong", null, "Couldn\u2019t load related scenes"),
            ": ",
            loadError
          ),
          h(
            "div",
            { className: "d-flex justify-content-end" },
            h(
              Button,
              {
                variant: "outline-danger",
                size: "sm",
                onClick: function () {
                  setLoading(true);
                  setLoadError(null);
                  loadRelatedScenes(scene.id, {
                    onIds: function (filtered) {
                      loadedIdsRef.current = filtered.slice();
                      setRelatedIds(filtered);
                      setDirty(false);
                    },
                    onScenes: function (scenes) {
                      setRelatedScenes(scenes);
                      setLoading(false);
                    },
                    onError: function (err) {
                      setLoadError(err.message || String(err));
                      setLoading(false);
                    },
                  });
                },
              },
              "Retry"
            )
          )
        )
      );
    }

    return h(
      "div",
      { className: "scene-versions-tab" },
      // Save failures are visible, explained and retryable from the same
      // Save button: the draft below is untouched and dirty stays true.
      saveError
        ? h(
            Alert,
            { variant: "danger", className: "scene-versions-alert", role: "alert" },
            h(
              "p",
              { className: "mb-0" },
              "Couldn\u2019t save: your changes are still in this draft \u2014 press Save to try again."
            ),
            h(
              "details",
              { className: "scene-versions-alert__detail" },
              h("summary", null, "Error details"),
              h("span", null, saveError)
            )
          )
        : null,
      // One polite status line for the whole tab (SV-6/SV-7): "Saving…" while a
      // save is in flight, the one-shot "Unsaved changes." when the draft first
      // becomes dirty, and empty again once it is clean. Visually hidden — the
      // badge and the Save button carry the same words on screen.
      h(
        "span",
        { className: "scene-versions-sr", role: "status", "aria-live": "polite" },
        saving ? "Saving\u2026" : liveMessage
      ),
      // Related scenes list (shown first so the user sees what's linked
      // immediately on opening the tab, without scrolling past the editor)
      h(
        "div",
        { className: "scene-versions-list" },
        relatedScenes.length === 0
          ? h(
              "div",
              { className: "scene-versions-empty" },
              h("div", {
                className: "scene-versions-empty__illustration",
                "aria-hidden": "true",
              }),
              h(
                "div",
                { className: "scene-versions-empty__title" },
                "No related scenes yet"
              ),
              h(
                "p",
                null,
                "Link alternate versions of this scene \u2014 for example, the same performance in a different costume or from a different angle."
              )
            )
          : relatedScenes.map(function (s) {
              return h(
                "div",
                { key: s.id, className: "scene-versions-card", "data-scene-id": String(s.id) },
                h(
                  Link,
                  {
                    to: "/scenes/" + s.id,
                    className: "scene-versions-card__body",
                    title: sceneTitle(s),
                  },
                  s.paths && s.paths.screenshot
                    ? h("img", {
                        className: "scene-versions-thumb",
                        src: s.paths.screenshot,
                        alt: "",
                        loading: "lazy",
                      })
                    : h("div", {
                        className:
                          "scene-versions-thumb scene-versions-thumb--placeholder",
                      }),
                  h(
                    "div",
                    { className: "scene-versions-card__info" },
                    h(
                      "div",
                      { className: "scene-versions-card__title" },
                      sceneTitle(s)
                    ),
                    h(
                      "div",
                      { className: "scene-versions-card__meta" },
                      s.date
                        ? h("span", null, s.date)
                        : null,
                      s.studio && s.studio.name
                        ? h("span", null, s.studio.name)
                        : null
                    )
                  )
                ),
                h(
                  "div",
                  { className: "scene-versions-card__actions" },
                  h(
                    Button,
                    {
                      variant: "outline-danger",
                      size: "sm",
                      className: "scene-versions-remove",
                      // SV-6: the visible text stays "Remove"; the name says
                      // which scene, because every card's button was called the
                      // same thing.
                      title: "Remove " + sceneTitle(s) + " from related scenes",
                      "aria-label": "Remove " + sceneTitle(s) + " from related scenes",
                      onClick: function (evt) {
                        evt.preventDefault();
                        evt.stopPropagation();
                        handleRemove(String(s.id));
                      },
                    },
                    "Remove"
                  )
                )
              );
            })
      ),
      // Edit region: picker + actions. tabIndex -1 so it can take the caret
      // when a list change leaves nothing else to focus (see the focus effect).
      h(
        "div",
        { className: "scene-versions-edit", tabIndex: -1 },
        h(
          "label",
          { className: "scene-versions-label" },
          "Link alternate versions of this scene (filtered to the same folder)"
        ),
        h(
          "div",
          { className: "scene-versions-picker" },
          h(components.SceneIDSelect, {
            ids: relatedIds,
            isMulti: true,
            excludeIds: [scene.id],
            extraCriteria: folderCriteria,
            onSelect: handleSelect,
          })
        ),
        h(
          "div",
          { className: "scene-versions-actions" },
          dirty && !saving
            ? h(
                Badge,
                {
                  // secondary, not warning: Carbon Arc remaps the badge
                  // variants it knows (.badge-secondary / .badge-primary) and
                  // Bootstrap 4's .badge-warning stayed a bright yellow block.
                  bg: "secondary",
                  className: "scene-versions-dirty-badge",
                },
                "Unsaved changes"
              )
            : null,
          h(
            Button,
            {
              variant: "outline-secondary",
              size: "sm",
              onClick: function () { setCompareOpen(!compareOpen); },
            },
            compareOpen ? "Hide compare" : "Compare"
          ),
          h(
            Button,
            {
              variant: "outline-secondary",
              size: "sm",
              disabled: !dirty || saving,
              onClick: handleDiscard,
            },
            "Discard changes"
          ),
          h(
            Button,
            {
              variant: "primary",
              size: "sm",
              disabled: !dirty || saving,
              onClick: handleSave,
            },
            saving
              ? h(
                  React.Fragment,
                  null,
                  // Decoration: the words are in the button text and in the
                  // tab's live region, both of which a screen reader reaches.
                  h(Spinner, {
                    as: "span",
                    animation: "border",
                    size: "sm",
                    "aria-hidden": "true",
                  }),
                  " Saving\u2026"
                )
              : "Save"
          )
        )
      ),
      compareOpen
        ? h(
            "div",
            { className: "scene-versions-compare" },
            h("h4", null, "Version comparison"),
            h(
              "table",
              { className: "scene-versions-compare__table" },
              h("thead", null,
                h("tr", null,
                  h("th", null, "Field"),
                  h("th", null, "Current"),
                  relatedScenes.map(function (s) {
                    return h("th", { key: s.id }, sceneTitle(s));
                  })
                )
              ),
              h("tbody", null,
                ["duration", "resolution", "codec", "bitrate"].map(function (field) {
                  var base = sceneFileSummary(scene);
                  return h("tr", { key: field },
                    h("th", null, field),
                    h("td", null, base[field]),
                    relatedScenes.map(function (s) {
                      return h("td", { key: s.id }, sceneFileSummary(s)[field]);
                    })
                  );
                }),
                h("tr", null,
                  h("th", null, "date"),
                  h("td", null, scene.date || "\u2014"),
                  relatedScenes.map(function (s) {
                    return h("td", { key: s.id }, s.date || "\u2014");
                  })
                )
              )
            )
          )
        : null,
      // Suggestions from the same folder — closest filenames first, a
      // few rows at a time so a folder holding hundreds of scenes cannot
      // flood the tab.
      suggestionsLoading
        ? h(
            "div",
            { className: "scene-versions-suggestions-loading" },
            "Finding scenes in the same folder\u2026"
          )
        : visibleSuggestions.length > 0 || canShowMoreSuggestions
          ? h(
              "div",
              { className: "scene-versions-suggestions" },
              h(
                "div",
                { className: "scene-versions-suggestions__header" },
                "Scenes in the same folder",
                rankedSuggestions.length > 0
                  ? h(
                      "span",
                      { className: "scene-versions-suggestions__count" },
                      rankedSuggestions.length +
                        (suggestionHasMore ? "+" : "") +
                        " candidates, closest first"
                    )
                  : null
              ),
              visibleSuggestions.map(function (s) {
                return h(
                  "div",
                  { key: s.id, className: "scene-versions-suggestion", "data-scene-id": String(s.id) },
                  s.paths && s.paths.screenshot
                    ? h("img", {
                        className: "scene-versions-suggestion__thumb",
                        src: s.paths.screenshot,
                        alt: "",
                        loading: "lazy",
                      })
                    : h("div", {
                        className:
                          "scene-versions-suggestion__thumb scene-versions-suggestion__thumb--placeholder",
                      }),
                  h(
                    "span",
                    {
                      className: "scene-versions-suggestion__title",
                      title: sceneFileName(s),
                    },
                    sceneTitle(s)
                  ),
                  h(
                    Button,
                    {
                      variant: "outline-primary",
                      size: "sm",
                      className: "scene-versions-suggestion__add",
                      title: "Add " + sceneTitle(s) + " as a related version",
                      "aria-label": "Add " + sceneTitle(s) + " as a related version",
                      onClick: function (evt) {
                        evt.preventDefault();
                        evt.stopPropagation();
                        handleAddSuggestion(s);
                      },
                    },
                    "Add"
                  )
                );
              }),
              canShowMoreSuggestions
                ? h(
                    "div",
                    { className: "scene-versions-suggestions__footer" },
                    h(
                      Button,
                      {
                        variant: "outline-secondary",
                        size: "sm",
                        className: "scene-versions-suggestions__more",
                        disabled: suggestionLoadingMore,
                        onClick: handleShowMoreSuggestions,
                      },
                      suggestionLoadingMore
                        ? "Loading\u2026"
                        : hiddenSuggestionCount > 0
                          ? "Show more (" + hiddenSuggestionCount + ")"
                          : "Load more from this folder"
                    )
                  )
                : null
            )
          : null,
      phashSuggestions.needsHash
        ? h(
            "div",
            { className: "scene-versions-suggestions-loading" },
            "No pHash is stored for this scene. Run Generate after enabling video pHashes to get same-shoot suggestions."
          )
        : phashSuggestions.scenes && phashSuggestions.scenes.length > 0
          ? h(
              "div",
              { className: "scene-versions-suggestions" },
              h("div", { className: "scene-versions-suggestions__header" }, "Possible same shoot (pHash)"),
              phashSuggestions.scenes.map(function (s) {
                return h(
                  "div",
                  { key: "phash-" + s.id, className: "scene-versions-suggestion", "data-scene-id": String(s.id) },
                  s.paths && s.paths.screenshot
                    ? h("img", { className: "scene-versions-suggestion__thumb", src: s.paths.screenshot, alt: "", loading: "lazy" })
                    : h("div", { className: "scene-versions-suggestion__thumb scene-versions-suggestion__thumb--placeholder" }),
                  h("span", { className: "scene-versions-suggestion__title" }, sceneTitle(s)),
                  h(Button, {
                    variant: "outline-primary",
                    size: "sm",
                    className: "scene-versions-suggestion__add",
                    title: "Add " + sceneTitle(s) + " as a related version",
                    "aria-label": "Add " + sceneTitle(s) + " as a related version",
                    onClick: function (evt) {
                      evt.preventDefault();
                      evt.stopPropagation();
                      handleAddSuggestion(s);
                    },
                  }, "Add")
                );
              })
            )
          : null
    );
  }

  // ── Settings-page section ──────────────────────────────────────────
  //
  // Rendered inside Settings > Plugins, under this plugin's own block:
  // `SettingsPluginsPanel.tsx` renders a `PatchComponent("PluginSettings")`
  // per installed plugin, so `patch.after` gives us the plugin's body and
  // `props.pluginID` tells us whether it is ours.
  //
  // This is where the saved-filter affordance belongs. It used to sit in
  // the scene tab's edit row next to Compare / Discard / Save, where it
  // was neither scoped to the scene nor part of the edit, wrote to the
  // database once and then read as a dead button forever.

  function LibraryFilterSection() {
    var _a = useState(null); // { exists, total, failed } | null while loading
    var status = _a[0];
    var setStatus = _a[1];
    var _b = useState(false);
    var busy = _b[0];
    var setBusy = _b[1];
    // Collapsed by default, like every other collapsible group on the settings
    // page (`collapsedDefault` in SettingsPluginsPanel.tsx).
    var _c = useState(false);
    var open = _c[0];
    var setOpen = _c[1];
    var Toast = hooks.useToast();

    var refresh = useCallback(function () {
      return Promise.all([findVersionFilter(), countVersionedScenes()])
        .then(function (results) {
          setStatus({ exists: !!results[0], total: results[1], failed: false });
        })
        .catch(function (err) {
          console.error("SceneVersions: saved filter status failed", err);
          setStatus({ exists: false, total: 0, failed: true });
        });
    }, []);

    useEffect(
      function () {
        refresh();
      },
      [refresh]
    );

    function handleCreate() {
      setBusy(true);
      ensureVersionFilter()
        .then(function (result) {
          if (result.created) {
            Toast.success("Saved filter created: " + VERSION_FILTER_NAME);
          } else if (result.existed) {
            Toast.success("Saved filter already exists: " + VERSION_FILTER_NAME);
          } else {
            Toast.error("Nothing to include yet \u2014 link a scene to another one first");
          }
          return refresh();
        })
        .catch(function (err) {
          console.error("SceneVersions: saved filter failed", err);
          Toast.error("Could not create the scene filter");
        })
        .then(function () {
          setBusy(false);
        });
    }

    var statusText;
    if (!status) {
      statusText = "Checking\u2026";
    } else if (status.failed) {
      statusText = "Could not read the saved filters or the scene count.";
    } else if (status.exists) {
      statusText =
        "Filter exists \u00b7 " +
        status.total +
        (status.total === 1 ? " scene matches" : " scenes match") +
        " right now.";
    } else if (status.total === 0) {
      statusText = "No scene has a related scene yet, so there is nothing to include.";
    } else {
      statusText =
        status.total + (status.total === 1 ? " scene would match." : " scenes would match.");
    }

    var canCreate =
      !!status && !status.failed && !status.exists && status.total > 0 && !busy;

    // Mirrors Stash's own SettingGroup markup (SettingSection / SettingsPluginsPanel):
    // `.setting-group.collapsible` > `.setting` (h3 + sub-heading + collapse
    // button) + `.collapsible-section.collapse[.show]`. Reusing the classes is
    // what makes this look native instead of like a plugin-shaped box; the
    // button keeps `setting-group-collapse-button btn btn-minimal` so the
    // chevron, hover and spacing come from Stash's stylesheet.
    return h(
      "div",
      { className: "setting-group collapsible" },
      h(
        "div",
        { className: "setting" },
        h(
          "div",
          null,
          h("h3", null, "Saved filter"),
          h(
            "div",
            { className: "sub-heading" },
            "Optional: list every scene that has alternate cuts in the Scenes page."
          )
        ),
        h(
          "div",
          null,
          h(
            "button",
            {
              type: "button",
              className: "setting-group-collapse-button btn btn-minimal",
              "aria-expanded": open ? "true" : "false",
              "aria-controls": "scene-versions-saved-filter",
              "aria-label": open ? "Collapse saved filter settings" : "Expand saved filter settings",
              onClick: function () {
                setOpen(!open);
              },
            },
            FontAwesomeIcon
              ? h(FontAwesomeIcon, {
                  icon: open ? faChevronUp : faChevronDown,
                  className: "fa-fw",
                })
              : open
                ? "\u25be"
                : "\u25b8"
          )
        )
      ),
      h(
        "div",
        {
          id: "scene-versions-saved-filter",
          className: "collapsible-section collapse" + (open ? " show" : ""),
        },
        h(
          "div",
          { className: "scene-versions-settings__body" },
          h(
            "p",
            { className: "scene-versions-settings__text" },
            "Saves a Scenes filter named \u201c" +
              VERSION_FILTER_NAME +
              "\u201d so every scene with alternate cuts can be browsed from the Scenes page " +
              "(Filter \u203a Saved filters). It is created once on this Stash instance and " +
              "does not modify any scene."
          ),
          h("div", { className: "scene-versions-settings__status" }, statusText),
          h(
            Button,
            {
              variant: "primary",
              size: "sm",
              disabled: !canCreate,
              onClick: handleCreate,
            },
            busy
              ? "Working\u2026"
              : status && status.exists
                ? "Saved filter exists"
                : "Create saved filter"
          )
        )
      )
    );
  }

  // ── Tab injection ──────────────────────────────────────────────────

  function findInsertIndex(childrenArray) {
    var arr = Array.isArray(childrenArray) ? childrenArray : [childrenArray];
    for (var i = 0; i < arr.length; i++) {
      var el = arr[i];
      if (!el || !el.props) continue;
      // Case 1: Tab.Pane with direct eventKey (TabContent patch)
      if (el.props.eventKey === "scene-details-panel") return i + 1;
      // Case 2: Nav.Item wrapping Nav.Link (Tabs patch)
      var child = el.props.children;
      if (child && child.props && child.props.eventKey === "scene-details-panel") return i + 1;
    }
    return arr.length;
  }

  function insertAfterDetailsTab(childrenArray, newElement) {
    var arr = Array.isArray(childrenArray)
      ? childrenArray.slice()
      : [childrenArray];
    var insertIdx = findInsertIndex(arr);
    arr.splice(insertIdx, 0, newElement);
    return React.createElement(React.Fragment, null, arr);
  }

  // Pure helpers, exposed for the test suite (the plugin has no other entry
  // point for them — everything above is closed over by the IIFE).
  window.SceneVersions = {
    encodeIds: encodeIds,
    decodeIds: decodeIds,
    excludeSelf: excludeSelf,
    shallowEqual: shallowEqual,
    sceneTitle: sceneTitle,
    getFolderPath: getFolderPath,
    sceneFileName: sceneFileName,
    normalizeFileName: normalizeFileName,
    bigramSet: bigramSet,
    similarityScore: similarityScore,
    mergeScenePool: mergeScenePool,
    sceneFileSummary: sceneFileSummary,
    loadScenesByIds: loadScenesByIds,
    getProtectionTagStatus: getProtectionTagStatus,
    syncBidirectional: syncBidirectional,
    PROTECTION_TAG_NAMES: PROTECTION_TAG_NAMES.slice(),
  };

  try {
    PluginApi.patch.before("ScenePage.Tabs", function (props) {
      try {
        var newChildren = insertAfterDetailsTab(
          props.children,
          h(
            Nav.Item,
            { key: TAB_KEY },
            h(
              Nav.Link,
              { eventKey: TAB_KEY },
              h(RelatedScenesTabLabel, { scene: props.scene })
            )
          )
        );
        return [Object.assign({}, props, { children: newChildren })];
      } catch (e) {
        console.error("SceneVersions: ScenePage.Tabs patch failed", e);
        return [props];
      }
    });

    PluginApi.patch.before("ScenePage.TabContent", function (props) {
      try {
        var newChildren = insertAfterDetailsTab(
          props.children,
          h(
            Tab.Pane,
            { key: TAB_KEY, eventKey: TAB_KEY, mountOnEnter: true },
            h(RelatedScenesTab, { scene: props.scene })
          )
        );
        return [Object.assign({}, props, { children: newChildren })];
      } catch (e) {
        console.error("SceneVersions: ScenePage.TabContent patch failed", e);
        return [props];
      }
    });
    // PatchFunction calls the render function with (props, legacyContext), then
    // appends the render result, so an after handler MUST declare the context
    // slot. Reading the result as the 2nd parameter yields React's
    // emptyContextObject ({}), and rendering it as a child throws
    // "Objects are not valid as a React child (found: object with keys {})".
    PluginApi.patch.after("SceneCard.Overlays", function (props, _ctx, result) {
      try {
        var sceneId = props && props.scene && props.scene.id;
        if (!sceneId) return result;
        return h(
          React.Fragment,
          null,
          result,
          h(VersionBadge, { sceneId: String(sceneId) })
        );
      } catch (e) {
        console.error("SceneVersions: SceneCard.Overlays patch failed", e);
        return result;
      }
    });
    // Settings > Plugins. One handler serves every plugin row on that page,
    // so it must hand back `result` untouched for anything that is not this
    // plugin — including when `pluginID` is missing.
    PluginApi.patch.after("PluginSettings", function (props, _ctx, result) {
      try {
        if (!props || String(props.pluginID) !== PLUGIN_ID) return result;
        return h(
          React.Fragment,
          null,
          result,
          h(LibraryFilterSection, null)
        );
      } catch (e) {
        console.error("SceneVersions: PluginSettings patch failed", e);
        return result;
      }
    });
  } catch (e) {
    console.error("SceneVersions: failed to register patches", e);
  }
})();
