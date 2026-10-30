"""Documents: what one is, where it lives, and what may be written into it.

A document is an HTML **fragment** -- the body of a page, with no ``<html>``
around it -- stored as one file per document under ``docs/`` in the project
folder. That choice is the reason the agent can work on documents at all: the
file tools it already has, `grep`, git and the user's own editor can all reach
``docs/plan.html``, so a document is a file the project can see rather than a
second kind of object with its own storage.

**The fragment is sanitized on the way in and on the way out.** Both the agent
and the window write HTML, and neither is trusted: the model composes strings,
and the window forwards whatever a paste put in the editable surface. So
everything written to disk passes `sanitize`, and everything read from disk
passes it again -- a file edited in another program between two saves is input
from outside. The renderer sanitizes a third time before inserting into the DOM,
for the reason stated in `docs.ts`: the two boundaries are different (disk and
DOM) and neither side can assume the other did it.

**Blocks are the vocabulary.** The tools address a document as an ordered list
of top-level blocks -- a heading, a paragraph, a list, a quote, a code block --
rather than as one string, because asking a model to reproduce an exact 4KB HTML
document to change one sentence is a request it fails at quietly. `doc_read`
numbers the blocks; `doc_insert_block` and `doc_replace_block` take that index.
The numbering is the *only* handle, so it is recomputed on every read and never
stored.

**A write is undoable, in this process.** Every write records the content it
replaced in a bounded, per-document ring, and `restore_revision` puts one back.
The ring is in memory rather than on disk on purpose: it exists so a user who
just watched the agent rewrite a paragraph can get it back without a git
checkout, and persisting it would put a second copy of every document in the
project for a feature whose useful life is the next few minutes. The window says
"this session" for the same reason.

**Bounded by bytes, not only by count.** Forty versions is a bound on how far
back you can walk, not on how much memory a session can retain: forty copies of
a one-megabyte document is forty megabytes for a single file, and a project with
several such documents would hold gigabytes while nobody was looking. So the ring
carries two byte budgets as well. `HISTORY_BYTES_PER_DOC` is 8 MiB (eight
full-size versions, or many hundreds of ordinary ones) so one document cannot
monopolise the process; `HISTORY_BYTES_TOTAL` is 64 MiB across every document
open in the session, which is the figure that makes "a long session cannot retain
gigabytes" true rather than hoped for. Both evict oldest-first, and the evicted
version is the one a user is least likely to want.
"""

from __future__ import annotations

import html as _html
import os
import re
import tempfile
import time
from collections import deque
from dataclasses import dataclass, field
from html.parser import HTMLParser
from pathlib import Path
from typing import Iterable

#: The folder inside the project. Not configurable: a document that landed
#: somewhere else would be a file the Docs workspace does not list, and the one
#: thing a user must be able to trust is that the page they are looking at is the
#: page on disk.
DOCS_DIR = "docs"

#: The same ceiling the viewer uses for a source file, for the same reason: the
#: window moves whole documents across a pipe, and a 20 MB document would be a
#: request no provider accepts.
MAX_DOC_BYTES = 1_048_576

#: How many superseded versions are kept per document. Enough to walk back a
#: turn's worth of edits; small enough that a long session cannot grow without
#: bound by *count*. The byte budgets below are what bound it by size -- see the
#: module docstring.
HISTORY_DEPTH = 40

#: Total superseded bytes retained for one document: eight full-size versions.
#: A document at the 1 MB ceiling keeps eight steps back, an ordinary 20 KB
#: document keeps all forty.
HISTORY_BYTES_PER_DOC = 8 * 1_048_576

#: Total superseded bytes retained across every document in the process. The
#: ring is in memory, so this is the number that decides whether a long session
#: is a few megabytes or a few gigabytes.
HISTORY_BYTES_TOTAL = 64 * 1_048_576

EXTENSION = ".html"

#: Top-level elements a document is made of. The editor's toolbar produces
#: exactly these, and `split_blocks` treats everything else as inline content
#: belonging to the block around it.
BLOCK_TAGS: frozenset[str] = frozenset(
    {"h1", "h2", "h3", "p", "ul", "ol", "li", "blockquote", "pre", "hr"}
)

#: What may appear inside a block. Deliberately short: this is a writing surface,
#: not a page builder, and every tag here is one the toolbar can make or the
#: sanitizer can keep without a styling decision.
INLINE_TAGS: frozenset[str] = frozenset({"strong", "em", "u", "s", "code", "a", "br"})

VOID_TAGS: frozenset[str] = frozenset({"br", "hr"})

#: Elements removed **with their content**. Every one of these either executes,
#: loads, or carries a document of its own; unwrapping any of them would put
#: script text or a whole second page into the prose.
DROP_WITH_CONTENT: frozenset[str] = frozenset(
    {
        "script",
        "style",
        "iframe",
        "frame",
        "frameset",
        "object",
        "embed",
        "applet",
        "template",
        "noscript",
        "svg",
        "math",
        "form",
        "input",
        "button",
        "textarea",
        "select",
        "option",
        "link",
        "meta",
        "base",
        "head",
        "title",
        "audio",
        "video",
        "source",
        "canvas",
        "map",
        "area",
        "dialog",
        "slot",
        "portal",
    }
)

#: The members of `DROP_WITH_CONTENT` that HTML defines as **void** -- one tag,
#: no end tag, no children. They are dropped *alone*, and this set is the
#: difference between that and deleting the rest of the document: drop mode is a
#: nesting counter that comes down when the matching end tag arrives, and a void
#: element never sends one, so a `<input>` mid-page used to leave the counter at
#: 1 and discard everything behind it.
#:
#: `frame` is void in the HTML the sanitizer is written against even though the
#: element is obsolete; `iframe`, `form`, `object` and the rest of the set are
#: containers and keep their children's fate.
VOID_DROP_TAGS: frozenset[str] = frozenset(
    {"area", "base", "embed", "frame", "input", "link", "meta", "source"}
)

#: Tags that mean the same thing as an allowed one. Rewritten rather than
#: unwrapped: `<b>bold</b>` losing its weight would be a silent loss of meaning,
#: and a pasted document is full of them.
ALIASES: dict[str, str] = {
    "b": "strong",
    "i": "em",
    "strike": "s",
    "del": "s",
    "ins": "u",
    "kbd": "code",
    "samp": "code",
    "tt": "code",
    "h4": "h3",
    "h5": "h3",
    "h6": "h3",
}

#: Unknown tags whose *edges* are word boundaries. A `<div>` carries no styling
#: anywhere in this system, but it does carry a break: unwrapping it to nothing
#: ran "Hi" and "Div text" together into "HiDiv text", which is a typo nobody
#: typed. Inline unknowns (`span`, `font`, `small`) are unwrapped to nothing, on
#: the other side of the same argument -- a space between two halves of one word
#: is just as wrong.
UNWRAP_BLOCKS: frozenset[str] = frozenset(
    {
        "div",
        "section",
        "article",
        "aside",
        "header",
        "footer",
        "main",
        "nav",
        "figure",
        "figcaption",
        "address",
        "center",
        "details",
        "summary",
        "table",
        "thead",
        "tbody",
        "tfoot",
        "tr",
        "td",
        "th",
        "caption",
        "dl",
        "dt",
        "dd",
        "fieldset",
        "legend",
        "label",
        "body",
    }
)

#: Tags that close an open element of the same kind, the way a browser's parser
#: does. `html.parser` is not a tree builder, so without this a model's
#: `<li>a<li>b` came out as `<li>a<li>b</li></li>` -- nested items, which draw as
#: two markers and one sub-list rather than as two items. The lists are small
#: because documents are small: there is no table or form model here to inherit.
IMPLIED_CLOSE: dict[str, tuple[str, ...]] = {
    "li": ("li",),
    "p": ("p",),
    "h1": ("h1", "h2", "h3", "p"),
    "h2": ("h1", "h2", "h3", "p"),
    "h3": ("h1", "h2", "h3", "p"),
    "ul": ("p", "li"),
    "ol": ("p", "li"),
    "blockquote": ("p",),
    "pre": ("p",),
    "hr": ("p",),
}

_SCHEME = re.compile(r"^([a-zA-Z][a-zA-Z0-9+.\-]*):")

#: Link schemes a document may carry. There is no `data:` and no `javascript:`,
#: and the check is on the scheme rather than on the string "javascript" --
#: `jav&#x09;ascript:` is the same scheme to a browser, which is why the value
#: is stripped of control characters before it is looked at.
SAFE_SCHEMES: frozenset[str] = frozenset({"", "http", "https", "mailto"})

#: Anything that is not a letter, a digit or an underscore becomes a dash. Unicode
#: letters are kept deliberately: a document titled in Korean or Greek should get
#: a file name that is the title rather than `untitled-7`.
_SLUG_STRIP = re.compile(r"[^\w]+", re.UNICODE)
_WHITESPACE = re.compile(r"\s+")


class DocError(Exception):
    """A document could not be read or written, with a sentence for the user."""


@dataclass
class DocBlock:
    """One top-level element, as the tools address it."""

    index: int
    tag: str
    html: str

    @property
    def text(self) -> str:
        """The block's text, which is what a reader (and the model) reads."""
        return text_of(self.html)

    def to_dict(self) -> dict:
        return {"index": self.index, "tag": self.tag, "html": self.html, "text": self.text}


@dataclass
class Revision:
    """A version a write replaced.

    The content stored is the content that was there *before* the write, so
    undoing is "write this back" rather than "apply the inverse of a diff" --
    there is no diff to get wrong.
    """

    id: str
    at: float
    source: str
    title: str
    html: str
    #: Where this revision sits in the write order of the whole process. The
    #: ring evicts by this, not by `at`: two writes can share a float timestamp,
    #: and "the oldest revision anywhere" has to be one answer.
    seq: int = 0
    #: The html's size in UTF-8 bytes, kept so the byte budgets do not re-encode
    #: a megabyte on every write.
    size: int = 0

    def to_dict(self) -> dict:
        return {
            "id": self.id,
            "at": self.at,
            "source": self.source,
            "title": self.title,
            # The window shows a preview of what "Undo" would bring back, so the
            # html travels with the revision. Bounded by what it already was:
            # this is a superseded version of one document.
            "html": self.html,
        }


@dataclass
class DocSummary:
    """One row of the document list."""

    path: str
    title: str
    #: UTF-8 bytes of the sanitized fragment, the same unit `MAX_DOC_BYTES`
    #: refuses in -- see `Doc.to_dict`, which reports the same figure.
    chars: int
    words: int
    updated_at: float

    def to_dict(self) -> dict:
        return {
            "path": self.path,
            "title": self.title,
            "chars": self.chars,
            "words": self.words,
            "updated_at": self.updated_at,
        }


@dataclass
class Doc:
    """One document as the window and the tools see it."""

    path: str
    title: str
    html: str
    updated_at: float
    revisions: list[Revision] = field(default_factory=list)

    @property
    def text(self) -> str:
        return text_of(self.html)

    def blocks(self) -> list[DocBlock]:
        return split_blocks(self.html)

    def to_dict(self) -> dict:
        """The document's **head**: the page, its counts, and who wrote last.

        Two things used to travel here and no longer do, both because a reply on
        the typing path should be a function of the page and nothing else:

        **The revisions.** Every superseded version with its full html rode on
        every read *and every save*; a 25 KB document with a full ring answered
        each autosave with about 43 times the document. The ring lives behind
        `docs.history`, and what a page needs while it is being typed is two
        facts: how many versions are retained, and who wrote the last one.

        **The text.** `text` was `text_of(html)` -- the readable projection of a
        string the reply already carries, so it doubled the payload to say the
        same words twice. The window derives its own (`textOf` in `docs.ts`,
        which it needs for the header's word count anyway), so a second copy over
        the pipe bought nothing. `words` stays: it is the count the *core* takes
        from the same projection, and the list rows read it.
        """
        latest = self.revisions[0] if self.revisions else None
        return {
            "path": self.path,
            "title": self.title,
            "html": self.html,
            # UTF-8 bytes, not codepoints: this is the unit `MAX_DOC_BYTES`
            # refuses in, so the number a reader sees is the number the limit is
            # expressed in. A document of `é` and emoji reports twice the
            # codepoint count and can be refused while "chars" still looked safe.
            "chars": len(self.html.encode("utf-8")),
            "words": len(self.text.split()),
            "updated_at": self.updated_at,
            # `history_count` is **retention**, not a lifetime tally: the number of
            # superseded versions the ring still holds for this document, capped
            # by HISTORY_DEPTH (40) and by the byte budgets. Forty-two writes
            # report 40, because 40 is the number of versions the window can
            # actually act on -- a lifetime counter would only tell a reader that
            # edits they can no longer undo once existed, which is the opposite of
            # useful. It equals `len(revisions_for(path))` by construction.
            "history_count": len(self.revisions),
            # No html: the window reads the newest revision's `source` to say who
            # last wrote the page ("the assistant edited this document"), and a
            # preview is a thing the history call can carry when it is asked for.
            "latest_revision": None
            if latest is None
            else {
                "id": latest.id,
                "at": latest.at,
                "source": latest.source,
                "title": latest.title,
            },
        }


# --- sanitizer ---------------------------------------------------------------


def _safe_href(value: str) -> bool:
    """Whether a link target may be written into a document."""
    target = value.strip()
    if not target:
        return False
    # Control characters are what a scheme obfuscation is made of; a browser
    # strips them before parsing, so this must too.
    cleaned = "".join(ch for ch in target if ord(ch) > 0x20)
    match = _SCHEME.match(cleaned)
    if match is None:
        return True  # a relative target: no scheme to be wrong
    return match.group(1).lower() in SAFE_SCHEMES


class _Sanitizer(HTMLParser):
    """Rebuilds a fragment out of the tags and text that are allowed.

    It *rebuilds* rather than filters: what comes out is markup this module
    wrote, so there is no way for an attribute, a comment or a nesting the
    allow-lists do not name to survive by being copied through.
    """

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.out: list[str] = []
        self._open: list[str] = []
        self._drop_depth = 0
        self._drop_tag = ""

    # -- parser callbacks

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        lowered = tag.lower()
        if self._drop_depth:
            if lowered == self._drop_tag:
                self._drop_depth += 1
            return
        if lowered in DROP_WITH_CONTENT:
            # A void element is dropped on its own. Entering drop mode for it
            # would wait for an end tag that HTML never sends, and everything
            # after the element would go with it -- see `VOID_DROP_TAGS`.
            if lowered in VOID_DROP_TAGS:
                # ...but it is still a *boundary*. An element the reader never
                # sees still separates the words on either side of it, so
                # `<p>a<input>b</p>` is "a b" and not "ab" -- the same reason the
                # `<div>` unwrap below inserts a space. Inside a block that space
                # stays; between two blocks it lands in stray text, which
                # `_normalise` drops, so `<p>a</p><input><p>b</p>` gains nothing.
                self._space()
                return
            self._drop_depth = 1
            self._drop_tag = lowered
            return
        name = ALIASES.get(lowered, lowered)
        if name in VOID_TAGS:
            self._close_implied(name)
            self.out.append(f"<{name}>")
            return
        if name not in BLOCK_TAGS and name not in INLINE_TAGS:
            # Unknown but harmless: drop the element, keep what is inside it.
            # `<div>`, `<span>`, `<section>` and `<font>` are what a paste
            # carries, and their text is the document.
            if lowered in UNWRAP_BLOCKS:
                self._space()
            return
        self._close_implied(name)
        self.out.append(f"<{name}{self._attributes(name, attrs)}>")
        self._open.append(name)

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        lowered = tag.lower()
        name = ALIASES.get(lowered, lowered)
        if name in VOID_TAGS:
            self.handle_starttag(tag, attrs)
            return
        self.handle_starttag(tag, attrs)
        self.handle_endtag(tag)

    def handle_endtag(self, tag: str) -> None:
        lowered = tag.lower()
        if self._drop_depth:
            if lowered == self._drop_tag:
                self._drop_depth -= 1
            return
        name = ALIASES.get(lowered, lowered)
        if lowered in UNWRAP_BLOCKS and name not in BLOCK_TAGS and name not in INLINE_TAGS:
            self._space()
            return
        if name in VOID_TAGS or name not in self._open:
            return
        # Close everything opened after it as well: markup that never closed a
        # tag should not be able to leave the rest of the document nested inside
        # it, which is what a bare `pop` would do.
        while self._open:
            top = self._open.pop()
            self.out.append(f"</{top}>")
            if top == name:
                break

    def handle_data(self, data: str) -> None:
        if self._drop_depth or not data:
            return
        self.out.append(_html.escape(data, quote=False))

    def handle_comment(self, data: str) -> None:
        # Comments are dropped rather than escaped: they carry no prose, and a
        # `<!-- -->` that a later parser mistook for a conditional comment is a
        # script in an old engine.
        return

    def _space(self) -> None:
        """One space, unless the output already ends in one."""
        if not self.out:
            return
        if self.out[-1].endswith((" ", "\n", "\t")):
            return
        self.out.append(" ")

    def _close_implied(self, name: str) -> None:
        """Close whatever this element implicitly ends, as a browser would."""
        closers = IMPLIED_CLOSE.get(name)
        if not closers:
            return
        while self._open and self._open[-1] in closers:
            self.out.append(f"</{self._open.pop()}>")

    # -- attributes

    @staticmethod
    def _attributes(name: str, attrs: list[tuple[str, str | None]]) -> str:
        if name != "a":
            return ""
        values = {key.lower(): (value or "") for key, value in attrs}
        href = values.get("href", "")
        if not _safe_href(href):
            return ""
        return f' href="{_html.escape(href.strip(), quote=True)}"'

    # -- finish

    def result(self) -> str:
        while self._open:
            self.out.append(f"</{self._open.pop()}>")
        return "".join(self.out)


def sanitize(fragment: str) -> str:
    """`fragment` as the markup a document may contain, normalized to blocks.

    Normalized means: every top-level run of text is wrapped in a `<p>`, and
    empty paragraphs are dropped. A document whose blocks are all top-level
    elements is what makes `split_blocks` exact -- the numbering the tools use
    is then a property of the file rather than a guess about its shape.
    """
    if not isinstance(fragment, str):
        return ""
    parser = _Sanitizer()
    try:
        parser.feed(fragment)
        parser.close()
    except Exception:  # noqa: BLE001 - a broken fragment is emptied, not fatal
        return ""
    return _normalise(parser.result())


class _BlockReader(HTMLParser):
    """Splits a normalized fragment into top-level elements and stray text."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[tuple[str, str]] = []  # (tag, html); tag "" is raw text
        self._depth = 0
        self._tag = ""
        self._buffer: list[str] = []
        self._stray: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        raw = self.get_starttag_text() or f"<{tag}>"
        if tag in VOID_TAGS:
            if self._depth:
                self._buffer.append(raw)
            else:
                self.parts.append((tag, raw))
            return
        if not self._depth:
            self._flush_stray()
            self._tag = tag
            self._buffer = [raw]
        else:
            self._buffer.append(raw)
        self._depth += 1

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self.handle_starttag(tag, attrs)
        if tag not in VOID_TAGS:
            self.handle_endtag(tag)

    def handle_endtag(self, tag: str) -> None:
        if not self._depth:
            return
        self._buffer.append(f"</{tag}>")
        self._depth -= 1
        if not self._depth:
            self.parts.append((self._tag, "".join(self._buffer)))
            self._tag, self._buffer = "", []

    def handle_data(self, data: str) -> None:
        if self._depth:
            self._buffer.append(_html.escape(data, quote=False))
        elif data.strip():
            # Kept decoded and unescaped: the caller wraps it in a paragraph and
            # escapes it once, so text that arrived as `&amp;` leaves as `&amp;`
            # rather than as `&amp;amp;`.
            self._stray.append(data)

    def handle_comment(self, data: str) -> None:
        return

    def _flush_stray(self) -> None:
        if self._stray:
            text = "".join(self._stray).strip()
            self._stray = []
            if text:
                self.parts.append(("", text))

    def finish(self) -> list[tuple[str, str]]:
        while self._depth:
            # An unclosed top-level element: close it so the fragment is whole.
            self._depth -= 1
            self._buffer.append(f"</{self._tag}>")
            self.parts.append((self._tag, "".join(self._buffer)))
            self._tag, self._buffer = "", []
        self._flush_stray()
        return self.parts


def _normalise(fragment: str) -> str:
    """Every top-level run of text in a paragraph, and no empty paragraphs."""
    reader = _BlockReader()
    try:
        reader.feed(fragment)
        reader.close()
    except Exception:  # noqa: BLE001
        return ""
    pieces: list[str] = []
    for tag, raw in reader.finish():
        if not tag:
            pieces.append(f"<p>{_html.escape(raw, quote=False)}</p>")
            continue
        if tag == "p" and not text_of(raw).strip():
            continue
        pieces.append(raw)
    return "\n".join(pieces)


# --- reading a document's text ----------------------------------------------


class _TextReader(HTMLParser):
    """Plain text of a fragment, with block breaks kept.

    Breaks matter: a heading and the paragraph under it are two lines in every
    reader the text is shown in -- a word count, a preview, the model's own
    reading of the document -- and running them together changes the sentence.
    """

    BLOCK_BREAKS = frozenset({"p", "h1", "h2", "h3", "li", "blockquote", "pre", "hr"})

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag in self.BLOCK_BREAKS:
            self.parts.append("\n")
        elif tag == "br":
            self.parts.append("\n")

    def handle_endtag(self, tag: str) -> None:
        if tag in self.BLOCK_BREAKS:
            self.parts.append("\n")

    def handle_data(self, data: str) -> None:
        self.parts.append(data)

    def handle_comment(self, data: str) -> None:
        return


def text_of(fragment: str) -> str:
    """The readable text of a fragment, collapsed to one space per gap."""
    reader = _TextReader()
    try:
        reader.feed(fragment)
        reader.close()
    except Exception:  # noqa: BLE001
        return ""
    lines = [_WHITESPACE.sub(" ", line).strip() for line in "".join(reader.parts).split("\n")]
    return "\n".join(line for line in lines if line)


HEADING_TAGS: tuple[str, ...] = ("h1", "h2", "h3")


def title_of(fragment: str) -> str:
    """A document's title: its first heading, or nothing.

    The heading *is* the title rather than a copy of one. A separate title field
    would be a second place for the name to live, and the first thing a reader
    would notice is the two disagreeing.
    """
    for block in split_blocks(fragment):
        if block.tag in HEADING_TAGS:
            text = block.text.strip()
            if text:
                return text
    return ""


def split_blocks(fragment: str) -> list[DocBlock]:
    """The fragment's top-level elements, numbered from zero.

    A fragment that has not been through `sanitize` still splits -- stray text
    becomes a paragraph -- so a caller reading an old or hand-written file gets
    the same numbering as one reading what this module wrote.
    """
    reader = _BlockReader()
    try:
        reader.feed(sanitize(fragment))
        reader.close()
    except Exception:  # noqa: BLE001
        return []
    blocks: list[DocBlock] = []
    for tag, raw in reader.finish():
        if tag:
            blocks.append(DocBlock(index=len(blocks), tag=tag, html=raw))
        else:
            blocks.append(
                DocBlock(
                    index=len(blocks),
                    tag="p",
                    html=f"<p>{_html.escape(raw, quote=False)}</p>",
                )
            )
    return blocks


def join_blocks(blocks: Iterable[DocBlock] | Iterable[str]) -> str:
    """Blocks back into one fragment, with the blank line between them."""
    pieces: list[str] = []
    for block in blocks:
        pieces.append(block.html if isinstance(block, DocBlock) else str(block))
    return "\n".join(piece for piece in pieces if piece.strip())


# --- the project folder ------------------------------------------------------


def _project_root() -> Path:
    """The project folder, resolved.

    The boundary lives in ``tonyagent.tools.workspace``, and this module reads
    it from there rather than repeating it -- but through a *local* import, at
    call time. At module load the import would be circular: the tool package
    imports the ``doc_*`` tools, which import this module, so a module-level
    import here would be asking for a half-built package from whichever end
    happened to be imported first.
    """
    from tonyagent.tools.workspace import project_root

    return project_root()


def _confine(path: str) -> Path:
    """`path` inside the project, refusing any escape. See `_project_root`."""
    from tonyagent.tools.workspace import confine

    return confine(path)


def docs_dir(create: bool = False) -> Path:
    """The project's documents folder.

    Created on demand rather than at boot: a project with no documents should
    not grow an empty `docs/` folder for a feature nobody opened.
    """
    folder = _project_root() / DOCS_DIR
    if create:
        folder.mkdir(parents=True, exist_ok=True)
    return folder


def relative(path: Path) -> str:
    """How a document is addressed everywhere: project-relative, posix."""
    return path.resolve().relative_to(_project_root().resolve()).as_posix()


def _slug(title: str) -> str:
    """A file name for a title: lower case, dashes, no punctuation."""
    lowered = _SLUG_STRIP.sub("-", title.strip().lower()).strip("-")
    return (lowered or "untitled")[:60].strip("-")


def _unique_path(folder: Path, slug: str) -> Path:
    candidate = folder / f"{slug}{EXTENSION}"
    counter = 2
    while candidate.exists():
        candidate = folder / f"{slug}-{counter}{EXTENSION}"
        counter += 1
    return candidate


# --- revisions ---------------------------------------------------------------

#: Superseded versions, per document path. Process-wide and bounded; see the
#: module docstring for why this is not on disk.
_HISTORY: dict[str, deque[Revision]] = {}
_NEXT_REVISION = 0
#: Superseded html held right now, in UTF-8 bytes, across every document. Run
#: as a counter rather than summed on demand: a save is on the typing path and
#: a sum over every ring would re-measure megabytes per keystroke burst.
_HISTORY_BYTES = 0


def reset_history() -> None:
    """Forget every revision. The tests use it; nothing in the app does."""
    global _NEXT_REVISION, _HISTORY_BYTES
    _HISTORY.clear()
    _NEXT_REVISION = 0
    _HISTORY_BYTES = 0


def revisions_for(path: str) -> list[Revision]:
    """Superseded versions of one document, newest first."""
    return list(reversed(_HISTORY.get(path, deque())))


def history_bytes() -> int:
    """How many superseded bytes the process is holding. For tests and reports."""
    return _HISTORY_BYTES


def _drop_oldest(ring: deque[Revision]) -> None:
    """Evict one revision from the front of `ring`, keeping the byte counter true."""
    global _HISTORY_BYTES
    dropped = ring.popleft()
    _HISTORY_BYTES -= dropped.size


def _trim_document(path: str, ring: deque[Revision]) -> None:
    """Hold one document inside `HISTORY_BYTES_PER_DOC`, oldest first."""
    total = sum(revision.size for revision in ring)
    while ring and total > HISTORY_BYTES_PER_DOC:
        total -= ring[0].size
        _drop_oldest(ring)


def _trim_total() -> None:
    """Hold the process inside `HISTORY_BYTES_TOTAL`, oldest revision anywhere.

    Scans the rings for the earliest surviving `seq`, which is cheap at these
    sizes (a session holds tens of documents, not thousands) and is the only
    eviction order that is fair across documents: trimming the document being
    typed in would throw away the version the user is most likely to want back.
    """
    while _HISTORY_BYTES > HISTORY_BYTES_TOTAL:
        oldest_path = ""
        oldest_seq = None
        for path, ring in _HISTORY.items():
            if not ring:
                continue
            if oldest_seq is None or ring[0].seq < oldest_seq:
                oldest_seq, oldest_path = ring[0].seq, path
        if oldest_seq is None:
            return  # nothing left to evict; the counter is already zero
        _drop_oldest(_HISTORY[oldest_path])


def _record(path: str, fragment: str, source: str) -> Revision:
    global _NEXT_REVISION, _HISTORY_BYTES
    _NEXT_REVISION += 1
    revision = Revision(
        id=f"r{_NEXT_REVISION}",
        at=time.time(),
        source=source,
        title=title_of(fragment),
        html=fragment,
        seq=_NEXT_REVISION,
        size=len(fragment.encode("utf-8")),
    )
    ring = _HISTORY.setdefault(path, deque(maxlen=HISTORY_DEPTH))
    if len(ring) == ring.maxlen:
        # `deque(maxlen=...)` will drop the front itself; take the bytes off the
        # counter first or the eviction is invisible to it.
        _HISTORY_BYTES -= ring[0].size
    ring.append(revision)
    _HISTORY_BYTES += revision.size
    _trim_document(path, ring)
    _trim_total()
    return revision


def history(path: str) -> dict:
    """Every superseded version of one document, newest first, html included.

    The other half of the head/history split: a page is read on the typing path
    and the past is read when someone asks for it (the Undo preview, a future
    history panel). Newest first and oldest last, which is the order the old
    inline `revisions` array used.
    """
    target = _confine(path)
    if target.suffix.lower() != EXTENSION:
        raise DocError(f"Not a document: {path}")
    if not target.exists():
        raise DocError(f"No document at {path}")
    name = relative(target)
    return {"path": name, "revisions": [revision.to_dict() for revision in revisions_for(name)]}


# --- reading and writing -----------------------------------------------------


def _atomic_write(target: Path, content: str) -> None:
    """Write `content` beside `target` and rename it over the top.

    The same argument as the viewer's save: a truncate-then-write that is
    interrupted leaves an empty document, and this is the operation that can
    destroy writing. Not `files._write_temp` because that one carries the
    original file's mode -- correct for saving over a source file, meaningless
    for a document that may not exist yet.
    """
    handle = tempfile.NamedTemporaryFile(
        "w",
        encoding="utf-8",
        newline="",
        dir=str(target.parent),
        prefix=f".{target.name}.",
        suffix=".tonyagent-tmp",
        delete=False,
    )
    temp_path = Path(handle.name)
    try:
        with handle:
            handle.write(content)
        os.replace(temp_path, target)
    except Exception:
        try:
            temp_path.unlink()
        except OSError:
            pass
        raise


def _read_fragment(target: Path) -> str:
    try:
        raw = target.read_text(encoding="utf-8")
    except OSError as exc:
        raise DocError(f"Could not read {target.name}: {exc}") from None
    except UnicodeDecodeError:
        raise DocError(f"{target.name} is not a text document") from None
    return raw


def _refuse_oversized(content: str) -> None:
    """Raise `DocError` if `content` is over `MAX_DOC_BYTES`.

    Called before anything is written, from both the create and the save path.
    A ceiling that only one of the two writers enforces is not a ceiling: a
    single `doc_create` with a large body used to walk past the limit the save
    path checks, and every save in that document was then pathological.
    """
    encoded = len(content.encode("utf-8"))
    if encoded > MAX_DOC_BYTES:
        raise DocError(
            f"That is {encoded / (1024 * 1024):.1f} MB, over the "
            f"{MAX_DOC_BYTES // (1024 * 1024)} MB limit for one document."
        )


def _doc_from(path: Path, fragment: str) -> Doc:
    fragment = sanitize(fragment)
    name = relative(path)
    return Doc(
        path=name,
        title=title_of(fragment) or path.stem.replace("-", " ").title(),
        html=fragment,
        updated_at=path.stat().st_mtime if path.exists() else time.time(),
        revisions=revisions_for(name),
    )


def list_docs() -> list[DocSummary]:
    """Every document in the project, most recently written first."""
    folder = docs_dir()
    if not folder.is_dir():
        return []
    summaries: list[DocSummary] = []
    for path in sorted(folder.glob(f"*{EXTENSION}")):
        if not path.is_file() or path.name.startswith("."):
            continue
        try:
            fragment = sanitize(_read_fragment(path))
        except (DocError, OSError):
            # One unreadable file is not a reason to show no documents at all;
            # it is a reason to show the rest.
            continue
        text = text_of(fragment)
        summaries.append(
            DocSummary(
                path=relative(path),
                title=title_of(fragment) or path.stem.replace("-", " ").title(),
                chars=len(fragment.encode("utf-8")),
                words=len(text.split()),
                updated_at=path.stat().st_mtime,
            )
        )
    summaries.sort(key=lambda summary: summary.updated_at, reverse=True)
    return summaries


def read_doc(path: str) -> Doc:
    """One document, sanitized, with its revisions."""
    target = _confine(path)
    if target.suffix.lower() != EXTENSION:
        raise DocError(f"Not a document: {path}")
    if not target.exists():
        raise DocError(f"No document at {path}")
    if not target.is_file():
        raise DocError(f"Not a file: {path}")
    return _doc_from(target, _read_fragment(target))


def create_doc(title: str, body: str = "") -> Doc:
    """A new document with `title` as its heading.

    The heading is written rather than derived on read, so the file on disk says
    what the document is called even before anything is typed into it.

    Composed and checked before `docs_dir(create=True)` runs, so a body over the
    ceiling leaves no folder, no temporary file and no document behind -- the
    refusal has to leave the project exactly as it was or the next attempt
    collides with a file nobody meant to create.
    """
    name = title.strip() or "Untitled document"
    body_fragment = sanitize(body)
    fragment = f"<h1>{_html.escape(name, quote=False)}</h1>"
    if body_fragment:
        fragment = f"{fragment}\n{body_fragment}"
    _refuse_oversized(fragment)
    folder = docs_dir(create=True)
    target = _unique_path(folder, _slug(name))
    _atomic_write(target, fragment)
    return _doc_from(target, fragment)


def save_doc(path: str, fragment: str, source: str = "user") -> Doc:
    """Replace a document's content, recording what was there.

    Refuses content over the cap *before* writing, so a failed save leaves the
    document as it was rather than truncated at an arbitrary point.
    """
    target = _confine(path)
    if target.suffix.lower() != EXTENSION:
        raise DocError(f"Not a document: {path}")
    if not target.exists():
        raise DocError(f"No document at {path}")
    cleaned = sanitize(fragment)
    _refuse_oversized(cleaned)
    before = sanitize(_read_fragment(target))
    if before == cleaned:
        # A save that changes nothing is not a revision. The window autosaves on
        # a timer, and recording those would fill the ring with copies of the
        # same text and push the edit worth undoing out of it.
        return _doc_from(target, before)
    _record(relative(target), before, source)
    _atomic_write(target, cleaned)
    return _doc_from(target, cleaned)


def delete_doc(path: str) -> str:
    """Move a document to the recycle bin, and forget its history.

    The recycle bin rather than `unlink`, matching `delete_file`: a document the
    agent was asked to remove and a document the user meant to keep look the same
    the moment after it happens, and only one of those is recoverable.
    """
    global _HISTORY_BYTES
    target = _confine(path)
    if target.suffix.lower() != EXTENSION:
        raise DocError(f"Not a document: {path}")
    if not target.exists():
        raise DocError(f"No document at {path}")
    try:
        import send2trash
    except ImportError:
        raise DocError("Deleting a document needs send2trash, which is not installed") from None
    name = relative(target)
    send2trash.send2trash(str(target))
    # The bytes go with the ring: a delete that left them counted would make the
    # total budget believe the session holds a document it can no longer evict.
    forgotten = _HISTORY.pop(name, None)
    if forgotten:
        _HISTORY_BYTES -= sum(revision.size for revision in forgotten)
    return name


def restore_revision(path: str, revision_id: str | None = None) -> Doc:
    """Put a superseded version back.

    Recorded as a write like any other, with `source` saying so -- undoing an
    undo is a thing people do, and a restore that could not itself be undone
    would be the one action in the surface with no way back.
    """
    target = _confine(path)
    name = relative(target)
    ring = revisions_for(name)
    if not ring:
        raise DocError(f"Nothing to undo in {path}")
    chosen = ring[0]
    if revision_id:
        matches = [revision for revision in ring if revision.id == revision_id]
        if not matches:
            raise DocError(f"There is no version {revision_id} of {path}")
        chosen = matches[0]
    return save_doc(path, chosen.html, source="restore")


# --- block editing -----------------------------------------------------------


def append_blocks(path: str, fragment: str) -> Doc:
    """Add the fragment's blocks to the end of a document."""
    doc = read_doc(path)
    addition = sanitize(fragment)
    if not addition:
        raise DocError("Nothing to append")
    return save_doc(path, join_blocks([doc.html, addition]), source="agent")


def insert_blocks(path: str, index: int, fragment: str) -> Doc:
    """Insert the fragment's blocks before `index`; `index == len` appends."""
    doc = read_doc(path)
    addition = sanitize(fragment)
    if not addition:
        raise DocError("Nothing to insert")
    blocks = split_blocks(doc.html)
    where = _bounded(index, len(blocks))
    merged = [block.html for block in blocks[:where]]
    merged.extend(block.html for block in split_blocks(addition))
    merged.extend(block.html for block in blocks[where:])
    return save_doc(path, join_blocks(merged), source="agent")


def replace_block(path: str, index: int, fragment: str) -> Doc:
    """Replace one top-level block with the fragment's blocks."""
    doc = read_doc(path)
    blocks = split_blocks(doc.html)
    if not blocks:
        raise DocError(f"{path} has no blocks to replace")
    if index < 0 or index >= len(blocks):
        raise DocError(f"{path} has {len(blocks)} blocks; there is no block {index}")
    replacement = sanitize(fragment)
    if not replacement:
        raise DocError("Nothing to put there")
    merged = [block.html for block in blocks[:index]]
    merged.extend(block.html for block in split_blocks(replacement))
    merged.extend(block.html for block in blocks[index + 1 :])
    return save_doc(path, join_blocks(merged), source="agent")


def remove_block(path: str, index: int) -> Doc:
    """Delete one top-level block."""
    doc = read_doc(path)
    blocks = split_blocks(doc.html)
    if index < 0 or index >= len(blocks):
        raise DocError(f"{path} has {len(blocks)} blocks; there is no block {index}")
    merged = [block.html for pos, block in enumerate(blocks) if pos != index]
    return save_doc(path, join_blocks(merged), source="agent")


class _TextReplacer(HTMLParser):
    """Replaces text inside a fragment, leaving tags and attributes alone.

    Text rather than markup, because "rename the project to Acme" is the edit a
    model is best at and the one an HTML string match ruins: the words are in
    the text nodes, and the tags around them are not the model's to retype.
    """

    def __init__(self, find: str, replace: str) -> None:
        super().__init__(convert_charrefs=True)
        self.find = find
        self.replace = replace
        self.count = 0
        self.parts: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self.parts.append(self.get_starttag_text() or f"<{tag}>")

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        self.parts.append(self.get_starttag_text() or f"<{tag}/>")

    def handle_endtag(self, tag: str) -> None:
        self.parts.append(f"</{tag}>")

    def handle_data(self, data: str) -> None:
        if self.find and self.find in data:
            self.count += data.count(self.find)
            data = data.replace(self.find, self.replace)
        # The text is re-escaped because it came in decoded: `<` in prose has to
        # leave as `&lt;`, and this is the only path that can produce it.
        self.parts.append(_html.escape(data, quote=False))

    def handle_comment(self, data: str) -> None:
        return


def replace_text(path: str, find: str, replace: str) -> Doc:
    """Replace every occurrence of `find` in a document's text."""
    if not find:
        raise DocError("Nothing to find")
    doc = read_doc(path)
    replacer = _TextReplacer(find, replace)
    try:
        replacer.feed(doc.html)
        replacer.close()
    except Exception:  # noqa: BLE001
        raise DocError("Could not parse the document") from None
    if replacer.count == 0:
        raise DocError(f"{path} does not contain {find!r}")
    return save_doc(path, "".join(replacer.parts), source="agent")


def set_title(path: str, title: str) -> Doc:
    """Make `title` the document's heading, adding one if there is none.

    The file name is left alone. Renaming the file would move the document
    between two paths the window may have open and the transcript may reference,
    for a change the heading already says -- and the heading is what every reader
    sees.
    """
    cleaned = title.strip()
    if not cleaned:
        raise DocError("A title cannot be empty")
    doc = read_doc(path)
    blocks = split_blocks(doc.html)
    heading = f"<h1>{_html.escape(cleaned, quote=False)}</h1>"
    if blocks and blocks[0].tag in HEADING_TAGS:
        merged = [heading] + [block.html for block in blocks[1:]]
    else:
        merged = [heading] + [block.html for block in blocks]
    return save_doc(path, join_blocks(merged), source="agent")


def _bounded(index: int, length: int) -> int:
    """`index` clamped to a position that exists, including "one past the end"."""
    if index < 0:
        return max(0, length + index)
    return min(index, length)
