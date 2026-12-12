/**
 * The window itself, rendered in jsdom over a fake core.
 *
 * Every other test in this directory tests a piece. This one tests the wiring
 * between them -- and that wiring is exactly what had no coverage at all until
 * `App` grew a `backend` prop, because `App.tsx` constructed `CoreBackend`
 * directly and therefore always spawned a real Python sidecar. So the untested
 * part was not a detail; it was all of the composition, and it was verified only
 * by driving the packaged app over CDP and reading the DOM afterwards.
 *
 * **The fake is a transport, not a backend.** `App` takes the concrete
 * `CoreBackend` and this test builds one over a `FakeTransport`, so the real
 * framing, request ids, reply routing and failure handling all run. Handing
 * `App` a plain object instead would have required declaring an interface that
 * restates the protocol, which is a second thing to keep in sync for no gain.
 *
 * **Replies are automatic.** `App` makes eight calls before it has drawn
 * anything; a test that had to answer each one by hand would be mostly
 * bookkeeping. `FakeCore` answers from a table and records what it was asked,
 * so a test asserts on the *calls* and never has to feed the plumbing.
 */

import "./test-dom.js";
import assert from "node:assert/strict";
import { afterEach, describe, test } from "node:test";
import { act } from "react";

import { App } from "./App.js";
import {
  CoreBackend,
  type CoreEvent,
  type CoreRequest,
  type EventType,
  type LineTransport,
} from "./backend.js";
import {
  all,
  click,
  contextMenu,
  one,
  render,
  setValue,
  texts,
  wait,
} from "./test-render.js";
import { exitDurationMs } from "./useDelayedUnmount.js";
import { dom } from "./test-dom.js";

const { window: domWindow } = dom;

/**
 * A core that answers.
 *
 * Replies arrive on the next tick rather than synchronously, because that is
 * what the real one does: `call()` writes and then waits, and a test whose fake
 * resolved inline would never exercise the await at all.
 */
class FakeTransport implements LineTransport {
  /** Every request the window sent, in order. */
  sent: CoreRequest[] = [];
  private stdout?: (text: string) => void;
  private stderr?: (text: string) => void;
  private exit?: () => void;
  killed = false;

  constructor(private readonly results: Record<string, unknown> = {}) {}

  async start(): Promise<void> {}

  async write(line: string): Promise<void> {
    const request = JSON.parse(line) as CoreRequest;
    this.sent.push(request);
    // A result may be a function, so a test can answer the same method
    // differently on different calls. The core does exactly this -- one
    // method can say one thing now and another thing after the mode changed
    // -- and a fake that can only answer once cannot express it.
    const canned =
      request.method in this.results
        ? this.results[request.method]
        : { __unanswered: request.method };
    const result =
      typeof canned === "function"
        ? (canned as (req: CoreRequest) => unknown)(request)
        : canned;
    setTimeout(() => {
      this.stdout?.(
        JSON.stringify({ id: request.id, result }) + "\n",
      );
    }, 0);
  }

  onStdout(fn: (text: string) => void): void {
    this.stdout = fn;
  }
  onStderr(fn: (text: string) => void): void {
    this.stderr = fn;
  }
  onExit(fn: () => void): void {
    this.exit = fn;
  }
  async kill(): Promise<void> {
    this.killed = true;
    this.exit?.();
  }

  /** Push a core event, exactly as the sidecar would. */
  emit(event: CoreEvent): void {
    this.stdout?.(JSON.stringify(event) + "\n");
  }

  pushStderr(text: string): void {
    this.stderr?.(text);
  }

  /** Every method the window asked for, in order. */
  methods(): string[] {
    return this.sent.map((r) => r.method);
  }
}

/**
 * The startup handshake, answered.
 *
 * These eight are what `App` calls between mounting and having anything on
 * screen. Leaving one out does not fail loudly -- the window catches it, shows
 * the error banner, and carries on -- so a table that omits one silently turns
 * a wiring test into a "the banner appeared" test.
 */
const BOOT = {
  state: {
    provider: "openrouter",
    model: "stealth/space-bunny-alpha",
    base_url: "",
    bound: true,
    project: "",
    mode: "build",
    conversation: "",
  },
  "providers.list": {
    providers: [{ id: "openrouter", name: "OpenRouter", has_key: true }],
  },
  "conversations.list": { conversations: [] },
  // The nav's skills count. Answered here so the block draws a number rather
  // than staying in its "not read yet" state for every other test in this file.
  "skills.list": { skills: [] },
  "mode.list": {
    modes: [
      { name: "build", label: "Build", writes: true },
      { name: "plan", label: "Plan", writes: false },
    ],
    mode: "build",
  },
  "tools.get": { max_tool_calls: 10 },
  // No dial: the Thinking menu is absent for a model that reports none, which is
  // the default every other test here runs against. The one test that wants it
  // passes its own `reasoning.list`.
  "reasoning.list": null,
  // The ladder the menu draws. Answered from boot so the control exists: one
  // that depends on a boot call nobody answers renders blank for a frame on
  // every launch, and is untestable besides.
  "permission.list": {
    permission: "medium",
    permissions: [
      {
        name: "low",
        label: "Low",
        description: "Read, search and browse.",
        runs_commands: false,
        skips_confirmation: false,
        runs_any_command: false,
      },
      {
        name: "medium",
        label: "Medium",
        description: "Edit files. Shell commands are refused.",
        runs_commands: false,
        skips_confirmation: false,
        runs_any_command: false,
      },
      {
        name: "high",
        label: "High",
        description: "Everything, including running any command.",
        runs_commands: true,
        skips_confirmation: false,
        // High now bypasses the allow-list (it runs any command), but still in
        // the sandbox and still asking -- mirror the core ladder.
        runs_any_command: true,
      },
      {
        name: "full",
        label: "Full",
        description: "Everything, without asking, and any command.",
        runs_commands: true,
        skips_confirmation: true,
        runs_any_command: true,
        // The one level the core runs on the host. Present here so a test that
        // reads the menu sees the same ladder the core sends, not one where
        // the flag happens to be missing everywhere.
        runs_on_host: true,
      },
    ],
  },
};

const conversation = (over: Record<string, unknown> = {}) => ({
  id: "a".repeat(32),
  title: "Invoice questions",
  project: "",
  created_at: 1_700_000_000,
  updated_at: 1_700_000_000,
  message_count: 2,
  track: "build",
  ...over,
});

/**
 * A pushed event, in the exact frame the sidecar writes.
 *
 * `event`, `seq` and `turn_id` are not decoration. `ingest` tells an event
 * frame from a reply frame by the first of them, so an event pushed without it
 * is read as a reply and routed nowhere. And `turn_id` is what the assistant
 * message is *keyed by* -- the reducer creates the placeholder on
 * `turn.started` under that id and looks the message up by it on every delta,
 * so a delta with the wrong one is appended to nothing and vanishes.
 */
function pushed(
  type: EventType,
  payload: Record<string, unknown>,
  turnId: string | null = null,
  seq = 1,
): CoreEvent {
  return { event: true, type, seq, turn_id: turnId, payload };
}

interface Mounted {
  container: HTMLElement;
  transport: FakeTransport;
  backend: CoreBackend;
  /** Every path the stubbed folder picker was asked for, in order. */
  picked: (string | null)[];
}

/**
 * Mount the window with the folder picker stubbed.
 *
 * The stub is the point. "New chat" asks for a folder when none is open, and
 * the real picker is a native dialog that cannot open in jsdom -- so without
 * this the one branch where a chat gets a project could only ever be verified
 * by driving the packaged app and watching a dialog appear. That is how the
 * project binding stayed broken for as long as it did: the reply was correct,
 * so nothing that checked the reply ever saw it.
 *
 * `answer` is what the user does: a path, or null for cancel. Both are
 * outcomes the window must handle, so both are reachable from a test.
 */
async function mountWithPicker(
  results: Record<string, unknown>,
  answer: (() => Promise<string | null>) | null,
): Promise<Mounted> {
  const transport = new FakeTransport({ ...BOOT, ...results });
  const backend = new CoreBackend(() => transport);
  const picked: (string | null)[] = [];
  const container = await render(
    <App backend={backend} pickProject={async () => {
      const next = answer ? await answer() : null;
      picked.push(next);
      return next;
    }} />,
  );

  for (let i = 0; i < 50; i++) {
    if (texts(container, ".statusbar").join(" ").includes("OpenRouter")) break;
    await wait(20);
  }
  await wait(80);
  return { container, transport, backend, picked };
}

/**
 * Mount the window and wait for it to finish booting.
 *
 * The wait is on something observable rather than a sleep: `App` clears its
 * busy state and paints the provider it read, so the status bar holding that
 * name is proof the whole startup path finished. A fixed sleep would be a race
 * that happens to pass on a fast machine and fail on a loaded one.
 */
async function mount(results: Record<string, unknown> = {}): Promise<Mounted> {
  const transport = new FakeTransport({ ...BOOT, ...results });
  const backend = new CoreBackend(() => transport);
  const container = await render(<App backend={backend} />);

  for (let i = 0; i < 50; i++) {
    if (texts(container, ".statusbar").join(" ").includes("OpenRouter")) break;
    await wait(20);
  }

  // Drain the rest of the handshake. The status bar appearing proves `state` was
  // read and painted, but `tools.get`, `reasoning.list` and the list re-read are
  // still in flight, and node:test awaits between tests -- so their replies can
  // land in the gap and update React outside `act`. The warning that produces
  // is attributed to whichever test happens to be running next, which is worse
  // than no warning at all: it trains you to ignore the line.
  await wait(80);

  return { container, transport, backend, picked: [] };
}

const panel = (c: HTMLElement) => one(c, ".chatlist");
const composerField = (c: HTMLElement) =>
  one(c, ".composer-inner textarea") as HTMLTextAreaElement | null;

/**
 * Deliver something the core pushed, inside `act`.
 *
 * `wait` is already act-wrapped, but it wraps the *timer*, not the delivery. A
 * frame arriving outside `act` schedules a React update that React flushes
 * late, and the assertion after it would be reading a component that has not
 * finished changing -- which is the failure mode the warning is about, so it is
 * worth honouring rather than scrolling past.
 */
async function push(work: () => void): Promise<void> {
  await act(async () => {
    work();
  });
}

describe("the window boots against a core", () => {
  test("it asks for the state it needs to draw itself", async () => {
    const { transport } = await mount();

    const methods = transport.methods();
    // `state` first, and alone at the front: it is the one that says whether a
    // provider is bound, and a window that asked anything else first would
    // flash "not configured" for a frame on every launch.
    assert.equal(methods[0], "state");

    // The rest is a *set*, not a sequence. `tools.get` and `reasoning.list`
    // belong to effects that start as soon as the window connects, so they
    // interleave with the boot sequence rather than following it -- measured,
    // they arrive before `conversations.list`. Asserting an order that does not
    // exist would make this test fail the first time an effect is added, and
    // for no benefit.
    for (const method of [
      "state",
      "providers.list",
      "conversations.list",
      "mode.list",
      "tools.get",
      "reasoning.list",
    ]) {
      assert.ok(methods.includes(method), `${method} was never asked for`);
    }
  });

  test("and paints what the core reported rather than a placeholder", async () => {
    const { container } = await mount();

    const status = texts(container, ".statusbar").join(" ");
    assert.match(status, /OpenRouter/, "the bound provider is not in the status bar");
    assert.match(status, /Stealth Space Bunny Alpha/, "the bound model is not in the status bar");

    // No error banner. This is the assertion that would catch a boot call going
    // unanswered: `App` catches the rejection, shows the banner and keeps
    // running, so a broken handshake looks like a working window until you
    // read this far.
    assert.equal(one(container, ".banner"), null, "the window opened with an error on it");
  });

  test("the strip carries the last turn's spend, and nothing before it", async () => {
    // Before a turn there is no number to report, and `0 tok` would be a
    // measurement of a turn that never happened.
    const { container, transport } = await mount();
    assert.equal(one(container, ".statusbar-tokens"), null);

    await push(() => transport.emit(pushed("turn.started", { model: "m" }, "t1")));
    await push(() =>
      transport.emit(
        pushed(
          "turn.usage",
          { input_tokens: 12_400, output_tokens: 1_200, reasoning_tokens: 0, cost: null },
          "t1",
        ),
      ),
    );
    await push(() => transport.emit(pushed("turn.finished", {}, "t1")));
    await wait(40);

    assert.equal(one(container, ".statusbar-tokens")?.textContent, "13.6k tok");
  });

  test("the shell owns the run pane and the strip, not the centre column", async () => {
    const { container } = await mount();
    const app = one(container, ".app")!;

    // The window's three columns and the two dock states. jsdom has no
    // `matchMedia`, so this is the compact shell: a rail, a 48px run strip and
    // no docked panel -- which is the state every other test in this file
    // drives, and the one whose landmarks must stay stable.
    assert.equal(app.getAttribute("data-nav"), "closed");
    assert.equal(app.getAttribute("data-context"), "closed");
    assert.equal(app.getAttribute("data-run"), "idle");
    assert.ok(one(container, ".rail"), "the compact nav is missing");
    assert.ok(one(container, ".contextdock"), "the run pane is missing");
    assert.equal(
      one(container, ".contextdock")!.getAttribute("data-docked"),
      "false",
      "the context pane claimed to be docked with no matchMedia to ask",
    );

    // The strip belongs to the window now. Nested under `.main` it stopped at
    // the centre's edge, which in Code mode meant at the assistant's edge.
    assert.ok(one(container, ".app > .statusbar"), "the status strip is not a shell child");
    assert.equal(one(container, ".main > .statusbar"), null);
  });

  test("a core that answers nothing is an error, not a silent window", async () => {
    // The negative of the same path, and the reason the table above is
    // exhaustive rather than aspirational.
    const { container } = await mount({ "providers.list": undefined } as never);

    assert.ok(
      one(container, ".banner"),
      "a boot call that was never answered left no visible sign",
    );
  });
});

describe("the sidebar, driven through the window", () => {
  test("picking a conversation closes the panel and hands over the caret", async () => {
    // This is the test that could not be written before `App` took a backend.
    // It is a composition: the rail's toggle mounts the panel, the panel's row
    // calls back into `App`, and `App` decides the panel closes and where the
    // focus goes. Every piece of that was verified by driving the packaged app
    // and reading the DOM afterwards, which catches a wrong answer but not a
    // regression.
    const { container, transport } = await mount({
      "conversations.list": { conversations: [conversation()] },
      "conversations.switch": { conversation: conversation(), messages: [] },
    });

    await click(one(container, ".rail-toggle")!);
    assert.ok(panel(container), "the panel did not open");

    const row = one(container, ".chatrow-open");
    assert.ok(row, "the conversation did not reach the panel");
    // Focused the way a keyboard user would have it, because that is the case
    // that breaks: the press lands on an element inside a panel that is about
    // to leave the document.
    row.focus();
    assert.equal(domWindow.document.activeElement, row);

    await click(row);
    assert.ok(transport.methods().includes("conversations.switch"), "the row did not switch");

    // Still mounted, already closing: an unmounted node has no box, so the
    // close would be a cut instead of an animation.
    assert.ok(panel(container), "the panel vanished instead of animating out");
    assert.equal(panel(container)!.dataset.state, "closed");

    await wait(exitDurationMs() + 60);
    assert.equal(panel(container), null, "the panel never left the document");

    // The point of the whole change. Without this, focus falls back to <body>
    // and the next Tab restarts from the top of the window.
    assert.equal(
      domWindow.document.activeElement,
      composerField(container),
      "focus did not land in the composer",
    );

    // Let the tail of the switch finish. `App` fires it as a voided promise
    // from the click handler, and its last step re-reads the conversation list
    // -- a second round trip that lands after the assertions above. Left to run
    // outside `act` it prints a warning that belongs to whichever test happens
    // to be running next, which is exactly the kind of noise that hides a real
    // one later.
    await wait(80);
  });

  test("opening a chat in another project follows it", async () => {
    // The switch reply carries the chat's project, and the window has to adopt
    // it: the core rebinds its folder on switch, so a window that kept its own
    // would show one project's files over another project's conversation.
    const { container } = await mount({
      state: { ...BOOT.state, project: "C:/x/tony" },
      "conversations.list": {
        conversations: [
          conversation({ id: "b", title: "Endpoint notes", project: "D:/work/api" }),
        ],
      },
      "conversations.switch": {
        conversation: conversation({ id: "b", project: "D:/work/api" }),
        messages: [],
      },
    });

    await click(one(container, ".rail-toggle")!);
    await click(one(container, ".chatrow-open")!);
    await wait(exitDurationMs() + 80);

    // The panel closed on the pick; open it again and the window is in the
    // chat's project, not the one it booted on.
    await click(one(container, ".rail-toggle")!);
    assert.deepEqual(texts(container, ".chatlist-folder-name"), ["api"]);
  });

  test("a restored chat does not replay the raw text a tool returned", async () => {
    // Re-entering a conversation used to paste the tool's own output back into
    // the transcript. `_persist` writes every message including the `tool`
    // rows, whose content IS the tool's answer -- a whole numbered file for
    // `read_file`, the command's stdout for `run_command` -- and `showMessages`
    // flattened each of those rows into an assistant bubble. So a chat you left
    // and came back to opened on hundreds of lines of unrelated source code,
    // and the answer written from it was buried underneath.
    //
    // The live window draws that content inside a tool *card*, which the
    // restore path cannot rebuild: the tool events themselves were never saved,
    // so there is no card to put it in. Dropping the row is the only honest
    // rendering, and the prose the model wrote from the work still stays.
    const saved = [
      { role: "user", content: "read alarm.js and tell me what it does" },
      {
        role: "assistant",
        content: "",
        tool_calls: [
          { id: "c1", name: "read_file", arguments: { path: "alarm.js" } },
        ],
      },
      {
        role: "tool",
        tool_call_id: "c1",
        content: "  1\tfunction startAlarm() {\n  2\t  currentCount = 0;\n",
      },
      { role: "assistant", content: "It is a repeating countdown alarm." },
    ];
    const { container } = await mount({
      "conversations.list": { conversations: [conversation()] },
      "conversations.switch": { conversation: conversation(), messages: saved },
    });

    await click(one(container, ".rail-toggle")!);
    await click(one(container, ".chatrow-open")!);
    await wait(120);

    const said = one(container, ".transcript")?.textContent ?? "";
    assert.ok(
      !said.includes("function startAlarm"),
      "the tool's raw output was replayed into the conversation",
    );
    assert.ok(
      said.includes("repeating countdown alarm"),
      "the answer the tool call was made for was lost",
    );
    // The user's own words survive, obviously: the drop is scoped to the
    // machine-written row.
    assert.ok(
      said.includes("read alarm.js"),
      "the user's message went with it",
    );
    await wait(80); // same trailing list re-read; see the note above
  });

  test("New chat closes it too, for the same reason", async () => {
    const { container, transport } = await mount({
      // A project is open, so "New chat" files straight into it. The
      // folder-picking branch is the tests below; this one is about the panel
      // and the caret, which are the same either way.
      state: { ...BOOT.state, project: "C:/work/api" },
      "conversations.create": { conversation: conversation() },
    });

    await click(one(container, ".tab-new")!);

    assert.ok(transport.methods().includes("conversations.create"));
    await wait(exitDurationMs() + 60);
    assert.equal(panel(container), null);
    assert.equal(domWindow.document.activeElement, composerField(container));
    await wait(80); // same trailing list re-read; see the note above
  });

  test("Escape closes it without opening anything", async () => {
    const { container, transport } = await mount();

    await click(one(container, ".rail-toggle")!);
    assert.ok(panel(container));

    await push(() =>
      domWindow.document.dispatchEvent(
        new domWindow.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      ),
    );
    await wait(exitDurationMs() + 60);

    assert.equal(panel(container), null);
    // Escape is a dismissal, not a navigation: it must not have switched or
    // created a conversation on the way out.
    assert.ok(!transport.methods().includes("conversations.switch"));
    assert.ok(!transport.methods().includes("conversations.create"));
  });
});

describe("what the core pushes while the window is up", () => {
  test("a core event reaches the transcript", async () => {
    // The other half of the composition that only the packaged app could show:
    // the sidecar pushes, the window listens, the reducer runs, the DOM
    // changes. The reducer itself is tested elsewhere; what is untested
    // elsewhere is that the window is subscribed at all.
    const { container, transport } = await mount();

    await push(() => {
      transport.emit(pushed("turn.started", { model: "space-bunny-alpha" }, "t1"));
      transport.emit(pushed("message.delta", { text: "Hello from the core." }, "t1"));
    });
    await wait(60);

    assert.match(
      texts(container, ".transcript").join(" "),
      /Hello from the core\./,
      "a pushed event never reached the transcript",
    );
  });

  test("a core-side failure lands in the window's own log strip", async () => {
    // stderr is the only channel a core-side crash has. If it were dropped, a
    // sidecar that died on startup would present as a window that works.
    //
    // The strip is opened first because it is not rendered when closed -- which
    // is itself deliberate, the resting cost of a log nobody is reading. Testing
    // it closed would have passed against a window that dropped every line.
    const { container, transport } = await mount();
    await click(one(container, ".statusbar-logs")!);
    await push(() =>
      transport.pushStderr("Traceback: something went wrong in the core\n"),
    );
    await wait(60);
    const logs = texts(container, ".logstrip").join(" ");
    assert.match(logs, /something went wrong/, "the core's stderr was dropped");
  });
});

// --- where a new chat is filed ---------------------------------------------
describe("the folder button in the middle of a new chat", () => {
  const FOLDER = "D:/work/api";

  test("it is on the panel and it says which folder is in force", async () => {
    // The whole point of putting it there: a new chat is about a folder, and
    // the panel used to say nothing about which one. Read off the live DOM
    // rather than the component, so what is checked is what was rendered.
    const { container } = await mountWithPicker({ state: { ...BOOT.state, project: FOLDER } }, null);

    const name = one(container, ".empty-folder-name");
    assert.ok(name, "the empty chat has no folder line");
    assert.equal(name?.textContent, "api");
    assert.equal(name?.getAttribute("title"), FOLDER);
    assert.equal(one(container, ".empty-folder button")?.textContent, "Change...");
  });

  test("pressing it opens the picker and binds what comes back", async () => {
    // The wiring `MessageList`'s own test cannot see: that the callback on the
    // panel is the one App hands it, and that App's one reaches the native
    // dialog. The stub stands in for the dialog, exactly as it does for "New
    // chat" -- and `sandbox.start` is what makes the pick real rather than
    // cosmetic, so it is asserted rather than assumed.
    const { container, transport, picked } = await mountWithPicker(
      {
        state: { ...BOOT.state, project: FOLDER },
        "sandbox.start": { running: true, project: FOLDER },
      },
      async () => FOLDER,
    );

    await click(one(container, ".empty-folder button")!);
    await wait(80);

    assert.deepEqual(picked, [FOLDER], "the centred button never reached the folder picker");
    assert.ok(
      transport.methods().includes("sandbox.start"),
      "the folder was picked but never bound to the sandbox",
    );
  });

  test("cancelling the picker changes nothing", async () => {
    // A cancel is a normal outcome and must not be reported as an error, and it
    // must not clear the folder that was already in force -- which is the whole
    // of "leave it alone and keep the one you had".
    const { container, transport, picked } = await mountWithPicker(
      { state: { ...BOOT.state, project: FOLDER } },
      async () => null,
    );

    await click(one(container, ".empty-folder button")!);
    await wait(80);

    assert.deepEqual(picked, [null], "the picker was not opened, or opened twice");
    assert.ok(
      !transport.methods().includes("sandbox.start"),
      "a cancelled pick bound a folder anyway",
    );
    assert.equal(
      one(container, ".empty-folder-name")?.textContent,
      "api",
      "a cancelled pick cleared the folder that was already chosen",
    );
  });
});

describe("New chat files the conversation under a project", () => {
  const FOLDER = "D:/work/api";

  /** The `project` argument the window sent to `conversations.create`. */
  function createdWith(transport: FakeTransport): unknown {
    const request = transport.sent.find((r) => r.method === "conversations.create");
    return request?.params?.project;
  }

  test("with no project open it asks for a folder and files the chat there", async () => {
    // The case the user actually described: no folder chosen yet, so pick one
    // and put the chat inside it. Asserted on the *order* too -- binding the
    // folder before creating is what stops the chat being filed under whatever
    // was open before.
    const { container, transport, picked } = await mountWithPicker(
      {
        "sandbox.start": { running: true, project: FOLDER },
        "conversations.create": { conversation: conversation({ project: FOLDER }) },
      },
      async () => FOLDER,
    );

    await click(one(container, ".tab-new")!);
    await wait(80);

    assert.deepEqual(picked, [FOLDER], "the folder picker was never opened");
    assert.ok(
      transport.methods().includes("sandbox.start"),
      "the picked folder was never bound, so the chat's tools would have nothing to act on",
    );
    assert.equal(createdWith(transport), FOLDER, "the chat was not filed under the picked folder");

    const order = transport
      .methods()
      .filter((m) => m === "sandbox.start" || m === "conversations.create");
    assert.deepEqual(
      order,
      ["sandbox.start", "conversations.create"],
      "the folder must be bound before the chat is created",
    );
  });

  test("with a project already open it asks nothing", async () => {
    // The second chat in a folder is the common case. A dialog in front of it
    // every time would make the common path the slow one.
    const { container, transport, picked } = await mountWithPicker(
      {
        state: { ...BOOT.state, project: FOLDER },
        "conversations.create": { conversation: conversation({ project: FOLDER }) },
      },
      async () => "S:/somewhere/else",
    );

    await click(one(container, ".tab-new")!);
    await wait(80);

    assert.deepEqual(picked, [], "a project was open, so nothing should have been asked");
    assert.ok(!transport.methods().includes("sandbox.start"));
    assert.equal(createdWith(transport), FOLDER);
  });

  test("a cancelled picker creates nothing", async () => {
    // Cancelling is a normal outcome. An empty untitled conversation left
    // behind would make the button look like it had worked.
    const { container, transport, picked } = await mountWithPicker(
      { "conversations.create": { conversation: conversation() } },
      async () => null,
    );

    await click(one(container, ".tab-new")!);
    await wait(80);

    assert.deepEqual(picked, [null], "the picker was not opened at all");
    assert.ok(
      !transport.methods().includes("conversations.create"),
      "a cancelled picker still left a conversation behind",
    );
  });

  test("a folder that will not start produces no conversation", async () => {
    // A chat filed under a project that failed to open is a row the user cannot
    // work in. No row is the better failure, and it is what this returns.
    const { container, transport } = await mountWithPicker(
      {
        "sandbox.start": { running: false },
        "conversations.create": { conversation: conversation() },
      },
      async () => FOLDER,
    );

    await click(one(container, ".tab-new")!);
    await wait(80);

    assert.ok(
      !transport.methods().includes("conversations.create"),
      "a conversation was created under a folder that never opened",
    );
  });

  test("the list shows every project's chats, the open one's group first", async () => {
    // The window passes the list through and lets the panel group it. This is
    // the check that the *project* reaches the panel at all -- `state.project`
    // is what pins the active group, and it arrives on a different call from the
    // list it orders.
    const { container } = await mountWithPicker(
      {
        state: { ...BOOT.state, project: "D:/work/api" },
        "conversations.list": {
          conversations: [
            conversation({ id: "a", title: "Alpha work", project: "C:/x/tony" }),
            conversation({ id: "b", title: "Endpoint notes", project: "D:/work/api" }),
          ],
        },
      },
      async () => null,
    );

    await click(one(container, ".rail-toggle")!);
    assert.deepEqual(texts(container, ".chatrow-title"), [
      "Endpoint notes",
      "Alpha work",
    ]);
    assert.deepEqual(texts(container, ".chatlist-group-name"), ["api", "tony"]);
    assert.deepEqual(texts(container, ".chatlist-folder-name"), ["api"]);
  });

  test("the skills block counts the core's skills and Manage lands on the page", async () => {
    // The count is the core's, read at boot: the nav is the front door, and a
    // number that arrived a second after the panel did would be absent in the
    // frame the user looked at.
    const { container } = await mount({
      "skills.list": {
        skills: [
          { name: "review", description: "", source: "project", path: "p/review.md" },
          { name: "notes", description: "", source: "user", path: "u/notes.md" },
        ],
      },
    });
    await click(one(container, ".rail-toggle")!);
    await wait(40);
    assert.equal(one(container, ".chatlist-count")?.textContent, "2");

    // Settings has no Skills tab, so `Manage` opens the App tab, where the
    // section lists them. A control with no destination was the alternative.
    await click(one(container, ".chatlist-manage")!);
    await wait(40);
    assert.ok(one(container, ".settings-page"), "Manage did not open the settings page");
    assert.ok(
      all(container, ".settings-group h3").some((h) => h.textContent === "Skills"),
      "Manage did not land on the tab that lists the skills",
    );
  });

  test("changing the folder takes the open chat with it", async () => {
    // The whole feature in one flow: the folder is bound, and the chat you were
    // looking at is filed under it. The order matters -- a move sent before the
    // folder is bound would file the chat under the folder the pick never
    // reached, which is the disagreement `_bind_project` exists to prevent.
    const OPEN = "open-chat";
    const { container, transport } = await mountWithPicker(
      {
        state: { ...BOOT.state, project: "C:/x/tony", conversation: OPEN },
        "conversations.list": {
          conversations: [
            conversation({ id: OPEN, title: "Alpha work", project: "C:/x/tony" }),
          ],
        },
        "sandbox.start": { running: true, project: "D:/work/api" },
        "conversations.move": { conversation: conversation({ id: OPEN }) },
      },
      async () => "D:/work/api",
    );

    await click(one(container, ".rail-toggle")!);
    await click(one(container, ".chatlist-folder")!);
    await wait(80);

    const move = transport.sent.find((r) => r.method === "conversations.move");
    assert.ok(move, "the folder changed and the chat was left behind");
    assert.equal(move?.params?.id, OPEN);
    assert.equal(move?.params?.project, "D:/work/api");

    const order = transport
      .methods()
      .filter((m) => m === "sandbox.start" || m === "conversations.move");
    assert.deepEqual(order, ["sandbox.start", "conversations.move"]);
  });
});

// --- the tab names the conversation you are reading ------------------------
describe("the tab in the title bar", () => {
  const OPEN = "open-chat";

  test("deleting the open chat moves the window on to a fresh one", async () => {
    // Reported from the running app: delete the open chat, land on the empty
    // state, and the bar goes on naming a conversation that no longer exists.
    //
    // The cause was not the title. The window was left on *no* conversation --
    // `conversation` = "" -- and the tab reads its title out of the list by that
    // id, so it had nothing to name. The core's own delete handler says the
    // window "is moved on to a fresh one"; this is that, and it is why the tab
    // ends up naming the new chat rather than the deleted one.
    const FRESH = "fresh-chat";
    const { container, transport } = await mount({
      state: { ...BOOT.state, conversation: OPEN },
      "conversations.list": {
        conversations: [
          conversation({ id: OPEN, title: "Doomed chat" }),
          conversation({ id: FRESH, title: "New chat" }),
        ],
      },
      "conversations.delete": { id: OPEN, deleted: true },
      "conversations.create": {
        conversation: conversation({ id: FRESH, title: "New chat" }),
      },
    });

    assert.equal(one(container, ".tab-title")!.textContent, "Doomed chat");

    await click(one(container, ".rail-toggle")!);
    await contextMenu(one(container, ".chatrow")!);
    const item = all(document.body, ".rowmenu [role='menuitem']").find(
      (n) => n.textContent === "Delete",
    );
    assert.ok(item, "the row menu has no Delete in it");
    await click(item);
    await wait(80);

    assert.ok(
      transport.methods().includes("conversations.create"),
      "the deleted chat left the window with no conversation at all",
    );
    assert.equal(
      one(container, ".tab-title")!.textContent,
      "New chat",
      "the bar is still naming the conversation that was deleted",
    );
  });

  test("and a chat that is only being browsed does not move anything", async () => {
    // The other half, and the reason this cannot be "start a chat on any
    // delete": deleting a row you are not looking at must leave you where you
    // are, and must not add a conversation nobody asked for.
    const OTHER = "other-chat";
    const { container, transport } = await mount({
      state: { ...BOOT.state, conversation: OPEN },
      "conversations.list": {
        conversations: [
          conversation({ id: OPEN, title: "What I am reading" }),
          conversation({ id: OTHER, title: "Something else" }),
        ],
      },
      "conversations.delete": { id: OTHER, deleted: true },
    });

    await click(one(container, ".rail-toggle")!);
    await contextMenu(all(container, ".chatrow")[1]!);
    const item = all(document.body, ".rowmenu [role='menuitem']").find(
      (n) => n.textContent === "Delete",
    )!;
    await click(item);
    await wait(80);

    assert.ok(
      !transport.methods().includes("conversations.create"),
      "deleting somebody else's row started a chat",
    );
    assert.equal(one(container, ".tab-title")!.textContent, "What I am reading");
  });
});

// --- the permission menu, driven through the window ------------------------
describe("the permission menu reflects the core", () => {
  const steps = (c: HTMLElement) =>
    all(c, ".permchoice-step").map((e) => e.classList.contains("is-on"));

  /**
   * Open Settings, and wait for the panel to be on screen.
   *
   * The panel is behind an `Overlay`, which only mounts its children while it
   * is animating in, so a click on the rail button and an immediate lookup race
   * the mount. Polling for the modal rather than a fixed sleep keeps the test
   * honest about what it is waiting for.
   */
  const openSettings = async (c: HTMLElement) => {
    await click(one(c, '.rail-btn[aria-label="Settings"]')!);
    for (let i = 0; i < 50 && !one(c, ".settings-page"); i++) await wait(20);
  };

  test("Escape leaves the settings page, which is a page of the window now", async () => {
    // Settings is a mode rather than a pane of the sidebar, so Escape has one
    // thing to leave and one place to go: back to the conversation it replaced.
    //
    // And a menu inside the page still claims Escape first: the thinking dial is
    // a popover, it answers the key itself, and if the page answered it too then
    // closing a menu would leave the page behind it.
    // `useDismiss` claims it in the capture phase, which is what makes that
    // order possible -- see `SettingsMenus.test.tsx` for the other half.
    //
    // The permission ladder no longer needs that protection, and its absence is
    // the other half of this test: it is four rows on screen, with nothing to
    // dismiss, so there is no menu here for Escape to reach first even when the
    // ladder is showing.
    const { container } = await mount();
    await openSettings(container);
    assert.ok(one(container, ".settings-page"), "the settings page did not open");
    // The rail is gone with it -- this is the window changing rather than a
    // panel opening over it.
    assert.equal(
      one(container, '.rail-btn[aria-label="Settings"]'),
      null,
      "the rail is still on screen behind the settings page",
    );

    await push(() =>
      domWindow.document.dispatchEvent(
        new domWindow.KeyboardEvent("keydown", { key: "Escape", bubbles: true }),
      ),
    );
    await wait(exitDurationMs() + 60);
    assert.equal(
      one(container, ".settings-page"),
      null,
      "Escape left the settings page on screen",
    );
    assert.ok(
      one(container, '.rail-btn[aria-label="Settings"]'),
      "the window did not come back",
    );
  });

  test("and the back control leaves it too", async () => {
    // The page has two ways out and both are wanted: a labelled control for the
    // mouse, and Escape for the keyboard. The back button is the one the page
    // shows, so it is the one this asserts on -- Escape has the test above.
    const { container } = await mount();
    await openSettings(container);

    const back = one(container, ".settings-back")!;
    assert.equal(back.getAttribute("aria-label"), "Back to the chat");
    await click(back);
    await wait(60);

    assert.equal(one(container, ".settings-page"), null, "the back control did not leave");
    assert.ok(
      one(container, '.rail-btn[aria-label="Settings"]'),
      "the window did not come back",
    );
  });

  test("it draws the level the core reported, not a local default", async () => {
    // `state` is what a reloaded window reads, so it is the level that has to
    // be right. A menu seeded with its own default would agree with the core
    // today and disagree the first time anything changed it elsewhere.
    const { container, transport } = await mount({
      state: { ...BOOT.state, permission: "high" },
      "permission.list": {
        permission: "high",
        permissions: BOOT["permission.list"].permissions,
      },
    });

    assert.ok(
      transport.methods().includes("permission.list"),
      "the ladder was never read from the core",
    );
    // Nothing about the menu may exist before Settings is opened. That is the
    // point of the move: a control in the composer was on screen at all times,
    // and this asserts the panel is the only place it lives.
    assert.equal(
      one(container, ".permchoice"),
      null,
      "the permission menu is on screen without the settings panel open",
    );

    await openSettings(container);
    assert.deepEqual(texts(container, ".permchoice-value"), ["High"]);
    assert.deepEqual(steps(container), [true, true, true, false]);
  });

  test("choosing a level asks the core, which decides what is really in force", async () => {
    const { container, transport } = await mount({
      "permission.set": { permission: "full" },
    });

    await openSettings(container);
    assert.equal(
      one(container, ".permchoice-trigger"),
      null,
      "the ladder is behind a press again",
    );
    await click(all(container, ".permchoice-item")[3]);
    await wait(80);

    const request = transport.sent.find((r) => r.method === "permission.set");
    assert.equal(request?.params?.permission, "full");
    assert.deepEqual(texts(container, ".permchoice-value"), ["Full"]);
    assert.deepEqual(steps(container), [true, true, true, true]);
  });

  test("a level the core resolved differently is corrected", async () => {
    // An unrecognised name falls back to the core's default. A menu that echoed
    // the request back would be labelling a level the orchestrator is not
    // enforcing, which is the one thing this control must never do.
    const { container } = await mount({
      "permission.set": { permission: "low" },
    });

    await openSettings(container);
    await click(all(container, ".permchoice-item")[3]);
    await wait(80);

    assert.deepEqual(
      texts(container, ".permchoice-value"),
      ["Low"],
      "the ladder kept showing a level the core had resolved away",
    );
    assert.deepEqual(steps(container), [true, false, false, false]);
  });

  test("it is disabled while a turn is in flight", async () => {
    // Changing the ceiling under a half-built answer is how a turn comes back
    // obeying a rule that moved after it started.
    //
    // Driven by the core's own `turn.started` rather than by pressing send: the
    // fake's `send` answer carries no `turn_id`, so a click would leave the
    // window in `busy` only by accident, and a test that asserted on that would
    // be asserting on the fake's shape.
    const { container, transport } = await mount();
    await openSettings(container);
    // Every rung, because there is no trigger to carry the state: without one,
    // the rows are the control and a rung left enabled is a rung that can be
    // pressed mid-turn.
    const rungs = () => all(container, ".permchoice-item") as HTMLButtonElement[];
    assert.equal(rungs().length, 4, "the ladder did not render");
    assert.ok(rungs().every((rung) => !rung.disabled), "the ladder starts refused");

    await push(() => {
      transport.emit(pushed("turn.started", { model: "m" }, "t9"));
    });
    await wait(60);

    assert.ok(
      rungs().every((rung) => rung.disabled),
      "the permission could be changed while a turn was running",
    );
  });

  test("the thinking effort is in the same panel, and nowhere else", async () => {
    // Both controls answer "how much may this window do without asking", and
    // they used to be a bar above the composer and a native select in its
    // control row. Asserted together because the thing being protected is that
    // they are side by side in one place: a Thinking menu that stayed in the
    // composer would pass a test that only looked for it in Settings.
    //
    // Its own `reasoning.list`, because the boot fixture reports no dial --
    // which is the case where the menu must be absent, so a test asserting the
    // menu is there has to hand it a model that has one.
    const { container } = await mount({
      "reasoning.list": {
        supported: true,
        efforts: ["low", "high"],
        default_effort: "high",
        mandatory: false,
        effort: "high",
      },
    });
    assert.equal(
      one(container, ".composer-row select"),
      null,
      "the composer still has a platform control in it",
    );

    await openSettings(container);
    assert.deepEqual(texts(container, ".permchoice-label"), [
      "Permission",
      "Thinking",
    ]);
  });

  test("and a model with no dial gets no thinking menu beside the permission one", async () => {
    // The two negatives, because showing a dial that cannot change anything
    // teaches the reader that the row is decoration.
    const { container } = await mount();
    await openSettings(container);
    assert.deepEqual(
      texts(container, ".permchoice-label"),
      ["Permission"],
      "a menu appeared for a model that reports no efforts",
    );
  });
});


// --- starting the sandbox from the panel ------------------------------------
describe("the sandbox has a Start button", () => {
  const FOLDER = "D:/work/api";

  /**
   * Open Settings, and wait for the panel to be on screen.
   * is a helper that has to keep working for both of them.
   *
   * The folder controls live behind the panel's Project tab now, so opening
   * Settings is not enough to see them: choosing the tab is part of opening
   * this group, and doing it here keeps the four tests about the sandbox.
   */
  const openSettings = async (c: HTMLElement) => {
    await click(one(c, '.rail-btn[aria-label="Settings"]')!);
    for (let i = 0; i < 50 && !one(c, ".settings-page"); i++) await wait(20);
    await click(
      all(c, ".settings-tab").find((b) => (b.textContent ?? "").trim() === "Project")!,
    );
  };
  /**
   * The buttons of the Project folder group, as labels.
   *
   * Found by the group's own heading rather than by `.settings-row`, which is
   * not unique: the Model and API key groups use the same class, and a selector
   * loose enough to match all three would report Apply and Save key as if they
   * were sandbox controls.
   */
  const projectButtons = (c: HTMLElement): string[] => {
    const group = all(c, ".settings-group").find(
      (g) => one(g, "h3")?.textContent?.trim() === "Project folder",
    );
    assert.ok(group, "the Project folder group is missing from the panel");
    return all(group!, ".settings-row button.btn").map((b) =>
      (b.textContent ?? "").trim(),
    );
  };

  test("a folder with no sandbox offers Start, and Start sends no path", async () => {
    // The defect this fixes: the only thing that ever started a sandbox was the
    // folder picker, so a project restored at launch was unusable and the
    // panel said "stopped" with nothing to do about it.
    const { container, transport } = await mount({
      state: { ...BOOT.state, project: FOLDER, sandbox: "stopped" },
      "sandbox.start": { running: true, isolated: true, project: FOLDER },
    });
    await openSettings(container);

    assert.deepEqual(projectButtons(container), ["Change...", "Start"], "the panel offers no way to start the sandbox");
    const start = all(container, ".settings-row button.btn").find(
      (b) => (b.textContent ?? "").trim() === "Start",
    );
    assert.equal(
      (start as HTMLButtonElement).disabled,
      false,
      "the only start control is disabled on a connected window",
    );

    await click(start!);
    await wait(80);

    const request = transport.sent.find((r) => r.method === "sandbox.start");
    assert.ok(request, "Start did not reach the core");
    // Empty, not the path. The core falls back to the folder it has registered,
    // which is the same folder; sending it would let the two disagree about
    // which project the window is on.
    assert.equal(
      request?.params?.path,
      "",
      "Start restated the folder, so a window and a core could name different projects",
    );
  });

  test("a sandbox the core already has shows Stop and no Start", async () => {
    // Read off `state`, not off anything this window did. The sandbox is
    // shared and outlives the window, so a reload is the ordinary case where
    // the button has to be right without the window having clicked anything.
    const { container } = await mount({
      state: { ...BOOT.state, project: FOLDER, sandbox: "running" },
    });
    await openSettings(container);

    const labels = projectButtons(container);
    assert.deepEqual(labels, ["Change...", "Stop"]);
    assert.ok(
      !labels.includes("Start"),
      "the panel offered to start a sandbox that is already running",
    );
  });

  test("no folder means no Start, because there is nothing to start", async () => {
    const { container } = await mount({
      state: { ...BOOT.state, project: "", sandbox: "stopped" },
    });
    await openSettings(container);

    assert.deepEqual(projectButtons(container), ["Choose folder..."]);
  });

  test("while it is starting the button says so instead of inviting a second start", async () => {
    // A container takes seconds to come up. A button that still reads Start
    // for that window is a button the user clicks again, and the second start
    // is a second container on the same folder.
    const { container, transport } = await mount({
      state: { ...BOOT.state, project: FOLDER, sandbox: "stopped" },
    });
    await openSettings(container);

    await push(() =>
      transport.emit(pushed("sandbox.status", { status: "starting" })),
    );
    await wait(40);

    assert.deepEqual(projectButtons(container), ["Change...", "Starting..."]);
    const starting = all(container, ".settings-row button.btn")[1] as HTMLButtonElement;
    assert.equal(starting.disabled, true, "an in-flight start must not be clickable");
  });

  test("the folder note admits that Full does not run in the sandbox", async () => {
    // The sentence was unconditional: "tools are refused outside it", stated
    // one screen below a permission menu whose top rung runs commands on the
    // user's machine. The note is the only prose on this screen that says
    // where anything runs, so it has to carry the exception too.
    //
    // Asserted on the rendered text, so editing the note to be shorter or
    // vaguer without dropping the exception fails here.
    const { container } = await mount();
    await openSettings(container);

    const group = all(container, ".settings-group").find(
      (g) => one(g, "h3")?.textContent?.trim() === "Project folder",
    );
    assert.ok(group, "the Project folder group is missing from the panel");
    const note = one(group!, ".settings-note")?.textContent ?? "";
    assert.match(note, /Full/, "the note no longer says when this does not apply");
    assert.match(
      note,
      /on this computer/,
      "the note does not say what Full does instead",
    );
  });

  test("a sandbox that will not start says so instead of failing silently", async () => {
    // The outcome that used to be unreachable: `sandbox.start` returning
    // `running: false` on a folder that could not be mounted. A Start that
    // vanished with no word would leave the user pressing it again.
    const { container } = await mount({
      state: { ...BOOT.state, project: FOLDER, sandbox: "stopped" },
      "sandbox.start": { running: false, project: FOLDER },
    });
    await openSettings(container);

    await click(
      all(container, ".settings-row button.btn").find(
        (b) => (b.textContent ?? "").trim() === "Start",
      )!,
    );
    await wait(80);

    assert.match(
      texts(container, ".warn").join(" "),
      /did not start/i,
      "a sandbox that refused to start left no message",
    );
  });
});


// --- the usage tab -----------------------------------------------------------
describe("the usage tab", () => {
  const railUsage = (c: HTMLElement) =>
    one(c, '.rail-btn[aria-label="Usage dashboard"]')!;
  const tabTitles = (c: HTMLElement) =>
    all(c, ".tab-title").map((t) => (t.textContent ?? "").trim());

  test("the rail opens it as a tab of its own", async () => {
    // Not a pane and no longer only a view: it is a tab beside the chats, which
    // is what makes it something you can leave open and come back to.
    const { container } = await mount();
    assert.deepEqual(tabTitles(container), [], "the strip started with a tab in it");

    await click(railUsage(container));

    assert.deepEqual(tabTitles(container), ["Usage"]);
    assert.ok(one(container, ".usage"), "the dashboard is not showing");
    // The composer goes with the transcript: a text field under a chart would
    // offer a message for a conversation that is not on screen.
    assert.equal(one(container, ".composer"), null, "the composer is under the chart");
  });

  test("its own close button takes the tab away and brings the chat back", async () => {
    const { container } = await mount();
    await click(railUsage(container));

    const tab = all(container, ".tab").find((t) =>
      (t.textContent ?? "").includes("Usage"),
    )!;
    await click(one(tab, ".tab-close")!);

    assert.deepEqual(tabTitles(container), [], "the tab outlived its close button");
    assert.equal(one(container, ".usage"), null);
    assert.ok(one(container, ".composer"), "the composer did not come back");
  });

  test("pressing the rail again leaves the tab open behind the chat", async () => {
    // The same transition selecting a conversation makes: the view changes, the
    // tab does not close. That is what every other tab in this strip does.
    const { container } = await mount();
    await click(railUsage(container));
    await click(railUsage(container));

    assert.deepEqual(tabTitles(container), ["Usage"], "the tab was closed, not left open");
    assert.equal(one(container, ".usage"), null);
    assert.ok(one(container, ".composer"));
  });

  test("it is a tab, so it is not renameable", async () => {
    // A rename would be a name with nowhere to be stored: this tab is not a
    // conversation and has no id in the store.
    const { container } = await mount();
    await click(railUsage(container));
    const tab = all(container, ".tab").find((t) =>
      (t.textContent ?? "").includes("Usage"),
    )!;
    assert.equal(
      one(tab, ".tab-input"),
      null,
      "a name typed here would have nowhere to go",
    );
    assert.ok(one(tab, ".tab-open"), "the Usage tab is not selectable like the others");
  });
});


// --- named keys over the real protocol ---------------------------------------
describe("the keys pane over the real protocol", () => {
  /**
   * Open Settings and choose the Keys tab.
   *
   * The same two presses a person makes, because the wiring under test is what
   * turns a press into an RPC -- a component test can only prove the callback
   * was called, not that the window sent the name it was given.
   */
  const openKeys = async (c: HTMLElement) => {
    await click(one(c, '.rail-btn[aria-label="Settings"]')!);
    for (let i = 0; i < 50 && !one(c, ".settings-page"); i++) await wait(20);
    await click(
      all(c, ".settings-tab").find((b) => (b.textContent ?? "").trim() === "Keys")!,
    );
    await wait(60);
  };

  const keyGroup = (c: HTMLElement) =>
    all(c, ".settings-key-group").find(
      (g) => (one(g, ".settings-key-provider")?.textContent ?? "").trim() === "OpenRouter",
    )!;
  const openAddForm = async (c: HTMLElement) => {
    await click(
      all(c, ".btn").find((b) => (b.textContent ?? "").trim() === "Add new API key")!,
    );
    await wait(60);
  };

  // The boot table's own provider entry is stale (a display name and has_key),
  // so these tests answer providers.list with the registry shape the core
  // actually sends -- otherwise the section is titled "OpenRouter" and every
  // label the panel writes from the provider name is wrong.
  const PROVIDERS = {
    providers: [{ name: "openrouter", models: [], has_credentials: true }],
  };

  test("saving a named key sends the name, the key and the provider", async () => {
    const { container, transport } = await mount({
      "providers.list": PROVIDERS,
      "key.list": [],
      "key.save": { provider: "openrouter", name: "work", saved: true, listed: true },
    });
    await openKeys(container);
    await openAddForm(container);

    await setValue(
      one(container, '[aria-label="Name for a new openrouter key"]') as HTMLInputElement,
      "work",
    );
    await setValue(
      one(container, '[aria-label="New API key for openrouter"]') as HTMLInputElement,
      "sk-typed",
    );
    await click(one(container, ".settings-key-new .settings-key-actions .btn")!);
    await wait(80);

    const sent = transport.sent.find((r) => r.method === "key.save");
    assert.ok(sent, "Save never reached the core");
    assert.deepEqual(sent?.params, {
      provider: "openrouter",
      api_key: "sk-typed",
      name: "work",
    });
  });

  test("Use sends key.activate with that row's name", async () => {
    const { container, transport } = await mount({
      "providers.list": PROVIDERS,
      "key.list": [
        { provider: "openrouter", name: "default", active: true },
        { provider: "openrouter", name: "work", active: false },
      ],
      "key.activate": { provider: "openrouter", name: "work", active: true },
    });
    await openKeys(container);
    const group = keyGroup(container);

    await click(one(group, ".settings-key-use")!);
    await wait(80);

    const sent = transport.sent.find((r) => r.method === "key.activate");
    assert.ok(sent, "Use never reached the core");
    assert.deepEqual(sent?.params, { provider: "openrouter", name: "work" });
  });
});


// --- sending with nothing configured ------------------------------------------
describe("sending with no provider bound", () => {
  test("send opens Settings on the Keys tab instead of banner error", async () => {
    // Switching tracks needs no key, so the toggle stays silent; sending is
    // the act that needs one. The message is never attempted -- no `send`
    // goes out and no red banner appears -- and the window lands where the
    // key goes.
    const { container, transport } = await mount({
      state: { ...BOOT.state, provider: "", model: "", bound: false },
    });
    // `mount` waits on the bound provider's name in the status bar, which a
    // keyless boot never paints; the wait above exhausted itself instead.
    await setValue(composerField(container)!, "hello?");
    await click(one(container, '[aria-label="Send"]')!);
    await wait(80);

    assert.ok(
      !transport.methods().includes("send"),
      "a message went out with no provider to send it",
    );
    assert.ok(one(container, ".settings-page"), "send did not open Settings");
    const keysTab = all(container, ".settings-tab").find(
      (b) => (b.textContent ?? "").trim() === "Keys",
    );
    assert.equal(
      keysTab?.getAttribute("aria-selected"),
      "true",
      "Settings did not land on the Keys tab",
    );
  });

  test("send with a provider bound still sends", async () => {
    // The guard is the missing provider, not the sending: a bound window
    // must not detour through Settings on every message.
    const { container, transport } = await mount({
      send: { turn_id: "t1" },
    });
    await setValue(composerField(container)!, "hello?");
    await click(one(container, '[aria-label="Send"]')!);
    await wait(80);

    assert.ok(transport.methods().includes("send"), "a bound send never went out");
    assert.equal(one(container, ".settings-page"), null, "a bound send opened Settings");
  });
});


/**
 * A local model on this machine's CPU is a plain chat model.
 *
 * It is offered in Chat mode and nowhere else, because every other mode exists
 * to have the model *act*. The window has to reflect that, and it has to keep
 * reflecting it: the list depends on the mode, so a list read once at boot
 * would go stale the moment the mode changed.
 */
describe("a chat-only provider is offered in Chat mode only", () => {
  const FOLDER = "D:/work/api";
  const LOCAL = {
    providers: [
      { name: "openrouter", models: [], has_credentials: true },
      { name: "airllm", models: ["Qwen/Qwen2.5-Coder-0.5B-Instruct"], has_credentials: false, chat_only: true },
    ],
  };

  // The boot table has no Chat mode, and Chat is the mode this is about.
  const MODES = {
    modes: [
      { name: "chat", label: "Chat", writes: false },
      { name: "build", label: "Build", writes: true },
      { name: "plan", label: "Plan", writes: false },
    ],
    mode: "build",
  };

  /**
   * The composer's modes, as the chip's menu lists them.
   *
   * The mode is one chip with a menu rather than a row of pills -- see
   * `ModeChip` -- so "what does the composer offer" is the menu's labels, which
   * means opening it. A conversation with exactly one mode draws a static label
   * and no menu, and that label is the whole answer.
   */
  const modeLabels = async (c: HTMLElement): Promise<string[]> => {
    const chip = one(c, '.composer .modechip');
    assert.ok(chip, "the composer has no mode chip");
    if (chip.classList.contains("is-static")) {
      return [(chip.textContent ?? "").trim()];
    }
    if (chip.getAttribute("aria-expanded") !== "true") await click(chip);
    return texts(c, '.composer .modechip-option-label').map((t) => (t ?? "").trim());
  };

  /**
   * Press a mode in the chip's menu.
   *
   * Scoped to the composer, because the Track toggle in the title bar carries
   * its own "Build" button: an unscoped find would press the toggle and mint a
   * conversation instead of re-moding the open one.
   *
   * The same press a person makes, because the wiring under test is the
   * request the window sends, not the callback it calls.
   */
  const pressMode = async (c: HTMLElement, label: string) => {
    const chip = one(c, ".composer .modechip");
    assert.ok(chip, "the composer has no mode chip");
    await click(chip);
    const option = all(c, ".composer .modechip-option").find(
      (b) => one(b, ".modechip-option-label")?.textContent === label,
    );
    assert.ok(option, `there is no "${label}" mode in the chip's menu`);
    await click(option);
    await wait(80);
  };

  /**
   * Press the track toggle in the top bar.
   *
   * Crossing tracks mints a fresh conversation in the other one, so this
   * needs a `conversations.create` answer the way a mode press needs a
   * `mode.set` one.
   */
  const pressTrack = async (c: HTMLElement, label: string) => {
    const toggle = all(c, '.topbar-modes[aria-label="Track"] .topbar-mode').find(
      (b) => (b.textContent ?? "").trim() === label,
    );
    assert.ok(toggle, `there is no "${label}" track toggle`);
    await click(toggle);
    await wait(80);
  };

  test("crossing to the chat track mints a conversation and re-reads providers", async () => {
    // Not a mode switch: the toggle starts a fresh chat-track conversation
    // rather than re-moding the open one, so nothing is cleared and nothing
    // needs confirming. The provider list is still re-read, because what may
    // be offered depends on where the window landed.
    const { container, transport } = await mount({
      state: { ...BOOT.state, project: FOLDER },
      "providers.list": LOCAL,
      "mode.list": MODES,
      "conversations.create": {
        conversation: conversation({
          id: "b".repeat(32),
          title: "New chat",
          project: FOLDER,
          message_count: 0,
          track: "chat",
        }),
        mode: "chat",
        disconnected_provider: "",
      },
    });

    const before = transport.sent.filter((r) => r.method === "providers.list").length;

    await pressTrack(container, "Chat");
    await wait(80);

    const created = transport.sent.find((r) => r.method === "conversations.create");
    assert.deepEqual(
      created?.params,
      { project: FOLDER, track: "chat" },
      "the toggle did not ask for a chat-track conversation",
    );
    assert.equal(
      transport.sent.filter((r) => r.method === "mode.set").length,
      0,
      "crossing tracks re-moded the open conversation instead of minting",
    );
    const after = transport.sent.filter((r) => r.method === "providers.list").length;
    assert.ok(
      after > before,
      "the provider list was not re-read after the track changed",
    );
    assert.deepEqual(
      await modeLabels(container),
      ["Chat"],
      "the composer still offers working modes in a chat-track conversation",
    );
  });

  test("opening a chat-track conversation adopts it without re-moding", async () => {
    // The core sets the track's mode while loading, so the window paints the
    // reply's mode rather than sending a `mode.set` of its own -- which would
    // clear the transcript that was just loaded.
    const { container, transport } = await mount({
      "providers.list": LOCAL,
      "mode.list": MODES,
      "conversations.list": {
        conversations: [conversation({ title: "Talk", track: "chat" })],
      },
      "conversations.switch": {
        conversation: conversation({ title: "Talk", track: "chat" }),
        messages: [],
        mode: "chat",
        disconnected_provider: "",
      },
    });

    await click(one(container, ".rail-toggle")!);
    await click(one(container, ".chatrow-open")!);
    await wait(120);

    assert.ok(
      transport.methods().includes("conversations.switch"),
      "the row did not switch",
    );
    assert.equal(
      transport.methods().filter((m) => m === "mode.set").length,
      0,
      "opening the conversation re-moded instead of adopting the reply",
    );
    assert.deepEqual(
      await modeLabels(container),
      ["Chat"],
      "the composer still offers working modes in a chat-track conversation",
    );
  });

  test("a chat drops the workspace switch, a build keeps it", async () => {
    // Code, Docs and Trajectory are views of a project conversation; a chat has
    // no project to view. The switch lives in the nav's head, so this opens the
    // nav for each track and reads it there.
    const BUILD_ID = "a".repeat(32);
    const CHAT_ID = "b".repeat(32);
    const { container } = await mount({
      "providers.list": LOCAL,
      "mode.list": MODES,
      "conversations.list": {
        conversations: [
          conversation({ id: BUILD_ID, title: "Work", track: "build" }),
          conversation({ id: CHAT_ID, title: "Talk", track: "chat" }),
        ],
      },
      "conversations.switch": (request: { params: { id: string } }) =>
        request.params.id === CHAT_ID
          ? {
              conversation: conversation({ id: CHAT_ID, title: "Talk", track: "chat" }),
              messages: [],
              mode: "chat",
              disconnected_provider: "",
            }
          : {
              conversation: conversation({ id: BUILD_ID, title: "Work", track: "build" }),
              messages: [],
              mode: "build",
              disconnected_provider: "",
            },
    });

    await click(one(container, ".rail-toggle")!);
    await wait(40);
    assert.ok(one(container, ".viewswitch"), "a build lost its workspace switch");

    const chatRow = all(container, ".chatrow-open").find((row) =>
      row.textContent?.includes("Talk"),
    );
    assert.ok(chatRow, "the chat row is missing");
    await click(chatRow!);
    await wait(exitDurationMs() + 80);

    await click(one(container, ".rail-toggle")!);
    await wait(40);
    assert.equal(
      one(container, ".viewswitch"),
      null,
      "the workspace switch survived into a chat",
    );
  });

  test("a provider the mode could not keep is reported, not silently dropped", async () => {
    const { container } = await mount({
      "providers.list": LOCAL,
      "mode.list": MODES,
      "mode.set": {
        mode: "build",
        label: "Build",
        writes: true,
        disconnected_provider: "airllm",
      },
    });

    // Plan, not Build: Build is the mode in force, and the chip reports a
    // *change* -- pressing the mode you are already in is a no-op by design,
    // where the old row of pills re-sent it. The fake replies "build" to any
    // `mode.set`, so what comes back is still the switch this test is about.
    await pressMode(container, "Plan");
    await wait(120);

    const banner = texts(container, ".banner").join(" ");
    assert.match(
      banner,
      /airllm/,
      "the user was not told the local model was disconnected",
    );
  });

  test("no disconnection means no banner", async () => {
    const { container } = await mount({
      "providers.list": LOCAL,
      "mode.list": MODES,
      "mode.set": { mode: "build", label: "Build", writes: true },
    });

    await pressMode(container, "Plan");
    await wait(120);

    const banner = texts(container, ".banner").join(" ");
    assert.doesNotMatch(banner, /airllm/);
  });
});


// --- Code mode: a different window, not a different pane ---------------------
describe("Code mode takes over the window", () => {
  const FOLDER = "D:/work/api";
  const TREE = {
    entries: [
      { path: "src", kind: "dir" },
      { path: "src/app.ts", kind: "file" },
      { path: "README.md", kind: "file" },
    ],
    truncated: false,
  };
  const SOURCE = {
    kind: "text",
    path: "src/app.ts",
    content: "const a = 1;\n",
    total_lines: 2,
    language: "typescript",
    size: 13,
  };

  // A chat is open, because the point of the first test is that Agent mode's
  // rail and tab strip *stop being there* in Code mode, while its conversation
  // and composer move into the helper. With no conversation at all the strip
  // is empty in both modes, so the assertion would pass for a window that
  // never had a tab and prove nothing about the switch.
  const OPEN = "open-chat";

  const mountCode = (results: Record<string, unknown> = {}) =>
    mount({
      state: { ...BOOT.state, project: FOLDER, conversation: OPEN },
      "conversations.list": {
        conversations: [
          conversation({ id: OPEN, title: "Alpha work", project: FOLDER }),
        ],
      },
      "mode.list": {
        modes: [
          { name: "chat", label: "Chat", description: "Talk. Nothing is read, run or changed.", writes: false },
          { name: "build", label: "Build", description: "Full access. Read, write and run commands.", writes: true },
          { name: "plan", label: "Plan", description: "Read and search only.", writes: false },
        ],
        mode: "build",
      },
      "files.tree": TREE,
      "files.read": SOURCE,
      ...results,
    });

  /**
   * Press one of the switch's three segments, from wherever it currently is.
   *
   * The switch moved out of the title bar and into the nav's head, and in
   * jsdom -- where no media query matches -- the nav starts closed. So a test
   * that wants to leave Agent has to open the nav first, exactly as a user on a
   * narrow window does: the rail's toggle is what puts the head, and the switch
   * in it, on screen. Code draws the same switch in its explorer head, so the
   * second half of the journey needs no toggle.
   */
  const switchTo = async (c: HTMLElement, label: string) => {
    if (!one(c, ".viewswitch")) {
      await click(one(c, ".rail-toggle")!);
      await wait(20);
    }
    const option = all(c, ".viewswitch-option").find((b) => b.textContent === label)!;
    await click(option);
  };

  const rowNamed = (c: HTMLElement, name: string) =>
    all(c, ".tree-row").find((row) => one(row, ".tree-name")?.textContent === name)!;

  test("entering it replaces the chat window with the project", async () => {
    // What "mode" means here, and the reason it is not a pane swap: the rail
    // and the tab strip belong to Agent mode, while the conversation itself
    // moves into Code mode's assistant panel. The rail and strip are asserted
    // *absent* rather than merely unused, because leaving them mounted is the
    // cheap way to get this wrong and it looks almost right.
    const { container } = await mountCode();

    // Agent mode first, so the assertions below are about a change that
    // happened rather than about a window that never had these things.
    assert.ok(one(container, ".rail"), "no rail in agent mode");
    assert.ok(one(container, ".composer-inner textarea"), "no composer in agent mode");
    assert.ok(all(container, ".tab-title").length > 0, "no chat tabs in agent mode");
    assert.ok(one(container, ".tab-new"), "the strip has no new-chat button in agent mode");

    await switchTo(container, "Code");
    await wait(40);

    assert.equal(container.querySelector(".app")!.getAttribute("data-mode"), "code");
    assert.equal(one(container, ".rail"), null, "the chat rail is still on screen");
    assert.equal(all(container, ".tab-title").length, 0, "the chat tabs are still there");
    // The "+" belongs to the strip, and a strip that is gone leaves a lone "+"
    // beside the app's mark with nothing to be a "+" of.
    assert.equal(one(container, ".tab-new"), null, "a new-chat button in an editor");
    assert.ok(one(container, ".code-explorer"), "no project explorer");
    assert.ok(one(container, ".helper"), "no assistant panel");
    assert.ok(one(container, ".helper .composer-inner textarea"), "the helper has no composer");
    // One shared conversation, not a second composer beside the Agent one. The
    // Agent composer unmounts when Code mode mounts the helper's copy.
    assert.equal(all(container, ".composer").length, 1, "the conversation was duplicated");
    assert.ok(one(container, ".main"), "the editor column is missing");
  });

  /**
   * The Docs workspace, mounted with one document in it.
   *
   * The replies are the shapes `docs.list` and `docs.read` send -- a summary row
   * and a full document with its revisions -- because the point of these tests is
   * the wiring between the window and the core, not the sanitizer (which has its
   * own file, `docs.test.ts`).
   */
  const DOC_PATH = "docs/plan.html";
  const docReply = (html: string) => ({
    path: DOC_PATH,
    title: "Plan",
    html,
    // The head the core sends now: no `text`, and `chars` counted in bytes.
    chars: new TextEncoder().encode(html).length,
    words: 4,
    updated_at: 1,
    revisions: [],
  });

  const mountDocs = (results: Record<string, unknown> = {}) =>
    mountCode({
      "docs.list": {
        docs: [{ path: DOC_PATH, title: "Plan", chars: 30, words: 4, updated_at: 1 }],
      },
      "docs.read": docReply("<h1>Plan</h1><p>Ship it.</p>"),
      // The save answers with the document it stored, which is what the core
      // does: the reply is the new revision list and the counts, and the window
      // takes its next state from it rather than from what it hoped it wrote.
      "docs.save": (request: { params: { html: string } }) => docReply(request.params.html),
      ...results,
    });

  test("Docs is the other editor workspace: a list, a page, the assistant", async () => {
    const { container, transport } = await mountDocs();

    await switchTo(container, "Docs");
    await wait(40);

    assert.equal(container.querySelector(".app")!.getAttribute("data-mode"), "docs");
    assert.ok(one(container, ".doclist"), "no document list");
    assert.ok(one(container, ".main"), "the page column is missing");
    // The rail and the chat tabs belong to Agent, exactly as they do in Code.
    assert.equal(one(container, ".rail"), null, "the chat rail came along");
    assert.equal(all(container, ".tab-title").length, 0, "the chat tabs came along");
    // The list is read on entry, and the conversation is the *same* conversation
    // in the column beside the page -- one composer, not a second one.
    assert.ok(transport.methods().includes("docs.list"), "the list was never read");
    assert.ok(one(container, ".helper .composer-inner textarea"), "no assistant composer");
    assert.equal(all(container, ".composer").length, 1, "the conversation was duplicated");

    // And the way back is on the page. Docs draws neither the rail nor the
    // conversation panel, and the switch lives in their heads -- without the
    // copy in the document list's head, entering Docs was a one-way door.
    const back = all(container, ".doclist .viewswitch-option").find(
      (option) => option.textContent === "Agent",
    );
    assert.ok(back, "the docs workspace has no switch back");
    await click(back!);
    await wait(40);
    assert.equal(container.querySelector(".app")!.getAttribute("data-mode"), "agent");
  });

  test("a document opens into the page, and typing writes it back", async () => {
    const { container, transport } = await mountDocs();
    await switchTo(container, "Docs");
    await wait(40);

    // Before a row is chosen the pane is a signpost rather than a blank sheet.
    assert.equal(one(container, ".doc-surface"), null, "an empty page was drawn");
    await click(one(container, ".docrow-open")!);
    await wait(40);

    const surface = one(container, ".doc-surface")!;
    assert.match(surface.innerHTML, /Ship it\./, "the document did not reach the page");
    assert.ok(transport.methods().includes("docs.read"));

    // Typing reports markup upward; the App debounces the write, so the save
    // arrives on its own timer rather than on the keystroke.
    await act(async () => {
      surface.innerHTML = "<h1>Plan</h1><p>Changed.</p>";
      surface.dispatchEvent(new domWindow.Event("input", { bubbles: true }));
    });
    assert.equal(one(container, ".doc")!.getAttribute("data-state"), "dirty");
    await wait(900);

    const saved = transport.sent.filter((request) => request.method === "docs.save").pop();
    assert.ok(saved, "typing never reached the core");
    assert.match(String((saved!.params as { html: string }).html), /Changed\./);
    assert.equal((saved!.params as { path: string }).path, DOC_PATH);
  });

  test("the assistant's edit arrives in the page while the turn runs", async () => {
    // The one that makes this a Docs workspace rather than a text box: a
    // `doc.changed` frame from the core reloads the open document *without* the
    // user having asked, so a write made mid-turn is on screen when it happens.
    let reads = 0;
    const { container, transport } = await mountDocs({
      "docs.read": () => {
        reads += 1;
        return docReply(
          reads > 1
            ? "<h1>Plan</h1><p>Rewritten by the assistant.</p>"
            : "<h1>Plan</h1><p>Ship it.</p>",
        );
      },
    });
    await switchTo(container, "Docs");
    await wait(40);
    await click(one(container, ".docrow-open")!);
    await wait(40);
    assert.match(one(container, ".doc-surface")!.innerHTML, /Ship it\./);

    await push(() => {
      transport.emit({
        event: true,
        type: "doc.changed",
        seq: 1,
        turn_id: "turn-1",
        payload: { path: DOC_PATH, title: "Plan", source: "agent" },
      } as CoreEvent);
    });
    await wait(60);

    assert.match(
      one(container, ".doc-surface")!.innerHTML,
      /Rewritten by the assistant\./,
      "the page did not redraw for an edit it did not make",
    );
    assert.ok(reads > 1, "the core was never asked what the document says now");
  });

  test("the page works against a core that answers the head, not the ring", async () => {
    // The frozen wire change: `docs.read`/`docs.save`/`docs.undo` answer the
    // document *head* -- `history_count` and a `latest_revision` with no
    // markup -- and no `revisions` array at all. The window must not need its
    // core to be the same vintage as itself: the two halves ship separately.
    const head = (html: string, source = "user") => ({
      path: DOC_PATH,
      title: "Plan",
      html,
      chars: new TextEncoder().encode(html).length,
      words: 4,
      updated_at: 1,
      history_count: 1,
      latest_revision: { id: "r1", at: 1, source, title: "Plan" },
    });
    const { container, transport } = await mountDocs({
      "docs.read": head("<h1>Plan</h1><p>Ship it.</p>"),
      "docs.save": (request: { params: { html: string } }) => head(request.params.html),
    });

    await switchTo(container, "Docs");
    await wait(40);
    await click(one(container, ".docrow-open")!);
    await wait(40);
    assert.match(one(container, ".doc-surface")!.innerHTML, /Ship it\./);
    // A user's own write, in the head shape, is not an agent edit: no bar.
    assert.equal(one(container, ".doc-notice"), null, "a user's save was announced as the agent's");

    await act(async () => {
      const surface = one(container, ".doc-surface")!;
      surface.innerHTML = "<h1>Plan</h1><p>Changed.</p>";
      surface.dispatchEvent(new domWindow.Event("input", { bubbles: true }));
    });
    await wait(900);

    const saved = transport.sent.filter((request) => request.method === "docs.save").pop();
    assert.ok(saved, "typing never reached the core");
    // And the reply it took its next state from was a head, so the page is not
    // quietly depending on a ring that is no longer sent.
    assert.equal(one(container, ".doc")!.getAttribute("data-state"), "saved");
    assert.equal(one(container, ".doc-notice"), null);
    assert.equal(one(container, ".doc-head-state")!.textContent, "Saved");
  });

  test("an agent's edit announced from a head-shaped reply", async () => {
    // The reload after `doc.changed` is the other reply the split changed: the
    // newest revision arrives as `latest_revision`, without its html.
    let reads = 0;
    const head = (html: string, source: string) => ({
      path: DOC_PATH,
      title: "Plan",
      html,
      chars: new TextEncoder().encode(html).length,
      words: 4,
      updated_at: 1,
      history_count: 1,
      latest_revision: { id: "r1", at: 1, source, title: "Plan" },
    });
    const { container, transport } = await mountDocs({
      "docs.read": () => {
        reads += 1;
        return reads > 1
          ? head("<h1>Plan</h1><p>Rewritten by the assistant.</p>", "agent")
          : head("<h1>Plan</h1><p>Ship it.</p>", "restore");
      },
    });

    await switchTo(container, "Docs");
    await wait(40);
    await click(one(container, ".docrow-open")!);
    await wait(40);
    assert.ok(one(container, ".doc-notice"), "a restored version went unannounced");

    await push(() => {
      transport.emit({
        event: true,
        type: "doc.changed",
        seq: 1,
        turn_id: "turn-1",
        payload: { path: DOC_PATH, title: "Plan", source: "agent" },
      } as CoreEvent);
    });
    await wait(60);

    assert.match(
      one(container, ".doc-surface")!.innerHTML,
      /Rewritten by the assistant\./,
      "the page did not redraw from a head-shaped reply",
    );
    assert.match(
      one(container, ".doc-notice")!.textContent ?? "",
      /assistant edited this document/,
    );
  });

  test("the trajectory tab shows the raw traffic, full width", async () => {
    const { container } = await mount();

    await switchTo(container, "Trajectory");
    await wait(40);

    assert.equal(
      container.querySelector(".app")!.getAttribute("data-mode"),
      "trajectory",
    );
    // The log takes the whole centre, and the strip goes with the conversation
    // it lists -- but the rail stays: Trajectory is a workspace beside Agent,
    // not a page that replaces the window, and the rail is the only way to
    // bring the nav back to switch away again on a narrow window.
    assert.ok(one(container, ".rail"), "trajectory lost the app's rail");
    assert.equal(all(container, ".tab-title").length, 0, "chat tabs are on screen");
    assert.ok(one(container, ".traj"), "the trajectory view did not mount");
    assert.ok(one(container, ".traj-empty"), "a fresh window has no traffic yet");
  });

  test("the helper can be put away without losing the conversation", async () => {
    const { container } = await mountCode();
    await switchTo(container, "Code");
    await wait(40);

    const toggle = one(container, ".helper-toggle") as HTMLButtonElement;
    assert.equal(toggle.getAttribute("aria-label"), "Hide the assistant");
    await click(toggle);
    await wait(20);

    // The header remains so the panel has a way back; only the shared
    // conversation body goes away.
    assert.ok(one(container, ".helper"), "hiding the assistant removed its way back");
    assert.equal(one(container, ".helper-body"), null, "the helper body stayed mounted");
    assert.equal(all(container, ".composer").length, 0, "a hidden helper kept its composer");

    await click(one(container, ".helper-toggle")!);
    await wait(20);
    assert.ok(one(container, ".helper .composer-inner textarea"), "the helper did not restore its composer");
    assert.equal(all(container, ".composer").length, 1, "restoring the helper duplicated the conversation");
  });

  test("the track toggle offers chatting beside the agent modes", async () => {
    const { container } = await mountCode();
    await switchTo(container, "Code");
    await wait(40);

    assert.deepEqual(
      all(container, '.topbar-modes[aria-label="Track"] .topbar-mode').map(
        (pill) => (pill.textContent ?? "").trim(),
      ),
      ["Chat", "Build"],
    );
    // The helper carries the conversation's one composer, so its chip is the
    // same control in a different column -- and it offers the same modes.
    await click(one(container, '.helper .modechip')!);
    assert.deepEqual(texts(container, '.helper .modechip-option-label'), [
      "Build",
      "Plan",
    ]);
  });

  test("the toggle mints in the other track instead of re-moding", async () => {
    const { container, transport } = await mountCode({
      "conversations.create": {
        conversation: conversation({
          id: "b".repeat(32),
          title: "New chat",
          project: FOLDER,
          message_count: 0,
          track: "chat",
        }),
        mode: "chat",
        disconnected_provider: "",
      },
    });
    await switchTo(container, "Code");
    await wait(40);

    const toggle = all(container, '.topbar-modes[aria-label="Track"] .topbar-mode').find(
      (b) => (b.textContent ?? "").trim() === "Chat",
    )!;
    await click(toggle);
    await wait(80);

    const created = transport.sent.find((r) => r.method === "conversations.create");
    assert.deepEqual(
      created?.params,
      { project: FOLDER, track: "chat" },
      "selecting Chat did not ask the core for a chat-track conversation",
    );
    assert.equal(
      transport.sent.filter((r) => r.method === "mode.set").length,
      0,
      "the toggle re-moded instead of minting, clearing the open transcript",
    );
    // A chat has no workspace switch (Agent / Code / Docs / Trajectory are
    // views of a project conversation), so crossing into one from Code has to
    // bring the window back to the conversation -- otherwise it is left in a
    // workspace with no control to leave it.
    assert.equal(
      container.querySelector(".app")!.getAttribute("data-mode"),
      "agent",
      "a chat left the window in Code, which it has no switch to leave from",
    );
    assert.match(
      one(container, ".hint")?.textContent ?? "",
      /Nothing is read, run or changed/,
      "the helper does not explain Chat's lack of reach",
    );
  });

  test("the explorer lists the current project", async () => {
    const { container } = await mountCode();
    await switchTo(container, "Code");
    await wait(40);

    assert.deepEqual(texts(container, ".code-explorer .tree-name"), [
      "README.md",
      "src",
      "app.ts",
    ]);
    assert.equal(
      one(container, ".code-explorer-project")!.textContent,
      FOLDER,
      "the explorer must say which project it is showing",
    );
  });

  test("a file opens beside the tree, which stays put", async () => {
    const { container } = await mountCode();
    await switchTo(container, "Code");
    await wait(40);

    await click(rowNamed(container, "app.ts"));
    for (let i = 0; i < 50 && !one(container, ".code-viewer"); i++) await wait(20);

    assert.ok(one(container, ".code-viewer"), "the file did not open");
    assert.ok(one(container, ".code-explorer"), "opening a file must not replace the explorer");
    assert.match(one(container, ".code-body")!.textContent ?? "", /const a = 1;/);
  });

  test("going back brings the conversation, the rail and the tabs", async () => {
    const { container } = await mountCode();
    await switchTo(container, "Code");
    await wait(40);

    await switchTo(container, "Agent");
    await wait(40);

    assert.equal(container.querySelector(".app")!.getAttribute("data-mode"), "agent");
    assert.ok(one(container, ".rail"), "the rail did not come back");
    assert.ok(one(container, ".composer-inner textarea"), "the composer did not come back");
    assert.equal(one(container, ".code-explorer"), null, "the explorer outlived the mode");
  });

  test("with no folder open there is no code half to enter", async () => {
    // The switch is in the nav's head in both modes, so the disabled state is
    // what says why nothing happens -- and its tooltip is the only explanation.
    const { container } = await mount();
    await switchTo(container, "Code");
    const code = all(container, ".viewswitch-option").find(
      (b) => b.textContent === "Code",
    )!;

    assert.equal((code as HTMLButtonElement).disabled, true);
    assert.match(code.getAttribute("title") ?? "", /project folder/i);
  });
});


// --- the pet, from the app's side of the wire --------------------------------

/**
 * A host that records what the app said to the card, and nothing else.
 *
 * **This is the one link in the pet's chain nothing else covers.** The card's
 * drawing is `petcard.test.tsx`, the words are `pet-status.test.ts`, and the
 * window is `tests/unit/test_pet.py` -- all three verified on their own. What was
 * not is the wiring between them: `App` reading the reducer and pushing a status
 * is a call into another process, and this feature has already failed once in
 * exactly the way that reading cannot catch -- an effect that pushed nothing
 * because the bridge was not there yet, which looks identical to an effect that
 * was never written.
 *
 * `window.pywebview.api` is the whole surface the window can reach, so recording
 * `pet` here records precisely what the host would have been told.
 *
 * **What it records is not only this window, so nothing below asserts a total.**
 * Every other test in this file mounts a window with no host at all, and each of
 * those leaves a `whenHostReady` timer running -- it is what lets a `vite dev`
 * page conclude there is no host -- which settles three seconds later against
 * whatever host is installed *then*, which is one of the ones below. Measured:
 * the same four tests report `['state', 'status']` alone and
 * `['state', 'status', 'state', 'status']` in a whole-file run. The calls are
 * harmless (an unmounted page asking a read-only question), but a count of them
 * is not a fact about this window, so the assertions are about what was said and
 * about the difference across an action.
 */
let pet: { action: string; payload?: Record<string, unknown> }[] = [];

function insideHost(card: { open: boolean; wanted: boolean }): void {
  pet = [];
  // The card's state, and it *changes*: `show` and `hide` are the two actions
  // that move it, exactly as `Bridge.pet` moves it. A fake that answered the same
  // shape for every action could not tell a press that worked from one that did
  // nothing, which is the whole of what the test below is asking.
  let open = card.open;
  let wanted = card.wanted;
  (window as unknown as Record<string, unknown>).pywebview = {
    api: {
      pet: (action: string, payload?: Record<string, unknown>) => {
        pet.push({ action, payload });
        if (action === "show") {
          open = true;
          wanted = true;
        }
        if (action === "hide") {
          open = false;
          wanted = false;
        }
        return Promise.resolve({ open, wanted });
      },
      // Not the pet's, and it is here because it is the app's: `useWindowControls`
      // reads the maximized state on mount, and a host that answers everything
      // except this one prints a warning that has nothing to do with the test
      // that caused it.
      window_state: () => Promise.resolve({ maximized: false }),
    },
  };
}

afterEach(() => {
  delete (window as unknown as Record<string, unknown>).pywebview;
});

/** What the app has said to the card, in order. */
const said = () => pet.map((call) => call.action);

/** Every status pushed, which is what the card would have drawn, in order. */
const statuses = () =>
  pet.filter((call) => call.action === "status").map((call) => call.payload);

/**
 * The labels of every status pushed, in order.
 *
 * The tests below are written against this rather than against a count, and the
 * reason is the note on `insideHost`: a late reply from an earlier test's window
 * can land in the middle of one of these tests, so a count is not a fact about
 * this window. A *label* is -- `Running <tool>` carries the tool's own name and
 * the waiting row carries the confirmation's description, and no other window in
 * this file produces either. Filtering to them is what makes an ordering or a
 * duplication claim attributable rather than merely likely.
 */
const labels = () =>
  statuses().map((status) => (status as { label?: string }).label ?? "");

/** The labels pushed, narrowed to the ones only this test's window can write. */
const only = (...wanted: string[]) => labels().filter((label) => wanted.includes(label));

describe("the app's side of the desktop pet", () => {
  test("a card the user left open comes back when the app does", async () => {
    // `wanted` is the shell's memory of the last run and `open` is what happened
    // when it was asked again. This is the pair that makes the pet survive a
    // restart -- a card that went away with the app is a card nobody turns on
    // twice.
    insideHost({ open: true, wanted: true });
    await mount();
    await wait(40);

    // Asked first, then created: `wanted` is what the shell remembered, and the
    // window is only made if it says so.
    assert.ok(said().includes("state"), "the app never asked whether a card was wanted");
    assert.ok(said().includes("show"), "a card the user left open did not come back");
    assert.ok(!said().includes("hide"), "the card was closed at boot");
  });

  test("no card is made for a user who never asked for one", async () => {
    // The remembered value is consulted before the card is created, so a default
    // of `true` here would put a window on the desktop of everyone who launched
    // the app, and the boot would be the thing that did it.
    insideHost({ open: false, wanted: false });
    await mount();
    await wait(40);

    assert.ok(
      !said().includes("show"),
      "a card was created for a user who never asked for one",
    );
  });

  test("a card that comes up mid-turn is told what is happening straight away", async () => {
    // The host keeps the last status and sends it when the card says it is
    // listening, so a card opened while the agent is working draws the work --
    // this is the app's half of that: a status is pushed at boot rather than
    // waiting for the first change, which for a fresh idle window might be never.
    insideHost({ open: true, wanted: true });
    await mount();
    await wait(40);

    assert.deepEqual(statuses()[0], { mood: "idle", label: "Ready when you are", detail: "" });
  });

  test("the rail's button turns the card on and off, and believes the shell", async () => {
    // **The one place the on/off switch is wired.** The rail and the settings
    // pane's checkbox are two controls for one action -- both call `togglePet`,
    // and `SettingsPanel.test.tsx` proves the checkbox reaches `onPet` -- so what
    // is asserted here is the half neither of them owns: that the press becomes a
    // host call, and that the label follows the *shell's* answer rather than the
    // press.
    insideHost({ open: false, wanted: false });
    const { container } = await mount();
    await wait(40);

    const button = () =>
      one(container, '.rail-btn[aria-label$="desktop pet"]') as HTMLButtonElement;
    assert.match(button().getAttribute("aria-label") ?? "", /^Show/);

    await click(button());
    await wait(40);
    assert.ok(said().includes("show"), "pressing it did not ask the shell for a card");
    // The fake answers `open: true`, so the button now offers to hide it: the
    // label is read back from the shell, which is the only thing that knows
    // whether a window was actually made.
    assert.match(button().getAttribute("aria-label") ?? "", /^Hide/);

    await click(button());
    await wait(40);
    assert.ok(said().includes("hide"), "pressing it again did not close the card");
    assert.match(button().getAttribute("aria-label") ?? "", /^Show/);
  });

  test("the agent's work reaches the card, and once per change rather than per token", async () => {
    // Two claims in one test on purpose: what is sent, and how often. The dedupe
    // is a ref compared against a key, and `state` changes on every streamed
    // token -- so a key that stopped matching would not drop a status, it would
    // send one per word the model writes, which is a host round trip each. No
    // other test in this suite can see that, because the only thing it changes
    // is how many times a call was made.
    insideHost({ open: true, wanted: true });
    const { transport } = await mount();
    await wait(40);

    await push(() => transport.emit(pushed("turn.started", { model: "m" }, "t1")));
    await push(() => transport.emit(pushed("tool.started", { id: "c1", name: "grep" }, "t1", 2)));
    await wait(40);

    assert.deepEqual(
      statuses().filter((status) => (status as { label?: string }).label === "Running grep"),
      [{ mood: "working", label: "Running grep", detail: "" }],
      "the card was not told about the running tool, or was told twice",
    );

    // The words of the answer: they change the transcript, not the status. Counted
    // on the label this window owns, so a stray from a later test cannot make this
    // look like a second push -- see `labels`.
    const sent = only("Running grep").length;
    await push(() =>
      transport.emit(pushed("message.delta", { text: "Looking at the file" }, "t1", 3)),
    );
    await wait(40);

    assert.equal(
      only("Running grep").length,
      sent,
      "a token of the answer was pushed to the card as a change of status",
    );
  });

  test("a turn that stops to ask is the card's 'waiting', not its 'working'", async () => {
    // The ordering `pet-status.ts` argues for, asserted through the wire rather
    // than in the reducer. A turn blocked on the user is still `busy`, so the
    // order is the only thing between the card and a spinner that spins while
    // nothing at all is happening -- the one thing it exists to say.
    insideHost({ open: true, wanted: true });
    const { transport } = await mount();
    await wait(40);

    // A tool first, and then the confirmation, so both statuses are ones only
    // this window can write: `Running grep` carries the tool's own name and
    // `Waiting for you` carries nothing else here. That is what makes the
    // sequence below a fact about this window rather than about whichever late
    // reply from an earlier test happened to land in the middle of it.
    await push(() => transport.emit(pushed("turn.started", { model: "m" }, "t1")));
    await push(() => transport.emit(pushed("tool.started", { id: "c1", name: "grep" }, "t1", 2)));
    await wait(40);
    await push(() =>
      transport.emit(
        pushed(
          "confirmation.requested",
          {
            id: "c1",
            name: "write_file",
            arguments: { path: "src/app.py" },
            description: "Write src/app.py",
            destructive: false,
          },
          "t1",
          3,
        ),
      ),
    );
    await wait(40);

    assert.deepEqual(
      only("Running grep", "Waiting for you"),
      ["Running grep", "Waiting for you"],
      "the card did not go from working to waiting, in that order",
    );
  });
});


// --- the run pane, wired to the window ---------------------------------------
describe("the run pane reads the core, and sends the reader back to work", () => {
  const panes = (c: HTMLElement) => one(c, ".contextdock")!;
  const strip = (c: HTMLElement) => one(c, ".context-strip") as HTMLButtonElement;
  const headNamed = (c: HTMLElement, name: string) =>
    all(c, ".context-section-head").find((head) =>
      head.textContent?.includes(name),
    )!;

  test("the plan is read at boot; the meter only once the pane is open", async () => {
    // The split is deliberate. The plan is the pane's content and is read with
    // the window; the context size is a number nobody can see while the pane is
    // shut, and one request per turn for a hidden value is traffic the phase is
    // meant to remove.
    const { container, transport } = await mount({
      "plan.get": {
        plan: {
          todos: [{ text: "Read the brief", status: "completed" }],
          goal: "Ship the pane",
          goal_status: "active",
          goal_note: "",
        },
        summary: "",
        rendered: "",
      },
      "context.get": {
        model: "stealth/space-bunny-alpha",
        used: 62_000,
        known: true,
        window: 124_000,
      },
    });
    await wait(40);

    assert.ok(
      transport.methods().includes("plan.get"),
      "the plan was never read",
    );
    assert.equal(
      transport.methods().includes("context.get"),
      false,
      "the meter was measured with the pane shut",
    );

    await click(strip(container));
    await wait(60);

    assert.ok(
      transport.methods().includes("context.get"),
      "opening the pane did not measure the context",
    );
    assert.equal(panes(container).getAttribute("data-state"), "open");
    // jsdom matches no media query, so this is the overlay form: the pane must
    // still be open, and must still be the thing the press turned on.
    assert.equal(panes(container).getAttribute("data-docked"), "false");
    assert.equal(
      one(container, ".run-context-value")?.textContent,
      "62k / 124k · 50%",
    );
    assert.equal(one(container, ".plan-goal-text")?.textContent, "Ship the pane");
  });

  test("a plan writer finishing is the moment the card re-reads the plan", async () => {
    // The plan has no change event, so a `todo_write` completing is the only
    // moment a card on screen can be stale. Once per write -- not once per tool
    // call, which would be a `plan.get` for every grep in the turn.
    let reads = 0;
    const { container, transport } = await mount({
      "plan.get": () => {
        reads += 1;
        return {
          plan:
            reads === 1
              ? {
                  todos: [{ text: "Old plan", status: "pending" }],
                  goal: "",
                  goal_status: "",
                  goal_note: "",
                }
              : {
                  todos: [
                    { text: "Read the brief", status: "completed" },
                    { text: "Draw the pane", status: "in_progress" },
                  ],
                  goal: "Ship the pane",
                  goal_status: "active",
                  goal_note: "",
                },
          summary: "",
          rendered: "",
        };
      },
    });
    await wait(40);
    assert.equal(reads, 1, "the boot read did not happen once");

    await push(() => transport.emit(pushed("turn.started", { model: "m" }, "t1")));
    await push(() =>
      transport.emit(pushed("tool.started", { id: "c1", name: "todo_write" }, "t1", 2)),
    );
    // A second tool that does not write the plan, so the count below is about
    // the writer rather than about tools in general.
    await push(() =>
      transport.emit(pushed("tool.started", { id: "c2", name: "grep" }, "t1", 3)),
    );
    await wait(40);
    // The baseline is taken *after* the turn started: `busy` changing is its
    // own reason to re-read (the turn's start is a boundary the plan can move
    // at), so counting from boot would charge that read to the grep below.
    const during = reads;

    await push(() =>
      transport.emit(pushed("tool.completed", { id: "c2", name: "grep", result: {} }, "t1", 4)),
    );
    await wait(40);
    assert.equal(reads, during, "a tool that cannot change the plan re-read it");

    await push(() =>
      transport.emit(
        pushed("tool.completed", { id: "c1", name: "todo_write", result: {} }, "t1", 5),
      ),
    );
    await wait(60);
    assert.equal(reads, during + 1, "todo_write finishing did not re-read the plan");

    await push(() => transport.emit(pushed("turn.finished", {}, "t1", 6)));
    await wait(40);

    await click(strip(container));
    await wait(40);
    assert.deepEqual(texts(container, ".plan-text"), [
      "Read the brief",
      "Draw the pane",
    ]);
    assert.equal(one(container, ".plan-goal-text")?.textContent, "Ship the pane");
  });

  test("a touched file in the pane opens it in Code, by its whole path", async () => {
    // The pane's files are a way back into the edit, not a list to admire. It is
    // the whole path that is opened -- the row draws only the name and the
    // folder beside it.
    const FOLDER = "D:/work/api";
    const { container, transport } = await mount({
      state: { ...BOOT.state, project: FOLDER },
      "files.tree": {
        entries: [
          { path: "src", kind: "dir" },
          { path: "src/app.ts", kind: "file" },
        ],
        truncated: false,
      },
      "files.read": {
        kind: "text",
        path: "src/app.ts",
        content: "const a = 1;\n",
        total_lines: 2,
        language: "typescript",
        size: 13,
      },
    });
    await wait(40);

    await push(() => transport.emit(pushed("turn.started", { model: "m" }, "t1")));
    await push(() =>
      transport.emit(pushed("tool.started", { id: "c1", name: "write_file" }, "t1", 2)),
    );
    await push(() =>
      transport.emit(
        pushed(
          "tool.completed",
          {
            id: "c1",
            name: "write_file",
            result: {
              artifacts: [
                { type: "file_change", data: { path: "src/app.ts", added: 4, removed: 1 } },
              ],
            },
          },
          "t1",
          3,
        ),
      ),
    );
    await wait(60);

    await click(strip(container));
    await wait(40);
    await click(headNamed(container, "Files"));
    await wait(20);

    const row = one(container, ".file-row") as HTMLButtonElement;
    assert.ok(row, "the touched file is not in the pane");
    await click(row);
    await wait(80);

    assert.equal(
      container.querySelector(".app")!.getAttribute("data-mode"),
      "code",
      "opening a file did not bring Code to the front",
    );
    const read = transport.sent.find((request) => request.method === "files.read");
    assert.deepEqual(read?.params, { path: "src/app.ts" });
  });
});

// --- nothing but what the user is meant to read ------------------------------
test("no stylesheet comment is rendered as text", async () => {
  // A bare `/* ... */` at the JSX level is not a comment -- React renders it as
  // a text node. One shipped inside the sidebar and sat above the Settings
  // heading, and a full run of this suite passed with it there, because every
  // helper queries a selector and nothing looks at what sits *between* the
  // elements. This looks at the whole window at once, which is the only way to
  // see a stray text node.
  const { container } = await mount();
  assert.doesNotMatch(
    container.textContent ?? "",
    /\/\*|\*\//,
    "a comment is being rendered as text",
  );
});

// --- the update flow, driven through the window ----------------------------
/**
 * The window's half of the update: it asks, and then it fetches by itself.
 *
 * **This is the wiring that had no test at all.** The panel is covered in
 * `SettingsPanel.test.tsx`, but over hand-made props -- so nothing checked that a
 * check finding a release actually starts the download, or that the rail ever
 * learns there is one. Both are one line in `App.tsx` and both are what the user
 * sees: the difference between "it noticed" and "there is a button".
 */
describe("the window fetches a new version by itself", () => {
  const RELEASE = {
    current: "0.1.0",
    latest: "0.2.0",
    tag: "v0.2.0",
    available: true,
    prerelease: false,
    notes: "What changed.",
    published_at: "2026-01-01T00:00:00Z",
    url: "https://example.invalid/release",
    asset: {
      name: "TONYAgent-0.2.0.msi",
      size: 30,
      digest: "sha256:x",
      url: "https://example.invalid/a.msi",
    },
    checked_at: 1,
    cached: false,
    reason: "",
  };
  const FETCHED = {
    ok: true,
    reason: "",
    path: "C:/u/TONYAgent-0.2.0.msi",
    name: "TONYAgent-0.2.0.msi",
    size: 30,
    version: "0.2.0",
  };
  /** The same answer from a machine that is already current. */
  const CURRENT = {
    ...RELEASE,
    latest: "0.1.0",
    tag: "v0.1.0",
    available: false,
    asset: null,
  };

  const times = (transport: FakeTransport, method: string) =>
    transport.methods().filter((m) => m === method).length;

  /** Open Settings on the App tab, where the version and the button live. */
  const openAppTab = async (c: HTMLElement) => {
    await click(one(c, '.rail-btn[aria-label="Settings"]')!);
    for (let i = 0; i < 50 && !one(c, ".settings-page"); i++) await wait(20);
    await click(
      all(c, ".settings-tab").find((b) => (b.textContent ?? "").trim() === "App")!,
    );
  };

  const buttonSaying = (c: HTMLElement, text: RegExp) =>
    all(c, ".btn").find((b) => text.test(b.textContent ?? ""));

  test("a release is fetched without being asked", async () => {
    const { transport, container } = await mount({
      "update.check": RELEASE,
      "update.download": FETCHED,
    });
    await wait(150);

    assert.equal(times(transport, "update.check"), 1, "the boot check never ran");
    assert.equal(
      times(transport, "update.download"),
      1,
      "the installer was not fetched on its own, so applying an update is still two presses",
    );
    assert.equal(
      all(container, ".rail-dot").length,
      1,
      "the rail says nothing about the version that is waiting",
    );
  });

  test("the fetched installer is then one press", async () => {
    const { container } = await mount({
      "update.check": RELEASE,
      "update.download": FETCHED,
    });
    await wait(150);
    await openAppTab(container);

    assert.ok(
      buttonSaying(container, /install and restart/i),
      "the verified installer cannot be run from the panel",
    );
  });

  test("a current install downloads nothing and marks nothing", async () => {
    const { transport, container } = await mount({
      "update.check": CURRENT,
      "update.download": FETCHED,
    });
    await wait(150);

    assert.equal(times(transport, "update.download"), 0, "fetched an installer for no reason");
    assert.equal(all(container, ".rail-dot").length, 0);
  });

  test("a check that failed fetches nothing and marks nothing", async () => {
    // A failed check has not learned that a newer release exists, which is the
    // one thing this feature must never assume. Nothing to fetch, and nothing to
    // mark -- a dot here would be the rail claiming an answer nobody got.
    const { transport, container } = await mount({
      "update.check": { ...CURRENT, tag: "", reason: "offline" },
      "update.download": FETCHED,
    });
    await wait(150);

    assert.equal(times(transport, "update.download"), 0);
    assert.equal(all(container, ".rail-dot").length, 0);
  });

  test("checking again does not fetch the same release twice", async () => {
    // The guard that keeps a second check from pulling 30 MB that is already
    // verified on disk. Driven through the panel's own button, because the boot
    // check runs once and the ref only has to survive one more press to be doing
    // its job.
    const { transport, container } = await mount({
      "update.check": RELEASE,
      "update.download": FETCHED,
    });
    await wait(150);
    assert.equal(times(transport, "update.download"), 1);

    await openAppTab(container);
    await click(buttonSaying(container, /check for updates/i)!);
    await wait(150);

    assert.equal(times(transport, "update.check"), 2, "the button did not check");
    assert.equal(
      times(transport, "update.download"),
      1,
      "a second check fetched the same release again",
    );
  });
});

/**
 * The settings page, through the window rather than through the panel.
 *
 * `SettingsPanel.test.tsx` covers what each group sends; this covers that the
 * window is the thing sending it, and that the read happens when Settings opens
 * rather than at boot -- the page is a mode, and two lists nobody is looking at
 * are not worth a round trip on every launch.
 */
describe("the settings page, wired to the core", () => {
  const SETTINGS = {
    tools: {
      command_allowlist: ["python", "git"],
      command_allowlist_defaults: ["python", "python3", "git"],
      command_denylist: ["shutdown"],
    },
    sandbox: {
      type: "auto",
      wsl_distro: "",
      enable_network: false,
      memory_limit: "2g",
      cpu_limit: "2.0",
      defaults: { wsl_distro: "", memory_limit: "2g", cpu_limit: "2.0" },
      runtime: { running: true, kind: "wsl", distro: "Ubuntu-24.04", isolated: true },
    },
  };

  const times = (transport: FakeTransport, method: string) =>
    transport.sent.filter((r) => r.method === method).length;

  const openSettings = async (c: HTMLElement) => {
    await click(one(c, '.rail-btn[aria-label="Settings"]')!);
    for (let i = 0; i < 50 && !one(c, ".settings-page"); i++) await wait(20);
  };

  const openProject = async (c: HTMLElement) => {
    await click(all(c, ".settings-tab").find((b) => (b.textContent ?? "").trim() === "Project")!);
    await wait(20);
  };

  const openAppTab = async (c: HTMLElement) => {
    await click(all(c, ".settings-tab").find((b) => (b.textContent ?? "").trim() === "App")!);
    await wait(20);
  };

  /** What `diagnostics.get` answers with: a frozen build's facts. */
  const DIAG = {
    version: "0.3.5",
    author: "Tony Lee",
    python: "3.13.2",
    frozen: true,
    config_path: "C:/Users/someone/AppData/Roaming/TONYAgent/config.toml",
    log_dir: "C:/Users/someone/AppData/Roaming/TONYAgent/logs",
  };

  // The Project tab has two `.settings-value` spans -- the folder's path and the
  // sandbox's identity -- so a lookup has to say which group it means.
  const sandboxGroup = (c: HTMLElement) =>
    all(c, ".settings-group").find(
      (g) => (one(g, "h3")?.textContent ?? "").trim() === "Sandbox",
    )!;

  test("both sections are read when the page opens, not on every launch", async () => {
    const { container, transport } = await mount({ "settings.get": SETTINGS });
    assert.equal(
      times(transport, "settings.get"),
      0,
      "the settings were read before anyone opened Settings",
    );

    await openSettings(container);
    await wait(20);

    assert.equal(times(transport, "settings.get"), 1);
    assert.deepEqual(texts(container, ".settings-command-name"), ["python", "git"]);
  });

  test("the Project tab draws the runtime, which the file cannot answer", async () => {
    // `type` is "auto", which is not an answer. The card names what is actually
    // serving, and that comes from `runtime` in the same read.
    const { container } = await mount({ "settings.get": SETTINGS });
    await openSettings(container);
    await openProject(container);

    assert.match(
      one(sandboxGroup(container), ".settings-value")?.textContent ?? "",
      /Running in WSL \(Ubuntu-24\.04\)/,
    );
  });

  test("adding a program writes it through settings.set", async () => {
    // The whole path: the field, the press, and the method the core serves.
    // What the rows then show is the re-read, and the panel tests pin that --
    // this fake answers `settings.get` with the same payload both times, so it
    // is not the place to assert the redraw.
    const { container, transport } = await mount({
      "settings.get": SETTINGS,
      "settings.set": {
        key: "tools.command_allowlist",
        value: ["python", "git", "cargo"],
        persisted: true,
      },
    });
    await openSettings(container);
    await wait(20);

    await setValue(
      one(container, '[aria-label="Add a program to the allow-list"]') as HTMLInputElement,
      "cargo",
    );
    await click(
      all(container, ".settings-group .btn").find((b) =>
        /^add$/i.test((b.textContent ?? "").trim()),
      )!,
    );
    await wait(20);

    const written = transport.sent.filter((r) => r.method === "settings.set");
    assert.equal(written.length, 1);
    assert.deepEqual(written[0].params, {
      key: "tools.command_allowlist",
      value: ["python", "git", "cargo"],
    });
  });

  test("a write that the core refused is reported, not drawn as if it took", async () => {
    const { container } = await mount({
      "settings.get": SETTINGS,
      "settings.set": {
        key: "tools.command_allowlist",
        value: ["python", "git"],
        persisted: false,
      },
    });
    await openSettings(container);
    await wait(20);

    await setValue(
      one(container, '[aria-label="Add a program to the allow-list"]') as HTMLInputElement,
      "cargo",
    );
    await click(
      all(container, ".settings-group .btn").find((b) =>
        /^add$/i.test((b.textContent ?? "").trim()),
      )!,
    );
    await wait(20);

    assert.deepEqual(texts(container, ".settings-command-name"), ["python", "git"]);
    assert.match(
      container.textContent ?? "",
      /could not be written to config\.toml/i,
    );
  });

  test("choosing a backend writes sandbox.type", async () => {
    // The same generic setter as the command list, with a different key -- which
    // is the whole reason `settings.set` takes a dotted key rather than having
    // one method per setting.
    const { container, transport } = await mount({
      "settings.get": SETTINGS,
      "settings.set": { key: "sandbox.type", value: "docker", persisted: true },
    });
    await openSettings(container);
    await openProject(container);

    await setValue(
      one(sandboxGroup(container), ".settings-select") as HTMLSelectElement,
      "docker",
    );
    await wait(20);

    const written = transport.sent.filter((r) => r.method === "settings.set");
    assert.deepEqual(written[0].params, { key: "sandbox.type", value: "docker" });
  });

  test("the facts are read when the App tab opens, not on every launch", async () => {
    // The card's facts are only drawn on one tab, so they are read the way the
    // key list is: when the tab opens, never at boot.
    const { container, transport } = await mount({
      "settings.get": SETTINGS,
      "diagnostics.get": DIAG,
    });
    assert.equal(
      times(transport, "diagnostics.get"),
      0,
      "the facts were read before anyone opened the App tab",
    );

    await openSettings(container);
    await openAppTab(container);

    assert.equal(times(transport, "diagnostics.get"), 1);
    assert.match(
      container.textContent ?? "",
      /TONYAgent 0\.3\.5 by Tony Lee/,
    );
  });

  test("a malformed answer draws as not read rather than throwing in render", async () => {
    // An unanswered method resolves a marker object, and handing that to the
    // card's rows would throw where the user is looking.
    const { container } = await mount({
      "settings.get": SETTINGS,
      "diagnostics.get": { __unanswered: "diagnostics.get" },
    });
    await openSettings(container);
    await openAppTab(container);

    assert.match(container.textContent ?? "", /Not read yet\./);
  });

  test("copying the card puts the core's facts on the clipboard", async () => {
    // Through the window's own copy chain rather than a stubbed prop: the
    // clipboard is the one link the panel tests cannot cover, and a "Copy"
    // button that never reaches it is a button that does nothing.
    const pasted: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (text: string) => void pasted.push(text),
      },
      configurable: true,
    });
    try {
      const { container } = await mount({
        "settings.get": SETTINGS,
        "diagnostics.get": DIAG,
      });
      await openSettings(container);
      await openAppTab(container);

      await click(
        all(container, ".settings-group .btn").find((b) =>
          /copy diagnostics/i.test(b.textContent ?? ""),
        )!,
      );
      await wait(20);

      assert.equal(pasted.length, 1, "the press never reached the clipboard");
      assert.match(pasted[0], /TONYAgent 0\.3\.5 by Tony Lee/);
      assert.match(pasted[0], /Config: C:\/Users\/someone\/AppData\/Roaming\/TONYAgent\/config\.toml/);
      assert.match(container.textContent ?? "", /Copied\./);
    } finally {
      delete (navigator as unknown as Record<string, unknown>).clipboard;
    }
  });

  test("opening the log folder reaches the host, not the core", async () => {
    // The folder is opened by the shell around the page, which is the only
    // thing that can reach the file explorer -- so this is a host call, and a
    // test that watched the core's traffic could not see it happen.
    const opened: string[] = [];
    (window as unknown as Record<string, unknown>).pywebview = {
      api: {
        open_logs: () => {
          opened.push("logs");
          return Promise.resolve({ path: "C:/x/logs", opened: true });
        },
        // The pet is the app's: it asks whether a card was left open on mount,
        // and a host without it fails the window before the test starts.
        pet: () => Promise.resolve({ open: false, wanted: false }),
        // Not the log folder's, and here because it is the app's:
        // `useWindowControls` reads the maximized state on mount.
        window_state: () => Promise.resolve({ maximized: false }),
      },
    };
    const { container, transport } = await mount({
      "settings.get": SETTINGS,
      "diagnostics.get": DIAG,
    });
    await openSettings(container);
    await openAppTab(container);

    await click(
      all(container, ".settings-group .btn").find((b) =>
        /open log folder/i.test(b.textContent ?? ""),
      )!,
    );
    await wait(20);

    assert.ok(opened.includes("logs"), "the press never reached the host");
    assert.equal(
      times(transport, "diagnostics.get"),
      1,
      "opening a folder asked the core instead of the host",
    );
  });
});

// --- where a permission prompt lands -----------------------------------------
/**
 * The prompt used to be a dialog in every case, which meant a confirmable read
 * took the screen away from the sentence that asked for it.
 *
 * The split asserted here is the one the plan asks for: the ordinary prompt is a
 * card where the composer is, and the modal is kept for a call that says it is
 * destructive. Both halves matter -- a card for a delete would put the safe
 * answer behind a small button, and a modal for a write would interrupt for the
 * routine case.
 */
describe("a permission prompt, in the column or over it", () => {
  const asked = (over: Record<string, unknown> = {}) =>
    pushed(
      "confirmation.requested",
      {
        id: "c1",
        name: "write_file",
        arguments: { path: "src/app.py" },
        description: "Write src/app.py",
        destructive: false,
        ...over,
      },
      "t1",
      3,
    );

  /** Mount the window, start a turn, and push one confirmation into it. */
  async function prompt(over: Record<string, unknown> = {}) {
    const mounted = await mount();
    await push(() => mounted.transport.emit(pushed("turn.started", { model: "m" }, "t1")));
    await push(() => mounted.transport.emit(asked(over)));
    await wait(40);
    return mounted;
  }

  test("a routine call is a card in the column, and the field stays", async () => {
    const { container } = await prompt();

    assert.ok(one(container, ".approval"), "the prompt was not drawn as a card");
    assert.equal(all(container, ".modal").length, 0, "a routine prompt took the screen");
    // The composer is still on screen behind it, which is the whole reason the
    // card exists: the question and the place to answer it are one glance.
    assert.ok(one(container, ".composer"), "the field went away under the card");
  });

  test("a destructive call still takes the screen", async () => {
    const { container } = await prompt({ destructive: true });

    assert.ok(one(container, ".modal"), "a destructive call was drawn as a card");
    assert.equal(
      all(container, ".approval").length,
      0,
      "both surfaces were drawn for one prompt",
    );
  });

  test("Allow answers the core once, about the call it asked about", async () => {
    const { container, transport } = await prompt();

    await click(one(container, ".approval-allow") as HTMLButtonElement);
    await wait(40);

    const answered = transport.sent.filter((request) => request.method === "confirm.respond");
    assert.equal(answered.length, 1, "the answer was sent more than once");
    assert.deepEqual(answered[0].params, { id: "c1", confirmed: true });
    // And the card is gone: the reducer clears the request locally rather than
    // waiting for `confirmation.resolved`, which would leave the card up for the
    // length of a round trip while the turn sat blocked behind it.
    assert.equal(all(container, ".approval").length, 0);
  });

  test("Deny answers false, and it is the answer Escape gives", async () => {
    const { container, transport } = await prompt();

    await click(one(container, ".approval-deny") as HTMLButtonElement);
    await wait(40);

    const answered = transport.sent.filter((request) => request.method === "confirm.respond");
    assert.deepEqual(answered[0].params, { id: "c1", confirmed: false });
  });
});


// --- the banner's way out ----------------------------------------------------
describe("the error banner", () => {
  test("it names the failure and offers the page that explains it", async () => {
    const { container, transport } = await mount();
    // A failed turn rather than a failed boot call: both put the same banner on
    // screen, and a boot failure takes the whole start path down with it --
    // which is a property of the harness rather than of the banner.
    await push(() => transport.emit(pushed("turn.started", { model: "m" }, "t1")));
    await push(() =>
      transport.emit(
        pushed("turn.failed", { message: "the provider refused the key", kind: "auth" }, "t1", 2),
      ),
    );
    await wait(40);

    const banner = one(container, ".banner");
    assert.ok(banner, "the failure was swallowed");
    assert.match(banner.textContent ?? "", /refused the key/);

    // The link the phase adds: "Diagnostics", landing on the App tab, which is
    // where the providers, keys, sandbox and log folder are listed. The banner
    // used to name a failure and leave the reader to find that page themselves.
    await click(one(banner, ".banner-link") as HTMLButtonElement);
    // Polled rather than slept on: the settings page is a mode of the window,
    // behind an overlay that only mounts while it is animating in.
    for (let i = 0; i < 50 && !one(container, ".settings-page"); i++) await wait(20);

    const settings = one(container, ".settings-page");
    assert.ok(settings, "Diagnostics did not open Settings");
    // The App tab, not the first tab: the diagnostics live there, and a link
    // called Diagnostics that landed on Behavior would be a link to a page the
    // reader still has to search.
    assert.match(
      [...settings.querySelectorAll(".settings-group h3")]
        .map((head) => head.textContent)
        .join(","),
      /Diagnostics/,
    );
  });
});
