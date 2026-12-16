/**
 * ExternalLinkGroups — settings page row identity (EG-1) and save failure (EG-2).
 *
 *   node --test "tests/**\/*.test.mjs"
 *
 * (Do not write the recursive test glob unescaped in this header: the
 * star-slash inside it closes the block comment. See AGENTS.md.)
 *
 * EG-1: list rows were keyed by array index. Moving or deleting a row under a
 * focused button re-associated that DOM node with a different row, so a second
 * Enter acted on the wrong row and focus fell to <body>. Rows now carry a
 * module-level uid used for the React key, the diff marks and the focus
 * hand-off; the uid never reaches the config or the dirty comparison.
 *
 * EG-2: a refused server write still advanced savedRef/savedHideRef and reset
 * the draft, which marked the page clean, disabled Save and left no retry.
 * Now only result.ok adopts; a failure keeps the draft dirty, says it was
 * saved in this browser only, tags the message with code "write", and turns
 * the Save button into "Retry save".
 *
 * The settings component has no stateful render test (the smoke renderer in
 * external-link-groups-render.test.mjs is one-pass and inert), so these
 * assertions read the real source/CSS (CRLF-normalized). The pure helper
 * behaviour is exercised end-to-end in the browser; here the contract that
 * keeps it from regressing is locked.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.join(here, "..", "plugins", "ExternalLinkGroups");

// Windows checkouts used to hand CRLF to readFileSync; normalize so the
// assertions are identical on every platform.
const read = (name) => readFileSync(path.join(pluginDir, name), "utf8").replace(/\r\n?/g, "\n");

const JS = read("ExternalLinkGroupsSettings.js");
const CSS = read("ExternalLinkGroupsSettings.css");

function sliceBetween(source, startNeedle, endNeedle) {
  const start = source.indexOf(startNeedle);
  assert.ok(start !== -1, startNeedle + " exists");
  const end = source.indexOf(endNeedle, start);
  assert.ok(end !== -1, endNeedle + " follows " + startNeedle);
  return source.slice(start, end);
}

// ---------------------------------------------------------------------------
// EG-1 — stable uids, never serialized
// ---------------------------------------------------------------------------

test("every draft row gets a uid from toDraft, onAdd and addSuggested", () => {
  assert.match(
    JS,
    /var rowUidSeq = 0;\s*function newRowUid\(\) \{\s*rowUidSeq \+= 1;\s*return "elg-row-" \+ rowUidSeq;\s*\}/,
    "a module-level counter produces unique row uids"
  );
  assert.equal((JS.match(/uid:\s*newRowUid\(\)/g) || []).length, 2, "toDraft and addSuggested each create rows with fresh uids");
  const toDraft = sliceBetween(JS, "function toDraft(config) {", "function toEntry(row)");
  assert.match(toDraft, /uid: newRowUid\(\),/);
  const onAdd = sliceBetween(JS, "var onAdd = useCallback(", "var onMove = useCallback(");
  assert.match(onAdd, /var newUid = newRowUid\(\);/, "manual Add allocates its uid outside the state updater");
  assert.match(onAdd, /uid: newUid,/, "manual Add uses a new uid");
  const addSuggested = sliceBetween(JS, "var addSuggested = useCallback(", "var onSave = useCallback(");
  assert.match(addSuggested, /uid: newRowUid\(\),/, "suggested rows use new uids");
});

test("the uid never leaks into serialization, entryOf or the dirty comparison", () => {
  for (const [label, start, end] of [
    ["toEntry", "function toEntry(row) {", "function primaryDomain(row)"],
    ["entryOf", "function entryOf(row) {", "function serialize(rows)"],
    ["serialize", "function serialize(rows) {", "function readSaved(text)"],
  ]) {
    const body = sliceBetween(JS, start, end);
    assert.ok(!/uid/i.test(body), label + " must not include the row uid");
  }
  // The saved config snapshot and the write path stay on domains/enabled/separate.
  const onSave = sliceBetween(JS, "var onSave = useCallback(", "var onReset = useCallback(");
  const writeConfig = sliceBetween(onSave, "var config = S.sanitizeConfig({", "setSaving(true);");
  assert.ok(!/uid/i.test(writeConfig), "the config sent to Store.save has no uid field");
});

// ---------------------------------------------------------------------------
// EG-1 — row key, diff marks and accessible focus hand-off
// ---------------------------------------------------------------------------

test("rows are keyed by uid, not array index, and carry locating attributes", () => {
  assert.match(JS, /key: row\.uid,/, "the row key is the stable uid");
  assert.match(JS, /"data-row-uid": row\.uid,/);
  assert.ok(!/key:\s*index\b/.test(JS), "no row list may be keyed by array index");
  for (const action of ["move-up", "move-down", "remove"]) {
    assert.match(JS, new RegExp('"data-row-action": "' + action + '"'), action + " button is locatable");
  }
  assert.match(JS, /"data-row-field": "domain"/, "the domain input is locatable for the last-resort focus target");
  // Accessible names keep naming the row's primary domain.
  assert.match(JS, /"aria-label": "Move " \+ \(primary \|\| "row"\) \+ " up"/);
  assert.match(JS, /"aria-label": "Remove " \+ \(primary \|\| "row"\)/);
});

test("diff marks are keyed by uid (with a domain-key fallback), never by index", () => {
  const describe = sliceBetween(JS, "function describeDraft(rows, savedText) {", "function describeChanges(diff)");
  assert.match(describe, /var marks = \{\};/, "marks is a map");
  assert.ok(!/marks\.push\(/.test(describe), "marks is no longer an index-aligned array");
  assert.match(describe, /var markKey = row && row\.uid \? row\.uid : key;/);
  assert.match(describe, /marks\[markKey\] = "new";/);
  assert.match(describe, /marks\[markKey\] = "edited";/);
  assert.match(describe, /marks\[markKey\] = null;/);

  const rows = sliceBetween(JS, "var rows = draft.map(function (row, index) {", "// What the bar says");
  assert.match(rows, /var mark = row\.uid\s*\?\s*diff\.marks\[row\.uid\]/, "the row reads its mark by uid");
  assert.match(rows, /:\s*diff\.marks\[keyOf\(entryOf\(row\)\)\];/, "and falls back to the domain key without a uid");
});

test("moving a row hands focus to the same row (or the opposite button at the boundary)", () => {
  const onMove = sliceBetween(JS, "var onMove = useCallback(", "var onRemove = useCallback(");
  assert.match(onMove, /var atBoundary = \(delta < 0 && target === 0\) \|\| \(delta > 0 && target === rowsNow\.length - 1\);/);
  assert.match(onMove, /pendingFocusRef\.current = \{\s*uid: moved\.uid,\s*action: atBoundary \? \(delta < 0 \? "move-down" : "move-up"\) : requested,/);
  assert.match(onMove, /setAnnouncement\("Moved " \+ label \+ " to position " \+ \(target \+ 1\) \+ " of " \+ rowsNow\.length \+ "\."\);/);
  assert.match(JS, /var pendingFocusRef = useRef\(null\);/, "the focus hand-off uses a ref");
});

test("removing a row moves focus to the next row's remove button (or previous / add input)", () => {
  const onRemove = sliceBetween(JS, "var onRemove = useCallback(", "var togglePick = useCallback(");
  assert.match(onRemove, /var nextRow = rowsNow\[index \+ 1\] \|\| null;/);
  assert.match(onRemove, /var previousRow = rowsNow\[index - 1\] \|\| null;/);
  assert.match(onRemove, /var focusRow = nextRow \|\| previousRow;/);
  assert.match(
    onRemove,
    /pendingFocusRef\.current = focusRow\s*\?\s*\{ uid: focusRow\.uid, action: "remove" \}\s*:\s*\{ action: "add-input" \};/,
    "next row, then previous row, then the add-domain input when the list empties"
  );
  assert.match(onRemove, /setAnnouncement\("Removed " \+ label \+ "\."\);/);
});

test("the post-render focus effect finds rows by data-row-uid and falls back within the row", () => {
  const effect = sliceBetween(JS, "// Focus survives the reorder/removal", "var onRefreshIcon = useCallback(");
  assert.match(effect, /var pending = pendingFocusRef\.current;\s*if \(!pending\) return undefined;\s*pendingFocusRef\.current = null;/);
  assert.match(effect, /document\.querySelectorAll\("\.elg-set__rows \.elg-set__row\[data-row-uid\]"\)/);
  assert.match(effect, /getAttribute\("data-row-uid"\) !== pending\.uid/);
  assert.match(effect, /node\.querySelector\('\[data-row-action="' \+ pending\.action \+ '"\]'\)/);
  assert.match(effect, /var fallbacks = \["move-up", "move-down", "remove"\];/);
  assert.match(effect, /node\.querySelector\('\[data-row-field="domain"\]'\)/);
  assert.match(effect, /document\.querySelector\("\.elg-set__add input"\)/);
  assert.match(effect, /target\.focus\(\{ preventScroll: true \}\);/);
});

test("row actions are announced through a visually hidden polite status region", () => {
  assert.match(JS, /var announcePair = useState\(""\);/, "announcement state exists");
  assert.match(
    JS,
    /className: "elg-set__sr",\s*role: "status",\s*"aria-live": "polite",\s*"aria-atomic": "true",/,
    "a stable role=status live region renders the announcement"
  );
  assert.match(CSS, /\.elg-set__sr \{[\s\S]*?position: absolute;[\s\S]*?clip: rect\(0, 0, 0, 0\);/, "the live region is visually hidden, not a visible box");
});

// ---------------------------------------------------------------------------
// EG-2 — refused server write keeps the draft dirty and offers Retry save
// ---------------------------------------------------------------------------

test("only a successful save adopts the draft and updates the saved snapshot", () => {
  const onSave = sliceBetween(JS, "var onSave = useCallback(", "var onReset = useCallback(");
  const okAt = onSave.indexOf("if (result.ok) {");
  const failAt = onSave.indexOf("setSaveFailed(true);");
  assert.ok(okAt !== -1, "onSave branches on result.ok");
  assert.ok(failAt > okAt, "the failure branch comes after the success branch");

  const success = onSave.slice(okAt, failAt);
  assert.match(success, /savedRef\.current = serialize\(toDraft\(config\)\);/);
  assert.match(success, /savedHideRef\.current = config\.hideUrls === true;/);
  assert.match(success, /setDraft\(toDraft\(config\)\);/);
  assert.match(success, /setHideUrls\(config\.hideUrls === true\);/);
  assert.match(success, /setSaveFailed\(false\);/);
  assert.match(success, /\{ kind: "ok", text: "Saved\.", where: "bar" \}/);

  const failure = onSave.slice(failAt);
  for (const forbidden of [/savedRef\.current\s*=/, /savedHideRef\.current\s*=/, /setDraft\(/, /setHideUrls\(/]) {
    assert.ok(!forbidden.test(failure), "the refusal branch must not advance saved state: " + forbidden);
  }
});

test("a refused write keeps dirty, explains the local-only copy, and offers Retry save", () => {
  const onSave = sliceBetween(JS, "var onSave = useCallback(", "var onReset = useCallback(");

  assert.match(onSave, /setSaveFailed\(true\);/);
  assert.match(onSave, /kind: "error",[\s\S]*?where: "bar",[\s\S]*?code: "write",/);
  assert.match(onSave, /Stash rejected the write/, "the message names the rejected write");
  assert.match(onSave, /saved in this browser only, not on the server/, "and says where the data did land");
  assert.match(onSave, /Retry save/, "and points at the retry action");
  assert.ok(!/See the console/.test(onSave), "the console is no longer the only guidance");

  // The button stays enabled while dirty and renames itself after a refusal.
  assert.match(
    JS,
    /className: "btn btn-sm btn-primary",\s*onClick: onSave,\s*disabled: saving \|\| !dirty \|\| hasRowError,/,
    "Save is blocked only by saving, clean state or a row error"
  );
  assert.match(JS, /saving \? "Saving\\u2026" : saveFailed \? "Retry save" : "Save changes"/);
  // Ctrl/Cmd+S obeys the same gate, so it retries too while dirty.
  assert.match(JS, /blockedRef\.current = saving \|\| hasRowError \|\| !dirty;/);
});

test("Discard and Reset clear the retry state, and error messages do not auto-clear", () => {
  const discard = sliceBetween(JS, "var onDiscard = useCallback(", "// Stash pins its own nav");
  assert.match(discard, /setSaveFailed\(false\);/);
  const reset = sliceBetween(JS, "var onReset = useCallback(", "var onClearCache = useCallback(");
  assert.match(reset, /setSaveFailed\(false\);/);
  // Errors are a state, not an acknowledgement: useAutoClear skips them.
  assert.match(JS, /if \(!value \|\| value\.kind === "error"\) return undefined;/);
});
