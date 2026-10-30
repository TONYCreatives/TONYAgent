/**
 * The window's half of the Docs workspace: the sanitizer, and the text helpers
 * the list and the header read.
 *
 * The sanitizer is the reason this file exists. Everything else here is a
 * convenience; this is the boundary between a clipboard and the DOM, and the
 * cases below are the shapes a copied web page actually carries: inline
 * handlers, a `<script>` next to prose, a `javascript:` link in three spellings,
 * and a `<style>` element. Each is asserted to be *gone* and the prose beside it
 * asserted to be *there* -- a sanitizer that emptied the document would pass the
 * first half and be useless.
 */

import "./test-dom.js";
import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  docName,
  isSafeHref,
  normalizeMarkup,
  relativeTime,
  sanitizeHtml,
  textOf,
  titleOf,
  wordCount,
} from "./docs.js";

describe("the sanitizer", () => {
  test("markup that can execute does not survive", () => {
    const cleaned = sanitizeHtml(
      '<p>Keep this<script>alert(1)</script><span onmouseover="alert(2)">and this</span></p>' +
        "<style>p{color:red}</style>",
    );
    assert.doesNotMatch(cleaned, /script/i);
    assert.doesNotMatch(cleaned, /onmouseover/i);
    assert.match(cleaned, /Keep this/);
    assert.match(cleaned, /and this/);
  });

  test("a link target is kept only for a real web, mail or relative address", () => {
    // Three spellings of one scheme: plain, tab-obfuscated (a browser strips the
    // tab before parsing, so a substring test would miss it), and a entity.
    const cleaned = sanitizeHtml(
      '<p><a href="javascript:alert(1)">a</a>' +
        '<a href="jav&#9;ascript:alert(2)">b</a>' +
        '<a href="data:text/html,<script>1</script>">c</a>' +
        '<a href="https://example.com/x">d</a>' +
        '<a href="/local/path">e</a></p>',
    );
    assert.doesNotMatch(cleaned, /javascript/i);
    assert.doesNotMatch(cleaned, /data:/i);
    assert.match(cleaned, /href="https:\/\/example\.com\/x"/);
    assert.match(cleaned, /href="\/local\/path"/);
    // The words survive: a link that loses its target is still text.
    assert.match(cleaned, /a<\/a>/);
  });

  test("isSafeHref answers the same question for the editor's link field", () => {
    assert.equal(isSafeHref("https://example.com"), true);
    assert.equal(isSafeHref("mailto:tony@example.com"), true);
    assert.equal(isSafeHref("../notes"), true);
    assert.equal(isSafeHref("javascript:alert(1)"), false);
    assert.equal(isSafeHref("JAVASCRIPT:alert(1)"), false);
    assert.equal(isSafeHref("  "), false);
  });

  test("a document that is sanitized twice does not grow markup", () => {
    // The editor saves what the browser produced; if sanitizing were not
    // idempotent, every autosave would rewrite the document.
    const once = sanitizeHtml("<h1>Title</h1><p>Body <strong>bold</strong></p>");
    assert.equal(sanitizeHtml(once), once);
  });

  test("the comparison form is the document, not the browser's spelling of it", () => {
    // The echo guard's two sides: `execCommand` emits `<b>` and a `<div>` for
    // Enter; the core stores `<strong>` and a `<p>`. One document, two
    // spellings, and the guard has to see that.
    assert.equal(
      normalizeMarkup("<h1>Plan</h1>\n<p>Ship <b>it</b>.</p><div>Second line</div>"),
      normalizeMarkup("<h1>Plan</h1>\n<p>Ship <strong>it</strong>.</p>\n<p>Second line</p>"),
    );
    // Not a free pass: a document whose content differs is a different document.
    assert.notEqual(
      normalizeMarkup("<p>Ship it.</p>"),
      normalizeMarkup("<p>Ship that.</p>"),
    );
    // Nor is a lost mark the same document as one that kept it.
    assert.notEqual(
      normalizeMarkup("<p>Ship <b>it</b>.</p>"),
      normalizeMarkup("<p>Ship it.</p>"),
    );
    assert.equal(normalizeMarkup(""), "");
  });

  test("text survives the round trip rather than its entities", () => {
    assert.equal(textOf("<p>a &amp; b &lt;tag&gt;</p>"), "a & b <tag>");
  });

  test("a pasted block keeps its break instead of gluing two words together", () => {
    // A `<div>` is unwrapped rather than kept -- this window has no styling for
    // one -- but it is still a break, and "ab" is a word nobody wrote.
    const cleaned = sanitizeHtml("<div>a</div><div>b</div>");
    assert.equal(textOf(cleaned), "a b");
    assert.equal(textOf(sanitizeHtml("<p>Hi<div>there</div></p>")), "Hi\nthere");
  });

  test("only the markup a document is made of is kept", () => {
    const cleaned = sanitizeHtml(
      "<h2>Section</h2><p>x</p><ul><li>a</li></ul><blockquote>q</blockquote>" +
        "<pre><code>c</code></pre><hr><em>e</em><u>u</u><s>s</s><b>b</b><i>i</i>",
    );
    for (const tag of ["h2", "p", "ul", "li", "blockquote", "pre", "code", "hr", "em", "u", "s"]) {
      assert.match(cleaned, new RegExp(`<${tag}[ >]`), `${tag} was dropped`);
    }
    // `<b>` and `<i>` are rewritten to the tags the toolbar can make, so a
    // pasted page's emphasis is kept rather than flattened.
    assert.doesNotMatch(cleaned, /<b>|<i>/);
    assert.match(cleaned, /<strong>b<\/strong>/);
    assert.match(cleaned, /<em>i<\/em>/);
  });
});

describe("what the list and the header read off a document", () => {
  test("the title is the first heading, which is where the name lives", () => {
    assert.equal(titleOf("<p>body</p><h2>The name</h2>"), "The name");
    assert.equal(titleOf("<p>only prose</p>"), "");
  });

  test("the word count counts words rather than markup", () => {
    // "Two words" and "and three more": five, which is what a reader counts --
    // the tags are not words and the line break is not one either.
    assert.equal(wordCount("<h1>Two words</h1><p>and <strong>three</strong> more</p>"), 5);
    assert.equal(wordCount(""), 0);
  });

  test("a path is shown as a name, without its folder or extension", () => {
    assert.equal(docName("docs/q3-report.html"), "q3 report");
    assert.equal(docName("docs/plan.html"), "plan");
  });

  test("relative time says roughly when, and never 'in the future'", () => {
    const now = 1_000_000;
    assert.equal(relativeTime(now - 5, now), "just now");
    assert.equal(relativeTime(now - 120, now), "2m");
    assert.equal(relativeTime(now - 7200, now), "2h");
    assert.equal(relativeTime(now - 172800, now), "2d");
    assert.equal(relativeTime(now + 500, now), "just now");
  });
});
