/**
 * SceneVersions — batched related-scene loading (SV-2), protection-tag
 * reporting (SV-3), theme-safe styling (SV-5), screen-reader and focus
 * behaviour (SV-6) and the unsaved/back-link announcements (SV-7).
 *
 *   node --test "tests/**\/*.test.mjs"
 *
 * (Do not write the recursive test glob unescaped in this header: the
 * star-slash inside it closes the block comment. See AGENTS.md.)
 *
 * SceneVersions.js is an IIFE on window.PluginApi, so it runs in a node:vm
 * sandbox with React/Apollo/Bootstrap stubbed. That is what makes the data
 * layer checks behavioural: `loadScenesByIds` is called for real and the stub
 * client records how many queries it sent, and `syncBidirectional` is called
 * for real with a client that refuses one peer write.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.join(here, "..", "plugins", "SceneVersions");
const read = (name) => readFileSync(path.join(pluginDir, name), "utf8").replace(/\r\n?/g, "\n");
const strip = (css) => css.replace(/\/\*[\s\S]*?\*\//g, "");
// Values from the vm realm carry that realm's prototypes; snapshot before deepEqual.
const snap = (value) => JSON.parse(JSON.stringify(value));

const JS = read("SceneVersions.js");
const CSS = strip(read("SceneVersions.css"));

function sliceBetween(source, startNeedle, endNeedle) {
  const start = source.indexOf(startNeedle);
  assert.ok(start !== -1, startNeedle + " exists");
  const end = source.indexOf(endNeedle, start);
  assert.ok(end !== -1, endNeedle + " follows " + startNeedle);
  return source.slice(start, end);
}

// ---------------------------------------------------------------------------
// A sandbox for the data layer
// ---------------------------------------------------------------------------

function loadPlugin(options = {}) {
  const queries = [];
  const mutations = [];
  const fields = Object.assign({}, options.fields || {});

  function noop() { return null; }
  const element = () => ({ type: "div", props: {}, children: [] });

  function client() {
    return {
      query(request) {
        queries.push(request);
        if (options.failQuery) return Promise.reject(new Error("query refused"));
        if (request.query && /SceneVersionsRelatedScenes/.test(request.query)) {
          const ids = (request.variables && request.variables.ids) || [];
          const scenes = ids
            .filter((id) => !options.missing || options.missing.indexOf(id) === -1)
            .map((id) => ({ id, title: "Scene " + id }))
            .reverse(); // server order differs from the requested order on purpose
          return Promise.resolve({ data: { findScenes: { scenes } } });
        }
        if (request.query && /custom_fields/.test(JSON.stringify(request.variables))) {
          return Promise.resolve({ data: { findScene: { id: request.variables.id, custom_fields: fields } } });
        }
        return Promise.resolve({ data: {} });
      },
      mutate(request) {
        mutations.push(request);
        if (options.failMutation && options.failMutation(String(request.variables && request.variables.input && request.variables.input.id))) {
          return Promise.reject(new Error("mutation refused"));
        }
        if (request.mutation && /tagCreate/.test(String(request.mutation))) {
          return Promise.resolve({ data: { tagCreate: { id: "tag-" + mutations.length, name: request.variables.name } } });
        }
        return Promise.resolve({ data: {} });
      },
    };
  }

  const gql = (strings) => Array.prototype.join.call(strings, "?");
  const sandbox = { console: { log: noop, warn: () => {}, error: () => {}, info: noop }, document: { querySelector: noop, querySelectorAll: () => [] } };
  sandbox.window = sandbox;
  sandbox.PluginApi = {
    React: {
      createElement: element,
      useState: (init) => [typeof init === "function" ? init() : init, noop],
      useEffect: noop,
      useRef: (v) => ({ current: v }),
      useCallback: (fn) => fn,
      useMemo: (fn) => fn(),
      Fragment: "Fragment",
    },
    GQL: { FindSceneDocument: "FindSceneDocument", SceneUpdateDocument: "SceneUpdateDocument" },
    libraries: {
      Apollo: { gql },
      Bootstrap: { Tab: { Pane: noop }, Nav: { Item: noop, Link: noop }, Button: noop, Badge: noop, Alert: noop, Spinner: noop },
      ReactRouterDOM: { Link: noop },
    },
    components: { SceneIDSelect: noop },
    hooks: { useToast: () => ({ success: noop, error: noop, info: noop, warning: noop }) },
    utils: { StashService: { getClient: client } },
    patch: { before: noop, after: noop },
  };
  vm.createContext(sandbox);
  vm.runInContext(JS, sandbox, { filename: "SceneVersions.js" });
  return { api: sandbox.window.SceneVersions, queries, mutations, fields };
}

// ---------------------------------------------------------------------------
// SV-2 — one query per chunk, order and gaps preserved
// ---------------------------------------------------------------------------

test("loadScenesByIds asks for a batch, keeps the saved order and skips missing scenes", async () => {
  const h = loadPlugin({ missing: ["3"] });
  const scenes = await h.api.loadScenesByIds(["1", "2", "3", "4"]);

  assert.equal(h.queries.length, 1, "four ids, one query");
  const request = h.queries[0];
  assert.deepEqual(request.variables.ids, ["1", "2", "3", "4"]);
  assert.equal(request.variables.perPage, 4, "per_page is the batch size");
  assert.equal(request.fetchPolicy, "no-cache");
  assert.match(request.query, /findScenes\(ids: \$ids, filter: \{ per_page: \$perPage \}\)/);
  assert.deepEqual(snap(scenes.map((s) => s.id)), ["1", "2", "4"], "saved order, missing id skipped (the stub answers reversed)");
});

test("a failed batch degrades to no scenes instead of failing the tab", async () => {
  const h = loadPlugin({ failQuery: true });
  const scenes = await h.api.loadScenesByIds(["1", "2"]);
  assert.deepEqual(snap(scenes), [], "resolves empty, like the old per-id catch did");
});

test("the chunk size is bounded, and the old per-id findScene loop is gone", () => {
  assert.match(JS, /var RELATED_SCENES_CHUNK = 100;/);
  const loader = sliceBetween(JS, "async function loadScenesByIds(ids) {", "async function writeRelatedIds(sceneId, ids) {");
  assert.equal(/GQL\.FindSceneDocument/.test(loader), false, "no per-id FindSceneDocument any more");
  assert.equal(/ids\.map\(function \(id\)/.test(loader), false, "no per-id request map");
  assert.match(loader, /for \(var start = 0; start < ids\.length; start \+= RELATED_SCENES_CHUNK\)/, "chunked");
  assert.match(loader, /fetchPolicy: "no-cache"/);
  assert.match(loader, /console\.warn\("SceneVersions: could not load related scenes", err\)/, "a failed chunk is logged");
});

// ---------------------------------------------------------------------------
// SV-3 — the protection tags are reported, not created in silence
// ---------------------------------------------------------------------------

test("creating a protection tag is announced once and the ids are cached", async () => {
  const h = loadPlugin();
  const first = await h.api.getProtectionTagStatus();
  assert.equal(first.created.length, 2, "both tags were created on the first save");
  assert.equal(first.ids.length, 2);
  assert.deepEqual(snap(first.failed), []);

  const second = await h.api.getProtectionTagStatus();
  assert.deepEqual(snap(second.created), [], "the second save does not re-announce the same tags");
  assert.equal(second.ids.length, 2, "but it still has the ids to tag with");
  assert.equal(h.mutations.filter((m) => /tagCreate/.test(String(m.mutation))).length, 2, "tags are created once, not per save");
});

test("a failed tag creation is reported (failed names), not swallowed", async () => {
  const h = loadPlugin({ failMutation: () => true });
  const report = await h.api.getProtectionTagStatus();
  assert.equal(report.created.length, 0);
  assert.equal(report.failed.length, 2, "both names come back as failed so the caller can toast");
  assert.equal(h.mutations.filter((m) => /tagCreate/.test(String(m.mutation))).length, 2, "both tagCreate attempts were made and refused");
});

test("syncBidirectional reports failed peers and created tags while still saving this scene", async () => {
  const fields = {};
  const h = loadPlugin({
    fields,
    // The peer (scene 2) refuses its back-link write; scene 1's own write must
    // still happen.
    failMutation: (id) => id === "2",
  });
  const result = await h.api.syncBidirectional("1", ["1", "2"], []);

  assert.equal(result.failedPeers, 1, "one peer write failed");
  assert.deepEqual(snap(result.createdTags).sort(), ["Addtional Files Deleter: Scenes/Images: Ignore", "Ignore:Smart Resolve"].sort());
  const ownWrite = h.mutations.find(
    (m) => m.variables && m.variables.input && String(m.variables.input.id) === "1" && m.variables.input.custom_fields
  );
  assert.ok(ownWrite, "the current scene's own link was still written");
  assert.equal(JSON.parse(ownWrite.variables.input.custom_fields.partial.RelatedScenes)[0], "2", "self is excluded, the peer is saved");
});

test("the save handler turns the report into toasts, and counts peers instead of discarding them", () => {
  const save = sliceBetween(JS, "var handleSave = useCallback(function () {", "var handleDiscard = useCallback(function () {");
  assert.match(save, /Toast\.success\("Related scenes updated"\);/, "the success toast is kept");
  assert.match(save, /Toast\.info\(\s*"Created protection tag" \+ \(created\.length === 1 \? "" : "s"\) \+ ": " \+ created\.join\(", "\)/, "created tags are announced");
  assert.match(save, /Could not create the protection tag: " \+ failedTags\.join\(", "\)/, "a failed creation is a warning toast");
  assert.match(save, /failedPeers \+ " back-link update" \+ \(failedPeers === 1 \? "" : "s"\) \+\s*" failed/, "failed peers are counted, not swallowed");
  assert.match(save, /this scene was saved, but the other scene may not show the link yet/, "and the message says the current write succeeded");

  const sync = sliceBetween(JS, "async function syncBidirectional(", "async function addBackLink(");
  assert.match(sync, /var peerResults = await Promise\.allSettled\(peerTasks\);\s*var failedPeers = 0;/, "allSettled results are inspected");
  assert.match(sync, /peerResults\[p\]\.status === "rejected" \|\| peerResults\[p\]\.value === false/, "a rejection and a false both count");
  assert.match(sync, /return \{ createdTags: protection\.created, failedTags: protection\.failed, failedPeers: failedPeers \};/);
  assert.match(sliceBetween(JS, "async function addBackLink(", "async function removeBackLink("), /return true;[\s\S]*?return false;/, "peer writes report success/failure");
});

// ---------------------------------------------------------------------------
// SV-5 — theme tokens, px type scale, theme-safe badges
// ---------------------------------------------------------------------------

test("the stylesheet is px-only, and the type scale puts the card title above the body", () => {
  assert.equal(/[0-9.]+rem/.test(CSS), false, "no rem units left");
  assert.equal(/font-size:\s*[0-9.]+em/.test(CSS), false, "no em font sizes");

  const sizes = [];
  const re = /font-size:\s*([0-9.]+)px/g;
  let m;
  while ((m = re.exec(CSS))) sizes.push(parseFloat(m[1]));
  assert.ok(sizes.length > 10, "the sizes are all px");
  assert.equal(sizes.some((v) => v < 12), false, "nothing below 12px: " + JSON.stringify(sizes.filter((v) => v < 12)));

  const title = sliceBetween(CSS, ".scene-versions-card__title {", "}");
  assert.match(title, /font-size: 15px;/, "card title 15px");
  const body = sliceBetween(CSS, ".scene-versions-empty p {", "}");
  assert.match(body, /font-size: 14px;/, "body copy 14px");
  assert.ok(15 > 14, "the title is no longer smaller than the body copy");
});

test("colours come from the host tokens with --bs-* / --ca-* fallbacks", () => {
  for (const hostVar of ["--primary", "--border-color", "--card-bg", "--card-bg-hover", "--text-muted", "--body-color", "--secondary-bg"]) {
    const re = new RegExp("var\\(\\s*" + hostVar + "\\b");
    assert.equal(re.test(CSS), false, "no bare " + hostVar + " (Carbon Arc does not define it)");
  }
  assert.match(CSS, /outline: 2px solid var\(--ca-arc, var\(--bs-primary, #137cbd\)\);/, "focus ring follows the theme");
  assert.match(CSS, /var\(--bs-border-color, /, "borders read the Bootstrap 5 token");
  assert.match(CSS, /var\(--bs-body-color, /);
  assert.match(CSS, /var\(--bs-secondary-color, /);
  assert.match(CSS, /var\(--bs-secondary-bg, /);
});

test("badges use a variant the theme remaps, and outline buttons take their colour from tokens", () => {
  assert.equal(/bg: "info"/.test(JS), false, "no Bootstrap 4 .badge-info (a bright cyan block on Carbon Arc)");
  assert.equal(/bg: "warning"/.test(JS), false, "no .badge-warning (a bright yellow block)");
  const cardBadge = sliceBetween(JS, "function VersionBadge(props) {", "// ── Saved filter");
  assert.match(cardBadge, /bg: "secondary"/);
  const dirty = sliceBetween(JS, "dirty && !saving", ": null,");
  assert.match(dirty, /bg: "secondary"/);

  // The outline-* utilities are not remapped by Carbon Arc: the plugin's own
  // classes carry the colour from tokens instead.
  assert.match(CSS, /\.scene-versions-remove\.btn-outline-danger \{\s*color: var\(--bs-danger, #e46d75\);\s*border-color: var\(--bs-danger, #e46d75\);/, "Remove reads the danger token");
  assert.match(CSS, /\.scene-versions-suggestion__add\.btn-outline-primary \{\s*color: var\(--ca-arc, var\(--bs-primary, #137cbd\)\);/, "Add reads the accent token");
});

// ---------------------------------------------------------------------------
// SV-6 — the spinner, the names, and the focus hand-off
// ---------------------------------------------------------------------------

test("the spinner is decoration and the status text carries the announcement", () => {
  const loading = sliceBetween(JS, "if (loading) {", "if (loadError) {");
  assert.match(loading, /h\(Spinner, \{\s*animation: "border",\s*size: "sm",\s*"aria-hidden": "true",\s*\}\)/, "spinner: aria-hidden only");
  assert.equal(/role: "status"/.test(sliceBetween(loading, "h(Spinner", "h(\"span\"")), false, "the spinner no longer claims role=status");
  assert.match(loading, /h\("span", \{ role: "status" \}, "Loading related scenes\\u2026"\)/, "the loading text is the status");

  const save = sliceBetween(JS, "var handleSave = useCallback", "var handleDiscard = useCallback");
  assert.ok(save.length > 0);
  const spinner = sliceBetween(JS, 'h(Spinner, {\n                    as: "span"', "})");
  assert.equal(/role: "status"/.test(spinner), false, "the save spinner does not claim role=status either");
  assert.match(spinner, /"aria-hidden": "true"/);

  assert.match(JS, /className: "scene-versions-sr", role: "status", "aria-live": "polite"/, "one persistent polite status line for the tab");
  assert.match(CSS, /\.scene-versions-sr \{\s*position: absolute;/, "visually hidden, still announced");
});

test("every Remove and Add button names its scene", () => {
  const remove = sliceBetween(JS, 'className: "scene-versions-remove",', "onClick:");
  assert.match(remove, /"aria-label": "Remove " \+ sceneTitle\(s\) \+ " from related scenes"/);
  assert.match(remove, /title: "Remove " \+ sceneTitle\(s\) \+ " from related scenes"/);
  assert.equal((JS.match(/"aria-label": "Add " \+ sceneTitle\(s\) \+ " as a related version"/g) || []).length, 2, "both Add buttons (folder + pHash) name the scene");
  // The visible text is unchanged.
  assert.match(JS, /"Remove"\s*\n?\s*\)/, "the visible Remove label stays");
});

test("focus moves to a neighbour after Add or Remove instead of falling to <body>", () => {
  const remove = sliceBetween(JS, "var handleRemove = useCallback(function (removeId) {", "var handleSave = useCallback");
  assert.match(remove, /var neighbour = at === -1 \? null : relatedScenes\[at \+ 1\] \|\| relatedScenes\[at - 1\] \|\| null;/, "next card, else previous");
  assert.match(remove, /pendingFocusRef\.current = neighbour\s*\?\s*\{ kind: "card-remove", id: String\(neighbour\.id\) \}\s*:\s*\{ kind: "picker" \};/);

  const add = sliceBetween(JS, "var handleAddSuggestion = useCallback(function (suggestedScene) {", "/**\n     * Reveal the next slice");
  assert.match(add, /var next = at === -1 \? null : visibleSuggestions\[at \+ 1\] \|\| visibleSuggestions\[at - 1\] \|\| null;/);
  assert.match(add, /pendingFocusRef\.current = next\s*\?\s*\{ kind: "suggestion-add", id: String\(next\.id\) \}\s*:\s*\{ kind: "picker" \};/);

  const effect = sliceBetween(JS, "// Focus hand-off after a list change.", "// Guards the async \"Show more suggestions\" request:");
  assert.match(effect, /var pending = pendingFocusRef\.current;\s*if \(!pending\) return;\s*pendingFocusRef\.current = null;/, "one-shot");
  assert.match(effect, /'\.scene-versions-card\[data-scene-id="' \+ pending\.id \+ '"\] \.scene-versions-remove'/);
  assert.match(effect, /'\.scene-versions-suggestion\[data-scene-id="' \+ pending\.id \+ '"\] \.scene-versions-suggestion__add'/);
  assert.match(effect, /document\.querySelector\("\.scene-versions-picker input, \.scene-versions-picker button, \.scene-versions-picker \[tabindex\]"\)/, "falls back to the picker");
  assert.match(effect, /document\.querySelector\("\.scene-versions-edit"\)/, "and then to the edit region");
  assert.match(effect, /node\.focus\(\{ preventScroll: true \}\);/);

  // The targets the effect looks for exist in the markup.
  assert.equal((JS.match(/"data-scene-id": String\(s\.id\)/g) || []).length, 3, "cards + folder suggestions + pHash suggestions carry the id");
  assert.match(JS, /\{ className: "scene-versions-edit", tabIndex: -1 \}/, "the edit region is focusable as a last resort");
  assert.match(JS, /className: "scene-versions-picker"/, "the picker is wrapped for the query");
});

// ---------------------------------------------------------------------------
// SV-7 — dirty announcement and back-link failures
// ---------------------------------------------------------------------------

test("becoming dirty is announced once, and cleared when the draft is clean again", () => {
  assert.match(JS, /var wasDirtyRef = useRef\(false\);/, "remembers the previous state, so it is a transition not a render");
  const effect = sliceBetween(JS, "// Announce \"Unsaved changes\" when the draft becomes dirty", "// Focus hand-off after a list change.");
  assert.match(effect, /if \(dirty && !wasDirtyRef\.current\) setLiveMessage\("Unsaved changes\."\);/, "only the false -> true edge speaks");
  assert.match(effect, /else if \(!dirty && wasDirtyRef\.current\) setLiveMessage\(""\);/, "saved or discarded clears it");
  assert.match(effect, /\},\s*\[dirty\]\s*\);/);
  assert.match(JS, /saving \? "Saving\\u2026" : liveMessage/, "the status line also carries the in-flight save");
});

test("pure helpers are exported for these checks", () => {
  const h = loadPlugin();
  assert.equal(h.api.encodeIds(["1", "2"]), '["1","2"]');
  assert.deepEqual(snap(h.api.decodeIds('["1","2"]')), ["1", "2"], "current format");
  assert.deepEqual(snap(h.api.decodeIds(["3", "4"])), ["3", "4"], "legacy bare array still tolerated");
  assert.deepEqual(snap(h.api.decodeIds("not json")), [], "junk decodes to an empty list");
  assert.deepEqual(snap(h.api.excludeSelf(["1", "2"], "1")), ["2"]);
  assert.equal(h.api.shallowEqual(["1"], ["1"]), true);
  assert.equal(h.api.shallowEqual(["1"], ["2"]), false);
  assert.equal(h.api.sceneTitle({ title: "T" }), "T");
  assert.equal(h.api.sceneTitle({ files: [{ path: "/a/b/c.mp4" }] }), "c.mp4");
  assert.equal(h.api.sceneTitle({}), "Untitled");
  assert.equal(h.api.getFolderPath({ files: [{ path: "/a/b/c.mp4" }] }), "/a/b/");
});
