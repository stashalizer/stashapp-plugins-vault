/**
 * QuestingAdventurer — hardware bridge entry is closed (0.16.6).
 *
 *   node --test "tests/**\/*.test.mjs"
 *
 * (Do not write the recursive test glob unescaped in this header: the
 * star-slash inside it closes the block comment. See AGENTS.md.)
 *
 * The Intiface/Buttplug bridge has not been verified against a real device, so
 * the settings panel is hidden and the overlay must not open a socket on a
 * completion. Both are behind explicit `false` flags; the implementation stays
 * in place for when it can be tested end to end.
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

const SETTINGS = stripComments(read("QuestingAdventurerSettings.js"));
const OVERLAY = stripComments(read("QuestingAdventurer.js"));

function sliceBetween(source, startNeedle, endNeedle) {
  const start = source.indexOf(startNeedle);
  assert.ok(start !== -1, startNeedle + " exists");
  const end = source.indexOf(endNeedle, start);
  assert.ok(end !== -1, endNeedle + " follows " + startNeedle);
  return source.slice(start, end);
}

test("the hardware settings panel is switched off before it renders anything", () => {
  assert.match(SETTINGS, /const HARDWARE_UI_ENABLED = false;/, "the UI flag is off");
  const panel = sliceBetween(SETTINGS, "function renderHardwarePanel() {", "function renderDealPanel() {");
  const guardAt = panel.indexOf("if (!HARDWARE_UI_ENABLED) return null;");
  assert.ok(guardAt !== -1, "the panel early-returns while disabled");
  assert.ok(panel.indexOf("h(\"section\"") > guardAt, "nothing is built before the flag check");
  assert.ok(panel.indexOf("Hardware bridge (experimental)") > guardAt, "the heading sits behind the guard too");
  assert.equal((SETTINGS.match(/Hardware bridge \(experimental\)/g) || []).length, 1, "only the dormant panel names the feature");
  assert.match(SETTINGS, /renderHardwarePanel\(\),/, "the page still calls the guarded renderer");
});

test("the overlay dispatch checks the bridge flag before touching config or opening a socket", () => {
  assert.match(OVERLAY, /const HARDWARE_BRIDGE_ENABLED = false;/, "the runtime flag is off");
  const dispatch = sliceBetween(OVERLAY, "function dispatchHardwareCommand() {", "function endSession(reason, silent)");
  const guardAt = dispatch.indexOf("if (!HARDWARE_BRIDGE_ENABLED) return;");
  assert.ok(guardAt !== -1, "dispatch returns immediately while disabled");
  assert.ok(guardAt < dispatch.indexOf("hardwareConfig.enabled"), "the flag is checked before the stored enabled flag");
  assert.ok(guardAt < dispatch.indexOf("new WebSocket("), "no socket is created while disabled");
  assert.equal((OVERLAY.match(/new WebSocket\(/g) || []).length, 1, "dispatch owns the overlay's only WebSocket");
});

test("loadState closes any existing hardware socket while the bridge is off", () => {
  assert.match(
    OVERLAY,
    /if \(!HARDWARE_BRIDGE_ENABLED && hwSocket\) teardownHardware\(\);/,
    "an open socket cannot survive a disabled bridge"
  );
});
