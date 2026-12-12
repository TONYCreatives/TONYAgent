# Multi-project

**Goal:** one window, several projects live at once -- each conversation/tab
bound to its own project folder, with the tools, sandbox, trust and locking
following that conversation instead of whichever chat was opened last.

The architecture was single-project by construction, not by accident: one
`folder_manager`, one `SandboxManager`, one `AgentSession`, one `project` in the
window. This document is the map and the order of the passes.

## The invariant

**A conversation owns its project.** The process keeps *defaults* -- the folder
a new chat starts in, the last one the user picked -- but every code path that
resolves a path does it for one conversation's project, and a running turn keeps
its own even after the window moves to another chat.

## Where the single project lives today

Core:
- `folder/manager.py` -- `folder_manager` singleton, `current_folder` read by
  every tool; restored from `config.toml [folder] current` at import.
- `tools/workspace.py` -- the boundary for file/search/shell/docs paths.
- `headless/server.py` -- `self.project`, `_bind_project` moves the global
  folder on create/switch/move/sandbox.start; `files.*`, `docs.*`, `search` take
  no project at all.
- `sandbox/__init__.py` + `sandbox/base.py` -- one manager, one local runtime,
  one isolating backend; `ensure_local` stops and re-points on folder change.
- `core/session.py` -- the session had no project of its own.
- `tools/orchestrator.py` -- trust keyed by path (already multi-project friendly,
  in memory only).

Window:
- `app/src/App.tsx` -- one `project` state; `conversations.switch` returns a
  project the window ignores.
- `app/src/ConversationList.tsx` -- `rowsForFolder` filters to one folder (it
  used to group by project; `groupByProject` was deleted in `5093acb`).
- `config.toml [folder] current/recent` -- the only remembered project.
- The window host (`window/bridge.py`) confines `open_path` against its own
  process-global folder, which is a *second process* and can disagree.

## Phases

### Phase 1 -- project context in the core (done)
- `folder_manager.using(path)` -- a `ContextVar`; `current_folder` reads it
  first, the process folder second. Every existing tool follows with no rewiring
  (the "move the folder into ToolContext" pass `tools/context.py` describes).
- `AgentSession.project` -- published around `_run_turn`, so a turn's tools,
  tool tasks, subagent turns and event callbacks resolve in its conversation's
  project. A child inherits and an empty project is a no-op.
- `StdioServer`: `session.project` kept in step on every bind/attach; each
  request dispatched inside `folder_manager.using(self.project)`, with async
  handlers re-entered at the await (`_in_project`).
- Startup adopts the restored conversation's project instead of the last
  folder's -- the mismatch that re-filed a chat under the wrong project on its
  next turn.
- Tests: `tests/unit/test_project_context.py`.

### Phase 2 -- one project per conversation, not per process
- `_bind_project` stops writing `config.toml` on every chat switch: the file
  records the last *explicit* pick (`sandbox.start` with a path, the folder
  button), not the last conversation clicked. Keep the recent list.
- Window host: give `open_path` the project the window is showing (the bridge
  is a separate process; its own `folder_manager` restore is stale by design).
- Locking: `FolderManager.lock` has no callers today. When turns get busy
  guards, make the lock per project (a dict keyed by resolved path) rather than
  one flag.

### Phase 3 -- sandbox per project
- Replace the `SandboxManager` singleton with a registry keyed by project:
  one cheap local runtime per project (it is in-process), at most one
  isolating backend alive (a Docker container is named `tonyagent-sandbox`);
  starting another stops the previous deliberately instead of leaking it.
- `start_sandbox(path)` asks the registry for that project's runtime.
- The local runtime already re-points `module.WORKSPACE`; keyed instances remove
  the stop/restart churn on every switch.

### Phase 4 -- the window (started)
- [x] Sidebar groups conversations by project (`groupByProject`, recovered from
  `5093acb`), the active project's group pinned first and chats with no project
  under their own header -- not dropped.
- [x] Adopt the `project` that `conversations.switch` already returns: a tab
  carries its conversation, the conversation carries the project, so Code /
  Docs / Search follow the active tab rather than a window-wide value.
- [ ] Stop moving the open chat when the folder changes (`chooseFolder`). It
  still re-files the open chat, which is consistent while `project` is the open
  chat's project, but is a surprise once the list groups everything.
- [ ] Launchpad recent chats: left showing every project for now -- it is a way
  into another project from the start screen. Decide whether that stays.
- [ ] Persist open tabs (and their projects) instead of one `folder.current`
  deciding what a launch restores.
- [ ] The project block as a picker over `recent` (`config.toml` already keeps
  the list; today only the CLI TUI shows it).

### Phase 5 -- parallel turns (optional, only if wanted)
The server is serial today: one line, dispatch, drain, next. Several projects
"live" means several conversations open and switching instantly, not two turns
streaming at once. Parallel turns need one `Session` per conversation and a
dispatch that spawns tasks instead of awaiting inline; the event stream already
carries conversation ids. Do this only after 1-4, and only if the product needs
it.

## Risks to keep in view

- `docs/store.py` keeps its revision history in a process-wide dict keyed by
  *project-relative* path, so two projects' `docs/plan.html` share one history
  ring and byte budget. Key it by absolute path before Docs goes multi-project.
- `core/task_state.py`, `core/user_io.py`, the orchestrator's `_mode` /
  `_permission` are process globals with the same one-at-a-time assumption.
- The session can be abandoned mid-turn (`conversations.switch` has no busy
  guard and does not cancel the old turn). Phase 1 stops its tools from
  following the switch; a busy guard is still the real fix.
