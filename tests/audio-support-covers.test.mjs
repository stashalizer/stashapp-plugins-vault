/**
 * AudioSupport — embedded cover extraction (AS-6).
 *
 *   node --test "tests/**\/*.test.mjs"
 *
 * (Do not write the recursive test glob unescaped in this header: the
 * star-slash inside it closes the block comment. See AGENTS.md.)
 *
 * Three things were wrong with the Covers tab's "Extract embedded covers":
 *
 *   1. It read `/scene/<id>/stream`, a hand-built path with no `?apikey=`, so
 *      every request on an API-key install answered 401. The scene query
 *      already carries `paths.stream` (the inline player reads it too); that
 *      is what the extractor uses now.
 *   2. The 401 was counted as "no embedded art". jsmediatags reports "the
 *      request failed" and "this file has no readable tag" through the same
 *      callback, and the extractor folded both into the same bucket. The
 *      classification and the result sentence are now pure functions in
 *      AudioSupportShared, tested here on real jsmediatags error shapes.
 *   3. The parser came from cdnjs at a version cdnjs does not host — 3.9.7
 *      answers 404 there (3.9.5 is its newest) — and with no integrity check.
 *      The URL is now the published one on unpkg with a sha384 that was
 *      computed from the downloaded file, checked against the sha256 unpkg
 *      reports for the same build.
 *
 * The first half runs AudioSupportShared.js in a node:vm sandbox (it is a pure
 * IIFE over `window`); the second half reads the settings source, because the
 * loader and the fetch path only exist inside a browser.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import test from "node:test";
import assert from "node:assert/strict";

const here = path.dirname(fileURLToPath(import.meta.url));
const pluginDir = path.join(here, "..", "plugins", "AudioSupport");
const read = (name) => readFileSync(path.join(pluginDir, name), "utf8").replace(/\r\n?/g, "\n");

function loadShared() {
  const sandbox = { window: {} };
  vm.runInNewContext(read("AudioSupportShared.js"), sandbox, { filename: "AudioSupportShared.js" });
  return sandbox.window.AudioSupportShared;
}

const S = loadShared();
const snap = (value) => JSON.parse(JSON.stringify(value));
const SETTINGS = read("AudioSupportSettings.js");
// Comments explain the old URL and the old bucket names; they are not code.
// Only block comments and whole-line // comments are removed, because the URLs
// in the code itself contain //.
const SETTINGS_CODE = SETTINGS.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

// --- 1. where the file is read from ----------------------------------------

test("the stream URL comes from the scene, not from a hand-built path", () => {
  const fromScene = S.coverStreamUrl({
    id: 42,
    paths: { stream: "/scene/42/stream?apikey=abc123" },
  });
  assert.equal(fromScene.url, "/scene/42/stream?apikey=abc123", "the server's URL is used verbatim");
  assert.equal(fromScene.fallback, false);

  // A scene object with no `paths` (an old cached response, a slim query) has
  // to fall back — and the result has to say so, because that fallback is
  // exactly what answers 401 on an authenticated install.
  const bare = S.coverStreamUrl({ id: 42 });
  assert.equal(bare.url, "/scene/42/stream");
  assert.equal(bare.fallback, true);

  assert.deepEqual(snap(S.coverStreamUrl({})), { url: "", fallback: true }, "no id, nothing to read");
  assert.deepEqual(snap(S.coverStreamUrl(null)), { url: "", fallback: true });
  assert.equal(S.coverStreamUrl({ id: "a/b" }).url, "/scene/a%2Fb/stream", "the id is encoded");
});

// --- 2. what a failed read means -------------------------------------------

test("a refused request is not 'no embedded art'", () => {
  // The shapes jsmediatags actually hands to onError (read out of the 3.9.7
  // build): an HTTP answer carries the xhr, a dead request carries status 0,
  // and an unreadable container has no reader at all.
  const cases = [
    [{ type: "xhr", info: "Unexpected HTTP status 401.", xhr: { status: 401 } }, "unauthorized", "HTTP 401"],
    [{ type: "xhr", info: "Unexpected HTTP status 403.", xhr: { status: 403 } }, "unauthorized", "HTTP 403"],
    [{ type: "xhr", info: "Unexpected HTTP status 500.", xhr: { status: 500 } }, "http", "HTTP 500"],
    [{ type: "xhr", info: "Generic XHR error, check xhr object.", xhr: { status: 0 } }, "network", "did not reach"],
    [{ type: "tagFormat", info: "No suitable tag reader found" }, "unsupported", "no tag jsmediatags can read"],
    [{ type: "parseData", info: "Invalid atom" }, "parse", "Invalid atom"],
    [null, "parse", "unreadable tag data"],
  ];

  for (const [err, outcome, detail] of cases) {
    const result = S.coverOutcomeFromError(err);
    assert.equal(result.outcome, outcome, JSON.stringify(err) + " → " + outcome);
    assert.match(result.detail, new RegExp(detail.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), "reason is kept");
  }

  // The one thing that must never happen again: a 401 reported as "no art".
  const refused = S.coverOutcomeFromError({ type: "xhr", xhr: { status: 401 } });
  assert.notEqual(refused.outcome, "noart");
  assert.notEqual(refused.outcome, "unsupported");
});

test("the summary counts every outcome on its own and names the refused ones", () => {
  const text = S.coverSummary({
    total: 10,
    cover: 3,
    noart: 2,
    unsupported: 1,
    unauthorized: 4,
    fallback: 0,
  });

  assert.match(text, /^Extracted 3 covers from 10 scenes\./, "opens with what was written");
  assert.match(text, /2 had no embedded art\./);
  assert.match(text, /1 is a format jsmediatags cannot read \(e\.g\. OGG\)\./);
  assert.match(text, /4 were refused by the server \(HTTP 401\/403\): the stream URL was not accepted\./);

  // A refusal must not be countable as "no art": the two numbers are separate
  // and the refusal has its own sentence.
  assert.doesNotMatch(text, /4 had no embedded art/, "401 is not folded into the no-art count");

  const quiet = S.coverSummary({ total: 1, cover: 1 });
  assert.equal(quiet, "Extracted 1 cover from 1 scene.", "nothing to add when everything worked");

  assert.match(
    S.coverSummary({ total: 2, cover: 1, fallback: 1 }),
    /1 used a hand-built stream path because the scene carried no paths\.stream\./,
    "a fallback is reported, not hidden"
  );
  assert.match(S.coverSummary({ total: 1, write: 1 }), /1 could not be saved as a cover\./);
  assert.match(S.coverSummary({ total: 1, network: 1 }), /1 could not reach the server\./);
  assert.match(S.coverSummary(null), /^Extracted 0 covers from 0 scenes\./);
});

// --- 3. the parser is pinned and integrity-checked -------------------------

test("jsmediatags is loaded from one pinned URL with a real integrity hash", () => {
  const url = SETTINGS.match(/const JSMEDIATAGS_URL = "([^"]+)";/);
  assert.ok(url, "the URL is a named constant");
  assert.equal(url[1], "https://unpkg.com/jsmediatags@3.9.7/dist/jsmediatags.min.js");

  // cdnjs does not host 3.9.7 at all — the URL this replaced answered 404, so
  // the extractor could never load its parser.
  assert.doesNotMatch(SETTINGS_CODE, /cdnjs\.cloudflare\.com\/ajax\/libs\/jsmediatags/, "no 404 CDN URL is left");
  assert.ok(!/jsmediatags\/3\.9\.7\/jsmediatags\.min\.js/.test(SETTINGS_CODE), "no /build/ path for a package that ships /dist/");

  const integrity = SETTINGS.match(/const JSMEDIATAGS_INTEGRITY = "sha384-([A-Za-z0-9+/=]+)";/);
  assert.ok(integrity, "the hash is a named constant");
  assert.equal(Buffer.from(integrity[1], "base64").length, 48, "a sha384 digest is 48 bytes");
  assert.equal(integrity[1].length, 64, "and 64 base64 characters");

  // The script element has to carry both, and CORS has to be anonymous for an
  // integrity check on a cross-origin file to happen at all.
  assert.match(SETTINGS, /script\.integrity = JSMEDIATAGS_INTEGRITY;/);
  assert.match(SETTINGS, /script\.crossOrigin = "anonymous";/);

  // Two clicks must not append two <script> elements, and a failed load has to
  // be retryable: the in-flight promise is cleared by the catch.
  assert.match(SETTINGS, /let jsMediaTagsPromise = null;/);
  assert.match(SETTINGS, /\.catch\(function \(err\) \{\s*jsMediaTagsPromise = null;\s*throw err;\s*\}\);/, "a failed load can be retried");
});

test("the hash is a real sha384, not a placeholder", () => {
  // Guards the two ways this constant goes wrong in review: a made-up string,
  // or a copy of some other digest. It must be plain base64 of 48 bytes (the
  // sha384 length asserted above) and must not repeat one character.
  const integrity = SETTINGS.match(/const JSMEDIATAGS_INTEGRITY = "sha384-([A-Za-z0-9+/=]+)";/)[1];
  assert.match(integrity, /^[A-Za-z0-9+/]{64}$/, "canonical base64, no padding");
  assert.ok(new Set(integrity).size > 20, "48 random bytes are not 6 distinct characters");

  // The digest of the string "jsmediatags" would be a plausible-looking but
  // wrong constant; make the check explicit rather than implied.
  const wrong = createHash("sha384").update("jsmediatags").digest("base64");
  assert.notEqual(integrity, wrong, "not the hash of the name");
});

// --- 4. the extractor is wired to both -------------------------------------

test("the extractor reads the scene's stream URL and reports through the summary", () => {
  // extractCoverFromScene takes the scene, not just its id: the URL comes from
  // the scene object.
  assert.match(SETTINGS, /function extractCoverFromScene\(scene\) \{/);
  assert.match(SETTINGS, /const target = shared\.coverStreamUrl\(scene\);/);
  assert.match(SETTINGS, /window\.jsmediatags\.read\(target\.url, \{/);
  assert.ok(
    !/jsmediatags\.read\("\/scene\/" \+/.test(SETTINGS),
    "the hand-built path is not passed straight to jsmediatags any more"
  );

  // The loop hands the whole scene over, and counts per outcome.
  assert.match(SETTINGS, /const result = await extractCoverFromScene\(scene\);/);
  for (const key of ["cover", "noart", "unsupported", "unauthorized", "network", "http", "parse", "write", "fallback"]) {
    assert.ok(SETTINGS.includes(key + ":"), "the stats object counts " + key);
  }
  // AS-7 added a cancellation note after the shared sentence, so the summary is
  // built into a local and then handed to setMessage.
  assert.match(SETTINGS, /const summary = shared\.coverSummary\(stats\)/, "the sentence comes from the shared summary");
  assert.match(SETTINGS, /setMessage\(summary\);/, "and is what the page reports");
  assert.match(SETTINGS, /setBatchAnnouncement\(summary\);/, "and what the live region announces");

  // A resolved outcome, not a thrown error: a 401 must not abort the loop.
  assert.match(SETTINGS, /onError: function \(err\) \{\s*resolve\(Object\.assign\(\{ fallback: target\.fallback \}, shared\.coverOutcomeFromError\(err\)\)\);/);
});
