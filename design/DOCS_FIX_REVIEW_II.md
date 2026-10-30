# The Docs core pass — cross-verification (Agent II on Agent I)

| Item | Verdict | Evidence (command + quoted output) |
|---|---|---|
| **Base** — the peer's suite at HEAD | PASS | `python3 -m pytest -q` → `1 failed, 1799 passed, 25 skipped in 125.60s`. The one failure is `tests/integration/test_docker_backend.py::test_start_ping_exec_stop` → `docker.errors.DockerException: Error while fetching server API version: (2, 'CreateFile', 'The system cannot find the file specified.')` — no Docker daemon on this host, pre-existing, not counted as a finding. HEAD `45fc8ab`; `git diff --stat HEAD -- src tests app pyproject.toml` printed nothing, so the code under test is exactly the committed code. |
| **1. A document survives its own save** | PASS | Pre-fix module extracted with `git show b48b9a1:src/tonyagent/docs/store.py` into scratch and loaded on its own; fixed one is `tonyagent.docs.store` at HEAD. Same input, both: `'<p>before</p><input type=text><p>after</p>'` → pre `'<p>before</p>'` (one paragraph, tail gone) / fixed `'<p>before</p>\n<p>after</p>'`. All eight tags, mid-page — `sanitize(f"<p>before</p><{tag}><p>after</p>")` for each — pre `'<p>before</p>'` for **input, meta, link, embed, source, area, base, frame** (tail=False ×8), fixed `'<p>before</p>\n<p>after</p>'` for all eight (tail=True ×8). As the **last** element, `sanitize("<p>before</p><p>after</p><{tag}>")` → `'<p>before</p>\n<p>after</p>'`, tail=True ×8. Fix read at `store.py:414-422` (`if lowered in VOID_DROP_TAGS: return`), the set at `store.py:153-155`. |
| **2. The sanitizer cannot be made to drop or keep the wrong thing** | PASS-WITH-NITS | 18 shapes printed in full. `<p>a</p><input/><p>b</p>` → `'<p>a</p>\n<p>b</p>'`; `<p>a</p><embed /><p>b</p>` → same; `"<meta charset='utf-8'>"` alone → `''` (nothing to keep); `'<meta><p>only</p>'` → `'<p>only</p>'`; `'<p>a</p><form><input><p>inner</p></form><p>b</p>'` → `'<p>a</p>\n<p>b</p>'` (inner gone, tail kept); `"<p>a</p><base href='http://x/'><p>b</p>"` → `'<p>a</p>\n<p>b</p>'`; `'<p>a</p><p>b</p><input>'` → `'<p>a</p>\n<p>b</p>'`; `'<p>only</p><embed>'` → `'<p>only</p>'`; `'<p>a</p><input><meta><p>b</p>'` → `'<p>a</p>\n<p>b</p>'`; `'<p>a</p><input><ul><li>x</li><li>y</li></ul>'` → `'<p>a</p>\n<ul><li>x</li><li>y</li></ul>'`; `'<p>a</p><script/><p>b</p>'` → `'<p>a</p>\n<p>b</p>'`; `'<p>a</p><object><embed></object><p>b</p>'` → `'<p>a</p>\n<p>b</p>'`; `"<iframe srcdoc='<b>x</b>'></iframe><p>b</p>"` → `'<p>b</p>'`. Nothing dropped that should be kept, and `alert`/`inner`/`color` do not survive. Two shapes quoted under Nits: `'<p>a</p><script>alert(1)<p>b</p>'` → `'<p>a</p>'`, and `'<p>a<input>b</p>'` → `'<p>ab</p>'`. |
| **3. `create_doc` refuses over `MAX_DOC_BYTES` and writes nothing** | PASS | Over the real RPC (`StdioServer`, `docs.create`) with a 1,060,007-byte body, `MAX_DOC_BYTES` = `1048576`: `{"id": 1, "error": {"code": "rejected", "message": "That is 1.0 MB, over the 1 MB limit for one document."}}`; project folder `before=[]` / `after=[]`, `docs/` exists `False`, `rglob('*.html')` → `[]`. Refusal is before the folder is made (`store.py:1018` calls `_refuse_oversized` ahead of `docs_dir(create=True)`), check at `store.py:933-946`. |
| **4. The ring is bounded by bytes as well as count** | PASS | Constants read: `HISTORY_DEPTH = 40`, `HISTORY_BYTES_PER_DOC = 8388608` (8 MiB), `HISTORY_BYTES_TOTAL = 67108864` (64 MiB) — `store.py:75`, `:80`, `:85`; eviction `_trim_document` `store.py:819-824` and `_trim_total` `store.py:827-845`, called from `_record` `store.py:848-869`. Probe at the real per-doc constant: 40 saves of a 400 KB document → `revisions kept: 20 (count cap is 40)`, `retained bytes: 8000200 = 7.63 MiB`, `history_bytes(): 8000200`, `within per-doc cap: True`. Process budget, scaled to 2 MiB so it is reachable in a probe: 6 documents × 3 saves of 400 KB → `retained bytes: 2000083 = 1.91 MiB`, `within total cap: True` (see §3 for why the constant was patched). |
| **5. `doc_read` shows markup** | PASS | `tool_registry.get("doc_read").execute(path=...)` on a document holding bold and a link: `docs/markup.html -- Markup (2 blocks)` / `[0] h1: <h1>Markup</h1>` / `[1] p: <p>Ship <strong>it</strong> to <a href="https://example.com/x">the page</a>.</p>` — status SUCCESS, `markup visible: True`. Implementation at `tools/doc_tools.py:144-198`. |
| **6. The head/history split matches `CHANNEL.md` §2 exactly** | PASS | Driven over the real RPC, keys listed in order for each reply: `docs.read` → `['path','title','html','text','chars','words','updated_at','history_count','latest_revision']`, `docs.save` → same, `docs.undo` → same; `exact match=True` for all three against the §2 list; `'revisions' present=False` ×3; `latest keys=['at','id','source','title']`, `'html' in latest=False` ×3. `docs.history` → `keys=['path','revisions']`, `revisions=4`, `[0] keys=['at','html','id','source','title']`, `'html' present=True`, newest first (`['r3','r2','r1']`, `r3.html == '<p>body 1</p>'` — the content the third write replaced, which is the order the old inline array used). `latest_revision` is `null` with no ring and `source` distinguishes the two writers: after `doc_append` → `{'id': 'r1', 'source': 'agent', ...}`; after `docs.save` → `{'id': 'r2', 'source': 'user', ...}`. `history_count` = retained count (`40` after 42 saves, matching `len(revisions_for(...))`). Empty ring: `docs.undo` → `{"code": "rejected", "message": "Nothing to undo in docs/fresh.html"}`, `docs.history` → `{"path": "docs/fresh.html", "revisions": []}`. |
| **7. The save reply is genuinely small** | PASS-WITH-NITS | Same document, same full ring, measured through both stores over the real RPC (fixed) and pre-fix `to_dict` (b48b9a1): document `24206` bytes, ring 40 revisions. Pre-fix `docs.save`: `1043104` bytes = `43.09x` the document, keys `['path','title','html','text','chars','words','updated_at','revisions']`. Fixed `docs.save`: `47748` bytes = `1.97x`, `docs.read`: `47743`; `docs.history` (only when asked) `995497`. So the reply no longer grows with the past — 1,043,104 → 47,748 bytes, a 21.8× reduction. The literal **"under 4 KB" is not met and cannot be** under §2: the head carries `html` *and* `text`, so the floor is ≈2× the document. See Nits. |
| **8. Scope** | PASS | `git diff --name-only b48b9a1..HEAD` lists 14 paths: `app/src/{App.test.tsx,DocEditor.test.tsx,DocEditor.tsx,backend.ts,docs.test.ts,docs.ts}`, `design/DOCS_REVIEW.md`, `src/tonyagent/docs/{__init__.py,store.py}`, `src/tonyagent/headless/server.py`, `src/tonyagent/tools/doc_tools.py`, `tests/fixtures/doc_sanitizer_shapes.json`, `tests/unit/test_docs.py`, `.gitignore`. Per commit, `git show --name-only` + `grep -c '^app/'`: `011eaf6: 0`, `f6361ae: 0`, `b3b4af3: 0`, `3f0dcbc: 0`, `e5073b5: 0` app files — none of I's five commits touches my globs. (The six `app/**` paths are my four commits; the reverse check ``grep -cE '^(src/\|tests/\|pyproject)'`` on `d775ece/30ed9e8/ed882cb/cb71213` is `0` each.) `.gitignore` is neither session's file and was committed as `45fc8ab`. |

## 1. Blocking findings

None. Nothing in the eight items loses a character, keeps something active, or
disagrees with `CHANNEL.md` §2.

## 2. Nits

- `src/tonyagent/docs/store.py:414-422` — a dropped **void** tag returns without
  `_space()`, so a void element *inside* a paragraph glues its neighbours:
  `sanitize('<p>a<input>b</p>')` → `'<p>ab</p>'`. The `<div>` unwrap one branch
  below does insert the boundary (`_space()` at `store.py:432`), for exactly this
  reason. Non-blocking (the element is invisible, not a word), and the window's
  sanitizer behaves identically, so the two still agree — which is why I would
  leave it until there is a shared fixture case for it.
- `src/tonyagent/docs/store.py:359` — `history_count` is the **retained** count,
  not the number of writes: 42 saves with a 40-deep ring report `40`. Correct
  given eviction, but a UI that prints "History (40)" after 42 edits reads like
  a lost edit. Worth a sentence in the contract rather than a code change.
- `src/tonyagent/docs/store.py:356` vs `:69` — `chars` is `len(self.html)`
  (codepoints) while `MAX_DOC_BYTES` is UTF-8 bytes. Both are honest names for
  different measures; the only cost is that a multi-byte document can show
  "chars: 900,000" and still be refused by a byte cap.
- Item 7's 4 KB figure: unreachable while §2 keeps `html` **and** `text` in the
  head. `text` is derivable by the window (`textOf`), so dropping it would halve
  the reply again — a contract decision for the user, not a fix for I.
- `'<p>a</p><script>alert(1)<p>b</p>'` → `'<p>a</p>'` loses the tail, and that is
  **correct**: an unterminated `<script>` runs to end of input, so `'<p>b</p>'`
  *is* script text and a browser would not render it either. Recorded here so a
  later pass does not "fix" it into recovering markup the engine would treat as
  code.

## 3. What I could not verify here, and why

- **The 64 MiB aggregate budget at its real constant.** Filling it takes ~64 MB
  of writes across ~9 documents; I patched `store.HISTORY_BYTES_TOTAL` to 2 MiB
  in the probe (`_trim_total` reads the module global at call time, so the path
  exercised is the real one) and restored it afterwards. The measured cap
  behaviour is real; the 64 MiB number itself I read, not reached.
- **The eviction cost at scale.** `_trim_total` scans every ring per eviction
  (`store.py:835-845`), and I measured the outcome, not the timing. "Tens of
  documents, not thousands" is the comment's argument and I did not test it.
- **Precondition deviation, stated rather than hidden.** When I started, the tree
  was dirty (`.gitignore`, uncommitted) and `CHANNEL.md` carried no
  `ROUND 1 DONE` entries. `.gitignore` became commit `45fc8ab` while I was
  reading, so the tree was clean (`## master...origin/master [ahead 11]`) before
  the first probe, and I confirmed `git diff --stat HEAD -- src tests app
  pyproject.toml` is empty — every number above is from committed code at
  `45fc8ab`. I never touched a file under `src/**` or `tests/**`, and no probe
  called `folder_manager.set_folder`: the project root was stubbed at
  `tonyagent.tools.workspace.project_root`, so no config.toml or recent-folder
  entry was written.
- **The 25 skipped tests.** Not investigated: they are the peer's business and
  none of them concerns these eight items.

## 4. Would I ship this?

**Yes.** The data-loss bug is genuinely fixed rather than narrowed — I reproduced
`'<p>before</p>'` from the pre-fix module myself and all eight void tags survive
mid-page and as the last element, with the drop-with-content set still dropping —
and the wire change matches the frozen contract key-for-key in both directions,
which is the harder half to get right. The reply is no longer a function of the
history (43.09× → 1.97×) even though the brief's literal 4 KB is unreachable
under the contract it was measured against; the two remaining nits (`a<input>b`
gluing, `history_count`'s naming) are cosmetic and can ride with the next pass.
