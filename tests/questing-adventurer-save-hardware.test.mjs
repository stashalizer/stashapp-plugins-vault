/**
 * QuestingAdventurer — save feedback and config merging (QA-4), and the
 * overlay's detach semantics and hardware bridge (QA-5).
 *
 *   node --test "tests/**\/*.test.mjs"
 *
 * (Do not write the recursive test glob unescaped in this header: the
 * star-slash inside it closes the block comment. See AGENTS.md.)
 *
 * QA-4  every edit saved immediately, but nothing on the page said whether the
 *       write had landed: a refused save was a console.error and the page
 *       looked exactly like a successful one. The module-level snapshots
 *       (`latestTriggers` / `latestMoves` / `latestTagBindings`) were also
 *       written back wholesale, so a settings page that had only touched a tag
 *       binding reverted whatever the overlay had saved since it loaded. And an
 *       Escape during an inline edit could still commit through onBlur.
 * QA-5  the overlay's "Delete move" only detached the move from its trigger
 *       (the move stayed in the library), and removing the last move set
 *       `active = false` with no word to anyone. The hardware bridge opened a
 *       new WebSocket per completion, ran the whole handshake and scan again,
 *       and left its 5 s watchdog and release timers behind on the success
 *       path.
 *
 * Both files are IIFEs over a browser, so these read the source (CRLF
 * normalized) for the shape of each path.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.join(here, "..", "plugins", "QuestingAdventurer");
const read = (name) => readFileSync(path.join(pluginDir, name), "utf8").replace(/\r\n?/g, "\n");
const stripComments = (source) => source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

const SETTINGS = read("QuestingAdventurerSettings.js");
const OVERLAY = read("QuestingAdventurer.js");
const OVERLAY_CSS = stripComments(read("QuestingAdventurer.css"));

function sliceBetween(source, startNeedle, endNeedle) {
  const start = source.indexOf(startNeedle);
  assert.ok(start !== -1, startNeedle + " exists");
  const end = source.indexOf(endNeedle, start);
  assert.ok(end !== -1, endNeedle + " follows " + startNeedle);
  return source.slice(start, end);
}

// ---------------------------------------------------------------------------
// QA-4 — visible save state
// ---------------------------------------------------------------------------

test("a save reports saving, saved, or an error with a Retry", () => {
  assert.match(SETTINGS, /let saveStatus = \{ kind: "idle", text: "", at: 0 \};/);
  assert.match(SETTINGS, /function setSaveStatus\(kind, text\) \{/, "one setter notifies every listener");
  assert.match(SETTINGS, /function subscribeSaveStatus\(listener\) \{/, "and the page can subscribe");

  const save = sliceBetween(SETTINGS, "async function saveTriggersNow() {", "function saveTriggers(newTriggers)");
  assert.match(save, /setSaveStatus\("saving", "Saving\\u2026"\);/, "the write announces itself");
  const okAt = save.indexOf('setSaveStatus("saved", "Saved");');
  assert.ok(okAt > save.indexOf("await result;"), "saved only after the write resolved");
  const catchBlock = save.slice(save.indexOf("} catch (err) {"));
  assert.match(catchBlock, /setSaveStatus\("error", "Could not save: " \+ String\(\(err && err\.message\) \|\| err\)\);/, "a refused write is reported, not swallowed");
  assert.equal(/setSaveStatus\("saved"/.test(catchBlock), false, "and never reported as saved");
});

test("the page renders the save state as role=status or role=alert + Retry", () => {
  assert.match(SETTINGS, /const \[saveFeedback, setSaveFeedback\] = useState\(function \(\) \{ return saveStatus; \}\);/);
  assert.match(SETTINGS, /useEffect\(function \(\) \{\s*return subscribeSaveStatus\(setSaveFeedback\);\s*\}, \[\]\);/, "subscribed on mount, unsubscribed on unmount");

  const render = sliceBetween(SETTINGS, "function renderSaveFeedback() {", "useEffect(function () {\n      if (editingId && inputRef.current)");
  assert.match(render, /role: "alert"/, "a failure is an alert");
  assert.match(render, /onClick: retrySave,/, "with a Retry button");
  assert.match(render, /"Retry save"/);
  assert.match(render, /role: "status",\s*"aria-live": "polite",/, "saving/saved is a polite status");

  assert.match(SETTINGS, /function retrySave\(\) \{[\s\S]{0,300}?saveTriggersNow\(\);/, "Retry re-runs the same save");
  assert.match(SETTINGS, /h\("h2", \{ className: "questing-adventurer-settings__header" \}, "Questing Adventurer"\),\s*renderSaveFeedback\(\),/, "the status sits under the page title");
});

// ---------------------------------------------------------------------------
// QA-4 — only the lists this page edited are written back
// ---------------------------------------------------------------------------

test("a save writes the fresh config for everything this page did not edit", () => {
  assert.match(SETTINGS, /const editedLists = \{ triggers: false, moves: false, tagBindings: false \};/);

  const lists = sliceBetween(SETTINGS, "function listsForSave(stored, fallback) {", "// --- save status");
  assert.match(lists, /if \(edited && Array\.isArray\(latest\)\) return latest;/, "the snapshot wins only when edited");
  assert.match(lists, /if \(Array\.isArray\(base\[key\]\)\) return base\[key\];/, "otherwise the freshly read value");
  assert.match(lists, /editedLists\.tagBindings && Array\.isArray\(latestTagBindings\)/, "bindings follow the same rule");

  const save = sliceBetween(SETTINGS, "async function saveTriggersNow() {", "function saveTriggers(newTriggers)");
  assert.match(save, /const stored = \(await storage\.loadConfig\(\)\) \|\| \{\};/, "every save starts from the server's current config");
  assert.match(save, /const lists = listsForSave\(stored, /, "and merges through it");
  assert.match(save, /const fresh = listsForSave\(latest, \{ moves: movesToSave, triggers: triggersToSave \}\);/, "the Suite Data merge callback does too");
  // After the write, the snapshots become the new baseline and the flags drop.
  assert.match(save, /latestTriggers = triggersToSave;\s*latestMoves = movesToSave;\s*latestTagBindings = shared\.normalizeTagBindings\(bindingsToSave\);\s*editedLists\.triggers = false;\s*editedLists\.moves = false;\s*editedLists\.tagBindings = false;/, "the saved values become the baseline");
});

test("the edited flags are set exactly by the editors of each list", () => {
  assert.match(SETTINGS, /function saveTriggers\(newTriggers\) \{\s*latestTriggers = newTriggers;\s*editedLists\.triggers = true;/, "trigger edits");
  assert.match(SETTINGS, /function saveMoves\(newMoves\) \{\s*latestMoves = newMoves;\s*editedLists\.moves = true;/, "move edits");
  const commit = sliceBetween(SETTINGS, "function commitTagBindings(next) {", "function addTagBinding(value) {");
  assert.match(commit, /editedLists\.tagBindings = true;/);
  assert.match(SETTINGS, /latestTagBindings = nextBindings;\s*editedLists\.tagBindings = true;/, "removing a trigger's bindings counts as an edit");
  assert.match(SETTINGS, /latestMoves = migrated\.moves;\s*editedLists\.moves = true;\s*saveTriggers\(migrated\.triggers\);/, "the v1 migration writes both lists");

  // Hardware saves used to send the page's snapshots unconditionally.
  const hw = sliceBetween(SETTINGS, "async function saveHardware() {", "function testHardware() {");
  assert.match(hw, /const lists = listsForSave\(stored, \{ moves: moves, triggers: triggers \}\);/);
  assert.equal(/latestMoves \|\| moves|latestTriggers \|\| triggers/.test(hw), false, "no snapshot fallback in the hardware save");
});

// ---------------------------------------------------------------------------
// QA-4 — Escape really cancels an inline edit
// ---------------------------------------------------------------------------

test("Escape sets a cancelled flag so the blur that follows does not commit", () => {
  assert.match(SETTINGS, /const editCancelledRef = useRef\(false\);/);
  assert.match(SETTINGS, /function beginEdit\(id\) \{\s*editCancelledRef\.current = false;\s*setEditingId\(id\);/, "entering an edit clears the flag");
  assert.match(SETTINGS, /function cancelEdit\(\) \{\s*editCancelledRef\.current = true;\s*setEditingId\(null\);/, "Escape sets it");
  assert.equal((SETTINGS.match(/if \(editCancelledRef\.current\) return;\s*\n\s*editNode\(/g) || []).length, 1, "the trigger input's blur checks it");
  assert.equal((SETTINGS.match(/if \(editCancelledRef\.current\) return;\s*\n\s*editMoveText\(/g) || []).length, 1, "and the move input's blur");
  assert.match(SETTINGS, /function editNode\(id, newText\) \{\s*if \(editCancelledRef\.current\) return;/, "the commit path refuses a cancelled edit");
  assert.match(SETTINGS, /function editMoveText\(id, newText\) \{\s*if \(editCancelledRef\.current\) return;/);

  // Escape calls cancelEdit in both inputs; Enter clears the flag first (a
  // commit is not a cancel) and all three entry points go through beginEdit.
  assert.equal((SETTINGS.match(/cancelEdit\(\);/g) || []).length, 2, "both Escape handlers go through it");
  assert.equal((SETTINGS.match(/editCancelledRef\.current = false;\s*\n\s*editNode\(|editCancelledRef\.current = false;\s*\n\s*editMoveText\(/g) || []).length, 2, "Enter clears the flag before committing");
  assert.equal((SETTINGS.match(/function beginEdit\(id\) \{/g) || []).length, 1, "one definition");
  assert.equal((SETTINGS.match(/beginEdit\(trigger\.id\);|beginEdit\(move\.id\);/g) || []).length, 3, "three double-click handlers enter an edit through it");
});

// ---------------------------------------------------------------------------
// QA-5 — "Detach from trigger", said out loud, with a visible inactive state
// ---------------------------------------------------------------------------

test("the overlay's × detaches from its own trigger and says so", () => {
  const controls = sliceBetween(OVERLAY, "delBtn.dataset.action = \"detach-move\";", "controls.appendChild(renameBtn);");
  assert.match(controls, /delBtn\.dataset\.action = "detach-move";/, "the action is named for what it does");
  assert.equal(/Delete move/.test(stripComments(controls)), false, "the misleading label is gone");
  assert.match(controls, /delBtn\.dataset\.triggerId = parentTriggerId;|\? "Detach " \+ move\.text \+ " from " \+ parentTrigger\.name/);
  assert.match(controls, /delBtn\.title = parentTrigger \? "Detach from " \+ parentTrigger\.name : "Detach from trigger";/);
  assert.match(controls, /"Detach " \+ move\.text \+ " from " \+ parentTrigger\.name/, "the accessible name says what is detached from where");

  const handler = sliceBetween(OVERLAY, 'case "detach-move":', "case \"deactivate-trigger\":");
  assert.match(handler, /detachMove\(id, el\.dataset\.triggerId \|\| null\);/, "the click passes the row's own trigger");

  const detach = sliceBetween(OVERLAY, "function detachMove(moveId, triggerId) {", "function deleteTrigger(id) {");
  assert.match(detach, /state\.triggers\.find\(function \(n\) \{\s*return n\.type === "trigger" && n\.id === triggerId;/, "it resolves the trigger it was given, not the first one holding the id");
  assert.equal(/for \(let i = 0; i < state\.triggers\.length; i\+\+\)/.test(detach), false, "no walk over every trigger");
  assert.match(detach, /announceToAria\(message\);/, "the detach is announced");
});

test("removing the last move deactivates the trigger out loud, and the row says so", () => {
  const detach = sliceBetween(OVERLAY, "function detachMove(moveId, triggerId) {", "function deleteTrigger(id) {");
  assert.match(detach, /if \(trigger\.attachedMoveIds\.length === 0\) \{/, "the empty case is explicit");
  assert.match(detach, /trigger\.active = false;/);
  assert.match(detach, /message \+= " " \+ trigger\.name \+ " has no moves left and is now inactive — attach a move to use it again\.";/, "the announcement names the state and the way back");

  const render = sliceBetween(OVERLAY, "function renderTrigger(list, trigger) {", "// v2: render attached moves by resolving ids");
  assert.match(render, /if \(!trigger\.active\) \{/, "the row shows the state");
  assert.match(render, /row\.classList\.add\("questing-adventurer-panel__trigger--inactive"\);/);
  assert.match(render, /stateEl\.className = "questing-adventurer-panel__trigger-state";/);
  assert.match(render, /stateEl\.textContent = "inactive";/);
  assert.match(render, /stateEl\.title = "Inactive: attach a move or activate it to use this trigger again";/, "with the recovery path in the tooltip");
  assert.match(OVERLAY_CSS, /\.questing-adventurer-panel__trigger-state \{/, "and a style for it");
});

test("the settings page uses the same word for the same action, and keeps the library delete separate", () => {
  const settingsCode = stripComments(SETTINGS);
  // The attached-move × is a detach and now says so, scoped to its trigger.
  assert.match(SETTINGS, /function detachMove\(id, triggerId\) \{/);
  assert.match(SETTINGS, /return renderMove\(move, true, trigger\.id, trigger\.name\);/);
  assert.match(SETTINGS, /function renderMove\(move, indented, parentTriggerId, parentTriggerName\) \{/);
  assert.match(SETTINGS, /title: parentTriggerName \? "Detach from " \+ parentTriggerName : "Detach from trigger",/);
  assert.match(SETTINGS, /"Detach " \+ move\.text \+ " from " \+ parentTriggerName/);
  assert.match(SETTINGS, /detachMove\(move\.id, parentTriggerId\);/);
  // The move library's × still deletes from the library, with its confirm.
  assert.match(settingsCode, /\? "Delete move \(detaches from " \+ referencedBy\.length \+ " trigger\(s\)\)"\s*: "Delete move",/, "the library delete keeps its name and its warning");
  assert.match(SETTINGS, /'Delete move "' \+ move\.text \+ '"\? ' \+ parts\.join\(" "\)/);
  assert.match(SETTINGS, /deleteMoveFromLibrary\(move\.id\);/);
});

// ---------------------------------------------------------------------------
// QA-5 — the hardware bridge: one socket, no stray timers, backed off
// ---------------------------------------------------------------------------

test("one WebSocket, reused, and every timer is reachable", () => {
  // One constructor call in the overlay: a completion on an open socket does
  // not dial again.
  assert.equal((OVERLAY.match(/new WebSocket\(/g) || []).length, 1, "only the bridge opens a socket");
  const dispatch = sliceBetween(OVERLAY, "function dispatchHardwareCommand() {", "function endSession(reason, silent)");
  assert.match(dispatch, /if \(hardwareReady\(\)\) \{\s*hardwareVibrate\(\);\s*return;\s*\}/, "reuse the open connection and the known device");
  assert.match(dispatch, /if \(hwSocket\) return;/, "a handshake in flight is not raced by a second socket");

  assert.match(OVERLAY, /let hwWatchdogTimer = 0;/, "the watchdog");
  assert.match(OVERLAY, /let hwStopTimer = 0;/, "and the release timer");
  assert.match(OVERLAY, /function clearHardwareTimers\(\) \{/, "one place clears both");
  assert.match(dispatch, /hwWatchdogTimer = setTimeout\(/, "the watchdog is assigned, so it can be cleared");
  const vibrate = sliceBetween(OVERLAY, "function hardwareVibrate() {", "function dispatchHardwareCommand() {");
  assert.match(vibrate, /if \(hwStopTimer\) \{\s*clearTimeout\(hwStopTimer\);\s*hwStopTimer = 0;\s*\}/, "a second command replaces the first command's release timer");
  assert.match(vibrate, /hwStopTimer = setTimeout\(function \(\) \{\s*hwStopTimer = 0;/, "the release timer never leaves the connection open on a dead socket");
  assert.equal(/socket\.close\(\)/.test(vibrate), false, "a reused connection is not closed after one command");
  // Success path: the watchdog is cleared as soon as the device answers.
  assert.match(dispatch, /if \(message\.DeviceAdded && hwDeviceIndex === null\) \{[\s\S]*?if \(hwWatchdogTimer\) \{\s*clearTimeout\(hwWatchdogTimer\);\s*hwWatchdogTimer = 0;\s*\}/);
  assert.equal(/setTimeout\(stop, 5000\)/.test(OVERLAY), false, "the uncleareable watchdog literal is gone");
});

test("a failing bridge backs off instead of redialling on every completion", () => {
  assert.match(OVERLAY, /const HARDWARE_BACKOFF_MIN_MS = 2000;/);
  assert.match(OVERLAY, /const HARDWARE_BACKOFF_MAX_MS = 30000;/);
  const backoff = sliceBetween(OVERLAY, "function hardwareBackoff() {", "function hardwareInBackoff() {");
  assert.match(backoff, /hwBackoffMs = hwBackoffMs \? Math\.min\(hwBackoffMs \* 2, HARDWARE_BACKOFF_MAX_MS\) : HARDWARE_BACKOFF_MIN_MS;/, "doubling, capped");
  assert.match(backoff, /hwBackoffUntil = Date\.now\(\) \+ hwBackoffMs;/);
  assert.match(backoff, /clearHardwareTimers\(\);/, "a failure leaves no timer behind");
  assert.match(backoff, /hwEpoch \+= 1;/, "and late events from the dead socket are ignored");

  const dispatch = sliceBetween(OVERLAY, "function dispatchHardwareCommand() {", "function endSession(reason, silent)");
  assert.match(dispatch, /if \(hardwareInBackoff\(\)\) return;/, "no socket while backing off");
  assert.match(dispatch, /if \(epoch !== hwEpoch\) return;/, "every listener drops events from a superseded socket");
  assert.match(dispatch, /hwBackoffMs = 0;\s*hwBackoffUntil = 0;/, "a working device resets the backoff");
});

test("the bridge is torn down when it is switched off, moved, or the page goes away", () => {
  assert.match(OVERLAY, /function teardownHardware\(\) \{\s*hwEpoch \+= 1;\s*clearHardwareTimers\(\);/, "teardown clears the timers and bumps the epoch");
  assert.match(OVERLAY, /endSession\("pagehide", true\);\s*flushQuestLogSave\(\);[\s\S]{0,140}?teardownHardware\(\);/, "pagehide tears the bridge down");

  const loadState = sliceBetween(OVERLAY, "async function loadState() {", "async function queueSave() {");
  assert.match(loadState, /if \(hwSocket && \(nextUrl !== hardwareConfig\.url \|\| !nextEnabled\)\) \{\s*teardownHardware\(\);\s*\}/, "a changed URL or a disabled bridge closes the old connection");
  assert.match(loadState, /\} else if \(hwSocket\) \{[\s\S]{0,120}?teardownHardware\(\);/, "no hardware block at all also closes it");
});
