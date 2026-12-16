/**
 * Folder Profiles — the backend half.
 *
 * Runs in Stash's Goja runtime (`exec:` in the manifest), so it has `input`,
 * `gql` and `log` and nothing else: no `window`, no `document`, and no way to
 * load `FolderProfilesShared.js`. `normalizePath`, `matchRules` and `planFor`
 * are therefore copied here; `tests/folder-profiles.test.mjs` runs one table of
 * paths through both copies and asserts the answers match, so the duplicate
 * cannot drift silently.
 *
 * Two entry points:
 *
 *   - `Scene.Create.Post` / `Image.Create.Post` / `Gallery.Create.Post` — the
 *     scan hook. Applies the profile for the file's folder to the object the
 *     scanner just created.
 *   - `mode: backfill` — the task, for everything that was scanned before the
 *     rules existed. Dry run by default: a library-wide tag write that nobody
 *     previewed is not a safe default.
 *
 * The write discipline is the whole point of this plugin: `planWrite` returns
 * only the keys that change, and an empty patch means **no mutation at all**.
 * Stash reads `tag_ids: null` as "clear the tags" (verified on v0.32.0), so
 * sending the field unconditionally is what made the plugin this one replaces
 * delete the Audio tag that another `Scene.Create.Post` hook had just written.
 *
 * Names are resolved to ids at write time, case-insensitively, and a name that
 * does not exist is skipped with a warning — never created. A typo should be a
 * log line, not a junk tag in the library.
 *
 * License: AGPL-3.0
 */
var CONFIG_KEY = "FolderProfiles";

// Name → id, for one plugin invocation only. Stash builds a fresh Goja VM per
// call (`jsPluginTask.Start` does `t.vm = javascript.NewVM()`), so nothing here
// survives to the next file — but a backfill run is a single call, and that is
// where the cache earns its keep: a library of 6000 scenes has far fewer
// distinct folder names than scenes.
var nameCache = {};

function main() {
    nameCache = {};

    try {
        if (input.Args && input.Args.hookContext !== undefined) {
            return handleHook();
        }
        if (input.Args && input.Args.mode === "backfill") {
            return handleBackfill();
        }
    } catch (err) {
        return { Error: err.toString() };
    }

    return { Output: "no action" };
}

// ---------------------------------------------------------------------------
// The rules — copied from FolderProfilesShared.js (see the header)
// ---------------------------------------------------------------------------

function normalizePath(value) {
    var path = String(value === undefined || value === null ? "" : value)
        .trim()
        .replace(/\\/g, "/")
        .replace(/\/{2,}/g, "/");
    while (path.length > 1 && path.charAt(path.length - 1) === "/") {
        path = path.slice(0, -1);
    }
    return path.toLowerCase();
}

function pathMatches(normalizedPath, normalizedRule) {
    if (!normalizedRule) {
        return false;
    }
    if (normalizedPath === normalizedRule) {
        return true;
    }
    var prefix = normalizedRule.charAt(normalizedRule.length - 1) === "/" ? normalizedRule : normalizedRule + "/";
    return normalizedPath.indexOf(prefix) === 0;
}

function matchRules(rules, path) {
    var normalizedPath = normalizePath(path);
    var hits = [];
    if (!normalizedPath || !rules) {
        return hits;
    }

    for (var i = 0; i < rules.length; i++) {
        var rule = rules[i];
        if (!rule || rule.enabled === false) {
            continue;
        }
        var paths = rule.paths || [];
        for (var p = 0; p < paths.length; p++) {
            var normalizedRule = normalizePath(paths[p]);
            if (pathMatches(normalizedPath, normalizedRule)) {
                hits.push({ rule: rule, specificity: normalizedRule.length });
                break;
            }
        }
    }

    // Deepest first: the studio comes from the most specific matching rule.
    hits.sort(function (a, b) {
        return b.specificity - a.specificity;
    });
    return hits;
}

function planFor(rules, path) {
    var hits = matchRules(rules, path);
    var plan = { matched: [], tags: [], performers: [], studio: "" };

    for (var i = 0; i < hits.length; i++) {
        var rule = hits[i].rule;
        plan.matched.push(rule.id);
        plan.tags = mergeNames(plan.tags, rule.tags);
        plan.performers = mergeNames(plan.performers, rule.performers);
        if (!plan.studio && rule.studio) {
            plan.studio = rule.studio;
        }
    }

    return plan;
}

/** Case-insensitive union that keeps the first spelling it saw. */
function mergeNames(left, right) {
    var out = (left || []).slice();
    var seen = {};
    for (var i = 0; i < out.length; i++) {
        seen[String(out[i]).toLowerCase()] = true;
    }
    var extra = right || [];
    for (var j = 0; j < extra.length; j++) {
        var name = String(extra[j]).trim();
        if (!name) {
            continue;
        }
        var key = name.toLowerCase();
        if (seen[key]) {
            continue;
        }
        seen[key] = true;
        out.push(name);
    }
    return out;
}

// --- detection (copied from FolderProfilesShared.js, see the header) -------

function pathNames(path, includeFilename) {
    var normalized = String(path === undefined || path === null ? "" : path)
        .replace(/\\/g, "/");
    var parts = normalized.split("/");
    var file = parts.length > 0 ? parts.pop() : "";
    var names = [];
    var seen = {};

    for (var i = parts.length - 1; i >= 0; i--) {
        var folder = String(parts[i] === undefined || parts[i] === null ? "" : parts[i]).trim();
        if (!folder) {
            continue;
        }
        if (/^[a-zA-Z]:$/.test(folder)) {
            continue;
        }
        if (folder === "." || folder === "..") {
            continue;
        }
        var key = folder.toLowerCase();
        if (seen[key]) {
            continue;
        }
        seen[key] = true;
        names.push(folder);
    }

    if (includeFilename) {
        var base = String(file).replace(/\.[^.]+$/, "").trim();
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

function detectFromPath(path, index, options) {
    var opts = options || {};
    var sources = index || {};
    var names = pathNames(path, !!opts.filename);
    var result = { names: names, performerIds: [], studioId: null };

    for (var i = 0; i < names.length; i++) {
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
    if (!map || !Object.prototype.hasOwnProperty.call(map, key)) {
        return null;
    }
    var value = map[key];
    if (value === undefined || value === null || value === "") {
        return null;
    }
    return value;
}

function hasDetection(detect) {
    return !!detect && (!!detect.performers || !!detect.studios);
}

function idKey(value) {
    return String(value === undefined || value === null ? "" : value).trim();
}

function unionIds(existing, add) {
    var ids = [];
    var seen = {};
    var i;

    for (i = 0; i < (existing || []).length; i++) {
        var key = idKey(existing[i]);
        if (!key || seen[key]) {
            continue;
        }
        seen[key] = true;
        ids.push(existing[i]);
    }

    var added = [];
    for (i = 0; i < (add || []).length; i++) {
        var next = idKey(add[i]);
        if (!next || seen[next]) {
            continue;
        }
        seen[next] = true;
        ids.push(add[i]);
        added.push(add[i]);
    }

    return { ids: ids, added: added };
}

function sameIds(a, b) {
    var left = (a || []).map(idKey).sort();
    var right = (b || []).map(idKey).sort();
    if (left.length !== right.length) {
        return false;
    }
    for (var i = 0; i < left.length; i++) {
        if (left[i] !== right[i]) {
            return false;
        }
    }
    return true;
}

/**
 * Only the keys that change. An absent key is the only way to tell Stash
 * "leave this field alone" — see the header.
 */
function planWrite(stored, wanted, options) {
    var source = stored || {};
    var target = wanted || {};
    var opts = options || {};
    var patch = {};

    var tags = unionIds(source.tagIds, target.tagIds);
    if (tags.added.length > 0) {
        patch.tag_ids = tags.ids;
    }

    var performers = target.performerIds || [];
    if (opts.overwritePerformers) {
        if (performers.length > 0 && !sameIds(source.performerIds, performers)) {
            patch.performer_ids = performers.slice();
        }
    } else {
        var merged = unionIds(source.performerIds, performers);
        if (merged.added.length > 0) {
            patch.performer_ids = merged.ids;
        }
    }

    var studioId = idKey(target.studioId);
    if (studioId && studioId !== idKey(source.studioId)) {
        if (opts.overwriteStudio || !idKey(source.studioId)) {
            patch.studio_id = studioId;
        }
    }

    return patch;
}

function isEmptyPatch(patch) {
    return !patch || Object.keys(patch).length === 0;
}

// ---------------------------------------------------------------------------
// GraphQL
// ---------------------------------------------------------------------------

// The field lists are shared between the by-id query and the page query: the
// two drifting apart is how a backfill ends up looking at different data than
// the scan hook. Only the selection differs.
var SCENE_FIELDS = "id files { path } tags { id } performers { id } studio { id }";
var IMAGE_FIELDS = "id visual_files { ... on ImageFile { path } } tags { id } performers { id } studio { id }";
var GALLERY_FIELDS = "id folder { path } files { path } tags { id } performers { id } studio { id }";

/**
 * The scan hook's query: the plugin config and the object in **one** request.
 *
 * Every file in a scan reads the same config, and it used to cost its own round
 * trip per created object — three requests per file became two. The config
 * cannot be cached across files, because Stash builds a fresh Goja VM per call
 * (`jsPluginTask.Start` → `javascript.NewVM()`), which is exactly why it is
 * fetched together with the object instead.
 */
function hookQuery(name, fields) {
    return "query Hook($id: ID!) { configuration { plugins } " + name + "(id: $id) { " + fields + " } }";
}

var LIST_SCENES =
    "query ListScenes($filter: FindFilterType) { findScenes(filter: $filter) { count scenes { " + SCENE_FIELDS + " } } }";
var LIST_IMAGES =
    "query ListImages($filter: FindFilterType) { findImages(filter: $filter) { count images { " + IMAGE_FIELDS + " } } }";
var LIST_GALLERIES =
    "query ListGalleries($filter: FindFilterType) { findGalleries(filter: $filter) { count galleries { " + GALLERY_FIELDS + " } } }";

var SCENE_UPDATE = "\
mutation UpdateScene($input: SceneUpdateInput!) {\
  sceneUpdate(input: $input) { id }\
}";

var IMAGE_UPDATE = "\
mutation UpdateImage($input: ImageUpdateInput!) {\
  imageUpdate(input: $input) { id }\
}";

var GALLERY_UPDATE = "\
mutation UpdateGallery($input: GalleryUpdateInput!) {\
  galleryUpdate(input: $input) { id }\
}";

var LOOKUPS = {
    performers: {
        field: "findPerformers",
        arg: "performer_filter",
        list: "performers",
    },
    studios: {
        field: "findStudios",
        arg: "studio_filter",
        list: "studios",
    },
    tags: {
        field: "findTags",
        arg: "tag_filter",
        list: "tags",
    },
};

var KINDS = {
    scene: {
        hook: hookQuery("findScene", SCENE_FIELDS),
        key: "findScene",
        list: LIST_SCENES,
        listKey: "findScenes",
        listItems: "scenes",
        mutation: SCENE_UPDATE,
        pathOf: function (scene) {
            return firstPath(scene.files);
        },
    },
    image: {
        hook: hookQuery("findImage", IMAGE_FIELDS),
        key: "findImage",
        list: LIST_IMAGES,
        listKey: "findImages",
        listItems: "images",
        mutation: IMAGE_UPDATE,
        pathOf: function (image) {
            return firstPath(image.visual_files);
        },
    },
    gallery: {
        hook: hookQuery("findGallery", GALLERY_FIELDS),
        key: "findGallery",
        list: LIST_GALLERIES,
        listKey: "findGalleries",
        listItems: "galleries",
        mutation: GALLERY_UPDATE,
        pathOf: function (gallery) {
            // A zip gallery has no folder; its path is the archive it was read
            // from, which is what a rule has to match.
            if (gallery.folder && gallery.folder.path) {
                return gallery.folder.path;
            }
            return firstPath(gallery.files);
        },
    },
};

function firstPath(files) {
    if (!files || files.length === 0) {
        return "";
    }
    for (var i = 0; i < files.length; i++) {
        if (files[i] && files[i].path) {
            return files[i].path;
        }
    }
    return "";
}

function idList(items) {
    var ids = [];
    for (var i = 0; i < (items || []).length; i++) {
        if (items[i] && items[i].id !== undefined && items[i].id !== null) {
            ids.push(items[i].id);
        }
    }
    return ids;
}

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

// --- config cleanup (same rules as FolderProfilesShared.js) ----------------
//
// The hook reads the config straight from `configuration { plugins }` and the
// settings page reads it through Shared's `sanitizeConfig`. A hand-edited or
// imported config can hold `tags: "BGM, Music"` or `paths: "x:/!audio"` as
// strings; without the same cleanup the hook would treat "BGM, Music" as a
// list of characters and drop a string path, and the two surfaces would
// disagree about what a rule matches (measured: phase3-engineering.md FP-3).
// Keep this copy in step with Shared's `sanitizeRule` / `sanitizePathList`.

function text(value) {
    if (typeof value === "string") {
        return value;
    }
    if (value === undefined || value === null) {
        return "";
    }
    return String(value);
}

function parseList(value) {
    var raw = Array.isArray(value) ? value : text(value).split(/[\n,]/);
    var out = [];
    var seen = {};
    for (var i = 0; i < raw.length; i += 1) {
        var item = text(raw[i]).trim();
        if (!item) {
            continue;
        }
        var key = item.toLowerCase();
        if (seen[key]) {
            continue;
        }
        seen[key] = true;
        out.push(item);
    }
    return out;
}

function sanitizePath(value) {
    var path = text(value).trim().replace(/\\/g, "/").replace(/\/{2,}/g, "/");
    while (path.length > 1 && path.charAt(path.length - 1) === "/") {
        path = path.slice(0, -1);
    }
    // Keep a drive root readable: `x:` alone reads like a typo, `x:/` does not.
    if (/^[a-zA-Z]:$/.test(path)) {
        path += "/";
    }
    return path;
}

function sanitizePathList(value) {
    var raw = Array.isArray(value) ? value : text(value).split(/[\n,]/);
    var out = [];
    var seen = {};
    for (var i = 0; i < raw.length; i += 1) {
        var path = sanitizePath(raw[i]);
        var key = normalizePath(path);
        if (!key || seen[key]) {
            continue;
        }
        seen[key] = true;
        out.push(path);
    }
    return out;
}

function sanitizeRules(rawRules) {
    var rules = [];
    if (!Array.isArray(rawRules)) {
        return rules;
    }
    for (var i = 0; i < rawRules.length; i += 1) {
        var raw = rawRules[i];
        if (!raw || typeof raw !== "object") {
            continue;
        }
        var paths = sanitizePathList(raw.paths);
        // A rule without a path can never match; keeping it would only make the
        // hook look like it did something.
        if (paths.length === 0) {
            continue;
        }
        // The fallback id uses the rule's original index, exactly as Shared's
        // sanitizeConfig maps before filtering, so both sides number alike.
        rules.push({
            id: text(raw.id).trim() || "rule-" + (i + 1),
            name: text(raw.name).trim(),
            enabled: raw.enabled === undefined ? true : !!raw.enabled,
            paths: paths,
            tags: parseList(raw.tags),
            performers: parseList(raw.performers),
            studio: text(raw.studio).trim(),
        });
    }
    return rules;
}

/** One config parser, used by the standalone read and by the hook's combined query. */
function configFrom(plugins) {
    var raw = (plugins || {})[CONFIG_KEY];
    if (raw === undefined || raw === null) {
        return null;
    }

    // Written by the settings page, so the shape is already right; the cleanup
    // here is for a hand-edited config, and matches Shared's sanitizeConfig so
    // the settings page preview and the scan hook agree on what a rule means.
    var detect = raw.detect && typeof raw.detect === "object" ? raw.detect : {};

    return {
        enabled: raw.enabled === undefined ? true : !!raw.enabled,
        overwriteStudio: !!raw.overwriteStudio,
        overwritePerformers: !!raw.overwritePerformers,
        // Missing `detect` (a v1 config) means on: that is what the plugin is
        // for, and it matches what the settings page shows for a fresh install.
        // `tags` is gone on purpose — detection compares folders with performers
        // and studios only.
        detect: {
            performers: detect.performers === undefined ? true : !!detect.performers,
            studios: detect.studios === undefined ? true : !!detect.studios,
            filename: !!detect.filename,
        },
        rules: sanitizeRules(raw.rules),
    };
}

/** The backfill task's read: one query for the whole run, not one per object. */
function readConfig() {
    var result = gql.Do("query { configuration { plugins } }");
    return configFrom(result.configuration && result.configuration.plugins);
}

// ---------------------------------------------------------------------------
// Name → id
// ---------------------------------------------------------------------------

/**
 * Resolve a batch of (kind, name) pairs in **one** GraphQL request, and cache
 * the answers — misses included, so a folder that matches nothing costs one
 * lookup for the whole run instead of one per file.
 *
 * `modifier: EQUALS` is Stash's own name filter and is case-insensitive
 * (verified on v0.32.0), so a folder `ivy` finds the performer `Ivy` without the
 * fuzzy `q` search — and without the risk that the first fuzzy hit is somebody
 * else. Aliases are deliberately *not* matched: a folder has to carry the
 * entity's own name, which is also what the settings page previews, so the two
 * surfaces cannot disagree about what "matches" means.
 *
 * `ignore_auto_tag` is Stash's own opt-out and is honoured for the same reason
 * Stash's auto-tag honours it: an entity the user excluded from automatic
 * tagging has to stay excluded.
 */
function lookupMany(pairs) {
    var pending = [];
    var seen = {};

    for (var i = 0; i < pairs.length; i += 1) {
        var kind = pairs[i][0];
        var name = String(pairs[i][1] === undefined || pairs[i][1] === null ? "" : pairs[i][1]).trim();
        if (!name || !LOOKUPS[kind]) {
            continue;
        }
        var key = cacheKey(kind, name);
        if (nameCache[key] !== undefined || seen[key]) {
            continue;
        }
        seen[key] = true;
        pending.push({ kind: kind, name: name, key: key });
    }

    if (pending.length === 0) {
        return;
    }

    var definitions = [];
    var variables = {};
    var fields = [];

    for (var p = 0; p < pending.length; p += 1) {
        var spec = LOOKUPS[pending[p].kind];
        var variable = "v" + p;
        variables[variable] = pending[p].name;
        definitions.push("$" + variable + ": String!");
        fields.push(
            "f" + p + ": " + spec.field + "(" + spec.arg + ": { name: { value: $" + variable + ", modifier: EQUALS } }) { " +
                spec.list + " { id ignore_auto_tag } }"
        );
    }

    var query = "query(" + definitions.join(", ") + ") { " + fields.join(" ") + " }";
    var result = gql.Do(query, variables);

    for (var q = 0; q < pending.length; q += 1) {
        var found = result["f" + q];
        var list = (found && found[LOOKUPS[pending[q].kind].list]) || [];
        var usable = null;
        for (var j = 0; j < list.length; j += 1) {
            if (list[j] && !list[j].ignore_auto_tag) {
                usable = list[j].id;
                break;
            }
        }
        nameCache[pending[q].key] = usable;
    }
}

function cacheKey(kind, name) {
    return kind + "\u0000" + String(name).toLowerCase();
}

/**
 * `undefined` means "never looked up", `null` means "looked up, does not exist",
 * an id means found. Conflating the first two is how a caller that forgot to put
 * a name in the batch would report a real tag as missing — and then skip it.
 */
function cachedId(kind, name) {
    return nameCache[cacheKey(kind, name)];
}

/** Read a cached id, looking it up if the batch did not cover it. */
function idOf(kind, name) {
    var id = cachedId(kind, name);
    if (id === undefined) {
        lookupMany([[kind, name]]);
        id = cachedId(kind, name);
    }
    return id === undefined ? null : id;
}

/**
 * A lookup index for `detectFromPath`, built from the cache. Only the names the
 * path actually offers are in it, which is what keeps a scan at one small query
 * per file rather than a whole-library read.
 */
function indexFor(names) {
    var kinds = ["performers", "studios"];
    var index = { performers: {}, studios: {} };

    for (var i = 0; i < names.length; i += 1) {
        var key = names[i].toLowerCase();
        for (var k = 0; k < kinds.length; k += 1) {
            // Only what the batch already resolved: a kind that detection has
            // switched off was never asked about, and must not trigger a lookup.
            var id = cachedId(kinds[k], names[i]);
            if (id !== undefined && id !== null) {
                index[kinds[k]][key] = id;
            }
        }
    }

    return index;
}

/** Rule names → ids, warning once per name the library does not have. */
function ruleIds(plan) {
    var out = { tagIds: [], performerIds: [], studioId: null };
    var i;

    for (i = 0; i < plan.tags.length; i += 1) {
        var tagId = idOf("tags", plan.tags[i]);
        if (tagId === null) {
            log.Warn("FolderProfiles: no tag named '" + plan.tags[i] + "'");
        } else {
            out.tagIds.push(tagId);
        }
    }

    for (i = 0; i < plan.performers.length; i += 1) {
        var performerId = idOf("performers", plan.performers[i]);
        if (performerId === null) {
            log.Warn("FolderProfiles: no performer named '" + plan.performers[i] + "'");
        } else {
            out.performerIds.push(performerId);
        }
    }

    if (plan.studio) {
        out.studioId = idOf("studios", plan.studio);
        if (out.studioId === null) {
            log.Warn("FolderProfiles: no studio named '" + plan.studio + "'");
        }
    }

    return out;
}

function dedupe(ids) {
    var out = [];
    var seen = {};
    for (var i = 0; i < ids.length; i += 1) {
        var key = idKey(ids[i]);
        if (!key || seen[key]) {
            continue;
        }
        seen[key] = true;
        out.push(ids[i]);
    }
    return out;
}

// ---------------------------------------------------------------------------
// Applying a profile
// ---------------------------------------------------------------------------

/**
 * `entity` is optional: the scan hook has only an id and has to fetch, the
 * backfill task already has the row from its page query and passes it in, so a
 * library-wide run costs one query per page instead of one per object.
 */
function apply(kind, id, config, dryRun, entity) {
    var spec = KINDS[kind];
    var item = entity;

    if (!item) {
        // One request carries the config *and* the object — see `hookQuery`.
        // `config` is only passed in by the backfill task, which already has it.
        var result = gql.Do(spec.hook, { id: String(id) });
        if (!config) {
            config = configFrom(result.configuration && result.configuration.plugins);
        }
        item = result[spec.key];
    }

    if (!config) {
        return { status: "not configured" };
    }
    if (!config.enabled) {
        return { status: "disabled" };
    }
    if (config.rules.length === 0 && !hasDetection(config.detect)) {
        return { status: "not configured" };
    }
    if (!item) {
        return { status: "notfound" };
    }

    var path = spec.pathOf(item);
    var detect = config.detect || {};
    var names = pathNames(path, !!detect.filename);
    var plan = planFor(config.rules, path);

    // Every name the path offers *and* every name a rule mentions, in one
    // request: a file costs a single lookup round trip whatever the rules say.
    // Detection only asks about performers and studios — tags are a rule's job.
    var pairs = [];
    var i;
    if (detect.performers !== false) {
        for (i = 0; i < names.length; i++) pairs.push(["performers", names[i]]);
    }
    if (detect.studios !== false) {
        for (i = 0; i < names.length; i++) pairs.push(["studios", names[i]]);
    }
    for (i = 0; i < plan.tags.length; i++) pairs.push(["tags", plan.tags[i]]);
    for (i = 0; i < plan.performers.length; i++) pairs.push(["performers", plan.performers[i]]);
    if (plan.studio) pairs.push(["studios", plan.studio]);

    lookupMany(pairs);

    var detected = hasDetection(detect)
        ? detectFromPath(path, indexFor(names), detect)
        : { performerIds: [], studioId: null };
    var fromRules = ruleIds(plan);

    // A rule wins the studio — it was written for exactly this folder — while
    // performers are a union: the folder name is a hint, the rule is an
    // instruction, and neither should silently drop the other.
    var wanted = {
        tagIds: dedupe(fromRules.tagIds),
        performerIds: dedupe(detected.performerIds.concat(fromRules.performerIds)),
        studioId: fromRules.studioId || detected.studioId,
    };

    if (wanted.tagIds.length === 0 && wanted.performerIds.length === 0 && !wanted.studioId) {
        return { status: "nomatch", path: path };
    }

    var patch = planWrite(
        {
            tagIds: idList(item.tags),
            performerIds: idList(item.performers),
            studioId: item.studio ? item.studio.id : null,
        },
        wanted,
        { overwriteStudio: config.overwriteStudio, overwritePerformers: config.overwritePerformers }
    );

    if (isEmptyPatch(patch)) {
        return { status: "unchanged", path: path };
    }
    if (dryRun) {
        return { status: "would", path: path, patch: patch };
    }

    patch.id = String(id);
    gql.Do(spec.mutation, { input: patch });
    log.Info("FolderProfiles: " + kind + " " + id + " <- " + Object.keys(patch).join(", "));

    return { status: "updated", path: path, patch: patch };
}

function handleHook() {
    var context = input.Args.hookContext || {};
    var type = context.type;
    var id = context.id;

    if (!type || !id) {
        return { Output: "no hook context" };
    }

    // The kind is decided from the trigger alone, so the object and the config
    // can be fetched in the same request inside `apply`. "disabled" and
    // "not configured" are reported from there rather than costing an extra
    // round trip up front.
    var kind = null;
    if (type === "Scene.Create.Post") {
        kind = "scene";
    } else if (type === "Image.Create.Post") {
        kind = "image";
    } else if (type === "Gallery.Create.Post") {
        kind = "gallery";
    } else {
        return { Output: "unhandled hook " + type };
    }

    var outcome = apply(kind, id, null, false);
    return { Output: kind + " " + id + ": " + outcome.status };
}

// ---------------------------------------------------------------------------
// Backfill
// ---------------------------------------------------------------------------

function handleBackfill() {
    var args = input.Args || {};
    var config = readConfig();

    if (!config) {
        return { Error: "Folder Profiles is not configured yet - add a rule first" };
    }
    if (!config.enabled) {
        return { Error: "Folder Profiles is disabled" };
    }
    if (config.rules.length === 0 && !hasDetection(config.detect)) {
        return { Error: "Folder Profiles has nothing to apply - switch on folder-name detection or add a rule" };
    }

    var target = typeof args.target === "string" ? args.target : "all";
    var dryRun = isDryRun(args.dryRun);
    var kinds = target === "all" ? ["scene", "image", "gallery"] : [target];

    var report = [];
    var totals = { scanned: 0, updated: 0, unchanged: 0, unmatched: 0, failed: 0 };

    for (var k = 0; k < kinds.length; k++) {
        var kind = kinds[k];
        if (!KINDS[kind]) {
            return { Error: "unknown target '" + target + "' - use scene, image, gallery or all" };
        }

        // One kind failing (a bad page query, a timeout) must not discard the
        // work the other kinds already did.
        var pass;
        try {
            pass = runPass(kind, config, dryRun, totals);
        } catch (err) {
            pass = { scanned: 0, updated: 0, failed: 1, stopped: String(err) };
            totals.failed++;
            log.Error("FolderProfiles: " + kind + " pass stopped: " + err);
        }

        report.push(
            kind + ": " + pass.scanned + " scanned, " + pass.updated + " " +
                (dryRun ? "would update" : "updated") +
                (pass.failed ? ", " + pass.failed + " failed" : "") +
                (pass.stopped ? ", stopped early" : "")
        );
    }

    // A partial run says so in the first sentence: the numbers after it are
    // what did happen, not what was meant to happen.
    var summary =
        (dryRun ? "DRY RUN - nothing was written. " : "") +
        (totals.failed ? "INCOMPLETE - " + totals.failed + " failure(s), re-run is safe. " : "") +
        totals.scanned + " scanned, " +
        totals.updated + (dryRun ? " would be updated, " : " updated, ") +
        totals.unchanged + " already correct, " +
        totals.unmatched + " with no matching rule" +
        (totals.failed ? ", " + totals.failed + " failed" : "") + ". " +
        report.join("; ");

    log.Info("FolderProfiles: " + summary);
    return { Output: summary };
}

/**
 * `defaultArgs` hands over a real boolean, but `runPluginTask(args_map:)` can
 * hand over the string `"false"` — and `!!"false"` is `true`, which would
 * silently turn a requested write into a dry run.
 */
function isDryRun(value) {
    if (value === undefined || value === null) {
        return true;
    }
    if (typeof value === "string") {
        var text = value.trim().toLowerCase();
        return !(text === "false" || text === "0" || text === "no");
    }
    return !!value;
}

function runPass(kind, config, dryRun, totals) {
    var spec = KINDS[kind];
    var pass = { scanned: 0, updated: 0, failed: 0, stopped: null };
    var perPage = 200;
    var page = 1;
    var previews = 0;

    while (true) {
        // `sort: "id"` is not decoration: the default order is undocumented, and
        // this pass writes to the rows it pages over. Paging on a stable key is
        // what guarantees no row is skipped or visited twice.
        var result;
        try {
            result = gql.Do(spec.list, {
                filter: { per_page: perPage, page: page, sort: "id", direction: "ASC" },
            });
        } catch (err) {
            pass.stopped = String(err);
            log.Error("FolderProfiles: " + kind + " page " + page + " failed: " + err);
            break;
        }

        var page1 = result[spec.listKey];
        var items = (page1 && page1[spec.listItems]) || [];

        for (var i = 0; i < items.length; i++) {
            var outcome;
            // One object that cannot be written (deleted mid-run, a permission
            // the session lost) is a line in the report, not the end of a
            // library-wide task that has already written thousands of rows.
            try {
                outcome = apply(kind, items[i].id, config, dryRun, items[i]);
            } catch (err) {
                pass.failed++;
                totals.failed++;
                log.Warn("FolderProfiles: " + kind + " " + items[i].id + " failed: " + err);
                continue;
            }

            pass.scanned++;
            totals.scanned++;

            if (outcome.status === "updated" || outcome.status === "would") {
                pass.updated++;
                totals.updated++;
                if (dryRun && previews < 20) {
                    previews++;
                    log.Info("FolderProfiles: would update " + kind + " " + items[i].id + " (" + outcome.path + ")");
                }
            } else if (outcome.status === "unchanged") {
                totals.unchanged++;
            } else if (outcome.status === "nomatch") {
                totals.unmatched++;
            }
        }

        if (items.length < perPage) {
            break;
        }
        page++;
    }

    return pass;
}

// The runtime reads the program's completion value, so `main()` is called here
// and its result left as the last expression (same shape as AudioSupportHook.js).
var result = main();
result;
