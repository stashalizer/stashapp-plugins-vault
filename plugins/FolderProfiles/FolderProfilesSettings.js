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
 * "clean" rather than leaving the save bar stuck. A dirty draft raises the
 * browser's `beforeunload` prompt — it lives in this page and nowhere else.
 *
 * A rule that has just been added is a blank form, not an error: its validation
 * message waits for the first edit or for Save (the `pristine` map), so
 * "Add a folder rule" does not answer with a red alert. Add and Delete move the
 * caret — into the new rule's name field, or to the neighbouring rule, or to
 * the Add button when the list is empty — instead of dropping it on <body>.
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

  /** The id the "Add a folder rule" button carries, for the caret to land on. */
  var ADD_RULE_ID = "fp-add-rule";

  /**
   * Put the caret somewhere. Silent when the node is not there: the page can be
   * gone by the time an effect runs (a route change with a save in flight), and
   * moving focus must never be the thing that throws.
   */
  function focusById(id) {
    if (typeof document === "undefined" || !document || typeof document.getElementById !== "function") return false;
    var node = document.getElementById(id);
    if (!node || typeof node.focus !== "function") return false;
    node.focus();
    return true;
  }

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
      { className: "fp-switch" },
      h("input", {
        type: "checkbox",
        checked: !!props.checked,
        disabled: !!props.disabled,
        // An empty label (the per-rule switch) leaves the label with nothing
        // in it, so the checkbox needs its own name — a `<label title>`
        // fallback is a Chrome behaviour, not a promise the other engines make.
        "aria-label": props.ariaLabel || undefined,
        // The sentence that says what the switch does is a real element on the
        // page, not a `title` tooltip: `aria-describedby` is what lets a screen
        // reader — and a touch screen, which has no hover at all — reach it.
        "aria-describedby": props.describedBy || undefined,
        onChange: function (event) {
          props.onChange(!!(event.target && event.target.checked));
        },
      }),
      h("span", { className: "fp-switch__label" }, props.label)
    );
  }

  /**
   * A switch with its consequence written underneath.
   *
   * `title` was the only place the effect of "Off" was ever stated, and a
   * tooltip is invisible to a finger and to a keyboard. The sentence is text
   * now, and the checkbox points at it with `aria-describedby` — outside the
   * `<label>` on purpose, so it is a description rather than part of the
   * switch's accessible name.
   */
  function Switch(props) {
    var id = "fp-switch-" + props.name + "-hint";
    return h(
      "div",
      { className: "fp-switch-item" },
      h(Checkbox, {
        label: props.label,
        checked: !!props.checked,
        describedBy: id,
        onChange: props.onChange,
      }),
      h("p", { className: "fp-hint fp-switch__hint", id: id }, props.hint)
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

    // The sentence below the header is the rule's description: `aria-describedby`
    // on the name field and on the rule's own switch both point at it, so it is
    // read out wherever the rule is met. It is text, not a `title`: the switch
    // used to explain itself only in a tooltip no touch screen can show.
    var hintId = "fp-" + rule.id + "-hint";

    return h(
      "article",
      { className: "fp-rule" + (rule.enabled ? "" : " fp-rule--off"), "data-rule-id": rule.id },
      h(
        "div",
        { className: "fp-rule__head" },
        h(Checkbox, {
          label: "",
          ariaLabel: "Enable this rule",
          describedBy: hintId,
          checked: rule.enabled,
          onChange: function (value) {
            update({ enabled: value });
          },
        }),
        h("input", {
          id: "fp-" + rule.id + "-name",
          className: "fp-input fp-rule__name",
          type: "text",
          value: rule.name,
          placeholder: "Name (optional) — BGM, JAV, phone clips",
          "aria-label": "Rule name",
          "aria-describedby": hintId,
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
      h(
        "p",
        { className: "fp-hint fp-rule__hint", id: hintId },
        "Switch off to pause this rule without deleting it — its folders, tags, performers and studio stay as typed."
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
   * Resolve **one path** against the library.
   *
   * This is the hook's own lookup — the same `modifier: EQUALS` batch with one
   * aliased field per (kind, name) — not a whole-library read. Two reasons:
   * the cost follows the path (2 × folders) instead of the library, and there is
   * no cache to go stale, so a performer added a minute ago is visible on the
   * next click. A tester that quietly read the entire library on open was also
   * the wrong shape for a page whose other panels are cheap.
   *
   * `ignore_auto_tag` is filtered here for the same reason the hook filters it:
   * a preview that disagrees with the scan is worse than no preview.
   */
  function lookupPath(probe, detect) {
    var names = S.pathNames(probe, !!detect.filename);
    var index = { performers: {}, studios: {}, label: { performers: {}, studios: {} }, names: names };
    if (!names.length) return Promise.resolve(index);

    var kinds = [];
    if (detect.performers !== false) kinds.push(["performers", "findPerformers", "performer_filter"]);
    if (detect.studios !== false) kinds.push(["studios", "findStudios", "studio_filter"]);
    if (!kinds.length) return Promise.resolve(index);

    if (!window.csLib || typeof window.csLib.callGQL !== "function") {
      return Promise.reject(
        new Error("CommunityScriptsUILibrary is not available, so the library cannot be read.")
      );
    }

    var definitions = [];
    var variables = {};
    var fields = [];
    var plan = [];

    kinds.forEach(function (kind) {
      names.forEach(function (name) {
        var position = plan.length;
        var variable = "v" + position;
        variables[variable] = name;
        definitions.push("$" + variable + ": String!");
        fields.push(
          "f" + position + ": " + kind[1] + "(" + kind[2] + ": { name: { value: $" + variable +
            ", modifier: EQUALS } }) { " + kind[0] + " { id name ignore_auto_tag } }"
        );
        plan.push({ kind: kind[0], name: name });
      });
    });

    var query = "query(" + definitions.join(", ") + ") { " + fields.join(" ") + " }";

    return window.csLib.callGQL({ query: query, variables: variables }).then(function (data) {
      plan.forEach(function (entry, position) {
        var found = data && data["f" + position];
        var list = (found && found[entry.kind]) || [];
        for (var i = 0; i < list.length; i++) {
          var row = list[i];
          if (!row || row.ignore_auto_tag) continue;
          index[entry.kind][entry.name.toLowerCase()] = row.id;
          index.label[entry.kind][String(row.id)] = row.name;
        }
      });
      return index;
    });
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
      lookupPath(probe, detect)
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

    // No cache, so there is nothing to invalidate: the button is the same action
    // every time, and the result can never describe a library from ten minutes
    // ago.
    var detectionNote = !detectionOn
      ? "Folder-name detection is switched off."
      : loaded
        ? loaded.names.length
          ? null
          : "This path has no folder to match \u2014 there is nothing above the file."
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
          index === "loading" ? "Checking\u2026" : "Check against the library"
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

    // FP-2: a failed read must not look like "no rules yet". On failure this
    // carries the message while config/draft/savedRef stay untouched, so the
    // page shows an error with Retry instead of an editable default that a
    // Save would write over the server's rules.
    var loadErrorPair = useState(null);
    var loadError = loadErrorPair[0];
    var setLoadError = loadErrorPair[1];

    // Retry bumps this token so the load effect runs again. A token (not a
    // method call) because Store.load() memoizes a successful promise and
    // clears a failed one, so the effect is the single place that reads.
    var reloadPair = useState(0);
    var reloadToken = reloadPair[0];
    var setReloadToken = reloadPair[1];

    var savedRef = useRef(null);
    var barRef = useRef(null);
    var probePair = useState("");
    var probe = probePair[0];
    var setProbe = probePair[1];

    var messagePair = useState(null);
    var message = messagePair[0];
    var setMessage = messagePair[1];

    var savingPair = useState(false);
    var saving = savingPair[0];
    var setSaving = savingPair[1];

    // Rules added on this page and not edited yet, by id. A rule that has just
    // been added is a blank form, not a mistake: its validation message is
    // withheld until the first edit or a Save, whichever comes first (FP-6).
    var pristinePair = useState({});
    var pristine = pristinePair[0];
    var setPristine = pristinePair[1];

    // Where the caret belongs after the next render: a new rule's name field
    // after Add, the neighbouring rule or the Add button after Delete. A
    // handler cannot focus a node React has not rendered yet, so the handler
    // only names the target and this effect moves the caret once it exists.
    var focusPair = useState(null);
    var focusTarget = focusPair[0];
    var setFocusTarget = focusPair[1];

    // The save bar floats over the page, so the page has to reserve exactly its
    // height or the last row ends up underneath it. A constant cannot do that:
    // the bar grows when the status message wraps, and 96px was a guess that
    // held at 51px and would not have held at four lines.
    var barHeightPair = useState(0);
    var barHeight = barHeightPair[0];
    var setBarHeight = barHeightPair[1];

    useEffect(function () {
      var alive = true;
      Store.load()
        .then(function (loaded) {
          if (!alive) return;
          var next = toDraft(loaded);
          setConfig(loaded);
          setDraft(next);
          savedRef.current = next;
          setLoadError(null);
        })
        .catch(function (err) {
          if (!alive) return;
          console.error("Folder Profiles: could not load the config", err);
          // Deliberately no setConfig / setDraft / savedRef here: an editable
          // default would let Save replace the server's rules with it.
          setLoadError((err && err.message) || "The plugin configuration could not be read.");
        });
      return function () {
        alive = false;
      };
    }, [reloadToken]);

    var retryLoad = function () {
      // Clear the old error so the page returns to its Loading state, then
      // bump the token to run the load effect again (a failed read is not
      // memoized, so this is a real second read).
      setLoadError(null);
      setReloadToken(function (token) {
        return token + 1;
      });
    };

    var errors = draft ? S.validateConfig(fromDraft(draft)) : {};

    // FP-6: a rule that has just been added is a blank form, not an error yet.
    // Its message is withheld until the rule is edited or Save is pressed, so
    // "Add a folder rule" does not answer with a red alert before the user has
    // typed anything. Everything already on the page — a rule loaded from the
    // server, a rule that was edited — is validated as before.
    var shownErrors = {};
    var withheld = 0;
    Object.keys(errors).forEach(function (id) {
      if (pristine[id]) withheld += 1;
      else shownErrors[id] = errors[id];
    });

    var errorCount = Object.keys(shownErrors).length;
    var dirty = !!draft && !!savedRef.current && !sameDraft(draft, savedRef.current);

    var save = function () {
      if (!draft || loadError) return;

      // A blank rule that was never touched: Save is the moment it stops being
      // a form and becomes a rule with a problem. Nothing is written; the
      // withheld messages are revealed and the bar says how many there are.
      if (withheld > 0) {
        setPristine({});
        setMessage(null);
        return;
      }

      if (errorCount > 0) return;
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
        // The stored rules are the baseline now, so none of them is "new".
        setPristine({});
        setMessage({
          kind: "ok",
          text: "Saved. The next scan applies it — for what is already in the library, run Settings > Tasks > Apply folder profiles.",
        });
      });
    };

    var discard = function () {
      if (!savedRef.current) return;
      setDraft(savedRef.current);
      // The draft is the stored one again: no rule on the page is new.
      setPristine({});
      setMessage(null);
    };

    var addRule = function () {
      if (!draft) return;
      var rule = emptyRule();
      setDraft(Object.assign({}, draft, { rules: draft.rules.concat([rule]) }));
      // Marked pristine here rather than by comparing drafts: the flag means
      // "added in this session and not edited yet", which a diff cannot tell
      // from a rule that was loaded with the config.
      var nextPristine = Object.assign({}, pristine);
      nextPristine[rule.id] = true;
      setPristine(nextPristine);
      setFocusTarget("fp-" + rule.id + "-name");
    };

    var updateRule = function (index, next) {
      if (!draft) return;
      var rules = draft.rules.slice();
      rules[index] = next;
      setDraft(Object.assign({}, draft, { rules: rules }));
      // The first edit ends the grace period: from here the rule is validated
      // like every other one, so a rule with a tag and no folder says so.
      if (pristine[next.id]) {
        var cleared = Object.assign({}, pristine);
        delete cleared[next.id];
        setPristine(cleared);
      }
    };

    var removeRule = function (index) {
      if (!draft) return;
      var removed = draft.rules[index];
      var rules = draft.rules.slice();
      rules.splice(index, 1);
      setDraft(Object.assign({}, draft, { rules: rules }));
      if (removed && pristine[removed.id]) {
        var cleared = Object.assign({}, pristine);
        delete cleared[removed.id];
        setPristine(cleared);
      }
      // The caret goes to the rule that slid into the deleted one's place, or
      // to the one above it, or to the Add button when the list is empty. A
      // Delete that throws focus at <body> makes a keyboard user start over
      // from the top of the page.
      var neighbour = rules[index] || rules[index - 1];
      setFocusTarget(neighbour ? "fp-" + neighbour.id + "-name" : ADD_RULE_ID);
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

    // The shortcut has to see the current draft, but re-binding a listener on
    // every keystroke is both wasteful and the kind of thing that ends up
    // holding a stale closure. The handler is registered once and reads the
    // latest `save` through a ref.
    var saveRef = useRef(null);
    useEffect(function () {
      saveRef.current = save;
    });

    useEffect(function () {
      var onKey = function (event) {
        if ((event.ctrlKey || event.metaKey) && (event.key === "s" || event.key === "S")) {
          event.preventDefault();
          if (saveRef.current) saveRef.current();
        }
      };
      window.addEventListener("keydown", onKey);
      return function () {
        window.removeEventListener("keydown", onKey);
      };
    }, []);

    // Move the caret once the node exists. The handler only named the target:
    // a rule added in a click handler is not in the DOM until React has
    // rendered it, so a focus() there would find nothing. The target is
    // cleared after use, so the same id can be focused again later.
    useEffect(function () {
      if (!focusTarget) return;
      setFocusTarget(null);
      focusById(focusTarget);
    }, [focusTarget]);

    // An unsaved draft lives in this page only, so leaving it loses the edit
    // with no undo. The guard is up only while there is something to lose and
    // comes down as soon as the draft is clean again or the page unmounts — an
    // always-on listener makes the browser ask about a page with nothing
    // unsaved. (This is the browser's own prompt: Stash's in-app route changes
    // are react-router transitions that a plugin cannot block, so a navigation
    // inside the app is still silent. Nothing is written until Save, so the
    // stored rules are never at risk from it.)
    useEffect(function () {
      if (!dirty) return undefined;
      var onUnload = function (event) {
        event.preventDefault();
        // Chrome and Edge only honour an empty returnValue; the browser writes
        // the prompt itself and the string is never shown to anyone.
        event.returnValue = "";
        return "";
      };
      window.addEventListener("beforeunload", onUnload);
      return function () {
        window.removeEventListener("beforeunload", onUnload);
      };
    }, [dirty]);

    // Reserve exactly the bar's height. It is a measurement rather than a
    // constant because the bar grows when the status message wraps, and the
    // page below it must clear whatever it ended up being.
    //
    // The dependency is the bar's presence, not the draft: the bar is rendered
    // only while there is something to save, so `[]` would measure a missing
    // node for the life of the page — while no dependency list at all rebuilt
    // the observer after every keystroke. One boolean buys one observer per
    // appearance of the bar, and the observer itself follows a message that
    // wraps to a second line.
    var barVisible = dirty || !!message;
    useEffect(function () {
      var node = barRef.current;
      if (!node) {
        setBarHeight(0);
        return undefined;
      }

      var measure = function () {
        setBarHeight(node.offsetHeight);
      };
      measure();

      if (typeof ResizeObserver === "function") {
        var observer = new ResizeObserver(measure);
        observer.observe(node);
        return function () {
          observer.disconnect();
        };
      }

      return undefined;
    }, [barVisible]);

    if (!draft) {
      return h(
        "div",
        { className: "fp-page" },
        h("header", { className: "fp-head" }, h("h1", { className: "fp-title" }, "Folder Profiles")),
        loadError
          ? h(
              "div",
              { className: "fp-load-error" },
              h(
                "p",
                { className: "fp-error", role: "alert" },
                "Could not load the folder profiles: " + loadError
              ),
              h(
                "button",
                { type: "button", className: "fp-btn fp-btn--add", onClick: retryLoad },
                "Retry"
              )
            )
          : h("p", { className: "fp-hint" }, "Loading the rules\u2026")
      );
    }

    var ruleNodes = draft.rules.map(function (rule, index) {
      return h(RuleCard, {
        key: rule.id,
        rule: rule,
        error: shownErrors[rule.id],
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
      {
        className: "fp-page",
        // Only override the CSS padding when there is a bar to clear; the
        // stylesheet's 16px is right for a clean page.
        style: barHeight ? { paddingBottom: barHeight + "px" } : undefined,
      },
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
          h(Switch, {
            name: "enabled",
            label: "Apply profiles on scan",
            hint: "Off means nothing is written at all, including the backfill task.",
            checked: draft.enabled,
            onChange: function (value) {
              setOption("enabled", value);
            },
          }),
          h(Switch, {
            name: "overwriteStudio",
            label: "Replace an existing studio",
            hint: "Off: a studio a human picked is kept and the profile only fills an empty one.",
            checked: draft.overwriteStudio,
            onChange: function (value) {
              setOption("overwriteStudio", value);
            },
          }),
          h(Switch, {
            name: "overwritePerformers",
            label: "Replace existing performers",
            hint: "Off: the profile's performers are added to whatever is already there.",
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
          h(Switch, {
            name: "detectPerformers",
            label: "Performers",
            hint: "A folder named exactly like a performer adds that performer.",
            checked: draft.detect.performers,
            onChange: function (value) {
              setDetect("performers", value);
            },
          }),
          h(Switch, {
            name: "detectStudios",
            label: "Studios",
            hint: "A folder named exactly like a studio sets it. A scene has one studio, so the deepest matching folder wins.",
            checked: draft.detect.studios,
            onChange: function (value) {
              setDetect("studios", value);
            },
          }),
          h(Switch, {
            name: "detectFilename",
            label: "The file name too",
            hint: "Off by default: a file name is far more likely to carry a word that happens to be a name.",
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
          { type: "button", id: ADD_RULE_ID, className: "fp-btn fp-btn--add", onClick: addRule },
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

      barVisible
        ? h(
            "div",
            {
              className: "fp-savebar",
              ref: barRef,
              // The page reserves `barHeight`, so the bar pulls exactly its own
              // height back out of the flow instead of a constant that only
              // happens to match.
              style: barHeight ? { marginBottom: -barHeight + "px" } : undefined,
            },
            h(
              "div",
              { className: "fp-savebar__inner" },
              h(
                "div",
                // The live region belongs to the message, not to the bar: a
                // status region that contains the Save and Discard buttons makes
                // screen readers announce a control group as status text.
                { className: "fp-savebar__text", role: "status" },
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
                    disabled: saving || !!loadError || errorCount > 0 || !dirty,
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
