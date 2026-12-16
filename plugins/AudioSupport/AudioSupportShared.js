/**
 * AudioSupportShared — pure helpers shared by the AudioSupport UI surfaces.
 *
 * Loaded first (manifest order) so the overlay, the settings page and the
 * soundtrack-links tab can all read one model. No DOM, no network, no
 * PluginApi: every export is a pure function over plain data, which is what
 * lets tests/audio-support-links.test.mjs run this file unchanged inside a
 * node:vm sandbox.
 *
 * 1. Scene labels
 *    Stash leaves `title` empty for scanned files, and an imported title is
 *    sometimes a full path, so every surface renders the base name of
 *    `files[0].path` with the extension stripped. The overlay and the settings
 *    page still carry their own copies of these helpers; this module is the
 *    canonical one for new code, and all copies must stay behaviour-identical.
 *
 * 2. Soundtrack links
 *    Stash has no scene-to-scene relation and no audio content type (v0.32.0),
 *    so a link is stored as one custom field per linked audio scene, on the
 *    *video* scene:
 *
 *        custom_fields["BGM_<audioSceneId>"] = "1"
 *
 *    Why one key per target instead of one JSON list:
 *    - `custom_fields` values are scalar-only — arrays and objects are
 *      rejected by pkg/sqlite/custom_fields.go — so a list would have to be a
 *      JSON string.
 *    - A JSON string can only be searched with MATCHES_REGEX, and that is
 *      unusable on this schema: SQLite pushes `value regexp ?` into a full scan
 *      of scene_custom_fields, so a single integer-valued row of an *unrelated*
 *      field (SceneRotation writes one) makes every regex query fail with
 *      "argument must be BLOB or TEXT".
 *    - `NOT_NULL` on a key is exact, type-agnostic and needs no parsing, so
 *      "which videos use this audio" is one native query, and the UI filter
 *      panel can build it by hand (its modifier list has no regex).
 *    - Forward lookup reads the scene's own keys, so nothing is duplicated and
 *      there is no bidirectional drift to reconcile.
 *
 *    Write rules: link with `custom_fields.partial` (merges, never clobbers
 *    AudioMeta / AudioLyrics / RelatedScenes), unlink with `custom_fields.remove`
 *    — NOT_NULL is `TRIM(value) != ''`, so an emptied value reads as absent but
 *    still leaves a row behind. Field names are capped at 64 characters and may
 *    not carry leading or trailing whitespace.
 */
(function (root) {
  "use strict";

  var FILE_EXTENSION_PATTERN = /^[A-Za-z0-9]{1,5}$/;
  var LINK_PREFIX = "BGM_";
  var LINK_VALUE = "1";
  var LINK_ID_PATTERN = /^[1-9][0-9]*$/;
  var MAX_FIELD_NAME_LENGTH = 64;

  // ── Scene labels ──────────────────────────────────────────────────────

  // Backslash-normalized split, so a Windows path (`D:\Music\01.flac`) yields
  // the same segments as a POSIX one. A bare `lastIndexOf("/")` on a Windows
  // path returns -1 and turns the whole path into a single segment.
  function splitPath(target) {
    if (!target) return [];
    return String(target).replace(/\\/g, "/").split("/");
  }

  function getBaseName(value) {
    var parts = splitPath(value);
    return parts.length ? parts[parts.length - 1] || "" : "";
  }

  // Only strip when the tail looks like an extension, so a title such as
  // "Op. 27 No. 2" keeps its dots.
  function stripFileExtension(name) {
    if (!name) return "";
    var dot = name.lastIndexOf(".");
    if (dot <= 0) return name;
    if (!FILE_EXTENSION_PATTERN.test(name.substring(dot + 1))) return name;
    return name.substring(0, dot);
  }

  function getSceneDisplayName(scene) {
    var file = scene && scene.files && scene.files[0];
    var fromFile = stripFileExtension(getBaseName(file && file.path));
    if (fromFile) return fromFile;
    return stripFileExtension(getBaseName(scene && scene.title)) || "Audio";
  }

  function formatDuration(seconds) {
    if (seconds === null || seconds === undefined || seconds === "") return "";
    var total = Math.floor(Number(seconds));
    if (!isFinite(total) || total < 0) return "";
    var hours = Math.floor(total / 3600);
    var minutes = Math.floor((total % 3600) / 60);
    var secs = total % 60;
    var pad = function (n) { return (n < 10 ? "0" : "") + n; };
    if (hours > 0) return hours + ":" + pad(minutes) + ":" + pad(secs);
    return minutes + ":" + pad(secs);
  }

  // ── Audio detection ───────────────────────────────────────────────────

  // Same predicate as AudioSupportHook.js: an audio-only file has no video
  // stream, so `video_codec` is empty and `width` is 0. A scene with no files
  // at all is not audio — the scan can fire before the file is attached.
  function isAudioScene(scene) {
    var files = scene && scene.files;
    if (!files || !files.length) return false;
    var primary = files[0];
    var codec = primary.video_codec;
    var width = primary.width;
    return (
      codec === undefined ||
      codec === null ||
      codec === "" ||
      width === 0 ||
      width === null ||
      width === undefined
    );
  }

  // ── Link keys ─────────────────────────────────────────────────────────

  // Canonical ids only: a scene id is a positive integer, and "06432" must not
  // become a second key for scene 6432 — a reverse lookup on `BGM_6432` would
  // never find it, and the link would look like it had been deleted.
  function normalizeId(id) {
    if (id === undefined || id === null) return null;
    var value = String(id).trim();
    return LINK_ID_PATTERN.test(value) ? value : null;
  }

  // `linkKey(6432)` -> `"BGM_6432"`; null for anything that is not a positive
  // integer id, so a malformed key can never be written to the database.
  function linkKey(audioSceneId) {
    var id = normalizeId(audioSceneId);
    if (id === null) return null;
    var key = LINK_PREFIX + id;
    return key.length <= MAX_FIELD_NAME_LENGTH ? key : null;
  }

  // Inverse of linkKey. Returns the audio scene id as a string, or null when
  // the key is not one of ours.
  function parseLinkKey(key) {
    if (typeof key !== "string") return null;
    if (key.indexOf(LINK_PREFIX) !== 0) return null;
    return normalizeId(key.substring(LINK_PREFIX.length));
  }

  // Every audio scene id linked from one scene's `custom_fields`, ascending by
  // numeric id so the list order is stable across renders.
  function linkedAudioIds(customFields) {
    if (!customFields || typeof customFields !== "object") return [];
    var ids = [];
    var seen = {};
    var keys = Object.keys(customFields);
    for (var i = 0; i < keys.length; i++) {
      var id = parseLinkKey(keys[i]);
      if (id === null || seen[id]) continue;
      seen[id] = true;
      ids.push(id);
    }
    ids.sort(function (a, b) { return Number(a) - Number(b); });
    return ids;
  }

  function isLinked(customFields, audioSceneId) {
    var key = linkKey(audioSceneId);
    if (!key || !customFields || typeof customFields !== "object") return false;
    return Object.prototype.hasOwnProperty.call(customFields, key);
  }

  // `{ add, remove }` for turning one id list into another, both as strings.
  function diffLinkIds(currentIds, nextIds) {
    var current = {};
    var next = {};
    var i;
    for (i = 0; i < (currentIds || []).length; i++) current[String(currentIds[i])] = true;
    for (i = 0; i < (nextIds || []).length; i++) next[String(nextIds[i])] = true;
    var add = [];
    var remove = [];
    for (i = 0; i < (nextIds || []).length; i++) {
      var nid = String(nextIds[i]);
      if (!current[nid] && add.indexOf(nid) < 0) add.push(nid);
    }
    for (i = 0; i < (currentIds || []).length; i++) {
      var cid = String(currentIds[i]);
      if (!next[cid] && remove.indexOf(cid) < 0) remove.push(cid);
    }
    return { add: add, remove: remove };
  }

  // ── GraphQL inputs ────────────────────────────────────────────────────

  // SceneUpdateInput that links audio scenes to a video scene. `partial` merges,
  // so AudioMeta / AudioLyrics / RelatedScenes on the same scene survive.
  function linkInput(sceneId, audioSceneIds) {
    var partial = {};
    var ids = audioSceneIds || [];
    for (var i = 0; i < ids.length; i++) {
      var key = linkKey(ids[i]);
      if (key) partial[key] = LINK_VALUE;
    }
    if (!Object.keys(partial).length) return null;
    return {
      id: String(sceneId),
      custom_fields: { partial: partial },
    };
  }

  // SceneUpdateInput that unlinks. `remove` deletes the rows; writing `""`
  // instead would satisfy `TRIM(value) != ''` as absent but leave the row.
  function unlinkInput(sceneId, audioSceneIds) {
    var keys = [];
    var ids = audioSceneIds || [];
    for (var i = 0; i < ids.length; i++) {
      var key = linkKey(ids[i]);
      if (key && keys.indexOf(key) < 0) keys.push(key);
    }
    if (!keys.length) return null;
    return {
      id: String(sceneId),
      custom_fields: { remove: keys },
    };
  }

  // SceneFilterType answering "which scenes use this audio". NOT_NULL is
  // `TRIM(value) != ''` on an inner join on the key, so it is exact and needs
  // no value at all.
  function reverseSceneFilter(audioSceneId) {
    var key = linkKey(audioSceneId);
    if (!key) return null;
    return {
      custom_fields: [{ field: key, modifier: "NOT_NULL" }],
    };
  }

  function withPathSearch(filter, term) {
    var value = typeof term === "string" ? term.trim() : "";
    if (value) {
      // `path` INCLUDES is a LIKE on the file path. Stash leaves audio titles
      // empty, so a title search would miss almost every track; the settings
      // page filters on the same label for the same reason.
      filter.path = { value: value, modifier: "INCLUDES" };
    }
    return filter;
  }

  // Audio-only scenes, optionally narrowed by a path substring.
  function audioSceneFilter(term) {
    return withPathSearch(
      { video_codec: { value: "", modifier: "EQUALS" } },
      term
    );
  }

  // Everything that has a video stream, optionally narrowed by a path substring.
  function videoSceneFilter(term) {
    return withPathSearch(
      { video_codec: { value: "", modifier: "NOT_EQUALS" } },
      term
    );
  }

  // --- embedded cover extraction (settings page) --------------------------

  /**
   * Where to read a scene's file from when looking for embedded art.
   *
   * `paths.stream` is Stash's own stream URL and already carries the `?apikey=`
   * an authenticated install needs — it is the same URL the inline player
   * plays. Building "/scene/<id>/stream" by hand, which is what the extractor
   * used to do, answers 401 on those installs. The hand-built path survives
   * only for a scene object with no `paths` at all, and `fallback` says so.
   */
  function coverStreamUrl(scene) {
    if (scene && scene.paths && scene.paths.stream) {
      return { url: scene.paths.stream, fallback: false };
    }
    var id = scene && scene.id;
    if (id === undefined || id === null || id === "") return { url: "", fallback: true };
    return { url: "/scene/" + encodeURIComponent(String(id)) + "/stream", fallback: true };
  }

  /**
   * What one jsmediatags attempt came to.
   *
   * The library reports "the request failed" and "this file has no tag I can
   * read" through the same callback shape, and the extractor used to fold both
   * into "no embedded art" — so a 401 on an API-key install was reported as a
   * library without covers, and the reason was lost. Only two outcomes are
   * about the file (`noart`, `unsupported`); the rest carry the reason a
   * request failed.
   */
  function coverOutcomeFromError(err) {
    var type = err && err.type;
    var status = err && err.xhr && typeof err.xhr.status === "number" ? err.xhr.status : 0;

    if (type === "xhr") {
      if (status === 401 || status === 403) return { outcome: "unauthorized", detail: "HTTP " + status };
      if (!status) return { outcome: "network", detail: "the request did not reach the server" };
      return { outcome: "http", detail: "HTTP " + status };
    }
    // "No suitable tag reader" — the container is not ID3, MP4 or FLAC.
    if (type === "tagFormat") return { outcome: "unsupported", detail: "no tag jsmediatags can read" };

    var info = err && (err.info || err.message);
    if (!info && typeof err === "string") info = err;
    return { outcome: "parse", detail: info ? String(info) : "unreadable tag data" };
  }

  /**
   * The sentence the Covers tab ends with. Every outcome is counted on its own
   * so "12 had no embedded art" can never stand in for "12 were refused by the
   * server": the first is a fact about the library, the second is a fact about
   * how the request was made.
   *
   * `stats` keys: total, cover, noart, unsupported, unauthorized, network,
   * http, parse, write, fallback.
   */
  function coverSummary(stats) {
    var s = stats || {};
    var total = s.total || 0;
    var extracted = s.cover || 0;
    var parts = [
      "Extracted " + extracted + " cover" + (extracted === 1 ? "" : "s") +
        " from " + total + " scene" + (total === 1 ? "" : "s") + ".",
    ];
    if (s.noart) parts.push(s.noart + " had no embedded art.");
    if (s.unsupported) {
      parts.push(
        s.unsupported + (s.unsupported === 1 ? " is a format" : " are formats") +
          " jsmediatags cannot read (e.g. OGG)."
      );
    }
    if (s.unauthorized) {
      parts.push(
        s.unauthorized + (s.unauthorized === 1 ? " was" : " were") +
          " refused by the server (HTTP 401/403): the stream URL was not accepted."
      );
    }
    if (s.network) parts.push(s.network + " could not reach the server.");
    if (s.http) parts.push(s.http + " answered with an error status.");
    if (s.parse) parts.push(s.parse + " could not be parsed.");
    if (s.write) parts.push(s.write + " could not be saved as a cover.");
    if (s.fallback) {
      parts.push(s.fallback + " used a hand-built stream path because the scene carried no paths.stream.");
    }
    return parts.join(" ");
  }

  root.AudioSupportShared = {
    LINK_PREFIX: LINK_PREFIX,
    LINK_VALUE: LINK_VALUE,
    MAX_FIELD_NAME_LENGTH: MAX_FIELD_NAME_LENGTH,
    splitPath: splitPath,
    getBaseName: getBaseName,
    stripFileExtension: stripFileExtension,
    getSceneDisplayName: getSceneDisplayName,
    formatDuration: formatDuration,
    isAudioScene: isAudioScene,
    linkKey: linkKey,
    parseLinkKey: parseLinkKey,
    linkedAudioIds: linkedAudioIds,
    isLinked: isLinked,
    diffLinkIds: diffLinkIds,
    linkInput: linkInput,
    unlinkInput: unlinkInput,
    reverseSceneFilter: reverseSceneFilter,
    audioSceneFilter: audioSceneFilter,
    videoSceneFilter: videoSceneFilter,
    coverStreamUrl: coverStreamUrl,
    coverOutcomeFromError: coverOutcomeFromError,
    coverSummary: coverSummary,
  };
})(typeof window !== "undefined" ? window : this);
