"""Document tools: the agent's hands on the Docs workspace.

**Why these are tools rather than a message the window interprets.** The Docs
workspace exists so the agent can write a *document* -- headings, sections,
lists -- and have it land in the page the user is looking at. The alternative
(the agent printing HTML into the transcript for the user to paste) is what the
first version of this feature did, and it made the agent a suggestion box rather
than a collaborator.

**A document is a file, and these are the same boundary as every other write.**
Each one resolves its path through `tonyagent.tools.workspace.confine`, so a
document cannot be aimed outside the project, and the mutating ones carry the
same confirmation flags as `write` and `edit` -- an agent rewriting a paragraph
is the act the confirmation gate exists to ask about. A window that wants the
edits to land without a prompt says so with the project's trust flag or the Full
permission rung, which is the same sentence every other write tool obeys.

**Blocks, not strings.** `doc_read` numbers the document's top-level blocks and
`doc_replace_block` takes one of those numbers. Asking a model to reproduce a
whole HTML document to change one sentence is a request it fails at quietly;
asking it to replace block 4 is one it succeeds at. `doc_replace_text` is the
other half: the word-level edit, where the model knows the words but not the
markup around them.

**Every write is announced.** `_announce` emits `doc.changed` on the running
session's bus, which is what lets the page the user is looking at update while
the turn is still going instead of at the end of it. A tool with no session --
a test, a script -- simply has no one to tell.
"""

from __future__ import annotations

import contextlib

from tonyagent.core.events import EventType
from tonyagent.docs import store
from tonyagent.tools.base import (
    Tool,
    ToolCategory,
    ToolResult,
    ToolResultStatus,
    output_excerpt,
    register_tool,
)
from tonyagent.tools.context import current as current_context
from tonyagent.tools.file_tools import _change_artifact, _line_delta


def _announce(doc: store.Doc, source: str = "agent") -> None:
    """Tell the window that `doc` changed, on the bus it is listening to.

    The session's own bus, not the process-wide default: a window subscribes to
    the bus of the session it is showing, and an event on the other one is a
    document that changed with nothing redrawn.

    Best-effort by construction. A tool's job is the edit; a UI that could not
    be reached must not turn a finished write into a failed call.
    """
    session = current_context().session
    bus = getattr(session, "bus", None)
    if bus is None:
        return
    with contextlib.suppress(Exception):
        bus.emit(
            EventType.DOC_CHANGED,
            {
                "path": doc.path,
                "title": doc.title,
                "source": source,
                "updated_at": doc.updated_at,
            },
        )


def _failure(exc: Exception) -> ToolResult:
    """A document error as the model reads it: one sentence, no traceback."""
    message = str(exc) or exc.__class__.__name__
    return ToolResult(status=ToolResultStatus.ERROR, error=message)


def _changed(doc: store.Doc, before: str, sentence: str) -> ToolResult:
    """A finished write: what changed, as the card and the Files pane read it.

    The artifact is the same `file_change` shape `write` and `edit` emit, so a
    document edit lights up the Files pane's badge and the transcript's +N/-N
    exactly like every other change to the project -- which is the point of
    documents being files.
    """
    added, removed = _line_delta(before, doc.html)
    return ToolResult(
        status=ToolResultStatus.SUCCESS,
        output=f"{sentence} ({len(store.split_blocks(doc.html))} blocks now)",
        summary=output_excerpt(sentence),
        artifacts=[_change_artifact(doc.path, added, removed)],
    )


@register_tool
class DocListTool(Tool):
    """List the project's documents.

    The entry point for every document task: the model has to know what exists
    before it can read one, and the list is cheap -- titles and sizes, not
    contents.
    """

    name = "doc_list"
    description = (
        "List the documents in this project's Docs workspace: one row per "
        "document with its path, title, word count and when it was last "
        "written. Call this before doc_read when you do not know what exists."
    )
    category = ToolCategory.FILE
    parameters = {"type": "object", "properties": {}, "additionalProperties": False}
    destructive = False
    requires_confirmation = False

    async def execute(self) -> ToolResult:
        try:
            rows = store.list_docs()
        except Exception as exc:  # noqa: BLE001 - a tool reports, never raises
            return _failure(exc)
        if not rows:
            return ToolResult(
                status=ToolResultStatus.SUCCESS,
                output=(
                    "There are no documents yet. Use doc_create to start one "
                    f"(they live in {store.DOCS_DIR}/)."
                ),
                summary="No documents yet",
            )
        lines = [
            f"{row.path}\t{row.title}\t{row.words} words" for row in rows
        ]
        return ToolResult(
            status=ToolResultStatus.SUCCESS,
            output="\n".join(lines),
            summary=f"{len(rows)} document{'s' if len(rows) != 1 else ''}",
        )


@register_tool
class DocReadTool(Tool):
    """Read one document as numbered blocks, each with its markup.

    The numbering is what the block-editing tools take, so the reply is the
    document *and* its handles: `[3] p` is the fourth block, and that index is
    what `doc_replace_block` wants.

    **The markup travels with the number.** Reading a block as plain text and
    then replacing it is an edit that deletes every mark inside it -- the
    `<strong>` the user typed, the `<a>` that made a sentence a reference --
    because the model never saw them and cannot preserve what it does not know
    is there. The text is still legible inside the markup, so nothing is lost by
    showing the block as it is written.
    """

    name = "doc_read"
    description = (
        "Read one document from the Docs workspace. The reply numbers every "
        "top-level block and shows each block's markup as well as its words -- "
        "the numbers are what doc_replace_block, doc_insert and doc_remove_block "
        "take, and the markup is what the replacement has to preserve. Read this "
        "before editing a document you have not read."
    )
    category = ToolCategory.FILE
    parameters = {
        "type": "object",
        "properties": {
            "path": {
                "type": "string",
                "description": "Document path, as doc_list reports it (docs/name.html)",
            }
        },
        "required": ["path"],
        "additionalProperties": False,
    }
    destructive = False
    requires_confirmation = False

    async def execute(self, path: str) -> ToolResult:
        try:
            doc = store.read_doc(path)
        except Exception as exc:  # noqa: BLE001
            return _failure(exc)
        blocks = store.split_blocks(doc.html)
        lines = [f"{doc.path} -- {doc.title or 'untitled'} ({len(blocks)} blocks)"]
        for block in blocks:
            # The **markup**, not just the text. A model that is shown only the
            # words rewrites a paragraph as plain words, so every `<strong>`,
            # `<em>` and `<a>` inside the block it was asked to "fix" is deleted
            # by an edit that looks correct in the reply. The block number is the
            # handle; the markup is what the handle points at.
            lines.append(f"[{block.index}] {block.tag}: {block.html}")
        return ToolResult(
            status=ToolResultStatus.SUCCESS,
            output="\n".join(lines),
            summary=output_excerpt(f"Read {len(blocks)} blocks from {doc.path}"),
        )


@register_tool
class DocCreateTool(Tool):
    """Start a new document with a heading.

    The title is the file's first heading, so the document says what it is
    called before a word of body text exists.
    """

    name = "doc_create"
    description = (
        "Create a new document in the Docs workspace with a title heading. "
        "Returns its path, which the other doc tools take."
    )
    category = ToolCategory.FILE
    parameters = {
        "type": "object",
        "properties": {
            "title": {"type": "string", "description": "The document's title"},
            "body": {
                "type": "string",
                "description": (
                    "Optional opening content, as HTML. Allowed: p, h2, h3, ul, "
                    "ol, li, blockquote, pre, code, strong, em, u, s, a, br, hr."
                ),
                "default": "",
            },
        },
        "required": ["title"],
        "additionalProperties": False,
    }
    destructive = False
    requires_confirmation = False

    async def execute(self, title: str, body: str = "") -> ToolResult:
        try:
            doc = store.create_doc(title, body)
        except Exception as exc:  # noqa: BLE001
            return _failure(exc)
        _announce(doc)
        return ToolResult(
            status=ToolResultStatus.SUCCESS,
            output=f"Created {doc.path} -- {doc.title}",
            summary=output_excerpt(f"Created {doc.path}"),
            artifacts=[_change_artifact(doc.path, len(doc.html.splitlines()), 0)],
        )


@register_tool
class DocAppendTool(Tool):
    """Add content to the end of a document.

    The natural way to write a section: no index to work out, and the blocks
    land after everything already there.
    """

    name = "doc_append"
    description = (
        "Append blocks to the end of a document. Pass HTML: use h2 for a "
        "section heading, p for prose, ul/ol/li for lists, blockquote for "
        "quotes, pre for code, with strong/em/a inside them."
    )
    category = ToolCategory.FILE
    parameters = {
        "type": "object",
        "properties": {
            "path": {"type": "string", "description": "Document path, e.g. docs/plan.html"},
            "html": {
                "type": "string",
                "description": "The blocks to add, as HTML (e.g. '<h2>Next</h2><p>Ship it.</p>')",
            },
        },
        "required": ["path", "html"],
        "additionalProperties": False,
    }
    destructive = True
    requires_confirmation = True

    async def execute(self, path: str, html: str) -> ToolResult:
        try:
            before = store.read_doc(path).html
            doc = store.append_blocks(path, html)
        except Exception as exc:  # noqa: BLE001
            return _failure(exc)
        _announce(doc)
        return _changed(doc, before, f"Appended to {doc.path}")


@register_tool
class DocInsertTool(Tool):
    """Put blocks at a position, rather than at the end."""

    name = "doc_insert"
    description = (
        "Insert blocks before an existing block, by index from doc_read. Use "
        "an index of -1 to append."
    )
    category = ToolCategory.FILE
    parameters = {
        "type": "object",
        "properties": {
            "path": {"type": "string", "description": "Document path"},
            "index": {
                "type": "integer",
                "description": "Insert before this block number (from doc_read); -1 appends",
            },
            "html": {"type": "string", "description": "The blocks to insert, as HTML"},
        },
        "required": ["path", "index", "html"],
        "additionalProperties": False,
    }
    destructive = True
    requires_confirmation = True

    async def execute(self, path: str, index: int, html: str) -> ToolResult:
        try:
            before = store.read_doc(path).html
            doc = store.insert_blocks(path, index, html)
        except Exception as exc:  # noqa: BLE001
            return _failure(exc)
        _announce(doc)
        return _changed(doc, before, f"Inserted at {index} in {doc.path}")


@register_tool
class DocReplaceBlockTool(Tool):
    """Rewrite one block, keeping the rest of the document untouched.

    The surgical edit: the model names the block it read and supplies its
    replacement, so nothing it did not look at can change.
    """

    name = "doc_replace_block"
    description = (
        "Replace one block of a document, by index from doc_read. The "
        "replacement may be several blocks. Use this for rewriting a section "
        "or correcting a paragraph without retyping the document."
    )
    category = ToolCategory.FILE
    parameters = {
        "type": "object",
        "properties": {
            "path": {"type": "string", "description": "Document path"},
            "index": {"type": "integer", "description": "The block number from doc_read"},
            "html": {"type": "string", "description": "The replacement blocks, as HTML"},
        },
        "required": ["path", "index", "html"],
        "additionalProperties": False,
    }
    destructive = True
    requires_confirmation = True

    async def execute(self, path: str, index: int, html: str) -> ToolResult:
        try:
            before = store.read_doc(path).html
            doc = store.replace_block(path, index, html)
        except Exception as exc:  # noqa: BLE001
            return _failure(exc)
        _announce(doc)
        return _changed(doc, before, f"Replaced block {index} in {doc.path}")


@register_tool
class DocRemoveBlockTool(Tool):
    """Delete one block."""

    name = "doc_remove_block"
    description = "Remove one block of a document, by index from doc_read."
    category = ToolCategory.FILE
    parameters = {
        "type": "object",
        "properties": {
            "path": {"type": "string", "description": "Document path"},
            "index": {"type": "integer", "description": "The block number from doc_read"},
        },
        "required": ["path", "index"],
        "additionalProperties": False,
    }
    destructive = True
    requires_confirmation = True

    async def execute(self, path: str, index: int) -> ToolResult:
        try:
            before = store.read_doc(path).html
            doc = store.remove_block(path, index)
        except Exception as exc:  # noqa: BLE001
            return _failure(exc)
        _announce(doc)
        return _changed(doc, before, f"Removed block {index} from {doc.path}")


@register_tool
class DocReplaceTextTool(Tool):
    """Replace a word or phrase everywhere in a document.

    The other kind of edit a model is good at: it knows the words and not the
    markup, so the match runs over the text and leaves the tags alone.
    """

    name = "doc_replace_text"
    description = (
        "Replace every occurrence of a phrase in a document's text, leaving "
        "the formatting alone. Use it for renames and wording changes; use "
        "doc_replace_block to restructure a section."
    )
    category = ToolCategory.FILE
    parameters = {
        "type": "object",
        "properties": {
            "path": {"type": "string", "description": "Document path"},
            "find": {"type": "string", "description": "The exact text to replace"},
            "replace": {"type": "string", "description": "The text to put in its place"},
        },
        "required": ["path", "find", "replace"],
        "additionalProperties": False,
    }
    destructive = True
    requires_confirmation = True

    async def execute(self, path: str, find: str, replace: str) -> ToolResult:
        try:
            before = store.read_doc(path).html
            doc = store.replace_text(path, find, replace)
        except Exception as exc:  # noqa: BLE001
            return _failure(exc)
        _announce(doc)
        return _changed(doc, before, f"Replaced {find!r} in {doc.path}")


@register_tool
class DocSetTitleTool(Tool):
    """Set a document's title, which is its first heading."""

    name = "doc_set_title"
    description = "Change a document's title (its first heading)."
    category = ToolCategory.FILE
    parameters = {
        "type": "object",
        "properties": {
            "path": {"type": "string", "description": "Document path"},
            "title": {"type": "string", "description": "The new title"},
        },
        "required": ["path", "title"],
        "additionalProperties": False,
    }
    destructive = True
    requires_confirmation = True

    async def execute(self, path: str, title: str) -> ToolResult:
        try:
            before = store.read_doc(path).html
            doc = store.set_title(path, title)
        except Exception as exc:  # noqa: BLE001
            return _failure(exc)
        _announce(doc)
        return _changed(doc, before, f"Retitled {doc.path} as {doc.title}")


@register_tool
class DocDeleteTool(Tool):
    """Delete a document, to the recycle bin."""

    name = "doc_delete"
    description = "Delete a document (moves it to the recycle bin)."
    category = ToolCategory.FILE
    parameters = {
        "type": "object",
        "properties": {
            "path": {"type": "string", "description": "Document path"},
        },
        "required": ["path"],
        "additionalProperties": False,
    }
    destructive = True
    requires_confirmation = True

    async def execute(self, path: str) -> ToolResult:
        try:
            removed = store.delete_doc(path)
        except Exception as exc:  # noqa: BLE001
            return _failure(exc)
        session = current_context().session
        bus = getattr(session, "bus", None)
        if bus is not None:
            with contextlib.suppress(Exception):
                bus.emit(EventType.DOC_CHANGED, {"path": removed, "title": "", "source": "agent", "deleted": True})
        return ToolResult(
            status=ToolResultStatus.SUCCESS,
            output=f"Deleted {removed}",
            summary=output_excerpt(f"Deleted {removed}"),
        )
