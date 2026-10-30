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
import { existsSync, readFileSync } from "node:fs";
import { describe, test } from "node:test";

import {
  canonicalForm,
  docName,
  isSafeHref,
  lastWriter,
  normalizeMarkup,
  relativeTime,
  sanitizeHtml,
  textOf,
  titleOf,
  wordCount,
  type DocReply,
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

  test("a dropped element still separates the words around it", () => {
    // The core had exactly this defect and fixed it at `store.py:414-422`: an
    // element the reader never sees still sits *between* two words, so
    // `<p>a<input>b</p>` must not become "ab". The window returned for a dropped
    // element with no boundary at all, so the two sanitizers disagreed on the
    // one thing a shared fixture is meant to keep them agreeing about.
    //
    // The rule is the core's, including the three edges that are easy to get
    // wrong: a boundary unless the output already ends in whitespace, a boundary
    // even when the dropped element is first or last inside a block (the core's
    // buffer already holds that block's opening tag), and no boundary for a
    // *non-void* drop tag -- `<script>`, `<style>`, `<form>` -- which the core
    // drops as a span and does not treat as a boundary.
    //
    // Seven of the eight, not all eight: `<frame>` is the one the DOM parser
    // never delivers. The HTML parsing rules ignore a `frame` start tag in a body
    // context (it belongs to a frameset), so `<p>a<frame>b</p>` arrives here as
    // two merged text nodes and there is no element to put a boundary beside --
    // pinned below rather than papered over by editing the string before it is
    // parsed.
    for (const tag of ["input", "meta", "link", "embed", "source", "area", "base"]) {
      assert.equal(sanitizeHtml(`<p>a<${tag}>b</p>`), "<p>a b</p>", `${tag} glued two words`);
    }
    // The divergence that is the parser's, not this function's: no text is lost,
    // and no browser renders a boundary here either. The core's `html.parser`
    // does see the tag, so the two disagree on this one shape and it is reported
    // rather than hidden.
    assert.equal(sanitizeHtml("<p>a<frame>b</p>"), "<p>ab</p>");
    assert.equal(sanitizeHtml("<p>a<input/>b</p>"), "<p>a b</p>");
    assert.equal(sanitizeHtml("<p>a<embed />b</p>"), "<p>a b</p>");
    assert.equal(sanitizeHtml("<p>one two<input>three four</p>"), "<p>one two three four</p>");
    assert.equal(sanitizeHtml("<p>ship<input>it</p>"), "<p>ship it</p>");
    assert.equal(sanitizeHtml("<ul><li>a<input>b</li></ul>"), "<ul><li>a b</li></ul>");

    // Already separated: no second space. Already at the edge: the core's
    // buffer rule still writes one, and this window follows it rather than
    // tidying the difference away.
    assert.equal(sanitizeHtml("<p>a <input>b</p>"), "<p>a b</p>");
    assert.equal(sanitizeHtml("<p>a<input> b</p>"), "<p>a  b</p>");
    assert.equal(sanitizeHtml("<p>a<input> <input>b</p>"), "<p>a  b</p>");
    assert.equal(sanitizeHtml("<p><input>a</p>"), "<p> a</p>");
    assert.equal(sanitizeHtml("<p>a<input></p>"), "<p>a </p>");

    // An element on the far side is no reason to skip the boundary: the core
    // checks its buffer, and a closing tag does not end in whitespace.
    assert.equal(sanitizeHtml("<p><em>a</em><input>b</p>"), "<p><em>a</em> b</p>");
    assert.equal(sanitizeHtml("<p>a<input><em>b</em></p>"), "<p>a <em>b</em></p>");
    assert.equal(sanitizeHtml("<p>a<span><input></span>b</p>"), "<p>a b</p>");

    // The two shapes that must *not* gain a space: a non-void drop tag (the core
    // does not treat one as a boundary either) and `<br>`/`<hr>`, which are kept
    // rather than dropped.
    assert.equal(sanitizeHtml("<p>a<script>x</script>b</p>"), "<p>ab</p>");
    assert.equal(sanitizeHtml("<p>a<style>p{}</style>b</p>"), "<p>ab</p>");
    assert.equal(sanitizeHtml("<p>a<br>b</p>"), "<p>a<br>b</p>");
    assert.equal(sanitizeHtml("<p>a</p><hr>"), "<p>a</p><hr>");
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

  test("a list is one line per item, as the core reads it", () => {
    // The window broke on top-level blocks only, so a list was joined by its
    // inline content and this counted as the single word "alphabeta" -- while
    // the list rows beside the page showed the core's two.
    assert.equal(textOf("<ul><li>alpha</li><li>beta</li></ul>"), "alpha\nbeta");
    assert.equal(wordCount("<ul><li>alpha</li><li>beta</li></ul>"), 2);
    // An ordered list is the same thing, and a nested list is still lines.
    assert.equal(textOf("<ol><li>one</li><li>two</li></ol>"), "one\ntwo");
    assert.equal(
      textOf("<ul><li>a<ul><li>b</li></ul></li></ul>"),
      "a\nb",
    );
    // A blank line between two blocks is not a word, and neither is a <br>.
    assert.equal(wordCount("<p>a<br>b</p>"), 2);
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

describe("who wrote last, in either reply shape", () => {
  const base: DocReply = {
    path: "docs/plan.html",
    title: "Plan",
    html: "<p>x</p>",
    chars: 8,
    words: 1,
    updated_at: 1,
  };

  test("a ring-shaped reply is read from its newest entry", () => {
    const doc: DocReply = {
      ...base,
      revisions: [
        { id: "r2", at: 2, source: "agent", title: "Plan", html: "<p>before</p>" },
        { id: "r1", at: 1, source: "user", title: "Plan", html: "<p>older</p>" },
      ],
    };
    assert.equal(lastWriter(doc)?.source, "agent");
    assert.equal(lastWriter(doc)?.id, "r2");
  });

  test("a head-shaped reply is read from latest_revision", () => {
    const doc: DocReply = {
      ...base,
      history_count: 2,
      latest_revision: { id: "r2", at: 2, source: "restore", title: "Plan" },
    };
    assert.equal(lastWriter(doc)?.source, "restore");
    // And a head wins over a ring if a core ever sends both, because the head is
    // the field the split made authoritative.
    const both: DocReply = {
      ...doc,
      revisions: [{ id: "r1", at: 1, source: "user", title: "Plan", html: "<p>old</p>" }],
    };
    assert.equal(lastWriter(both)?.source, "restore");
  });

  test("no history at all is nothing, rather than a guess", () => {
    assert.equal(lastWriter(null), null);
    assert.equal(lastWriter(base), null);
    assert.equal(lastWriter({ ...base, history_count: 0, latest_revision: null }), null);
    assert.equal(lastWriter({ ...base, revisions: [] }), null);
  });
});

/*
 * The shapes both sanitizers must answer the same way.
 *
 * `tests/fixtures/doc_sanitizer_shapes.json` is read by the Python suite and by
 * this one, and it is the only thing stopping the two allow-lists drifting
 * apart again: `store.py` and `docs.ts` are the same tables written twice, and
 * they had already diverged on the void tags, on list breaks and on `portal`.
 *
 * Frozen schema: a top-level array of `{name, input, expected}`.
 *
 * The comparison is `canonicalForm(sanitizeHtml(input))` against
 * `canonicalForm(expected)`: the fixture holds the core's *stored* form -- blocks
 * joined with a newline, a top-level run of text wrapped in a `<p>` -- and the
 * window's sanitizer answers the shape the DOM needs. Only the joining differs,
 * and `expected` is deliberately **not** put through `sanitizeHtml`: a form
 * comparison where both sides share the allow-list would hide the very
 * divergence this fixture exists to catch.
 *
 * One attribute is stripped from the window's side: it marks a refused link
 * `data-broken-link` (`docs.ts`) so `docs.css` can show it as a dead link, where
 * the core drops the target silently. The decision -- refuse the target, keep
 * the words -- is identical, and the marker never reaches disk because the core
 * rebuilds the fragment without it. That is the only known spelling difference,
 * and it is named here rather than hidden in the comparison.
 */
const SHAPES = new URL("../../tests/fixtures/doc_sanitizer_shapes.json", import.meta.url);

interface Shape {
  name: string;
  input: string;
  expected: string;
}

/** This window's half of a shape, in the fixture's form, without its link marker. */
function ours(input: string): string {
  return canonicalForm(sanitizeHtml(input)).replace(/ data-broken-link="1"/g, "");
}

describe("the shared sanitizer shapes", () => {
  test(
    "every shape is answered the way the core answers it",
    {
      skip: existsSync(SHAPES) ? false : "fixture not yet landed by the core pass",
    },
    () => {
      const shapes = JSON.parse(readFileSync(SHAPES, "utf8")) as Shape[];
      assert.ok(shapes.length > 0, "the fixture carries no shapes");
      for (const shape of shapes) {
        assert.equal(
          ours(shape.input),
          canonicalForm(shape.expected),
          `${shape.name}: sanitizeHtml(${JSON.stringify(shape.input)}) = ${JSON.stringify(sanitizeHtml(shape.input))}`,
        );
      }
    },
  );
});

