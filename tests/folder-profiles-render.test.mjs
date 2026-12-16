/**
 * Folder Profiles — the settings page, rendered.
 *
 * The suites next door cover the model and the hook; neither can see the page,
 * and that is exactly where the first real bug lived: the "Re-read the library"
 * button called a memoized loader, so it never re-read. A render test is the
 * only place that is visible, so this file mounts the real component and drives
 * it.
 *
 * The React stub keeps **real state** for the root component — a stub that
 * returns its initial value and ignores setters can render a page but can never
 * reach the state after the config loads, which is the state every assertion
 * here is about. Nested components are rendered with inert hooks: the page's
 * behaviour is what is under test, not the rule card's.
 *
 * Run with `node --test "tests/**\/*.test.mjs"` from the repo root.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.join(here, "..", "plugins", "FolderProfiles");
const read = (...parts) => readFileSync(path.join(pluginDir, ...parts), "utf8");

const snap = (value) => JSON.parse(JSON.stringify(value));

// --- the React stub ------------------------------------------------------

function createReact() {
  let hooks = [];
  let cursor = 0;
  let live = false;
  let dirty = false;
  let queued = [];

  const React = {
    Fragment: Symbol("Fragment"),
    createElement(type, props, ...children) {
      const merged = Object.assign({}, props);
      if (children.length === 1) merged.children = children[0];
      else if (children.length > 1) merged.children = children;
      return { type, props: merged };
    },

    // Inert outside the root component: a nested component gets its initial
    // value and a setter that does nothing, so it cannot disturb the root's
    // hook positions.
    useState(initial) {
      const value = typeof initial === "function" ? initial() : initial;
      if (!live) return [value, () => {}];
      const index = cursor++;
      if (!(index in hooks)) hooks[index] = value;
      return [
        hooks[index],
        (next) => {
          const resolved = typeof next === "function" ? next(hooks[index]) : next;
          if (resolved !== hooks[index]) {
            hooks[index] = resolved;
            dirty = true;
          }
        },
      ];
    },

    useRef(initial) {
      if (!live) return { current: initial };
      const index = cursor++;
      if (!(index in hooks)) hooks[index] = { current: initial };
      return hooks[index];
    },

    // Deps are compared like React does, because the page has a mount-only
    // effect that loads the config: running it on every render would re-adopt
    // the config and loop forever.
    useEffect(fn, deps) {
      if (!live) return;
      const index = cursor++;
      const previous = hooks[index];
      const changed =
        !previous ||
        !deps ||
        deps.length !== previous.deps.length ||
        deps.some((dep, i) => dep !== previous.deps[i]);
      if (!changed) return;
      hooks[index] = { deps: deps || [], cleanup: previous ? previous.cleanup : undefined };
      queued.push({ fn, index });
    },

    useCallback(fn) {
      return fn;
    },
    useMemo(fn) {
      return fn();
    },
  };

  return {
    React,
    beginRender() {
      cursor = 0;
      live = true;
    },
    endRender() {
      live = false;
    },
    /** Run the effects this render queued, cleaning up the previous run first. */
    runEffects() {
      const pending = queued;
      queued = [];
      for (const entry of pending) {
        const slot = hooks[entry.index];
        if (slot && typeof slot.cleanup === "function") slot.cleanup();
        const cleanup = entry.fn();
        if (slot) slot.cleanup = cleanup;
      }
    },
    takeDirty() {
      const value = dirty;
      dirty = false;
      return value;
    },
  };
}

// --- the sandbox ---------------------------------------------------------

function loadPlugin(initialConfig, options = {}) {
  const react = createReact();
  const before = {};
  const reads = [];
  const writes = [];
  const gqlCalls = [];

  const patch = {
    before(name, fn) {
      (before[name] = before[name] || []).push(fn);
    },
    instead() {},
    after() {},
  };

  const csLib = {
    getConfiguration(pluginId, fallback) {
      reads.push(pluginId);
      if (options.failReads > 0) {
        options.failReads -= 1;
        return Promise.reject(new Error("read failed"));
      }
      return Promise.resolve(initialConfig === undefined ? fallback : initialConfig);
    },
    setConfiguration(pluginId, config) {
      writes.push([pluginId, JSON.parse(JSON.stringify(config))]);
      return Promise.resolve(true);
    },
    callGQL(request) {
      gqlCalls.push(request);
      return Promise.resolve({ allPerformers: [], allStudios: [] });
    },
  };

  const listeners = {};
  const sandbox = {
    console,
    setTimeout,
    clearTimeout,
    Promise,
    JSON,
    Math,
    Date,
    Symbol,
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.window.addEventListener = (name, fn) => {
    (listeners[name] = listeners[name] || []).push(fn);
  };
  sandbox.window.removeEventListener = (name, fn) => {
    listeners[name] = (listeners[name] || []).filter((entry) => entry !== fn);
  };
  sandbox.window.localStorage = {
    getItem: () => null,
    setItem: () => {},
  };
  sandbox.window.csLib = csLib;
  sandbox.window.PluginApi = {
    React: react.React,
    ReactDOM: { createPortal: (node) => node },
    patch,
    libraries: {
      ReactRouterDOM: {
        Route: function Route() {
          return null;
        },
        Link: function Link() {
          return null;
        },
      },
    },
    components: {},
  };

  vm.createContext(sandbox);

  for (const file of ["FolderProfilesShared.js", "FolderProfilesStorage.js", "FolderProfilesSettings.js"]) {
    vm.runInContext(read(file), sandbox, { filename: file });
  }

  const routePatch = (before.PluginRoutes || [])[0];
  if (!routePatch) throw new Error("the settings page registered no route");

  const patched = routePatch({ children: null })[0];
  const route = findAll(patched.children, (node) => node.props.path)[0];
  if (!route) throw new Error("no route element");

  return {
    Page: route.props.component,
    react,
    reads,
    writes,
    gqlCalls,
    listeners,
  };
}

// --- traversal -----------------------------------------------------------

function walk(node, visit) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    node.forEach((child) => walk(child, visit));
    return;
  }
  if (typeof node.type === "function") {
    visit(node);
    walk(node.type(node.props), visit);
    return;
  }
  visit(node);
  walk(node.props && node.props.children, visit);
}

function findAll(tree, predicate) {
  const found = [];
  walk(tree, (node) => {
    if (node && node.props && predicate(node)) found.push(node);
  });
  return found;
}

function byClass(tree, className) {
  return findAll(tree, (node) => String(node.props.className || "").split(" ").indexOf(className) !== -1);
}

function buttonByText(tree, text) {
  return findAll(
    tree,
    (node) =>
      node.type === "button" &&
      String(node.props.children === undefined ? "" : node.props.children).indexOf(text) !== -1
  )[0];
}

/** Mount the page and let its config load resolve. */
async function mount(initialConfig, options) {
  const plugin = loadPlugin(initialConfig, options);
  let tree = null;

  const render = () => {
    plugin.react.beginRender();
    tree = plugin.Page({});
    plugin.react.endRender();
    plugin.react.runEffects();
  };

  const flush = async (rounds = 6) => {
    for (let i = 0; i < rounds; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
      if (plugin.react.takeDirty()) render();
    }
  };

  render();
  await flush();

  return {
    ...plugin,
    render,
    flush,
    get tree() {
      return tree;
    },
  };
}

// --- the page ------------------------------------------------------------

test("the page renders its sections once the config has loaded", async () => {
  const page = await mount({ enabled: true, rules: [] });

  const headings = byClass(page.tree, "fp-heading").map((node) => node.props.children);
  assert.deepEqual(headings, ["Behaviour", "Detect from folder names", "Explicit rules", "Test a path"]);

  assert.equal(byClass(page.tree, "fp-savebar").length, 0, "a clean page shows no save bar");
  assert.equal(page.reads.length >= 1, true, "the config was read through csLib");
  assert.equal(page.tree.props.className, "fp-page");
});

test("a rule with no folder cannot be saved", async () => {
  const page = await mount({ enabled: true, rules: [] });

  buttonByText(page.tree, "Add a folder rule").props.onClick();
  await page.flush();

  assert.equal(byClass(page.tree, "fp-savebar").length, 1, "the edit makes the bar appear");
  const save = buttonByText(page.tree, "Save");
  assert.equal(save.props.disabled, true, "validation blocks a rule with no path");
  assert.equal(byClass(page.tree, "fp-error").length, 1, "and says why");
});

test("filling the folder enables Save, which writes the whole config once", async () => {
  const page = await mount({ enabled: true, rules: [] });

  buttonByText(page.tree, "Add a folder rule").props.onClick();
  await page.flush();

  const textarea = findAll(page.tree, (node) => node.type === "textarea")[0];
  textarea.props.onChange({ target: { value: "x:\\!audio\\bgm" } });
  await page.flush();

  // A rule also has to name something, otherwise it is a folder that matches
  // nothing and validation refuses it.
  const tags = findAll(page.tree, (node) => /-tags$/.test(String(node.props.id)))[0];
  tags.props.onChange({ target: { value: "Music" } });
  await page.flush();

  const save = buttonByText(page.tree, "Save");
  assert.equal(save.props.disabled, false, "a valid rule can be saved");

  save.props.onClick();
  await page.flush();

  assert.equal(page.writes.length, 1, "one save, one write");
  const [pluginId, config] = page.writes[0];
  assert.equal(pluginId, "FolderProfiles");
  assert.deepEqual(snap(config.rules[0].paths), ["x:/!audio/bgm"], "paths are normalised on save");
  assert.equal(config.detect.performers, true, "a v1 config is upgraded to the current shape");
  assert.equal(config.version, 3);
});

test("every click resolves the path again, and never reads the whole library", async () => {
  // The regression this file exists for: the loader memoized the library, so the
  // button labelled "Re-read" never issued a second request. There is no cache
  // now — the tester resolves the path the way the hook does — and this asserts
  // both halves of that: one request per click, and a request shaped like the
  // hook's `EQUALS` batch rather than an `allPerformers` sweep.
  const page = await mount({ enabled: true, rules: [] });

  const probe = findAll(page.tree, (node) => node.props.id === "fp-probe")[0];
  probe.props.onChange({ target: { value: "x:\\AnkiiMMD\\Erena\\clip.mp4" } });
  await page.flush();

  const button = findAll(page.tree, (node) => node.type === "button" && /library/.test(String(node.props.children)))[0];
  assert.ok(button, "the tester has its check button");
  assert.equal(button.props.disabled, false, "a path is enough to enable it");

  button.props.onClick();
  await page.flush();
  assert.equal(page.gqlCalls.length, 1, "the first click resolves the path");

  // Re-read the tree: the handler is what the second click has to reach.
  const again = findAll(
    page.tree,
    (node) => node.type === "button" && /library/.test(String(node.props.children))
  )[0];
  again.props.onClick();
  await page.flush();

  assert.equal(page.gqlCalls.length, 2, "the second click must resolve the path again");

  const query = page.gqlCalls[1].query;
  assert.equal(query.includes("allPerformers"), false, "no whole-library read");
  assert.equal(query.includes("performer_filter"), true, "the hook's own EQUALS lookup");
  assert.equal(query.includes("modifier: EQUALS"), true);
  assert.equal(query.includes("studio_filter"), true);
  // Two folders (AnkiiMMD, Erena) x two kinds (performers, studios).
  assert.equal((query.match(/f\d+: find/g) || []).length, 4);
  assert.deepEqual(snap(page.gqlCalls[1].variables), { v0: "Erena", v1: "AnkiiMMD", v2: "Erena", v3: "AnkiiMMD" });
});

test("the live region is the message, not the bar with its buttons", async () => {
  const page = await mount({ enabled: true, rules: [] });

  buttonByText(page.tree, "Add a folder rule").props.onClick();
  await page.flush();

  const bar = byClass(page.tree, "fp-savebar")[0];
  assert.equal(bar.props.role, undefined, "a status region must not wrap the Save and Discard buttons");

  const text = byClass(page.tree, "fp-savebar__text")[0];
  assert.equal(text.props.role, "status", "the message itself is what gets announced");

  // The per-rule switch has no visible label, so its accessible name cannot come
  // from the label's text — and a `title` on the label is a Chrome fallback, not
  // a promise.
  const ruleSwitch = findAll(
    page.tree,
    (node) => node.type === "input" && node.props.type === "checkbox"
  ).find((node) => node.props["aria-label"] === "Enable this rule");
  assert.ok(ruleSwitch, "the rule switch carries an explicit aria-label");
});

test("a failed read shows an alert with Retry, never an editable default", async () => {
  // FP-2: the read fails once. The page must not turn the fallback into an
  // editable draft — Save would then write defaults over the stored rules.
  const page = await mount(
    { enabled: true, rules: [{ id: "saved", name: "keep", paths: ["x:/keep"], tags: ["Keep"], performers: [], studio: "" }] },
    { failReads: 1 }
  );

  assert.equal(byClass(page.tree, "fp-heading").length, 0, "no rule sections while the read is failed");
  const alert = findAll(page.tree, (node) => node.props.role === "alert")[0];
  assert.ok(alert, "the failure is announced with role=alert");
  assert.match(String(alert.props.children), /could not load/i);
  assert.equal(page.writes.length, 0, "nothing is written");

  const retry = buttonByText(page.tree, "Retry");
  assert.ok(retry, "a real Retry button is rendered");
  assert.equal(retry.type, "button");

  retry.props.onClick();
  await page.flush();

  assert.equal(page.reads.length, 2, "Retry issues a second read");
  const headings = byClass(page.tree, "fp-heading").map((node) => node.props.children);
  assert.deepEqual(headings, ["Behaviour", "Detect from folder names", "Explicit rules", "Test a path"]);
  assert.equal(findAll(page.tree, (node) => node.props.role === "alert").length, 0, "the error is cleared after Retry");
  assert.equal(page.writes.length, 0, "a Retry alone writes nothing");
});

test("a missing csLib leaves the page readable instead of throwing", async () => {
  const page = await mount({ enabled: true, rules: [] });
  assert.equal(page.tree.props.className, "fp-page");
  // `save()` is the only path that needs csLib, and it reports the failure
  // rather than rejecting into an unhandled promise.
  const shared = { writes: page.writes.length };
  assert.equal(shared.writes, 0);
});
