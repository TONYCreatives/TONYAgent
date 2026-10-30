"""The Docs workspace: documents, the agent's tools on them, and the window's RPC.

A document is a file, so most of what is asserted here is about the two things a
file with a grammar needs: what may be written into it (the sanitizer, which is
the boundary between a model's string and a page) and what a write is called
afterwards (blocks, titles, revisions). The rest is the seam: the tools are the
*agent's* route to the same files, the RPC is the *window's*, and the two must
agree -- a page the editor saved has to be the page `doc_read` sees.

The environment is the project folder, forced for the same reason every other
workspace test forces it: these calls take paths, and a path is only meaningful
against a folder.
"""

from __future__ import annotations

import asyncio
import io
import json
import re
from html.parser import HTMLParser
from pathlib import Path

import pytest

import tonyagent.tools  # noqa: F401  -- importing registers every tool
from tonyagent.core.events import EventBus, EventType
from tonyagent.core.session import AgentSession
from tonyagent.docs import store
from tonyagent.folder import folder_manager
from tonyagent.headless.server import StdioServer
from tonyagent.tools import tool_registry
from tonyagent.tools.base import ToolResultStatus
from tonyagent.tools.context import use_context


@pytest.fixture
def project(tmp_path):
    """A project folder for the duration of one test, and a clean history."""
    previous = folder_manager.current_folder
    folder_manager.set_folder(tmp_path)
    store.reset_history()
    try:
        yield tmp_path
    finally:
        if previous is not None:
            folder_manager.set_folder(previous)
        store.reset_history()


def drive(requests, session=None):
    """Push requests through the stdio server and return parsed frames."""
    session = session or AgentSession(bus=EventBus())
    stdin = io.StringIO("\n".join(json.dumps(r) for r in requests) + "\n")
    stdout = io.StringIO()
    asyncio.run(StdioServer(session, stdin, stdout).serve())
    return [json.loads(line) for line in stdout.getvalue().splitlines() if line.strip()]


def replies_of(frames):
    return {frame["id"]: frame["result"] for frame in frames if "id" in frame}


def errors_of(frames):
    return {frame["id"]: frame["error"]["message"] for frame in frames if "error" in frame}


async def call_tool(name: str, **arguments):
    """Run one registered tool with no session context, as a script would."""
    found = tool_registry.get(name)
    assert found is not None, f"{name} is not registered"
    return await found.execute(**arguments)


# --- the sanitizer ---------------------------------------------------------------


def test_markup_that_can_execute_does_not_survive_a_save(project):
    """The one property the sanitizer exists for: nothing active gets through.

    Every case here is a real shape: a script tag, an event handler, a
    `javascript:` target in three spellings, and a `<style>` element. What is
    asserted is not only that the dangerous part is gone but that the *prose*
    survived -- a sanitizer that emptied the document would pass the first half
    of this and be useless.
    """
    fragment = (
        "<p>Keep this"
        '<script>alert("x")</script>'
        '<span onmouseover="alert(1)">and this</span>'
        '<a href="javascript:alert(1)">one</a>'
        '<a href="jav&#x09;ascript:alert(1)">two</a>'
        '<a href="data:text/html,<script>alert(1)</script>">three</a>'
        "</p>"
        "<style>p{color:red}</style>"
    )
    cleaned = store.sanitize(fragment)
    assert "script" not in cleaned.lower()
    assert "onmouseover" not in cleaned
    assert "javascript" not in cleaned.lower()
    assert "data:" not in cleaned
    assert "Keep this" in cleaned
    assert "and this" in cleaned
    assert "one" in cleaned and "three" in cleaned


def test_a_document_that_is_saved_twice_does_not_grow_markup(project):
    """Sanitizing what sanitizing produced is a no-op, so autosave converges.

    The editor saves on a timer, and it saves what the browser's editable surface
    produced -- which is not identical to what the sanitizer writes. If those two
    disagreed, every autosave would rewrite the document and the revision ring
    would fill with copies of the same page.
    """
    once = store.sanitize("<h1>Title</h1><p>Body <strong>bold</strong></p>")
    twice = store.sanitize(once)
    assert once == twice


def test_text_survives_the_round_trip_rather_than_the_entities(project):
    """`&amp;` in, `&amp;` out, one `&` in the reader."""
    cleaned = store.sanitize("<p>a &amp; b &lt;tag&gt;</p>")
    assert cleaned == "<p>a &amp; b &lt;tag&gt;</p>"
    assert store.text_of(cleaned) == "a & b <tag>"


def test_block_level_unknowns_keep_their_break(project):
    """A pasted `<div>` is unwrapped, not glued to the words beside it."""
    cleaned = store.sanitize("<p>Hi<div>there</div></p>")
    assert "Hithere" not in cleaned
    assert "Hi there" in store.text_of(cleaned)


def test_an_unclosed_list_item_is_closed_where_a_browser_would_close_it(project):
    """`<li>a<li>b` is two items, not one item inside another."""
    cleaned = store.sanitize("<ul><li>a<li>b</ul>")
    assert cleaned == "<ul><li>a</li><li>b</li></ul>"


#: The members of `DROP_WITH_CONTENT` that HTML defines as **void**: they have no
#: end tag and no children, ever. Kept here as data so the test below cannot drift
#: from the set the sanitizer consults.
VOID_DROP_TAGS = ("input", "meta", "link", "embed", "source", "area", "base", "frame")


@pytest.mark.parametrize("tag", VOID_DROP_TAGS)
def test_a_void_tag_cannot_swallow_the_document_behind_it(project, tag):
    """A dropped leaf is one element, not the rest of the page.

    **The bug this test was written against.** `_Sanitizer` entered drop mode on
    any `DROP_WITH_CONTENT` tag and left it only when `handle_endtag` saw the
    same name again. A void element never gets an end tag, so the depth counter
    never came back down and every node after it was discarded:
    `sanitize('<p>before</p><input><p>after</p>')` returned `'<p>before</p>'`.
    The editor saves that string over the document, so the prose after a pasted
    form control was deleted on save, silently, and reported as a success.
    """
    fragment = f"<p>before</p><{tag} x><h2>title</h2><p>after</p>"
    cleaned = store.sanitize(fragment)
    assert store.text_of(cleaned) == "before\ntitle\nafter"
    assert f"<{tag}" not in cleaned
    # Both blocks survive as blocks, not as text run together.
    assert [block.tag for block in store.split_blocks(cleaned)] == ["p", "h2", "p"]


def test_a_void_tag_between_two_blocks_keeps_both_blocks(project):
    """The smallest reproduction: a `<meta>` at the top must not eat the `<h2>`."""
    cleaned = store.sanitize("<p>a</p><meta x><h2>t</h2>")
    assert cleaned == "<p>a</p>\n<h2>t</h2>"


@pytest.mark.parametrize("tag", VOID_DROP_TAGS)
def test_a_void_tag_inside_a_paragraph_is_a_word_boundary(project, tag):
    """A dropped leaf still separates the words on either side of it.

    Found in cross-verification: the void branch returned without `_space()`, so
    `<p>a<input>b</p>` came out as `<p>ab</p>` -- two words joined by an element
    the reader never sees. The `<div>` unwrap one branch below has always
    inserted the boundary for exactly this reason.
    """
    assert store.sanitize(f"<p>a<{tag}>b</p>") == "<p>a b</p>"


def test_a_self_closed_void_tag_is_a_word_boundary_too(project):
    """`<embed/>` takes the `handle_startendtag` path and must not double-space."""
    assert store.sanitize("<p>a<embed/>b</p>") == "<p>a b</p>"
    assert store.sanitize("<p>a<input />b</p>") == "<p>a b</p>"


def test_a_void_tag_between_blocks_does_not_add_a_stray_space(project):
    """The boundary is for words, not for blocks.

    Between two blocks the space lands in stray text, which `_normalise` drops
    and `_BlockReader` never turns into a paragraph -- but only if the boundary is
    a space at all, so the case is pinned rather than assumed.
    """
    assert store.sanitize("<p>a</p><input><p>b</p>") == "<p>a</p>\n<p>b</p>"
    assert store.sanitize("<p>a</p><embed><p>b</p>") == "<p>a</p>\n<p>b</p>"


def test_br_and_hr_keep_their_shape(project):
    """`br` and `hr` are void tags that are *not* dropped: nothing to insert."""
    assert store.sanitize("<p>a<br>b</p>") == "<p>a<br>b</p>"
    assert store.sanitize("<p>a</p><hr>") == "<p>a</p>\n<hr>"


@pytest.mark.parametrize("tag", ("embed", "input"))
def test_a_self_closed_void_tag_is_dropped_alone(project, tag):
    """`<embed/>` takes the `handle_startendtag` path and lands on the same rule."""
    cleaned = store.sanitize(f"<p>before</p><{tag}/><p>after</p>")
    assert cleaned == "<p>before</p>\n<p>after</p>"


def test_a_drop_tag_that_does_have_an_end_tag_still_drops_its_content(project):
    """The fix narrows drop mode to the void tags; it does not empty the set.

    `<form>` is the case that would regress if the leaf rule were applied to every
    member of `DROP_WITH_CONTENT`: its children are a document of their own and
    must go with it.
    """
    cleaned = store.sanitize("<p>keep</p><form><p>gone</p></form><p>also kept</p>")
    assert "gone" not in cleaned
    assert store.text_of(cleaned) == "keep\nalso kept"


#: The shapes both sanitizers answer to: the Python one writes the disk, the
#: window's (`app/src/docs.ts`) writes the DOM, and the file below is the only
#: place the two sets of expectations are written down once.
SHAPES_PATH = Path(__file__).resolve().parent.parent / "fixtures" / "doc_sanitizer_shapes.json"


def _shapes() -> list[dict]:
    return json.loads(SHAPES_PATH.read_text(encoding="utf-8"))


def test_the_sanitizer_answers_the_shapes_both_implementations_share(project):
    """The shared fixture, asserted on the Python side.

    The frozen schema is a top-level array of `{name, input, expected}` and the
    window's suite reads this same path, so the file is a contract rather than a
    snapshot of whatever this implementation happened to do today. Every expected
    string was generated by the sanitizer *after* the void-tag fix, and then
    audited by the test below -- generated is not the same as correct, and a
    fixture taken from a broken sanitizer would lock the bug in.
    """
    shapes = _shapes()
    assert shapes, "the shared fixture is empty"
    for shape in shapes:
        assert set(shape) == {"name", "input", "expected"}, shape.get("name")
        cleaned = store.sanitize(shape["input"])
        assert cleaned == shape["expected"], shape["name"]
        # Idempotence is the property autosave depends on: sanitizing what
        # sanitizing produced must not rewrite the document again.
        assert store.sanitize(cleaned) == cleaned, shape["name"]


def test_the_fixture_pins_the_void_boundary(project):
    """The three boundary shapes say *words separated*, not just "some string".

    An expectation is trustworthy when its content can be checked as well as its
    provenance: the element is gone, the words on either side are both there, and
    the text reads as two words (or two blocks). This is the case round 3's
    divergence was about -- the core inserting a boundary the window did not --
    so the fixture now states it in the forms the core actually produces.
    """
    boundary = {
        shape["name"]: shape
        for shape in _shapes()
        if shape["name"].startswith(("void input between", "self-closed input between"))
    }
    assert len(boundary) == 3, sorted(boundary)

    between_words = boundary["void input between words is a boundary"]
    assert between_words["expected"] == "<p>a b</p>"
    assert "input" not in between_words["expected"]
    assert store.text_of(between_words["expected"]) == "a b"

    closed = boundary["self-closed input between words is a boundary"]
    assert closed["expected"] == "<p>a b</p>"
    assert store.text_of(closed["expected"]) == "a b"

    # Between two blocks there is nothing to separate: the boundary lands in stray
    # text, which normalisation drops, so the expectation must show no space.
    between_blocks = boundary["void input between blocks adds no space"]
    assert between_blocks["expected"] == "<p>a</p>\n<p>b</p>"
    assert " " not in between_blocks["expected"].replace("\n", "")


class _AllowListAudit(HTMLParser):
    """Every tag and attribute in a fixture's expected string."""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.tags: list[str] = []
        self.attributes: list[tuple[str, str]] = []

    def handle_starttag(self, tag: str, attrs) -> None:
        self.tags.append(tag)
        self.attributes.extend((tag, name) for name, _ in attrs)

    def handle_startendtag(self, tag: str, attrs) -> None:
        self.handle_starttag(tag, attrs)


def test_every_expected_shape_obeys_the_allow_lists(project):
    """The fixture's expectations are checked, not merely recorded.

    What makes an expected string trustworthy is not that the sanitizer produced
    it -- that is what "current" means -- but that it contains nothing the
    allow-lists do not name: only block and inline tags, only `href` on an `<a>`,
    and nothing from `DROP_WITH_CONTENT`.
    """
    allowed = set(store.BLOCK_TAGS) | set(store.INLINE_TAGS)
    for shape in _shapes():
        audit = _AllowListAudit()
        audit.feed(shape["expected"])
        audit.close()
        unknown = set(audit.tags) - allowed
        assert not unknown, f"{shape['name']} kept {sorted(unknown)}"
        assert not (set(audit.tags) & set(store.DROP_WITH_CONTENT)), shape["name"]
        for tag, name in audit.attributes:
            assert (tag, name) == ("a", "href"), f"{shape['name']} kept {tag}[{name}]"


def test_text_breaks_between_list_items(project):
    """The reader's text puts each list item on its own line.

    This is the Python half of the word-count disagreement found in review: the
    window's `textOf` joins `<li>`s into one word, so the page header and the
    list row reported different counts for the same document. This side was
    already right and is pinned here so a future edit to `_TextReader` cannot
    quietly make it match the broken one.
    """
    assert store.text_of("<ul><li>alpha</li><li>beta</li></ul>") == "alpha\nbeta"
    assert store.text_of("<ol><li>one</li><li>two</li></ol>") == "one\ntwo"
    assert store.text_of("<ul><li>a<ul><li>b</li></ul></li></ul>") == "a\nb"


# --- blocks ----------------------------------------------------------------------


def test_a_document_is_its_top_level_blocks(project):
    """The numbering a model edits by, measured on a document with all of them."""
    doc = store.create_doc(
        "Plan",
        "<h2>Now</h2><p>One</p><ul><li>a</li><li>b</li></ul><blockquote>q</blockquote>",
    )
    blocks = store.split_blocks(store.read_doc(doc.path).html)
    assert [(block.index, block.tag) for block in blocks] == [
        (0, "h1"),
        (1, "h2"),
        (2, "p"),
        (3, "ul"),
        (4, "blockquote"),
    ]
    assert blocks[0].text == "Plan"
    assert blocks[3].text == "a\nb"


async def test_replacing_a_block_leaves_every_other_block_alone(project):
    """The surgical edit: what the model did not name cannot change."""
    doc = store.create_doc("Notes", "<p>one</p><p>two</p><p>three</p>")
    result = await call_tool(
        "doc_replace_block", path=doc.path, index=1, html="<p>second</p>"
    )
    assert result.status is ToolResultStatus.SUCCESS, result.error
    texts = [block.text for block in store.split_blocks(store.read_doc(doc.path).html)]
    assert texts == ["Notes", "second", "two", "three"]


async def test_inserting_before_the_end_puts_the_blocks_there(project):
    doc = store.create_doc("Notes", "<p>last</p>")
    result = await call_tool(
        "doc_insert", path=doc.path, index=1, html="<h2>Middle</h2><p>body</p>"
    )
    assert result.status is ToolResultStatus.SUCCESS, result.error
    tags = [block.tag for block in store.split_blocks(store.read_doc(doc.path).html)]
    assert tags == ["h1", "h2", "p", "p"]


async def test_appending_keeps_the_title_and_adds_to_the_end(project):
    doc = store.create_doc("Report")
    await call_tool("doc_append", path=doc.path, html="<h2>Summary</h2><p>It grew.</p>")
    read = store.read_doc(doc.path)
    assert read.title == "Report"
    assert store.split_blocks(read.html)[-1].text == "It grew."


async def test_an_out_of_range_block_is_refused_with_its_own_sentence(project):
    """A wrong index is the model's mistake, and it has to be told which one.

    The refusal names how many blocks there are, because "no block 9" without
    that number is a message the model can only answer by guessing.
    """
    doc = store.create_doc("Notes", "<p>one</p>")
    result = await call_tool("doc_replace_block", path=doc.path, index=9, html="<p>x</p>")
    assert result.status is ToolResultStatus.ERROR
    assert "2 blocks" in (result.error or "")
    assert "9" in (result.error or "")


async def test_removing_a_block_removes_exactly_one(project):
    doc = store.create_doc("Notes", "<p>one</p><p>two</p>")
    await call_tool("doc_remove_block", path=doc.path, index=1)
    assert [block.text for block in store.split_blocks(store.read_doc(doc.path).html)] == [
        "Notes",
        "two",
    ]


# --- text and titles -------------------------------------------------------------


async def test_a_rename_reaches_the_words_and_not_the_markup(project):
    """`doc_replace_text` on a document whose match is inside formatting."""
    doc = store.create_doc("Notes", "<p>The <strong>acorn</strong> project ships.</p>")
    result = await call_tool(
        "doc_replace_text", path=doc.path, find="acorn", replace="oak"
    )
    assert result.status is ToolResultStatus.SUCCESS, result.error
    html = store.read_doc(doc.path).html
    assert "<strong>oak</strong>" in html
    assert "acorn" not in html


async def test_a_rename_that_matches_nothing_says_so(project):
    """A no-op is a failure the model can correct, not a success it will believe."""
    doc = store.create_doc("Notes", "<p>body</p>")
    result = await call_tool("doc_replace_text", path=doc.path, find="absent", replace="x")
    assert result.status is ToolResultStatus.ERROR
    assert "absent" in (result.error or "")


async def test_the_title_is_the_first_heading(project):
    """One place the name lives, so the two cannot disagree."""
    doc = store.create_doc("First name")
    assert store.read_doc(doc.path).title == "First name"
    await call_tool("doc_set_title", path=doc.path, title="Second name")
    read = store.read_doc(doc.path)
    assert read.title == "Second name"
    assert store.split_blocks(read.html)[0].html == "<h1>Second name</h1>"


async def test_a_title_is_added_to_a_document_that_has_none(project):
    """A pasted page can have no heading, and retitling must not delete prose."""
    doc = store.create_doc("Temporary", "<p>prose only</p>")
    store.save_doc(doc.path, "<p>prose only</p>")
    await call_tool("doc_set_title", path=doc.path, title="Named")
    blocks = store.split_blocks(store.read_doc(doc.path).html)
    assert blocks[0].tag == "h1"
    assert blocks[0].text == "Named"
    assert blocks[-1].text == "prose only"


# --- revisions -------------------------------------------------------------------


def test_a_save_records_what_it_replaced(project):
    doc = store.create_doc("Notes", "<p>one</p>")
    store.save_doc(doc.path, "<p>two</p>")
    versions = store.revisions_for(doc.path)
    assert len(versions) == 1
    assert "one" in versions[0].html
    assert versions[0].source == "user"


def test_a_save_that_changes_nothing_is_not_a_revision(project):
    """Autosave must not fill the ring with copies of the same text."""
    doc = store.create_doc("Notes", "<p>one</p>")
    store.save_doc(doc.path, "<p>two</p>")
    store.save_doc(doc.path, "<p>two</p>")
    assert len(store.revisions_for(doc.path)) == 1


def test_undo_puts_the_previous_text_back_and_can_itself_be_undone(project):
    """The page's Undo button, twice: a restore is a write like any other."""
    doc = store.create_doc("Notes", "<p>original</p>")
    store.save_doc(doc.path, "<p>agent wrote this</p>", source="agent")
    restored = store.restore_revision(doc.path)
    assert "original" in restored.html
    assert restored.revisions[0].source == "restore"
    back = store.restore_revision(doc.path)
    assert "agent wrote this" in back.html


def test_the_ring_is_bounded(project):
    """A long session cannot grow the history without limit."""
    doc = store.create_doc("Notes", "<p>0</p>")
    for index in range(store.HISTORY_DEPTH + 5):
        store.save_doc(doc.path, f"<p>{index}</p>")
    assert len(store.revisions_for(doc.path)) == store.HISTORY_DEPTH


def test_history_count_is_retention_not_a_lifetime_tally(project):
    """Forty-two writes report 40, and that is the field's meaning.

    `history_count` is what the ring still holds, so it is also what Undo can
    step through. A counter of writes since creation would report 42 and tell a
    reader that ten edits they can no longer reach once existed -- a number that
    is true and useless, next to one that is the truth of the surface.
    """
    doc = store.create_doc("Counts")
    for index in range(42):
        store.save_doc(doc.path, f"<p>edit {index}</p>")
    reply = store.read_doc(doc.path).to_dict()
    assert reply["history_count"] == store.HISTORY_DEPTH == 40
    assert reply["history_count"] == len(store.revisions_for(doc.path))
    # The distinction made concrete: 42 writes happened, 40 are retained.
    assert reply["history_count"] < 42


def _held() -> int:
    """Every byte the rings are holding, summed independently of the counter."""
    return sum(
        revision.size
        for ring in store._HISTORY.values()
        for revision in ring
    )


def test_the_ring_is_bounded_by_bytes_as_well_as_by_versions(project, monkeypatch):
    """Forty versions of a big document is forty documents' worth of memory.

    Count alone does not bound anything a user would notice: the ring used to
    keep 40 copies of whatever it was told to keep, so one megabyte of writing
    could retain 40 MB for the rest of the session. The per-document budget
    evicts oldest-first and the counter stays true to what is actually held.
    """
    monkeypatch.setattr(store, "HISTORY_BYTES_PER_DOC", 900)
    doc = store.create_doc("Bytes")
    for index in range(6):
        store.save_doc(doc.path, f"<p>{'y' * 300}{index}</p>")
    held = store.revisions_for(doc.path)
    assert len(held) < 6, "the byte budget did not evict anything"
    assert len(held) >= 1, "the budget evicted the version the user needs"
    assert sum(revision.size for revision in held) <= 900
    assert store.history_bytes() == _held()


def test_the_total_history_budget_holds_across_documents(project, monkeypatch):
    """The ceiling is the session's, not one document's: this is what stops
    a project of many documents from retaining gigabytes while nobody looks."""
    monkeypatch.setattr(store, "HISTORY_BYTES_TOTAL", 1200)
    first = store.create_doc("First")
    second = store.create_doc("Second")
    for index in range(4):
        store.save_doc(first.path, f"<p>{'a' * 300}{index}</p>")
        store.save_doc(second.path, f"<p>{'b' * 300}{index}</p>")
    assert store.history_bytes() <= 1200
    assert store.history_bytes() == _held()
    # Eviction is oldest-first across the session, so neither document is wiped
    # to make room for the other.
    assert store.revisions_for(first.path)
    assert store.revisions_for(second.path)


def test_deleting_a_document_returns_its_bytes_to_the_budget(project):
    """A delete that left the bytes counted would strand room nobody can reclaim."""
    doc = store.create_doc("Gone", "<p>one</p>")
    store.save_doc(doc.path, "<p>two</p>")
    assert store.history_bytes() > 0
    try:
        store.delete_doc(doc.path)
    except store.DocError as exc:  # no recycle bin on this machine
        pytest.skip(str(exc))
    assert store.history_bytes() == 0


def test_a_create_cannot_exceed_the_ceiling(project):
    """The cap used to live on the save path only, so one create walked past it.

    `MAX_DOC_BYTES` is what keeps a document inside what a provider will accept
    and what the window can move across a pipe. `save_doc` enforced it and
    `create_doc` did not, which meant a single tool call could produce a document
    every later save would struggle with.
    """
    body = "<p>" + ("x" * (store.MAX_DOC_BYTES + 1)) + "</p>"
    with pytest.raises(store.DocError) as failure:
        store.create_doc("Oversized", body)
    assert "MB limit" in str(failure.value)
    # And nothing was left behind: not the document, not the folder.
    assert list(project.rglob("*.html")) == []
    assert not (project / "docs").exists()


async def test_the_create_tool_reports_an_oversized_body_rather_than_writing(project):
    """The tool answers in the model's language, and the project stays untouched."""
    body = "<p>" + ("x" * (store.MAX_DOC_BYTES + 1)) + "</p>"
    result = await call_tool("doc_create", title="Huge", body=body)
    assert result.status is ToolResultStatus.ERROR
    assert "MB limit" in (result.error or "")
    assert list(project.rglob("*.html")) == []


def test_chars_counts_the_bytes_the_cap_counts(project):
    """`chars` is UTF-8 bytes, because that is the unit `MAX_DOC_BYTES` refuses.

    A count in codepoints and a cap in bytes are two honest names for different
    measures, and the mismatch only bites in one direction: a document of `é` and
    emoji can report a comfortable character count and still be refused. The
    number a user sees should be the number the limit is expressed in.
    """
    doc = store.create_doc("Bytes", "<p>café 🙂</p>")
    reply = store.read_doc(doc.path).to_dict()
    assert reply["chars"] == len(reply["html"].encode("utf-8"))
    assert reply["chars"] > len(reply["html"]), "the sample is not multibyte"

    row = next(summary for summary in store.list_docs() if summary.path == doc.path)
    assert row.chars == reply["chars"], "the list row and the head disagree"


def test_the_size_a_user_sees_is_the_size_the_cap_refuses(project):
    """Half a million `é` is a million bytes: under the cap, twice the codepoints.

    The refused write is the same measure one step further -- the sentence the
    user gets names the byte figure the reply was already reporting.
    """
    body = "<p>" + ("é" * 500_000) + "</p>"
    doc = store.create_doc("Wide", body)
    reply = store.read_doc(doc.path).to_dict()
    assert len(reply["html"]) < 520_000, "codepoints are not what is being counted"
    assert 999_000 <= reply["chars"] <= store.MAX_DOC_BYTES

    over = "<p>" + ("é" * (store.MAX_DOC_BYTES // 2 + 1)) + "</p>"
    with pytest.raises(store.DocError) as failure:
        store.save_doc(doc.path, over)
    assert "That is 1.0 MB" in str(failure.value)
    assert len(over.encode("utf-8")) > store.MAX_DOC_BYTES > len(over)


def test_undoing_nothing_is_refused(project):
    doc = store.create_doc("Notes")
    with pytest.raises(store.DocError) as failure:
        store.restore_revision(doc.path)
    assert "Nothing to undo" in str(failure.value)


# --- the boundary ----------------------------------------------------------------


async def test_a_document_cannot_be_read_outside_the_project(project):
    """A document path is a project path, and `confine` is the same rule."""
    (project.parent / "secret.html").write_text("<p>OUTSIDE</p>", encoding="utf-8")
    result = await call_tool("doc_read", path="../secret.html")
    assert result.status is ToolResultStatus.ERROR
    assert "escape" in (result.error or "").lower()


async def test_a_document_cannot_be_written_outside_the_project(project):
    doc = store.create_doc("Notes")
    result = await call_tool("doc_append", path="../planted.html", html="<p>x</p>")
    assert result.status is ToolResultStatus.ERROR
    assert not (project.parent / "planted.html").exists()
    assert doc.path.startswith("docs/")


def test_saving_a_non_document_is_refused(project):
    """The suffix is part of what a document is: a source file is not one."""
    (project / "app.py").write_text("print('hi')\n", encoding="utf-8")
    with pytest.raises(store.DocError) as failure:
        store.save_doc("app.py", "<p>not a document</p>")
    assert "Not a document" in str(failure.value)


def test_documents_live_in_the_docs_folder_and_are_named_after_their_title(project):
    doc = store.create_doc("Q3 Report: Revenue & Costs")
    assert doc.path == "docs/q3-report-revenue-costs.html"
    assert (project / "docs" / "q3-report-revenue-costs.html").is_file()


def test_two_documents_with_one_title_get_two_files(project):
    first = store.create_doc("Plan")
    second = store.create_doc("Plan")
    assert first.path != second.path
    assert second.path.startswith("docs/plan-")


# --- the agent's tools -----------------------------------------------------------


def test_the_tools_and_the_window_see_the_same_documents(project):
    """One store, two callers: what the editor saved is what `doc_read` returns."""
    created = replies_of(
        drive(
            [
                {"id": 1, "method": "docs.create", "params": {"title": "Shared"}},
            ]
        )
    )[1]
    drive(
        [
            {
                "id": 2,
                "method": "docs.save",
                "params": {"path": created["path"], "html": "<h1>Shared</h1><p>from the editor</p>"},
            }
        ]
    )
    result = asyncio.run(call_tool("doc_read", path=created["path"]))
    assert result.status is ToolResultStatus.SUCCESS
    assert "from the editor" in str(result.output)
    listed = store.list_docs()
    assert [row.path for row in listed] == [created["path"]]


async def test_reading_a_document_shows_the_markup_a_rewrite_has_to_keep(project):
    """The block number is the handle; the markup is what it points at.

    A model shown only the words rewrites the block as words, and the emphasis
    and the link inside it are gone by an edit that looks right in the reply.
    """
    doc = store.create_doc(
        "Format",
        "<p>Ship <strong>it</strong> to <a href='https://example.com'>the page</a>.</p>",
    )
    result = await call_tool("doc_read", path=doc.path)
    assert result.status is ToolResultStatus.SUCCESS, result.error
    output = str(result.output)
    assert "[0] h1: <h1>Format</h1>" in output
    assert (
        '[1] p: <p>Ship <strong>it</strong> to <a href="https://example.com">the page</a>.</p>'
        in output
    )
    # One line per block, index and tag first, so the numbering still reads as
    # the list of handles it is.
    for line in output.splitlines()[1:]:
        assert re.match(r"^\[\d+\] [a-z0-9]+: <", line), line


async def test_a_block_rewrite_keeps_the_marks_it_was_shown(project):
    """End to end: read the markup, replace the block with it, lose nothing."""
    doc = store.create_doc("Keep", "<p>Ship <strong>it</strong> now.</p>")
    read = await call_tool("doc_read", path=doc.path)
    block = [line for line in str(read.output).splitlines() if line.startswith("[1] ")][0]
    markup = block.split(": ", 1)[1].replace("now.", "today.")
    result = await call_tool("doc_replace_block", path=doc.path, index=1, html=markup)
    assert result.status is ToolResultStatus.SUCCESS, result.error
    assert store.read_doc(doc.path).html.endswith("<p>Ship <strong>it</strong> today.</p>")


async def test_a_document_edit_announces_itself_on_the_session_bus(project):
    """`doc.changed` is what redraws the page mid-turn, so it is asserted here.

    Emitted on the *session's* bus rather than the process-wide one: a window
    subscribes to the session it is showing, and an event on the default bus
    would be a change nothing hears.
    """
    session = AgentSession(bus=EventBus())
    seen: list = []
    session.bus.subscribe(seen.append)
    doc = store.create_doc("Notes")

    with use_context(session=session):
        result = await call_tool("doc_append", path=doc.path, html="<p>added</p>")

    assert result.status is ToolResultStatus.SUCCESS, result.error
    changed = [event for event in seen if event.type is EventType.DOC_CHANGED]
    assert changed, "no doc.changed event reached the session bus"
    assert changed[0].payload["path"] == doc.path
    assert changed[0].payload["source"] == "agent"


async def test_reading_a_document_needs_no_confirmation_and_writing_one_does():
    """The gate, stated where the flags are: the same line `read` and `write` hold."""
    for name in ("doc_list", "doc_read"):
        tool = tool_registry.get(name)
        assert tool is not None, name
        assert tool.destructive is False, name
        assert tool.requires_confirmation is False, name
    for name in (
        "doc_append",
        "doc_insert",
        "doc_replace_block",
        "doc_remove_block",
        "doc_replace_text",
        "doc_set_title",
        "doc_delete",
    ):
        tool = tool_registry.get(name)
        assert tool is not None, name
        assert tool.destructive is True, name
        assert tool.requires_confirmation is True, name
    assert tool_registry.get("doc_create").destructive is False


async def test_every_document_tool_reports_an_error_rather_than_raising(project):
    """A tool that raises is a turn that dies; these answer in the model's language."""
    for name in (
        "doc_read",
        "doc_append",
        "doc_insert",
        "doc_replace_block",
        "doc_remove_block",
        "doc_replace_text",
        "doc_set_title",
        "doc_delete",
    ):
        arguments: dict = {"path": "docs/missing.html"}
        properties = (tool_registry.get(name).parameters or {}).get("properties", {})
        if "html" in properties:
            arguments["html"] = "<p>x</p>"
        if "index" in properties:
            arguments["index"] = 0
        if "find" in properties:
            arguments.update(find="a", replace="b")
        if "title" in properties:
            arguments["title"] = "x"
        result = await call_tool(name, **arguments)
        assert result.status is ToolResultStatus.ERROR, name
        assert result.error, name


async def test_deleting_a_document_leaves_the_rest_listed(project):
    keep = store.create_doc("Keep")
    gone = store.create_doc("Gone")
    result = await call_tool("doc_delete", path=gone.path)
    # `send2trash` is not installed on every machine; a machine without it must
    # fail honestly rather than unlink the file.
    if result.status is ToolResultStatus.SUCCESS:
        assert [row.path for row in store.list_docs()] == [keep.path]
        assert not (project / gone.path).exists()
    else:
        assert "send2trash" in (result.error or "")
        assert (project / gone.path).exists()


# --- the window's RPC ------------------------------------------------------------


def test_the_document_methods_answer_through_the_stdio_server(project):
    """The seam the window actually uses, end to end.

    Create, list, read, save, undo and delete in one session, so the reply shapes
    are the ones `docs.ts` parses rather than the ones this test hoped for.
    """
    frames = drive(
        [
            {"id": 1, "method": "docs.create", "params": {"title": "RPC"}},
        ]
    )
    created = replies_of(frames)[1]
    path = created["path"]
    assert path == "docs/rpc.html"
    assert created["title"] == "RPC"

    replies = replies_of(
        drive(
            [
                {"id": 2, "method": "docs.list", "params": {}},
                {"id": 3, "method": "docs.read", "params": {"path": path}},
                {
                    "id": 4,
                    "method": "docs.save",
                    "params": {"path": path, "html": "<h1>RPC</h1><p>written by hand</p>"},
                },
                {"id": 8, "method": "docs.history", "params": {"path": path}},
                {"id": 5, "method": "docs.undo", "params": {"path": path}},
                {"id": 6, "method": "docs.delete", "params": {"path": path}},
                {"id": 7, "method": "docs.list", "params": {}},
            ]
        )
    )
    assert [row["path"] for row in replies[2]["docs"]] == [path]
    assert replies[3]["title"] == "RPC"
    assert "written by hand" in replies[4]["html"]
    assert replies[4]["latest_revision"]["source"] == "user"
    assert replies[4]["history_count"] == 1
    # The history is its own read, and it is the only reply that carries html
    # for a superseded version.
    assert replies[8]["path"] == path
    assert replies[8]["revisions"][0]["source"] == "user"
    assert "<h1>RPC</h1>" in replies[8]["revisions"][0]["html"]
    assert replies[5]["html"] == "<h1>RPC</h1>"
    assert replies[5]["latest_revision"]["source"] == "restore"
    assert replies[6]["deleted"] == path
    assert replies[7]["docs"] == []


def test_the_save_reply_is_the_head_and_grows_with_the_page_not_the_history(project):
    """The wire contract, measured: a full ring must not ride on every save.

    The reply used to carry every superseded version with its html, and then a
    second copy of the page as derived `text`. A 24 KB document with forty
    versions answered each autosave with a megabyte and then with twice the
    document. The head is the page plus metadata, so its size is a property of
    the document and of nothing else.
    """
    body = "<p>" + ("word " * 40) + "</p>"
    doc = store.create_doc("Cost", "\n".join([body] * 120))
    for index in range(store.HISTORY_DEPTH + 2):
        store.save_doc(doc.path, doc.html + f"<p>edit {index}</p>")

    reply = store.read_doc(doc.path).to_dict()
    assert "revisions" not in reply, "the head still carries the ring"
    assert "text" not in reply, "the head still carries the derived text"
    assert reply["history_count"] == store.HISTORY_DEPTH
    assert reply["latest_revision"]["source"] == "user"
    # The exact contract, in the contract's order.
    assert list(reply) == [
        "path",
        "title",
        "html",
        "chars",
        "words",
        "updated_at",
        "history_count",
        "latest_revision",
    ]
    assert set(reply["latest_revision"]) == {"id", "at", "source", "title"}

    encoded = len(json.dumps(reply).encode("utf-8"))
    document = len(reply["html"].encode("utf-8"))
    print(f"reply {encoded} bytes for a {document}-byte document "
          f"({encoded / document:.2f}x); was {store.HISTORY_DEPTH} revisions inline")
    # The page plus a few dozen bytes of metadata: anything near 2x means the
    # derived text is back on the wire.
    assert encoded < document * 1.05 + 1024


def test_the_history_read_returns_every_version_with_its_html(project):
    """`docs.history` is where the ring lives now, newest first."""
    doc = store.create_doc("Notes", "<p>one</p>")
    store.save_doc(doc.path, "<p>two</p>", source="agent")
    history = replies_of(
        drive([{"id": 1, "method": "docs.history", "params": {"path": doc.path}}])
    )[1]
    assert history["path"] == doc.path
    assert len(history["revisions"]) == 1
    assert history["revisions"][0]["source"] == "agent"
    assert "<p>one</p>" in history["revisions"][0]["html"]
    # A document with nothing superseded answers with an empty list, not an error.
    fresh = store.create_doc("Fresh")
    empty = replies_of(
        drive([{"id": 2, "method": "docs.history", "params": {"path": fresh.path}}])
    )[2]
    assert empty == {"path": fresh.path, "revisions": []}


def test_the_history_method_refuses_an_unknown_document(project):
    errors = errors_of(
        drive([{"id": 1, "method": "docs.history", "params": {"path": "docs/nope.html"}}])
    )
    assert "docs/nope.html" in errors[1]


def test_a_document_method_refuses_an_unknown_path_with_a_sentence(project):
    errors = errors_of(
        drive([{"id": 1, "method": "docs.read", "params": {"path": "docs/nope.html"}}])
    )
    assert "docs/nope.html" in errors[1]


def test_listing_documents_with_no_project_is_an_empty_list_rather_than_a_crash(project, monkeypatch):
    """The window asks on boot, before a folder may have been chosen."""
    monkeypatch.setattr(folder_manager, "_current_folder", None)
    replies = replies_of(drive([{"id": 1, "method": "docs.list", "params": {}}]))
    assert replies[1] == {"docs": []}


def test_an_html_fragment_arriving_from_the_window_is_sanitized_before_it_is_stored(project):
    """The RPC is a boundary too: a window is not a trusted writer either."""
    created = replies_of(
        drive([{"id": 1, "method": "docs.create", "params": {"title": "Guard"}}])
    )[1]
    replies_of(
        drive(
            [
                {
                    "id": 2,
                    "method": "docs.save",
                    "params": {
                        "path": created["path"],
                        "html": "<h1>Guard</h1><script>alert(1)</script><p>ok</p>",
                    },
                }
            ]
        )
    )
    stored = (project / created["path"]).read_text(encoding="utf-8")
    assert "script" not in stored.lower()
    assert "<p>ok</p>" in stored

def test_the_build_prompt_says_documents_exist(project):
    """A tool the model is never told about is a tool it will not reach for.

    The tools' own descriptions say *how* to edit a document; what a prompt has
    to say is *when* -- otherwise "write me a report" comes back as a Markdown
    file, which is the one outcome this workspace was built to replace.
    """
    from tonyagent.core.modes import get_mode

    build = get_mode("build").system_prompt
    assert "docs/" in build
    assert "doc_" in build
    assert "doc_replace_block" in build
    # Mission writes documents too, and a long run that ends with the wrong
    # kind of file has missed its objective.
    assert "docs/" in get_mode("mission").system_prompt
    # Plan may read a document but cannot write one, so its prompt promises
    # neither -- a mode whose prompt and allow-list disagree is worse than
    # either alone.
    assert "doc_replace_block" not in get_mode("plan").system_prompt
