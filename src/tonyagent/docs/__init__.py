"""Documents: the pages this window writes, and the agent edits.

The window's Docs workspace is a rich-text editor over files in the project
folder, and the agent's ``doc_*`` tools write the same files. That is the whole
design: a document is not a second kind of object with its own storage, it is a
file the project can see (`docs/<slug>.html`) -- so the file tools, the search
tools, git and the user's own editor all reach it, and the agent needs no new
vocabulary to reason about where its work landed.

Everything that decides what a document *is* lives in :mod:`tonyagent.docs.store`:
the folder, the sanitizer (the file on disk is untrusted input, whichever side
wrote it), the block model the tools address, and the revision ring that makes
an edit undoable.
"""

from tonyagent.docs.store import (
    DOCS_DIR,
    MAX_DOC_BYTES,
    Doc,
    DocBlock,
    DocError,
    DocSummary,
    Revision,
    create_doc,
    delete_doc,
    history,
    list_docs,
    read_doc,
    restore_revision,
    revisions_for,
    save_doc,
    set_title,
    split_blocks,
    sanitize,
)

__all__ = [
    "DOCS_DIR",
    "MAX_DOC_BYTES",
    "Doc",
    "DocBlock",
    "DocError",
    "DocSummary",
    "Revision",
    "create_doc",
    "delete_doc",
    "history",
    "list_docs",
    "read_doc",
    "restore_revision",
    "revisions_for",
    "save_doc",
    "set_title",
    "split_blocks",
    "sanitize",
]
