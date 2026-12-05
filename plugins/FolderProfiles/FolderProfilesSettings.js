/**
 * Folder Profiles — the settings page.
 *
 * Registered the way every plugin in this repository registers a page: a route
 * through `patch.before("PluginRoutes")`, plus a `.setting` row appended to the
 * shared "Plugin tools" group in Settings > Tools. See AGENTS.md for why the row
 * lives in that card and why the second column stays empty.
 *
 * The page edits a **draft**. Nothing reaches the server until Save, because the
 * rules are what a scan hook will act on: a half-typed folder path that was
 * persisted on every keystroke could tag a batch of scenes before the user
 * finished typing. The draft is compared to the last saved state as JSON, so a
 * switch flip and a path edit both count, and undoing an edit goes back to
 * "clean" rather than leaving the save bar stuck.
 *
 * Two things this page owes the user that a plain form does not:
 *
 *   - **The path tester.** Rules are matched by directory prefix, and "why did
 *     this folder not match" is invisible from the rule list. Typing a real path
 *     shows the rules that win and the tags/performers/studio that would be
 *     applied — the same `planFor` the hook runs, so the preview cannot drift.
 *   - **A preview of the backfill.** The hook only covers scenes scanned after
 *     the rule existed. The two tasks do the rest, and the page says so next to
 *     the save bar instead of leaving the user to guess why the library is
 *     unchanged.
 *
 * License: AGPL-3.0
 */
(function () {
  "use strict";

  var PluginApi = window.PluginApi;
  if (!PluginApi || !PluginApi.patch || !PluginApi.React) {
    console.error("Folder Profiles settings: PluginApi unavailable; page not registered.");
    return;
  }

  var React = PluginApi.React;
  var h = React.createElement;
  var useState = React.useState;
  var useEffect = React.useEffect;
  var useRef = React.useRef;

  var S = window.FolderProfilesShared;
  var Store = window.FolderProfilesStorage;

  if (!S || !Store) {
    console.error("Folder Profiles settings: shared/storage module missing; page not registered.");
    return;
  }

  var Router = PluginApi.libraries && PluginApi.libraries.ReactRouterDOM;
  if (!Router || !Router.Route || !Router.Link) {
    console.error("Folder Profiles settings: ReactRouterDOM unavailable; page not registered.");
    return;
  }

  var PLUGIN_ROUTE = S.ROUTE;

  // --- draft <-> config ---------------------------------------------------

  function newRuleId() {
    return "rule-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 6);
  }

  function emptyRule() {
    return {
      id: newRuleId(),
      name: "",
      enabled: true,
      pathsText: "",
      tagsText: "",
      performersText: "",
      studio: "",
    };
  }

  /**
   * Config → draft. Paths and names become text so the caret does not jump
   * while a half-typed path is being sanitised on every keystroke; they are
   * parsed once, on save.
   */
  function toDraft(config) {
    return {
      enabled: !!config.enabled,
      overwriteStudio: !!config.overwriteStudio,
      overwritePerformers: !!config.overwritePerformers,
      detect: {
        performers: !!config.detect.performers,
        studios: !!config.detect.studios,
        filename: !!config.detect.filename,
      },
      rules: (config.rules || []).map(function (rule) {
        return {
          id: rule.id,
          name: rule.name || "",
          enabled: rule.enabled !== false,
          pathsText: (rule.paths || []).join("\n"),
          tagsText: S.formatList(rule.tags),
          performersText: S.formatList(rule.performers),
          studio: rule.studio || "",
        };
      }),
    };
  }

  /** Draft → config. Rules with no folder are kept here; validation reports them. */
  function fromDraft(draft) {
    return {
      version: S.CONFIG_VERSION,
      enabled: !!draft.enabled,
      overwriteStudio: !!draft.overwriteStudio,
      overwritePerformers: !!draft.overwritePerformers,
      detect: {
        performers: !!draft.detect.performers,
        studios: !!draft.detect.studios,
        filename: !!draft.detect.filename,
      },
      rules: (draft.rules || []).map(function (rule) {
        return {
          id: rule.id,
          name: (rule.name || "").trim(),
          enabled: !!rule.enabled,
          paths: S.sanitizePathList(rule.pathsText),
          tags: S.parseList(rule.tagsText),
          performers: S.parseList(rule.performersText),
          studio: (rule.studio || "").trim(),
        };
      }),
    };
  }

  function sameDraft(a, b) {
    return JSON.stringify(a) === JSON.stringify(b);
  }

  // --- small controls -----------------------------------------------------

  function Checkbox(props) {
    return h(
      "label",
      { className: "fp-switch", title: props.title || null },
      h("input", {
        type: "checkbox",
        checked: !!props.checked,
        disabled: !!props.disabled,
        onChange: function (event) {
          props.onChange(!!(event.target && event.target.checked));
        },
      }),
      h("span", { className: "fp-switch__label" }, props.label)
    );
  }

  function Field(props) {
    var id = "fp-" + props.id;
    return h(
      "div",
      { className: "fp-field" },
      h("label", { className: "fp-label", htmlFor: id }, props.label),
      props.multiline
        ? h("textarea", {
            id: id,
            className: "fp-input fp-textarea",
            rows: props.rows || 2,
            value: props.value,
            placeholder: props.placeholder || "",
            spellCheck: false,
            onChange: function (event) {
              props.onChange(event.target.value);
            },
          })
        : h("input", {
            id: id,
            className: "fp-input",
            type: "text",
            value: props.value,
            placeholder: props.placeholder || "",
            spellCheck: false,
            onChange: function (event) {
              props.onChange(event.target.value);
            },
          }),
      props.hint ? h("p", { className: "fp-hint" }, props.hint) : null
    );
  }

  // --- one rule -----------------------------------------------------------

  function RuleCard(props) {
    var rule = props.rule;
    var update = function (patch) {
      props.onChange(Object.assign({}, rule, patch));
    };

    return h(
      "article",
      { className: "fp-rule" + (rule.enabled ? "" : " fp-rule--off"), "data-rule-id": rule.id },
      h(
        "div",
        { className: "fp-rule__head" },
        h(Checkbox, {
          label: "",
          checked: rule.enabled,
          title: "Switch this rule off without deleting it",
          onChange: function (value) {
            update({ enabled: value });
          },
        }),
        h("input", {
          className: "fp-input fp-rule__name",
          type: "text",
          value: rule.name,
          placeholder: "Name (optional) — BGM, JAV, phone clips",
          "aria-label": "Rule name",
          onChange: function (event) {
            update({ name: event.target.value });
          },
        }),
        h(
          "button",
          {
            type: "button",
            className: "fp-btn fp-btn--danger",
            title: "Delete this rule",
            onClick: props.onRemove,
          },
          "Delete"
        )
      ),
      h(Field, {
        id: rule.id + "-paths",
        label: "Folders",
        multiline: true,
        rows: 2,
        value: rule.pathsText,
        placeholder: "x:/!audio/bgm\nx:/!joi/ivy",
        hint: "One per line. A rule covers everything below its folder, so x:/!audio also matches x:/!audio/bgm/song.mp3.",
        onChange: function (value) {
          update({ pathsText: value });
        },
      }),
      h(
        "div",
        { className: "fp-rule__grid" },
        h(Field, {
          id: rule.id + "-tags",
          label: "Tags",
          value: rule.tagsText,
          placeholder: "BGM, Music",
          hint: "Names, comma separated. Added to whatever the scene already has.",
          onChange: function (value) {
            update({ tagsText: value });
          },
        }),
        h(Field, {
          id: rule.id + "-performers",
          label: "Performers",
          value: rule.performersText,
          placeholder: "DreamSky",
          hint: "Names, comma separated.",
          onChange: function (value) {
            update({ performersText: value });
          },
        }),
        h(Field, {
          id: rule.id + "-studio",
          label: "Studio",
          value: rule.studio,
          placeholder: "One studio name",
          hint: "Only filled in when the item has none, unless the switch below says otherwise.",
          onChange: function (value) {
            update({ studio: value });
          },
        })
      ),
      props.error ? h("p", { className: "fp-error", role: "alert" }, props.error) : null
    );
  }

  // --- the path tester ----------------------------------------------------

  /**
   * The library's names, read once per visit.
   *
   * Detection cannot be previewed without it: the hook resolves a folder name
   * with a `modifier: EQUALS` lookup, so the only way to answer "what would this
   * path get" in the browser is to hold the same name → id map. It is one query
   * with three root fields, fetched the first time the tester is used and kept
   * for the visit — a page that silently walked the library on open would be a
   * worse trade, and the same reasoning applies to the External Link Groups scan.
   */
  var libraryIndex = null;

  /**
   * `force` is what the button promises: "Re-read the library" has to re-read.
   * The cache is worth keeping for the free re-renders while the user types a
   * path, but it must not survive a deliberate refresh — a performer added since
   * the first click would otherwise be invisible for the rest of the visit.
   */
  function loadLibraryIndex(force) {
    if (libraryIndex && !force) return libraryIndex;

    if (!window.csLib || typeof window.csLib.callGQL !== "function") {
      return Promise.reject(
        new Error("CommunityScriptsUILibrary is not available, so the library cannot be read.")
      );
    }

    libraryIndex = window.csLib
      .callGQL({
        query:
          "query { allPerformers { id name ignore_auto_tag } allStudios { id name ignore_auto_tag } }",
      })
      .then(function (data) {
        var index = { performers: {}, studios: {}, label: { performers: {}, studios: {} } };
        var kinds = [
          ["performers", data && data.allPerformers],
          ["studios", data && data.allStudios],
        ];

        kinds.forEach(function (pair) {
          (pair[1] || []).forEach(function (entry) {
            if (!entry || entry.ignore_auto_tag) return;
            var key = String(entry.name || "").toLowerCase();
            if (!key) return;
            index[pair[0]][key] = entry.id;
            index.label[pair[0]][String(entry.id)] = entry.name;
          });
        });

        return index;
      })
      .catch(function (err) {
        libraryIndex = null; // let the next click retry
        throw err;
      });

    return libraryIndex;
  }

  function nameOf(index, kind, id) {
    return (index && index.label && index.label[kind] && index.label[kind][String(id)]) || String(id);
  }

  function describeIds(index, kind, ids) {
    return (ids || [])
      .map(function (id) {
        return nameOf(index, kind, id);
      })
      .join(", ");
  }

  function ResultList(props) {
    if (!props.rows.length) {
      return h("p", { className: "fp-probe__line fp-probe__line--muted" }, props.empty);
    }
    return h(
      "dl",
      { className: "fp-probe__list" },
      props.rows.map(function (row) {
        return h(
          "div",
          { className: "fp-probe__row", key: row[0] },
          h("dt", null, row[0]),
          h("dd", null, row[1] || "\u2014")
        );
      })
    );
  }

  function PathTester(props) {
    var probe = props.probe;
    var onProbe = props.onProbe;
    var rules = props.rules;
    var detect = props.detect;

    var indexPair = useState(null); // null | "loading" | the index
    var index = indexPair[0];
    var setIndex = indexPair[1];

    var errorPair = useState(null);
    var error = errorPair[0];
    var setError = errorPair[1];

    var ruleNames = {};
    rules.forEach(function (rule) {
      ruleNames[rule.id] = rule.name || rule.paths[0] || rule.id;
    });

    var plan = probe.trim() ? S.planFor(rules, probe) : null;
    var loaded = index && typeof index === "object" ? index : null;
    var detectionOn = S.hasDetection(detect);
    var detected = loaded && probe.trim() ? S.detectFromPath(probe, loaded, detect) : null;

    var check = function () {
      setError(null);
      setIndex("loading");
      loadLibraryIndex(true)
        .then(setIndex)
        .catch(function (err) {
          setIndex(null);
          setError(err && err.message ? err.message : String(err));
        });
    };

    var detectedRows = [];
    if (detectionOn && detected) {
      detectedRows = [
        ["Performers", detect.performers ? describeIds(loaded, "performers", detected.performerIds) : "\u2014 (off)"],
        [
          "Studio",
          detect.studios ? (detected.studioId ? nameOf(loaded, "studios", detected.studioId) : "") : "\u2014 (off)",
        ],
      ];
    }

    var ruleRows = [];
    if (plan && plan.matched.length) {
      ruleRows = [
        [
          "Matched",
          plan.matched
            .map(function (id) {
              return ruleNames[id] || id;
            })
            .join(" \u203a "),
        ],
        ["Performers", plan.performers.join(", ")],
        ["Tags", plan.tags.join(", ")],
        ["Studio", plan.studio],
      ];
    }

    var detectionNote = !detectionOn
      ? "Folder-name detection is switched off."
      : loaded
        ? null
        : "Press \u201cCheck against the library\u201d to match the folder names.";

    return h(
      "section",
      { className: "fp-section", "aria-labelledby": "fp-probe-heading" },
      h(
        "div",
        { className: "fp-section__head" },
        h("h2", { className: "fp-heading", id: "fp-probe-heading" }, "Test a path"),
        h(
          "p",
          { className: "fp-hint" },
          "The same matcher and the same folder-name detection the scan runs, so what you see here is what a scan will do."
        )
      ),
      h(Field, {
        id: "probe",
        label: "A file path from your library",
        value: probe,
        placeholder: "x:\\!joi\\ivy\\dance.mp4",
        onChange: onProbe,
      }),
      h(
        "div",
        { className: "fp-probe__actions" },
        h(
          "button",
          {
            type: "button",
            className: "fp-btn",
            onClick: check,
            disabled: index === "loading" || !probe.trim(),
          },
          index === "loading"
            ? "Reading the library\u2026"
            : loaded
              ? "Re-read the library"
              : "Check against the library"
        ),
        h("p", { className: "fp-hint" }, "Folder names are compared with your performers and studios by exact name.")
      ),
      error ? h("p", { className: "fp-error", role: "alert" }, error) : null,
      probe.trim()
        ? h(
            "div",
            { className: "fp-probe" + (detected || (plan && plan.matched.length) ? " fp-probe--hit" : "") },
            h("p", { className: "fp-probe__head" }, "From folder names"),
            detectionNote
              ? h("p", { className: "fp-probe__line fp-probe__line--muted" }, detectionNote)
              : h(ResultList, {
                  rows: detectedRows,
                  empty: "No folder in this path is named after a performer or studio.",
                }),
            h("p", { className: "fp-probe__head" }, "From rules"),
            h(ResultList, { rows: ruleRows, empty: "No rule matches this path." })
          )
        : null
    );
  }

  // --- the page -----------------------------------------------------------

  function SettingsPage() {
    var configPair = useState(null);
    var config = configPair[0];
    var setConfig = configPair[1];

    var draftPair = useState(null);
    var draft = draftPair[0];
    var setDraft = draftPair[1];

    var savedRef = useRef(null);
    var probePair = useState("");
    var probe = probePair[0];
    var setProbe = probePair[1];

    var messagePair = useState(null);
    var message = messagePair[0];
    var setMessage = messagePair[1];

    var savingPair = useState(false);
    var saving = savingPair[0];
    var setSaving = savingPair[1];

    useEffect(function () {
      var alive = true;
      Store.load()
        .then(function (loaded) {
          if (!alive) return;
          var next = toDraft(loaded);
          setConfig(loaded);
          setDraft(next);
          savedRef.current = next;
        })
        .catch(function (err) {
          console.error("Folder Profiles: could not load the config", err);
        });
      return function () {
        alive = false;
      };
    }, []);

    var errors = draft ? S.validateConfig(fromDraft(draft)) : {};
    var errorCount = Object.keys(errors).length;
    var dirty = !!draft && !!savedRef.current && !sameDraft(draft, savedRef.current);

    var save = function () {
      if (!draft || errorCount > 0) return;
      setSaving(true);
      setMessage(null);

      Store.save(fromDraft(draft)).then(function (result) {
        setSaving(false);
        if (!result.ok) {
          setMessage({
            kind: "error",
            text:
              "Could not save: " +
              ((result.error && result.error.message) || "the plugin configuration is not reachable"),
          });
          return;
        }
        var stored = toDraft(Store.get());
        setDraft(stored);
        setConfig(Store.get());
        savedRef.current = stored;
        setMessage({
          kind: "ok",
          text: "Saved. The next scan applies it — for what is already in the library, run Settings > Tasks > Apply folder profiles.",
        });
      });
    };

    var discard = function () {
      if (!savedRef.current) return;
      setDraft(savedRef.current);
      setMessage(null);
    };

    var addRule = function () {
      if (!draft) return;
      setDraft(Object.assign({}, draft, { rules: draft.rules.concat([emptyRule()]) }));
    };

    var updateRule = function (index, next) {
      if (!draft) return;
      var rules = draft.rules.slice();
      rules[index] = next;
      setDraft(Object.assign({}, draft, { rules: rules }));
    };

    var removeRule = function (index) {
      if (!draft) return;
      var rules = draft.rules.slice();
      rules.splice(index, 1);
      setDraft(Object.assign({}, draft, { rules: rules }));
    };

    var setOption = function (key, value) {
      if (!draft) return;
      var next = Object.assign({}, draft);
      next[key] = value;
      setDraft(next);
    };

    var setDetect = function (key, value) {
      if (!draft) return;
      var next = Object.assign({}, draft, { detect: Object.assign({}, draft.detect) });
      next.detect[key] = value;
      setDraft(next);
    };

    // Ctrl/Cmd+S saves from anywhere on the page, the same shortcut Stash uses.
    useEffect(
      function () {
        if (!draft) return undefined;
        var onKey = function (event) {
          if ((event.ctrlKey || event.metaKey) && (event.key === "s" || event.key === "S")) {
            event.preventDefault();
            save();
          }
        };
        window.addEventListener("keydown", onKey);
        return function () {
          window.removeEventListener("keydown", onKey);
        };
      },
      [draft, errorCount]
    );

    if (!draft) {
      return h(
        "div",
        { className: "fp-page" },
        h("header", { className: "fp-head" }, h("h1", { className: "fp-title" }, "Folder Profiles")),
        h("p", { className: "fp-hint" }, "Loading the rules\u2026")
      );
    }

    var ruleNodes = draft.rules.map(function (rule, index) {
      return h(RuleCard, {
        key: rule.id,
        rule: rule,
        error: errors[rule.id],
        onChange: function (next) {
          updateRule(index, next);
        },
        onRemove: function () {
          removeRule(index);
        },
      });
    });

    return h(
      "div",
      { className: "fp-page" },
      h(
        "header",
        { className: "fp-head" },
        h("h1", { className: "fp-title" }, "Folder Profiles"),
        h(
          "p",
          { className: "fp-lede" },
          "A folder named after a performer or a studio is enough. The plugin reads the path when the scanner creates a scene, image or gallery and applies what it finds, so x:/<performer>/<work>/file.mp4 arrives already labelled. Explicit rules are there for the folders that are not named after anything."
        )
      ),

      h(
        "section",
        { className: "fp-section", "aria-labelledby": "fp-switches" },
        h("h2", { className: "fp-heading", id: "fp-switches" }, "Behaviour"),
        h(
          "div",
          { className: "fp-switches" },
          h(Checkbox, {
            label: "Apply profiles on scan",
            title: "Off means nothing is written at all, including the backfill task.",
            checked: draft.enabled,
            onChange: function (value) {
              setOption("enabled", value);
            },
          }),
          h(Checkbox, {
            label: "Replace an existing studio",
            title: "Off: a studio a human picked is kept and the profile only fills an empty one.",
            checked: draft.overwriteStudio,
            onChange: function (value) {
              setOption("overwriteStudio", value);
            },
          }),
          h(Checkbox, {
            label: "Replace existing performers",
            title: "Off: the profile's performers are added to whatever is already there.",
            checked: draft.overwritePerformers,
            onChange: function (value) {
              setOption("overwritePerformers", value);
            },
          })
        )
      ),

      h(
        "section",
        { className: "fp-section", "aria-labelledby": "fp-detect" },
        h(
          "div",
          { className: "fp-section__head" },
          h("h2", { className: "fp-heading", id: "fp-detect" }, "Detect from folder names"),
          h("p", { className: "fp-hint" }, "Every folder in the path, compared with your performers and studios.")
        ),
        h(
          "div",
          { className: "fp-switches" },
          h(Checkbox, {
            label: "Performers",
            title: "A folder named exactly like a performer adds that performer.",
            checked: draft.detect.performers,
            onChange: function (value) {
              setDetect("performers", value);
            },
          }),
          h(Checkbox, {
            label: "Studios",
            title: "A folder named exactly like a studio sets it. A scene has one studio, so the deepest matching folder wins.",
            checked: draft.detect.studios,
            onChange: function (value) {
              setDetect("studios", value);
            },
          }),
          h(Checkbox, {
            label: "The file name too",
            title: "Off by default: a file name is far more likely to carry a word that happens to be a name.",
            checked: draft.detect.filename,
            onChange: function (value) {
              setDetect("filename", value);
            },
          })
        ),
        h(
          "p",
          { className: "fp-hint fp-hint--block" },
          "Only performers and studios are compared — folders are named after people and studios, and a folder that happens to be called \u201cNew\u201d should not tag everything under it. Matching is exact and case-insensitive: x:\\!joi\\ivy\\a.mp4 picks up a performer called Ivy, not one called Poison Ivy. Everything a path matches is added, and entities marked \u201cignore auto tag\u201d are skipped, exactly as Stash's own auto-tag skips them."
        )
      ),

      h(
        "section",
        { className: "fp-section", "aria-labelledby": "fp-rules" },
        h(
          "div",
          { className: "fp-section__head" },
          h("h2", { className: "fp-heading", id: "fp-rules" }, "Explicit rules"),
          h(
            "span",
            { className: "fp-count" },
            draft.rules.length === 0
              ? "none"
              : draft.rules.length + (draft.rules.length === 1 ? " rule" : " rules")
          )
        ),
        h(
          "p",
          { className: "fp-hint fp-hint--block" },
          "Only needed when a folder is not named after anything in the library — x:\\!audio\\bgm, x:\\!joi. A rule wins the studio over detection and adds its tags and performers to whatever the folder names found."
        ),
        draft.rules.length === 0
          ? h(
              "p",
              { className: "fp-empty" },
              "No rules. Folder-name detection above is all a library organised by performer or studio needs."
            )
          : h("div", { className: "fp-rules" }, ruleNodes),
        h(
          "button",
          { type: "button", className: "fp-btn fp-btn--add", onClick: addRule },
          "Add a folder rule"
        )
      ),

      h(PathTester, {
        probe: probe,
        onProbe: setProbe,
        rules: fromDraft(draft).rules,
        detect: draft.detect,
      }),

      h(
        "p",
        { className: "fp-note" },
        "Existing scenes, images and galleries are not touched by a scan. Settings > Tasks has two runs for them: \u201cPreview folder profiles\u201d (dry run, writes nothing) and \u201cApply folder profiles to the library\u201d. A task reports its counts in Settings > Logs — the lines start with FolderProfiles — and those lines are written at info level, so a log level of warn or error hides them."
      ),

      dirty || message
        ? h(
            "div",
            { className: "fp-savebar", role: "status" },
            h(
              "div",
              { className: "fp-savebar__inner" },
              h(
                "div",
                { className: "fp-savebar__text" },
                message
                  ? h("p", { className: "fp-msg fp-msg--" + message.kind }, message.text)
                  : h("p", { className: "fp-msg" }, errorCount ? "Fix " + errorCount + " rule" + (errorCount === 1 ? "" : "s") + " before saving." : "Unsaved changes")
              ),
              h(
                "div",
                { className: "fp-savebar__actions" },
                h(
                  "button",
                  { type: "button", className: "fp-btn fp-btn--ghost", onClick: discard, disabled: !dirty },
                  "Discard"
                ),
                h(
                  "button",
                  {
                    type: "button",
                    className: "fp-btn fp-btn--primary",
                    onClick: save,
                    disabled: saving || errorCount > 0 || !dirty,
                  },
                  saving ? "Saving\u2026" : "Save"
                )
              )
            )
          )
        : null
    );
  }

  // --- registration -------------------------------------------------------

  try {
    PluginApi.patch.before("PluginRoutes", function (props) {
      var children = h(
        React.Fragment,
        null,
        props.children,
        h(Router.Route, { path: PLUGIN_ROUTE, component: SettingsPage })
      );
      return [Object.assign({}, props, { children: children })];
    });
  } catch (err) {
    console.error("Folder Profiles settings: could not register the route", err);
  }

  // The section patch fires twice per render, once per SettingsToolsSection
  // instance: 1st = "Tools", 2nd = "Scene Tools". The launcher belongs to
  // "Tools", so the even call passes through and only the odd one acts.
  var toolsSectionCalls = 0;
  var GROUP_MARK = "data-plugin-tools";

  // Find-or-create, exactly as the other plugins do it: whichever plugin renders
  // first builds the group, the rest append their row, so the caption stays
  // first and the group appears once however many are installed.
  function withLauncherGroup(props, row) {
    var children = Array.isArray(props.children) ? props.children.slice() : [props.children];
    var at = -1;
    for (var i = 0; i < children.length; i += 1) {
      if (children[i] && children[i].props && children[i].props[GROUP_MARK] !== undefined) {
        at = i;
        break;
      }
    }

    if (at < 0) {
      var label = h(
        "div",
        { className: "setting", "data-plugin-tools-label": "1" },
        h("div", null, h("div", { className: "sub-heading" }, "Plugin tools")),
        h("div")
      );
      children.push(h("div", { "data-plugin-tools": "1" }, label, row));
    } else {
      var group = children[at];
      var rows = Array.isArray(group.props.children)
        ? group.props.children.concat([row])
        : [group.props.children, row];
      children[at] = h(group.type, Object.assign({}, group.props, { children: rows }));
    }

    return [Object.assign({}, props, { children: children })];
  }

  try {
    PluginApi.patch.before("SettingsToolsSection", function (props) {
      toolsSectionCalls += 1;
      if (toolsSectionCalls % 2 === 0) return [props];

      var row = h(
        "div",
        { className: "setting" },
        h(
          "div",
          null,
          h("h3", null, h(Router.Link, { to: PLUGIN_ROUTE }, "Folder Profiles")),
          h("div", { className: "sub-heading" }, "Tags, performers and studio applied by folder on scan")
        ),
        h("div")
      );

      return withLauncherGroup(props, row);
    });
  } catch (err) {
    console.error("Folder Profiles settings: could not register the tools launcher", err);
  }
})();
