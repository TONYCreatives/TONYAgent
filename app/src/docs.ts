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

/** Tags that mean the same thing as an allowed one. See the Python twin. */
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

/** One document as `docs.read` and `docs.save` reply with it. */
export interface DocReply {
  path: string;
  title: string;
  html: string;
  text: string;
  chars: number;
  words: number;
  updated_at: number;
  revisions: DocRevision[];
}

/** One superseded version. `html` is what "Undo" would bring back. */
export interface DocRevision {
  id: string;
  at: number;
  source: string;
  title: string;
  html: string;
}

/** One row of the document list. */
export interface DocSummary {
  path: string;
  title: string;
  chars: number;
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
  copyChildren(source, target);
  return target.innerHTML;
}

function copyChildren(source: Node, target: Node): void {
  source.childNodes.forEach((child) => copyNode(child, target));
}

function copyNode(node: Node, target: Node): void {
  if (node.nodeType === node.TEXT_NODE) {
    target.appendChild(document.createTextNode(node.nodeValue ?? ""));
    return;
  }
  if (node.nodeType !== node.ELEMENT_NODE) return; // comments, processing instructions
  const element = node as HTMLElement;
  const tag = element.tagName.toUpperCase();
  if (DROP_WITH_CONTENT.has(tag)) return;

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
 * applies the one normalization the browser needs and the core does -- a
 * top-level run of text becomes a paragraph, and empty paragraphs and
 * whitespace-only gaps between blocks are dropped. Both sides go through it, so
 * the *content* still has to match: a document whose text, marks or blocks
 * differ does not normalize to the same string.
 */
export function normalizeMarkup(fragment: string): string {
  const source = scratch();
  source.innerHTML = sanitizeHtml(fragment);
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
    if (node.nodeType !== node.ELEMENT_NODE) return; // comments never survive the sanitizer
    flush();
    pieces.push((node as HTMLElement).outerHTML);
  });
  flush();
  return pieces.join("\n");
}

/** Text as the serializer writes it, so an entity is escaped exactly once. */
function escapeText(text: string): string {
  const holder = scratch();
  holder.appendChild(document.createTextNode(text));
  return holder.innerHTML;
}

/** The readable text of a fragment, one line per block. */
export function textOf(fragment: string): string {
  const container = scratch();
  container.innerHTML = fragment;
  const lines: string[] = [];

  /** Everything inside one block, joined: a paragraph is one line, not four. */
  const inline = (node: Node, acc: string[]): void => {
    if (node.nodeType === node.TEXT_NODE) {
      acc.push(node.nodeValue ?? "");
      return;
    }
    if (node.nodeType !== node.ELEMENT_NODE) return;
    const element = node as HTMLElement;
    if (element.tagName === "BR") {
      acc.push("\n");
      return;
    }
    node.childNodes.forEach((child) => inline(child, acc));
  };

  const visit = (node: Node): void => {
    if (node.nodeType === node.TEXT_NODE) {
      const text = (node.nodeValue ?? "").replace(/\s+/g, " ").trim();
      if (text) lines.push(text);
      return;
    }
    if (node.nodeType !== node.ELEMENT_NODE) return;
    const element = node as HTMLElement;
    const tag = element.tagName.toUpperCase();
    if (tag === "BR") return;
    if (BLOCK_TAGS.has(tag)) {
      const acc: string[] = [];
      inline(element, acc);
      for (const line of acc.join("").split("\n")) {
        const text = line.replace(/\s+/g, " ").trim();
        if (text) lines.push(text);
      }
      return;
    }
    const text = (element.textContent ?? "").replace(/\s+/g, " ").trim();
    if (text) lines.push(text);
  };

  container.childNodes.forEach(visit);
  return lines.join("\n");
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
