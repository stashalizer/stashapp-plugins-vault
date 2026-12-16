/**
 * SceneRotationSettings — the "Scene Rotation" row in Settings > Tools.
 *
 * Why this exists: the controls live in the scene's Filters tab by default, and
 * the other two placements were only reachable from the console
 * (`window.SceneRotation.placement("overlay" | "off")`). A user who never opens
 * the console had no way to find the feature or move it off the Filters tab.
 * This is the smallest entry that fixes that: one row in Settings > Tools with
 * the same three choices, written through the same API.
 *
 * Optional by design. The overlay (SceneRotation.js) has no csLib / PluginApi
 * dependency and must keep working on a host without PluginApi — so this file
 * checks for it and returns quietly when it is missing. It never throws and
 * registers nothing in that case.
 *
 * One setting, two doors: the storage key is the same one SceneRotation.js
 * reads and writes (`localStorage["SceneRotation.placement"]`), and the change
 * is applied through `SceneRotation.placement(mode)` so the live player reacts
 * at once instead of on the next navigation.
 */
(function () {
  "use strict";

  var PluginApi = window.PluginApi;
  if (!PluginApi || !PluginApi.React || !PluginApi.patch || typeof PluginApi.patch.before !== "function") {
    // No PluginApi: the overlay is unaffected and there is nothing to add to
    // Settings. Not an error — this script is optional on purpose.
    return;
  }

  var React = PluginApi.React;
  var h = React.createElement;
  var PLACEMENT_KEY = "SceneRotation.placement";

  var OPTIONS = [
    {
      value: "filters",
      label: "Filters tab",
      hint: "Default. The controls sit in the scene’s Filters panel, so they never cover the picture.",
    },
    {
      value: "overlay",
      label: "On-player overlay",
      hint: "A draggable bar on the player, bottom-left above the control bar. R rotates, Shift+R rotates back, 0 clears.",
    },
    {
      value: "off",
      label: "Off",
      hint: "No controls on the scene page. The window.SceneRotation console API keeps working.",
    },
  ];

  function readPlacement() {
    try {
      var raw = window.localStorage.getItem(PLACEMENT_KEY);
      if (raw === "overlay" || raw === "off" || raw === "filters") return raw;
    } catch (err) {
      // Storage disabled: the default applies.
    }
    return "filters";
  }

  function choosePlacement(mode) {
    // Through the console API when the overlay is loaded: placement() switches
    // the live player and persists in one step. Without it, persist anyway so
    // the next page load picks the choice up.
    if (window.SceneRotation && typeof window.SceneRotation.placement === "function") {
      window.SceneRotation.placement(mode);
      return;
    }
    try {
      window.localStorage.setItem(PLACEMENT_KEY, mode);
    } catch (err) {
      // Non-fatal: the choice simply does not survive a reload.
    }
  }

  function SceneRotationPlacementSetting() {
    var pair = React.useState(readPlacement);
    var mode = pair[0];
    var setMode = pair[1];
    return h(
      "div",
      { className: "scene-rotation-settings", role: "radiogroup", "aria-label": "Rotation controls placement" },
      OPTIONS.map(function (option) {
        var id = "scene-rotation-placement-" + option.value;
        return h(
          "label",
          { className: "scene-rotation-settings__option", key: option.value, htmlFor: id },
          h("input", {
            type: "radio",
            id: id,
            name: "scene-rotation-placement",
            value: option.value,
            checked: mode === option.value,
            onChange: function () {
              setMode(option.value);
              choosePlacement(option.value);
            },
          }),
          h("span", { className: "scene-rotation-settings__label" }, option.label),
          h("span", { className: "scene-rotation-settings__hint" }, option.hint)
        );
      })
    );
  }

  var toolsCallCount = 0;

  PluginApi.patch.before("SettingsToolsSection", function (props) {
    toolsCallCount += 1;
    // Stash renders the section twice ("Tools", then "Scene Tools"). A plugin
    // setting belongs under Tools, so the even call passes through untouched.
    if (toolsCallCount % 2 === 0) return [props];

    var row = h(
      "div",
      { className: "setting", "data-scene-rotation-settings": "true" },
      h(
        "div",
        null,
        h("h3", null, "Scene Rotation"),
        h(
          "div",
          { className: "sub-heading" },
          "Where the rotation controls live. The angle is stored on each scene — nothing is re-encoded or written to disk."
        ),
        h(SceneRotationPlacementSetting)
      ),
      h("div")
    );

    var children = Array.isArray(props.children) ? props.children.slice() : [props.children];
    children.push(row);
    return [Object.assign({}, props, { children: children })];
  });
})();
