/**
 * ExternalLinkGroups — settings page.
 *
 * Registered like every other plugin in this repository: a route through
 * `patch.before("PluginRoutes")` plus a launcher card in Settings > Tools (the
 * even-call counter selects the second `SettingsToolsSection` instantiation).
 *
 * The page edits a local draft and writes it explicitly, because the config
 * model has an order (config order is button order) and a half-typed domain
 * must never be persisted. `Store` is still read on mount for the saved values,
 * and the icon cache is manipulated per row so a broken icon can be retried
 * without touching the domain list.
 *
 * Because nothing is written until Save is pressed, the page owns the whole
 * "have I saved yet" problem. It answers with one sticky save bar that appears
 * on the first edit, states what changed, and offers Discard next to Save; a row
 * that exists only in this tab is marked as such; Ctrl/Cmd+S saves from anywhere;
 * and a pending draft warns before the tab closes. The long explanations live in
 * disclosures under the controls they explain, so the page is short enough that
 * the bar is rarely the only thing keeping Save in sight.
 *
 * Failure modes handled here:
 *   - PluginApi / router missing → nothing registers, one console error.
 *   - no csLib                  → saves go to localStorage; the page says so.
 *   - server write failed       → the bar says so, in the error tone.
 *   - invalid or duplicate domain → row error, Save disabled with the reason.
 *   - library scan failed       → the suggestion panel says why and the manual
 *                                 add form keeps working.
 *
 * The suggestion panel is the "I do not want to type twelve domains" path: a
 * click on Scan library ranks domains by how many links use them, and the ones
 * the user accepts are appended to the same draft the manual form edits. It is
 * click-triggered rather than automatic because the scan walks every performer,
 * studio and group, and most visits to this page are about something else
 * (an icon, an order). It never writes: no existing row is touched, no default
 * is applied to a configured domain, and nothing reaches the server until Save
 * changes.
 *
 * License: AGPL-3.0
 */
(function () {
  "use strict";

  var PluginApi = window.PluginApi;
  if (!PluginApi || !PluginApi.patch || !PluginApi.React) {
    console.error("ExternalLinkGroups settings: PluginApi unavailable; settings page not registered.");
    return;
  }

  var React = PluginApi.React;
  var h = React.createElement;
  var useState = React.useState;
  var useEffect = React.useEffect;
  var useCallback = React.useCallback;
  var useRef = React.useRef;

  var S = window.ExternalLinkGroupsShared;
  var Store = window.ExternalLinkGroupsStore;
  var Icons = window.ExternalLinkGroupsIcons;
  var Scan = window.ExternalLinkGroupsScan;

  if (!S || !Store || !Icons || !Scan) {
    console.error("ExternalLinkGroups settings: shared/store/icon/scan modules missing; settings page not registered.");
    return;
  }

  var Router = PluginApi.libraries && PluginApi.libraries.ReactRouterDOM;
  if (!Router || !Router.Route || !Router.Link) {
    console.error("ExternalLinkGroups settings: ReactRouterDOM unavailable; settings page not registered.");
    return;
  }

  var PLUGIN_ROUTE = "/plugins/externalurlgroups";

  // Stable row identity for React keys and focus hand-off. Never serialized:
  // the config only holds domains/enabled/separate, and the dirty comparison
  // goes through `entryOf`, which ignores the uid.
  var rowUidSeq = 0;
  function newRowUid() {
    rowUidSeq += 1;
    return "elg-row-" + rowUidSeq;
  }

  function toDraft(config) {
    return config.domains.map(function (entry) {
      return {
        uid: newRowUid(),
        domain: S.formatDomainList(entry.domains),
        enabled: entry.enabled,
        separate: entry.separate,
        error: null,
      };
    });
  }

  /** Draft row → config entry, for the pure helpers that take a config. */
  function toEntry(row) {
    return {
      domains: S.parseDomainList(row.domain).domains,
      enabled: !!row.enabled,
      separate: !!row.separate,
    };
  }

  /** The domain whose icon represents a row: the first one it lists. */
  function primaryDomain(row) {
    var parsed = S.parseDomainList(row && row.domain);
    return parsed.domains.length ? parsed.domains[0] : "";
  }

  /** A draft row as the config entry it would write. */
  function entryOf(row) {
    return {
      domains: S.parseDomainList(row && row.domain).domains,
      enabled: !!(row && row.enabled),
      separate: !!(row && row.separate),
    };
  }

  function serialize(rows) {
    return JSON.stringify(rows.map(entryOf));
  }

  /** The entries behind `savedRef` — never throws on a half-written value. */
  function readSaved(text) {
    try {
      var parsed = JSON.parse(text);
      return Array.isArray(parsed) ? parsed : [];
    } catch (err) {
      return [];
    }
  }

  /** A row's identity: the domains it lists, in the order it lists them. */
  function keyOf(entry) {
    return entry.domains.join("|");
  }

  /**
   * What the draft changes, relative to the last saved state.
   *
   * The page needs more than "dirty": a row that is already on the server and a
   * row that exists only in this tab look identical, and the list is the whole
   * point of the page. So this returns one verdict per row — "new", "edited" or
   * null — for the row to carry itself, plus the counts the save bar turns into
   * a sentence.
   *
   * Order is compared on the sequence of domains that exist on both sides, so
   * appending a row does not also report everything below it as moved.
   */
  function describeDraft(rows, savedText) {
    var saved = readSaved(savedText);
    var byKey = {};
    saved.forEach(function (entry) {
      if (entry && Array.isArray(entry.domains)) byKey[keyOf(entry)] = entry;
    });

    var marks = {};
    var order = [];
    var added = 0;
    var edited = 0;
    var seen = {};

    rows.forEach(function (row) {
      var entry = entryOf(row);
      var key = keyOf(entry);
      var match = byKey[key];
      // Marks are keyed by the row's stable uid, never its position: a new or
      // edited highlight must travel with the row when it is moved or when a
      // neighbour is deleted. A row without a uid (pure callers/older inputs)
      // falls back to its domain key, which is still position-independent.
      var markKey = row && row.uid ? row.uid : key;
      if (!match) {
        added += 1;
        marks[markKey] = "new";
        return;
      }
      seen[key] = true;
      order.push(key);
      if (!!match.enabled !== entry.enabled || !!match.separate !== entry.separate) {
        edited += 1;
        marks[markKey] = "edited";
        return;
      }
      marks[markKey] = null;
    });

    var removed = saved.filter(function (entry) {
      return entry && Array.isArray(entry.domains) && !seen[keyOf(entry)];
    }).length;

    var savedOrder = saved
      .filter(function (entry) {
        return entry && Array.isArray(entry.domains) && seen[keyOf(entry)];
      })
      .map(keyOf);

    var reordered = order.join("\n") !== savedOrder.join("\n");

    return {
      marks: marks,
      added: added,
      edited: edited,
      removed: removed,
      reordered: reordered,
      count: added + edited + removed + (reordered ? 1 : 0),
    };
  }

  /** The save bar's second half: what changed, in as few words as fit. */
  function describeChanges(diff) {
    var parts = [];
    if (diff.added) parts.push(diff.added + " added");
    if (diff.removed) parts.push(diff.removed + " removed");
    if (diff.edited) parts.push(diff.edited + " edited");
    if (diff.reordered) parts.push("reordered");
    return parts.join(" \u00b7 ");
  }

  /**
   * Drop an acknowledgement after a few seconds.
   *
   * The bar cannot simply vanish when a save succeeds: a save that reports
   * nothing and disappears is indistinguishable from one that never ran. Errors
   * are left alone — they are a state, not an acknowledgement, and they stay
   * until the message is dismissed or the next save replaces it.
   */
  function useAutoClear(pair, ms) {
    var value = pair[0];
    var setValue = pair[1];

    useEffect(
      function () {
        if (!value || value.kind === "error") return undefined;
        var timer = setTimeout(function () {
          setValue(null);
        }, ms);
        return function () {
          clearTimeout(timer);
        };
      },
      [value, ms, setValue]
    );
  }

  function isMac() {
    var platform =
      (navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || "";
    return /Mac|iPhone|iPad/.test(platform);
  }

  function IconPreview(props) {
    var pair = useState(0);
    var bump = pair[1];

    useEffect(function () {
      return Icons.subscribe(function () {
        bump(function (n) {
          return n + 1;
        });
      });
    }, []);

    useEffect(
      function () {
        if (props.domain) Icons.ensure(props.domain);
      },
      [props.domain, props.revision]
    );

    var entry = props.domain ? Icons.get(props.domain) : null;

    if (entry && entry.ok) {
      return h("img", {
        className: "elg-set__icon",
        src: entry.src,
        alt: "",
        width: 20,
        height: 20,
        referrerPolicy: "no-referrer",
        onError: function () {
          Icons.reportBroken(props.domain, entry.src);
          Icons.ensure(props.domain);
        },
      });
    }

    return h(
      "span",
      { className: "elg-set__icon elg-set__icon--letter", "aria-hidden": "true" },
      String(props.domain || "?").charAt(0).toUpperCase()
    );
  }

  function Checkbox(props) {
    return h(
      "label",
      { className: "elg-set__check", title: props.title },
      h("input", {
        type: "checkbox",
        checked: !!props.checked,
        disabled: !!props.disabled,
        onChange: function (event) {
          props.onChange(event.target.checked);
        },
      }),
      h("span", null, props.label)
    );
  }

  function SettingsPage() {
    var configPair = useState(function () {
      return Store.get();
    });
    var initialConfig = configPair[0];

    // The one page-level option lives beside the row draft rather than inside
    // it: `serialize`, `describeDraft` and the discard path all speak "a list
    // of rows", and folding a boolean into that list would give every one of
    // them a second shape to handle.
    var hidePair = useState(initialConfig.hideUrls === true);
    var hideUrls = hidePair[0];
    var setHideUrls = hidePair[1];
    var hideRef = useRef(hideUrls);
    hideRef.current = hideUrls;
    var savedHideRef = useRef(initialConfig.hideUrls === true);

    var draftPair = useState(function () {
      return toDraft(initialConfig);
    });
    var draft = draftPair[0];
    var setDraft = draftPair[1];

    var newPair = useState("");
    var newDomain = newPair[0];
    var setNewDomain = newPair[1];

    // One message at a time, and `where` decides which surface renders it: the
    // add form, the suggestion list, the icons row, the page tail, or the save
    // bar. A single notice parked at the bottom of the page — where it used to
    // live — was off-screen for every action that produced it.
    var messagePair = useState(null); // { kind: "ok"|"error"|"info", text, where }
    var message = messagePair[0];
    var setMessage = messagePair[1];
    useAutoClear(messagePair, 6000);

    // Clearing the configuration is destructive and irreversible, so the button
    // asks once instead of writing on the first click.
    var confirmPair = useState(false);
    var confirming = confirmPair[0];
    var setConfirming = confirmPair[1];

    var modePair = useState(Store.storageMode());
    var mode = modePair[0];
    var setMode = modePair[1];

    // csLib is present but the server copy could not be read or written: the
    // page is showing the browser copy. That is not the same thing as "csLib is
    // not installed", and it must not read as "in sync" — the tail says which
    // copy is on screen and offers a re-read.
    var degradedPair = useState(Store.degraded ? Store.degraded() : false);
    var degraded = degradedPair[0];
    var setDegraded = degradedPair[1];
    // Bumped by Retry: a failed read is not memoized by the store, so a second
    // load() really asks the server again.
    var loadNoncePair = useState(0);
    var loadNonce = loadNoncePair[0];
    var setLoadNonce = loadNoncePair[1];

    var savingPair = useState(false);
    var saving = savingPair[0];
    var setSaving = savingPair[1];

    // True after a server write was refused, until the next successful save
    // or a Discard. Keeps the save button labelled "Retry save" and leaves
    // the draft dirty instead of pretending the draft is saved.
    var saveFailedPair = useState(false);
    var saveFailed = saveFailedPair[0];
    var setSaveFailed = saveFailedPair[1];

    // Spoken feedback for reorder/remove (the save bar appears only while
    // dirty and its text is cleared when dirty flips, so the row actions need
    // their own polite region).
    var announcePair = useState("");
    var announcement = announcePair[0];
    var setAnnouncement = announcePair[1];

    var scanPair = useState({
      status: "idle", // "idle" | "scanning" | "done" | "error"
      error: null,
      summary: [],
      totals: null,
      links: 0,
      pages: 0,
      truncated: false,
      progress: null,
      // Domains the scan checked by default: the most used ones that were not
      // configured at scan time. Frozen with the result so that adding a batch
      // does not silently check the next batch — a second click should be a
      // decision, not a follow-through.
      defaults: {},
    });
    var scan = scanPair[0];
    var setScan = scanPair[1];

    // Explicit checkbox toggles, keyed by domain. An absent key means "whatever
    // the scan default said".
    var pickedPair = useState({});
    var picked = pickedPair[0];
    var setPicked = pickedPair[1];

    var revisionPair = useState(0);
    var revision = revisionPair[0];
    var bumpRevision = revisionPair[1];

    var savedRef = useRef(serialize(toDraft(initialConfig)));
    var mountedRef = useRef(true);
    // One-shot focus destination for the next committed render: { uid, action }
    // where action is a data-row-action, { action: "add-input" } when the list
    // just emptied, or { action: "suggest-add", domain } when a suggestion was
    // added and its row is about to disappear. Consumed by the focus effect.
    var pendingFocusRef = useRef(null);
    // The Clear-configuration swap: the link button and the confirm's Cancel.
    // Focus goes to Cancel when the group opens (Enter on a destructive button
    // then lands on "no") and back to the trigger when it closes. Without this
    // the swap dropped focus on <body> and a keyboard user had to tab in from
    // the top of the page.
    var clearTriggerRef = useRef(null);
    var clearCancelRef = useRef(null);
    var confirmWasOpenRef = useRef(false);

    // Latest draft, for the scan callbacks: they outlive the render that started
    // them and must not answer "already configured" from a stale closure.
    var draftRef = useRef(draft);
    draftRef.current = draft;

    var scanTokenRef = useRef(0);

    useEffect(function () {
      mountedRef.current = true;
      return function () {
        mountedRef.current = false;
      };
    }, []);

    useEffect(function () {
      Store.load()
        .then(function (config) {
          if (!mountedRef.current) return;
          setMode(Store.storageMode());
          setDegraded(Store.degraded ? Store.degraded() : false);
          // Do not clobber edits made while the async read was in flight —
          // including a flip of the page-level switch, which does not move the
          // row draft and so would slip past a rows-only comparison.
          if (serialize(draft) !== savedRef.current || hideRef.current !== savedHideRef.current) return;
          savedRef.current = serialize(toDraft(config));
          savedHideRef.current = config.hideUrls === true;
          setDraft(toDraft(config));
          setHideUrls(config.hideUrls === true);
        })
        .catch(function (err) {
          console.error("ExternalLinkGroups settings: load failed", err);
        });
      // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [loadNonce]);

    /**
     * Sweep the library once and rank its domains.
     *
     * Only ever called from a click: opening the settings page must not cost a
     * library read. The page can be opened for a dozen reasons that have nothing
     * to do with suggestions (fixing an icon, reordering a button), and a sweep
     * of every performer/studio/group is the most expensive thing this plugin
     * does. The result also stays put until the user asks for a new one, so
     * revisiting the page does not throw away a list they were working through.
     *
     * The token guard is the only cancellation the page needs: a rescan, or an
     * unmount, makes the older promise's results irrelevant, and a late
     * `setState` on an unmounted tree is what React warns about.
     */
    var runScan = useCallback(function () {
      scanTokenRef.current += 1;
      var token = scanTokenRef.current;

      setScan(function (previous) {
        return Object.assign({}, previous, {
          status: "scanning",
          error: null,
          summary: [],
          links: 0,
          pages: 0,
          truncated: false,
          progress: null,
          defaults: {},
        });
      });
      setPicked({});

      Scan.scan({
        onProgress: function (progress) {
          if (token !== scanTokenRef.current || !mountedRef.current) return;
          setScan(function (previous) {
            return Object.assign({}, previous, { progress: progress });
          });
        },
      })
        .then(function (result) {
          if (token !== scanTokenRef.current || !mountedRef.current) return;

          var configured = {};
          draftRef.current.forEach(function (row) {
            S.parseDomainList(row.domain).domains.forEach(function (domain) {
              configured[domain] = true;
            });
          });

          var defaults = {};
          var checked = 0;
          for (var i = 0; i < result.summary.length && checked < S.SUGGEST_PRESELECT; i += 1) {
            var domain = result.summary[i].domain;
            if (configured[domain]) continue;
            defaults[domain] = true;
            checked += 1;
          }

          setScan({
            status: "done",
            error: null,
            summary: result.summary,
            totals: result.totals,
            links: result.links,
            pages: result.pages,
            truncated: result.truncated,
            progress: null,
            defaults: defaults,
          });
        })
        .catch(function (err) {
          if (token !== scanTokenRef.current || !mountedRef.current) return;
          console.error("ExternalLinkGroups settings: library scan failed", err);
          setScan(function (previous) {
            return Object.assign({}, previous, {
              status: "error",
              error: err && err.message ? err.message : String(err),
              summary: [],
              progress: null,
              defaults: {},
            });
          });
        });
    }, []);

    var dirty = serialize(draft) !== savedRef.current || hideUrls !== savedHideRef.current;
    var hasRowError = draft.some(function (row) {
      return !!row.error;
    });

    // Recomputed from the draft on every render, so the rows and the save bar can
    // never disagree about what is unsaved.
    var diff = describeDraft(draft, savedRef.current);

    var updateRow = useCallback(function (index, patch) {
      setDraft(function (rows) {
        return rows.map(function (row, i) {
          return i === index ? Object.assign({}, row, patch) : row;
        });
      });
    }, []);

    /**
     * Validate one row's domain text.
     *
     * The field holds one or more domains ("x.com; twitter.com"): the row is one
     * button, so several domains mean "same account". Returns canonical text so
     * the input settles to `a.com; b.com` after a blur, and names the offending
     * token when something is not a host — "Not a domain" on a row with four
     * entries is otherwise a guessing game.
     */
    var validateDomain = useCallback(
      function (value, index) {
        var parsed = S.parseDomainList(value);
        if (!parsed.domains.length) {
          return { text: value, error: "Not a domain — try example.com" };
        }
        if (parsed.invalid.length) {
          return { text: value, error: "Not a domain: “" + parsed.invalid[0] + "”" };
        }

        // First claim wins: a domain that another row already owns would give
        // two buttons the same URL, so this row has to give it up.
        var claimed = {};
        draft.forEach(function (row, i) {
          if (i === index) return;
          S.parseDomainList(row.domain).domains.forEach(function (domain) {
            claimed[domain] = true;
          });
        });

        for (var i = 0; i < parsed.domains.length; i += 1) {
          if (claimed[parsed.domains[i]]) {
            return { text: value, error: parsed.domains[i] + " is already in another row" };
          }
        }

        return { text: S.formatDomainList(parsed.domains), error: null };
      },
      [draft]
    );

    var onDomainChange = useCallback(
      function (index, value) {
        updateRow(index, { domain: value, error: null });
      },
      [updateRow]
    );

    var onDomainBlur = useCallback(
      function (index) {
        var row = draft[index];
        if (!row) return;
        var result = validateDomain(row.domain, index);
        updateRow(index, { domain: result.text, error: result.error });
      },
      [draft, updateRow, validateDomain]
    );

    var onAdd = useCallback(
      function (event) {
        if (event) event.preventDefault();

        var result = validateDomain(newDomain, -1);
        if (result.error) {
          setMessage({ kind: "error", text: result.error, where: "add" });
          return;
        }

        var used = 0;
        draft.forEach(function (row) {
          used += S.parseDomainList(row.domain).domains.length;
        });
        var incoming = S.parseDomainList(result.text).domains.length;
        if (used + incoming > S.MAX_DOMAINS) {
          setMessage({
            kind: "error",
            text: "At most " + S.MAX_DOMAINS + " domains — remove one before adding another.",
            where: "add",
          });
          return;
        }

        var newUid = newRowUid();
        setDraft(function (rows) {
          return rows.concat([{ uid: newUid, domain: result.text, enabled: true, separate: true, error: null }]);
        });
        setNewDomain("");
        setMessage(null);
      },
      [draft, newDomain, validateDomain]
    );

    var onMove = useCallback(function (index, delta) {
      var rowsNow = draftRef.current;
      var target = index + delta;
      if (!rowsNow || !rowsNow[index] || target < 0 || target >= rowsNow.length) return;

      var moved = rowsNow[index];
      var label = primaryDomain(moved) || "row";
      // The same direction button keeps focus unless the move landed on the
      // list boundary, where that button becomes disabled: then the opposite
      // direction on the same row takes focus (the effect falls back further
      // if the row is alone).
      var requested = delta < 0 ? "move-up" : "move-down";
      var atBoundary = (delta < 0 && target === 0) || (delta > 0 && target === rowsNow.length - 1);
      pendingFocusRef.current = {
        uid: moved.uid,
        action: atBoundary ? (delta < 0 ? "move-down" : "move-up") : requested,
      };

      setDraft(function (rows) {
        var t = index + delta;
        if (t < 0 || t >= rows.length) return rows;
        var next = rows.slice();
        var item = next.splice(index, 1)[0];
        next.splice(t, 0, item);
        return next;
      });
      setAnnouncement("Moved " + label + " to position " + (target + 1) + " of " + rowsNow.length + ".");
    }, []);

    var onRemove = useCallback(function (index) {
      var rowsNow = draftRef.current;
      if (!rowsNow || !rowsNow[index]) return;

      var removed = rowsNow[index];
      var label = primaryDomain(removed) || "row";
      // Focus lands on the next row's remove button, or the previous row's
      // when the last row went; an empty list hands it to the add-domain
      // input. Focus must never fall to <body> and a repeated Enter must not
      // delete a neighbour by accident.
      var nextRow = rowsNow[index + 1] || null;
      var previousRow = rowsNow[index - 1] || null;
      var focusRow = nextRow || previousRow;
      pendingFocusRef.current = focusRow
        ? { uid: focusRow.uid, action: "remove" }
        : { action: "add-input" };

      setDraft(function (rows) {
        return rows.filter(function (_row, i) {
          return i !== index;
        });
      });
      setAnnouncement("Removed " + label + ".");
    }, []);

    var togglePick = useCallback(function (domain, value) {
      setPicked(function (previous) {
        var next = Object.assign({}, previous);
        next[domain] = !!value;
        return next;
      });
    }, []);

    /**
     * Append domains to the draft. Additive only: an existing row is never
     * rewritten, reordered or re-flagged, and a domain that is already there is
     * skipped — that is what makes "Add selected" safe to press twice. The rule
     * itself is `Shared.appendDomains`, so it is the same one the tests check.
     */
    var addSuggested = useCallback(
      function (domains) {
        var result = S.appendDomains({ domains: draft.map(toEntry) }, domains);

        if (!result.added.length) {
          setMessage({
            kind: result.overflow ? "error" : "info",
            text: result.overflow
              ? "At most " + S.MAX_DOMAINS + " domains — remove one before adding another."
              : "Those domains are already on the list.",
            where: "list",
          });
          return;
        }

        var rows = result.added.map(function (item) {
          return {
            uid: newRowUid(),
            domain: S.formatDomainList(item.domains),
            enabled: item.enabled,
            separate: item.separate,
            error: null,
          };
        });

        setDraft(function (current) {
          return current.concat(rows);
        });
        setPicked({});
        setMessage({
          kind: "info",
          text:
            "Added " + rows.length + " domain" + (rows.length === 1 ? "" : "s") +
            " to the draft — review them, then Save changes." +
            (result.overflow
              ? " " + result.overflow + " did not fit under the " + S.MAX_DOMAINS + "-domain limit."
              : ""),
          where: "list",
        });
      },
      [draft]
    );

    var onSave = useCallback(
      function () {
        var invalid = draft.filter(function (row) {
          return row.error || !S.parseDomainList(row.domain).domains.length;
        });
        if (invalid.length) {
          setMessage({ kind: "error", text: "Fix the highlighted domains before saving.", where: "bar" });
          return;
        }

        var config = S.sanitizeConfig({
          hideUrls: hideUrls,
          domains: draft.map(function (row) {
            return {
              domains: S.parseDomainList(row.domain).domains,
              enabled: row.enabled,
              separate: row.separate,
            };
          }),
        });

        setSaving(true);
        Store.save(config)
          .then(function (result) {
            if (!mountedRef.current) return;
            setMode(result.mode);
            setDegraded(Store.degraded ? Store.degraded() : false);
            if (result.ok) {
              savedRef.current = serialize(toDraft(config));
              savedHideRef.current = config.hideUrls === true;
              setDraft(toDraft(config));
              setHideUrls(config.hideUrls === true);
              setSaveFailed(false);
              setMessage({ kind: "ok", text: "Saved.", where: "bar" });
              return;
            }
            // Stash refused the write, and since 0.4.3 the store adopts
            // nothing on a refusal: the draft on screen is the only copy.
            // Nothing the page treats as saved may advance — savedRef,
            // savedHideRef and the user's draft stay untouched so dirty stays
            // true and the Save button stays enabled as "Retry save".
            setSaveFailed(true);
            var detail = result.error && result.error.message ? " (" + result.error.message + ")" : "";
            setMessage({
              kind: "error",
              text:
                "Stash rejected the write — nothing was saved, here or on the server. Press Retry save to try again." +
                detail,
              where: "bar",
              code: "write",
            });
          })
          .finally(function () {
            if (mountedRef.current) setSaving(false);
          });
      },
      [draft, hideUrls]
    );

    var onReset = useCallback(function () {
      setSaving(true);
      Store.reset()
        .then(function (result) {
          if (!mountedRef.current) return;
          setMode(Store.storageMode());
          setDegraded(Store.degraded ? Store.degraded() : false);
          // Same rule as Save: the store only adopts a config the server
          // accepted, so a refused clear leaves memory, the draft and the
          // saved snapshot exactly where they were.
          if (result && result.ok === false) {
            setConfirming(false);
            setMessage({
              kind: "error",
              text: "Stash rejected the clear — the list was not cleared on the server. Nothing was changed here either; press Clear configuration to try again.",
              where: "tail",
              code: "write",
            });
            return;
          }
          var config = Store.get();
          savedRef.current = serialize(toDraft(config));
          savedHideRef.current = config.hideUrls === true;
          setDraft(toDraft(config));
          setHideUrls(config.hideUrls === true);
          setSaveFailed(false);
          setConfirming(false);
          setMessage({ kind: "info", text: "Configuration cleared.", where: "tail" });
        })
        .finally(function () {
          if (mountedRef.current) setSaving(false);
        });
    }, []);

    var onClearCache = useCallback(function () {
      Icons.clear();
      bumpRevision(function (n) {
        return n + 1;
      });
      setMessage({ kind: "info", text: "Icon cache cleared; icons will be fetched again.", where: "icons" });
    }, [bumpRevision]);

    var onDiscard = useCallback(function () {
      setDraft(toDraft({ domains: readSaved(savedRef.current) }));
      setHideUrls(savedHideRef.current);
      setSaveFailed(false);
      setMessage(null);
    }, []);

    // Stash pins its own nav to the bottom of the viewport below the xl
    // breakpoint, so a bar stuck at bottom: 0 lands behind it — the one width
    // where the save button would be unreachable while scrolling. Measured
    // rather than assumed: the nav is absent on wide screens and its height is
    // Stash's to change.
    var navPair = useState(0);
    var navHeight = navPair[0];
    var setNavHeight = navPair[1];

    useEffect(function () {
      function measure() {
        var nav = document.querySelector(".top-nav");
        var height = 0;
        if (nav) {
          var rect = nav.getBoundingClientRect();
          var style = window.getComputedStyle(nav);
          if (style.position === "fixed" && rect.bottom >= window.innerHeight - 1) {
            height = Math.round(rect.height);
          }
        }
        setNavHeight(height);
      }

      measure();
      window.addEventListener("resize", measure);
      return function () {
        window.removeEventListener("resize", measure);
      };
    }, []);

    // Refs, so the listeners below never need rebinding: a handler that captured
    // `dirty` from an old render would either miss the keypress or double-fire.
    var saveRef = useRef(onSave);
    saveRef.current = onSave;
    var blockedRef = useRef(false);
    blockedRef.current = saving || hasRowError || !dirty;

    /**
     * Ctrl/Cmd+S.
     *
     * Half of "I forgot to save" is scroll position and the other half is muscle
     * memory from every other editor with a save button. The sticky bar covers
     * the first half; this covers the second from anywhere on the page.
     */
    useEffect(function () {
      function onKeyDown(event) {
        if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey) return;
        if (event.key !== "s" && event.key !== "S") return;
        // Claim the shortcut even when there is nothing to write: otherwise a
        // Ctrl+S on a clean page opens the browser's "save page" dialog, which
        // reads as the page failing to notice the key at all.
        event.preventDefault();
        if (blockedRef.current) return;
        saveRef.current();
      }

      window.addEventListener("keydown", onKeyDown);
      return function () {
        window.removeEventListener("keydown", onKeyDown);
      };
    }, []);

    // A sticky bar only protects the visit that is still on screen. Closing the
    // tab with a pending draft is the other way this page lost work.
    useEffect(
      function () {
        if (!dirty) return undefined;
        function warn(event) {
          event.preventDefault();
          event.returnValue = "";
        }
        window.addEventListener("beforeunload", warn);
        return function () {
          window.removeEventListener("beforeunload", warn);
        };
      },
      [dirty]
    );

    // Editing again retires the previous save's report, so the bar goes back to
    // describing the draft instead of an attempt that no longer applies.
    useEffect(
      function () {
        if (!dirty) return;
        setMessage(function (previous) {
          return previous && previous.where === "bar" ? null : previous;
        });
      },
      [dirty]
    );

    // Focus follows the Clear-configuration confirm: to Cancel when the group
    // opens, back to the trigger when it closes (Cancel, Esc, or a finished
    // clear). Runs only on a change of `confirming`, never on first mount.
    useEffect(function () {
      if (confirming) {
        confirmWasOpenRef.current = true;
        if (clearCancelRef.current && typeof clearCancelRef.current.focus === "function") {
          clearCancelRef.current.focus();
        }
        return;
      }
      if (!confirmWasOpenRef.current) return;
      confirmWasOpenRef.current = false;
      if (clearTriggerRef.current && typeof clearTriggerRef.current.focus === "function") {
        clearTriggerRef.current.focus();
      }
    }, [confirming]);

    // Focus survives the reorder/removal that follows ↑/↓/✕. Rows are keyed by
    // uid and the one-shot target is looked up in the committed DOM by
    // data-row-uid — never by an array index that has already shifted.
    useEffect(function () {
      var pending = pendingFocusRef.current;
      if (!pending) return undefined;
      pendingFocusRef.current = null;
      if (typeof document === "undefined" || typeof document.querySelectorAll !== "function") return undefined;

      var target = null;
      if (pending.action === "add-input") {
        target = document.querySelector(".elg-set__add input");
      } else if (pending.action === "suggest-add") {
        // The suggestion that was added has left the list; its neighbour's Add
        // button takes the caret. When nothing is left the add-domain input
        // does (see the empty case below).
        var suggestRows = document.querySelectorAll(".elg-set__suggest-row[data-suggest-domain]");
        for (var s = 0; s < suggestRows.length; s += 1) {
          if (suggestRows[s].getAttribute("data-suggest-domain") !== pending.domain) continue;
          var suggestButton = suggestRows[s].querySelector("button");
          if (suggestButton && !suggestButton.disabled) target = suggestButton;
          break;
        }
        if (!target) target = document.querySelector(".elg-set__add input");
      } else if (pending.uid) {
        var rowNodes = document.querySelectorAll(".elg-set__rows .elg-set__row[data-row-uid]");
        for (var i = 0; i < rowNodes.length; i += 1) {
          if (rowNodes[i].getAttribute("data-row-uid") !== pending.uid) continue;
          var node = rowNodes[i];
          var wanted = pending.action
            ? node.querySelector('[data-row-action="' + pending.action + '"]')
            : null;
          if (wanted && !wanted.disabled) {
            target = wanted;
          } else {
            // A move that landed on the list boundary disables the same
            // direction button. Stay on the row: try the opposite direction,
            // then remove, then the row's own domain field.
            var fallbacks = ["move-up", "move-down", "remove"];
            for (var j = 0; j < fallbacks.length; j += 1) {
              var candidate = node.querySelector('[data-row-action="' + fallbacks[j] + '"]');
              if (candidate && !candidate.disabled) {
                target = candidate;
                break;
              }
            }
            if (!target) target = node.querySelector('[data-row-field="domain"]');
          }
          break;
        }
      }

      if (target && typeof target.focus === "function") {
        try {
          target.focus({ preventScroll: true });
        } catch (err) {
          target.focus();
        }
      }
      return undefined;
    });

    var onRefreshIcon = useCallback(function (domain) {
      Icons.refresh(domain).then(function () {
        bumpRevision(function (n) {
          return n + 1;
        });
      });
    }, [bumpRevision]);

    // --- suggestions ------------------------------------------------------
    // Recomputed from the current draft, not cached: adding a domain, renaming
    // one or clearing the list must all move the suggestion list with it.
    var configuredDomains = {};
    draft.forEach(function (row) {
      S.parseDomainList(row.domain).domains.forEach(function (domain) {
        configuredDomains[domain] = true;
      });
    });

    var scanDone = scan.status === "done";
    var suggestions = scanDone
      ? S.suggestDomains({ domains: draft.map(toEntry) }, scan.summary, S.SUGGEST_LIMIT)
      : [];

    var configuredHits = 0;
    if (scanDone) {
      scan.summary.forEach(function (item) {
        if (configuredDomains[item.domain]) configuredHits += 1;
      });
    }

    var isPicked = function (domain) {
      if (typeof picked[domain] === "boolean") return picked[domain];
      return !!scan.defaults[domain];
    };

    var selectedDomains = suggestions
      .filter(function (item) {
        return isPicked(item.domain);
      })
      .map(function (item) {
        return item.domain;
      });

    var scanText = "";
    if (scan.status === "scanning") {
      scanText = scan.progress
        ? "Scanning… " + scan.progress.links + " link" + (scan.progress.links === 1 ? "" : "s") +
          " from page " + scan.progress.pages + "."
        : "Scanning performer, studio and group links…";
    } else if (scan.status === "error") {
      scanText = "Scan failed: " + scan.error + ". Adding domains by hand below still works.";
    } else if (scanDone) {
      var totals = scan.totals || {};
      scanText =
        scan.summary.length + " domain" + (scan.summary.length === 1 ? "" : "s") +
        " across " + scan.links + " link" + (scan.links === 1 ? "" : "s") +
        " (performers " + (totals.performers || 0) +
        ", studios " + (totals.studios || 0) +
        ", groups " + (totals.groups || 0) + ").";
      if (configuredHits) {
        scanText += " " + configuredHits + " already configured — left untouched.";
      }
      if (scan.truncated) {
        scanText += " The sweep stopped after " + scan.pages + " pages, so treat this as a partial count.";
      }
      if (!suggestions.length && draft.length >= S.MAX_DOMAINS) {
        scanText += " The list is full — remove a domain to make room for another.";
      } else if (!suggestions.length && scan.summary.length && !configuredHits) {
        scanText += " Nothing left to suggest.";
      } else if (!suggestions.length && !scan.summary.length) {
        scanText += " No link in this library resolves to a hostname yet.";
      }
    } else {
      scanText =
        "Not scanned yet — the scan reads the URL list of every performer, studio and group, and ranks the domains they point at. Nothing is written until you save.";
    }

    // Adding a suggestion removes its row from the list, so the button that was
    // just pressed is about to be gone. The caret goes to the next suggestion
    // (or the one above it, or the add-domain input when that was the last)
    // rather than falling to <body>.
    var addOneSuggestion = function (domain) {
      var at = -1;
      for (var i = 0; i < suggestions.length; i += 1) {
        if (suggestions[i].domain === domain) { at = i; break; }
      }
      var next = suggestions[at + 1] || suggestions[at - 1] || null;
      pendingFocusRef.current = next
        ? { action: "suggest-add", domain: next.domain }
        : { action: "add-input" };
      addSuggested([domain]);
    };

    var addSelectedSuggestions = function () {
      var remaining = suggestions.filter(function (item) {
        return selectedDomains.indexOf(item.domain) === -1;
      });
      pendingFocusRef.current = remaining.length
        ? { action: "suggest-add", domain: remaining[0].domain }
        : { action: "add-input" };
      addSuggested(selectedDomains);
    };

    var suggestionRows = suggestions.map(function (item) {
      var selected = isPicked(item.domain);
      return h(
        "li",
        { key: item.domain, className: "elg-set__suggest-row", "data-suggest-domain": item.domain },
        h(
          "label",
          { className: "elg-set__check elg-set__suggest-label", title: item.sample || item.domain },
          h("input", {
            type: "checkbox",
            checked: selected,
            onChange: function (event) {
              togglePick(item.domain, event.target.checked);
            },
          }),
          h("span", null, item.domain)
        ),
        h(
          "span",
          { className: "elg-set__suggest-count" },
          item.count === 1 ? "1 link" : item.count + " links"
        ),
        h(
          "button",
          {
            type: "button",
            className: "btn btn-sm btn-secondary",
            "aria-label": "Add " + item.domain + " to the list",
            onClick: function () {
              addOneSuggestion(item.domain);
            },
          },
          "Add"
        )
      );
    });

    /** The one message, rendered on the surface that produced it. */
    function notice(where) {
      if (!message || message.where !== where) return null;
      return h(
        "p",
        {
          className: "elg-set__notice elg-set__notice--" + message.kind,
          role: message.kind === "error" ? "alert" : "status",
        },
        message.text
      );
    }

    var domainCount = 0;
    draft.forEach(function (row) {
      domainCount += S.parseDomainList(row.domain).domains.length;
    });

    var shortcut = isMac() ? "\u2318S" : "Ctrl S";

    var rows = draft.map(function (row, index) {
      var primary = primaryDomain(row);
      var mark = row.uid
        ? diff.marks[row.uid]
        : diff.marks[keyOf(entryOf(row))];
      // The error message has an id of its own so the input can point at it:
      // a row with an invalid domain announces why, not only that it is
      // invalid. Rows share the uid the key uses, so the id stays with the row
      // when the list is reordered.
      var errorId = "elg-set-error-" + row.uid;
      return h(
        "li",
        {
          key: row.uid,
          "data-row-uid": row.uid,
          className:
            "elg-set__row" +
            (mark ? " elg-set__row--" + mark : "") +
            (row.error ? " elg-set__row--invalid" : "") +
            (row.enabled ? "" : " elg-set__row--off"),
        },
        h(
          "div",
          { className: "elg-set__cell elg-set__cell--domain" },
          h("input", {
            type: "text",
            className: "form-control form-control-sm",
            value: row.domain,
            spellCheck: false,
            autoComplete: "off",
            "data-row-field": "domain",
            // Every row used to answer to "Domains": a screen reader reading
            // the field list heard the same name six times. The row number and
            // its primary domain name the field it actually edits.
            "aria-label": "Domains for row " + (index + 1) + (primary ? " — " + primary : ""),
            "aria-invalid": row.error ? "true" : "false",
            "aria-describedby": row.error ? errorId : undefined,
            // The one hint that this field takes a list. It sits in the tooltip
            // rather than in the row so the table keeps one line per site.
            title: "One row can list several domains separated by “;” — they share one button, and the first domain's icon is used",
            placeholder: "example.com; second.com",
            onChange: function (event) {
              onDomainChange(index, event.target.value);
            },
            onBlur: function () {
              onDomainBlur(index);
            },
          }),
          row.error ? h("span", { className: "elg-set__error", id: errorId }, row.error) : null
        ),
        h(
          "div",
          { className: "elg-set__cell elg-set__cell--flags" },
          h(Checkbox, {
            label: "Enabled",
            title: "Off: the link stays with Stash's original buttons",
            checked: row.enabled,
            onChange: function (value) {
              updateRow(index, { enabled: value });
            },
          }),
          h(Checkbox, {
            label: "Separate button",
            title: "On: own icon button. Off: shares one “Configured links” button",
            checked: row.separate,
            disabled: !row.enabled,
            onChange: function (value) {
              updateRow(index, { separate: value });
            },
          })
        ),
        h(
          "div",
          { className: "elg-set__cell elg-set__cell--icon" },
          h(IconPreview, { domain: primary, revision: revision }),
          h(
            "button",
            {
              type: "button",
              className: "btn btn-sm btn-secondary elg-set__icon-button",
              title: "Fetch this icon again",
              "aria-label": "Refresh icon for " + (primary || "this row"),
              onClick: function () {
                onRefreshIcon(primary);
              },
            },
            "\u21bb"
          )
        ),
        h(
          "div",
          { className: "elg-set__cell elg-set__cell--order" },
          h(
            "button",
            {
              type: "button",
              className: "btn btn-sm btn-secondary",
              "data-row-action": "move-up",
              disabled: index === 0,
              title: "Move up",
              "aria-label": "Move " + (primary || "row") + " up",
              onClick: function () {
                onMove(index, -1);
              },
            },
            "\u2191"
          ),
          h(
            "button",
            {
              type: "button",
              className: "btn btn-sm btn-secondary",
              "data-row-action": "move-down",
              disabled: index === draft.length - 1,
              title: "Move down",
              "aria-label": "Move " + (primary || "row") + " down",
              onClick: function () {
                onMove(index, 1);
              },
            },
            "\u2193"
          ),
          h(
            "button",
            {
              type: "button",
              className: "btn btn-sm btn-danger",
              "data-row-action": "remove",
              title: "Remove",
              "aria-label": "Remove " + (primary || "row"),
              onClick: function () {
                onRemove(index);
              },
            },
            "\u2715"
          )
        )
      );
    });

    // What the bar says, and in which tone. A message always wins: it reports the
    // last attempt, and the draft summary would read as if nothing had happened.
    // A row that cannot be saved replaces both — a disabled button with no stated
    // reason is a failure this page has already had once.
    var saveBarMessage = message && message.where === "bar" ? message : null;
    var saveBarTitle;
    var saveBarDetail = "";
    if (hasRowError && dirty) {
      saveBarTitle = "Fix the highlighted domain";
      saveBarDetail = "Save is paused until it is valid";
    } else if (saveBarMessage) {
      saveBarTitle = saveBarMessage.text;
    } else {
      saveBarTitle = "Unsaved changes";
      // The row diff cannot describe the page-level switch, so it is named
      // here instead of letting a switch-only change read as a bare
      // "Unsaved changes" with no detail under it.
      var detailParts = describeChanges(diff);
      if (hideUrls !== savedHideRef.current) {
        detailParts = [detailParts, hideUrls ? "URL list hidden" : "URL list shown"]
          .filter(Boolean)
          .join(" \u00b7 ");
      }
      saveBarDetail = detailParts;
    }
    var saveBarTone = hasRowError && dirty ? "error" : saveBarMessage ? saveBarMessage.kind : "dirty";
    var saveBarVisible = dirty || !!saveBarMessage;

    return h(
      "div",
      { className: "elg-set", style: { "--elg-nav-h": navHeight + "px" } },
      h(
        "header",
        { className: "elg-set__header" },
        h("h1", { className: "elg-set__title" }, "External Link Groups"),
        h(
          "p",
          { className: "elg-set__lede" },
          "The sites you actually use, promoted out of Stash's generic link menu. Each row is one button; list several domains in a row (x.com; twitter.com) when they are the same account — one link opens directly, several open the list."
        )
      ),

      h(
        "section",
        { className: "elg-set__section", "aria-labelledby": "elg-set-page" },
        h(
          "div",
          { className: "elg-set__sectionHead" },
          h("h2", { className: "elg-set__heading", id: "elg-set-page" }, "Detail pages")
        ),
        h(
          "div",
          { className: "elg-set__option" },
          h(Checkbox, {
            label: "Hide the URLs list under the header",
            title: "Stash prints a studio's whole URL list again below its header. The buttons above already open every one of those links.",
            checked: hideUrls,
            onChange: setHideUrls,
          })
        ),
        h(
          "p",
          { className: "elg-set__hint" },
          "Only the repeated list goes away: every link stays one click away in the icon buttons, and the URLs field in the edit form still works. Saving applies it without a reload."
        )
      ),

      h(
        "section",
        { className: "elg-set__section", "aria-labelledby": "elg-set-domains" },
        h(
          "div",
          { className: "elg-set__sectionHead" },
          h("h2", { className: "elg-set__heading", id: "elg-set-domains" }, "Domains"),
          draft.length
            ? h(
                "span",
                { className: "elg-set__count", title: "At most " + S.MAX_DOMAINS + " domains" },
                domainCount + " of " + S.MAX_DOMAINS
              )
            : null
        ),

        draft.length === 0
          ? h("p", { className: "elg-set__empty" }, "Nothing configured yet. Add a domain below — onlyfans.com, for example — or scan the library for suggestions.")
          : h(
              "div",
              { className: "elg-set__table" },
              h(
                "div",
                { className: "elg-set__row elg-set__row--head", "aria-hidden": "true" },
                h("span", { className: "elg-set__cell elg-set__cell--domain" }, "Domain"),
                h("span", { className: "elg-set__cell elg-set__cell--flags" }, "Behaviour"),
                h("span", { className: "elg-set__cell elg-set__cell--icon" }, "Icon"),
                h("span", { className: "elg-set__cell elg-set__cell--order" }, "Order")
              ),
              h("ul", { className: "elg-set__rows" }, rows)
            ),

        h(
          "form",
          { className: "elg-set__add", onSubmit: onAdd },
          h("input", {
            type: "text",
            className: "form-control form-control-sm",
            placeholder: "example.com",
            value: newDomain,
            spellCheck: false,
            autoComplete: "off",
            "aria-label": "Domain to add",
            onChange: function (event) {
              setNewDomain(event.target.value);
            },
          }),
          h(
            "button",
            { type: "submit", className: "btn btn-sm btn-secondary", disabled: !newDomain.trim() },
            "Add"
          )
        ),
        notice("add"),

        h(
          "details",
          { className: "elg-set__help" },
          h("summary", null, "What the two options do"),
          h(
            "ul",
            { className: "elg-set__rules" },
            h("li", null, h("strong", null, "Disabled"), " — the link is left to Stash, which shows it exactly as it did before this plugin."),
            h("li", null, h("strong", null, "Enabled + separate"), " — own icon button, icon fetched and cached from the site."),
            h("li", null, h("strong", null, "Enabled, not separate"), " — grouped into one “Configured links” button (no icon fetch)."),
            h(
              "li",
              null,
              h("strong", null, "Several domains in one row"),
              " — separate them with “;” (x.com; twitter.com) when they are the same account: one button, the first domain's icon and label, and every link from both sites in one list."
            )
          )
        )
      ),

      h(
        "section",
        { className: "elg-set__section", "aria-labelledby": "elg-set-suggest" },
        h(
          "div",
          { className: "elg-set__sectionHead" },
          h("h2", { className: "elg-set__heading", id: "elg-set-suggest" }, "Suggested from your library"),
          h(
            "button",
            {
              type: "button",
              // Primary only while there is nothing to add — otherwise it
              // competes with "Add selected" for the eye.
              className: "btn btn-sm " + (suggestions.length ? "btn-secondary" : "btn-primary"),
              disabled: scan.status === "scanning",
              onClick: runScan,
            },
            scan.status === "scanning"
              ? "Scanning…"
              : scan.status === "idle"
                ? "Scan library"
                : "Rescan library"
          )
        ),
        h(
          "p",
          { className: "elg-set__scan" + (scan.status === "error" ? " elg-set__scan--error" : ""), role: "status" },
          scanText
        ),
        suggestions.length
          ? h("ul", { className: "elg-set__suggest" }, suggestionRows)
          : null,
        suggestions.length
          ? h(
              "div",
              { className: "elg-set__actions" },
              h(
                "button",
                {
                  type: "button",
                  className: "btn btn-sm btn-primary",
                  disabled: scan.status === "scanning" || selectedDomains.length === 0,
                  onClick: function () {
                    addSelectedSuggestions();
                  },
                },
                "Add selected" + (selectedDomains.length ? " (" + selectedDomains.length + ")" : "")
              )
            )
          : null,
        notice("list"),
        h(
          "details",
          { className: "elg-set__help" },
          h("summary", null, "How the scan works"),
          h(
            "p",
            { className: "elg-set__note" },
            "Stash stores a URL list on every performer, studio and group. The scan reads those lists on demand, drops the links that cannot be parsed and ranks what is left by how many links use each domain. It is a click rather than something this page does on open, because it walks the whole library and most visits are about something else. Accepting a suggestion only fills in the draft above: a domain you already configured keeps the flags you gave it, and nothing reaches the server until you save."
          )
        )
      ),

      h(
        "section",
        { className: "elg-set__section", "aria-labelledby": "elg-set-icons" },
        h(
          "div",
          { className: "elg-set__sectionHead" },
          h("h2", { className: "elg-set__heading", id: "elg-set-icons" }, "Icons"),
          h(
            "button",
            { type: "button", className: "btn btn-sm btn-secondary", onClick: onClearCache },
            "Clear cache"
          )
        ),
        h(
          "p",
          { className: "elg-set__note" },
          "Fetched from the site's own /favicon.ico first, then DuckDuckGo, then Google — 30 days for a hit, 6 hours for a miss."
        ),
        notice("icons"),
        h(
          "details",
          { className: "elg-set__help" },
          h("summary", null, "Where icons come from"),
          h(
            "p",
            { className: "elg-set__note" },
            "Only the source URL is cached — the browser caches the image itself. A failed image falls through to the next source automatically. Both services answer “no icon for this site” with a 404 that still carries a picture, so DuckDuckGo's placeholder (a grey chevron) is recognised by its size and only used when nothing better loads — a site behind Cloudflare, for example, still gets its real icon from the next source."
          )
        )
      ),

      h(
        "div",
        { className: "elg-set__tail" },
        degraded
          ? h(
              "div",
              { className: "elg-set__storage elg-set__storage--degraded", role: "status" },
              h(
                "span",
                null,
                "Stash's plugin configuration could not be reached, so the copy saved in this browser is on screen — it may be out of date."
              ),
              h(
                "button",
                {
                  type: "button",
                  className: "elg-set__link",
                  onClick: function () {
                    setLoadNonce(function (n) {
                      return n + 1;
                    });
                  },
                },
                "Retry reading the server copy"
              )
            )
          : h(
              "p",
              { className: "elg-set__storage" },
              mode === "server"
                ? "Stored in Stash's plugin configuration (follows you across browsers)."
                : "CommunityScriptsUILibrary is not installed, so this is stored in this browser's localStorage only."
            ),
        confirming
          ? h(
              "div",
              {
                className: "elg-set__confirm",
                role: "group",
                "aria-label": "Confirm clearing the configuration",
                // Esc backs out of a destructive confirm, the way it does in a
                // dialog: the group is small and inline, but the key is the one
                // everyone tries first.
                onKeyDown: function (event) {
                  if (event.key === "Escape") {
                    event.stopPropagation();
                    setConfirming(false);
                  }
                },
              },
              h("span", { className: "elg-set__confirmText" }, "Clear every domain?"),
              h(
                "button",
                { type: "button", className: "btn btn-sm btn-danger", onClick: onReset, disabled: saving },
                "Clear"
              ),
              h(
                "button",
                {
                  type: "button",
                  className: "btn btn-sm btn-secondary",
                  ref: clearCancelRef,
                  onClick: function () {
                    setConfirming(false);
                  },
                },
                "Cancel"
              )
            )
          : h(
              "button",
              {
                type: "button",
                className: "elg-set__link",
                ref: clearTriggerRef,
                onClick: function () {
                  setMessage(null);
                  setConfirming(true);
                },
              },
              "Clear configuration"
            )
      ),
      notice("tail"),

      // The save bar. Sticky rather than fixed: it is the page's last child, so
      // it sits at the end of the document and pins to the bottom of the viewport
      // for every scroll position above that — no offsets to keep in sync with
      // Stash's nav, and nothing overlaps when the page is short.
      saveBarVisible
        ? h(
            "div",
            {
              className: "elg-set__save elg-set__save--" + saveBarTone,
              role: "region",
              "aria-label": dirty ? "Unsaved changes" : "Save result",
            },
            h(
              "span",
              { className: "elg-set__saveLabel", role: "status" },
              h("strong", null, saveBarTitle),
              saveBarDetail ? h("span", { className: "elg-set__saveDetail" }, saveBarDetail) : null
            ),
            h(
              "div",
              { className: "elg-set__saveActions" },
              dirty ? h("kbd", { className: "elg-set__kbd" }, shortcut) : null,
              dirty
                ? h(
                    "button",
                    {
                      type: "button",
                      className: "btn btn-sm btn-secondary",
                      onClick: onDiscard,
                      disabled: saving,
                    },
                    "Discard"
                  )
                : null,
              h(
                "button",
                {
                  type: "button",
                  className: "btn btn-sm btn-primary",
                  onClick: onSave,
                  disabled: saving || !dirty || hasRowError,
                },
                saving ? "Saving\u2026" : saveFailed ? "Retry save" : "Save changes"
              ),
              saveBarMessage
                ? h(
                    "button",
                    {
                      type: "button",
                      className: "elg-set__dismiss",
                      title: "Dismiss",
                      "aria-label": "Dismiss this message",
                      onClick: function () {
                        setMessage(null);
                      },
                    },
                    "\u00d7"
                  )
                : null
            )
          )
        : null,
      // Polite live region for row reorder/remove results. The save bar's
      // own label is cleared when dirty flips, so these announcements need a
      // stable surface.
      h(
        "span",
        {
          className: "elg-set__sr",
          role: "status",
          "aria-live": "polite",
          "aria-atomic": "true",
        },
        announcement
      )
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
    console.error("ExternalLinkGroups settings: could not register route", err);
  }

  // This patch fires twice per render, once per SettingsToolsSection instance:
  // 1st = the "Tools" section (config.tools.heading), 2nd = "Scene Tools". The
  // tools go under "Tools" — a plugin page is a tool, not a scene operation —
  // so the even call passes through untouched and only the odd one adds the
  // group.
  var toolsSectionCalls = 0;

  // A plugin's page is not one of Stash's own rows. Stash's "Tools" section
  // holds the GraphQL playground, and a launcher that looked like one more of
  // its settings made that card read as five Stash tools. It goes into a group
  // of its own at the bottom of the card instead: one label row, `.setting`
  // rows underneath, the same element Stash uses for its own rows so no
  // stylesheet has to re-invent one.
  //
  // The group is shared. Stash exposes no patch container above the section
  // (`SettingSection` is not patchable), so it cannot be a third section: the
  // first plugin to render creates the group, and the rest find it in
  // `props.children` and append their row. That keeps one group however many of
  // the four are installed, and it stays inside React's tree — no DOM surgery
  // under a component that owns those nodes.
  var GROUP_MARK = "data-plugin-tools";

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

      // A `.setting` row: heading on the left, an empty action column on the
      // right (the label itself is the link), hairline between rows. Stash owns
      // the padding, the separator and the heading size; any theme that
      // restyles those rows restyles this one with them.
      var row = h(
        "div",
        { className: "setting" },
        h(
          "div",
          null,
          h("h3", null, h(Router.Link, { to: PLUGIN_ROUTE }, "External Link Groups")),
          h(
            "div",
            { className: "sub-heading" },
            "Per-site buttons and icons for performer, studio and group links"
          )
        ),
        h("div")
      );

      return withLauncherGroup(props, row);
    });
  } catch (err) {
    console.error("ExternalLinkGroups settings: could not register tools launcher", err);
  }
})();
