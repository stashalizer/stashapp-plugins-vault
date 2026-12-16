/**
 * CSS structure — the shape every plugin stylesheet must have.
 *
 *   node --test "tests/**\/*.test.mjs"
 *
 * (Do not write the recursive test glob unescaped in this header: the
 * star-slash inside it closes the block comment. See AGENTS.md.)
 *
 * The other suites assert on the text of a rule, and text assertions cannot
 * see a malformed stylesheet: `.a, .b, @media (…) { … }` contains every
 * string such a test looks for while the browser drops the whole rule
 * because the selector list is invalid (CarbonArc.css had exactly that at
 * line 930, and the hover rule that followed lost its `@media` gate).
 *
 * This suite parses the shape instead:
 *
 *   - `{` / `}` and `(` / `)` must balance across the whole file,
 *   - `@media`, `@supports`, `@container`, `@layer` and `@keyframes` must
 *     open a statement of their own, never after a selector-list comma
 *     (same line or at the end of the previous non-blank line) and never
 *     inside a selector prelude,
 *   - no declaration may sit at the top level (a rule that lost its
 *     selector brace would otherwise read as harmless text).
 *
 * The scanner is deliberately small: comments are blanked out while keeping
 * their newlines (so reported line numbers point at the real file), quoted
 * strings are skipped, and the sheet is walked one character at a time.
 * Nothing here needs a CSS engine: these are the grammar errors a browser
 * recovers from silently, which is the class a text check cannot catch.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(here, "..");
const pluginsDir = path.join(repoRoot, "plugins");

/**
 * Read a stylesheet as LF text. A Windows checkout used to hand CRLF to
 * `readFileSync`, which is what made a `\n` regex fail on one machine only;
 * normalizing here keeps the parser independent of `core.autocrlf`.
 */
const readLf = (file) => readFileSync(file, "utf8").replace(/\r\n?/g, "\n");

/**
 * Blank out comments but keep their newlines, so every offset still maps to
 * the line it came from. `replace(/\/\*…\*\//g, "")` would shift every line
 * below a block comment, and the reported line number would be wrong.
 */
const stripComments = (css) => css.replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, " "));

/** Every `plugins/<PluginId>/<name>.css`, sorted for a stable failure order. */
const cssFiles = readdirSync(pluginsDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .flatMap((entry) =>
    readdirSync(path.join(pluginsDir, entry.name))
      .filter((name) => name.endsWith(".css"))
      .map((name) => path.join(pluginsDir, entry.name, name))
  )
  .sort();

/** A CSS at-rule that opens a block and must therefore start a statement. */
const GROUP_AT_RULES = ["media", "supports", "container", "layer", "keyframes"];
const atRuleWord = "@(?:" + GROUP_AT_RULES.join("|") + ")\\b";
const atRuleStartsLine = new RegExp("^\\s*" + atRuleWord);
const atRuleAfterComma = new RegExp(",\\s*" + atRuleWord);
const anyAtRule = new RegExp(atRuleWord);

/** Maps a character offset to its 1-based line number. */
function lineLookup(css) {
  const starts = [0];
  for (let i = 0; i < css.length; i++) {
    if (css[i] === "\n") starts.push(i + 1);
  }
  return (offset) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (starts[mid] <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo + 1;
  };
}

const snippet = (text) => {
  const flat = text.replace(/\s+/g, " ");
  return flat.length > 60 ? flat.slice(0, 57) + "..." : flat;
};

/** Returns human-readable structural errors; an empty array means valid shape. */
function structureErrors(css) {
  const errors = [];
  const lineOf = lineLookup(css);
  const lines = css.split("\n");

  // Line-wise first, so the report names the line that caused the defect.
  lines.forEach((line, index) => {
    if (atRuleStartsLine.test(line)) {
      let prev = index - 1;
      while (prev >= 0 && lines[prev].trim() === "") prev--;
      if (prev >= 0 && lines[prev].trimEnd().endsWith(",")) {
        errors.push(
          "line " + (index + 1) + ": @-rule opens after a selector list ending in a comma (line " + (prev + 1) + ")"
        );
      }
    }
    if (atRuleAfterComma.test(line)) {
      errors.push("line " + (index + 1) + ": @-rule sits inside a selector list after a comma");
    }
  });

  let depth = 0;
  let parens = 0;
  let quote = null;
  let start = 0;

  const nextStart = (from) => {
    let i = from;
    while (i < css.length && /\s/.test(css[i])) i++;
    return i;
  };
  start = nextStart(0);

  for (let i = 0; i < css.length; i++) {
    const ch = css[i];

    if (quote) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "(") {
      parens++;
      continue;
    }
    if (ch === ")") {
      parens--;
      if (parens < 0) {
        errors.push("line " + lineOf(i) + ": unmatched )");
        parens = 0;
      }
      continue;
    }
    if (ch === "{") {
      const prelude = css.slice(start, i).trim();
      if (prelude === "") {
        errors.push("line " + lineOf(i) + ": block opens without a selector or at-rule");
      } else if (!prelude.startsWith("@") && anyAtRule.test(prelude)) {
        errors.push("line " + lineOf(i) + ": an @-rule is mixed into a selector list: " + snippet(prelude));
      }
      depth++;
      start = nextStart(i + 1);
      continue;
    }
    if (ch === "}") {
      depth--;
      if (depth < 0) {
        errors.push("line " + lineOf(i) + ": unmatched }");
        depth = 0;
      }
      start = nextStart(i + 1);
      continue;
    }
    if (ch === ";") {
      const statement = css.slice(start, i).trim();
      if (depth === 0 && statement !== "" && !statement.startsWith("@")) {
        errors.push("line " + lineOf(start) + ": declaration outside any rule: " + snippet(statement));
      }
      start = nextStart(i + 1);
    }
  }

  if (quote) errors.push("unterminated string literal");
  if (parens > 0) errors.push("unbalanced ( — " + parens + " left open");
  if (depth > 0) errors.push("unbalanced { — " + depth + " left open");

  const dangling = css.slice(start).trim();
  if (dangling !== "") {
    errors.push("line " + lineOf(start) + ": unterminated statement: " + snippet(dangling));
  }

  return errors;
}

test("every plugin stylesheet is structurally valid CSS", () => {
  // One stylesheet per plugin minimum plus the theme's split sheets. The
  // number is a floor, not a contract: a new plugin adds files, and they are
  // picked up automatically rather than requiring this list to be edited.
  assert.ok(cssFiles.length >= 17, "the scan finds every plugin stylesheet, got " + cssFiles.length);

  const failures = [];
  for (const file of cssFiles) {
    const relative = path.relative(repoRoot, file).replace(/\\/g, "/");
    for (const error of structureErrors(stripComments(readLf(file)))) {
      failures.push(relative + " " + error);
    }
  }
  assert.deepEqual(failures, [], "no stylesheet may contain a malformed rule");
});

test("the structure check rejects the shapes it exists to catch", () => {
  // The CA-1 shape: an at-rule appended to a selector list. It contains no
  // unbalanced brace and every selector string a text test looks for, yet a
  // browser drops the rule — so this is the negative case that keeps the
  // scanner honest if it is ever "simplified".
  const mixed = [
    ".vjs-menu li.vjs-selected,",
    ".vjs-menu li.vjs-selected:focus,",
    "@media (hover: hover) and (pointer: fine) {",
    "  .vjs-menu li.vjs-selected:hover { background: red; }",
    "}",
  ].join("\n");
  assert.ok(structureErrors(mixed).length > 0, "at-rule after a selector comma is rejected");

  assert.ok(structureErrors(".a, @media (min-width: 1px) { .b { color: red; } }").length > 0, "inline at-rule after a comma is rejected");
  assert.ok(structureErrors(".a { color: red;").length > 0, "an unclosed brace is rejected");
  assert.ok(structureErrors(".a { width: calc(1px + 2px; }").length > 0, "an unclosed parenthesis is rejected");
  assert.ok(structureErrors("color: red;").length > 0, "a top-level declaration is rejected");

  // And the valid shapes stay valid, including the at-rules and selectors
  // this repository actually uses.
  const valid = [
    "@media (min-width: 1px) {",
    "  .a:nth-child(2n + 1) > [href^=\"#\"] { color: red; }",
    "}",
    "@keyframes blink { from { opacity: 0; } to { opacity: 1; } }",
    ".b::before { content: \"}\"; }",
    "",
  ].join("\n");
  assert.deepEqual(structureErrors(valid), [], "valid sheets report no errors");
});
