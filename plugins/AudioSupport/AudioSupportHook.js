var TAG_NAME = "Audio";

function main() {
    // Hook call: Scene.Create.Post
    if (input.Args.hookContext !== undefined) {
        try {
            return handleHook();
        } catch (err) {
            return { Error: err.toString() };
        }
    }

    // Manual task call
    if (input.Args.mode !== undefined) {
        try {
            if (input.Args.mode === "tagAll") {
                return handleTagAll();
            }
            if (input.Args.mode === "generateVideo") {
                return handleGenerateVideo();
            }
            if (input.Args.mode === "cleanLinks") {
                return handleCleanLinks();
            }
        } catch (err) {
            return { Error: err.toString() };
        }
        return { Output: "ok" };
    }

    return { Output: "no action" };
}

// ---------------------------------------------------------------------------
// Shared helpers (used by both handleHook and handleTagAll)
// ---------------------------------------------------------------------------

// Audio-only detection: video_codec is empty/undefined OR width is 0/null.
function isAudioScene(scene) {
    var files = scene.files;
    if (files === undefined || files === null || files.length === 0) {
        return false;
    }
    var primaryFile = files[0];
    var codec = primaryFile.video_codec;
    var width = primaryFile.width;
    return codec === undefined || codec === null || codec === "" || width === 0 || width === null || width === undefined;
}

// Collect existing tag ids from a scene.
function collectTagIds(scene) {
    var ids = [];
    if (scene.tags === undefined || scene.tags === null) {
        return ids;
    }
    for (var i = 0; i < scene.tags.length; i++) {
        ids.push(scene.tags[i].id);
    }
    return ids;
}

// Apply the Audio tag to a scene via SceneUpdate.
function tagScene(sceneId, tagIds) {
    var mutation = "\
mutation SceneUpdate($input: SceneUpdateInput!) {\
  sceneUpdate(input: $input) {\
    id\
  }\
}";
    var updateVariables = {
        input: {
            id: sceneId,
            tag_ids: tagIds
        }
    };
    gql.Do(mutation, updateVariables);
}

// Write audio metadata (codec, bit_rate, duration) to custom_fields.AudioMeta.
function writeAudioMeta(sceneId, primaryFile) {
    var meta = {
        audio_codec: primaryFile.audio_codec,
        bit_rate: primaryFile.bit_rate,
        duration: primaryFile.duration
    };
    var metaJson = JSON.stringify(meta);
    var mutation = "\
mutation SceneUpdate($input: SceneUpdateInput!) {\
  sceneUpdate(input: $input) {\
    id\
  }\
}";
    var updateVariables = {
        input: {
            id: sceneId,
            custom_fields: {
                partial: {
                    AudioMeta: metaJson
                }
            }
        }
    };
    gql.Do(mutation, updateVariables);
    log.Info("AudioSupport: wrote AudioMeta for scene " + sceneId);
}

function handleHook() {
    var sceneId = input.Args.hookContext.id;

    // Query the scene
    var query = "\
query FindScene($id: ID!) {\
  findScene(id: $id) {\
    id\
    title\
    files {\
      video_codec\
      width\
      duration\
      audio_codec\
      bit_rate\
    }\
    tags {\
      id\
      name\
    }\
  }\
}";

    var variables = { id: sceneId };
    var result = gql.Do(query, variables);
    var scene = result.findScene;

    if (scene === undefined || scene === null) {
        return { Output: "scene not found" };
    }

    if (!isAudioScene(scene)) {
        return { Output: "not audio" };
    }

    // Find or create the Audio tag
    var audioTagId = getOrCreateTag();

    // Check if scene already has the Audio tag
    var existingTagIds = collectTagIds(scene);
    var alreadyTagged = existingTagIds.indexOf(audioTagId) !== -1;

    if (!alreadyTagged) {
        // Add the Audio tag
        existingTagIds.push(audioTagId);
        tagScene(sceneId, existingTagIds);
        log.Info("AudioSupport: tagged scene " + sceneId + " as audio");
    } else {
        log.Info("AudioSupport: scene " + sceneId + " already has Audio tag");
    }

    // Write audio metadata for all audio scenes (even if already tagged)
    var primaryFile = scene.files[0];
    writeAudioMeta(sceneId, primaryFile);
    return { Output: alreadyTagged ? "already tagged" : "tagged" };
}

function handleTagAll() {
    var audioTagId = getOrCreateTag();
    var taggedCount = 0;
    var page = 1;
    var perPage = 500;
    var hasMore = true;

    while (hasMore) {
        var query = "\
query FindScenes($filter: FindFilterType) {\
  findScenes(filter: $filter) {\
    count\
    scenes {\
      id\
      files {\
        video_codec\
        width\
        duration\
        audio_codec\
        bit_rate\
      }\
      tags {\
        id\
        name\
      }\
    }\
  }\
}";

        var variables = {
            filter: {
                per_page: perPage,
                page: page
            }
        };

        var result = gql.Do(query, variables);
        var findScenes = result.findScenes;
        var scenes = findScenes.scenes;
        var total = findScenes.count;

        if (scenes === undefined || scenes === null || scenes.length === 0) {
            hasMore = false;
            break;
        }

        for (var i = 0; i < scenes.length; i++) {
            var scene = scenes[i];
            var sceneId = scene.id;

            if (!isAudioScene(scene)) {
                continue;
            }

            // Check if already tagged
            var existingTagIds = collectTagIds(scene);
            var alreadyTagged = existingTagIds.indexOf(audioTagId) !== -1;

            if (!alreadyTagged) {
                // Tag the scene
                existingTagIds.push(audioTagId);
                tagScene(sceneId, existingTagIds);
                taggedCount++;
                log.Info("AudioSupport: processing scene " + (taggedCount) + " of " + total);
            }

            // Write audio metadata for all audio scenes (even if already tagged)
            var primaryFile = scene.files[0];
            writeAudioMeta(sceneId, primaryFile);
        }

        // Check if we've processed all pages
        if (scenes.length < perPage) {
            hasMore = false;
        } else {
            page++;
        }
    }

    log.Info("AudioSupport: tagged " + taggedCount + " scenes total");
    return { Output: "tagged " + taggedCount + " scenes" };
}

function getOrCreateTag() {
    var existingId = findTagIdByName(TAG_NAME);
    if (existingId !== null) {
        log.Info("AudioSupport: found existing Audio tag");
        return existingId;
    }

    // Create the Audio tag
    log.Info("AudioSupport: creating new Audio tag");

    var mutation = "\
mutation tagCreate($input: TagCreateInput!) {\
  tagCreate(input: $input) {\
    id\
  }\
}";

    var variables = {
        input: {
            name: TAG_NAME
        }
    };

    var result = gql.Do(mutation, variables);
    log.Info("AudioSupport: created Audio tag with id " + result.tagCreate.id);
    return result.tagCreate.id;
}

// Look up a tag id by exact name. Returns null when the tag does not exist.
// Read-only on purpose: callers that must not create tags (the generate task)
// use this instead of getOrCreateTag.
function findTagIdByName(name) {
    var query = "\
query {\
  allTags {\
    id\
    name\
  }\
}";

    var result = gql.Do(query);
    var allTags = result.allTags;

    if (allTags === undefined || allTags === null) {
        return null;
    }

    for (var i = 0; i < allTags.length; i++) {
        if (allTags[i].name === name) {
            return allTags[i].id;
        }
    }

    return null;
}

// ---------------------------------------------------------------------------
// Generate for video scenes (skips audio-tagged scenes)
// ---------------------------------------------------------------------------
//
// Stash's built-in Generate task walks every scene, including the audio-only
// scenes this plugin creates by adding audio extensions to videoExtensions.
// Those files have no video stream, so preview/sprite/phash/cover generation
// fails and logs errors. The built-in task takes either an explicit scene id
// list or "everything" - it has no tag filter and no plugin hook - so a plugin
// cannot stop it. The workaround is to queue the same generate options for the
// video scenes only, which is what this task does.
//
// The whole selection goes into a single metadataGenerate call: the resolver
// creates one job per call, so splitting the ids into batches (as an earlier
// version did) showed up as several generate tasks running back to back in
// Settings > Tasks. Previews are the only subtask enabled by default, because
// previews are the one that failed on audio scenes; the rest stay opt-in.
//
// Audio scenes are identified two ways, because neither is sufficient alone:
//
// - The server-side tag filter narrows the paged query and is what keeps a
//   5500-scene library down to a few pages.
// - A per-file probe catches scenes the tag misses. Scene.Create.Post fires
//   while the scan is still attaching the file, so a scene created in the same
//   second as a generate run can reach this task untagged; probe results are
//   authoritative, tags are a cache.
//
// Probe-detected audio scenes are tagged on the way through (the task already
// knows they are audio) so the next run excludes them server-side. Scenes that
// were never tagged and are never probed are still queued, which is why the
// task also reports what it healed.
//
// Transcodes are never requested. An audio-only file has no video stream, so
// Stash's transcode task "succeeds" and writes a blank video, wasting disk and
// time; there is no useful transcode target for audio.

var GENERATE_SCENE_PAGE_SIZE = 500;
var GENERATE_COLLECT_PROGRESS = 0.5;
// Healing is a side effect, not the job. Past this many untagged audio scenes,
// "Tag all audio scenes" is the right tool and this task only excludes them.
var GENERATE_MAX_AUTO_TAG = 500;

var GENERATE_SCENES_QUERY = "\
query AudioSupportGenerateScenes($filter: FindFilterType, $scene_filter: SceneFilterType) {\
  findScenes(filter: $filter, scene_filter: $scene_filter) {\
    count\
    scenes {\
      id\
      tags {\
        id\
      }\
      files {\
        video_codec\
        width\
      }\
    }\
  }\
}";

var GENERATE_MUTATION = "\
mutation AudioSupportMetadataGenerate($input: GenerateMetadataInput!) {\
  metadataGenerate(input: $input)\
}";

function asBool(value, fallback) {
    if (value === undefined || value === null) {
        return fallback;
    }
    if (typeof value === "boolean") {
        return value;
    }
    if (typeof value === "number") {
        return value !== 0;
    }
    if (typeof value === "string") {
        var lowered = value.toLowerCase();
        if (lowered === "true" || lowered === "1") {
            return true;
        }
        if (lowered === "false" || lowered === "0") {
            return false;
        }
    }
    return fallback;
}

// Paginate findScenes with the audio tag excluded and collect the scene ids,
// dropping anything the file probe says is audio-only. Returns the ids plus the
// audio scenes that were missing the tag, so the caller can heal them.
function collectVideoSceneIds(tagId) {
    var ids = [];
    var untagged = [];
    var taggedSkipped = 0;
    var page = 1;
    var total = 0;
    var more = true;

    while (more) {
        var result = gql.Do(GENERATE_SCENES_QUERY, {
            filter: { per_page: GENERATE_SCENE_PAGE_SIZE, page: page },
            scene_filter: {
                tags: { value: [tagId], modifier: "EXCLUDES" }
            }
        });

        var findScenes = result.findScenes;
        if (findScenes === undefined || findScenes === null) {
            more = false;
            break;
        }

        if (page === 1 && findScenes.count !== undefined && findScenes.count !== null) {
            total = findScenes.count;
        }

        var scenes = findScenes.scenes;
        if (scenes === undefined || scenes === null || scenes.length === 0) {
            more = false;
            break;
        }

        for (var i = 0; i < scenes.length; i++) {
            var scene = scenes[i];

            // Already tagged: the server-side filter should have removed these,
            // but a stale page can still surface them.
            if (hasTag(scene, tagId)) {
                taggedSkipped++;
                continue;
            }

            if (isAudioScene(scene)) {
                untagged.push({ id: scene.id, tagIds: collectTagIds(scene) });
                continue;
            }

            ids.push(scene.id);
        }

        if (total > 0) {
            log.Progress(GENERATE_COLLECT_PROGRESS * (ids.length / total));
        }

        if (scenes.length < GENERATE_SCENE_PAGE_SIZE) {
            more = false;
        } else {
            page++;
        }
    }

    log.Info("AudioSupport: collected " + ids.length + " video scene(s), skipped " + (taggedSkipped + untagged.length) + " audio scene(s)");
    return { ids: ids, untagged: untagged, taggedSkipped: taggedSkipped };
}

// True when the scene already carries the given tag id.
function hasTag(scene, tagId) {
    if (scene.tags === undefined || scene.tags === null) {
        return false;
    }
    for (var i = 0; i < scene.tags.length; i++) {
        if (scene.tags[i].id === tagId) {
            return true;
        }
    }
    return false;
}

// Add the audio tag to scenes the probe identified but the tag misses.
function tagUntaggedAudio(entries, tagId) {
    var limit = entries.length;
    if (limit > GENERATE_MAX_AUTO_TAG) {
        limit = GENERATE_MAX_AUTO_TAG;
    }

    var tagged = 0;
    for (var i = 0; i < limit; i++) {
        var ids = entries[i].tagIds.slice();
        ids.push(tagId);
        tagScene(entries[i].id, ids);
        tagged++;
    }

    if (tagged > 0) {
        log.Info("AudioSupport: tagged " + tagged + " audio scene(s) that were missing the tag");
    }
    if (entries.length > limit) {
        log.Warn("AudioSupport: " + (entries.length - limit) + " more audio scene(s) need tagging - run 'Tag all audio scenes'");
    }
    return tagged;
}

// One metadataGenerate call for every scene id. Stash turns each call into a
// single job, so batching the ids would show up as N generate tasks running
// one after another in the queue. The id list is the only selection channel
// the API offers (GenerateMetadataInput has no tag criterion), and a few
// thousand ids is a small mutation payload.
function queueGenerate(ids, options) {
    gql.Do(GENERATE_MUTATION, {
        input: {
            sceneIDs: ids,
            sprites: options.sprites,
            previews: options.previews,
            phashes: options.phashes,
            markers: options.markers,
            covers: options.covers,
            overwrite: options.overwrite,
            transcodes: false
        }
    });

    log.Progress(1);
    log.Info("AudioSupport: queued generate for " + ids.length + " scene(s)");
    return ids.length;
}

function handleGenerateVideo() {
    var args = input.Args || {};

    // Previews only by default: previews are what the built-in task choked on
    // for audio scenes, and the other subtasks are expensive on a large
    // library. Any of them can still be requested explicitly.
    var options = {
        sprites: asBool(args.sprites, false),
        previews: asBool(args.previews, true),
        phashes: asBool(args.phashes, false),
        markers: asBool(args.markers, false),
        covers: asBool(args.covers, false),
        overwrite: asBool(args.overwrite, false)
    };
    var dryRun = asBool(args.dryRun, false);

    if (asBool(args.transcodes, false)) {
        log.Warn("AudioSupport: ignoring transcodes - Stash would write a blank video for audio-only scenes");
    }

    if (!options.sprites && !options.previews && !options.phashes && !options.markers && !options.covers) {
        return { Error: "no generate option selected (previews, sprites, phashes, markers or covers)" };
    }

    var tagName = (typeof args.tagName === "string" && args.tagName.length > 0) ? args.tagName : TAG_NAME;
    var tagId = findTagIdByName(tagName);
    if (tagId === null) {
        // Never fall back to "all scenes": that would reintroduce the errors.
        return { Error: "audio tag '" + tagName + "' does not exist - run 'Tag all audio scenes' first" };
    }

    var collected = collectVideoSceneIds(tagId);
    var skipped = collected.taggedSkipped + collected.untagged.length;

    if (collected.ids.length === 0) {
        // Nothing to generate, but the tag gaps we found are still worth fixing.
        if (!dryRun && collected.untagged.length > 0) {
            tagUntaggedAudio(collected.untagged, tagId);
        }
        log.Info("AudioSupport: no video scenes to generate");
        return { Output: "no video scenes to generate (skipped " + skipped + " audio scene(s))" };
    }

    if (dryRun) {
        log.Info("AudioSupport: dry run - would queue " + collected.ids.length + " scene(s)");
        return {
            Output: "dry run: would queue " + collected.ids.length + " scene(s), skip " + skipped + " audio scene(s)"
        };
    }

    // Heal before queueing: the probe already proved these are audio, so
    // tagging them is free and shrinks the next run's work.
    if (collected.untagged.length > 0) {
        tagUntaggedAudio(collected.untagged, tagId);
    }

    var queued = queueGenerate(collected.ids, options);
    var summary = "queued generate for " + queued + " scene(s) in one job, skipped " + skipped + " audio scene(s)";
    log.Info("AudioSupport: " + summary);
    return { Output: summary };
}

// ---------------------------------------------------------------------------
// Soundtrack link cleanup
// ---------------------------------------------------------------------------
//
// Links live on the VIDEO scene as custom_fields["BGM_<audioSceneId>"] = "1"
// (see AudioSupportShared.js for why one key per target and never a JSON list).
// Deleting or re-scanning an audio scene leaves those keys behind, and nothing
// in Stash cleans them up, so this task removes the ones whose target is gone.
//
// It has to scan every scene: a custom field can be filtered by exact name
// only, so there is no "has any BGM_ key" query. 500 scenes per page keeps it
// to a dozen requests on a 6k library, and custom_fields is a small map.

var LINK_PREFIX = "BGM_";
var LINK_TARGET_CHUNK = 40;

function isLinkKey(key) {
    return typeof key === "string" &&
        key.length > LINK_PREFIX.length &&
        key.indexOf(LINK_PREFIX) === 0;
}

// The audio scene id a key points at, or null when the key is malformed
// (e.g. "BGM_abc"). Malformed keys are removed too - they can never resolve.
function linkTargetId(key) {
    var id = key.substring(LINK_PREFIX.length);
    // Canonical ids only (positive integer, no leading zeros), matching
    // AudioSupportShared.normalizeId — anything else can never resolve to a
    // scene, so it is treated as malformed and removed.
    if (!/^[1-9][0-9]*$/.test(id)) {
        return null;
    }
    return id;
}

// Which of these scene ids still exist, and which of them are audio-only.
// findScene has no "in" form (IntCriterionInput takes a single Int), so the
// ids are batched as aliased fields in one request per chunk.
function resolveLinkTargets(ids) {
    var existing = {};
    var audio = {};
    for (var start = 0; start < ids.length; start += LINK_TARGET_CHUNK) {
        var chunk = ids.slice(start, start + LINK_TARGET_CHUNK);
        var fields = [];
        for (var i = 0; i < chunk.length; i++) {
            fields.push('s' + i + ': findScene(id: "' + chunk[i] + '") { id files { video_codec width } }');
        }
        var query = "query AudioSupportLinkTargets { " + fields.join(" ") + " }";
        var result = gql.Do(query, {});
        for (var j = 0; j < chunk.length; j++) {
            var node = result["s" + j];
            if (node === undefined || node === null) {
                continue;
            }
            var nodeId = String(node.id);
            existing[nodeId] = true;
            if (isAudioScene(node)) {
                audio[nodeId] = true;
            }
        }
    }
    return { existing: existing, audio: audio };
}

function removeCustomFields(sceneId, keys) {
    var mutation = "\
mutation SceneUpdate($input: SceneUpdateInput!) {\
  sceneUpdate(input: $input) {\
    id\
  }\
}";
    gql.Do(mutation, {
        input: {
            id: sceneId,
            custom_fields: {
                remove: keys
            }
        }
    });
}

function handleCleanLinks() {
    var args = input.Args || {};
    var dryRun = asBool(args.dryRun, false);

    var page = 1;
    var perPage = 500;
    var hasMore = true;
    var total = 0;
    var scanned = 0;
    var holders = [];
    var targetIds = [];

    while (hasMore) {
        var query = "\
query FindScenes($filter: FindFilterType) {\
  findScenes(filter: $filter) {\
    count\
    scenes {\
      id\
      custom_fields\
    }\
  }\
}";
        var result = gql.Do(query, { filter: { per_page: perPage, page: page } });
        var findScenes = result.findScenes;
        var scenes = findScenes.scenes;
        total = findScenes.count;

        if (scenes === undefined || scenes === null || scenes.length === 0) {
            break;
        }

        for (var i = 0; i < scenes.length; i++) {
            var scene = scenes[i];
            var fields = scene.custom_fields;
            if (fields === undefined || fields === null) {
                continue;
            }
            var keys = [];
            for (var key in fields) {
                if (!isLinkKey(key)) {
                    continue;
                }
                keys.push(key);
                var targetId = linkTargetId(key);
                if (targetId !== null && targetIds.indexOf(targetId) < 0) {
                    targetIds.push(targetId);
                }
            }
            if (keys.length > 0) {
                holders.push({ id: String(scene.id), keys: keys });
            }
        }

        scanned += scenes.length;
        if (total > 0) {
            log.Progress(Math.min(scanned / total, 0.9));
        }

        if (scenes.length < perPage) {
            hasMore = false;
        } else {
            page++;
        }
    }

    if (holders.length === 0) {
        log.Info("AudioSupport: no soundtrack links found in " + scanned + " scene(s)");
        return { Output: "no soundtrack links found (" + scanned + " scenes scanned)" };
    }

    var resolved = resolveLinkTargets(targetIds);
    var removedKeys = 0;
    var touchedScenes = 0;
    var nonAudio = 0;

    for (var h = 0; h < holders.length; h++) {
        var holder = holders[h];
        var dangling = [];
        for (var k = 0; k < holder.keys.length; k++) {
            var linkKey = holder.keys[k];
            var id = linkTargetId(linkKey);
            if (id === null) {
                dangling.push(linkKey);
                continue;
            }
            if (!resolved.existing[id]) {
                dangling.push(linkKey);
                continue;
            }
            if (!resolved.audio[id]) {
                // Kept on purpose: the target exists, it just is not audio-only
                // (an mp4 can be linked as a soundtrack). Report it, do not
                // delete someone else's link.
                nonAudio++;
            }
        }

        if (dangling.length === 0) {
            continue;
        }

        removedKeys += dangling.length;
        touchedScenes++;

        if (dryRun) {
            log.Info("AudioSupport: dry run - would remove " + dangling.join(", ") + " from scene " + holder.id);
            continue;
        }

        removeCustomFields(holder.id, dangling);
        log.Info("AudioSupport: removed " + dangling.join(", ") + " from scene " + holder.id);
    }

    log.Progress(1);
    var summary = (dryRun ? "dry run: would remove " : "removed ") +
        removedKeys + " dangling link(s) from " + touchedScenes + " scene(s)";
    if (nonAudio > 0) {
        summary += "; " + nonAudio + " link(s) point at a scene that is not audio-only (kept)";
    }
    log.Info("AudioSupport: " + summary);
    return { Output: summary };
}

var result = main();
result;