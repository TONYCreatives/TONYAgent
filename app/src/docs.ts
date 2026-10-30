/**
 * Documents, as the window sees them.
 *
 * A document is an HTML **fragment** stored as `docs/<slug>.html` in the project
 * folder -- the same file the agent's `doc_*` tools write, so the page in front
 * of you is the file on disk rather than a copy of it. This module owns the
 * window's half of that: the reply shapes, the sanitizer the editable surface
 * needs, and the small text helpers the list and the header show.
 *
 * **There are two sanitizers and that is not duplication.** The core sanitizes
 * what it stores (`tonyagent/docs/store.py`) because the file on disk is input
 * from outside the next time this app opens it -- another editor, a git
 * checkout, a paste saved by an older build. This one sanitizes what enters the
 * **DOM**, because the other way into a page is the clipboard: a paste never
 * passes through the core before it is on screen, so a page that trusted the
 * core's copy would put whatever a copied web page carried into the editable
 * surface. Two boundaries, two checks, and neither may assume the other ran.
 *
 * The allowed markup is deliberately short. This is a writing surface: headings,
 * paragraphs, lists, quotes, code, bold/italic/underline/strike and links are
 * what the toolbar can make, and a document that carried more would be a page
 * builder this app does not have controls for.
 */

/** The three heading levels, which is as deep as the toolbar goes. */
export const HEADING_TAGS = ["H1", "H2", "H3"] as const;

/** Top-level elements a document is made of. Mirrors `docs/store.py`. */
const BLOCK_TAGS: ReadonlySet<string> = new Set([
  "H1",
  "H2",
  "H3",
  "P",
  "UL",
  "OL",
  "LI",
  "BLOCKQUOTE",
  "PRE",
  "HR",
]);

/** What may appear inside a block. */
const INLINE_TAGS: ReadonlySet<string> = new Set([
  "STRONG",
  "EM",
  "U",
  "S",
  "CODE",
  "A",
  "BR",
]);

/**
 * Elements removed **with their content**.
 *
 * Unwrapping any of these would put script source, style text or a whole second
 * document into the prose; dropping the tag and keeping the children is the
 * right move for a `<div>` and the wrong one for a `<script>`.
 */
const DROP_WITH_CONTENT: ReadonlySet<string> = new Set([
  "SCRIPT",
  "STYLE",
  "IFRAME",
  "FRAME",
  "FRAMESET",
  "OBJECT",
  "EMBED",
  "APPLET",
  "TEMPLATE",
  "NOSCRIPT",
  "SVG",
  "MATH",
  "FORM",
  "INPUT",
  "BUTTON",
  "TEXTAREA",
  "SELECT",
  "OPTION",
  "LINK",
  "META",
  "BASE",
  "HEAD",
  "TITLE",
  "AUDIO",
  "VIDEO",
  "SOURCE",
  "CANVAS",
  "MAP",
  "AREA",
  "DIALOG",
  "SLOT",
]);

/**
 * Tags dropped **alone**, without their content and without entering drop mode.
 *
 * A void element never gets an end tag, so waiting for one would swallow the
 * rest of the document -- the truncation `docs/store.py` had. They are a subset
 * of `DROP_WITH_CONTENT` on purpose: `<script>` and `<form>` are dropped as a
 * span and are *not* a word boundary in the core either, and the two sanitizers
 * have to agree on that as much as on the tags themselves.
 */
const VOID_DROP_TAGS: ReadonlySet<string> = new Set([
  "AREA",
  "BASE",
  "EMBED",
  "FRAME",
  "INPUT",
  "LINK",
  "META",
  "SOURCE",
]);

/**
 * Tags that mean the same thing as an allowed one. See the Python twin.
 */
const ALIASES: Readonly<Record<string, string>> = {
  B: "strong",
  I: "em",
  STRIKE: "s",
  DEL: "s",
  INS: "u",
  KBD: "code",
  SAMP: "code",
  TT: "code",
  H4: "h3",
  H5: "h3",
  H6: "h3",
};

/**
 * Unknown tags whose edges are word boundaries.
 *
 * A pasted `<div>` carries no styling this app can show, but it does carry a
 * break; unwrapping it to nothing ran "Hi" and "there" together into "Hithere".
 * Inline unknowns (`span`, `font`, `small`) are unwrapped to nothing, for the
 * other half of the same reason.
 */
const UNWRAP_BLOCKS: ReadonlySet<string> = new Set([
  "DIV",
  "SECTION",
  "ARTICLE",
  "ASIDE",
  "HEADER",
  "FOOTER",
  "MAIN",
  "NAV",
  "FIGURE",
  "FIGCAPTION",
  "ADDRESS",
  "CENTER",
  "DETAILS",
  "SUMMARY",
  "TABLE",
  "THEAD",
  "TBODY",
  "TFOOT",
  "TR",
  "TD",
  "TH",
  "CAPTION",
  "DL",
  "DT",
  "DD",
  "FIELDSET",
  "LEGEND",
  "LABEL",
  "BODY",
]);

/** Link schemes a document may carry. No `data:`, no `javascript:`. */
const SAFE_SCHEMES: ReadonlySet<string> = new Set(["", "http", "https", "mailto"]);

/**
 * One document as `docs.read`, `docs.save` and `docs.undo` reply with it.
 *
 * **The head, not the history.** These replies carry the document and a pointer
 * to its newest revision; the ring itself is a separate read (`docs.history`).
 * It used to travel on every reply, which meant an autosave in a 25 KB document
 * cost a megabyte of JSON and a full ring at the cap cost 40 MiB per keystroke
 * burst of writing.
 *
 * **Two shapes, on purpose.** A core from before the split answers `revisions`
 * (every entry, with its `html`); one after it answers `history_count` and
 * `latest_revision` (the newest entry without its `html`). Both are accepted, so
 * this window works against either and no ordering is required between the two
 * halves of the change. Read "who wrote last" through `lastWriter` rather than
 * off either field, so the two spellings cannot be remembered differently in two
 * places.
 *
 * **`text` is gone, and was never needed here.** The reply used to carry the
 * document's plain text as well as its markup -- the same document twice on the
 * typing path, since the text is a function of the html. The window derives it
 * where it wants it (`textOf`), so the field is optional only for a core that
 * still sends it, and nothing in `app/` reads it. Do not add a reader: a window
 * that trusted this string would show one document while the surface showed
 * another.
 *
 * **`chars` is UTF-8 bytes**, not codepoints: it is the number the core's
 * `MAX_DOC_BYTES` ceiling is counted in, so it answers "how close is this page
 * to being refused". `words` is the core's own count (`text_of` + split), and it
 * is what the list row shows; the open page's header counts from the markup it
 * has on screen instead, because that is the copy being edited.
 */
export interface DocReply {
  path: string;
  title: string;
  html: string;
  /** Legacy: the core stopped sending it. Derive with `textOf(html)` instead. */
  text?: string;
  /** UTF-8 bytes, the unit `MAX_DOC_BYTES` is measured in. */
  chars: number;
  words: number;
  updated_at: number;
  /** The whole ring, on a core that still sends it. */
  revisions?: DocRevision[];
  /** How many superseded versions are retained. Absent on a core before the split. */
  history_count?: number;
  /** The newest superseded version, without its `html`. `null` when there is none. */
  latest_revision?: DocRevisionHead | null;
}

/** One superseded version. `html` is what "Undo" would bring back. */
export interface DocRevision {
  id: string;
  at: number;
  source: string;
  title: string;
  html: string;
}

/** A revision without its markup: who wrote, when, and what it was called. */
export type DocRevisionHead = Omit<DocRevision, "html">;

/** `docs.history`'s reply: the ring for one document, newest first. */
export interface DocHistoryReply {
  path: string;
  revisions: DocRevision[];
}

/**
 * Who made the last write to a document, in either reply shape.
 *
 * `latest_revision` when the core sends a head, otherwise the newest entry of
 * the ring it still sends, otherwise nothing. The notice bar reads this rather
 * than either field: the two cores agree about who wrote, and only about how
 * they say it.
 */
export function lastWriter(doc: DocReply | null): DocRevisionHead | null {
  if (!doc) return null;
  return doc.latest_revision ?? doc.revisions?.[0] ?? null;
}

/** One row of the document list. */
export interface DocSummary {
  path: string;
  title: string;
  /** UTF-8 bytes, as in `DocReply.chars` -- the unit the size cap counts. */
  chars: number;
  /** The core's own word count, which is what the row prints. */
  words: number;
  updated_at: number;
}

/**
 * Whether a link target may be written into a document.
 *
 * The check is on the *scheme*, not on the string "javascript": a browser strips
 * tabs and newlines before it parses a URL, so `jav&#9;ascript:` is the same
 * scheme and a substring test would let it through.
 */
export function isSafeHref(href: string): boolean {
  const target = href.trim();
  if (!target) return false;
  // eslint-disable-next-line no-control-regex
  const cleaned = target.replace(/[\u0000-\u0020]/g, "");
  const match = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(cleaned);
  if (!match) return true; // relative: no scheme to be wrong
  return SAFE_SCHEMES.has(match[1].toLowerCase());
}

/** A `<div>`-bearing container with no document of its own, for parsing. */
function scratch(): HTMLElement {
  return document.createElement("div");
}

/**
 * `fragment` as the markup a document may contain.
 *
 * The result is built as DOM nodes rather than as a string, so escaping is the
 * serializer's job and text that arrived as `&amp;` leaves as `&amp;` -- a
 * hand-written escaper is the classic way to produce `&amp;amp;`.
 */
export function sanitizeHtml(fragment: string): string {
  if (!fragment) return "";
  const source = scratch();
  source.innerHTML = fragment;
  const target = scratch();
  copyChildren(source, target, true);
  return target.innerHTML;
}

function copyChildren(source: Node, target: Node, root = false): void {
  source.childNodes.forEach((child) => copyNode(child, target, root));
}

/**
 * Whether the rebuild still needs a word boundary where a dropped element was.
 *
 * The core decides this by looking at the last character of its output buffer
 * (`_space`, `store.py:411-417`), and the buffer is not the same thing as the
 * visible text: an element that has been opened but not filled already ends in
 * `>`, which is not whitespace. So a dropped element at the *start* of a block is
 * a boundary too (`<p><input>a</p>` -> `'<p> a</p>'`), and one after a closing
 * tag is as well (`<p><em>a</em><input>b</p>` -> `'<p><em>a</em> b</p>'`). Both
 * are the core's answers, measured, and this follows them rather than tidying
 * the difference away -- a sanitizer that is *nearly* the core's is the drift the
 * shared fixture exists to catch.
 *
 * The top level is the one place the answer is not the buffer's, because the core
 * writes that space into stray text and `_normalise` then discards it: between
 * two blocks the core's own output has no space at all. So at the top level this
 * inserts one only where it would survive -- between two runs of text, which is
 * the only place a dropped element could have glued two words together.
 */
function boundaryNeeded(node: Node, target: Node, root: boolean): boolean {
  const last = target.lastChild;
  if (!last) {
    // Nothing written: no boundary to make at the top level. Inside an element
    // the opening tag is already in the buffer, so it counts as output.
    if (root) return false;
  } else if (last.nodeType === last.TEXT_NODE) {
    if (/[ \n\t]$/.test(last.nodeValue ?? "")) return false; // already separated
  }
  if (!root) return true; // an element ends with its closing `>`, never whitespace
  const next = node.nextSibling;
  return !!next && next.nodeType === next.TEXT_NODE && !/^[ \n\t]/.test(next.nodeValue ?? "");
}

function copyNode(node: Node, target: Node, root: boolean): void {
  if (node.nodeType === node.TEXT_NODE) {
    target.appendChild(document.createTextNode(node.nodeValue ?? ""));
    return;
  }
  if (node.nodeType !== node.ELEMENT_NODE) return; // comments, processing instructions
  const element = node as HTMLElement;
  const tag = element.tagName.toUpperCase();
  if (DROP_WITH_CONTENT.has(tag)) {
    /*
     * A dropped element is still a *boundary*.
     *
     * It sits between two runs of text that were separate words on the page that
     * was copied, so `<p>a<input>b</p>` is "a b" and not "ab". The core fixed
     * exactly this (`store.py:414-422`); without it a document pasted from a page
     * with a form control in the prose came back with two words glued together,
     * and the header's count and the paste's plain text were both wrong.
     *
     * Only the void tags: a `<script>` or a `<form>` is dropped as a span, and
     * the core does not treat one as a boundary either. Where the two would
     * disagree the fixture goes red, which is the point of having it.
     */
    if (VOID_DROP_TAGS.has(tag) && boundaryNeeded(node, target, root)) {
      target.appendChild(document.createTextNode(" "));
    }
    return;
  }

  // Uppercased because the alias table's *values* are lower-case tag names: a
  // comparison against the upper-case sets has to happen in one case, and this
  // is the one the sets are written in.
  const mapped = (ALIASES[tag] ?? tag).toUpperCase();
  if (BLOCK_TAGS.has(mapped) || INLINE_TAGS.has(mapped)) {
    const created = document.createElement(mapped.toLowerCase());
    if (mapped === "A") {
      const href = element.getAttribute("href") ?? "";
      if (isSafeHref(href)) created.setAttribute("href", href.trim());
      else created.setAttribute("data-broken-link", "1");
    }
    copyChildren(element, created);
    /*
     * An empty paragraph is dropped, and only an empty paragraph.
     *
     * It is what a paste leaves behind -- a `<p>` the browser opened and closed
     * around a block it hoisted out -- and it draws as a gap nobody typed. A
     * heading or a list left empty is a different thing: it is a structure the
     * user is about to type into, and this is not the layer that decides.
     *
     * The rule is written the same way in `docs/store.py`, so a document saved
     * by the window and one read back by the core agree about what an empty
     * paragraph is.
     */
    if (mapped === "P" && !(created.textContent ?? "").trim() && !created.querySelector("br,hr")) {
      return;
    }
    target.appendChild(created);
    return;
  }

  // Unknown but harmless: keep the text, lose the element.
  if (UNWRAP_BLOCKS.has(tag)) {
    const last = target.lastChild;
    if (last && !/\s$/.test(last.textContent ?? "")) {
      target.appendChild(document.createTextNode(" "));
    }
  }
  copyChildren(element, target);
}

/**
 * `fragment` with every top-level run of text in a paragraph, blocks joined by a
 * newline -- the shape the core's `sanitize` normalizes to.
 *
 * **No sanitizer runs here, on purpose.** This is the *form* comparison and the
 * fixture test's canonicalizer, so a fragment that has already been sanitized
 * must not be sanitized a second time on its way in: if both sides of a
 * comparison went through the allow-list, one wrong table would drop the same
 * element from each side and the divergence it should reveal would vanish.
 */
export function canonicalForm(fragment: string): string {
  const source = scratch();
  source.innerHTML = fragment;
  const pieces: string[] = [];
  let stray: string[] = [];

  /** A run of text at the top level is a paragraph, as the core stores one. */
  const flush = (): void => {
    const text = stray.join("").trim();
    stray = [];
    if (text) pieces.push(`<p>${escapeText(text)}</p>`);
  };

  source.childNodes.forEach((node) => {
    if (node.nodeType === node.TEXT_NODE) {
      stray.push(node.nodeValue ?? "");
      return;
    }
    if (node.nodeType !== node.ELEMENT_NODE) return; // comments are not a document
    flush();
    pieces.push((node as HTMLElement).outerHTML);
  });
  flush();
  return pieces.join("\n");
}

/**
 * `fragment` in the form the core would store it, for comparing two documents.
 *
 * **Why the echo guard cannot compare the strings it has.** The surface is
 * `contentEditable`, so what it emits is the browser's markup: `execCommand("bold")`
 * produces `<b>`, Enter produces a `<div>`, and neither is what the core writes.
 * The core aliases `<b>` to `<strong>` and normalizes every top-level run of text
 * into a `<p>`. So the guard's two sides -- what this component emitted and what
 * the save reply came back with -- are *the same document* in different
 * spellings, and comparing them raw made the guard miss, reassign the page mid
 * typing and throw the caret to the top.
 *
 * This is the comparison form, not a second sanitizer: it runs `sanitizeHtml`
 * first (so the allow-list is applied by the code that already owns it) and then
 * `canonicalForm`, which is the one normalization the browser needs and the core
 * does. Both sides go through it, so the *content* still has to match: a
 * document whose text, marks or blocks differ does not normalize to the same
 * string. An empty paragraph or a whitespace-only gap between blocks is not
 * content -- the core does not store either.
 */
export function normalizeMarkup(fragment: string): string {
  return canonicalForm(sanitizeHtml(fragment));
}

/** Text as the serializer writes it, so an entity is escaped exactly once. */
function escapeText(text: string): string {
  const holder = scratch();
  holder.appendChild(document.createTextNode(text));
  return holder.innerHTML;
}

/**
 * Tags that are a line of their own in a document's text.
 *
 * The same set the core breaks on (`_TextReader.BLOCK_BREAKS` in
 * `docs/store.py`), plus `<hr>`/`<br>`: it is what makes the window's word count
 * agree with the core's. `li` is the one that used to be missing -- the window
 * only broke on *top-level* blocks, so a list was joined by its inline content
 * and `<ul><li>alpha</li><li>beta</li></ul>` counted as one word, "alphabeta",
 * while the list rows beside it showed the core's two.
 */
const LINE_BREAKS: ReadonlySet<string> = new Set([
  "P",
  "H1",
  "H2",
  "H3",
  "LI",
  "BLOCKQUOTE",
  "PRE",
  "HR",
  "BR",
]);

/**
 * The readable text of a fragment, one line per block.
 *
 * Breaks are emitted *around* every line-breaking element rather than between
 * "blocks", because a list item is not a top-level element: `<li>` is inside
 * `<ul>`, and a walk that only looks at the top level never sees it. Empty lines
 * that fall out of the doubling (a `<li>` already begins a line after `</li>`)
 * are dropped, which is what the core does too.
 */
export function textOf(fragment: string): string {
  const container = scratch();
  container.innerHTML = fragment;
  const parts: string[] = [];

  const walk = (node: Node): void => {
    if (node.nodeType === node.TEXT_NODE) {
      parts.push(node.nodeValue ?? "");
      return;
    }
    if (node.nodeType !== node.ELEMENT_NODE) return; // comments carry no prose
    const breaks = LINE_BREAKS.has((node as HTMLElement).tagName.toUpperCase());
    if (breaks) parts.push("\n");
    node.childNodes.forEach(walk);
    if (breaks) parts.push("\n");
  };

  container.childNodes.forEach(walk);
  return parts
    .join("")
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .join("\n");
}

/** Word count, as the list and the header show it. */
export function wordCount(fragment: string): number {
  const text = textOf(fragment);
  return text ? text.split(/\s+/).filter(Boolean).length : 0;
}

/**
 * A document's title: its first heading.
 *
 * The heading *is* the title -- the same rule the core's `title_of` follows --
 * so the list row, the header and the file on disk cannot disagree about what a
 * page is called.
 */
export function titleOf(fragment: string): string {
  const container = scratch();
  container.innerHTML = fragment;
  for (const tag of HEADING_TAGS) {
    const heading = container.querySelector(tag.toLowerCase());
    if (heading) {
      const text = (heading.textContent ?? "").replace(/\s+/g, " ").trim();
      if (text) return text;
    }
  }
  return "";
}

/** The file name part of a document path, without its extension. */
export function docName(path: string): string {
  const base = path.split(/[\\/]/).pop() ?? path;
  return base.replace(/\.html?$/i, "").replace(/-/g, " ");
}

/**
 * The argument `formatBlock` wants for a block format.
 *
 * **Bracketed**, which is the form every engine accepts: Chromium takes both
 * `h2` and `<h2>`, and the WebKit engines want the angle brackets. The window
 * runs in WebView2 on Windows and WKWebView on macOS, so the one spelling that
 * works in both is the one to send -- there is nothing to gain from the shorter
 * form and a mode to lose.
 */
export function blockCommand(tag: "h1" | "h2" | "h3" | "p" | "blockquote" | "pre"): string {
  switch (tag) {
    case "h1":
      return "<h1>";
    case "h2":
      return "<h2>";
    case "h3":
      return "<h3>";
    case "blockquote":
      return "<blockquote>";
    case "pre":
      return "<pre>";
    default:
      return "<p>";
  }
}

/** The toolbar's inline style commands, as `execCommand` names them. */
export type InlineCommand = "bold" | "italic" | "underline" | "strikeThrough";

/**
 * Whether this engine implements `execCommand`.
 *
 * It is deprecated and it is still the only formatting API every WebView2 build
 * has. The check exists so the toolbar is inert rather than throwing in a test
 * environment (jsdom implements no editing commands at all), which is what makes
 * the *rest* of the editor testable.
 */
export function canFormat(): boolean {
  return typeof document !== "undefined" && typeof document.execCommand === "function";
}

/** Run one editing command, if the engine has it. Returns whether it ran. */
export function format(command: string, value?: string): boolean {
  if (!canFormat()) return false;
  try {
    return document.execCommand(command, false, value);
  } catch {
    return false;
  }
}

/**
 * Put sanitized markup into the surface at the caret.
 *
 * Paste goes through `sanitizeHtml` first and the *sanitized* string is inserted,
 * so a copied web page contributes its words and its bold and nothing else.
 *
 * Two fallbacks, in order: `insertHTML` where the engine has it, then a plain
 * `Range` insert of the text. The second is not decoration -- it is what lets a
 * paste work in a page with no `execCommand` at all (a browser preview, the
 * test environment), and dropping the user's text because a deprecated API is
 * missing would be a worse answer than losing its formatting.
 */
export function insertHtml(html: string): void {
  const cleaned = sanitizeHtml(html);
  if (!cleaned) return;
  if (format("insertHTML", cleaned)) return;
  if (format("insertText", textOf(cleaned))) return;

  const active = typeof window !== "undefined" ? window.getSelection() : null;
  if (!active || active.rangeCount === 0) return;
  const range = active.getRangeAt(0);
  range.deleteContents();
  const node = document.createTextNode(textOf(cleaned));
  range.insertNode(node);
  range.setStartAfter(node);
  range.collapse(true);
  active.removeAllRanges();
  active.addRange(range);
}

/** Relative time, as the list shows it: "just now", "4m", "2h", "3d". */
export function relativeTime(seconds: number, now: number = Date.now() / 1000): string {
  const delta = Math.max(0, now - seconds);
  if (delta < 60) return "just now";
  if (delta < 3600) return `${Math.floor(delta / 60)}m`;
  if (delta < 86400) return `${Math.floor(delta / 3600)}h`;
  if (delta < 86400 * 30) return `${Math.floor(delta / 86400)}d`;
  return new Date(seconds * 1000).toLocaleDateString();
}
