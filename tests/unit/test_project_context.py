"""The project a turn resolves against, and the folder it leaves behind.

`folder_manager` used to have one folder for the process: whichever the window
opened last. These are the two properties that replace it -- a code path
resolves inside its own conversation's project, and the process's last choice
is back when it ends -- plus the one that makes them safe to run side by side:
a ContextVar is per task, not per process.
"""

import asyncio
import io
from pathlib import Path

from tonyagent.core.events import EventBus
from tonyagent.core.session import AgentSession
from tonyagent.docs import store
from tonyagent.folder import folder_manager
from tonyagent.headless.server import StdioServer
from tonyagent.providers import ChatCompletionChunk
from tonyagent.tools import workspace


def _folders(tmp_path: Path) -> tuple[Path, Path]:
    base = tmp_path / "base"
    other = tmp_path / "other"
    base.mkdir()
    other.mkdir()
    return base, other


def _restore(previous: Path | None) -> None:
    if previous is not None:
        folder_manager.set_folder(previous)


def _server() -> StdioServer:
    return StdioServer(AgentSession(bus=EventBus()), io.StringIO(""), io.StringIO())


class _ProbeProvider:
    """A provider that records the folder it was called in and says nothing."""

    model = "probe-model"

    def __init__(self, seen: list) -> None:
        self.seen = seen

    def estimate_tokens(self, messages) -> int:
        return 1

    async def chat_completion(self, messages=None, tools=None, tool_choice=None,
                              stream=False, **kw):
        self.seen.append(folder_manager.current_folder)

        async def gen():
            yield ChatCompletionChunk(finish_reason="stop")

        return gen()


# --- the context itself ----------------------------------------------------
def test_the_active_project_wins_over_the_last_folder(tmp_path):
    """The one read every tool makes follows `using`, not the window's pick."""
    base, other = _folders(tmp_path)
    previous = folder_manager.current_folder
    try:
        folder_manager.set_folder(base)
        with folder_manager.using(other):
            assert folder_manager.current_folder == other.resolve()
            # The boundary file and search tools resolve through.
            assert workspace.project_root() == other.resolve()
            (other / "f.txt").write_text("x", encoding="utf-8")
            assert workspace.confine("f.txt") == other.resolve() / "f.txt"
            # The Docs workspace is the same question through a second door.
            assert store.docs_dir() == other.resolve() / "docs"
        assert folder_manager.current_folder == base.resolve()
    finally:
        _restore(previous)


def test_a_nested_block_restores_the_outer_one(tmp_path):
    first, second = _folders(tmp_path)
    with folder_manager.using(first):
        with folder_manager.using(second):
            assert folder_manager.current_folder == second.resolve()
        assert folder_manager.current_folder == first.resolve()


def test_an_empty_project_keeps_the_one_in_force(tmp_path):
    """A subagent is built with no project of its own and must inherit."""
    other = tmp_path / "other"
    other.mkdir()
    with folder_manager.using(other):
        with folder_manager.using(""):
            assert folder_manager.current_folder == other.resolve()


async def test_two_tasks_do_not_see_each_others_project(tmp_path):
    """The ContextVar's whole point: a batch runs as concurrent tasks."""
    first, second = _folders(tmp_path)
    seen: dict[str, Path | None] = {}

    async def work(name: str, path: Path) -> None:
        with folder_manager.using(path):
            # Let the sibling run while this block is still open.
            await asyncio.sleep(0)
            seen[name] = folder_manager.current_folder

    await asyncio.gather(work("first", first), work("second", second))
    assert seen == {"first": first.resolve(), "second": second.resolve()}


# --- a turn -----------------------------------------------------------------
async def test_a_turn_resolves_in_its_conversations_project(tmp_path):
    """The session publishes its own project for the turn, not the window's."""
    base, other = _folders(tmp_path)
    previous = folder_manager.current_folder
    try:
        folder_manager.set_folder(base)
        seen: list = []
        session = AgentSession(bus=EventBus())
        session.provider = _ProbeProvider(seen)
        session.project = str(other)
        await session.run_turn("Hi")
        assert seen == [other.resolve()]
    finally:
        _restore(previous)


# --- the server ---------------------------------------------------------------
def test_a_request_resolves_against_the_window_project(tmp_path):
    base, other = _folders(tmp_path)
    previous = folder_manager.current_folder
    try:
        folder_manager.set_folder(base)
        server = _server()
        server.project = str(other)
        seen: list = []
        server._handlers["probe"] = (
            lambda params: seen.append(folder_manager.current_folder) or "ok"
        )
        server._dispatch({"id": 1, "method": "probe"})
        assert seen == [other.resolve()]
        # And the process folder is untouched outside the request.
        assert folder_manager.current_folder == base.resolve()
    finally:
        _restore(previous)


async def test_an_async_handler_keeps_the_project_across_its_await(tmp_path):
    """The context has to be re-entered where the coroutine is awaited."""
    base, other = _folders(tmp_path)
    previous = folder_manager.current_folder
    try:
        folder_manager.set_folder(base)
        server = _server()
        server.project = str(other)
        seen: list = []

        async def probe(params):
            seen.append(folder_manager.current_folder)
            await asyncio.sleep(0)
            seen.append(folder_manager.current_folder)
            return "ok"

        server._handlers["probe"] = probe
        server._dispatch({"id": 1, "method": "probe"})
        await server._drain_pending()
        assert seen == [other.resolve(), other.resolve()]
    finally:
        _restore(previous)


def test_a_replacement_session_learns_the_project():
    server = _server()
    server.project = "D:/work/api"
    replacement = AgentSession(bus=EventBus())
    server._attach_session(replacement)
    assert replacement.project == "D:/work/api"
