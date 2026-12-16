/**
 * AudioSupportLinks — "Soundtrack" tab on the scene page.
 *
 * Architecture:
 * - Injects a tab via PluginApi.patch.before on "ScenePage.Tabs" and
 *   "ScenePage.TabContent", positioned right after Stash's own details tab
 *   (the same anchor SceneVersions uses, so both tabs sit next to each other
 *   whichever order the plugins load in).
 * - `patch.before` handlers are chained and each returns the next argument list,
 *   so a plugin that returns `[{ children }]` (SceneVersions does) strips every
 *   other prop from the handlers behind it. `props.scene` is therefore treated
 *   as optional: the scene id falls back to the URL, and this plugin merges into
 *   the incoming props instead of replacing them, so it does not do the same to
 *   whatever loads after it.
 * - The tab is bidirectional but the data is not: a link lives on the *video*
 *   scene as `custom_fields["BGM_<audioSceneId>"] = "1"`. A video scene lists
 *   the audio it uses by reading its own keys; an audio scene lists the videos
 *   that use it with one native `custom_fields` + `NOT_NULL` query. Nothing is
 *   written twice, so there is no drift to reconcile.
 * - Linking an audio scene from the audio page writes to the picked video
 *   scene, because that is where the key belongs.
 * - All model rules live in AudioSupportShared.js (key encoding, GraphQL
 *   inputs, filters). This file is UI only.
 * - Data goes through the Apollo client on PluginApi.utils.StashService with
 *   `fetchPolicy: "no-cache"`, so a link written by another surface (or by the
 *   cleanup task) is never served from a stale cache.
 */
(function () {
  "use strict";

  var PluginApi = window.PluginApi;
  var shared = window.AudioSupportShared;

  if (!PluginApi || !PluginApi.patch || !PluginApi.React || !shared) {
    console.error("AudioSupport links: PluginApi or AudioSupportShared missing");
    return;
  }

  var React = PluginApi.React;
  var h = React.createElement;
  var useState = React.useState;
  var useEffect = React.useEffect;
  var useCallback = React.useCallback;
  var useRef = React.useRef;

  var libraries = PluginApi.libraries;
  var Bootstrap = libraries.Bootstrap;
  var Nav = Bootstrap.Nav;
  var Tab = Bootstrap.Tab;
  var Button = Bootstrap.Button;
  var Form = Bootstrap.Form;
  var Badge = Bootstrap.Badge;
  var Spinner = Bootstrap.Spinner;
  var Alert = Bootstrap.Alert;
  var Link = libraries.ReactRouterDOM.Link;

  var apolloClient = PluginApi.utils.StashService.getClient();
  var gql = libraries.Apollo && libraries.Apollo.gql;

  var TAB_KEY = "audio-support-links-panel";
  var DETAILS_TAB_KEY = "scene-details-panel";
  var LIST_PAGE_SIZE = 50;
  var PICKER_PAGE_SIZE = 20;
  var SEARCH_DEBOUNCE_MS = 300;
  // One request per chunk of ids: findScene has no "in" form (IntCriterionInput
  // takes a single Int), so a list is fetched with aliased findScene fields.
  var ID_CHUNK_SIZE = 40;

  var SCENE_FIELDS = "id title files { path duration video_codec width }";

  var SCENE_QUERY = gql`
    query AudioSupportLinksScene($id: ID!) {
      findScene(id: $id) {
        id
        title
        custom_fields
        files {
          path
          duration
          video_codec
          width
        }
      }
    }
  `;

  var SCENES_QUERY = gql`
    query AudioSupportLinksScenes($scene_filter: SceneFilterType, $filter: FindFilterType) {
      findScenes(scene_filter: $scene_filter, filter: $filter) {
        count
        scenes {
          id
          title
          files {
            path
            duration
            video_codec
            width
          }
        }
      }
    }
  `;

  var UPDATE_MUTATION = gql`
    mutation AudioSupportLinksUpdate($input: SceneUpdateInput!) {
      sceneUpdate(input: $input) {
        id
        custom_fields
      }
    }
  `;

  // ── Count pub/sub ─────────────────────────────────────────────────────
  // The tab label and the tab content are separate components rendered by two
  // different patches, so the label cannot read the pane's state. The pane
  // announces a new count after every write and the label re-renders.

  var countListeners = {};

  function onCountChange(sceneId, fn) {
    var key = String(sceneId);
    if (!countListeners[key]) countListeners[key] = [];
    countListeners[key].push(fn);
    return function () {
      countListeners[key] = (countListeners[key] || []).filter(function (l) {
        return l !== fn;
      });
    };
  }

  function emitCountChange(sceneId, count) {
    var listeners = countListeners[String(sceneId)] || [];
    for (var i = 0; i < listeners.length; i++) {
      try {
        listeners[i](count);
      } catch (err) {
        console.warn("AudioSupport links: count listener failed", err);
      }
    }
  }

  // ── Data layer ────────────────────────────────────────────────────────

  // A scene page mounts two components that both want the same scene: the tab
  // label (for the count) and the pane (for the list). Each used to issue its
  // own `findScene`, so opening the tab cost two identical requests. One short
  // cache covers both, and a write drops the entry so the next read is fresh —
  // this is our own lifetime, not Apollo's: the query still runs `no-cache`.
  var SCENE_CACHE_MS = 15000;
  var sceneCache = {};

  function forgetScene(sceneId) {
    delete sceneCache[String(sceneId)];
  }

  function queryScene(sceneId, fresh) {
    var key = String(sceneId);
    var now = Date.now();
    var hit = sceneCache[key];
    if (!fresh && hit && now - hit.at < SCENE_CACHE_MS) {
      return hit.promise;
    }
    var promise = apolloClient
      .query({
        query: SCENE_QUERY,
        variables: { id: key },
        fetchPolicy: "no-cache",
      })
      .then(function (res) {
        return (res && res.data && res.data.findScene) || null;
      });
    sceneCache[key] = { at: now, promise: promise };
    // The map is keyed by scene id, and a long session walks a lot of scenes:
    // drop anything past the window so it cannot grow for the life of the tab.
    for (var cachedKey in sceneCache) {
      if (Object.prototype.hasOwnProperty.call(sceneCache, cachedKey) && now - sceneCache[cachedKey].at >= SCENE_CACHE_MS) {
        delete sceneCache[cachedKey];
      }
    }
    // A failed read must not be cached: the next caller has to try again. The
    // handler returns nothing, so this derived promise never rejects and the
    // caller still gets the rejection from `promise`.
    promise.then(null, function () {
      forgetScene(key);
    });
    return promise;
  }

  function queryScenes(sceneFilter, filter) {
    return apolloClient
      .query({
        query: SCENES_QUERY,
        variables: { scene_filter: sceneFilter, filter: filter },
        fetchPolicy: "no-cache",
      })
      .then(function (res) {
        var findScenes = (res && res.data && res.data.findScenes) || null;
        return {
          count: findScenes && typeof findScenes.count === "number" ? findScenes.count : 0,
          scenes: (findScenes && findScenes.scenes) || [],
        };
      });
  }

  // findScene has no "in" form, so a list of linked scenes is fetched as
  // aliased fields in one request per chunk - with the ids as variables.
  //
  // The ids used to be concatenated into the query text. They are digit strings
  // from parseLinkKey today, so that was safe, but it was the only place in
  // this plugin that put external data into a GraphQL document: a future caller
  // that skipped the validator would have turned it into an injection. With
  // `$id0…` the document is a constant template and the ids are values.
  function buildScenesByIdsQuery(ids) {
    var fields = ids
      .map(function (_id, index) {
        return "s" + index + ": findScene(id: $id" + index + ") { " + SCENE_FIELDS + " }";
      })
      .join(" ");
    var definitions = ids
      .map(function (_id, index) {
        return "$id" + index + ": ID!";
      })
      .join(", ");
    return "query AudioSupportLinksByIds(" + definitions + ") { " + fields + " }";
  }

  function scenesByIdsVariables(ids) {
    var variables = {};
    for (var i = 0; i < ids.length; i += 1) {
      variables["id" + i] = String(ids[i]);
    }
    return variables;
  }

  // Canonical scene ids only, the same rule parseLinkKey enforces: a value that
  // is not a positive integer cannot name a scene, so it is dropped before it
  // reaches a query at all.
  function canonicalId(value) {
    var id = String(value == null ? "" : value);
    return /^[1-9][0-9]*$/.test(id) ? id : null;
  }

  function fetchScenesByIds(ids) {
    if (!ids || !ids.length) return Promise.resolve([]);
    var wanted = [];
    for (var w = 0; w < ids.length; w += 1) {
      var id = canonicalId(ids[w]);
      if (id !== null) wanted.push(id);
    }
    if (!wanted.length) return Promise.resolve([]);

    var chunks = [];
    for (var i = 0; i < wanted.length; i += ID_CHUNK_SIZE) {
      chunks.push(wanted.slice(i, i + ID_CHUNK_SIZE));
    }
    return Promise.all(
      chunks.map(function (chunk) {
        return apolloClient
          .query({
            query: gql(buildScenesByIdsQuery(chunk)),
            variables: scenesByIdsVariables(chunk),
            fetchPolicy: "no-cache",
          })
          .then(function (res) {
            var data = (res && res.data) || {};
            return chunk
              .map(function (_id, index) {
                return data["s" + index] || null;
              })
              .filter(Boolean);
          })
          .catch(function (err) {
            console.warn("AudioSupport links: could not load linked scenes", err);
            return [];
          });
      })
    ).then(function (groups) {
      var out = [];
      for (var g = 0; g < groups.length; g++) {
        for (var j = 0; j < groups[g].length; j++) out.push(groups[g][j]);
      }
      return out;
    });
  }

  function writeLinks(input) {
    return apolloClient.mutate({
      mutation: UPDATE_MUTATION,
      variables: { input: input },
    });
  }

  // ── Small presentational pieces ───────────────────────────────────────

  function sceneLabel(scene) {
    return shared.getSceneDisplayName(scene) || "Untitled";
  }

  function sceneDuration(scene) {
    var file = scene && scene.files && scene.files[0];
    return file ? shared.formatDuration(file.duration) : "";
  }

  // Where the caret goes when a row disappears. A write replaces the row that
  // owns the focused button, and focus dropped on <body> makes a keyboard user
  // tab in from the top of the page to reach the next row.
  var SEARCH_INPUT_ID = "audio-support-links-search";

  function unlinkId(rowId) { return "audio-support-links-unlink-" + rowId; }
  function confirmUnlinkId(rowId) { return "audio-support-links-confirm-" + rowId; }
  function linkId(rowId) { return "audio-support-links-link-" + rowId; }

  function focusById(id) {
    if (typeof document === "undefined" || !document || typeof document.getElementById !== "function") return false;
    var node = id && document.getElementById(id);
    if (!node || typeof node.focus !== "function") return false;
    node.focus();
    return true;
  }

  function LinkedRow(props) {
    var row = props.row;
    var label = sceneLabel(row);
    var duration = sceneDuration(row);
    var id = String(row.id);

    // The accessible name carries the scene id as well as the name: two files
    // called "01" in different folders are two rows with the same label.
    var name = (shared.getSceneDisplayName(row) || "Untitled") + " (scene " + id + ")";

    return h(
      "li",
      { className: "audio-support-links__row", onKeyDown: props.onKeyDown },
      h(
        Link,
        { to: "/scenes/" + id, className: "audio-support-links__name", title: label },
        label
      ),
      duration
        ? h("span", { className: "audio-support-links__meta" }, duration)
        : null,
      props.confirming
        ? h(
            React.Fragment,
            null,
            h(
              Button,
              {
                id: confirmUnlinkId(id),
                variant: "danger",
                size: "sm",
                className: "audio-support-links__action",
                disabled: props.busy,
                "aria-label": "Confirm unlink " + name,
                onClick: props.onConfirm,
              },
              props.busy ? "Working\u2026" : "Confirm unlink"
            ),
            h(
              Button,
              {
                variant: "secondary",
                size: "sm",
                className: "audio-support-links__action",
                disabled: props.busy,
                "aria-label": "Keep " + name + " linked",
                onClick: props.onCancel,
              },
              "Cancel"
            )
          )
        : h(
            Button,
            {
              id: unlinkId(id),
              variant: "danger",
              size: "sm",
              className: "audio-support-links__action",
              disabled: props.busy,
              "aria-label": "Unlink " + name,
              onClick: props.onAskConfirm,
            },
            props.busy ? "Working\u2026" : "Unlink"
          )
    );
  }

  function PickerRow(props) {
    var row = props.row;
    var label = sceneLabel(row);
    var duration = sceneDuration(row);
    var id = String(row.id);
    var name = (shared.getSceneDisplayName(row) || "Untitled") + " (scene " + id + ")";
    return h(
      "li",
      { className: "audio-support-links__row audio-support-links__row--picker" },
      h(
        Link,
        { to: "/scenes/" + id, className: "audio-support-links__name", title: label },
        label
      ),
      duration
        ? h("span", { className: "audio-support-links__meta" }, duration)
        : null,
      h(
        Button,
        {
          id: linkId(id),
          variant: "primary",
          size: "sm",
          className: "audio-support-links__action",
          disabled: props.busy,
          "aria-label": "Link " + name,
          onClick: props.onLink,
        },
        props.busy ? "Working\u2026" : "Link"
      )
    );
  }

  // ── Tab label ─────────────────────────────────────────────────────────

  function SoundtrackTabLabel(props) {
    var sceneId = props.sceneId ? String(props.sceneId) : null;
    var state = useState(null);
    var count = state[0];
    var setCount = state[1];

    useEffect(
      function () {
        if (!sceneId) return undefined;
        var cancelled = false;

        queryScene(sceneId)
          .then(function (scene) {
            if (cancelled || !scene) return null;
            if (!shared.isAudioScene(scene)) {
              setCount(shared.linkedAudioIds(scene.custom_fields).length);
              return null;
            }
            // Audio page: the number of videos using this track.
            return queryScenes(shared.reverseSceneFilter(sceneId), {
              per_page: 1,
            }).then(function (result) {
              if (!cancelled) setCount(result.count);
            });
          })
          .catch(function (err) {
            console.warn("AudioSupport links: label count failed", err);
          });

        var unsubscribe = onCountChange(sceneId, function (n) {
          if (!cancelled) setCount(n);
        });

        return function () {
          cancelled = true;
          unsubscribe();
        };
      },
      [sceneId]
    );

    return h(
      React.Fragment,
      null,
      "Soundtrack",
      count !== null && count > 0
        ? h(
            Badge,
            { pill: true, bg: "secondary", className: "audio-support-links__count" },
            String(count)
          )
        : null
    );
  }

  // ── Tab content ───────────────────────────────────────────────────────

  function SoundtrackTab(props) {
    var sceneId = props.sceneId ? String(props.sceneId) : null;

    var s0 = useState(null);
    var scene = s0[0];
    var setScene = s0[1];
    var s1 = useState(true);
    var loading = s1[0];
    var setLoading = s1[1];
    // A failed *load*: the list cannot be shown at all, so it owns the section.
    var s2 = useState(null);
    var loadError = s2[0];
    var setLoadError = s2[1];
    // A failed *write*: the list is still true, so it stays on screen and the
    // alert sits above it. One state for both used to wipe the list.
    var s2b = useState(null);
    var writeError = s2b[0];
    var setWriteError = s2b[1];
    var s3 = useState([]);
    var rows = s3[0];
    var setRows = s3[1];
    var s4 = useState(0);
    var total = s4[0];
    var setTotal = s4[1];
    var s5 = useState("");
    var term = s5[0];
    var setTerm = s5[1];
    var s6 = useState([]);
    var pickerRows = s6[0];
    var setPickerRows = s6[1];
    var s7 = useState(false);
    var searching = s7[0];
    var setSearching = s7[1];
    var s8 = useState(null);
    var busyId = s8[0];
    var setBusyId = s8[1];
    var s9 = useState("");
    var status = s9[0];
    var setStatus = s9[1];

    // How many rows each list has asked for. The queries return a `count`, so
    // "showing 20 of 57" is a fact about the server's answer rather than a
    // guess from the length of one page — and Load more asks for the next one.
    var s10 = useState(LIST_PAGE_SIZE);
    var listLimit = s10[0];
    var setListLimit = s10[1];
    var s11 = useState(PICKER_PAGE_SIZE);
    var pickerLimit = s11[0];
    var setPickerLimit = s11[1];
    var s12 = useState(0);
    var pickerTotal = s12[0];
    var setPickerTotal = s12[1];
    var s16 = useState(null);
    var searchError = s16[0];
    var setSearchError = s16[1];
    var s17 = useState(0);
    var searchNonce = s17[0];
    var setSearchNonce = s17[1];

    // The row waiting for "Confirm unlink". Unlinking writes to the library
    // with nothing to undo, so it takes two clicks on the same row — and Esc
    // or Cancel puts it back.
    var s18 = useState(null);
    var confirmId = s18[0];
    var setConfirmId = s18[1];
    // Set by a handler, consumed after the render that produced the node: a
    // click handler cannot focus what React has not drawn yet.
    var s19 = useState(null);
    var focusTarget = s19[0];
    var setFocusTarget = s19[1];

    var mounted = useRef(true);
    useEffect(function () {
      mounted.current = true;
      return function () {
        mounted.current = false;
      };
    }, []);

    var isAudio = scene ? shared.isAudioScene(scene) : false;

    // The scene's own state plus whatever list belongs to it: its linked audio
    // (video page) or the videos that use it (audio page).
    var load = useCallback(
      function () {
        if (!sceneId) return Promise.resolve();
        setLoading(true);
        return queryScene(sceneId)
          .then(function (fetched) {
            if (!mounted.current) return null;
            setScene(fetched);
            setLoadError(null);
            if (!fetched) {
              setRows([]);
              setTotal(0);
              return null;
            }
            if (!shared.isAudioScene(fetched)) {
              var ids = shared.linkedAudioIds(fetched.custom_fields);
              setTotal(ids.length);
              emitCountChange(sceneId, ids.length);
              return fetchScenesByIds(ids).then(function (list) {
                if (mounted.current) setRows(list);
              });
            }
            return queryScenes(shared.reverseSceneFilter(sceneId), {
              per_page: listLimit,
              sort: "path",
            }).then(function (result) {
              if (!mounted.current) return;
              setRows(result.scenes);
              setTotal(result.count);
              emitCountChange(sceneId, result.count);
            });
          })
          .catch(function (err) {
            console.error("AudioSupport links: load failed", err);
            if (mounted.current) {
              setLoadError("Could not load soundtrack links.");
              setRows([]);
              setTotal(0);
            }
          })
          .then(function () {
            if (mounted.current) setLoading(false);
          });
      },
      [sceneId, listLimit]
    );

    useEffect(
      function () {
        load();
      },
      [load]
    );

    useEffect(function () {
      if (!focusTarget) return;
      setFocusTarget(null);
      focusById(focusTarget);
    }, [focusTarget]);

    // Debounced picker search. The filter is built by the shared module so the
    // "audio-only" / "has a video stream" split has exactly one definition.
    //
    // The effect stores what the server answered and nothing else: which of
    // those rows is on screen is decided at render time, from the linked set
    // that the list already holds. That is what keeps `rows` (a new array after
    // every write) and `scene` (a new object after every re-read) out of the
    // dependencies — with either of them in there, every link or unlink bought
    // a second query 300 ms later for a list the user had not changed.
    var hasScene = !!scene;
    useEffect(
      function () {
        if (!sceneId || !hasScene) return undefined;
        var cancelled = false;
        setSearching(true);
        var timer = setTimeout(function () {
          var filter = isAudio
            ? shared.videoSceneFilter(term)
            : shared.audioSceneFilter(term);
          queryScenes(filter, { per_page: pickerLimit, sort: "path" })
            .then(function (result) {
              if (cancelled) return;
              setPickerRows(result.scenes);
              setPickerTotal(result.count);
              setSearchError(null);
            })
            .catch(function (err) {
              // A search that failed is not a search with no matches: the
              // picker says so, with a Retry, and never "No scenes match".
              console.warn("AudioSupport links: search failed", err);
              if (cancelled) return;
              setPickerRows([]);
              setSearchError("Could not search the library. See the browser console for the failed request.");
            })
            .then(function () {
              if (!cancelled) setSearching(false);
            });
        }, SEARCH_DEBOUNCE_MS);

        return function () {
          cancelled = true;
          clearTimeout(timer);
        };
      },
      [sceneId, hasScene, isAudio, term, pickerLimit, searchNonce]
    );

    // The write that could not be saved, kept so Retry can hand the same input
    // to Stash again instead of asking the user to find the row again.
    var pendingWrite = useRef(null);

    // A link always lives on the video scene, so from the audio page the write
    // targets the picked video and carries this scene's id.
    function applyWrite(input, done, focusAfter) {
      if (!input) return;
      pendingWrite.current = { input: input, done: done, focusAfter: focusAfter };
      setBusyId(input.id);
      setStatus("");
      setWriteError(null);
      writeLinks(input)
        .then(function () {
          if (!mounted.current) return;
          pendingWrite.current = null;
          setStatus(done);
          if (focusAfter) setFocusTarget(focusAfter);
          // The cached scene is one write old: drop it so the list below reads
          // the links as they are now, not as they were (see queryScene).
          forgetScene(sceneId);
          return load();
        })
        .catch(function (err) {
          console.error("AudioSupport links: write failed", err);
          if (!mounted.current) return;
          // The link is untouched — the write never landed — so the list stays
          // on screen and the alert above it offers Retry.
          setWriteError("Could not save the change; the link is unchanged.");
        })
        .then(function () {
          if (mounted.current) setBusyId(null);
        });
    }

    function retryWrite() {
      var last = pendingWrite.current;
      if (!last) {
        setWriteError(null);
        return;
      }
      applyWrite(last.input, last.done, last.focusAfter);
    }

    function handleLink(targetId) {
      var input = isAudio
        ? shared.linkInput(targetId, [sceneId])
        : shared.linkInput(sceneId, [targetId]);
      // The picker re-filters a third of a second later, so the caret goes to
      // the box the next choice starts in rather than to a row that is about
      // to disappear.
      applyWrite(input, "Linked.", SEARCH_INPUT_ID);
    }

    function askUnlink(targetId) {
      setConfirmId(String(targetId));
      setFocusTarget(confirmUnlinkId(targetId));
    }

    function cancelUnlink(targetId) {
      setConfirmId(null);
      setFocusTarget(unlinkId(targetId));
    }

    function confirmUnlink(targetId, index) {
      var input = isAudio
        ? shared.unlinkInput(targetId, [sceneId])
        : shared.unlinkInput(sceneId, [targetId]);
      var neighbour = rows[index + 1] || rows[index - 1];
      setConfirmId(null);
      applyWrite(input, "Unlinked.", neighbour ? unlinkId(neighbour.id) : SEARCH_INPUT_ID);
    }

    if (!sceneId) return null;

    var listHeading = isAudio ? "Videos using this audio" : "Linked audio";
    var pickerHeading = isAudio ? "Add a video" : "Add audio";
    var emptyText = isAudio
      ? "No video uses this audio yet. Search below to attach it to a video scene — the link is stored on the video, so this page always lists every scene that uses the track."
      : "No soundtrack linked yet. Search below to attach an audio scene — the link is stored on this scene, so each audio page can list the videos that use it.";
    var searchLabel = isAudio ? "Search video scenes by file path" : "Search audio scenes by file path";
    var searchPlaceholder = isAudio ? "Path contains\u2026" : "Path contains\u2026";

    var listPageable = isAudio && rows.length < total;

    // Which candidates are on screen, decided here rather than in the search
    // effect: the linked set changes with every write, and a set that is only
    // read at render time cannot make the effect re-query. This is also what
    // makes a row disappear the moment it is linked, without a second request.
    var linkedNow = {};
    var linkedIds = isAudio
      ? rows.map(function (row) { return String(row.id); })
      : shared.linkedAudioIds(scene ? scene.custom_fields : null);
    for (var l = 0; l < linkedIds.length; l++) linkedNow[String(linkedIds[l])] = true;
    linkedNow[sceneId] = true;

    var pickerFetched = pickerRows.length;
    var visibleRows = pickerRows.filter(function (candidate) {
      return !linkedNow[String(candidate.id)];
    });
    var pickerHiddenSelf = 0;
    for (var s = 0; s < pickerRows.length; s++) {
      if (String(pickerRows[s].id) === sceneId) pickerHiddenSelf++;
    }
    var pickerHiddenLinked = Math.max(0, pickerFetched - visibleRows.length - pickerHiddenSelf);

    var hiddenAll = pickerHiddenLinked + pickerHiddenSelf;
    var pickerEmptyText;
    if (!term.trim()) {
      pickerEmptyText = "Type part of a file path to search.";
    } else if (pickerFetched === 0) {
      pickerEmptyText = "No scenes match that path.";
    } else if (hiddenAll === pickerHiddenSelf && pickerHiddenSelf > 0) {
      pickerEmptyText = "The only scene matching that path is this one — a scene cannot be linked to itself.";
    } else if (pickerFetched < pickerTotal) {
      pickerEmptyText =
        "All " + hiddenAll + " matches shown are already linked \u2014 use Load more to look further.";
    } else {
      pickerEmptyText =
        "All " + hiddenAll + " scene" + (hiddenAll === 1 ? "" : "s") + " matching that path " +
        (hiddenAll === 1 ? "is" : "are") + " already linked.";
    }

    return h(
      "div",
      { className: "audio-support-links" },
      h(
        "div",
        { className: "audio-support-links__section" },
        h(
          "h3",
          { className: "audio-support-links__heading" },
          listHeading,
          total > 0
            ? h("span", { className: "audio-support-links__heading-count" }, String(total))
            : null
        ),
        writeError
          ? h(
              "div",
              { className: "audio-support-links__error-row" },
              h(
                Alert,
                { variant: "danger", role: "alert", className: "audio-support-links__alert" },
                writeError
              ),
              h(
                Button,
                { variant: "secondary", size: "sm", onClick: retryWrite },
                "Retry"
              )
            )
          : null,
        loadError
          ? h(
              "div",
              // The list is unknown, so this is the only thing the section
              // says: an alert and a way to read it again. The empty sentence
              // ("No soundtrack linked yet") is a claim about the data and must
              // not be made when the data could not be read.
              { className: "audio-support-links__error-row" },
              h(
                Alert,
                { variant: "danger", role: "alert", className: "audio-support-links__alert" },
                loadError
              ),
              h(
                Button,
                { variant: "secondary", size: "sm", onClick: function () { load(); } },
                "Retry"
              )
            )
          : loading && !rows.length
            ? h(
                "div",
                { className: "audio-support-links__loading" },
                h(Spinner, { animation: "border", size: "sm", role: "status", "aria-hidden": "true" }),
                h("span", { className: "audio-support-links__loading-text" }, "Loading\u2026")
              )
            : rows.length
              ? h(
                  "div",
                  null,
                  h(
                    "ul",
                    { className: "audio-support-links__list", role: "list" },
                    rows.map(function (row, index) {
                      var id = String(row.id);
                      var confirming = confirmId === id;
                      return h(LinkedRow, {
                        key: "linked-" + id,
                        row: row,
                        confirming: confirming,
                        busy: busyId !== null && (busyId === id || busyId === sceneId),
                        onAskConfirm: function () { askUnlink(id); },
                        onConfirm: function () { confirmUnlink(id, index); },
                        onCancel: function () { cancelUnlink(id); },
                        onKeyDown: function (event) {
                          if (event.key === "Escape" && confirming) {
                            event.stopPropagation();
                            cancelUnlink(id);
                          }
                        },
                      });
                    })
                  ),
                  listPageable
                    ? h(
                        "div",
                        { className: "audio-support-links__pager" },
                        h(
                          "span",
                          { className: "audio-support-links__pager-count" },
                          "Showing " + rows.length + " of " + total
                        ),
                        h(
                          Button,
                          {
                            variant: "secondary",
                            size: "sm",
                            disabled: loading,
                            onClick: function () { setListLimit(listLimit + LIST_PAGE_SIZE); },
                          },
                          loading ? "Loading\u2026" : "Load more"
                        )
                      )
                    : null
                )
              : h("p", { className: "audio-support-links__empty" }, emptyText)
      ),
      h(
        "div",
        { className: "audio-support-links__section audio-support-links__section--picker" },
        h("h3", { className: "audio-support-links__heading" }, pickerHeading),
        h(
          Form.Group,
          { className: "audio-support-links__search", controlId: SEARCH_INPUT_ID },
          h(Form.Label, { className: "sr-only", htmlFor: SEARCH_INPUT_ID }, searchLabel),
          h(Form.Control, {
            type: "search",
            id: SEARCH_INPUT_ID,
            value: term,
            placeholder: searchPlaceholder,
            onChange: function (e) {
              setTerm(e.currentTarget.value);
            },
          })
        ),
        searchError
          ? h(
              "div",
              { className: "audio-support-links__error-row" },
              h(
                Alert,
                { variant: "danger", role: "alert", className: "audio-support-links__alert" },
                searchError
              ),
              h(
                Button,
                {
                  variant: "secondary",
                  size: "sm",
                  onClick: function () { setSearchNonce(searchNonce + 1); },
                },
                "Retry"
              )
            )
          : searching
            ? h(
                "div",
                { className: "audio-support-links__loading" },
                h(Spinner, { animation: "border", size: "sm", role: "status", "aria-hidden": "true" }),
                h("span", { className: "audio-support-links__loading-text" }, "Searching\u2026")
              )
            : visibleRows.length
              ? h(
                  "div",
                  null,
                  h(
                    "ul",
                    { className: "audio-support-links__list", role: "list" },
                    visibleRows.map(function (row) {
                      return h(PickerRow, {
                        key: "pick-" + row.id,
                        row: row,
                        busy: busyId === String(row.id) || busyId === sceneId,
                        onLink: function () {
                          handleLink(String(row.id));
                        },
                      });
                    })
                  ),
                  pickerFetched < pickerTotal
                    ? h(
                        "div",
                        { className: "audio-support-links__pager" },
                        h(
                          "span",
                          { className: "audio-support-links__pager-count" },
                          "Showing " + pickerFetched + " of " + pickerTotal
                        ),
                        h(
                          Button,
                          {
                            variant: "secondary",
                            size: "sm",
                            onClick: function () { setPickerLimit(pickerLimit + PICKER_PAGE_SIZE); },
                          },
                          "Load more"
                        )
                      )
                    : null
                )
              : h("p", { className: "audio-support-links__empty" }, pickerEmptyText)
      ),
      h(
        "div",
        {
          className: "audio-support-links__status",
          role: "status",
          "aria-live": "polite",
        },
        status
      )
    );
  }

  // ── Tab injection ─────────────────────────────────────────────────────

  // `patch.before` handlers are chained and each one returns the next argument
  // list, so a plugin that returns `[{ children }]` drops every other prop for
  // the handlers behind it. SceneVersions does exactly that, which means
  // `props.scene` may already be gone by the time this patch runs. The scene id
  // therefore falls back to the URL, and the patches below merge into the
  // incoming props instead of replacing them.
  function resolveSceneId(props) {
    if (props && props.scene && props.scene.id) return String(props.scene.id);
    var match = /\/scenes\/(\d+)/.exec((window.location && window.location.pathname) || "");
    return match ? match[1] : null;
  }

  // Insert right after Stash's details tab so the plugin tabs sit together
  // instead of being appended after every native tab.
  function findInsertIndex(children) {
    var arr = Array.isArray(children) ? children : [children];
    for (var i = 0; i < arr.length; i++) {
      var el = arr[i];
      if (!el || !el.props) continue;
      if (el.props.eventKey === DETAILS_TAB_KEY) return i + 1;
      var child = el.props.children;
      if (child && child.props && child.props.eventKey === DETAILS_TAB_KEY) return i + 1;
    }
    return arr.length;
  }

  function insertAfterDetailsTab(children, element) {
    // Another plugin may already have wrapped the tabs in a Fragment (that is
    // what SceneVersions returns). Insert into its array instead of appending a
    // sibling after it, or this tab lands behind every native tab.
    if (
      children &&
      !Array.isArray(children) &&
      children.props &&
      Array.isArray(children.props.children)
    ) {
      var inner = children.props.children.slice();
      inner.splice(findInsertIndex(inner), 0, element);
      return React.createElement(
        children.type,
        Object.assign({}, children.props, { children: inner })
      );
    }

    var arr = Array.isArray(children) ? children.slice() : [children];
    arr.splice(findInsertIndex(arr), 0, element);
    return React.createElement(React.Fragment, null, arr);
  }

  try {
    PluginApi.patch.before("ScenePage.Tabs", function (props) {
      try {
        var sceneId = resolveSceneId(props);
        if (!sceneId || !props) return [props];
        return [
          Object.assign({}, props, {
            children: insertAfterDetailsTab(
              props.children,
              h(
                Nav.Item,
                { key: TAB_KEY },
                h(Nav.Link, { eventKey: TAB_KEY }, h(SoundtrackTabLabel, { sceneId: sceneId }))
              )
            ),
          }),
        ];
      } catch (err) {
        console.error("AudioSupport links: ScenePage.Tabs patch failed", err);
        return [props];
      }
    });

    PluginApi.patch.before("ScenePage.TabContent", function (props) {
      try {
        var sceneId = resolveSceneId(props);
        if (!sceneId || !props) return [props];
        return [
          Object.assign({}, props, {
            children: insertAfterDetailsTab(
              props.children,
              h(
                Tab.Pane,
                { key: TAB_KEY, eventKey: TAB_KEY, mountOnEnter: true },
                h(SoundtrackTab, { sceneId: sceneId })
              )
            ),
          }),
        ];
      } catch (err) {
        console.error("AudioSupport links: ScenePage.TabContent patch failed", err);
        return [props];
      }
    });
  } catch (err) {
    console.error("AudioSupport links: patch registration failed", err);
  }
})();
