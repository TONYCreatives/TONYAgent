/**
 * The document surface and the list beside it.
 *
 * The two claims worth pinning here are the ones a rewrite would quietly lose:
 *
 * * **The page is written once, and then it is the DOM's.** Re-writing
 *   `innerHTML` from the prop on every render is what makes a `contentEditable`
 *   lose the caret, and the way to test that is to type, re-render with the same
 *   markup, and assert the surface still holds what was typed rather than a
 *   normalised copy of it.
 * * **An agent's write is announced.** The notice bar and its Undo are the
 *   difference between a live document and a page that edited itself, and they
 *   appear because the *file's own history* says the last write was the
 *   assistant's -- not because an event happened to arrive.
 *
 * Formatting is `execCommand`, which jsdom does not implement at all. The
 * toolbar's wiring is therefore tested by installing a recorder in its place:
 * that is the honest half -- which command each button sends -- and the engine's
 * own behaviour is not this window's to test.
 */

import "./test-dom.js";
import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { act } from "react";

import { DocEditor } from "./DocEditor.js";
import { DocList } from "./DocList.js";
import type { DocReply, DocSummary } from "./docs.js";
import { all, click, one, render, rerender, wait } from "./test-render.js";
import { dom } from "./test-dom.js";

const { window: domWindow } = dom;

function docReply(over: Partial<DocReply> = {}): DocReply {
  return {
    path: "docs/plan.html",
    title: "Plan",
    html: "<h1>Plan</h1><p>Ship it.</p>",
    // No `text`: the core stopped sending it, and `chars` is UTF-8 bytes.
    chars: 30,
    words: 4,
    updated_at: 1,
    revisions: [],
    ...over,
  };
}

const noop = () => {};

function editor(over: Partial<Parameters<typeof DocEditor>[0]> = {}) {
  return (
    <DocEditor
      doc={docReply()}
      loading={false}
      error=""
      saving={false}
      dirty={false}
      hasProject
      onEdit={noop}
      onSave={noop}
      onUndo={noop}
      onChooseFolder={noop}
      {...over}
    />
  );
}

/** Install a recorder where `document.execCommand` would be, and remove it after. */
let restore: (() => void) | null = null;

function recordCommands(): [string, string | undefined][] {
  const calls: [string, string | undefined][] = [];
  const target = document as unknown as {
    execCommand?: (command: string, ui: boolean, value?: string) => boolean;
  };
  const original = target.execCommand;
  target.execCommand = (command: string, _ui: boolean, value?: string) => {
    calls.push([command, value]);
    return true;
  };
  restore = () => {
    if (original) target.execCommand = original;
    else delete target.execCommand;
  };
  return calls;
}

afterEach(() => {
  restore?.();
  restore = null;
});

describe("the document surface", () => {
  test("the document is on the page, with its title and word count above it", async () => {
    const container = await render(editor());
    const surface = one(container, ".doc-surface")!;
    assert.equal(surface.innerHTML, "<h1>Plan</h1><p>Ship it.</p>");
    assert.equal(one(container, ".doc-head-title")!.textContent, "Plan");
    assert.equal(one(container, ".doc-head-path")!.textContent, "docs/plan.html");
    assert.match(one(container, ".doc-head-words")!.textContent ?? "", /3 words/);
    assert.equal(one(container, ".doc-head-state")!.textContent, "Saved");
  });

  test("typing is reported upward, and the page is not re-written under it", async () => {
    const seen: string[] = [];
    const container = await render(editor({ onEdit: (html) => seen.push(html) }));
    const surface = one(container, ".doc-surface")!;

    await act(async () => {
      surface.innerHTML = "<h1>Plan</h1><p>Typed here.</p>";
      surface.dispatchEvent(new domWindow.Event("input", { bubbles: true }));
    });

    assert.deepEqual(seen, ["<h1>Plan</h1><p>Typed here.</p>"]);

    // The app saves what was typed and hands the reply back as a new prop. The
    // markup is the same, so the surface must be left alone -- a rewrite would
    // put the caret at the end of the document.
    const written = await one(container, ".doc-surface")!;
    await rerender(
      editor({ doc: docReply({ html: "<h1>Plan</h1><p>Typed here.</p>" }) }),
    );
    assert.equal(written.innerHTML, "<h1>Plan</h1><p>Typed here.</p>");
    assert.equal(seen.length, 1, "the echo of a save was reported as an edit");
    assert.equal(one(container, ".doc-surface"), written, "the page was replaced");
  });

  test("an echo is compared as markup, not as the strings the browser emits", async () => {
    // The core normalizes what it stores: `execCommand("bold")` emits `<b>` and
    // the core answers `<strong>`, and Enter emits a `<div>` where the core
    // answers a `<p>`. Comparing the raw strings made the guard miss on both,
    // so the page was reassigned mid-typing and the caret left the paragraph.
    const container = await render(
      editor({
        doc: docReply({
          html: "<h1>Plan</h1>\n<p>Ship <strong>it</strong>.</p>\n<p>Second line</p>",
        }),
      }),
    );
    const surface = one(container, ".doc-surface")!;

    const typed = "<h1>Plan</h1>\n<p>Ship <b>it</b>.</p><div>Second line</div>";
    await act(async () => {
      surface.innerHTML = typed;
      surface.dispatchEvent(new domWindow.Event("input", { bubbles: true }));
    });

    await rerender(
      editor({
        doc: docReply({
          html: "<h1>Plan</h1>\n<p>Ship <strong>it</strong>.</p>\n<p>Second line</p>",
        }),
      }),
    );

    // Untouched: the surface still holds what the browser produced, so the
    // caret, the selection and the native undo stack survive the autosave.
    assert.equal(surface.innerHTML, typed, "the echo of a save rewrote the page");
  });

  test("a document that really changed is still written into the page", async () => {
    // The guard must not be weakened into "same path, ignore content": a
    // different document has to replace what is on screen.
    const container = await render(editor());
    const surface = one(container, ".doc-surface")!;

    await act(async () => {
      surface.innerHTML = "<h1>Plan</h1><p>Mine.</p>";
      surface.dispatchEvent(new domWindow.Event("input", { bubbles: true }));
    });

    await rerender(editor({ doc: docReply({ html: "<h1>Plan</h1><p>Theirs.</p>" }) }));

    assert.equal(surface.innerHTML, "<h1>Plan</h1><p>Theirs.</p>", "a real change was ignored");
  });

  test("a second document replaces the page", async () => {
    const container = await render(editor());
    const first = one(container, ".doc-surface")!;
    assert.match(first.innerHTML, /Ship it/);

    await act(async () => {
      first.innerHTML = "<h1>Plan</h1><p>Local edit.</p>";
      first.dispatchEvent(new domWindow.Event("input", { bubbles: true }));
    });

    // A different path is a different page, and the DOM must not keep the old
    // one just because the component never unmounted.
    await rerender(
      editor({
        doc: docReply({ path: "docs/other.html", title: "Other", html: "<h1>Other</h1>" }),
      }),
    );
    assert.equal(one(container, ".doc-surface")!.innerHTML, "<h1>Other</h1>");
  });

  test("every toolbar control sends the command it names", async () => {
    const calls = recordCommands();
    const container = await render(editor());

    await click(one(container, '[data-block="h2"]')!);
    await click(one(container, '[data-block="blockquote"]')!);
    await click(one(container, '[data-command="bold"]')!);
    await click(one(container, '[data-command="insertUnorderedList"]')!);
    await click(one(container, '[data-command="insertOrderedList"]')!);

    assert.deepEqual(calls, [
      ["formatBlock", "<h2>"],
      ["formatBlock", "<blockquote>"],
      ["bold", undefined],
      ["insertUnorderedList", undefined],
      ["insertOrderedList", undefined],
    ]);
  });

  test("the link field refuses an address a document may not carry", async () => {
    const calls = recordCommands();
    const container = await render(editor());

    await click(one(container, '[data-command="link"]')!);
    const field = one(container, ".doc-linkinput") as HTMLInputElement;
    assert.ok(field, "the link field did not open");

    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(
        domWindow.HTMLInputElement.prototype,
        "value",
      )!.set!;
      setter.call(field, "javascript:alert(1)");
      field.dispatchEvent(new domWindow.Event("input", { bubbles: true }));
    });
    await click(all(container, ".doc-linkbar button")[0]);

    assert.ok(one(container, ".doc-linkbar-problem"), "a bad address was accepted");
    assert.deepEqual(calls, [], "an unsafe link reached the engine");
  });

  test("a file's own history says who wrote last, and that is what the notice reads", async () => {
    // A revision recorded by the agent means the *last* write was the agent's:
    // `html` on a revision is the content that write replaced.
    const container = await render(
      editor({
        doc: docReply({
          revisions: [
            { id: "r2", at: 2, source: "agent", title: "Plan", html: "<h1>Plan</h1><p>Before.</p>" },
          ],
        }),
      }),
    );

    const notice = one(container, ".doc-notice");
    assert.ok(notice, "an agent edit went unannounced");
    assert.match(notice!.textContent ?? "", /assistant edited this document/);
    // One undo, not two: the notice *is* the affordance, and a second copy in
    // the toolbar would appear and disappear at exactly the same moments.
    assert.equal(all(container, ".doc-notice-undo").length, 1);
    assert.equal(all(container, ".doc-undo").length, 0);
  });

  test("a document the user wrote last says nothing", async () => {
    const container = await render(
      editor({
        doc: docReply({
          revisions: [{ id: "r1", at: 1, source: "user", title: "Plan", html: "<p>mine</p>" }],
        }),
      }),
    );
    assert.equal(one(container, ".doc-notice"), null);
  });

  test("a head-shaped reply says who wrote just as a ring-shaped one does", async () => {
    // The core answers a document head now: `history_count` and a
    // `latest_revision` without markup, and no `revisions` array at all. The
    // bar has to read that shape as readily as the old one, or the window needs
    // its core and its reply version to agree -- which is a deployment order
    // nobody can promise.
    const container = await render(
      editor({
        doc: docReply({
          revisions: undefined,
          history_count: 3,
          latest_revision: { id: "r3", at: 3, source: "agent", title: "Plan" },
        }),
      }),
    );
    const notice = one(container, ".doc-notice");
    assert.ok(notice, "an agent edit went unannounced on a head-shaped reply");
    assert.match(notice!.textContent ?? "", /assistant edited this document/);
  });

  test("a head with no history behind it says nothing", async () => {
    // What `docs.save` answers when the write created no revision: no ring, no
    // newest revision, nothing to announce and nothing to undo. The page must
    // read that without falling over.
    const container = await render(
      editor({
        doc: docReply({ revisions: undefined, history_count: 0, latest_revision: null }),
      }),
    );
    assert.equal(one(container, ".doc-notice"), null);
    assert.equal(one(container, ".doc-surface")!.innerHTML, "<h1>Plan</h1><p>Ship it.</p>");
  });

  test("undo asks the app rather than editing the page itself", async () => {
    let undone = 0;
    const container = await render(
      editor({
        doc: docReply({
          revisions: [{ id: "r1", at: 1, source: "agent", title: "Plan", html: "<p>old</p>" }],
        }),
        onUndo: () => {
          undone += 1;
        },
      }),
    );
    await click(one(container, ".doc-notice-undo")!);
    assert.equal(undone, 1);
  });

  test("Ctrl+S saves instead of the browser printing or the window reloading", async () => {
    let saves = 0;
    const container = await render(editor({ onSave: () => (saves += 1) }));
    const surface = one(container, ".doc-surface")!;

    const event = new domWindow.KeyboardEvent("keydown", {
      key: "s",
      ctrlKey: true,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => {
      surface.dispatchEvent(event);
    });

    assert.equal(saves, 1);
    assert.equal(event.defaultPrevented, true, "the browser kept the shortcut");
  });

  test("a paste is intercepted, so nothing arrives in the page un-sanitized", async () => {
    const container = await render(editor());
    const surface = one(container, ".doc-surface")!;

    const event = new domWindow.Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: {
        getData: (type: string) =>
          type === "text/html" ? '<p onclick="x()">pasted</p>' : "pasted",
      },
    });
    await act(async () => {
      surface.dispatchEvent(event);
    });

    assert.equal(event.defaultPrevented, true, "the browser's own paste was allowed through");
  });

  test("the unsaved state is said out loud", async () => {
    const container = await render(editor({ dirty: true }));
    assert.equal(one(container, ".doc")!.getAttribute("data-state"), "dirty");
    assert.equal(one(container, ".doc-head-state")!.textContent, "Unsaved");
  });

  test("with no folder, or no document, the pane is a signpost", async () => {
    const noProject = await render(editor({ hasProject: false }));
    assert.match(noProject.textContent ?? "", /Choose a project folder/);
    assert.equal(one(noProject, ".doc-surface"), null);

    const noDoc = await render(editor({ doc: null }));
    assert.match(noDoc.textContent ?? "", /Pick a document/);

    const failure = await render(editor({ doc: null, error: "No document at docs/x.html" }));
    assert.match(failure.textContent ?? "", /No document at docs\/x\.html/);
  });
});

describe("the document list", () => {
  const rows: DocSummary[] = [
    { path: "docs/plan.html", title: "Plan", chars: 30, words: 4, updated_at: 1 },
    { path: "docs/notes.html", title: "Notes", chars: 10, words: 1, updated_at: 2 },
  ];

  const list = (over: Partial<Parameters<typeof DocList>[0]> = {}) => (
    <DocList
      docs={rows}
      active=""
      loading={false}
      error=""
      hasProject
      open
      onOpen={noop}
      onCreate={noop}
      onDelete={noop}
      onChooseFolder={noop}
      {...over}
    />
  );

  test("one row per document, newest first as the core returned them", async () => {
    const container = await render(list());
    assert.deepEqual(
      all(container, ".docrow-title").map((node) => node.textContent),
      ["Plan", "Notes"],
    );
    assert.match(one(container, ".docrow-meta")!.textContent ?? "", /4 words/);
  });

  test("the open document is marked, and only it", async () => {
    const container = await render(list({ active: "docs/notes.html" }));
    const active = all(container, ".docrow.is-active");
    assert.equal(active.length, 1);
    assert.equal(one(active[0], ".docrow-title")!.textContent, "Notes");
  });

  test("opening a row reports its path", async () => {
    const opened: string[] = [];
    const container = await render(list({ onOpen: (path) => opened.push(path) }));
    await click(all(container, ".docrow-open")[1]);
    assert.deepEqual(opened, ["docs/notes.html"]);
  });

  test("deleting asks in the row first, and Keep calls it off", async () => {
    const deleted: string[] = [];
    const container = await render(list({ onDelete: (path) => deleted.push(path) }));

    await click(all(container, ".docrow-delete")[0]);
    assert.deepEqual(deleted, [], "one press deleted a document");
    assert.ok(one(container, ".docrow-ask"), "the row did not ask");

    await click(one(container, ".docrow-keep")!);
    assert.deepEqual(deleted, []);
    assert.equal(one(container, ".docrow-ask"), null);

    await click(all(container, ".docrow-delete")[0]);
    await click(one(container, ".docrow-danger")!);
    assert.deepEqual(deleted, ["docs/plan.html"]);
  });

  test("an empty project offers the one action that helps", async () => {
    let created = 0;
    const container = await render(list({ docs: [], onCreate: () => (created += 1) }));
    assert.match(container.textContent ?? "", /No documents yet/);
    await click(all(container, ".btn").at(-1)!);
    assert.equal(created, 1);
  });

  test("with no project it asks for one instead of listing nothing", async () => {
    let asked = 0;
    const container = await render(
      list({ docs: [], hasProject: false, onChooseFolder: () => (asked += 1) }),
    );
    assert.match(container.textContent ?? "", /Choose a project folder/);
    await click(one(container, ".btn")!);
    assert.equal(asked, 1);
    // And the "new document" control is refused rather than silently doing
    // nothing: there is no folder to put one in.
    assert.equal((one(container, ".doclist-new") as HTMLButtonElement).disabled, true);
  });

  test("a failure is shown rather than an empty list", async () => {
    const container = await render(list({ docs: [], error: "Could not read docs/" }));
    assert.match(container.textContent ?? "", /Could not read docs\//);
  });

  test("the panel's closed state is inert", async () => {
    const container = await render(list({ open: false }));
    assert.equal(one(container, ".doclist")!.getAttribute("data-state"), "closed");
    assert.equal(one(container, ".doclist")!.getAttribute("aria-hidden"), "true");
    await wait(1);
  });

  test("a head reply with text and one without it render the same page and row", async () => {
    // The core stopped sending `text`: it was the document's plain text beside
    // its markup, a second copy of the same document on the typing path, and the
    // window derives what it needs instead (`textOf`). So these two heads must be
    // indistinguishable on screen -- including when the legacy string disagrees
    // with the html, which is the case that catches a reader someone adds later:
    // a page that trusted it would print a word count for text nobody wrote.
    const withoutText = docReply();
    const legacy = docReply({
      text: "Plan\nShip it.\nand a paragraph the html does not have",
    });

    const bare = await render(editor({ doc: withoutText }));
    const withText = await render(editor({ doc: legacy }));

    assert.equal(one(withText, ".doc-surface")!.innerHTML, one(bare, ".doc-surface")!.innerHTML);
    assert.equal(one(withText, ".doc-head")!.innerHTML, one(bare, ".doc-head")!.innerHTML);
    // The count is the html's, not the legacy string's: three words either way.
    assert.match(one(withText, ".doc-head-words")!.textContent ?? "", /3 words/);

    // The row is built from the head's own fields, none of which is `text`, so a
    // row derived from either reply is the same row.
    const summary = (reply: DocReply): DocSummary => ({
      path: reply.path,
      title: reply.title,
      chars: reply.chars,
      words: reply.words,
      updated_at: reply.updated_at,
    });
    const fromBare = await render(list({ docs: [summary(withoutText)] }));
    const fromLegacy = await render(list({ docs: [summary(legacy)] }));
    assert.equal(one(fromLegacy, ".docrow")!.innerHTML, one(fromBare, ".docrow")!.innerHTML);
    assert.match(one(fromLegacy, ".docrow-meta")!.textContent ?? "", /4 words/);
  });
});


