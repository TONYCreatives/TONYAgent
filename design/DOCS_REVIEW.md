# The Docs workspace — a review

**What this is.** An audit of `b48b9a1` ("Add the Docs workspace: a page the
agent writes in"), read against its own stated intent in `NEXT_SESSION.md:371`.
No product code was changed. Every claim below is read from the tree at that
commit or measured by a read-only probe in
`C:\Users\iig2y\AppData\Local\hermes\cache\scratch` (the probes and their output
are reproduced in §5).

**Verdict, in one paragraph.** The design is better than the implementation
deserves: "a document is a file in `docs/`, so the tools, grep, git and the
editor already reach it" is the right call, made for the right reason, and it
buys a real capability — an agent that edits a document by block number instead
of re-emitting it. But the two places where the feature meets reality, the
sanitizer and the editable surface, disagree with each other about what a
document is, and both disagreements are silent. On the way to disk, a document
that carries one void element (`<input>`, `<meta>`, `<link>`, `<embed>`,
`<source>`, `<area>`, `<base>`, `<frame>`) loses **everything after it** — the
rest of the page is deleted by the sanitizer, not by the user. On the way to the
screen, the echo guard that is supposed to keep a save from rewriting the page
under the caret only fires when the core's normalized markup happens to be
byte-identical to what the browser emitted, which it is not after pressing Enter
or applying bold — so the caret jumps to the top of the page and the browser's
undo stack is destroyed on the next autosave. Both are small, local fixes in
code that already exists. Neither is caught by any of the 34 Python tests or the
31 TypeScript ones, because both live in the seam those tests stub out.

---

## 1. What it is

### 1.1 Storage, and why a file

A document is an HTML **fragment** — a body with no `<html>` around it — stored
as one `.html` file per document under `docs/` in the project folder
(`store.py:3-8`, `DOCS_DIR = "docs"` at `store.py:53`,
`EXTENSION = ".html"` at `store.py:65`). The stated reason (`store.py:5-8`) is
that the file tools, `grep`, `git` and the user's own editor can all reach
`docs/plan.html`, so a document is an object the project already understands
rather than a second storage system. The folder is created on first use, not at
boot (`store.py:681-690`), so a project with no documents does not grow an empty
`docs/`.

Writes are atomic: a named temporary file in the same directory, then
`os.replace` (`store.py:751-779`). The stated reason is that truncate-then-write
leaves an empty document if interrupted, and this is the operation that can
destroy writing.

**Not gitignored.** `b48b9a1` touched `.gitignore`, but only to un-ignore the
*design captures* (`!design-preview/docs/`, `.gitignore:41`). `git check-ignore
docs/example.html` answers "not ignored", so an agent's document is a normal
untracked file: it survives a clone **only if the user commits it**. Nothing in
the feature decides this either way — it is a default inherited from the
project, and worth an explicit ruling (§3, row 11).

### 1.2 The two-boundary sanitizer

The module says it plainly (`store.py:10-17`): everything written to disk passes
`sanitize`, everything read from disk passes it again, and the renderer
sanitizes a third time before insertion, because the two boundaries are
different — a file edited in another program is input from outside, and a paste
never passes through the core before it is on screen. `docs.ts:10-17` repeats
the argument from the window's side.

The core's sanitizer **rebuilds** rather than filters (`store.py:327-333`): it
parses with `html.parser` and emits only tags and text an allow-list names, so
no attribute, comment or nesting can survive by being copied through. The
allow-lists are `BLOCK_TAGS` (`store.py:70-72`: h1-h3, p, ul, ol, li,
blockquote, pre, hr), `INLINE_TAGS` (`store.py:77`: strong, em, u, s, code, a,
br), `DROP_WITH_CONTENT` (`store.py:84-119`, 32 tags removed with their
content), `ALIASES` (`store.py:124-136`, b→strong, i→em, h4-h6→h3, …),
`UNWRAP_BLOCKS` (`store.py:144-176`, kept as a word boundary but not as an
element) and `SAFE_SCHEMES` (`store.py:202`: no `data:`, no `javascript:`).

Attributes are kept for exactly one element and exactly one name:
`_attributes` returns `href` for `<a>` and `""` for everything else
(`store.py:429-437`). Link targets are tested by **scheme**, after control
characters are stripped, so `jav&#x09;ascript:` is refused as the same scheme a
browser would see (`store.py:313-324`).

The window's sanitizer (`docs.ts:211-273`) is the same allow-list implemented
by construction and copy: parse into a scratch `<div>`, then build fresh nodes,
with `document.createElement` doing the escaping. It marks a refused link
`data-broken-link` (`docs.ts:243`) instead of dropping the anchor, so the words
survive.

### 1.3 Blocks, and their numbering

The tools address a document as an ordered list of **top-level blocks**, never
as a string (`store.py:19-25`). The stated reason is that asking a model to
reproduce a 4KB HTML document to change one sentence is a request it fails at
quietly, while "replace block 4" is one it succeeds at.

`sanitize` normalizes so that the numbering is exact: every top-level run of
text is wrapped in `<p>`, empty paragraphs are dropped, blocks are joined with
`\n` (`store.py:537-553`). `split_blocks` re-sanitizes its input and numbers
from zero (`store.py:620-645`); the numbering is **recomputed on every read and
never stored** (`store.py:24-25`). `DocBlock` carries `index`, `tag`, `html` and
a derived `text` (`store.py:215-229`).

### 1.4 The revision ring

Superseded versions live in a process-wide dict of bounded deques:
`_HISTORY: dict[str, deque[Revision]]` with `maxlen=HISTORY_DEPTH` = 40
(`store.py:63`, `store.py:717-718`, `store.py:743`). Each entry stores the
content **before** the write (`store.py:236-239`), so undo is "write this back"
rather than "apply the inverse of a diff". `save_doc` records only when the
sanitized content actually differs (`store.py:881-886`) — autosave would
otherwise fill the ring with copies. `restore_revision` is itself a
`save_doc(..., source="restore")` (`store.py:913-931`), so undoing an undo
works. It is in memory on purpose: the useful life is the next few minutes
(`store.py:27-33`).

The budget is **per document path, not per process** — so it is bounded in
depth and unbounded in aggregate (§2.2, row 6).

### 1.5 The ten tools

`doc_tools.py` registers ten tools, all `ToolCategory.FILE`:

| tool | line | confirmation | note |
|---|---|---|---|
| `doc_list` | `:98-139` | no | path, title, words |
| `doc_read` | `:142-187` | no | numbers blocks, prints **text only** (`:181-182`) |
| `doc_create` | `:190-234` | **no** | slug from title, `_unique_path` |
| `doc_append` | `:237-274` | yes (`:264-265`) | |
| `doc_insert` | `:277-310` | yes | index, `-1` appends |
| `doc_replace_block` | `:313-348` | yes | the surgical edit |
| `doc_remove_block` | `:351-377` | yes | |
| `doc_replace_text` | `:380-415` | yes | text nodes only |
| `doc_set_title` | `:418-444` | yes | rewrites the first heading |
| `doc_delete` | `:447-479` | yes | recycle bin |

Confinement is not re-implemented: `_confine` delegates to
`tonyagent.tools.workspace.confine` through a call-time local import
(`store.py:674-678`, `store.py:659-671`), and the store reads the project root
from the same module.

Every write calls `_announce` (`doc_tools.py:49-72`), which emits
`EventType.DOC_CHANGED` on the **running session's** bus, with the path, title,
source and `updated_at`. `doc_delete` emits the same event with
`deleted: True` (`doc_tools.py:474`). A tool with no session has nobody to tell,
and the call is best-effort by construction (`:56-57`).

### 1.6 The UI surface

- **The page is written once per document.** `DocEditor` assigns
  `element.innerHTML = doc.html` only when the *path* changes or the markup
  differs from what this component last emitted (`DocEditor.tsx:121-132`); the
  DOM is otherwise the source of truth, because re-rendering on every keystroke
  loses the caret, the selection and the native undo stack (`:5-11`).
- **The toolbar is `execCommand`,** behind `canFormat()` (`docs.ts:392-394`), so
  the editor is testable in jsdom, which implements no editing commands
  (`DocEditor.tsx:13-17`). Marks are words — Bold, Italic, Underline, Strike —
  because an italic capital "I" at 13px read as a slash between the other marks
  (`DocEditor.tsx:67-84`).
- **Save is debounced 800ms** in the app (`App.tsx:1427-1437`), flushed on blur
  (`DocEditor.tsx:424`), on Ctrl+S (`:427-433`) and before opening another
  document (`App.tsx:1383`). A failed save keeps the markup and the header says
  "Unsaved" (`App.tsx:1349-1352`, `:1370`).
- **The assistant's write arrives mid-turn.** `doc.changed` reloads the open
  document and re-reads the list (`App.tsx:751-766`); the notice bar names the
  last writer from the reply's newest revision rather than from the event stream
  (`DocEditor.tsx:142-143`), so a reload or a second window still says who wrote.
- **The page steps aside rather than being covered** below
  `@container (max-width: 1247px)`: the column gives up `--helper-w`, the chrome
  goes with it, and the toolbar wraps (`layout.test.ts:2893-2909`,
  `NEXT_SESSION.md:404-408`). At 900 the list floats as a
  `--dock-w` panel with a 48px strip — the same pair Code's explorer uses
  (`layout.test.ts:2911-2924`).
- **The list** is a column of rows with a two-step in-row delete
  (`DocList.tsx:65`, `:143-173`), and `--doclist-w: var(--dock-w)`
  (`docs.css:20`) — no second 288.
- **Docs is the fourth workspace** and the second that needs a project
  (`ViewSwitch.tsx:2`, `:19`, `:80`).

### 1.7 The RPCs

`docs.list / read / create / save / delete / undo` (`server.py:426-431`,
handlers at `:1669-1759`). They are the window's own reads and writes, with the
same standing as `files.*`; the agent's route to the same files is the tools
(`server.py:1663-1668`). `docs.save` is deliberately not confirmation-gated, for
the same reason `files.write` is not: a person typing in the page in front of
them is the act the gate protects.

---

## 2. Honest assessment

### 2.1 Does it match its stated intent?

Mostly, and the parts that do are the parts that mattered. The file-not-database
choice holds up: the same document is reachable from the explorer, `grep`, git
and `doc_read`, and `test_the_tools_and_the_window_see_the_same_documents`
(`test_docs.py:342`) checks the agreement rather than asserting it. Blocks as
the addressing vocabulary is implemented consistently. Confinement and
confirmation flags are real, not decorative
(`test_docs.py:302`, `:310`, `:389`). The `doc.changed` path is on the session
bus, so a mid-turn edit reaches the open page.

Where it **does not** match:

1. **"The renderer sanitizes a third time before inserting into the DOM"
   (`store.py:15-16`) is true of paste and false of everything else.**
   `DocEditor` writes `doc.html` straight into `innerHTML`
   (`DocEditor.tsx:130`) and sends `element.innerHTML` straight back on save
   (`:148`, `App.tsx:1427-1437`) without calling `sanitizeHtml`. So the window's
   sanitizer runs on **paste only**. The stated design is three boundaries; the
   implemented design is one boundary applied twice.
2. **"An echo guard keeps a save from rewriting what is being typed"**
   (`NEXT_SESSION.md:379-381` states the rule; `:422` names the guard as a
   tested behaviour) holds only for markup the core already considers normal.
   Measured (§2.2, #2), it does not hold after Enter, bold or italic.
3. **"A document is `docs/<name>.html`"** is not quite what the store enforces.
   `read_doc` accepts **any** `.html` inside the project (`store.py:833-842`
   checks the suffix, not the folder), and `list_docs` globs only `docs/`
   (`store.py:810`). Probe: `read_doc("stray.html")` succeeded on a file outside
   `docs/`. So the agent's document vocabulary can rewrite any `.html` in the
   project — including `app/dist/index.html` — while the workspace that lists
   "documents" would never show it.
4. **The ten tools are described as "the same confirmation flags as `write` and
   `edit`"** (`doc_tools.py:12-16`). Eight of ten are gated; `doc_create` is not
   (`:220-221`) — defensible (a new file destroys nothing), but it is also the
   one tool that can write a document larger than the cap (§2.2, #5).

### 2.2 Correctness risks, with evidence

Each numbered finding below is either read from a named line or reproduced by a
probe in §5.

**#1 — A void element in `DROP_WITH_CONTENT` deletes the rest of the document.
Proven. The most serious finding in the feature.**

`_Sanitizer.handle_starttag` enters drop mode on a tag in `DROP_WITH_CONTENT`
and leaves it only when `handle_endtag` sees the *same* tag
(`store.py:344-353`, `:379-384`). Eight of those tags are **void elements** in
HTML — `input` (`store.py:99`), `embed` (`:92`), `meta` (`:105`), `link` (`:104`),
`source` (`:111`), `area` (`:114`), `base` (`:106`), `frame` (`:89`) — and a
void element never gets an end tag. So `_drop_depth` stays 1 for the remainder
of the parse and every subsequent text node and element is discarded.

Probe output (scratch `docs_probe.py`):

```
<p>before</p><input><p>after</p>      -> '<p>before</p>'
<p>before</p><meta charset='utf-8'><p>after</p> -> '<p>before</p>'
<p>before</p><link rel='x'><p>after</p>          -> '<p>before</p>'
<p>before</p><source><p>after</p>                -> '<p>before</p>'
<p>before</p><input /><p>after</p>    -> '<p>before</p>\n<p>after</p>'   (control: self-closing survives)
```

The window's sanitizer does **not** have this bug — it walks real DOM nodes, and
a void element has no children to drop (same probe on `docs.ts`:
`<p>before</p><p>after</p>`). So the two implementations disagree, and the one
that writes to disk is the one that truncates. A document pasted from a page
carrying a form control or a `<meta>` is saved with everything after that tag
deleted. The user sees the text on screen, presses Ctrl+S, and the file no longer
has it — with no error, because a truncated save is a successful save.

**#2 — The echo guard fails for ordinary editing, and the caret is lost.
Proven premise, code-read conclusion.**

The guard is `doc.path === emitted.current.path && doc.html ===
emitted.current.html` (`DocEditor.tsx:129`). It compares **raw strings**, and the
core's `sanitize` is not the identity on the shapes `contentEditable` produces.
Probe (`docs_roundtrip.py`):

```
Enter pressed (div, no newline)   DIFFERS
  sent: '<h1>Plan</h1>\n<p>Ship it.</p><div>Second line</div>'
  core: '<h1>Plan</h1>\n<p>Ship it.</p>\n<p>Second line</p>'
bold applied by execCommand       DIFFERS
  sent: '<h1>Plan</h1>\n<p>Ship <b>it</b>.</p>'
  core: '<h1>Plan</h1>\n<p>Ship <strong>it</strong>.</p>'
```

`execCommand("bold")` produces `<b>`, which the core rewrites to `<strong>`
(`store.py:124-136`); Enter produces a `<div>`, which the core rewrites to a
`<p>` (`store.py:363-365`, `:537-553`). Either way the reply differs from what
was emitted, the guard does not fire, and `element.innerHTML = doc.html` runs
(`DocEditor.tsx:130`) — which is exactly the operation the component's own
docstring says must never happen while typing.

Measured consequence (scratch `caret_probe.mts`, jsdom): a caret placed at the
end of "Second line" after the autosave reply is no longer there; the range is
back at the surface root. In Chromium, reassigning `innerHTML` on a focused
editable collapses the selection to the start of the element and destroys the
browser's undo stack — the two things `DocEditor.tsx:5-11` exists to protect.

So: **press Enter or bold a word, keep typing, pause 800ms, and the caret jumps
to the top of the page.** This is the most frequently hit defect in the feature,
and no test covers it because `DocEditor.test.tsx:105` feeds the surface markup
that is already normalized (`"<h1>Plan</h1><p>Changed.</p>"`).

**#3 — Every save reply carries the whole revision ring. Proven; a scaling wall.**

`Doc.to_dict` includes every revision *with its full html*
(`store.py:297-307`, `:306`; `Revision.to_dict` at `:247-257`, `:256`), and both
`docs.read` and `docs.save` return it. The comment at `:253-255` justifies
carrying html so the Undo button can preview — but it travels on **every**
autosave.

Probe (`docs_cost.py`), 25 KB document, ring full at 40:

```
revisions in the reply: 40
reply bytes: 1068028 = 42.3 x the document
worst case at the 1 MB ceiling: 40 MiB per reply
```

At the cap the window pays 40 MiB of JSON per keystroke burst over the stdio
pipe. `MAX_DOC_BYTES = 1_048_576` (`store.py:58`) is therefore not a usable
ceiling, it is a trap: the larger the document, the worse the editor gets, in a
way that looks like "the app got slow".

**#4 — An agent write discards unsaved typing, and Undo cannot bring it back.
Read; consequence is mechanical.**

`doc.changed` → `reloadDoc` → `docPending.current = null; setDocDirty(false)`
(`App.tsx:1415-1419`). The comment says the file on disk is now the truth, which
is true and is also the problem: anything typed in the last 800ms (the debounce,
`:1434`) is dropped without a word. The Undo in the notice bar restores the
version the agent's write replaced (`store.py:886`), which is the file *before*
the user's typing — so the typing is not recoverable from the ring either.

**#5 — `doc_create` is not size-capped. Proven.**

`save_doc` refuses over `MAX_DOC_BYTES` before writing (`store.py:874-879`), and
`create_doc` (`store.py:845-859`) has no such check. Probe: a 1,050,650-byte body
was accepted and written. Combined with #3, one `doc_create` with a large body is
enough to make every later save in that document pathological.

**#6 — The ring is bounded per document and unbounded in aggregate. Computed.**

`_HISTORY` is a dict keyed by path with `maxlen=40` per entry
(`store.py:717`, `:743`). Forty copies of one megabyte is the whole budget *per
document* (the comment at `:60-62` says so); fifty documents is 1.95 GiB of
retained HTML in one process. A long session with the agent writing across a
project grows without any ceiling, and nothing evicts a document's ring until
`delete_doc` pops it (`store.py:909`).

**#7 — Block indices have no version token, and the two writers disagree about
a bad index. Proven.**

Numbering is recomputed on read and never stored (`store.py:24-25`,
`:636-644`), and the writers take a bare integer (`doc_tools.py:303`, `:341`,
`:370`). Between a `doc_read` and a `doc_replace_block`, any write — the user
typing, the agent's own previous tool call — shifts every later index, and the
replacement lands on a different block with no error. `insert_blocks` clamps
through `_bounded` (`store.py:953`, `:1060-1064`), so index 99 in a 3-block
document **appends silently** (probe), while `replace_block` refuses "there is no
block 99" (`store.py:966-967`, probe). One of those is a wrong edit; the other is
an error message.

**#8 — `textOf` in the window concatenates list items. Proven.**

`docs.ts:276-321` only treats *top-level* blocks as lines; an `<li>` inside a
`<ul>` is joined by `inline()`, which ignores block breaks. Probe:

```
window textOf("<ul><li>alpha</li><li>beta</li></ul>") = "alphabeta"   (1 word)
python text_of(same)                                  = "alpha\nbeta" (2 words)
```

So the header's word count (`DocEditor.tsx:227` uses the window's `wordCount`)
undercounts every list, and `insertHtml`'s plain-text fallback
(`docs.ts:422`) pastes a list as one run-on word. The list rows show the core's
count (`DocList.tsx:138`, from `DocSummary.words`), so the same document can
report two different word counts a few hundred pixels apart.

**#9 — Undo across a delete is not possible.** `delete_doc` pops the history
(`store.py:909`) and the file goes to the recycle bin (`:903-908`). Probe:
2 revisions before the delete, 0 after. The recycle bin is the only recovery, and
the UI's Undo is gone with the row (correct, but worth stating because the
notice bar offers Undo without saying what it covers).

**#10 — Concurrent writers: last write wins, quietly.** `save_doc` reads
`before`, then writes (`store.py:880-887`), with no expected-content argument.
The server is single-threaded for sync handlers (`server.py:2133-2155`,
`:2172-2197`), and a turn runs as its own task, so a store call is not
interleaved — the risk is not corruption but ordering: the window's autosave and
an agent write can arrive in either order and the later one wins with no
conflict signal. The window's side of that is #4.

### 2.3 UX gaps a user hits in the first ten minutes

- **Tables vanish into a sentence.** `table/thead/tbody/tr/td/th` are in
  `UNWRAP_BLOCKS` (`store.py:160-167`), so a pasted table becomes one paragraph,
  with a space where the structure was. Probe: a 2×2 table became
  `<p>Region Q3 EMEA 12</p>`. There is no table model anywhere in the store, so
  this is a decision, not an oversight — but a writer pasting a table from
  anywhere loses it and gets no message saying so.
- **No images.** `img` is not in any list, so it is dropped by the rebuild
  (probe: `<img>` disappears, siblings survive). Stated intent is a writing
  surface, not a page builder; the honest consequence is that a document with a
  diagram is not possible.
- **No find.** No in-page search, and `doc_read` is the agent's only read.
- **No multi-document search.** `grep` can reach `docs/`, but nothing in the
  Docs workspace searches across documents.
- **No export, no print.** No Markdown/PDF/DOCX path, and no `@media print`
  rule in `docs.css`.
- **No rename.** `set_title` changes the heading and deliberately leaves the file
  name (`store.py:1039-1046`), so `docs/untitled-document.html` can be titled
  "Q4 Plan" forever, and the list's `docName` fallback (`docs.ts:350-353`) will
  disagree with the title for anyone looking at the folder.
- **No history beyond one step of Undo.** The ring holds 40 versions
  (`store.py:63`) and the UI exposes exactly one (`DocEditor.tsx:399-409`); there
  is no way to see, pick or compare them.
- **No diff when the agent rewrites a block.** The notice says "the assistant
  edited this document"; what it changed is invisible, and the only recourse is
  Undo (which undoes everything in that write, not the one sentence).
- **No conflict signal.** If the agent writes while the page is dirty, the
  window silently takes the disk version (#4).
- **`doc_read` hides the markup** (`doc_tools.py:181-182` prints text only), so a
  model told to rewrite block 4 will drop the bold, the link and the emphasis in
  it — it never saw them.

### 2.4 Debt with a cost

- **`execCommand` is deprecated** and its output shape is not stable: it made
  `<b>`, the core stores `<strong>`, and that difference is half of #2. The
  modern path is `beforeinput` + `InputEvent.getTargetRanges()` and direct
  `Range` manipulation, or the `EditContext` API (Chromium 121+) for full
  control. The WebView2 runtime on this machine is **156.0.4314.50**
  (`C:\Program Files (x86)\Microsoft\EdgeWebView\Application`), so all of those
  are available — the comment at `DocEditor.tsx:13-15` ("the only editing API
  every WebView2 build has") is true of *old* runtimes and no longer of the ones
  this app installs against. Migrating is a real project, though, and #2 is
  fixable without it (compare normalized markup, or normalize on emit).
- **Two sanitizers, nothing comparing them.** `store.py:70-176` and
  `docs.ts:29-147` are the same tables written twice. They have already drifted:
  the lists differ (`store.py:84-119` has 32 tags, `docs.ts:60-92` has 31 — no
  `portal`), the void-tag behaviour differs (#1), and `text_of`/`textOf` differ
  (#8). Nothing in either suite asserts the two agree, so every future edit to
  one is a silent behavioural change in the other.
- **817 lines of CSS for one workspace** (`docs.css`). It is not out of line with
  the rest of the app (`context.css` 844, `settings.css` 1464), but it is a lot of
  surface for a page whose model has nine block types.
- **`doc.html` is the only state.** No schema version, no marker for "written by
  this app", so a hand-edited file and an agent-written one are indistinguishable
  and both go through the same rewrite-on-read.

### 2.5 What the tests do not cover

The Python suite is 35 `def test_` in `test_docs.py` at HEAD (the commit message
says 34) and 31 TypeScript ones (`docs.test.ts` 11, `DocEditor.test.tsx` 20),
plus three App tests (`App.test.tsx:1868-1960`) and five layout tests
(`layout.test.ts:2855-2934`) — they are good at what they check: sanitizer shapes
that execute, block numbering, insert/replace/remove, titles, the ring, the
boundary on four spellings, the RPCs end to end, and the event on the bus.

They do not cover:

| gap | why it matters |
|---|---|
| a void drop-tag mid-document (#1) | the data-loss bug; the shapes tested are all paired tags |
| round-trip identity of what the surface emits (#2) | `DocEditor.test.tsx:105` feeds already-normalized markup |
| reply size with a full ring (#3) | no test measures the payload |
| an agent write arriving while the page is dirty (#4) | the App test pushes `doc.changed` with nothing pending |
| a stale block index (#7) | every test reads and writes in the same call |
| `create_doc` over the cap (#5) | only `save_doc` is tested against the cap |
| the two sanitizers agreeing | no shared fixture between the Python and TS suites |
| tables, images, export, find | absent by design, untested by consequence |
| `textOf` on a list (#8) | `docs.test.ts` covers text-of flat paragraphs |

---

## 3. Prioritised recommendations

Ordered: correctness and security first, then must-have UX, then nice-to-have.
"Kind" is bug fix / small feature / design decision (needs your ruling). "Fits
invariants" asks whether it moves a token, a grid track, or the one-dock-literal
rule.

| # | Improvement | User-visible benefit | Effort | Risk | Fits invariants | Kind |
|---|---|---|---|---|---|---|
| 1 | Treat void drop-tags as leaves in `_Sanitizer` (enter drop mode only for non-void tags; `input`, `meta`, `link`, `embed`, `source`, `area`, `base`, `frame` drop alone) — `store.py:344-353` | A document can no longer be silently truncated after a form control or `<meta>` | S | Low | Untouched | **Bug fix** |
| 2 | Compare normalized markup in the echo guard, or normalize on emit: `emitted.html = sanitizeHtml(element.innerHTML)` and compare against `sanitizeHtml(doc.html)` — `DocEditor.tsx:109`, `:129`, `:148` | Caret stays where you are typing after Enter, bold and italic; the native undo stack survives | S | Low | Untouched | **Bug fix** |
| 3 | Stop shipping revisions on save: `docs.save` returns the document head only (count, newest id), `docs.read` keeps the list, add `docs.history` for the full ring — `store.py:297-307`, `server.py:1714-1727` | Autosave stays instant in a large document; 25 KB stops costing 1 MB per save | M | Low | Untouched | **Bug fix** (performance) |
| 4 | Flush before reloading: on `doc.changed`, save the pending markup first and revert the agent's copy if the save lands after, or refuse to reload a dirty page and say "the assistant edited this; your typing is unsaved" — `App.tsx:1409-1424` | Typing is never discarded by an agent edit without being told | S | Medium — changes who wins | Untouched | **Design decision** |
| 5 | Give `doc_read` a version token (a hash of the content it numbered) and have the writers take it, refusing on drift; make `doc_insert` refuse an out-of-range index instead of clamping — `store.py:953`, `:1060-1064`, `doc_tools.py:277-348` | The agent cannot edit the wrong block after a concurrent write | M | Low — one extra field | Untouched | **Design decision** (wire shape) |
| 6 | Cap `create_doc` at `MAX_DOC_BYTES` before writing, and cap the aggregate ring (or evict by total bytes) — `store.py:845-859`, `:717` | A single call cannot create a pathological document; a long session cannot retain gigabytes | S | Low | Untouched | **Bug fix** |
| 7 | Fix `textOf` to break on `li`/block children, and add a **shared fixture** (one JSON of shapes, asserted by both suites) so the two sanitizers cannot drift again — `docs.ts:276-321`, `test_docs.py`, `docs.test.ts` | Word counts agree with the core; the next sanitizer edit cannot silently diverge | S | Low | Untouched | **Bug fix** |
| 8 | Show block markup in `doc_read` (or add `markup: true`) so a model rewriting a block keeps its emphasis and links — `doc_tools.py:181-182` | The agent stops flattening bold and links when it "rewrites a paragraph" | S | Low | Untouched | **Bug fix** |
| 9 | Decide tables: either keep them as a first-class block (`table/thead/tbody/tr/td/th` added to `BLOCK_TAGS`, minimum styling in `docs.css`) or say plainly in the UI that a paste is flattened — `store.py:70-72`, `:160-167` | A pasted table is either a table or an explained loss, not a run-on sentence | M | Medium — new block type in numbering and both sanitizers | Fits: no token or track moves | **Design decision** — its own phase |
| 10 | Find in document (`Ctrl+F` over `.doc-surface` text nodes) and an export path: a print stylesheet at minimum, Markdown second — `docs.css`, new `docs.export` RPC | The page becomes usable for real work rather than only for writing | M | Low | Untouched | Small feature |
| 11 | Decide what `docs/` is: commit it, ignore it, or make it a project setting. Right now it is untracked-by-default and nothing says so — `.gitignore`, README | The user knows whether their documents survive a clone | S | Low | Untouched | **Design decision** |
| 12 | Replace `execCommand` with `beforeinput` + Range, or `EditContext` (WebView2 156 here) — `DocEditor.tsx:13-17`, `docs.ts:392-404` | Formatting stops depending on a deprecated API whose output shape changes per engine | L | Medium — real editor work | Untouched | **Design decision** — its own phase, after 1–3 |

**Its own phase in `AGENT_WORKSPACE_REFINE.md` style:** row 9 (tables) is a new
block type — it changes the numbering vocabulary, the two sanitizers, the
toolbar and the CSS, and it should be written as a phase with its own measured
gate. Row 12 is a phase in the same sense and should not be started until 1–3
are done, because migrating the editor while the guard is wrong makes the guard
wrong in a new place.

### The single highest-value thing to do next

**Fix #1 and #2 together, as one commit.** They are the same defect seen from two
sides — *the document silently becomes something other than what the user sees* —
and both are small, local, and provable by a test that can be written first: a
document with an `<input>` mid-page round-trips with its tail intact, and a
surface that emitted `<b>`/`<div>` is not rewritten when the core answers
`<strong>`/`<p>`. Until both are fixed, every other improvement is being built on
a surface that can eat a document or move the caret out from under the person
typing.

If only one can be done: **#1**, because it is the only finding that destroys
content.

### The trap to avoid

**Adopting a rich-text editor framework (ProseMirror / Lexical / Tiptap /
BlockNote).** It looks like the answer to everything on this list — tables,
images, `beforeinput`, collaboration, a real document model — and it is the one
move that would cost more than the entire feature did. It replaces the two
sanitizers with a schema, replaces the block vocabulary the ten tools speak,
replaces the `contentEditable` DOM the echo guard exists for, and lands in a
4,000-line `App.tsx` that has one composer, one dock literal and one measure to
respect. The actual defects here are four small edits in code that already
exists; a framework would fix them incidentally, and break the file-on-disk
premise (`grep`, git, the Code explorer, the user's own editor) that makes the
feature worth having in the first place.

The *second* trap, more likely to be fallen into: **adding tables and images
before #1–#3.** A table model built on a sanitizer that truncates documents
inherits the truncation into a richer structure, and the bug gets harder to see
the more markup a document carries.

### Should docs writes be disabled until something is fixed?

**One finding is serious enough to raise the question: #1.** It deletes the tail
of a document silently on save. My recommendation is to fix it in the same pass
rather than disable the workspace, because the trigger is a specific tag rather
than any ordinary document — but if `b48b9a1` ships to a user before that fix
lands, then a document containing a form control, a `<meta>`, a `<link>`, an
`<embed>` or a `<source>` is not safe to type into, and the failure gives no
signal. #2 is the next most serious and is *not* data-destroying, only
caret-destroying.

---

## 4. What I did not verify

- **Chromium's actual caret behaviour after `innerHTML` reassignment.** The
  probe ran in jsdom, which shows the range returning to the surface root; the
  "caret jumps to the top and the undo stack is destroyed" statement is the
  documented behaviour of replacing child nodes in a focused editable, not
  something I measured in WebView2.
- **What `execCommand` actually emits in this WebView2 build.** I reasoned from
  the sanitizer's alias table (`<b>` → `<strong>`) and from Chromium's default
  (`styleWithCSS` off), not from a live command in the app window.
- **Real paste payloads** from Word, Notion, Google Docs or a browser page —
  which is what decides how often a void drop-tag actually appears in a document.
  I tested the shapes, not the sources.
- **The packaged build.** This review reads the checkout only; I did not launch
  the installed app to watch a document round-trip in the frozen core.
- **The confirm gate's UX for the doc tools mid-turn.** I read
  `requires_confirmation` and the flag tables; I did not drive a live turn to see
  what the approval card shows for a block replacement.
- **Whether `session.send` and the RPC handlers can interleave inside a single
  store call.** Read as "no" (sync handlers, single loop), not stress-tested with
  a concurrent writer.
- **Ring memory in a long real session.** 1.95 GiB is computed from
  `HISTORY_DEPTH × MAX_DOC_BYTES × documents`, not measured on a running
  process.
- **Sanitizer parity beyond twelve shapes.** The probe compared the two
  implementations on the same twelve fragments and found three differences (#1,
  #8, and the `portal` tag missing from `docs.ts`); that is not an exhaustive
  comparison.
- **Windows-specific write behaviour** — antivirus interference with
  `os.replace`, and what happens when the recycle bin is unavailable
  (`send2trash` is not installed on a machine without it; `delete_doc` raises a
  `DocError` saying so, `store.py:903-906`).
- **Whether the agent uses these tools well in practice** — how often it reads
  before writing, whether it keeps block indices straight, whether the ten
  descriptions are enough. That needs live turns, and this environment has no
  working hosted provider.

---

## 5. Probes

All probes are read-only, live in
`C:\Users\iig2y\AppData\Local\hermes\cache\scratch`, and are reproduced here so
the claims above can be re-run.

| probe | what it answered |
|---|---|
| `docs_probe.py` | sanitizer shapes: the eight void-tag truncations, attribute and scheme attempts, entity smuggling, nested unknowns, block numbering, ring budget |
| `docs_probe_js.mts` | the same shapes through `app/src/docs.ts`: no void truncation, `textOf` joins list items, `<a data-broken-link>` |
| `docs_roundtrip.py` | whether the core's `sanitize` is the identity on what the surface emits (Enter, bold, span, list, `<br>`, nbsp) |
| `caret_probe.mts` | the echo guard's condition on a real reply, and where the selection ends up after the rewrite |
| `docs_bounds.py` | pasted table flattening, `create_doc` past the cap, `read_doc` on an `.html` outside `docs/`, `doc_insert` clamping, undo across a delete |
| `docs_cost.py` | reply size with a full ring (42.3× the document; 40 MiB at the cap) |
