/**
 * The document surface: the page, its toolbar, and the one thing that makes this
 * workspace worth having -- the assistant editing it while you watch.
 *
 * **The editable element is uncontrolled on purpose.** A `contentEditable` whose
 * `innerHTML` React rewrote on every keystroke loses the caret, the selection and
 * the browser's own undo stack: it would turn typing into a re-render. So the
 * page is written once when a document opens, and afterwards the DOM is the
 * source of truth until the core says the file changed (the assistant's edit, or
 * an undo) -- see `useEffect` below, which is careful to ignore the echo of the
 * edit this component just reported.
 *
 * **Formatting is `execCommand`.** It is deprecated, it is the only editing API
 * every WebView2 build has, and the alternative is a document model with its own
 * selection handling -- a project of its own, for a toolbar of eleven buttons.
 * `canFormat` in `docs.ts` is the guard that makes the surrounding editor
 * testable in jsdom, where no editing commands exist at all.
 *
 * **The assistant's edits are the reason for the notice bar.** An agent write
 * replaces the file, so the content on screen changes under the reader; saying so
 * once, with the undo beside it, is the difference between a live document and a
 * page that edited itself.
 */

import { useCallback, useEffect, useRef, useState } from "react";

import {
  blockCommand,
  canFormat,
  docName,
  format,
  insertHtml,
  isSafeHref,
  lastWriter,
  normalizeMarkup,
  wordCount,
  type DocReply,
} from "./docs.js";

interface Props {
  doc: DocReply | null;
  loading: boolean;
  /** Why the document could not be opened, when it could not. */
  error: string;
  /** A save is in flight. */
  saving: boolean;
  /** There are keystrokes the core has not been told about yet. */
  dirty: boolean;
  hasProject: boolean;
  /** Called on every change, with the sanitized markup. The app autosaves it. */
  onEdit: (html: string) => void;
  /** Ctrl+S, or leaving the page. The app flushes whatever is pending. */
  onSave: () => void;
  /** Put back the version the last write replaced. */
  onUndo: () => void;
  onChooseFolder: () => void;
}

/** The block formats the toolbar offers, in the order a writer reaches for them. */
const BLOCKS: { tag: "p" | "h1" | "h2" | "h3" | "blockquote" | "pre"; label: string; hint: string }[] = [
  { tag: "p", label: "Text", hint: "Body text" },
  { tag: "h1", label: "H1", hint: "Title heading" },
  { tag: "h2", label: "H2", hint: "Section heading" },
  { tag: "h3", label: "H3", hint: "Subsection heading" },
  { tag: "blockquote", label: "Quote", hint: "Block quote" },
  { tag: "pre", label: "Code", hint: "Code block" },
];

/**
 * The inline marks. `label` is drawn, `command` is what the engine is told.
 *
 * **Words rather than `B I U S`.** The letters are the convention in every
 * editor, and this one had them for an afternoon: an italic capital "I" in
 * Inter at 13px is a single slanted stroke with a dot too small to survive
 * antialiasing, so the row read `B / U S` -- the italic mark looked like a
 * divider between the other three. Measuring and re-setting the letterform was
 * one option; the other is the toolbars beside it, which are words ("Quote",
 * "Bullets", "Numbers"). A toolbar that is half words and half letters has to
 * make each letter unmistakable to earn it, and this one cannot.
 */
const INLINE: { command: "bold" | "italic" | "underline" | "strikeThrough"; label: string; hint: string }[] = [
  { command: "bold", label: "Bold", hint: "Bold" },
  { command: "italic", label: "Italic", hint: "Italic" },
  { command: "underline", label: "Underline", hint: "Underline" },
  { command: "strikeThrough", label: "Strike", hint: "Strikethrough" },
];

export function DocEditor({
  doc,
  loading,
  error,
  saving,
  dirty,
  hasProject,
  onEdit,
  onSave,
  onUndo,
  onChooseFolder,
}: Props) {
  const surface = useRef<HTMLDivElement | null>(null);
  /**
   * The last markup this component reported, and for which page.
   *
   * The echo guard, and it is two fields rather than one because both questions
   * matter. When the app saves what was typed, the reply comes back as new
   * `doc.html`; writing that into the surface would move the caret to the end of
   * the page on every autosave. And a *different* page whose markup happens to
   * match the last one -- an empty document after a save that emptied one -- must
   * still replace what is on screen.
   *
   * `html` is what the browser emitted, kept raw. The comparison is on
   * `normalizeMarkup` of both sides (see `docs.ts`), because the two strings are
   * never equal for ordinary editing: bold arrives as `<b>` and the core answers
   * `<strong>`, Enter arrives as a `<div>` and the core answers a `<p>`.
   */
  const emitted = useRef<{ path: string; html: string }>({ path: "", html: "" });
  /** The range to restore after a control in the toolbar takes the focus. */
  const selection = useRef<Range | null>(null);
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkValue, setLinkValue] = useState("");
  const [linkProblem, setLinkProblem] = useState("");

  const docPath = doc?.path ?? "";

  // One document, written into the surface once. The dependency is the *path*
  // rather than the markup: a new path is a new page and must replace what is
  // there, while a new markup for the same path is the echo described above.
  //
  // The comparison is on normalized markup rather than on the raw strings --
  // see `normalizeMarkup` in `docs.ts` for why the raw ones never match after
  // Enter or bold. It is done here, on the prop change, rather than on every
  // keystroke: `emit` still reports what the browser produced, and this runs
  // once per reply.
  useEffect(() => {
    const element = surface.current;
    if (!element) return;
    if (!doc) {
      element.innerHTML = "";
      emitted.current = { path: "", html: "" };
      return;
    }
    if (
      doc.path === emitted.current.path &&
      normalizeMarkup(doc.html) === normalizeMarkup(emitted.current.html)
    ) {
      // The same document in the spelling the browser emitted: leave the DOM
      // alone. Rewriting it is what moved the caret and killed the undo stack.
      emitted.current = { path: doc.path, html: emitted.current.html };
      return;
    }
    element.innerHTML = doc.html;
    emitted.current = { path: doc.path, html: doc.html };
  }, [docPath, doc]);

  /**
   * The assistant's write, arriving while the page is open.
   *
   * The reply's newest revision says who made the last change, so the bar under
   * the toolbar can name them. It is not derived from the event stream: a
   * reload (or a second window) has no events to read, and the file's own
   * history is the durable answer.
   *
   * `lastWriter` reads it from either reply shape -- `latest_revision` on a core
   * that sends the head, `revisions[0]` on one that still sends the ring -- so
   * this component does not care which core it is talking to, and neither does
   * the Undo beside it: that asks the app, which sends `docs.undo` with no id.
   */
  const latest = lastWriter(doc);
  const agentWrote = latest?.source === "agent" || latest?.source === "restore";

  const emit = useCallback(() => {
    const element = surface.current;
    if (!element) return;
    const html = element.innerHTML;
    emitted.current = { path: emitted.current.path, html };
    onEdit(html);
  }, [onEdit]);

  const rememberSelection = useCallback(() => {
    const element = surface.current;
    const active = window.getSelection();
    if (!element || !active || active.rangeCount === 0) return;
    const range = active.getRangeAt(0);
    if (element.contains(range.commonAncestorContainer)) selection.current = range.cloneRange();
  }, []);

  const restoreSelection = useCallback(() => {
    const range = selection.current;
    if (!range) return;
    const active = window.getSelection();
    if (!active) return;
    active.removeAllRanges();
    active.addRange(range);
  }, []);

  /** Run one editing command against the surface, then report the result. */
  const run = useCallback(
    (command: string, value?: string) => {
      const element = surface.current;
      if (!element) return;
      element.focus();
      restoreSelection();
      format(command, value);
      rememberSelection();
      emit();
    },
    [emit, rememberSelection, restoreSelection],
  );

  const addLink = useCallback(() => {
    const target = linkValue.trim();
    if (!target) {
      setLinkProblem("A link needs an address.");
      return;
    }
    if (!isSafeHref(target) || /^\s*$/.test(target)) {
      setLinkProblem("That address is not a web, mail or relative link.");
      return;
    }
    setLinkProblem("");
    setLinkOpen(false);
    setLinkValue("");
    run("createLink", target);
  }, [linkValue, run]);

  if (!hasProject) {
    return (
      <div className="doc-empty">
        <p>Choose a project folder to keep documents in it.</p>
        <button type="button" className="btn" onClick={onChooseFolder}>
          Choose folder...
        </button>
      </div>
    );
  }

  if (error) {
    return (
      <div className="doc-empty">
        <p className="doc-empty-error">{error}</p>
      </div>
    );
  }

  if (!doc) {
    return (
      <div className="doc-empty">
        <p>{loading ? "Opening the document..." : "Pick a document on the left, or start a new one."}</p>
      </div>
    );
  }

  const words = wordCount(doc.html);
  const state = dirty ? "dirty" : saving ? "saving" : "saved";

  return (
    <div className="doc" data-state={state}>
      <div className="doc-head">
        <div className="doc-head-name">
          <span className="doc-head-title">{doc.title || docName(doc.path)}</span>
          <span className="doc-head-path" title={doc.path}>
            {doc.path}
          </span>
        </div>
        <div className="doc-head-meta">
          <span className="doc-head-words">
            {words} {words === 1 ? "word" : "words"}
          </span>
          <span className="doc-head-state" aria-live="polite">
            {dirty ? "Unsaved" : saving ? "Saving..." : "Saved"}
          </span>
        </div>
      </div>

      <div className="doc-toolbar" role="toolbar" aria-label="Formatting">
        {/*
          Every control prevents the default on `mousedown`: pressing a button
          moves the focus and collapses the selection, so a toolbar that did not
          would apply its command to nothing. `rememberSelection` is the belt
          beside those braces, for the link field, which really does take focus.
        */}
        <div className="doc-toolbar-group" role="group" aria-label="Style">
          {BLOCKS.map((block) => (
            <button
              key={block.tag}
              type="button"
              className="doc-tool"
              data-block={block.tag}
              title={block.hint}
              onMouseDown={(event) => {
                event.preventDefault();
                rememberSelection();
              }}
              onClick={() => run("formatBlock", blockCommand(block.tag))}
            >
              {block.label}
            </button>
          ))}
        </div>

        <div className="doc-toolbar-group" role="group" aria-label="Emphasis">
          {INLINE.map((mark) => (
            <button
              key={mark.command}
              type="button"
              className={`doc-tool doc-tool-mark is-${mark.command.toLowerCase()}`}
              data-command={mark.command}
              title={mark.hint}
              onMouseDown={(event) => {
                event.preventDefault();
                rememberSelection();
              }}
              onClick={() => run(mark.command)}
            >
              {mark.label}
            </button>
          ))}
        </div>

        <div className="doc-toolbar-group" role="group" aria-label="Lists">
          <button
            type="button"
            className="doc-tool"
            data-command="insertUnorderedList"
            title="Bulleted list"
            onMouseDown={(event) => {
              event.preventDefault();
              rememberSelection();
            }}
            onClick={() => run("insertUnorderedList")}
          >
            Bullets
          </button>
          <button
            type="button"
            className="doc-tool"
            data-command="insertOrderedList"
            title="Numbered list"
            onMouseDown={(event) => {
              event.preventDefault();
              rememberSelection();
            }}
            onClick={() => run("insertOrderedList")}
          >
            Numbers
          </button>
        </div>

        <div className="doc-toolbar-group" role="group" aria-label="Insert">
          <button
            type="button"
            className={`doc-tool${linkOpen ? " is-active" : ""}`}
            data-command="link"
            title="Link"
            aria-expanded={linkOpen}
            onMouseDown={(event) => {
              event.preventDefault();
              rememberSelection();
            }}
            onClick={() => {
              setLinkProblem("");
              setLinkOpen((open) => !open);
            }}
          >
            Link
          </button>
          <button
            type="button"
            className="doc-tool"
            data-command="clear"
            title="Clear formatting"
            onMouseDown={(event) => {
              event.preventDefault();
              rememberSelection();
            }}
            onClick={() => {
              run("removeFormat");
              run("formatBlock", "p");
            }}
          >
            Clear
          </button>
        </div>

        <span className="doc-toolbar-spacer" aria-hidden="true" />
      </div>

      {linkOpen && (
        <div className="doc-linkbar">
          <input
            className="doc-linkinput"
            value={linkValue}
            placeholder="https://example.com"
            aria-label="Link address"
            onChange={(event) => setLinkValue(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                addLink();
              }
              if (event.key === "Escape") {
                event.preventDefault();
                setLinkOpen(false);
                setLinkProblem("");
              }
            }}
          />
          <button type="button" className="btn" onClick={addLink}>
            Add
          </button>
          <button
            type="button"
            className="btn btn-quiet"
            onClick={() => {
              run("unlink");
              setLinkOpen(false);
            }}
          >
            Remove
          </button>
          {linkProblem && <span className="doc-linkbar-problem">{linkProblem}</span>}
        </div>
      )}

      {agentWrote && (
        <div className="doc-notice" role="status">
          <span className="doc-notice-text">
            {latest?.source === "restore"
              ? "An earlier version of this document was put back."
              : "The assistant edited this document."}
          </span>
          <button type="button" className="doc-notice-undo" onClick={onUndo}>
            Undo
          </button>
        </div>
      )}

      <div className="doc-scroll">
        <div
          ref={surface}
          className="doc-surface"
          contentEditable
          suppressContentEditableWarning
          role="textbox"
          aria-multiline="true"
          aria-label="Document body"
          spellCheck
          data-placeholder="Start writing..."
          onInput={emit}
          onBlur={onSave}
          onKeyUp={rememberSelection}
          onMouseUp={rememberSelection}
          onKeyDown={(event) => {
            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "s") {
              event.preventDefault();
              emit();
              onSave();
            }
          }}
          onPaste={(event) => {
            /*
             * Paste is sanitized here rather than on save, because the DOM is
             * where the risk is: whatever a copied page carried would be *on
             * screen* before the core ever saw it. The core sanitizes again on
             * the way to disk -- see `docs/store.py` -- and the two are
             * deliberately separate checks of separate boundaries.
             */
            const data = event.clipboardData;
            if (!data) return;
            const html = data.getData("text/html");
            const text = data.getData("text/plain");
            event.preventDefault();
            if (html) {
              insertHtml(html);
            } else if (text) {
              format("insertText", text);
            }
            emit();
          }}
        />
        {!canFormat() && (
          <p className="doc-hint">
            Formatting controls need the desktop window; this page is open without one.
          </p>
        )}
      </div>
    </div>
  );
}
