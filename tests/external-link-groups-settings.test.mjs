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
 * Now only result.ok adopts; a failure keeps the draft dirty, says nothing was
 * saved (the store adopts nothing on a refusal either — EG-4), tags the message
 * with code "write", and turns the Save button into "Retry save".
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

test("a refused write keeps dirty, says nothing was saved, and offers Retry save", () => {
  const onSave = sliceBetween(JS, "var onSave = useCallback(", "var onReset = useCallback(");

  assert.match(onSave, /setSaveFailed\(true\);/);
  assert.match(onSave, /kind: "error",[\s\S]*?where: "bar",[\s\S]*?code: "write",/);
  assert.match(onSave, /Stash rejected the write/, "the message names the rejected write");
  // EG-4: the store no longer adopts a refused write, so the old wording ("saved
  // in this browser only") would be a lie — the draft on screen is the only copy.
  assert.match(onSave, /nothing was saved, here or on the server/, "and says that nothing was persisted anywhere");
  assert.equal(/saved in this browser only/.test(onSave), false, "the old claim is gone");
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

// ---------------------------------------------------------------------------
// EG-3 — the clear confirm's focus, per-row names, suggestion focus
// ---------------------------------------------------------------------------

test("the Clear-configuration confirm takes focus on Cancel, gives it back, and Esc backs out", () => {
  const effect = sliceBetween(
    JS,
    "// Focus follows the Clear-configuration confirm",
    "// Focus survives the reorder/removal"
  );
  assert.match(effect, /if \(confirming\) \{\s*confirmWasOpenRef\.current = true;\s*if \(clearCancelRef\.current/, "Cancel takes focus when the group opens");
  assert.match(effect, /if \(!confirmWasOpenRef\.current\) return;\s*confirmWasOpenRef\.current = false;\s*if \(clearTriggerRef\.current/, "the trigger takes it back when the group closes, and never on first mount");
  assert.match(effect, /\}, \[confirming\]\);/);

  const confirm = sliceBetween(JS, "confirming\n          ? h(", ": h(\n              \"button\",\n              {\n                type: \"button\",\n                className: \"elg-set__link\",");
  assert.match(confirm, /role: "group",/, "still a labelled group");
  assert.match(confirm, /if \(event\.key === "Escape"\) \{\s*event\.stopPropagation\(\);\s*setConfirming\(false\);/, "Esc cancels");
  assert.match(confirm, /ref: clearCancelRef,/, "Cancel is the focus target");
  assert.match(JS, /ref: clearTriggerRef,/, "the trigger is remembered for the way back");
  assert.match(confirm, /setConfirming\(false\)/, "Cancel closes it too");
});

test("each domain field is named for its row and points at its own error", () => {
  assert.match(
    JS,
    /"aria-label": "Domains for row " \+ \(index \+ 1\) \+ \(primary \? " — " \+ primary : ""\)/,
    "row number and primary domain, not six fields all called Domains"
  );
  assert.equal(/"aria-label": "Domains",/.test(JS), false, "the anonymous name is gone");
  assert.match(JS, /var errorId = "elg-set-error-" \+ row\.uid;/, "the error has an id derived from the row uid");
  assert.match(JS, /"aria-describedby": row\.error \? errorId : undefined,/);
  assert.match(JS, /row\.error \? h\("span", \{ className: "elg-set__error", id: errorId \}, row\.error\) : null/);
});

test("adding a suggestion moves the caret to the next suggestion, or the add input", () => {
  const helpers = sliceBetween(JS, "// Adding a suggestion removes its row from the list", "var suggestionRows = suggestions.map");
  assert.match(helpers, /var next = suggestions\[at \+ 1\] \|\| suggestions\[at - 1\] \|\| null;/, "next, then previous");
  assert.match(helpers, /\? \{ action: "suggest-add", domain: next\.domain \}\s*: \{ action: "add-input" \};/, "and the add input when that was the last");
  assert.match(helpers, /pendingFocusRef\.current = remaining\.length\s*\? \{ action: "suggest-add", domain: remaining\[0\]\.domain \}\s*: \{ action: "add-input" \};/, "Add selected does the same");

  assert.match(JS, /"data-suggest-domain": item\.domain/, "a suggestion row can be found after the list moves");
  assert.match(JS, /addOneSuggestion\(item\.domain\);/, "the row's Add goes through the helper");
  assert.match(JS, /addSelectedSuggestions\(\);/, "and so does Add selected");

  const effect = sliceBetween(JS, "} else if (pending.action === \"suggest-add\") {", "} else if (pending.uid) {");
  assert.match(effect, /document\.querySelectorAll\("\.elg-set__suggest-row\[data-suggest-domain\]"\)/);
  assert.match(effect, /if \(!target\) target = document\.querySelector\("\.elg-set__add input"\);/, "with the add input as the last resort");
});

// ---------------------------------------------------------------------------
// EG-4 — the page says when it is on the browser copy
// ---------------------------------------------------------------------------

test("the page reads the store's degraded flag and says which copy is on screen", () => {
  assert.match(JS, /var degradedPair = useState\(Store\.degraded \? Store\.degraded\(\) : false\);/, "the flag is read from the store");
  assert.equal((JS.match(/setDegraded\(Store\.degraded \? Store\.degraded\(\) : false\);/g) || []).length, 3, "after load, after a save and after a reset");

  const tail = sliceBetween(JS, "degraded\n          ? h(", ": h(\n              \"p\",\n              { className: \"elg-set__storage\" },");
  assert.match(tail, /role: "status"/, "announced, not silent");
  assert.match(tail, /could not be reached, so the copy saved in this browser is on screen/, "it says the copy may be out of date instead of claiming the server copy is shown");
  assert.match(tail, /onClick: function \(\) \{\s*setLoadNonce\(function \(n\) \{/, "and offers a real retry");
  assert.match(JS, /\}, \[loadNonce\]\);/, "Retry re-runs the load effect");

  // The three modes are distinct: degraded is not "csLib is not installed".
  const plain = sliceBetween(JS, "          : h(\n              \"p\",\n              { className: \"elg-set__storage\" },", "confirming\n          ? h(");
  assert.match(plain, /CommunityScriptsUILibrary is not installed, so this is stored in this browser's localStorage only\./, "the browser-only text stays for the no-csLib case, behind the degraded branch");
  assert.match(plain, /mode === "server"\s*\? "Stored in Stash's plugin configuration/, "and the server text for the healthy case");
});

test("a refused clear leaves the draft and saved snapshot alone and says so", () => {
  const reset = sliceBetween(JS, "var onReset = useCallback(", "var onClearCache = useCallback(");
  const failAt = reset.indexOf("if (result && result.ok === false) {");
  assert.ok(failAt !== -1, "onReset branches on result.ok");
  const failure = reset.slice(failAt, reset.indexOf("var config = Store.get();"));
  for (const forbidden of [/savedRef\.current\s*=/, /setDraft\(/, /setHideUrls\(/]) {
    assert.ok(!forbidden.test(failure), "the refusal branch must not advance saved state: " + forbidden);
  }
  assert.match(failure, /setConfirming\(false\);/, "the confirm closes");
  assert.match(failure, /kind: "error"/);
  assert.match(failure, /not cleared on the server/);
  assert.match(reset, /setMessage\(\{ kind: "info", text: "Configuration cleared\.", where: "tail" \}\);/, "the success path is unchanged");
});

// ---------------------------------------------------------------------------
// EG-6 — the CSS contract
// ---------------------------------------------------------------------------

test("the favicon hairline follows the icon's alpha instead of boxing every icon", () => {
  const detail = read("ExternalLinkGroups.css").replace(/\/\*[\s\S]*?\*\//g, "");
  const icon = sliceBetween(detail, ".elg-icon {", ".elg-letter {");
  assert.match(icon, /filter: drop-shadow\(0 0 0\.6px rgba\(127, 127, 127, 0\.55\)\);/, "a drop-shadow from the alpha channel");
  assert.equal(/box-shadow/.test(icon), false, "no ring around a full-bleed coloured favicon");
  assert.equal(/background-color/.test(icon), false, "and no grey wash over it");
  // The letter tile is the fallback and keeps its own box.
  const letter = sliceBetween(detail, ".elg-letter {", ".elg-count {");
  assert.match(letter, /background-color: rgba\(127, 127, 127, 0\.16\);/);
  assert.match(detail, /\.elg-count \{[\s\S]*?font-size: 10px;/, "the count badge is 10px, not 9px");
});

test("links and icon-only controls are real targets, and the table folds at 820px", () => {
  const link = sliceBetween(CSS, ".elg-set__link {", ".elg-set__link:hover {");
  assert.match(link, /min-height: 24px;/);
  assert.match(link, /font-size: 12px;/, "12px, not the 11px micro step");
  assert.match(link, /padding: 0\.25rem 0\.45rem;/);

  assert.match(CSS, /\.elg-set__dismiss \{[\s\S]*?min-width: 24px;[\s\S]*?min-height: 24px;/, "the dismiss control is 24px square");
  assert.match(
    CSS,
    /\.elg-set__icon-button,\s*\.elg-set__row \[data-row-action\] \{[\s\S]*?min-width: 24px;[\s\S]*?min-height: 24px;/,
    "and so are the icon and row action buttons"
  );

  assert.match(CSS, /@media \(pointer: coarse\) \{/, "touch gets its own step");
  const coarse = sliceBetween(CSS, "@media (pointer: coarse) {", "@media (prefers-reduced-motion: reduce)");
  assert.match(coarse, /min-width: 32px;[\s\S]*?min-height: 32px;/, "32px targets");
  assert.match(coarse, /\.elg-set__link \{[\s\S]*?min-height: 32px;/, "the text link grows too");

  assert.match(CSS, /@media \(max-width: 820px\) \{/, "the narrow breakpoint moved from 760px");
  assert.equal(/max-width: 760px/.test(CSS), false, "and the old one is gone");
});

test("the degraded note has its own colour rule", () => {
  assert.match(CSS, /\.elg-set__storage--degraded \{[\s\S]*?flex-wrap: wrap;/, "the note and its Retry wrap as one row");
});
