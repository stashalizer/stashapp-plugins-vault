/**
 * MosaicFilterSettings — full-page settings UI.
 *
 * The persisted config has three layers: global defaults, per-studio presets
 * and per-scene presets. The overlay resolves scene > studio > default. This
 * page can edit the default layer or any existing preset, and delete presets.
 *
 * Each layer holds a list of independent filter regions plus the id of the one
 * being edited, so this page works in two steps: pick the layer (the target),
 * then pick the region inside it. Adding, renaming, selecting and deleting a
 * region all go through MosaicFilterShared's layer operations — the same calls
 * the player overlay makes — so the two surfaces cannot drift apart.
 */
(function () {
  "use strict";

  if (!window.PluginApi || !window.csLib) {
    console.error("MosaicFilter settings: PluginApi or csLib missing");
    return;
  }

  const React = PluginApi.React;
  const h = React.createElement;
  const { useState, useEffect, useRef } = React;
  const { Route, Link } = PluginApi.libraries.ReactRouterDOM;

  const CONFIG_KEY = window.MosaicFilterShared.CONFIG_KEY;
  const PLUGIN_ROUTE = "/plugins/mosaicfilter";
  const MIN_SIZE_PCT = window.MosaicFilterShared.MIN_SIZE_PCT;
  const MAX_BLUR = window.MosaicFilterShared.MAX_BLUR;
  const MAX_FILTERS = window.MosaicFilterShared.MAX_FILTERS;
  const MAX_NAME_LEN = window.MosaicFilterShared.MAX_NAME_LEN;
  const storage = window.MosaicFilterStorage || {
    loadConfig: function () { return window.csLib.getConfiguration(CONFIG_KEY).then(function (v) { return v || {}; }); },
    saveConfig: function (value) { return window.csLib.setConfiguration(CONFIG_KEY, value); },
  };

  var clamp = window.MosaicFilterShared.clamp;
  var makeDefaultLayer = window.MosaicFilterShared.makeDefaultLayer;
  var makeDefaultConfig = window.MosaicFilterShared.makeDefaultConfig;
  var normalizeConfig = window.MosaicFilterShared.normalizeConfig;
  var selectedFilter = window.MosaicFilterShared.selectedFilter;
  var selectFilter = window.MosaicFilterShared.selectFilter;
  var spawnFilter = window.MosaicFilterShared.spawnFilter;
  var updateFilter = window.MosaicFilterShared.updateFilter;
  var resetFilter = window.MosaicFilterShared.resetFilter;
  var removeFilter = window.MosaicFilterShared.removeFilter;
  var filterName = window.MosaicFilterShared.filterName;

  let settingsToolsCallCount = 0;

  function targetLabel(target) {
    if (target.kind === "scene") return "Scene preset · " + target.id;
    if (target.kind === "studio") return "Studio preset · " + target.id;
    return "Global default";
  }

  // Read a target's layer for display. A preset is created by the overlay's
  // "Save scene" / "Save studio" (or by the first edit here, via
  // ensureTargetLayer), so a missing one only ever shows a placeholder: its ids
  // are fresh on every render and are not meant to be edited through. Deleting
  // a preset drops the target back to the global default, so the placeholder
  // cannot be reached by navigation.
  function targetLayer(config, target) {
    if (target.kind === "scene") {
      return config.scenePresets[String(target.id)] || makeDefaultLayer();
    }
    if (target.kind === "studio") {
      return config.studioPresets[String(target.id)] || makeDefaultLayer();
    }
    return config.default;
  }

  // Read a target's layer for writing. The returned layer is part of `config`,
  // so mutating it and returning `config` is enough.
  function ensureTargetLayer(config, target) {
    if (target.kind === "scene") {
      const key = String(target.id);
      if (!config.scenePresets[key]) config.scenePresets[key] = makeDefaultLayer();
      return config.scenePresets[key];
    }
    if (target.kind === "studio") {
      const key = String(target.id);
      if (!config.studioPresets[key]) config.studioPresets[key] = makeDefaultLayer();
      return config.studioPresets[key];
    }
    return config.default;
  }

  // --- preset names --------------------------------------------------------
  //
  // Presets are stored by id only (the overlay writes them from the scene /
  // studio it is standing on), so a list built from the config alone can only
  // say "Scene 1234": no title, nothing to click. The names come from one
  // aliased lookup per chunk of ids — the same shape the Soundtrack tab uses —
  // and an id that does not resolve (a deleted scene) keeps its id label
  // rather than blanking the row.

  const Apollo = PluginApi.libraries.Apollo;
  const gql = Apollo && typeof Apollo.gql === "function" ? Apollo.gql : null;
  const stashService = PluginApi.utils && PluginApi.utils.StashService;
  const apollo = stashService && typeof stashService.getClient === "function" ? stashService.getClient() : null;
  const NAME_CHUNK = 40;

  // Where the preset points: Stash's own detail routes, so the link is an
  // in-app (SPA) navigation, not a new tab.
  function presetHref(kind, id) {
    return (kind === "scene" ? "/scenes/" : "/studios/") + id;
  }

  function presetIdLabel(kind, id) {
    return (kind === "scene" ? "Scene " : "Studio ") + id;
  }

  function presetNamesQuery(kind, ids) {
    const defs = ids.map(function (_id, i) { return "$id" + i + ": ID!"; }).join(", ");
    const fields = ids.map(function (_id, i) {
      return kind === "scene"
        ? "n" + i + ": findScene(id: $id" + i + ") { id title }"
        : "n" + i + ": findStudio(id: $id" + i + ") { id name }";
    }).join(" ");
    return "query MosaicFilterPresetNames(" + defs + ") { " + fields + " }";
  }

  function presetNamesVariables(ids) {
    const vars = {};
    ids.forEach(function (id, i) { vars["id" + i] = String(id); });
    return vars;
  }

  /** { "scene:<id>": "Title", "studio:<id>": "Name" } for the ids that resolve. */
  async function fetchPresetNames(kind, ids) {
    const out = {};
    if (!apollo || !gql || ids.length === 0) return out;
    for (let start = 0; start < ids.length; start += NAME_CHUNK) {
      const chunk = ids.slice(start, start + NAME_CHUNK);
      const result = await apollo.query({
        query: gql(presetNamesQuery(kind, chunk)),
        variables: presetNamesVariables(chunk),
        fetchPolicy: "no-cache",
      });
      const data = (result && result.data) || {};
      chunk.forEach(function (id, i) {
        const node = data["n" + i];
        const name = kind === "scene" ? (node && node.title) : (node && node.name);
        if (name) out[kind + ":" + id] = String(name);
      });
    }
    return out;
  }

  // --- number field --------------------------------------------------------

  /**
   * A numeric input that keeps what was typed while it is being typed.
   *
   * Clamping on every keystroke is what made the width field impossible to
   * use: with a 5 % minimum, typing "30" was clamped to 5 on the first key and
   * the second key appended to that — 5 then 50. The draft text is local to
   * this field; the value is parsed, clamped and committed on blur or Enter
   * (Escape restores the committed value), and an empty or non-numeric draft
   * falls back to the committed value instead of producing NaN.
   */
  function NumberField(props) {
    const [text, setText] = useState(String(props.value));
    const [editing, setEditing] = useState(false);

    // While the field is not being typed in, the committed value is what it
    // shows: a Reset, a Discard or switching the edited region has to reach it.
    useEffect(function () {
      if (!editing) setText(String(props.value));
    }, [props.value, editing]);

    function commit() {
      const parsed = parseInt(text, 10);
      const next = isNaN(parsed) ? props.value : clamp(parsed, props.min, props.max);
      setEditing(false);
      setText(String(next));
      if (next !== props.value) props.onCommit(next);
    }

    return h("input", {
      type: "number",
      className: "mosaic-filter-settings__number",
      min: props.min,
      max: props.max,
      step: props.step || 1,
      value: editing ? text : String(props.value),
      "aria-label": props.label,
      onChange: function (e) {
        setEditing(true);
        setText(e.target.value);
      },
      onBlur: commit,
      onKeyDown: function (e) {
        if (e.key === "Enter") {
          e.preventDefault();
          commit();
        } else if (e.key === "Escape") {
          setEditing(false);
          setText(String(props.value));
        }
      },
    });
  }

  function MosaicFilterSettingsPage() {
    const [config, setConfig] = useState(function () { return makeDefaultConfig(); });
    const [target, setTarget] = useState({ kind: "default", id: null });
    const [loaded, setLoaded] = useState(false);
    const [dirty, setDirty] = useState(false);
    const [saveError, setSaveError] = useState(null);
    // Loading a read failure as an editable default would let one Save replace
    // the stored default layer, so a failed read is its own error state with a
    // Retry button; the form renders only after a successful load.
    const [loadError, setLoadError] = useState(null);
    const [reloadToken, setReloadToken] = useState(0);
    // The config as it was last loaded or successfully saved, serialized:
    // Discard restores this, and its absence is what "nothing to discard" means.
    const savedRef = useRef(null);
    // Display names for the preset ids, keyed "scene:<id>" / "studio:<id>".
    const [presetNames, setPresetNames] = useState({});
    // What the target switch is announced as (a stable polite live region).
    const [announcement, setAnnouncement] = useState("");
    const headingRef = useRef(null);
    const focusHeadingRef = useRef(false);

    useEffect(function () {
      let cancelled = false;
      (async function () {
        try {
          const stored = await storage.loadConfig();
          if (cancelled) return;
          setConfig(normalizeConfig(stored));
          setLoaded(true);
          setLoadError(null);
          // Discard's baseline. Computed separately from the state object on
          // purpose: the editor always builds a new graph, so this snapshot
          // cannot be written through by an edit.
          savedRef.current = JSON.stringify(normalizeConfig(stored));
        } catch (err) {
          if (cancelled) return;
          console.error("MosaicFilter settings: failed to read configuration", err);
          setLoadError(String((err && err.message) || err));
          // Deliberately not setLoaded(true): the editor stays unmounted so a
          // Save cannot overwrite the stored config with defaults.
          setLoaded(false);
        }
      })();
      return function () { cancelled = true; };
    }, [reloadToken]);

    // Names for the preset rows. Keyed on the id lists, not on the config
    // object: adding a filter, editing a value or switching the target must
    // not send the lookup again.
    const sceneIdsKey = Object.keys(config.scenePresets).join(",");
    const studioIdsKey = Object.keys(config.studioPresets).join(",");
    useEffect(function () {
      if (!loaded) return undefined;
      let cancelled = false;
      const sceneIds = sceneIdsKey ? sceneIdsKey.split(",") : [];
      const studioIds = studioIdsKey ? studioIdsKey.split(",") : [];
      if (!sceneIds.length && !studioIds.length) return undefined;
      Promise.all([fetchPresetNames("scene", sceneIds), fetchPresetNames("studio", studioIds)])
        .then(function (results) {
          if (cancelled) return;
          setPresetNames(Object.assign({}, results[0], results[1]));
        })
        .catch(function (err) {
          // A missing name is not worth a banner: the rows fall back to
          // "Scene 1234" and stay editable.
          console.warn("MosaicFilter settings: could not look up preset names", err);
        });
      return function () { cancelled = true; };
    }, [loaded, sceneIdsKey, studioIdsKey]);

    // An unsaved draft lives in this tab only, so leaving loses it with no
    // undo. The guard is up only while dirty and comes down as soon as the
    // page is clean or unmounts — an always-on listener makes the browser ask
    // about a page with nothing unsaved.
    useEffect(function () {
      if (!dirty) return undefined;
      function onBeforeUnload(event) {
        event.preventDefault();
        // Chrome and Edge only honour an empty returnValue; the browser writes
        // the prompt itself.
        event.returnValue = "";
        return "";
      }
      window.addEventListener("beforeunload", onBeforeUnload);
      return function () { window.removeEventListener("beforeunload", onBeforeUnload); };
    }, [dirty]);

    // Switching the edited target changes what every control below edits, so
    // the caret goes to the "Editing: …" heading (read out on arrival) rather
    // than staying on a row in a list that may have just changed.
    useEffect(function () {
      if (!focusHeadingRef.current) return;
      focusHeadingRef.current = false;
      const node = headingRef.current;
      if (!node || typeof node.focus !== "function") return;
      try {
        node.focus({ preventScroll: false });
      } catch (err) {
        node.focus();
      }
    }, [target]);

    /** Switch the edited layer, announce it, and move the caret to the heading. */
    function chooseTarget(next) {
      setTarget(next);
      setAnnouncement("Editing " + targetLabel(next) + ".");
      focusHeadingRef.current = true;
    }

    function retryLoad() {
      // Clear the old error so the page shows Loading, then re-run the load
      // effect (storage.loadConfig is safe to call again).
      setLoadError(null);
      setLoaded(false);
      setReloadToken(function (token) { return token + 1; });
    }

    const layer = targetLayer(config, target);
    const filter = selectedFilter(layer);
    const multi = layer.filters.length > 1;

    // Every edit funnels through here: copy the previous config, find (or
    // create) the target layer inside the copy, let the caller mutate it, and
    // hand the copy back to React. Normalizing on the way in is what keeps
    // ids unique and the selection valid after a deletion.
    function editLayer(mutate, markDirty) {
      setConfig(function (prev) {
        const next = normalizeConfig(prev);
        mutate(ensureTargetLayer(next, target), next);
        return next;
      });
      if (markDirty !== false) setDirty(true);
    }

    function updateField(patch) {
      editLayer(function (l) {
        const f = selectedFilter(l);
        if (f) updateFilter(l, f.id, patch);
      });
    }

    function chooseFilter(id) {
      // Selection is layer state, but it is a browsing action: it must not
      // light up Save on its own. It rides along with the next real edit.
      editLayer(function (l) { selectFilter(l, id); }, false);
    }

    function addRegion() {
      editLayer(function (l) { spawnFilter(l); });
    }

    function deleteRegion(id) {
      editLayer(function (l) { removeFilter(l, id); });
    }

    function renameRegion(id, name) {
      editLayer(function (l) { updateFilter(l, id, { name: name }); });
    }

    function deletePreset(kind, id) {
      setConfig(function (prev) {
        const next = normalizeConfig(prev);
        if (kind === "scene") delete next.scenePresets[String(id)];
        if (kind === "studio") delete next.studioPresets[String(id)];
        return next;
      });
      if (target.kind === kind && String(target.id) === String(id)) {
        // Deleting the layer being edited drops back to the global default:
        // same announcement and focus move as any other target switch.
        chooseTarget({ kind: "default", id: null });
      }
      setDirty(true);
    }

    // Throw the draft away and go back to the last loaded/saved config — the
    // only way out of a bad edit today is reloading the page, which also
    // loses the layer you were on.
    function discard() {
      if (!savedRef.current) return;
      const restored = normalizeConfig(JSON.parse(savedRef.current));
      setConfig(restored);
      setDirty(false);
      setSaveError(null);
      // A preset deleted (or created) in the draft is gone after the discard,
      // so a target that pointed at it cannot stay there.
      if (target.kind === "scene" && !restored.scenePresets[String(target.id)]) {
        setTarget({ kind: "default", id: null });
      }
      if (target.kind === "studio" && !restored.studioPresets[String(target.id)]) {
        setTarget({ kind: "default", id: null });
      }
    }

    async function save() {
      try {
        await storage.saveConfig(config, function (latest) {
          const normalized = normalizeConfig(latest);
          return {
            default: config.default,
            scenePresets: Object.assign({}, normalized.scenePresets, config.scenePresets),
            studioPresets: Object.assign({}, normalized.studioPresets, config.studioPresets),
          };
        }, "Mosaic Filter settings");
        // The saved state is what Discard goes back to from now on.
        savedRef.current = JSON.stringify(config);
        setSaveError(null);
        setDirty(false);
      } catch (err) {
        setSaveError(String((err && err.message) || err));
        console.error("MosaicFilter settings: save failed", err);
      }
    }

    if (!loaded || loadError) {
      if (loadError) {
        return h("div", { className: "mosaic-filter-settings", "data-mosaic-filter-ui": "true" },
          h("h1", null, "Mosaic Filter"),
          h("p", { className: "mosaic-filter-settings__error", role: "alert" },
            "Couldn't load mosaic filter settings: " + loadError
          ),
          h("button", {
            type: "button",
            className: "mosaic-filter-settings__button mosaic-filter-settings__button--primary",
            onClick: retryLoad,
          }, "Retry")
        );
      }
      return h("div", { className: "mosaic-filter-settings", "data-mosaic-filter-ui": "true" },
        h("p", { className: "mosaic-filter-settings__loading" }, "Loading…")
      );
    }

    function percentField(label, fieldKey, minPct, maxPct) {
      return h("label", null,
        h("span", null, label),
        h(NumberField, {
          label: label,
          min: minPct,
          max: maxPct,
          step: 1,
          value: Math.round(filter[fieldKey] * 100),
          onCommit: function (v) { updateField({ [fieldKey]: v / 100 }); },
        })
      );
    }

    function pixelField(label, fieldKey, min, max) {
      return h("label", null,
        h("span", null, label),
        h(NumberField, {
          label: label,
          min: min,
          max: max,
          step: 1,
          value: filter[fieldKey],
          onCommit: function (v) { updateField({ [fieldKey]: v }); },
        })
      );
    }

    function selectField(label, fieldKey, options) {
      return h("label", null,
        h("span", null, label),
        h("select", {
          value: filter[fieldKey],
          onChange: function (e) { updateField({ [fieldKey]: e.target.value }); },
        },
          options.map(function (opt) {
            return h("option", { value: opt.value, key: opt.value }, opt.label);
          })
        )
      );
    }

    // One editable region: a radio to make it the target of the form below, a
    // name field, its on/off state and a delete button.
    function regionRow(f, index) {
      const selected = f.id === layer.selectedId;
      const label = filterName(f, index);
      return h("div", {
        className: "mosaic-filter-settings__region" + (selected ? " mosaic-filter-settings__region--selected" : ""),
        key: f.id,
      },
        h("input", {
          type: "radio",
          className: "mosaic-filter-settings__region-pick",
          name: "mosaic-filter-region",
          checked: selected,
          onChange: function () { chooseFilter(f.id); },
          "aria-label": "Edit " + label,
          title: "Edit this filter",
        }),
        h("input", {
          type: "text",
          className: "mosaic-filter-settings__region-name",
          value: f.name,
          maxLength: MAX_NAME_LEN,
          placeholder: "Filter " + (index + 1),
          "aria-label": "Name of filter " + (index + 1),
          onChange: function (e) { renameRegion(f.id, e.target.value); },
        }),
        h("span", { className: "mosaic-filter-settings__region-state" }, f.active ? "on" : "off"),
        h("button", {
          type: "button",
          className: "mosaic-filter-settings__button mosaic-filter-settings__button--danger",
          disabled: !multi,
          title: multi ? "Delete " + label : "A layer needs at least one filter",
          onClick: function () { deleteRegion(f.id); },
        }, "Delete")
      );
    }

    function presetList(kind, map) {
      const keys = Object.keys(map);
      if (keys.length === 0) {
        return h("p", { className: "mosaic-filter-settings__hint" },
          "No " + kind + " presets yet. Use “Save " + kind + "” in the player overlay.");
      }
      return h("div", { className: "mosaic-filter-settings__preset-list" },
        keys.map(function (id) {
          // The title when the lookup found one, the id label when it did not
          // (a deleted scene, or a scene whose title is empty). Either way the
          // name is a link to the scene/studio itself, in-app.
          const name = presetNames[kind + ":" + id] || presetIdLabel(kind, id);
          return h("div", { className: "mosaic-filter-settings__preset-row", key: kind + ":" + id },
            h("span", null,
              h(Link, {
                to: presetHref(kind, id),
                className: "mosaic-filter-settings__preset-link",
                title: "Open " + name,
              }, name),
              " · " + map[id].filters.length + (map[id].filters.length === 1 ? " filter" : " filters")),
            h("button", {
              type: "button",
              className: "mosaic-filter-settings__button",
              onClick: function () { chooseTarget({ kind: kind, id: id }); },
            }, "Edit"),
            h("button", {
              type: "button",
              className: "mosaic-filter-settings__button mosaic-filter-settings__button--danger",
              onClick: function () { deletePreset(kind, id); },
            }, "Delete")
          );
        })
      );
    }

    return h("div", { className: "mosaic-filter-settings", "data-mosaic-filter-ui": "true" },
      h("h1", null, "Mosaic Filter"),
      // The target switch is announced here: the heading below is where the
      // caret goes, but a heading that only changes text is not read out.
      h("p", {
        className: "mosaic-filter-settings__sr",
        role: "status",
        "aria-live": "polite",
        "aria-atomic": "true",
      }, announcement),
      h("p", { className: "mosaic-filter-settings__intro" },
        "Region-level redaction for any scene. A layer can hold several independent filters; ",
        "presets resolve scene > studio > global default. ",
        "Use the overlay's Save scene / Save studio buttons to create a preset."
      ),

      h("section", { className: "mosaic-filter-settings__section" },
        // Focusable so a target switch can put the caret on it (tabIndex -1 is
        // programmatic-only: it adds no stop to the Tab order).
        h("h2", { ref: headingRef, tabIndex: -1, className: "mosaic-filter-settings__target" },
          "Editing: " + targetLabel(target)),
        target.kind !== "default"
          ? h("button", {
              type: "button",
              className: "mosaic-filter-settings__button",
              onClick: function () { chooseTarget({ kind: "default", id: null }); },
            }, "Back to global default")
          : null,

        h("h3", { className: "mosaic-filter-settings__subhead" },
          "Filters (" + layer.filters.length + (multi ? " of " + MAX_FILTERS : "") + ")"),
        h("p", { className: "mosaic-filter-settings__hint" },
          "Each filter keeps its own position, size, effect and visibility. ",
          multi
            ? "The selected filter is the one the controls below edit."
            : "Add a second filter to redact more than one region at the same time."
        ),
        h("div", { className: "mosaic-filter-settings__region-list" },
          layer.filters.map(regionRow),
          h("button", {
            type: "button",
            className: "mosaic-filter-settings__button mosaic-filter-settings__add",
            disabled: layer.filters.length >= MAX_FILTERS,
            title: layer.filters.length >= MAX_FILTERS
              ? "Limit reached (" + MAX_FILTERS + " filters)"
              : "Add a filter copied from the selected one",
            onClick: addRegion,
          }, "+ Add filter")
        )
      ),

      filter ? h("div", null,

        h("section", { className: "mosaic-filter-settings__section" },
          h("h2", null, "Style · " + filterName(filter, layer.filters.indexOf(filter))),
          h("div", { className: "mosaic-filter-settings__row" },
            pixelField("Blur amount (px)", "blurAmount", 0, MAX_BLUR),
            selectField("Fill", "fill", [
              { value: "blur", label: "Blur" },
              { value: "solid", label: "Solid" },
              { value: "pixelate", label: "Pixelate" },
            ]),
            selectField("Shape", "shape", [
              { value: "rectangle", label: "Rectangle" },
              { value: "ellipse", label: "Ellipse" },
            ]),
            selectField("Mode", "mode", [
              { value: "normal", label: "Normal — hide inside the filter" },
              { value: "reverse", label: "Reverse — hide everything else" },
            ])
          ),
          h("div", { className: "mosaic-filter-settings__row" },
            h("label", null,
              h("span", null, "Solid colour"),
              h("input", {
                type: "color",
                value: filter.fillColor,
                onChange: function (e) { updateField({ fillColor: e.target.value }); },
              })
            ),
            pixelField("Pixel size (px)", "pixelSize", 4, 64)
          )
        ),

        h("section", { className: "mosaic-filter-settings__section" },
          h("h2", null, "Geometry"),
          h("p", { className: "mosaic-filter-settings__hint" },
            "Size and position as percentages of the player."
          ),
          h("div", { className: "mosaic-filter-settings__row" },
            percentField("Width (% of player)", "widthPct", Math.round(MIN_SIZE_PCT * 100), 100),
            percentField("Height (% of player)", "heightPct", Math.round(MIN_SIZE_PCT * 100), 100),
            percentField("Position X (% from left)", "xPct", 0, 100),
            percentField("Position Y (% from top)", "yPct", 0, 100)
          )
        ),

        h("section", { className: "mosaic-filter-settings__section" },
          h("h2", null, "Behavior"),
          h("div", { className: "mosaic-filter-settings__row" },
            h("label", { className: "mosaic-filter-settings__checkbox" },
              h("input", {
                type: "checkbox",
                checked: !!filter.active,
                onChange: function (e) { updateField({ active: !!e.target.checked }); },
              }),
              h("span", null, "Active")
            ),
            h("label", { className: "mosaic-filter-settings__checkbox" },
              h("input", {
                type: "checkbox",
                checked: !!filter.follow,
                onChange: function (e) { updateField({ follow: !!e.target.checked }); },
              }),
              h("span", null, "Follow cursor")
            ),
            h("button", {
              type: "button",
              className: "mosaic-filter-settings__button",
              title: "Restore this filter's parameters to the built-in defaults",
              onClick: function () { editLayer(function (l) { resetFilter(l, filter.id); }); },
            }, "Reset this filter")
          )
        )
      ) : null,

      h("section", { className: "mosaic-filter-settings__section" },
        h("h2", null, "Scene presets"),
        presetList("scene", config.scenePresets)
      ),

      h("section", { className: "mosaic-filter-settings__section" },
        h("h2", null, "Studio presets"),
        presetList("studio", config.studioPresets)
      ),

      h("section", { className: "mosaic-filter-settings__section" },
        h("div", { className: "mosaic-filter-settings__actions" },
          h("button", {
            type: "button",
            className: "mosaic-filter-settings__button mosaic-filter-settings__button--primary",
            disabled: !dirty,
            onClick: save,
          }, "Save"),
          // The way back out of a bad edit without reloading the page (which
          // would also lose the layer being edited).
          h("button", {
            type: "button",
            className: "mosaic-filter-settings__button",
            disabled: !dirty,
            onClick: discard,
          }, "Discard"),
          dirty
            ? h("span", { className: "mosaic-filter-settings__hint" }, "Unsaved changes")
            : null,
          saveError ? h("span", { className: "mosaic-filter-settings__error", role: "alert" }, saveError) : null
        )
      )
    );
  }

  PluginApi.patch.before("PluginRoutes", function (props) {
    const newChildren = h(
      React.Fragment,
      null,
      props.children,
      h(Route, { path: PLUGIN_ROUTE, component: MosaicFilterSettingsPage })
    );
    return [Object.assign({}, props, { children: newChildren })];
  });

  // The launcher is not one of Stash's own rows: those are Stash's tools, and a
  // plugin's page is a different kind of thing. It goes into a group of its own
  // at the bottom of the same card — a label row, then `.setting` rows.
  //
  // The group is shared by the four plugins that put a tool there. Stash
  // exposes no patch container above the section (`SettingSection` is not
  // patchable), so this cannot be a third section: the first plugin to render
  // creates the group and the rest find it in `props.children` and append their
  // row. Staying inside React's tree is deliberate — no DOM surgery under a
  // component that owns those nodes.
  const GROUP_MARK = "data-plugin-tools";

  function withLauncherGroup(props, row) {
    const children = Array.isArray(props.children) ? [...props.children] : [props.children];
    const at = children.findIndex(
      (child) => child && child.props && child.props[GROUP_MARK] !== undefined
    );

    if (at < 0) {
      const label = h(
        "div",
        { className: "setting", "data-plugin-tools-label": "1" },
        h("div", null, h("div", { className: "sub-heading" }, "Plugin tools")),
        h("div")
      );
      children.push(h("div", { "data-plugin-tools": "1" }, label, row));
    } else {
      const group = children[at];
      const rows = Array.isArray(group.props.children)
        ? [...group.props.children, row]
        : [group.props.children, row];
      children[at] = h(group.type, Object.assign({}, group.props, { children: rows }));
    }

    return [Object.assign({}, props, { children })];
  }

  PluginApi.patch.before("SettingsToolsSection", function (props) {
    settingsToolsCallCount += 1;
    // Stash renders the section twice: 1st = "Tools" (config.tools.heading),
    // 2nd = "Scene Tools". A plugin page is a tool, not a scene operation, so
    // the group goes under "Tools" and the even call passes through.
    if (settingsToolsCallCount % 2 === 0) {
      return [props];
    }
    // A `.setting` row — heading, `.sub-heading`, empty action column — in a
    // group of the plugin launchers at the bottom of the card, never among
    // Stash's own tools above it.
    const row = h(
      "div",
      { className: "setting" },
      h(
        "div",
        null,
        h("h3", null, h(Link, { to: PLUGIN_ROUTE }, "Mosaic Filter")),
        h(
          "div",
          { className: "sub-heading" },
          "Global defaults, scene/studio presets and multiple filter regions"
        )
      ),
      h("div")
    );
    return withLauncherGroup(props, row);
  });
})();
