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

  function queryScene(sceneId) {
    return apolloClient
      .query({
        query: SCENE_QUERY,
        variables: { id: String(sceneId) },
        fetchPolicy: "no-cache",
      })
      .then(function (res) {
        return (res && res.data && res.data.findScene) || null;
      });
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

  // Ids arrive from parseLinkKey, which only ever returns digit strings, so
  // inlining them into the query text is safe.
  function buildScenesByIdsQuery(ids) {
    var fields = ids
      .map(function (id, index) {
        return 's' + index + ': findScene(id: "' + id + '") { ' + SCENE_FIELDS + " }";
      })
      .join(" ");
    return "query AudioSupportLinksByIds { " + fields + " }";
  }

  function fetchScenesByIds(ids) {
    if (!ids || !ids.length) return Promise.resolve([]);
    var chunks = [];
    for (var i = 0; i < ids.length; i += ID_CHUNK_SIZE) {
      chunks.push(ids.slice(i, i + ID_CHUNK_SIZE));
    }
    return Promise.all(
      chunks.map(function (chunk) {
        return apolloClient
          .query({
            query: gql(buildScenesByIdsQuery(chunk)),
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

  function LinkedRow(props) {
    var row = props.row;
    var label = sceneLabel(row);
    var duration = sceneDuration(row);
    return h(
      "li",
      { className: "audio-support-links__row" },
      h(
        Link,
        { to: "/scenes/" + row.id, className: "audio-support-links__name", title: label },
        label
      ),
      duration
        ? h("span", { className: "audio-support-links__meta" }, duration)
        : null,
      h(
        Button,
        {
          variant: "danger",
          size: "sm",
          className: "audio-support-links__action",
          disabled: props.busy,
          "aria-label": "Unlink " + label,
          onClick: props.onUnlink,
        },
        props.busy ? "Working\u2026" : "Unlink"
      )
    );
  }

  function PickerRow(props) {
    var row = props.row;
    var label = sceneLabel(row);
    var duration = sceneDuration(row);
    return h(
      "li",
      { className: "audio-support-links__row audio-support-links__row--picker" },
      h(
        Link,
        { to: "/scenes/" + row.id, className: "audio-support-links__name", title: label },
        label
      ),
      duration
        ? h("span", { className: "audio-support-links__meta" }, duration)
        : null,
      h(
        Button,
        {
          variant: "primary",
          size: "sm",
          className: "audio-support-links__action",
          disabled: props.busy,
          "aria-label": "Link " + label,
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
    var s2 = useState(null);
    var error = s2[0];
    var setError = s2[1];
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
    var results = s6[0];
    var setResults = s6[1];
    var s7 = useState(false);
    var searching = s7[0];
    var setSearching = s7[1];
    var s8 = useState(null);
    var busyId = s8[0];
    var setBusyId = s8[1];
    var s9 = useState("");
    var status = s9[0];
    var setStatus = s9[1];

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
            setError(null);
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
              per_page: LIST_PAGE_SIZE,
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
              setError("Could not load soundtrack links.");
              setRows([]);
              setTotal(0);
            }
          })
          .then(function () {
            if (mounted.current) setLoading(false);
          });
      },
      [sceneId]
    );

    useEffect(
      function () {
        load();
      },
      [load]
    );

    // Debounced picker search. The filter is built by the shared module so the
    // "audio-only" / "has a video stream" split has exactly one definition.
    useEffect(
      function () {
        if (!sceneId || !scene) return undefined;
        var cancelled = false;
        setSearching(true);
        var timer = setTimeout(function () {
          var filter = isAudio
            ? shared.videoSceneFilter(term)
            : shared.audioSceneFilter(term);
          queryScenes(filter, { per_page: PICKER_PAGE_SIZE, sort: "path" })
            .then(function (result) {
              if (cancelled) return;
              var linked = {};
              var ids = isAudio
                ? rows.map(function (r) { return String(r.id); })
                : shared.linkedAudioIds(scene.custom_fields);
              for (var i = 0; i < ids.length; i++) linked[ids[i]] = true;
              linked[sceneId] = true;
              setResults(
                result.scenes.filter(function (candidate) {
                  return !linked[String(candidate.id)];
                })
              );
            })
            .catch(function (err) {
              console.warn("AudioSupport links: search failed", err);
              if (!cancelled) setResults([]);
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
      [sceneId, scene, isAudio, term, rows]
    );

    // A link always lives on the video scene, so from the audio page the write
    // targets the picked video and carries this scene's id.
    function applyWrite(input, done) {
      if (!input) return;
      setBusyId(input.id);
      setStatus("");
      writeLinks(input)
        .then(function () {
          if (!mounted.current) return;
          setStatus(done);
          return load();
        })
        .catch(function (err) {
          console.error("AudioSupport links: write failed", err);
          if (mounted.current) setError("Could not save the change. See the browser console.");
        })
        .then(function () {
          if (mounted.current) setBusyId(null);
        });
    }

    function handleLink(targetId) {
      var input = isAudio
        ? shared.linkInput(targetId, [sceneId])
        : shared.linkInput(sceneId, [targetId]);
      applyWrite(input, "Linked.");
    }

    function handleUnlink(targetId) {
      var input = isAudio
        ? shared.unlinkInput(targetId, [sceneId])
        : shared.unlinkInput(sceneId, [targetId]);
      applyWrite(input, "Unlinked.");
    }

    if (!sceneId) return null;

    var listHeading = isAudio ? "Videos using this audio" : "Linked audio";
    var pickerHeading = isAudio ? "Add a video" : "Add audio";
    var emptyText = isAudio
      ? "No video uses this audio yet. Search below to attach it to a video scene — the link is stored on the video, so this page always lists every scene that uses the track."
      : "No soundtrack linked yet. Search below to attach an audio scene — the link is stored on this scene, so each audio page can list the videos that use it.";
    var searchLabel = isAudio ? "Search video scenes by file path" : "Search audio scenes by file path";
    var searchPlaceholder = isAudio ? "Path contains\u2026" : "Path contains\u2026";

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
        error
          ? h(
              Alert,
              { variant: "danger", className: "audio-support-links__alert" },
              error
            )
          : null,
        loading
          ? h(
              "div",
              { className: "audio-support-links__loading" },
              h(Spinner, { animation: "border", size: "sm", role: "status", "aria-hidden": "true" }),
              h("span", { className: "audio-support-links__loading-text" }, "Loading\u2026")
            )
          : rows.length
            ? h(
                "ul",
                { className: "audio-support-links__list", role: "list" },
                rows.map(function (row) {
                  return h(LinkedRow, {
                    key: "linked-" + row.id,
                    row: row,
                    busy: busyId !== null && (busyId === String(row.id) || busyId === sceneId),
                    onUnlink: function () {
                      handleUnlink(String(row.id));
                    },
                  });
                })
              )
            : h("p", { className: "audio-support-links__empty" }, emptyText)
      ),
      h(
        "div",
        { className: "audio-support-links__section audio-support-links__section--picker" },
        h("h3", { className: "audio-support-links__heading" }, pickerHeading),
        h(
          Form.Group,
          { className: "audio-support-links__search", controlId: "audio-support-links-search" },
          h(Form.Label, { className: "sr-only", htmlFor: "audio-support-links-search" }, searchLabel),
          h(Form.Control, {
            type: "search",
            id: "audio-support-links-search",
            value: term,
            placeholder: searchPlaceholder,
            onChange: function (e) {
              setTerm(e.currentTarget.value);
            },
          })
        ),
        searching
          ? h(
              "div",
              { className: "audio-support-links__loading" },
              h(Spinner, { animation: "border", size: "sm", role: "status", "aria-hidden": "true" }),
              h("span", { className: "audio-support-links__loading-text" }, "Searching\u2026")
            )
          : results.length
            ? h(
                "ul",
                { className: "audio-support-links__list", role: "list" },
                results.map(function (row) {
                  return h(PickerRow, {
                    key: "pick-" + row.id,
                    row: row,
                    busy: busyId === String(row.id) || busyId === sceneId,
                    onLink: function () {
                      handleLink(String(row.id));
                    },
                  });
                })
              )
            : h(
                "p",
                { className: "audio-support-links__empty" },
                term.trim()
                  ? "No matching scenes."
                  : "Type part of a file path to search."
              )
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
